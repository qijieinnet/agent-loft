import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-memory-refactor-"));
process.env.AGENT_LOFT_HOME = home;

const { database, sql, closeDatabaseForTest } = await import("../src/core/db.js");
const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const mem = await import("../src/core/memory.js");
const evidence = await import("../src/core/memory-evidence.js");
const profile = await import("../src/core/memory-profile.js");
const curator = await import("../src/core/memory-curator.js");
const chats = await import("../src/core/chat-history.js");
const sync = await import("../src/core/memory-sync-store.js");
const { createUser } = await import("../src/core/users.js");
const { createBot } = await import("../src/core/bots.js");
const channels = await import("../src/core/bot-channels.js");
const { ensureConversation, updateConversation } = await import("../src/core/store.js");
import type { AgentDriver } from "../src/core/types.js";

loadConfig();
saveConfig({ ...structuredClone(config()), workspaceRoot: home });

const owner = createUser({ name: "refactor-owner", password: "password-1", role: "admin" }).id;
const otherUser = createUser({ name: "refactor-other", password: "password-2", role: "member" }).id;
mem.setMemoryOptions(owner, { enabled: true });
mem.setMemoryOptions(otherUser, { enabled: true });

const bot = createBot(owner, { expertId: "claude", name: "测试助手" }, ["claude"]);
const channel = channels.createBotChannel(owner, { name: "架构重构群", botIds: [bot.id] }, ["claude"]);

after(() => {
  closeDatabaseForTest();
  fs.rmSync(home, { recursive: true, force: true });
});

function mockDriver(handler: (opts: { system: string; prompt: string }) => unknown): AgentDriver {
  return {
    id: "claude",
    label: "MockClaude",
    capabilities: { fork: false, effort: false, cost: false, streaming: false },
    start: async () => {},
    stop: async () => {},
    defaults: async () => ({}),
    statusLines: async () => [],
    catalog: async () => [],
    listModels: async () => [],
    listSessions: async () => [],
    sessionExists: async () => false,
    readHistory: async () => [],
    createSession: () => {
      throw new Error("not used");
    },
    diagnose: (err) => ({ kind: "unknown", chatMessage: String(err), consoleHint: String(err) }),
    complete: async (opts) => handler(opts),
  };
}

test("Phase 1：老库 bot_channel_memories 无损迁移至统一 memory_items 并建立 FTS5 索引", () => {
  const db = database();
  const legacyId = "cmem_legacy001";
  // 模拟升级前留在 bot_channel_memories 中的存量数据，然后重跑一次性迁移
  sql(
    `INSERT OR REPLACE INTO bot_channel_memories (id, channel_id, text, normalized_text, origin, author_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'manual', ?, 1000, 2000)`,
  ).run(legacyId, channel.id, "项目使用 SQLite WAL 模式持久化", "项目使用 sqlite wal 模式持久化", owner);
  db.exec("DELETE FROM migrations WHERE name = 'memory-unified-scope-v1'");
  closeDatabaseForTest();

  const migrated = channels.listChannelMemories(channel.id);
  const found = migrated.find((m) => m.id === legacyId);
  assert.ok(found, "旧群组记忆应已迁入统一内核");
  assert.equal(found.text, "项目使用 SQLite WAL 模式持久化");
  assert.equal(found.locked, true);

  // 通过 FTS5 精确检索到迁入的群组记忆，且不会串搜到个人记忆
  const chHits = channels.searchChannelMemories(channel.id, "SQLite WAL");
  assert.equal(chHits.length, 1);
  assert.equal(chHits[0]?.item?.id, legacyId);
  assert.equal(mem.searchMemory(owner, "SQLite WAL").length, 0, "个人检索绝不串入群组记忆");
});

test("Phase 1：群组记忆享有分层、更新、改写历史检索、软删恢复与撤销能力", () => {
  const saved = channels.addChannelMemory(channel.id, "发布必须推送 Git Tag 触发自动构建", "agent", bot.id, {
    tier: "core",
    kind: "preference",
  });
  assert.equal(saved.tier, "core");
  assert.equal(saved.kind, "preference");

  const updated = channels.updateChannelMemory(channel.id, saved.id, { text: "发布统一在 main 分支打 Git Tag" }, "user");
  assert.equal(updated.text, "发布统一在 main 分支打 Git Tag");

  // 搜索应能命中新内容以及改写前的旧内容
  const hitsNew = channels.searchChannelMemories(channel.id, "main 分支");
  assert.ok(hitsNew.some((h) => h.item?.id === saved.id));
  const hitsOld = channels.searchChannelMemories(channel.id, "触发自动构建");
  assert.ok(hitsOld.some((h) => h.itemId === saved.id && h.oldText?.includes("触发自动构建")));

  // 软删除进回收站 -> 搜不到 -> 恢复 -> 又能搜到
  assert.equal(channels.deleteChannelMemory(channel.id, saved.id, "user"), true);
  assert.equal(channels.listChannelMemories(channel.id, "trash").some((m) => m.id === saved.id), true);
  assert.equal(channels.searchChannelMemories(channel.id, "main 分支").length, 0);

  channels.restoreChannelMemory(channel.id, saved.id, "user");
  assert.equal(channels.searchChannelMemories(channel.id, "main 分支").length, 1);

  // 审计日志与撤销
  const logs = channels.readChannelMemoryLog(channel.id);
  const updateLog = logs.find((l) => l.itemId === saved.id && l.action === "update");
  assert.ok(updateLog);
  channels.undoChannelMemoryChange(channel.id, updateLog.id);
  const afterUndo = channels.listChannelMemories(channel.id).find((m) => m.id === saved.id);
  assert.equal(afterUndo?.text, "发布必须推送 Git Tag 触发自动构建");
});

