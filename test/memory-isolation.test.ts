import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-memory-isolation-"));
process.env.AGENT_LOFT_HOME = home;
const { database, sql, closeDatabaseForTest } = await import("../src/core/db.js");
const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const mem = await import("../src/core/memory.js");
const sync = await import("../src/core/memory-sync-store.js");
const { memoryMcpSpawn } = await import("../src/core/memory-mcp.js");
const curator = await import("../src/core/memory-curator.js");
const { createUser } = await import("../src/core/users.js");
const { createBot, addBotMember, ensureMemberDmConv, deleteBot } = await import("../src/core/bots.js");
const channels = await import("../src/core/bot-channels.js");
const { hub } = await import("../src/core/hub.js");

loadConfig();
saveConfig({ ...structuredClone(config()), workspaceRoot: home });
const owner = createUser({ name: "isolation-owner", password: "password-1", role: "admin" }).id;
const member = createUser({ name: "isolation-member", password: "password-2", role: "member" }).id;
const newBot = (name: string) => createBot(owner, { expertId: "claude", name }, ["claude"]);
after(() => {
  closeDatabaseForTest();
  fs.rmSync(home, { recursive: true, force: true });
});

test("同步初始化、增改删和中继只传播个人条目，保留全局删除标记", () => {
  const u = "local";
  const bot = mem.addMemoryItem(u, "启用前的 Bot 记忆", "agent", { botId: "bot_a" });
  const global = mem.addMemoryItem(u, "要同步", "agent");
  sync.activate(u);
  const other = mem.addMemoryItem(u, "启用后的 Bot 记忆", "agent", { botId: "bot_b" });
  mem.updateMemoryItem(u, bot.id, "修改前一条");
  mem.purgeMemoryItem(u, other.id);
  assert.deepEqual(sync.staged(u).map((c) => c.body?.text), ["要同步"]);
  assert.deepEqual(sql("SELECT local_key FROM sync_map WHERE user_id=?").all(u).map((r) => r.local_key), [global.id]);
  const page = sync.feed(u, 0);
  sync.activate("peer");
  assert.ok(sync.receive("peer", page.docs, page.cursor));
  assert.deepEqual(mem.readMemory("peer").items.map((i) => i.text), ["要同步"]);
  mem.purgeMemoryItem(u, global.id);
  const next = sync.feed(u, page.cursor);
  assert.ok(sync.receive("peer", next.docs, next.cursor));
  assert.deepEqual(mem.readMemory("peer").items, []);
});

test("老库重建三个触发器，清除 Bot 队列、重传批次和中继正文，保留个人变更", () => {
  const u = "legacy";
  sync.activate(u);
  const db = database();
  db.exec("DELETE FROM migrations WHERE name IN ('memory-sync-global-items', 'memory-sync-scope-v2')");
  // 模拟旧版未限定 scope_type / bot_id 的触发器，在升级前产生真实映射和脏记录。
  for (const op of ["INSERT", "UPDATE", "DELETE"]) {
    const name = "sync_item_" + op;
    const ddl = String(sql("SELECT sql FROM sqlite_master WHERE name=?").get(name)!.sql);
    db.exec("DROP TRIGGER " + name);
    db.exec(ddl.replace(/AND (NEW|OLD)\.scope_type\s*=\s*'user'/i, "").replace(/AND (NEW|OLD)\.bot_id IS NULL/i, ""));
  }
  const bot = mem.addMemoryItem(u, "旧队列里的私人内容", "agent", { botId: "bot_a" });
  mem.addMemoryItem(u, "合法个人记忆", "agent");
  const gid = String(sql("SELECT gid FROM sync_map WHERE user_id=? AND local_key=?").get(u, bot.id)!.gid);
  assert.notEqual(gid, "undefined");
  sql("INSERT INTO sync_flight VALUES(?,?,?)").run(u, gid, JSON.stringify({ gid, body: { text: bot.text } }));
  sql("INSERT INTO sync_doc(user_id,gid,kind,body,conflicts) VALUES(?,?,'item',?,'[]')").run(u, gid, JSON.stringify({ text: bot.text }));
  assert.deepEqual(sync.staged(u, 1).map((c) => c.body?.text), ["合法个人记忆"]);
  closeDatabaseForTest();
  for (const table of ["sync_map", "sync_dirty", "sync_flight", "sync_doc"]) {
    assert.equal(sql(`SELECT 1 FROM ${table} WHERE user_id=? AND gid=?`).get(u, gid), undefined, table);
  }
  assert.ok(sql("SELECT 1 FROM migrations WHERE name='memory-sync-global-items'").get());
  assert.equal(mem.getMemoryItem(u, bot.id)?.text, bot.text);
  mem.updateMemoryItem(u, bot.id, "更新旧条目");
  mem.purgeMemoryItem(u, bot.id);
  mem.addMemoryItem(u, "新 Bot 记忆", "agent", { botId: "bot_a" });
  closeDatabaseForTest();
  assert.deepEqual(sync.preparePush(u).map((c) => c.body?.text), ["合法个人记忆"]);
  assert.equal(sql("SELECT count(*) AS n FROM sync_map WHERE user_id=?").get(u)?.n, 1);
});

