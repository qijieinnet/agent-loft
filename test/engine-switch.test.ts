import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-engine-switch-"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "aim-engine-switch-ws-"));
process.env.AGENT_LOFT_HOME = home;
fs.mkdirSync(path.join(home, "data"), { recursive: true });
fs.writeFileSync(
  path.join(home, "config.json"),
  JSON.stringify({
    workspaceRoot: root,
    agents: {
      claude: { enabled: true },
      codex: { enabled: true },
      pi: { enabled: true },
      agy: { enabled: true },
    },
  }),
);

const { closeDatabaseForTest, database, dbPath } = await import("../src/core/db.js");
const { hub } = await import("../src/core/hub.js");
const { ensureConversation, getConversation, updateAgentBinding, updateConversation } = await import("../src/core/store.js");
const { listConvMessages } = await import("../src/core/conv-messages.js");
const { isRecoverableSessionError } = await import("../src/core/handoff.js");
const { createUser, getUser } = await import("../src/core/users.js");
const { addBotMember, createBot, ensureMemberDmConv, getBot, setBotDefaultEngine } = await import("../src/core/bots.js");
const {
  addBotToChannel,
  advanceChannelBotEngineCursor,
  appendChannelMessage,
  createBotChannel,
  createChannelTopic,
  ensureChannelBotConversation,
  getChannelBot,
  getChannelBotEngineCursor,
} = await import("../src/core/bot-channels.js");
const { buildChannelTurnPrompt } = await import("../src/core/bot-channel-orchestrator.js");
import type { AgentDriver, AgentEvents, AgentSession, HistoryMessage, ModelInfo, RuntimeInfo, UserInput } from "../src/core/types.js";

