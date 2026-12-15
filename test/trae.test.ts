import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { InteractionOutcome, InteractionSpec, TokenUsage } from "../src/core/types.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "loft-trae-"));
process.env.AGENT_LOFT_HOME = root;
const { config, saveConfig } = await import("../src/core/config.js");
const { TraeDriver } = await import("../src/agents/trae/driver.js");
const { canUseExpert } = await import("../src/core/experts.js");
const { createUser } = await import("../src/core/users.js");
const { parseCommand } = await import("../src/core/commands.js");
const { botExpertSelection } = await import("../src/core/feishu-experts.js");
after(() => fs.rmSync(root, { recursive: true, force: true }));

test("TRAE 首次启用后只有绑定账号可用，飞书可以选择内置专家", () => {
  const admin = createUser({ name: "trae-owner", role: "admin", password: "test-password" });
  const other = createUser({ name: "trae-other", role: "admin", password: "test-password" });
  const cfg = structuredClone(config());
  assert.equal(cfg.agents.trae.enabled, false);
  Object.assign(cfg.agents.trae, { enabled: true, owner: admin.id });
  saveConfig(cfg);
  assert.equal(canUseExpert(admin.id, "trae"), true);
  for (const id of [other.id, undefined]) assert.equal(canUseExpert(id, "trae"), false);
  assert.deepEqual(parseCommand("/trae"), { kind: "agent", agent: "trae" });
  assert.deepEqual(botExpertSelection(["trae"], "trae").agents, ["trae"]);
});

function useTestCli() {
  const cfg = structuredClone(config());
  const cli = path.join(root, "traecli");
  fs.copyFileSync(new URL("./fixtures/trae-acp.mjs", import.meta.url), cli);
  fs.chmodSync(cli, 0o700);
  cfg.agents.trae.path = cli;
  saveConfig(cfg);
}

test("TRAE 用原生会话恢复上下文，审批卡包含文件差异，切换计划后撤销授权", { timeout: 10000 }, async () => {
  useTestCli();
  let result = deferred<string>();
  let requested = deferred<InteractionSpec>();
  let decision = deferred<InteractionOutcome>();
  const driver = new TraeDriver();
  const session = driver.createSession({ cwd: root, uploadsDir: root }, {
    onSessionId() {}, onTextDelta() {}, onText() {}, onStep() {},
    onResult: r => result.resolve(r.text), onError: err => result.reject(err),
  }, async spec => { requested.resolve(spec); return decision.promise; });
  const send = () => { result = deferred<string>(); session.send({ text: "edit", attachments: [] }); return result.promise; };
  try {
    await session.setPermission("full");
    await session.warmup();
    assert.equal(session.sessionId, undefined);
    await session.setPermission("ask");
    await session.warmup();
    const first = send();
    const approval = await requested.promise;
    assert.ok(approval.kind === "approval" && approval.detail?.includes("sample.txt"));
    decision.resolve({ settlement: "deny", answers: {} });
    assert.equal(await first, "no");
    await session.setPermission("edit");
    requested = deferred<InteractionSpec>();
    decision = deferred<InteractionOutcome>();
    const second = send();
    await requested.promise;
    await session.setPlan(true);
    decision.resolve({ settlement: "allow-once", answers: {} });
    assert.equal(await second, "cancelled");
    assert.equal(await send(), "cancelled");
    const calls = fs.readFileSync(path.join(root, "calls.jsonl"), "utf8").trim().split("\n").map(s => JSON.parse(s));
    assert.deepEqual(calls.map(c => c.method), ["session/new", "session/resume", "session/resume"]);
    assert.deepEqual(calls.map(c => c.args[1]), ["read-only", "workspace-write", "read-only"]);
    assert.deepEqual(calls.map(c => c.params.mcpServers), [[], [], []]);
    assert.equal(calls[2].args[3], "never");
    assert.equal(calls[2].params.sessionId, session.sessionId);
  } finally { await session.dispose(); }
});

