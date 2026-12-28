import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-cache-test-"));
const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aim-cache-ws-"));
process.env.AGENT_LOFT_HOME = home;
fs.mkdirSync(path.join(home, "data"), { recursive: true });
fs.writeFileSync(
  path.join(home, "config.json"),
  JSON.stringify({
    workspaceRoot: wsRoot,
    agents: { claude: { enabled: true }, codex: { enabled: true } },
  }),
);

const { closeDatabaseForTest, database, dbPath } = await import("../src/core/db.js");
const { hub } = await import("../src/core/hub.js");
const { createUser } = await import("../src/core/users.js");
const { createBot, updateBot } = await import("../src/core/bots.js");
const {
  addChannelMemory,
  channelPromptBlock,
  createBotChannel,
  getChannelBot,
  getChannelBotEngineCursor,
  updateChannelNotebook,
} = await import("../src/core/bot-channels.js");
const {
  sendChannelMessage,
  startBotChannelOrchestrator,
  stopBotChannelOrchestrator,
} = await import("../src/core/bot-channel-orchestrator.js");
const { agentBinding, getConversation } = await import("../src/core/store.js");
import type { AgentDriver, AgentEvents, AgentSession, RuntimeInfo, SessionOptions, UserInput } from "../src/core/types.js";

type CallLog = {
  agent: string;
  createCount: number;
  lastOpts?: SessionOptions;
  inputs: string[];
};

const logs = new Map<string, CallLog>();
function getLog(agent: string): CallLog {
  let l = logs.get(agent);
  if (!l) {
    l = { agent, createCount: 0, inputs: [] };
    logs.set(agent, l);
  }
  return l;
}

function makeMockDriver(id: string, label: string, onTurn?: (opts: SessionOptions, input: UserInput) => void): AgentDriver {
  let seq = 0;
  return {
    id,
    label,
    capabilities: { effort: true, fork: true, cost: false, streaming: true },
    async start() {},
    async stop() {},
    createSession(opts: SessionOptions, events: AgentEvents): AgentSession {
      const log = getLog(id);
      log.createCount++;
      log.lastOpts = opts;
      let sid = opts.resumeId;
      return {
        get sessionId() {
          return sid;
        },
        send(input: UserInput) {
          log.inputs.push(input.text);
          queueMicrotask(() => {
            if (!sid) {
              sid = `${id}_sess_${++seq}`;
              events.onSessionId(sid);
            }
            onTurn?.(opts, input);
            events.onResult({ text: `[${id}] ok`, durationMs: 20 });
          });
        },
        async interrupt() {},
        async setModel() {},
        async describeRuntime(): Promise<RuntimeInfo> {
          return { model: opts.model ?? `${id}-default`, effort: "high" };
        },
        peekRuntime(): RuntimeInfo {
          return { model: opts.model ?? `${id}-default`, effort: "high" };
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
    async readHistory() {
      return [];
    },
    async listModels() {
      return [{ id: `${id}-default`, label: `${id}-default`, isDefault: true }];
    },
    async catalog() {
      return [{ id: `${id}-default`, label: `${id}-default`, isDefault: true }];
    },
    async defaults() {
      return { model: `${id}-default`, effort: "high" };
    },
    async statusLines() {
      return [];
    },
    diagnose(err) {
      return { kind: "unknown", chatMessage: String(err), consoleHint: String(err) };
    },
  };
}

const owner = createUser({ name: "owner-cache", password: "password-123", role: "admin" }).id;
let onClaudeTurn: ((opts: SessionOptions, input: UserInput) => void) | undefined;
hub.registerDriver(makeMockDriver("claude", "Claude", (o, i) => onClaudeTurn?.(o, i)));
hub.registerDriver(makeMockDriver("codex", "Codex"));
startBotChannelOrchestrator();

function waitResult(convKey: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      hub.off("event", onEv);
      reject(new Error(`等待 ${convKey} 回复超时`));
    }, 5000);
    const onEv = (env: { key: string; ev: { type: string; text?: string; message?: string } }) => {
      if (env.key !== convKey) return;
      if (env.ev.type === "result") {
        clearTimeout(timer);
        hub.off("event", onEv);
        resolve(env.ev.text ?? "");
      } else if (env.ev.type === "error") {
        clearTimeout(timer);
        hub.off("event", onEv);
        reject(new Error(env.ev.message ?? "error"));
      }
    };
    hub.on("event", onEv);
  });
}