test("Phase 1：FTS5 检索（含英文子串兜底）与多源证据链合并、已删对话脱敏", () => {
  const convA = "web:conv_ev_a";
  const convB = "web:conv_ev_b";
  ensureConversation({ key: convA, channel: "web", channelId: "web", agent: "claude", cwd: home, owner, title: "路由器排障" });
  ensureConversation({ key: convB, channel: "web", channelId: "web", agent: "claude", cwd: home, owner, title: "NAS 部署记录" });
  chats.appendRecords(owner, [
    { k: convA, a: "claude", r: "u", t: "家里软路由装了 OpenClash 做分流", ts: 10_000, id: "msg_a1" },
    { k: convA, a: "claude", r: "a", t: "已了解，OpenClash 分流规则已记录。", ts: 10_500 },
    { k: convB, a: "claude", r: "u", t: "NAS 型号是 QNAP TS-264C", ts: 20_000, id: "msg_b1" },
  ]);

  const itemA = mem.addMemoryItem(owner, "用户家里软路由运行 OpenClash 分流", "agent", {
    conv: convA,
    evidence: [{ convKey: convA, msgId: "msg_a1", at: 10_000 }],
  });
  const itemB = mem.addMemoryItem(owner, "用户家里有一台 QNAP TS-264C NAS", "agent", {
    conv: convB,
    evidence: [{ convKey: convB, msgId: "msg_b1", at: 20_000 }],
  });

  // 英文子串兜底搜索（OpenClash 搜 clash）
  const clashHits = mem.searchMemory(owner, "clash");
  assert.ok(clashHits.some((h) => h.item?.id === itemA.id));

  // 全局整顿合并两条记忆后，主条目保留双源证据
  const res = curator.applyConsolidation(owner, {
    merge: [
      {
        keep_id: itemA.id,
        drop_ids: [itemB.id],
        text: "用户家里网络环境包含 OpenClash 软路由和 QNAP TS-264C NAS",
        kind: "core",
        valid_until: null,
        reason: "同主题合并",
      },
    ],
    update: [],
    archive: [],
    remove: [],
  });
  assert.equal(res.merged, 1);

  const detail = evidence.getMemoryItemEvidence(mem.userScope(owner), itemA.id)!;
  assert.equal(detail.sources.length, 2);
  assert.ok(detail.sources.some((s) => s.convKey === convA && !s.deleted && s.snippets.some((sn) => sn.text.includes("OpenClash"))));
  assert.ok(detail.sources.some((s) => s.convKey === convB && !s.deleted && s.snippets.some((sn) => sn.text.includes("TS-264C"))));

  // 隐藏/删除 convB 后，溯源结果严禁暴露已删对话原话
  updateConversation(convB, { hidden: true });
  const detailAfterDelete = evidence.getMemoryItemEvidence(mem.userScope(owner), itemA.id)!;
  const deletedSource = detailAfterDelete.sources.find((s) => s.convKey === convB)!;
  assert.equal(deletedSource.deleted, true);
  assert.deepEqual(deletedSource.snippets, []);
});

test("Phase 1：跨实例同步严格排除群组与 Bot 记忆，接收端同步维护 FTS5 索引", () => {
  const relay = createUser({ name: "sync-u1", password: "password-1" }).id;
  const client = createUser({ name: "sync-u2", password: "password-2" }).id;
  sync.activate(relay);
  sync.activate(client);

  const gItem = mem.addMemoryItem(relay, "全球漫游同步测试条目 AlphaBeta", "user");
  mem.addMemoryItem(relay, "私密 Bot 记忆不该同步", "agent", { botId: "bot_x" });
  const ch = channels.createBotChannel(relay, { name: "同步隔离群", botIds: [] }, ["claude"]);
  channels.addChannelMemory(ch.id, "群组记忆不该进入个人同步", "manual", relay);

  const batch = sync.staged(relay);
  assert.deepEqual(batch.map((c) => c.body?.text), [gItem.text]);

  const page = sync.feed(relay, 0);
  assert.ok(sync.receive(client, page.docs, page.cursor));
  // 对端收到的同步条目必须能直接被 FTS5 检索到
  const peerHits = mem.searchMemory(client, "AlphaBeta");
  assert.equal(peerHits.length, 1);
  assert.equal(peerHits[0]?.item?.text, gItem.text);
});