test("相近条目和真实共享 MCP 返回值不含个人或其他 Bot 内容，也不能按 ID 越界修改", () => {
  const u = "similar";
  const botId = "bot_a";
  const prefix = "每周五下午四点在会议室讨论项目进度";
  const personal = mem.addMemoryItem(u, prefix + "私人", "user");
  const other = mem.addMemoryItem(u, prefix + "其他", "agent", { botId: "bot_b" });
  const mine = mem.addMemoryItem(u, prefix + "本组", "agent", { botId });
  for (const sharedBot of [true, false]) {
    assert.deepEqual(mem.similarMemoryItems(u, prefix, undefined, { botId, sharedBot }), [mine]);
  }
  assert.deepEqual(mem.similarMemoryItems(u, prefix), [personal]);
  assert.deepEqual(mem.similarMemoryItems(u, prefix, undefined, { sharedBot: true }), []);
  const spec = memoryMcpSpawn(u, "test", { botId, sharedBot: true, convKey: "shared" });
  const calls = [
    { name: "remember", arguments: { text: prefix + "新增" } },
    { name: "forget", arguments: { id: personal.id, user_requested: true } },
    { name: "update_memory", arguments: { id: other.id, text: "越界" } },
    { name: "update_memory", arguments: { id: mine.id, text: "允许更新" } },
  ];
  const output = execFileSync(spec.command, spec.args, {
    env: { ...process.env, ...spec.env }, encoding: "utf8",
    input: calls.map((params, id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }) + "\n").join(""),
  });
  assert.doesNotMatch(output, /私人|其他/);
  assert.match(output, /本组/);
  assert.deepEqual(output.trim().split("\n").map((line) => !!JSON.parse(line).result.isError), [false, true, true, false]);
  assert.deepEqual(mem.getMemoryItem(u, personal.id), personal);
  assert.deepEqual(mem.getMemoryItem(u, other.id), other);
  assert.equal(mem.getMemoryItem(u, mine.id)?.text, "允许更新");
  const changes = mem.agentChangesSince(u, 0);
  assert.deepEqual([...changes.bots], [botId]);
  assert.equal(changes.convs.size, 0);
});

test("核心配额、活跃淘汰和重新激活在每个作用域内独立计算", () => {
  const u = "quota";
  const botId = "bot_quota";
  const { items, core } = mem.MEMORY_LIMITS;
  const seed = Array.from({ length: items }, (_, i) => ({
    text: "条目" + i, tier: i < core ? "core" : "active", updatedAt: i + 1,
  }));
  mem.importMemory(u, { format: mem.EXPORT_FORMAT, items: seed });
  const oldest = mem.listMemoryItems(u, "active").at(-1)!;
  assert.equal(mem.addMemoryItem(u, "独立核心", "agent", { tier: "core", botId }).tier, "core");
  mem.importMemory(u, { format: mem.EXPORT_FORMAT, items: seed.slice(1).map((i) => ({ ...i, botId })) });
  const added = mem.addMemoryEntry(u, "核心已满", "agent", { tier: "core", botId });
  assert.equal(added.item.tier, "active");
  assert.equal(added.evicted?.botId, botId);
  assert.equal(added.evicted?.text, oldest.text);
  assert.equal(mem.getMemoryItem(u, oldest.id)?.tier, "active");
  assert.equal(mem.readMemory(u).items.length, items);
  assert.deepEqual(mem.countMemoryItems(u), { core, active: items - core, archive: 0, trash: 0 });
  const again = mem.addMemoryEntry(u, oldest.text, "agent", { botId });
  assert.equal(again.created, false);
  assert.equal(again.evicted?.botId, botId);
  assert.equal(mem.listBotMemoryItems(u, botId).length, items);
  assert.equal(mem.addMemoryEntry(u, "新的个人记忆", "agent").evicted?.id, oldest.id);
  assert.deepEqual(mem.listMemoryItems(u, "archive").map((i) => i.id), [oldest.id]);
});