test("群聊静态 systemPrompt 不含动态状态本/记忆，Bot B 改状态本和记忆不杀 Bot A 活进程，而是下一轮尾注增量同步", async () => {
  logs.clear();
  const botA = createBot(owner, { name: "莫斯", engine: "claude", soul: "架构师" }, ["claude", "codex"]);
  const botB = createBot(owner, { name: "阿莫", engine: "codex", soul: "发版助手" }, ["claude", "codex"]);
  const ch = createBotChannel(owner, { name: "缓存验证群", botIds: [botA.id, botB.id], instructions: "始终保持前缀稳定" }, ["claude", "codex"]);

  addChannelMemory(ch.id, "禁区：禁止直接改旧库索引", "manual", owner);
  updateChannelNotebook(ch.id, "当前版本：v0.2.269", owner);

  const cbA = getChannelBot(ch.id, botA.id)!;
  const cbB = getChannelBot(ch.id, botB.id)!;
  const convA = getConversation(cbA.convKey)!;

  // 1) 静态 systemPrompt（includeDynamic: false）不含状态本与记忆，变更前后字节级完全一致
  const staticBefore = channelPromptBlock(convA, { includeDynamic: false })!;
  assert.match(staticBefore, /始终保持前缀稳定/);
  assert.doesNotMatch(staticBefore, /v0\.2\.269/);
  assert.doesNotMatch(staticBefore, /禁止直接改旧库索引/);

  // 2) Turn 1: Bot A 首次发言，自动尾部注入初始状态本与记忆
  const pA1 = waitResult(cbA.convKey);
  await sendChannelMessage({ channelId: ch.id, userId: owner, text: "@莫斯 第一轮检查" });
  await pA1;
  assert.equal(getLog("claude").createCount, 1);
  assert.match(getLog("claude").inputs[0]!, /<channel-context-update>/);
  assert.match(getLog("claude").inputs[0]!, /v0\.2\.269/);
  assert.match(getLog("claude").inputs[0]!, /禁止直接改旧库索引/);

  // 3) Turn 2: 无变化时 Bot A 再次发言，不再重复注入状态本和记忆（0 冗余 token，不重建进程）
  const pA2 = waitResult(cbA.convKey);
  await sendChannelMessage({ channelId: ch.id, userId: owner, text: "@莫斯 第二轮追问" });
  await pA2;
  assert.equal(getLog("claude").createCount, 1, "同会话进程应保持复用");
  assert.doesNotMatch(getLog("claude").inputs[1]!, /<channel-context-update>/);

  // 4) Turn 3: Bot B 干活，且更新了群工作状态本和群记忆
  const pB1 = waitResult(cbB.convKey);
  await sendChannelMessage({ channelId: ch.id, userId: owner, text: "@阿莫 执行发版" });
  await pB1;
  updateChannelNotebook(ch.id, "当前版本：v0.2.270（已发布）", botB.id);
  addChannelMemory(ch.id, "新增约定：审批通知按会话合并", "agent", botB.id);

  // 静态 systemPrompt 依然字节级完全不变
  assert.equal(channelPromptBlock(convA, { includeDynamic: false }), staticBefore);

  // 5) Turn 4: 再叫 Bot A 干活 —— 活进程未被杀掉（createCount 仍是 1），仅在尾部增量注入新版状态本与记忆！
  const pA3 = waitResult(cbA.convKey);
  await sendChannelMessage({ channelId: ch.id, userId: owner, text: "@莫斯 第三轮接着干" });
  await pA3;
  assert.equal(getLog("claude").createCount, 1, "Bot B 改状态本和记忆绝不能杀掉 Bot A 的活进程");
  assert.match(getLog("claude").inputs[2]!, /<channel-context-update>/);
  assert.match(getLog("claude").inputs[2]!, /v0\.2\.270（已发布）/);
  assert.match(getLog("claude").inputs[2]!, /审批通知按会话合并/);

  // 6) 若 Bot A 本轮自己更新了状态本，下一轮不把自己的修改重复回显给自己
  onClaudeTurn = () => {
    updateChannelNotebook(ch.id, "当前版本：v0.2.271（莫斯自更新）", botA.id);
  };
  const pA4 = waitResult(cbA.convKey);
  await sendChannelMessage({ channelId: ch.id, userId: owner, text: "@莫斯 更新一下状态本" });
  await pA4;
  onClaudeTurn = undefined;
  const cursorAfterSelf = getChannelBotEngineCursor(ch.id, botA.id, "claude");
  assert.equal(cursorAfterSelf.notebookRev, 4);

  const pA5 = waitResult(cbA.convKey);
  await sendChannelMessage({ channelId: ch.id, userId: owner, text: "@莫斯 下一轮继续" });
  await pA5;
  assert.doesNotMatch(getLog("claude").inputs[4]!, /<channel-context-update>/);
});