test("Phase 2：Dreaming 综合画像、幻觉角标清理、双层 Prompt 预算注入与划词纠偏/设禁区闭环", async () => {
  const u = otherUser;
  mem.setMemoryOptions(u, { about: "全栈开发者，注重简洁与可维护性。" });
  const f1 = mem.addMemoryItem(u, "用户正在开发 Agent Loft 多引擎智能体平台", "agent", { tier: "core" });
  const f2 = mem.addMemoryItem(u, "用户偏好使用 TypeScript 和 SQLite，避免多余外部依赖", "agent", { tier: "core", kind: "preference" });
  const f3 = mem.addMemoryItem(u, "用户 2026 年迁到 Vue 3 开发前端", "agent", { tier: "active" });

  const driver = mockDriver(() => ({
    content: [
      "## 工作与项目",
      `- 正在开发 Agent Loft 多引擎智能体平台 [^${f1.id}][^m_deadbeef]`,
      `- 2026 年起前端全面采用 Vue 3 [^${f3.id}]`,
      "",
      "## 技术偏好",
      `- 偏好 TypeScript 与纯 SQLite 架构，坚持零外部依赖 [^${f2.id}]`,
    ].join("\n"),
    summary_note: "首次综合项目与技术栈画像",
  }));

  const out = await profile.synthesizeMemoryProfile(mem.userScope(u), {
    driver,
    about: "全栈开发者，注重简洁与可维护性。",
    now: 50_000,
  });
  assert.equal(out.updated, true);
  assert.equal(out.profile.rev, 1);
  assert.ok(out.profile.content.includes(`[^${f1.id}]`));
  assert.ok(!out.profile.content.includes("[^m_deadbeef]"), "不存在的幻觉角标必须被过滤");

  // 未产生新变动时自动跳过综合，不浪费额度
  const skipped = await profile.synthesizeMemoryProfile(mem.userScope(u), { driver, now: 60_000 });
  assert.equal(skipped.updated, false);
  assert.ok(skipped.skipped);

  // 新增一条尚未综合的增量事实，验证 memoryPrompt 走双层注入（L2 画像 + 增量事实）
  const delta = mem.addMemoryItem(u, "用户近期在研究记忆系统重构", "agent");
  const prompt = mem.memoryPrompt(u)!;
  assert.match(prompt, /## 长期画像/);
  assert.match(prompt, /Agent Loft 多引擎智能体平台/);
  assert.match(prompt, /## 近期新增与更新的事实/);
  assert.ok(prompt.includes(delta.id));
  // 已综合的旧事实不再平铺占满上下文
  assert.ok(!prompt.includes(`- [${f3.id}]`));

  // 划词纠偏（无 driver 走确定性局部替换兜底）：归档旧条目、写入受保护核心新事实、产生 v2
  const corrected = await profile.applyProfileCorrection(mem.userScope(u), {
    mode: "correct",
    selectedText: `2026 年起前端全面采用 Vue 3 [^${f3.id}]`,
    correction: "前端采用零构建原生 ES Module，不使用 Vue 3",
    citedItemIds: [f3.id],
  });
  assert.equal(corrected.item.locked, true);
  assert.equal(corrected.item.tier, "core");
  assert.deepEqual(corrected.archivedIds, [f3.id]);
  assert.equal(mem.getMemoryItem(u, f3.id)?.tier, "archive");
  assert.equal(corrected.profile.rev, 2);
  assert.match(corrected.profile.content, /原生 ES Module/);

  // 划词设为禁区（不再提及）：写入 kind='constraint' 受保护事实并从画像移除该行
  const forbidden = await profile.applyProfileCorrection(mem.userScope(u), {
    mode: "forbid",
    selectedText: "原生 ES Module",
    correction: "前端框架历史选型",
  });
  assert.equal(forbidden.item.kind, "constraint");
  assert.equal(forbidden.item.locked, true);
  assert.equal(forbidden.profile.rev, 3);
  assert.ok(!forbidden.profile.content.includes("原生 ES Module"));
  assert.match(mem.memoryPrompt(u)!, /## 明确禁区/);

  // 版本历史与一键回滚到 v1
  const revs = profile.listMemoryProfileRevisions(mem.userScope(u));
  assert.equal(revs.length, 3);
  const v1 = revs.find((r) => r.rev === 1)!;
  const restored = profile.restoreMemoryProfileRevision(mem.userScope(u), v1.id);
  assert.equal(restored.rev, 4);
  assert.match(restored.content, /Vue 3/);
});