function waitUntil(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() > end) return reject(new Error("等待异步条件超时"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

type MockSessionCall = {
  agent: string;
  resumeId?: string;
  model?: string;
  effort?: string;
  text: string;
};

function makeMockDriver(
  id: string,
  label: string,
  opts: {
    models?: ModelInfo[];
    preloadedHistory?: Record<string, HistoryMessage[]>;
    failNext?: () => Error | null;
    deferReply?: () => boolean;
  } = {},
) {
  const calls: MockSessionCall[] = [];
  const pendingReplies: Array<() => void> = [];
  let seq = 0;
  let readHistoryError: Error | null = null;
  const driver: AgentDriver = {
    id,
    label,
    capabilities: { effort: true, fork: true, cost: false, streaming: true },
    async start() {},
    async stop() {},
    createSession(sessionOpts, events: AgentEvents): AgentSession {
      let sid = sessionOpts.resumeId;
      let curModel = sessionOpts.model ?? opts.models?.[0]?.id;
      let curEffort = sessionOpts.effort;
      return {
        get sessionId() {
          return sid;
        },
        send(input: UserInput) {
          calls.push({ agent: id, resumeId: sid, model: curModel, effort: curEffort, text: input.text });
          const finish = () => {
            const fail = opts.failNext?.();
            if (fail) {
              events.onError(fail);
              return;
            }
            if (!sid) {
              sid = `${id}_sess_${++seq}`;
              events.onSessionId(sid);
            }
            events.onStep("note", `${id} step`);
            const reply = `[${id}:${curModel ?? "default"}] ok`;
            events.onText(reply);
            events.onResult({ text: reply, durationMs: 12 });
          };
          if (opts.deferReply?.()) {
            pendingReplies.push(finish);
          } else {
            queueMicrotask(finish);
          }
        },
        async interrupt() {},
        async setModel(model?: string, effort?: string) {
          if (model !== undefined) curModel = model;
          if (effort !== undefined) curEffort = effort;
        },
        async describeRuntime(): Promise<RuntimeInfo> {
          return { model: curModel, effort: curEffort };
        },
        peekRuntime(): RuntimeInfo {
          return { model: curModel, effort: curEffort };
        },
        async dispose() {},
      };
    },
    async listSessions() {
      return [];
    },
    async sessionExists() {
      return true;
    },
    async readHistory(sessionId: string) {
      if (readHistoryError) throw readHistoryError;
      return opts.preloadedHistory?.[sessionId] ?? [];
    },
    async listModels() {
      return opts.models ?? [{ id: `${id}-m1`, label: `${label} M1`, efforts: ["low", "high"], isDefault: true }];
    },
    async catalog() {
      return opts.models ?? [{ id: `${id}-m1`, label: `${label} M1`, efforts: ["low", "high"], isDefault: true }];
    },
    async defaults() {
      return { model: `${id}-m1`, effort: "high" };
    },
    async statusLines() {
      return [];
    },
    diagnose(err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/quota|rate limit/i.test(msg)) return { kind: "quota", chatMessage: msg, consoleHint: msg };
      if (/not logged in|unauthorized api key/i.test(msg)) return { kind: "auth", chatMessage: msg, consoleHint: msg };
      return { kind: "unknown", chatMessage: msg, consoleHint: msg };
    },
  };
  return {
    driver,
    calls,
    pendingReplies,
    setReadHistoryError(err: Error | null) {
      readHistoryError = err;
    },
  };
}

let claudeNextFail: Error | null = null;
let claudeDefer = false;
const claudeMock = makeMockDriver("claude", "Claude", {
  models: [
    { id: "claude-sonnet", label: "Sonnet", efforts: ["low", "medium", "high"], isDefault: true },
    { id: "claude-opus", label: "Opus", efforts: ["medium", "high"] },
  ],
  preloadedHistory: {
    legacy_claude_1: [
      { role: "user", text: "老会话原始需求", ts: 1000 },
      { role: "assistant", text: "老会话已完成初始化", ts: 2000 },
    ],
  },
  failNext: () => {
    const e = claudeNextFail;
    claudeNextFail = null;
    return e;
  },
  deferReply: () => claudeDefer,
});
const codexMock = makeMockDriver("codex", "Codex", {
  models: [{ id: "gpt-5.4", label: "GPT-5.4", efforts: ["low", "high"], isDefault: true }],
});
const piMock = makeMockDriver("pi", "Pi", {
  models: [{ id: "pi-fast", label: "Pi Fast", isDefault: true }],
});
const agyMock = makeMockDriver("agy", "Antigravity", {
  models: [{ id: "gemini-3.1", label: "Gemini 3.1", isDefault: true }],
});

hub.registerDriver(claudeMock.driver);
hub.registerDriver(codexMock.driver);
hub.registerDriver(piMock.driver);
hub.registerDriver(agyMock.driver);

const admin = getUser(createUser({ name: "admin", password: "password-1", role: "admin" }).id)!;
const member = getUser(createUser({ name: "member", password: "password-2", role: "member" }).id)!;

test("Phase 1+2：老会话按需回填 conv_messages + 原位跨引擎切供应商与切回增量接力", async () => {
  const key = "web:switch_test_1";
  ensureConversation({ key, channel: "web", channelId: "web", agent: "claude", owner: admin.id });
  updateAgentBinding(key, "claude", { sessionId: "legacy_claude_1" });

  // 1) 首次切引擎前自动回填老历史到 conv_messages
  const sw1 = await hub.switchEngine(key, { agent: "codex", model: "gpt-5.4", actorId: admin.id });
  assert.equal(sw1.info.agent, "codex");
  assert.equal(sw1.info.model, "gpt-5.4");
  assert.equal(sw1.deferred, undefined);

  // 即使旧引擎后续 readHistory 失败（模拟换账号/卸载旧 CLI），宿主 conv_messages 仍完整保留老历史
  claudeMock.setReadHistoryError(new Error("old cli home deleted"));
  const histAfterSwitch = await hub.history(key);
  assert.equal(histAfterSwitch.length, 2);
  assert.equal(histAfterSwitch[0]!.text, "老会话原始需求");
  assert.equal(histAfterSwitch[0]!.agent, "claude");
  assert.equal(histAfterSwitch[1]!.text, "老会话已完成初始化");

  // 2) 在 codex 发消息：应收到从 claude 打包过来的跨引擎上下文
  codexMock.calls.length = 0;
  hub.send(key, { text: "请用 codex 继续写测试", attachments: [] }, { channel: "web", channelId: "web", name: "admin" });
  await waitUntil(() => listConvMessages(key).length === 4);
  assert.equal(codexMock.calls.length, 1);
  assert.match(codexMock.calls[0]!.text, /老会话原始需求/);
  assert.match(codexMock.calls[0]!.text, /老会话已完成初始化/);
  assert.match(codexMock.calls[0]!.text, /请用 codex 继续写测试/);
  assert.equal(codexMock.calls[0]!.model, "gpt-5.4");

  // 3) 切回 claude：保留原 legacy_claude_1 sessionId，且仅注入 codex 期间的增量对话（不含更早的老历史）
  const sw2 = await hub.switchEngine(key, { agent: "claude", model: "claude-opus", actorId: admin.id });
  assert.equal(sw2.info.agent, "claude");
  assert.equal(sw2.info.sessionId, "legacy_claude_1");

  claudeMock.calls.length = 0;
  hub.send(key, { text: "切回 claude 做收尾", attachments: [] }, { channel: "web", channelId: "web", name: "admin" });
  await waitUntil(() => listConvMessages(key).length === 6);
  assert.equal(claudeMock.calls.length, 1);
  assert.equal(claudeMock.calls[0]!.resumeId, "legacy_claude_1");
  assert.match(claudeMock.calls[0]!.text, /期间新增的对话/);
  assert.match(claudeMock.calls[0]!.text, /请用 codex 继续写测试/);
  assert.doesNotMatch(claudeMock.calls[0]!.text, /老会话原始需求/);

  // 完整时间线保留了两种引擎的消息和各自标记
  const all = listConvMessages(key);
  assert.deepEqual(
    all.map((m) => `${m.role}:${m.agent}`),
    ["user:claude", "assistant:claude", "user:codex", "assistant:codex", "user:claude", "assistant:claude"],
  );
  claudeMock.setReadHistoryError(null);
});

test("Phase 1：换账号/原生 session 失效自动自愈重试，配额/鉴权错误绝不误重试", async () => {
  assert.equal(isRecoverableSessionError(new Error("Session abc not found")), true);
  assert.equal(isRecoverableSessionError(new Error("thread does not belong to current account")), true);
  assert.equal(isRecoverableSessionError(new Error("quota reached"), "quota"), false);
  assert.equal(isRecoverableSessionError(new Error("not logged in"), "auth"), false);

  const key = "web:auto_heal_test";
  ensureConversation({ key, channel: "web", channelId: "web", agent: "claude", owner: admin.id });

  // 第一轮建立正常 session
  claudeMock.calls.length = 0;
  hub.send(key, { text: "第一句记住暗号 9527", attachments: [] }, { channel: "web", channelId: "web", name: "admin" });
  await waitUntil(() => listConvMessages(key).length === 2);
  const oldSid = getConversation(key)!.perAgent.claude!.sessionId;
  assert.ok(oldSid);

  // 第二轮模拟换账号导致旧 session 不可用
  claudeNextFail = new Error(`Session ${oldSid} not found (account mismatch)`);
  claudeMock.calls.length = 0;
  hub.send(key, { text: "暗号是多少？", attachments: [] }, { channel: "web", channelId: "web", name: "admin" });
  await waitUntil(() => listConvMessages(key).length === 4);

  // 应该调用了 2 次：第 1 次带旧 sessionId 失败，第 2 次清旧 sessionId + 注入历史自动自愈成功
  assert.equal(claudeMock.calls.length, 2);
  assert.equal(claudeMock.calls[0]!.resumeId, oldSid);
  assert.equal(claudeMock.calls[1]!.resumeId, undefined);
  assert.match(claudeMock.calls[1]!.text, /原底层会话因账号变更或会话过期已重置/);
  assert.match(claudeMock.calls[1]!.text, /第一句记住暗号 9527/);
  assert.match(claudeMock.calls[1]!.text, /暗号是多少？/);

  // conv_messages 中用户消息不能重复写入
  const msgs = listConvMessages(key);
  assert.equal(msgs.filter((m) => m.role === "user").length, 2);
  assert.notEqual(getConversation(key)!.perAgent.claude!.sessionId, oldSid);
});

test("Phase 2：运行中切引擎不强杀当前轮次（deferred），完成后下一轮自动用新引擎", async () => {
  const key = "web:deferred_switch_test";
  ensureConversation({ key, channel: "web", channelId: "web", agent: "claude", owner: admin.id });

  claudeDefer = true;
  claudeMock.calls.length = 0;
  codexMock.calls.length = 0;
  hub.send(key, { text: "正在跑的任务", attachments: [] }, { channel: "web", channelId: "web", name: "admin" });
  await waitUntil(() => claudeMock.pendingReplies.length === 1);

  const sw = await hub.switchEngine(key, { agent: "codex", model: "gpt-5.4", actorId: admin.id });
  assert.equal(sw.deferred, true);
  assert.equal(sw.info.agent, "codex");

  // 放行旧轮次完成
  claudeDefer = false;
  claudeMock.pendingReplies.shift()!();
  await waitUntil(() => listConvMessages(key).length === 2 && !hub.isBusy(key));

  // 下一轮应由 codex 执行
  hub.send(key, { text: "下一轮用新引擎", attachments: [] }, { channel: "web", channelId: "web", name: "admin" });
  await waitUntil(() => listConvMessages(key).length === 4);
  assert.equal(codexMock.calls.length, 1);
  assert.match(codexMock.calls[0]!.text, /正在跑的任务/);
});

test("Phase 2：共享 Bot 成员切引擎严格隔离，且仅所有者可设为默认引擎", async () => {
  const bot = createBot(admin.id, { name: "共享研发", engine: "claude" }, ["claude", "codex", "agy"]);
  addBotMember(admin.id, bot.id, member.id);
  const dmKey = ensureMemberDmConv(bot.id, member.id);
  assert.ok(dmKey);

  // 成员切自己私聊的引擎，不影响 Bot 全局默认与所有者主对话
  await hub.switchEngine(dmKey, { agent: "codex", model: "gpt-5.4", actorId: member.id });
  assert.equal(getConversation(dmKey)!.agent, "codex");
  assert.equal(getBot(bot.id)!.engine, "claude");
  assert.equal(getConversation(bot.mainConvKey)!.agent, "claude");

  // 成员无权改 Bot 默认引擎
  assert.throws(() => setBotDefaultEngine(member.id, bot.id, "codex", ["claude", "codex", "pi"]), /只有 Bot 所有者/);
  // 未绑个人账号的 agy 也会被权限拦截
  assert.throws(() => setBotDefaultEngine(admin.id, bot.id, "agy", ["claude", "codex", "pi", "agy"]), /无权使用所选引擎/);

  // 所有者把默认引擎改为 pi，不影响成员已经切好的 codex 私聊
  setBotDefaultEngine(admin.id, bot.id, "pi", ["claude", "codex", "pi"]);
  assert.equal(getBot(bot.id)!.engine, "pi");
  assert.equal(getConversation(dmKey)!.agent, "codex");
});

test("Phase 3：群聊按引擎分槽同步游标 + 并行话题独立引擎 + 只读话题约束", async () => {
  const bot = createBot(admin.id, { name: "莫斯测试", engine: "claude" }, ["claude", "codex", "agy"]);
  const ch = createBotChannel(admin.id, { name: "切引擎群", botIds: [bot.id] }, ["claude", "codex", "agy"]);
  const cb = getChannelBot(ch.id, bot.id)!;

  // 1) 主线第 1 轮在 claude 执行
  const m1 = appendChannelMessage({ channelId: ch.id, authorKind: "user", authorId: admin.id, authorName: "管理员", text: "第一轮需求" });
  const r1 = appendChannelMessage({ channelId: ch.id, authorKind: "bot", authorId: bot.id, authorName: bot.name, text: "claude 第一轮完成", engine: "claude", model: "claude-sonnet" });
  advanceChannelBotEngineCursor(ch.id, bot.id, "claude", r1.seq, ch.summaryVersion);

  // 2) 原位切到 codex，发送第 2 轮：codex 游标为 0，应拿到第 1 轮完整历史
  await hub.switchEngine(cb.convKey, { agent: "codex", model: "gpt-5.4", actorId: admin.id });
  const m2 = appendChannelMessage({ channelId: ch.id, authorKind: "user", authorId: admin.id, authorName: "管理员", text: "第二轮用 codex 审一下" });
  const promptForCodex = buildChannelTurnPrompt({
    channel: ch,
    cb,
    triggerMsg: m2,
    upToSeq: m2.seq,
    directInstruction: m2.text,
    senderLabel: "管理员",
    isLeadRouting: false,
  });
  assert.match(promptForCodex, /第一轮需求/);
  assert.match(promptForCodex, /claude 第一轮完成/);

  const r2 = appendChannelMessage({ channelId: ch.id, authorKind: "bot", authorId: bot.id, authorName: bot.name, text: "codex 审核意见", engine: "codex", model: "gpt-5.4" });
  advanceChannelBotEngineCursor(ch.id, bot.id, "codex", r2.seq, ch.summaryVersion);

  // 3) 切回 claude，发送第 3 轮：claude 游标在 r1.seq，仅应增量拿到第 2 轮，不重复带第 1 轮
  await hub.switchEngine(cb.convKey, { agent: "claude", actorId: admin.id });
  const m3 = appendChannelMessage({ channelId: ch.id, authorKind: "user", authorId: admin.id, authorName: "管理员", text: "第三轮回 claude 改代码" });
  const promptBackToClaude = buildChannelTurnPrompt({
    channel: ch,
    cb,
    triggerMsg: m3,
    upToSeq: m3.seq,
    directInstruction: m3.text,
    senderLabel: "管理员",
    isLeadRouting: false,
  });
  assert.doesNotMatch(promptBackToClaude, /第一轮需求/);
  assert.match(promptBackToClaude, /第二轮用 codex 审一下/);
  assert.match(promptBackToClaude, /codex 审核意见/);
  assert.equal(getChannelBotEngineCursor(ch.id, bot.id, "codex").throughSeq, r2.seq);

  // 4) 并行只读话题：禁止切到不支持只读的 pi，但允许切到 codex 且不影响主线 claude
  const readTopic = createChannelTopic(admin.id, ch.id, { title: "只读审阅", mode: "read" });
  const readConvKey = ensureChannelBotConversation(ch, getBot(bot.id)!, readTopic.id);
  await assert.rejects(
    () => hub.switchEngine(readConvKey, { agent: "pi", actorId: admin.id }),
    /暂不支持只读/,
  );
  await hub.switchEngine(readConvKey, { agent: "codex", model: "gpt-5.4", actorId: admin.id });
  assert.equal(getConversation(readConvKey)!.agent, "codex");
  assert.equal(getConversation(cb.convKey)!.agent, "claude");
});

test("旧库平滑迁移：无 conv_messages、无 bot_channel_bot_engines、bot_channel_messages 无 engine/model 列时正常启动", () => {
  closeDatabaseForTest();
  const raw = new DatabaseSync(dbPath);
  raw.exec("DROP TABLE IF EXISTS conv_messages");
  raw.exec("DROP TABLE IF EXISTS bot_channel_bot_engines");
  // 重建一份老版 bot_channel_messages（不含 engine / model 列）验证 ALTER TABLE 平滑升级
  raw.exec(`
    DROP TABLE IF EXISTS bot_channel_messages;
    CREATE TABLE bot_channel_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      channel_id TEXT NOT NULL,
      author_kind TEXT NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      text TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      topic_id TEXT,
      reply_to_id TEXT,
      quote_text TEXT,
      collaboration_json TEXT,
      intro_length INTEGER,
      target_bot_ids_json TEXT NOT NULL DEFAULT '[]',
      task_id TEXT,
      conv_key TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      steps_json TEXT NOT NULL DEFAULT '[]',
      footer TEXT,
      changes_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  raw.close();

  const migrated = database();
  const cols = (migrated.prepare("PRAGMA table_info(bot_channel_messages)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("engine"));
  assert.ok(cols.includes("model"));
  const tables = (migrated.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
  assert.ok(tables.includes("conv_messages"));
  assert.ok(tables.includes("bot_channel_bot_engines"));
});

test.after(() => {
  closeDatabaseForTest();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});
