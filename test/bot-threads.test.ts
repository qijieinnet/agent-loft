import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-threads-")));
process.env.AGENT_LOFT_HOME = home;
const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { createUser, getUser } = await import("../src/core/users.js");
const { getConversation, updateConversation } = await import("../src/core/store.js");
const { canSeeConv } = await import("../src/channels/web/access.js");
const { appendRecords, readRecords } = await import("../src/core/chat-history.js");
const { setMemoryOptions, addMemoryEntry } = await import("../src/core/memory.js");
const { sessionMemory } = await import("../src/core/personal.js");
const { buildBotSummary } = await import("../src/channels/web/bots-api.js");
const { hub } = await import("../src/core/hub.js");
const { interactions } = await import("../src/core/interactions.js");
const {
  createBot, addBotMember, createBotThread, getBotForUser, listBotThreads, updateBotThread,
  deleteBotThread, updateBot, deleteBot, botConvKeysForUser, botPromptBlock, updateNotebook,
} = await import("../src/core/bots.js");

loadConfig();
const workspaceRoot = path.join(home, "workspace");
fs.mkdirSync(workspaceRoot);
saveConfig({ ...structuredClone(config()), workspaceRoot });
const admin = getUser(createUser({ name: "thread-admin", password: "password-1", role: "admin" }).id)!;
const member = getUser(createUser({ name: "thread-member", password: "password-1" }).id)!;
const enabled = ["claude", "codex"];

test("并行窗口按创建者隔离，沿用 Bot 记忆和状态本，归档保留索引，删除清理索引", async () => {
  const bot = createBot(admin.id, { engine: "claude", soul: "直接回答" }, enabled);
  await assert.rejects(createBotThread(bot.id, member.id), /找不到/);
  addBotMember(admin.id, bot.id, member.id);
  updateNotebook(bot.id, "管理员私有进度", admin.id, undefined, admin.id);
  updateNotebook(bot.id, "项目进度", member.id, undefined, member.id);
  setMemoryOptions(member.id, { enabled: true });
  addMemoryEntry(member.id, "窗口共享的偏好", "user", { botId: bot.id });
  const a = await createBotThread(bot.id, member.id);
  const b = await createBotThread(bot.id, member.id, { title: "调查" });
  assert.match(a.key, /^web:bot-th-[a-f0-9]{12}$/);
  assert.equal(a.botRole, "thread");
  assert.equal(a.title, "新窗口");
  assert.equal(a.titleAuto, true);
  assert.equal(b.titleAuto, false);
  assert.equal(a.cwd, getConversation(bot.mainConvKey)!.cwd);
  assert.notEqual(a.perAgent, b.perAgent);
  assert.match(botPromptBlock(a)!, /直接回答/);
  assert.match(botPromptBlock(a)!, /项目进度/);
  assert.doesNotMatch(botPromptBlock(a)!, /管理员私有进度/);
  assert.match(sessionMemory(a)!.prompt, /窗口共享的偏好/);
  assert.equal(canSeeConv(admin, a), false);
  assert.equal(canSeeConv(member, a), true);
  assert.deepEqual(listBotThreads(bot.id, admin.id), []);
  assert.deepEqual(listBotThreads(bot.id, member.id), [a, b]);
  assert.throws(() => updateBotThread(bot.id, admin.id, a.key, { archived: true }));
  assert.throws(() => updateBotThread(bot.id, admin.id, bot.mainConvKey, { title: "越权" }));
  await assert.rejects(deleteBotThread(bot.id, admin.id, a.key));
  await assert.rejects(deleteBotThread(bot.id, admin.id, bot.mainConvKey));
  const other = createBot(member.id, { engine: "claude" }, enabled);
  await assert.rejects(deleteBotThread(other.id, member.id, a.key));
  appendRecords(member.id, [{ k: a.key, a: a.agent, r: "u", t: "原始记录", ts: Date.now() }]);
  updateBotThread(bot.id, member.id, a.key, { title: "重命名", archived: true });
  assert.equal(a.titleAuto, false);
  assert.equal(a.title, "重命名");
  assert.ok(a.botThreadArchivedAt);
  assert.equal(a.hidden, undefined);
  assert.equal(readRecords(member.id)[0]?.t, "原始记录");
  assert.deepEqual(listBotThreads(bot.id, member.id), [b]);
  assert.deepEqual(listBotThreads(bot.id, member.id, { includeArchived: true }), [a, b]);
  updateBot(admin.id, bot.id, { engine: "codex" }, enabled);
  assert.equal(b.agent, "codex");
  assert.equal(a.agent, "claude");
  updateBotThread(bot.id, member.id, a.key, { archived: false });
  assert.equal(a.agent, "codex");
  assert.equal(a.botThreadArchivedAt, undefined);
  await deleteBotThread(bot.id, member.id, a.key);
  assert.equal(getConversation(a.key), undefined);
  assert.deepEqual(readRecords(member.id), []);
  deleteBot(admin.id, bot.id);
  assert.ok(getConversation(b.key), "删除 Bot 保留历史");
});