test("TRAE 使用各模型自己的思考档位，全局历史可在当前目录恢复", { timeout: 10000 }, async () => {
  useTestCli();
  const driver = new TraeDriver();
  const done = deferred<string>();
  let usage: TokenUsage | undefined;
  let tokens: number | undefined;
  const session = driver.createSession({ cwd: root, uploadsDir: root, resumeId: "trae-session" }, {
    onSessionId() {}, onTextDelta() {}, onText() {}, onStep() {}, onUsage: u => { usage = u; },
    onResult: r => { tokens = r.tokens; done.resolve(r.text); }, onError: done.reject,
  }, async () => ({ settlement: "deny", answers: {} }));
  try {
    assert.deepEqual((await driver.catalog()).map(m => [m.id, m.isDefault, m.efforts, m.defaultEffort]), [
      ["large", true, ["low", "high"], "high"], ["small", false, [], undefined],
    ]);
    await session.setModel("large", "low");
    await session.setModel("small");
    assert.deepEqual(session.peekRuntime(), { model: "small", effort: undefined });
    await assert.rejects(session.setModel(undefined, "high"), /思考档位/);
    assert.deepEqual(await driver.listSessions(root), []);
    assert.equal(await driver.sessionExists("trae-session", root), true);
    session.send({ text: "context", attachments: [] });
    assert.match(await done.promise, /计划模式已关闭/);
    assert.equal(session.peekRuntime().effort, undefined);
    assert.deepEqual(usage, { input: 4794, output: 2, cacheRead: 14336, cacheWrite: 0, reasoning: undefined });
    assert.equal(tokens, 19132);
  } finally { await session.dispose(); }
});

test("TRAE 两张审批同时打开时，一张的会话授权不会覆盖另一张的拒绝", { timeout: 10000 }, async () => {
  useTestCli();
  const decisions = [deferred<InteractionOutcome>(), deferred<InteractionOutcome>()];
  const bothOpen = deferred<void>();
  let calls = 0, done = deferred<string>();
  const session = new TraeDriver().createSession({ cwd: root, uploadsDir: root }, {
    onSessionId() {}, onTextDelta() {}, onText() {}, onStep() {},
    onResult: r => done.resolve(r.text), onError: err => done.reject(err),
  }, async () => {
    const decision = decisions[calls++]!;
    if (calls === 2) bothOpen.resolve();
    return decision.promise;
  });
  try {
    session.send({ text: "parallel", attachments: [] });
    await bothOpen.promise;
    decisions[0]!.resolve({ settlement: "allow-session", answers: {} });
    decisions[1]!.resolve({ settlement: "deny", answers: {} });
    assert.equal(await done.promise, "yes,no");
    done = deferred<string>();
    session.send({ text: "edit", attachments: [] });
    assert.equal(await done.promise, "yes");
    assert.equal(calls, 2);
  } finally { await session.dispose(); }
});

test("TRAE 启动失败会结束当前轮，立即关闭也能收尾", { timeout: 3000 }, async () => {
  const driver = new TraeDriver();
  for (const cli of ["invalid\0path", path.join(root, "missing-cli")]) {
    const cfg = structuredClone(config());
    cfg.agents.trae.path = cli;
    saveConfig(cfg);
    const failed = deferred<unknown>();
    const session = driver.createSession({ cwd: root, uploadsDir: root }, {
      onSessionId() {}, onTextDelta() {}, onText() {}, onStep() {}, onResult() {}, onError: failed.resolve,
    }, async () => ({ settlement: "deny", answers: {} }));
    session.send({ text: "hello", attachments: [] });
    if (cli.includes("\0")) assert.ok(await failed.promise instanceof Error);
    await session.dispose();
  }
});