test("跨引擎切换再切回（Codex → Claude → Codex）命中 contextHash 时设置 skipInitialContext=true，静态配置变更后自动失效重注", async () => {
  logs.clear();
  const bot = createBot(owner, { name: "切引擎测试", engine: "codex", soul: "原始人设" }, ["claude", "codex"]);
  const key = bot.mainConvKey;

  // 1) Codex 第 1 轮：新会话，skipInitialContext 不应为 true，跑完写入 contextHash
  const p1 = waitResult(key);
  hub.send(key, { text: "第一句", attachments: [] }, { channel: "web", channelId: "web", name: "Web" });
  await p1;
  assert.equal(getLog("codex").lastOpts?.skipInitialContext, undefined);
  const hash1 = agentBinding(getConversation(key)!, "codex").contextHash;
  assert.ok(hash1 && hash1.length === 16);

  // 2) 切到 Claude 跑一轮，再切回 Codex
  await hub.switchEngine(key, { agent: "claude" });
  const p2 = waitResult(key);
  hub.send(key, { text: "第二句交给 Claude", attachments: [] }, { channel: "web", channelId: "web", name: "Web" });
  await p2;

  await hub.switchEngine(key, { agent: "codex" });
  const p3 = waitResult(key);
  hub.send(key, { text: "第三句切回 Codex", attachments: [] }, { channel: "web", channelId: "web", name: "Web" });
  await p3;
  assert.equal(getLog("codex").lastOpts?.skipInitialContext, true, "切回已有 sessionId 且静态上下文未变时应跳过重复全量注入");

  // 3) 修改 Bot 静态人设后，再切走并切回 Codex：contextHash 变化，skipInitialContext 应自动变回 false/undefined
  updateBot(owner, bot.id, { soul: "修改后的新人设" });
  await hub.switchEngine(key, { agent: "claude" });
  await hub.switchEngine(key, { agent: "codex" });
  const p4 = waitResult(key);
  hub.send(key, { text: "第四句人设已变", attachments: [] }, { channel: "web", channelId: "web", name: "Web" });
  await p4;
  assert.equal(getLog("codex").lastOpts?.skipInitialContext, undefined, "静态人设变化后必须重新注入上下文");
  assert.notEqual(agentBinding(getConversation(key)!, "codex").contextHash, hash1);
});

test("旧库迁移：bot_channel_bot_engines 缺少 notebook_rev / memory_sig 列时平滑升级", () => {
  closeDatabaseForTest();
  const raw = new DatabaseSync(dbPath);
  raw.exec("DROP TABLE IF EXISTS bot_channel_bot_engines");
  raw.exec(`
    CREATE TABLE bot_channel_bot_engines (
      channel_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      topic_id TEXT NOT NULL DEFAULT '',
      engine TEXT NOT NULL,
      through_seq INTEGER NOT NULL DEFAULT 0,
      summary_version INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, bot_id, topic_id, engine)
    )
  `);
  raw.close();

  const migrated = database();
  const cols = (migrated.prepare("PRAGMA table_info(bot_channel_bot_engines)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("notebook_rev"));
  assert.ok(cols.includes("memory_sig"));
});

test.after(() => {
  stopBotChannelOrchestrator();
  closeDatabaseForTest();
  try {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(wsRoot, { recursive: true, force: true });
  } catch {}
});