test("Bot 状态汇总只计入本人的活跃窗口", async (t) => {
  const bot = createBot(admin.id, { engine: "claude" }, enabled);
  addBotMember(admin.id, bot.id, member.id);
  const a = await createBotThread(bot.id, admin.id);
  const activeAt = Date.now() + 10000;
  updateConversation(a.key, { activeAt, resultAt: activeAt });
  const pending = interactions.create(a.key, { kind: "approval", title: "写文件", detail: "a.ts", allowSession: true }, 10000);
  t.after(() => interactions.cancelAll(a.key, "测试结束"));
  t.mock.method(hub, "isBusy", (key: string) => key === a.key);
  const summary = (userId: string) => {
    const found = getBotForUser(userId, bot.id)!;
    return buildBotSummary(userId, found.bot, found.membership, found.members);
  };
  const found = getBotForUser(admin.id, bot.id)!;
  assert.ok(botConvKeysForUser(found.bot, found.membership).includes(a.key));
  const mine = summary(admin.id);
  assert.equal(mine.activeAt, activeAt);
  assert.equal(mine.pending, 1);
  assert.equal(mine.busy, true);
  assert.equal(mine.threads[0]?.unread, true);
  assert.equal(mine.threads[0]?.pending, 1);
  assert.equal(mine.threads[0]?.busy, true);
  assert.equal(summary(member.id).busy, false);
  assert.equal(summary(member.id).pending, 0);
  updateConversation(a.key, { resultReadAt: { [admin.id]: activeAt } });
  assert.equal(summary(admin.id).threads[0]?.unread, false);
  updateBotThread(bot.id, admin.id, a.key, { archived: true });
  assert.equal(summary(admin.id).archivedThreadCount, 1);
  assert.equal(summary(admin.id).pending, 0);
  assert.equal(summary(admin.id).busy, false);
  assert.ok(summary(admin.id).activeAt < activeAt);
  interactions.cancelAll(a.key, "测试结束");
  await pending;
});

test("并行窗口支持指定基线，换引擎保留工作树，删除拒绝覆盖脏改动", async () => {
  const cwd = path.join(workspaceRoot, "project");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org", ...args], { cwd });
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "init");
  git("branch", "base");
  const bot = createBot(admin.id, { engine: "claude", cwd }, enabled);
  await assert.rejects(createBotThread(bot.id, admin.id, { cwd: home }), /工作目录/);
  await assert.rejects(createBotThread(bot.id, admin.id, { worktree: true, baseBranch: "missing" }), /分支/);
  const c = await createBotThread(bot.id, admin.id, { worktree: true, baseBranch: "base" });
  const wt = c.worktree!;
  assert.equal(wt.baseBranch, "base");
  assert.equal(c.cwd, wt.root);
  updateBot(admin.id, bot.id, { engine: "codex", cwd: workspaceRoot }, enabled);
  assert.equal(c.agent, "codex");
  assert.equal(c.cwd, wt.root);
  const dirty = path.join(wt.root, "dirty.txt");
  fs.writeFileSync(dirty, "test");
  await assert.rejects(deleteBotThread(bot.id, admin.id, c.key), /未提交/);
  assert.ok(getConversation(c.key));
  assert.ok(fs.existsSync(dirty));
  fs.unlinkSync(dirty);
  await deleteBotThread(bot.id, admin.id, c.key);
  assert.equal(fs.existsSync(wt.root), false);
  assert.equal(getConversation(c.key), undefined);
});