test("个人读取、日志、导出、整理与整顿不混入 Bot，旧文件按作用域去重和导入", () => {
  const u = "curate";
  const botId = "bot_c";
  const personal = mem.addMemoryItem(u, "个人条目", "agent");
  const bot = mem.addMemoryItem(u, "专属条目", "agent", { botId });
  const gone = mem.addMemoryItem(u, "已删除的专属条目", "agent", { botId });
  mem.removeMemoryItem(u, gone.id);
  assert.deepEqual(mem.listMemoryItems(u, "trash"), []);
  assert.deepEqual(mem.readMemory(u).items, [personal]);
  assert.deepEqual(mem.readMemoryLog(u).map((e) => e.itemId), [personal.id]);
  assert.doesNotMatch(JSON.stringify(mem.exportMemory(u)), /专属条目/);
  assert.doesNotMatch(curator.curatePrompt(mem.readMemory(u), []), /专属条目/);
  assert.doesNotMatch(curator.consolidatePrompt(mem.readMemory(u)), /专属条目/);
  curator.applyProposal(u, { update: [{ id: bot.id, text: "越界" }], remove: [bot.id] });
  const result = curator.applyConsolidation(u, {
    merge: [{ keep_id: personal.id, drop_ids: [bot.id], text: "混合" }],
    update: [{ id: bot.id, text: "越界" }], archive: [bot.id], remove: [bot.id],
  });
  assert.deepEqual(result, { merged: 0, updated: 0, archived: 0, removed: 0 });
  assert.deepEqual(mem.getMemoryItem(u, bot.id), bot);
  assert.deepEqual(mem.getMemoryItem(u, personal.id), personal);
  assert.ok(mem.addMemoryEntry(u, gone.text, "auto").created);
  const data = { format: mem.EXPORT_FORMAT, items: [bot, { ...personal, botId }, { ...bot, botId: undefined }] };
  assert.deepEqual(mem.importMemory(u, data), { added: 2, skipped: 1, about: false });
  assert.deepEqual(mem.listBotMemoryItems(u, botId).map((i) => i.text).sort(), [bot.text, personal.text].sort());
  assert.ok(mem.readMemory(u).items.some((i) => i.text === bot.text));
  mem.clearMemory(u);
  assert.deepEqual(mem.readMemory(u).items, []);
  assert.deepEqual(mem.getMemoryItem(u, bot.id), bot);
});

test("删除 Bot 清理所有者、成员私聊的归档、回收站与日志，保留其他作用域", () => {
  const { id: botId } = newBot("临时 Bot");
  const keep = mem.addMemoryItem(owner, "保留", "user");
  const other = mem.addMemoryItem(owner, "另一个 Bot", "user", { botId: "other" });
  const active = mem.addMemoryItem(owner, "活跃", "agent", { botId });
  const archive = mem.addMemoryItem(owner, "归档", "agent", { botId });
  const trash = mem.addMemoryItem(member, "回收站", "agent", { botId });
  mem.setMemoryTier(owner, archive.id, "archive");
  mem.removeMemoryItem(member, trash.id);
  assert.ok(deleteBot(owner, botId));
  assert.equal(sql("SELECT 1 FROM memory_items WHERE bot_id=?").get(botId), undefined);
  for (const i of [active, archive, trash]) assert.equal(sql("SELECT 1 FROM memory_log WHERE item_id=?").get(i.id), undefined);
  assert.deepEqual(mem.getMemoryItem(owner, keep.id), keep);
  assert.deepEqual(mem.getMemoryItem(owner, other.id), other);
});