test("TRAE 直读本地 state_5.sqlite 与 thread_history_1.sqlite，不启动 CLI 进程", async () => {
  const traeDir = path.join(root, "trae-cli");
  const proj = path.join(root, "proj-trae");
  const sid = "01a23b5a-4975-7990-a812-83ec5ac23916";
  fs.mkdirSync(traeDir, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

  const stateDb = new DatabaseSync(path.join(traeDir, "state_5.sqlite"));
  stateDb.exec(`CREATE TABLE threads (
    id TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT NOT NULL, name TEXT,
    preview TEXT NOT NULL DEFAULT '', archived INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL, updated_at_ms INTEGER
  )`);
  stateDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    sid, proj, "修一下加载慢<agent-loft-context>\n隐藏\n</agent-loft-context>", null, "", 0, 1796292377, 1796292377418,
  );
  stateDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "archived-thread-1", proj, "已归档", null, "", 1, 1796292378, 1796292378000,
  );
  stateDb.close();

  const histDb = new DatabaseSync(path.join(traeDir, "thread_history_1.sqlite"));
  histDb.exec(`
    CREATE TABLE thread_turns (
      thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL,
      started_at INTEGER, completed_at INTEGER
    );
    CREATE TABLE thread_items (
      thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
      completed_at_ms INTEGER, item_type TEXT NOT NULL, item_json TEXT NOT NULL
    );
  `);
  histDb.prepare("INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?)").run(sid, "turn-1", 1, 1796292300, 1796292377);
  const addItem = histDb.prepare("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  addItem.run(sid, "turn-1", "i1", 10, 1796292301000, 1796292301000, "userMessage", JSON.stringify({
    type: "userMessage", content: [{ type: "text", text: "修一下加载慢" }, { type: "text", text: "<agent-loft-context>\n隐藏\n</agent-loft-context>" }, { type: "localImage", path: "/tmp/a.png" }],
  }));
  addItem.run(sid, "turn-1", "i2", 20, 1796292302000, 1796292302000, "reasoning", JSON.stringify({
    type: "reasoning", summary: [], content: ["Check sqlite storage first"],
  }));
  addItem.run(sid, "turn-1", "i3", 30, 1796292303000, 1796292303000, "commandExecution", JSON.stringify({
    type: "commandExecution", command: "npm test",
  }));
  addItem.run(sid, "turn-1", "i4", 40, 1796292304000, 1796292304000, "fileChange", JSON.stringify({
    type: "fileChange", changes: [{ path: "src/agents/trae/history.ts" }],
  }));
  addItem.run(sid, "turn-1", "i5", 50, 1796292305000, 1796292305000, "agentMessage", JSON.stringify({
    type: "agentMessage", text: "已经改成直读 SQLite。", phase: null,
  }));
  histDb.close();

  const prevDir = process.env.TRAE_CLI_HOME;
  const prevPath = config().agents.trae.path;
  process.env.TRAE_CLI_HOME = traeDir;
  const cfg = structuredClone(config());
  cfg.agents.trae.path = path.join(root, "must-not-spawn-trae");
  saveConfig(cfg);
  const driver = new TraeDriver();
  try {
    const listed = await driver.listSessions(proj, 10);
    assert.deepEqual(listed, [{ id: sid, title: "修一下加载慢", cwd: proj, updatedAt: 1796292377418 }]);
    assert.equal(await driver.sessionExists(sid, proj), true);

    const history = await driver.readHistory(sid, proj);
    assert.equal(history.length, 2);
    assert.equal(history[0]?.role, "user");
    assert.equal(history[0]?.text, "修一下加载慢\n📎 图片");
    assert.equal(history[1]?.role, "assistant");
    assert.equal(history[1]?.text, "已经改成直读 SQLite。");
    assert.deepEqual(history[1]?.steps, [
      "💭 Check sqlite storage first",
      "🔧 npm test",
      "📝 src/agents/trae/history.ts",
    ]);
  } finally {
    await driver.stop();
    if (prevDir === undefined) delete process.env.TRAE_CLI_HOME;
    else process.env.TRAE_CLI_HOME = prevDir;
    const restore = structuredClone(config());
    restore.agents.trae.path = prevPath;
    saveConfig(restore);
  }
});