test("主会话与两个窗口在任一轮完成前都能接收输入，归档不重启其他进程", { timeout: 10000 }, async (t) => {
  const started = new Set<string>();
  const disposed = new Set<string>();
  let notify!: () => void;
  const ready = new Promise<void>((resolve) => { notify = resolve; });
  hub.registerDriver({
    id: "claude", label: "并发测试", capabilities: { effort: false, fork: false, cost: false, streaming: true },
    start: async () => {}, stop: async () => {},
    createSession: () => {
      const sessionId = crypto.randomUUID();
      return {
        sessionId,
        send: () => {
          started.add(sessionId);
          if (started.size === 3) notify();
        },
        interrupt: async () => {}, setModel: async () => {}, describeRuntime: async () => ({}),
        dispose: async () => { disposed.add(sessionId); },
      };
    },
    readHistory: async () => [], listSessions: async () => [], sessionExists: async () => true,
    listModels: async () => [], catalog: async () => [], defaults: async () => ({}), statusLines: async () => [],
    diagnose: () => ({ kind: "test", chatMessage: "test", consoleHint: "" }),
  });
  const bot = createBot(admin.id, { engine: "claude" }, enabled);
  const main = hub.session(bot.mainConvKey);
  const first = await createBotThread(bot.id, admin.id);
  const second = await createBotThread(bot.id, admin.id, { title: "自定标题" });
  const keys = [bot.mainConvKey, first.key, second.key];
  t.after(async () => { await Promise.all(keys.map((key) => hub.drop(key, "测试结束"))); });
  updateBotThread(bot.id, admin.id, second.key, { archived: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disposed.size, 0);
  assert.equal(hub.session(bot.mainConvKey), main);
  updateBotThread(bot.id, admin.id, second.key, { archived: false });
  for (const key of keys) hub.send(key, { text: "首条输入", attachments: [] }, { channel: "web", channelId: "web" });
  await ready;
  assert.ok(keys.every((key) => hub.isBusy(key)));
  assert.equal(first.title, "首条输入");
  assert.equal(second.title, "自定标题");
});

test("旧库 bot_notebooks 无 user_id 列时启动平滑迁移，不因索引创建顺序报 no such column: user_id", () => {
  const legacyHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-legacy-nb-")));
  try {
    const out = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `import { DatabaseSync } from "node:sqlite";
         import fs from "node:fs";
         import path from "node:path";
         const dataDir = path.join(process.env.AGENT_LOFT_HOME, "data");
         fs.mkdirSync(dataDir, { recursive: true });
         const raw = new DatabaseSync(path.join(dataDir, "agent-loft.db"));
         raw.exec(\`
           CREATE TABLE bots (
             id TEXT PRIMARY KEY, owner TEXT NOT NULL, expert_id TEXT NOT NULL,
             name TEXT NOT NULL, main_conv_key TEXT NOT NULL, shared_conv_key TEXT,
             archived_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
           );
           CREATE TABLE bot_notebooks (
             bot_id TEXT PRIMARY KEY,
             content TEXT NOT NULL DEFAULT '',
             rev INTEGER NOT NULL DEFAULT 1,
             updated_at INTEGER NOT NULL,
             updated_by TEXT NOT NULL DEFAULT 'user'
           );
           INSERT INTO bots (id, owner, expert_id, name, main_conv_key, shared_conv_key, created_at, updated_at)
           VALUES ('bot_old', 'u_owner', 'claude', '旧机器人', 'web:old', 'web:old-shared', 1, 1);
           INSERT INTO bot_notebooks (bot_id, content, rev, updated_at, updated_by)
           VALUES ('bot_old', '历史工作状态本', 3, 100, 'user');
         \`);
         raw.close();
         const { database } = await import("./src/core/db.ts");
         const db = database();
         const row = db.prepare("SELECT bot_id, user_id, content, rev FROM bot_notebooks WHERE bot_id = 'bot_old'").get();
         const botRow = db.prepare("SELECT shared_conv_key FROM bots WHERE id = 'bot_old'").get();
         const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'bot_notebooks_user'").get();
         console.log(JSON.stringify({ row, sharedConvKey: botRow?.shared_conv_key ?? null, hasIdx: !!idx }));`,
      ],
      { env: { ...process.env, AGENT_LOFT_HOME: legacyHome }, encoding: "utf8" },
    );
    const parsed = JSON.parse(out.trim().split(/\r?\n/).pop()!) as {
      row?: { bot_id: string; user_id: string; content: string; rev: number };
      sharedConvKey: string | null;
      hasIdx: boolean;
    };
    assert.deepEqual(parsed.row, { bot_id: "bot_old", user_id: "u_owner", content: "历史工作状态本", rev: 3 });
    assert.equal(parsed.sharedConvKey, null, "旧库遗留的 shared_conv_key 启动迁移时应被清空");
    assert.equal(parsed.hasIdx, true);
  } finally {
    fs.rmSync(legacyHome, { recursive: true, force: true });
  }
});