test("群组静态配置变化才发 contextChanged，状态本/记忆发 dynamicContextChanged，拒绝 agent 密钥且提示限 4000 字", () => {
  const bot = newBot("群组助手");
  const { id } = channels.createBotChannel(owner, { name: "上下文", botIds: [bot.id] }, ["claude"]);
  const staticEvents: string[] = [];
  const dynamicEvents: string[] = [];
  const onStatic = (channelId: string) => staticEvents.push(channelId);
  const onDynamic = (channelId: string) => dynamicEvents.push(channelId);
  channels.botChannelEvents.on("contextChanged", onStatic);
  channels.botChannelEvents.on("dynamicContextChanged", onDynamic);
  try {
    channels.appendChannelMessage({ channelId: id, authorKind: "user", authorId: owner, authorName: "用户", text: "普通消息" });
    assert.throws(() => channels.addChannelMemory(id, "密码：abcd1234", "agent", bot.id), /密码或密钥/);
    assert.throws(() => channels.addChannelMemory(id, "sk-" + "A".repeat(30), "agent", bot.id), /密码或密钥/);
    assert.equal(channels.deleteChannelMemory(id, "不存在"), false);
    assert.equal(channels.clearChannelMemories(id), 0);
    assert.deepEqual(staticEvents, []);
    assert.deepEqual(dynamicEvents, []);
    channels.updateBotChannel(owner, id, { instructions: "群组指令" });
    channels.updateChannelNotebook(id, "新进度", owner);
    const saved = channels.addChannelMemory(id, "测试条目", "manual", owner);
    channels.addChannelMemory(id, "测试条目", "agent", bot.id);
    assert.ok(channels.deleteChannelMemory(id, saved.id));
    channels.addChannelMemory(id, "第二条", "manual", owner);
    assert.equal(channels.clearChannelMemories(id), 1);
    assert.deepEqual(staticEvents, [id]);
    assert.deepEqual(dynamicEvents, Array(6).fill(id));
  } finally {
    channels.botChannelEvents.off("contextChanged", onStatic);
    channels.botChannelEvents.off("dynamicContextChanged", onDynamic);
  }
  for (let i = 0; i < 12; i++) {
    const m = channels.addChannelMemory(id, "记录" + i + "号" + "甲".repeat(480), "agent", bot.id);
    sql("UPDATE memory_items SET updated_at=? WHERE id=?").run(i, m.id);
  }
  const prompt = channels.channelPromptBlock({ botRole: "channel", botChannelId: id, botId: bot.id })!;
  assert.match(prompt, /记录11号/);
  assert.doesNotMatch(prompt, /记录0号/);
  assert.match(prompt, /channel_memories/);
  const lines = prompt.split("\n").filter((line) => line.startsWith("- [cmem_"));
  assert.ok(lines.join("\n").length <= 4000);
  assert.equal(channels.listChannelMemories(id).length, 12);
});

test("Hub 按群组或 Bot 刷新，覆盖成员私聊与主会话，并支持按用户精准刷新", async () => {
  const bot = newBot("共享助手");
  const other = newBot("另一个助手");
  const channel = channels.createBotChannel(owner, { name: "热刷新", botIds: [bot.id, other.id] }, ["claude"]);
  const keys = channels.listChannelBots(channel.id).map((c) => c.convKey);
  const { member: addedMember } = addBotMember(owner, bot.id, member);
  const dm = addedMember.dmConvKey!;
  const related = [bot.mainConvKey, dm];
  const { live } = hub as unknown as { live: Map<string, { id: number; session: { dispose(): Promise<void> } }> };
  const all = [...keys, ...related, other.mainConvKey];
  try {
    all.forEach((key, id) => live.set(key, { id: id + 1, session: { dispose: async () => {} } }));
    // 状态本更新走增量尾注，不杀群内活进程（保住各 Bot 的前缀缓存）
    channels.updateChannelNotebook(channel.id, "下一轮增量同步", owner);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...live.keys()], all);
    // 静态群指令变更才刷新群组活进程
    channels.updateBotChannel(owner, channel.id, { instructions: "新版静态指令" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...live.keys()], [...related, other.mainConvKey]);
    // 仅刷新 member 时保留 owner 的主对话进程
    hub.botMemoryChanged(bot.id, new Set([member]));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...live.keys()], [bot.mainConvKey, other.mainConvKey]);
    // 不传 userIds 时刷新整个 Bot
    hub.botMemoryChanged(bot.id);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...live.keys()], [other.mainConvKey]);
  } finally {
    for (const key of all) live.delete(key);
  }
});
