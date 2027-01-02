import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentEvents, InteractionOutcome, InteractionSpec, UserInput } from "../src/core/types.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "loft-agy-"));
process.env.AGENT_LOFT_HOME = root;
const { config, saveConfig } = await import("../src/core/config.js");
const { createUser, getUser } = await import("../src/core/users.js");
const { canUseExpert } = await import("../src/core/experts.js");
const { AgyDriver } = await import("../src/agents/agy/driver.js");
const { appendPrompt, mcpServersOf } = await import("../src/agents/acp/context.js");
const { hub } = await import("../src/core/hub.js");
const { canSeeConv } = await import("../src/channels/web/access.js");
const driver = new AgyDriver();
hub.registerDriver(driver);
after(async () => { await hub.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });

test("Antigravity 挂载网关，将需要审批的 SSE 服务留给主进程", () => {
  const opts = {
    cwd: root, uploadsDir: root, tasks: { userId: "u1", convKey: "web:agy" },
    builtinMcp: {
      inheritMachine: false, machineMcp: [], askMcp: ["legacy"], mcpDescriptions: { legacy: "日历工具" },
      mcp: { legacy: { type: "sse" as const, url: "https://example.com/sse", headers: {} } },
    },
  };
  const { servers, skipped } = mcpServersOf(opts, "agy");
  assert.deepEqual(skipped, []);
  const gateway = servers.find((server) => server.name === "agent_loft_mcp_hub");
  assert.ok(gateway && "env" in gateway);
  assert.ok(gateway.env.some(({ name, value }) => name === "AGENT_LOFT_TOOLSET" && value === "mcp_hub"));
  assert.ok(!servers.some(({ name }) => name === "legacy"));
  assert.match(appendPrompt(opts, "agy"), /legacy · 日历工具（调用前需确认）/);
});

test("Antigravity requires the bound Loft user even for other admins, ownerless chats and native history", async () => {
  const owner = createUser({ name: "owner", role: "admin", password: "test-password" });
  const second = createUser({ name: "second", role: "admin", password: "test-password" });
  const member = createUser({ name: "member", password: "test-password" });
  assert.equal(config().agents.agy.enabled, false);
  const cfg = structuredClone(config());
  Object.assign(cfg.agents.agy, { owner: owner.id, enabled: true });
  saveConfig(cfg);
  for (const who of [second.id, member.id, undefined]) {
    assert.equal(canUseExpert(who, "agy"), false);
    assert.deepEqual(hub.expertChoices(who, ["agy"]), []);
    const key = "feishu:" + (who ?? "group");
    hub.ensure({ key, channel: "feishu", channelId: "test", defaultAgent: "agy", owner: who });
    assert.throws(() => hub.session(key), /绑定/);
    await assert.rejects(hub.sessions(key, true), /绑定/);
  }
  const conv = hub.ensure({ key: "web:agy-owner", channel: "web", channelId: "web", owner: owner.id, defaultAgent: "agy" });
  assert.equal(canSeeConv(getUser(second.id)!, conv), false);
  assert.deepEqual(hub.expertChoices(owner.id, ["agy"]).map(e => e.id), ["agy"]);
});

test("Antigravity 预热失败后 send 可重试，预热和发送共享启动且只发一次 prompt", { timeout: 10000 }, async () => {
  const cli = path.join(root, "warmup-agy");
  const trace = path.join(root, "warmup.jsonl");
  const cfg = structuredClone(config());
  cfg.agents.agy.path = cli;
  saveConfig(cfg);
  const statuses: string[] = [];
  let result = deferred<string>();
  const session = driver.createSession({
    cwd: root, uploadsDir: root, permission: "auto",
    skills: { userId: "test", admin: false, list: [], env: { AGY_TEST_TRACE: trace } },
  }, {
    onSessionId() {}, onText() {}, onTextDelta() {}, onStep() {},
    onStatus: text => statuses.push(text), onTurnStart: () => statuses.push("start"),
    onResult: r => result.resolve(r.text), onError: err => result.resolve(String(err)),
  }, async () => ({ settlement: "deny", answers: {} }));
  try {
    await session.warmup(); // 可执行文件尚不存在
    assert.equal(session.sessionId, undefined);
    fs.copyFileSync(new URL("./fixtures/agy-acp.mjs", import.meta.url), cli);
    fs.chmodSync(cli, 0o700);
    session.send({ text: "mode:", attachments: [] });
    assert.equal(await result.promise, "autono");
    assert.deepEqual(statuses, ["正在启动 Antigravity…", "正在启动 Antigravity…", "正在配置会话…", "start"]);
    await session.setPermission("ask");
    await session.warmup();
    const calls = () => fs.readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)[1]);
    assert.deepEqual(calls(), ["session/new", "session/prompt"]);
    result = deferred<string>();
    session.send({ text: "next:", attachments: [] });
    assert.equal(await result.promise, "next:no");
    assert.deepEqual(calls(), ["session/new", "session/prompt", "session/prompt"]);
  } finally { await session.dispose(); }
});

test("ACP approval is per turn, streaming joins chunks, and stop settles pending work", { timeout: 15000 }, async () => {
  const cli = path.join(root, "agy");
  fs.copyFileSync(fileURLToPath(new URL("./fixtures/agy-acp.mjs", import.meta.url)), cli);
  fs.chmodSync(cli, 0o700);
  const cfg = structuredClone(config());
  cfg.agents.agy.path = cli;
  saveConfig(cfg);
  let result = deferred<string>();
  let asked = deferred<void>();
  let answer = deferred<InteractionOutcome>();
  const deltas: string[] = [];
  let dropped = 0;
  const contexts: unknown[] = [];
  const usages: unknown[] = [];
  const cards: InteractionSpec[] = [];
  const events: AgentEvents = {
    onContext(c) { contexts.push(c); }, onUsage(u) { usages.push(u); },
    onStep() {}, onSessionId() {}, onText() {}, onTextDelta(text) { deltas.push(text); },
    onResult(r) { result.resolve(r.text); }, onError(e) { result.resolve(String(e)); }, onDropped(n) { dropped += n; },
  };
  const session = driver.createSession({ cwd: root, uploadsDir: root }, events, async spec => { cards.push(spec); asked.resolve(); return answer.promise; });
  const message = (text: string): UserInput => ({ text, attachments: [] });
  try {
    for (const [settlement, expected] of [["allow-once", "yes"], ["deny", "no"]] as const) {
      asked = deferred<void>();
      answer = deferred<InteractionOutcome>();
      result = deferred<string>();
      session.send(message("tool:"));
      await Promise.race([asked.promise, result.promise.then(value => { throw new Error("Turn ended before approval: " + value); })]);
      answer.resolve({ settlement, answers: {} });
      assert.equal(await result.promise, "tool:" + expected);
    }
    assert.deepEqual(deltas, ["tool:", "yes", "tool:", "no"]);
    const run = async (prompt: string, decision: InteractionOutcome) => {
      result = deferred<string>();
      answer = deferred<InteractionOutcome>();
      answer.resolve(decision);
      session.send(message(prompt));
      return result.promise;
    };
    const grant = { settlement: "allow-session", answers: {} } as const;
    assert.equal(await run("grant:", grant), "grant:yes");
    const before = cards.length;
    assert.equal(await run("again:", { settlement: "deny", answers: {} }), "again:yes");
    assert.equal(cards.length, before);
    for (const [text, content] of [["梨", { q1: "fruit-2" }], ["荔枝", { q1_other: "荔枝" }]] as const) {
      const out = await run("question:", { settlement: "answered", answers: { "0": [text] } });
      assert.deepEqual(JSON.parse(out.slice("question:".length)), { action: "accept", content });
      const spec = cards.at(-1)!;
      assert.ok(spec.kind === "question" && spec.questions.length === 1 && spec.questions[0]?.allowOther);
    }
    assert.equal(await run("question:", { settlement: "skipped", answers: {} }), 'question:{"action":"decline"}');
    const history = await driver.readHistory(session.sessionId!, root);
    const answered = history.filter(m => m.role === "question").map(m => m.question!);
    assert.deepEqual(answered.map(q => [q.selections, q.freeText, q.skipped]), [
      [[[0]], {}, false], [[[]], { "0": "荔枝" }, false], [[[]], {}, true],
    ]);
    const { savedCards } = await import("../src/agents/agy/history.js");
    assert.equal(savedCards("unrelated-user", session.sessionId!).size, 0);
    assert.deepEqual(contexts[0], { used: 12, window: 100, percent: 12 });
    assert.deepEqual(usages[0], { input: 11, output: 7, cacheRead: 5, cacheWrite: 2, reasoning: 3 });
    assert.deepEqual((await session.listModels()).map(m => m.efforts), [["low", "high"], []]);
    assert.deepEqual((await driver.commands()).map(c => c.name), ["compact", "steer"]);
    await session.setModel(undefined, "high");
    await session.setModel("small");
    assert.equal(session.peekRuntime().effort, undefined);
    await assert.rejects(session.setModel(undefined, "high"), /不支持/);
    await session.setPermission("auto");
    assert.equal(await run("mode:", { settlement: "deny", answers: {} }), "autono");
    await session.setPermission("ask");
    assert.equal(await run("reset:", { settlement: "deny", answers: {} }), "reset:no");
    await session.setPlan(true);
    assert.equal(await run("plan:", grant), "plan:no");
    await session.setPlan(false);
    asked = deferred<void>();
    answer = deferred<InteractionOutcome>();
    result = deferred<string>();
    session.send(message("stop:"));
    session.send(message("queued"));
    await Promise.race([asked.promise, result.promise.then(value => { throw new Error("Turn ended before approval: " + value); })]);
    await session.interrupt();
    assert.match(await result.promise, /interrupted/);
    assert.equal(dropped, 1);
    answer.resolve({ settlement: "allow-once", answers: {} });
  } finally { await session.dispose(); }
});

test("打断并发送先关闭原 agy worker，再恢复同一会话，按选择的顺序处理队列", { timeout: 10000 }, async () => {
  const cli = path.join(root, "jump-agy");
  fs.copyFileSync(fileURLToPath(new URL("./fixtures/agy-acp.mjs", import.meta.url)), cli);
  fs.chmodSync(cli, 0o700);
  const cfg = structuredClone(config());
  cfg.agents.agy.path = cli;
  saveConfig(cfg);
  const trace = path.join(root, "jump.jsonl");
  const started = deferred<void>(), done = deferred<void>();
  const ended: string[] = [], chunks: string[] = [];
  const session = driver.createSession({
    cwd: root, uploadsDir: root, permission: "full",
    skills: { userId: "test", admin: false, list: [], env: { AGY_TEST_TRACE: trace } },
  }, {
    onSessionId() {}, onText() {},
    onStep(_, text) { if (text === "ready for steering") started.resolve(); },
    onTextDelta(text) { chunks.push(text); },
    onError(err) { ended.push(String(err)); },
    onResult(r) { ended.push(r.text); if (r.text === "waiting:yes") done.resolve(); },
  }, async () => ({ settlement: "deny", answers: {} }));
  try {
    session.send({ text: "start steering", attachments: [] });
    await started.promise;
    session.send({ text: "waiting:", attachments: [] });
    const first = { text: "selected:", attachments: [] };
    session.send(first);
    await session.interrupt({ keepQueue: true, first });
    await done.promise;
    assert.deepEqual(ended, ["Error: interrupted", "selected:yes", "waiting:yes"]);
    assert.deepEqual(chunks, ["selected:", "yes", "waiting:", "yes"]);
    const calls = fs.readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(calls.map(([, method]) => method), [
      "session/new", "session/prompt", "session/cancel", "session/close", "session/resume", "session/prompt", "session/prompt",
    ]);
    assert.notEqual(calls[1][0], calls[4][0]);
    assert.ok(calls.slice(1).every(([, , id]) => id === "test-session"));
  } finally { await session.dispose(); }
});

test("plan approval uses the actual artifact and only a current approval starts execution", { timeout: 10000 }, async () => {
  const cli = path.join(root, "plan-agy");
  fs.copyFileSync(fileURLToPath(new URL("./fixtures/agy-acp.mjs", import.meta.url)), cli);
  fs.chmodSync(cli, 0o700);
  const cfg = structuredClone(config());
  cfg.agents.agy.path = cli;
  saveConfig(cfg);
  let card = deferred<InteractionSpec>(), answer = deferred<InteractionOutcome>(), result = deferred<string>();
  const follow = deferred<string>();
  const steeringReady = deferred<void>();
  const usageEvents: unknown[] = [];
  const modes: boolean[] = [];
  const session = driver.createSession({ cwd: root, uploadsDir: root, plan: true }, {
    onSessionId() {}, onText() {}, onTextDelta() {}, onStep(k, text) { if (text === "ready for steering") steeringReady.resolve(); },
    onUsage(u) { usageEvents.push(u); }, onError(e) { result.resolve(String(e)); },
    onResult(r) { result.resolve(r.text); }, onPlanMode(on) { modes.push(on); }, onFollowUp: follow.resolve,
  }, async spec => { card.resolve(spec); return answer.promise; });
  try {
    for (const stale of [true, false]) {
      card = deferred<InteractionSpec>();
      answer = deferred<InteractionOutcome>();
      session.send({ text: "draft plan", attachments: [] });
      const spec = await card.promise;
      assert.ok(spec.kind === "approval" && spec.detached && spec.detail === "Add two numbers");
      if (stale) await session.setPlan(false);
      answer.resolve({ settlement: "allow-once", answers: {} });
      await new Promise(resolve => setImmediate(resolve));
      if (stale) { assert.deepEqual(modes, []); await session.setPlan(true); }
    }
    assert.deepEqual(modes, [false]);
    assert.equal(await follow.promise, "按这个方案开始执行。");
    result = deferred<string>();
    const file = path.join(root, "attached.txt");
    fs.writeFileSync(file, "attachment contents");
    session.send({ text: "read attachment", attachments: [{ name: "attached.txt", path: file, mediaType: "text/plain", kind: "file", size: 19 }] });
    assert.equal(JSON.parse(await result.promise).text, "attachment contents");
    assert.throws(() => session.steer("idle"), /没有正在执行/);
    result = deferred<string>();
    session.send({ text: "start steering", attachments: [] });
    await steeringReady.promise;
    session.steer("supplement");
    assert.equal(await result.promise, "steered result");
    assert.equal(usageEvents.length, 1);
  } finally { await session.dispose(); }
});

test("状态栏额度区分比例、余额、未启用和未知重置时间", async () => {
  const { parseQuota, parseUsageOutput } = await import("../src/agents/agy/quota.js");
  const q = parseQuota({ quota: {
    "gemini-weekly": { remaining_fraction: 0.25, reset_in_seconds: 30 },
    "3p-5h": { remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    credits: { remaining_amount: 23 },
    hidden: { remaining_fraction: 0, disabled: true },
  } }, 1000);
  assert.deepEqual(q?.windows.map(w => [w.id, w.percent, w.resetsAt]), [["gemini-weekly", 75, 31000], ["3p-5h", 0, undefined]]);
  assert.match(q?.extra ?? "", /23/);
  assert.equal(parseQuota({}), null);

  const usageJson = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", remaining_fraction: 0.9, reset_time: "2027-01-03T01:00:00Z" },
              { id: "gemini-5h", remaining_fraction: 0.75, reset_time: "2027-01-02T04:00:00Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", remaining_fraction: 1 },
              { id: "3p-5h", remaining_fraction: 0.5 },
            ],
          },
        ],
      },
    },
  });
  const parsed = parseUsageOutput(`warning line before json\n${usageJson}`);
  assert.deepEqual(
    parsed?.windows.map(w => [w.id, Math.round(w.percent)]),
    [["gemini-5h", 25], ["gemini-weekly", 10], ["3p-5h", 50], ["3p-weekly", 0]],
  );
  assert.equal(parsed?.windows[0]?.resetsAt, Date.parse("2027-01-02T04:00:00Z"));
});

test("AGY 额度采用 usage --json + 持久化缓存 + 仅回合后/手动触发，闲置轮询零拉起", { timeout: 10000 }, async () => {
  const cli = path.join(root, "fake-agy-usage");
  const countFile = path.join(root, "usage-calls.log");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const lines = fs.existsSync(${JSON.stringify(countFile)}) ? fs.readFileSync(${JSON.stringify(countFile)}, "utf8").trim().split("\\n").filter(Boolean) : [];
const n = lines.length + 1;
fs.appendFileSync(${JSON.stringify(countFile)}, JSON.stringify(args) + "\\n");
const remaining = Math.max(0, 1 - n * 0.1);
console.log(JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [{ name: "Gemini", buckets: [{ id: "gemini-5h", remaining_fraction: remaining }] }],
    },
  },
}));
`;
  fs.writeFileSync(cli, script);
  fs.chmodSync(cli, 0o700);
  const prevPath = config().agents.agy.path;
  const cfg = structuredClone(config());
  cfg.agents.agy.path = cli;
  saveConfig(cfg);
  try {
    const d1 = new AgyDriver();
    d1.quotaTiming = { dirtyCooldownMs: 0, forceCooldownMs: 0, failureBackoffMs: 600_000 };
    const first = await d1.quota();
    assert.equal(Math.round(first?.windows[0]?.percent ?? -1), 10);
    const loggedArgs = JSON.parse(fs.readFileSync(countFile, "utf8").trim().split("\n")[0]!);
    assert.deepEqual(loggedArgs, ["--log-file", process.platform === "win32" ? "NUL" : "/dev/null", "usage", "--json"]);

    // 连续后台轮询不拉起进程
    const second = await d1.quota();
    assert.equal(Math.round(second?.windows[0]?.percent ?? -1), 10);
    assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 1);

    // 重启后（新 Driver 实例）直接命中持久化缓存，仍不拉起进程
    const d2 = new AgyDriver();
    d2.quotaTiming = { dirtyCooldownMs: 0, forceCooldownMs: 0, failureBackoffMs: 600_000 };
    const afterRestart = await d2.quota();
    assert.equal(Math.round(afterRestart?.windows[0]?.percent ?? -1), 10);
    assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 1);

    // 标记 AGY 回合完成后，下一次被动查询才刷新一次，随后继续回到零拉起
    d2.markQuotaDirty();
    const afterTurn = await d2.quota();
    assert.equal(Math.round(afterTurn?.windows[0]?.percent ?? -1), 20);
    assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 2);
    const idleAgain = await d2.quota();
    assert.equal(Math.round(idleAgain?.windows[0]?.percent ?? -1), 20);
    assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 2);

    // 手动强制刷新可立即拉取最新额度
    const forced = await d2.quota({ force: true });
    assert.equal(Math.round(forced?.windows[0]?.percent ?? -1), 30);
    assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 3);
  } finally {
    const restore = structuredClone(config());
    restore.agents.agy.path = prevPath;
    saveConfig(restore);
  }
});

test("ACP 多题表单回传各个选项原值，取消和超时不开授权", async () => {
  const { answerForm } = await import("../src/agents/agy/questions.js");
  const form = { mode: "form", requestedSchema: { type: "object", required: ["models", "note"], properties: {
    models: { type: "array", title: "模型", items: { anyOf: [{ title: "甲", const: "a" }, { title: "乙", const: "b" }] } },
    note: { type: "string", title: "备注" },
  } } };
  const answer = await answerForm(form, async spec => {
    assert.ok(spec.kind === "question" && spec.questions[0]?.multiSelect && spec.questions[1]?.allowOther);
    return { settlement: "answered", answers: { "0": ["乙", "甲"], "1": ["测试"] } };
  });
  assert.deepEqual(JSON.parse(JSON.stringify(answer)), { action: "accept", content: { models: ["b", "a"], note: "测试" } });
  for (const settlement of ["timeout", "cancelled", "allow-session"] as const) {
    assert.deepEqual(await answerForm(form, async () => ({ settlement, answers: {} })), { action: "cancel" });
  }
});

test("ACP tool updates retain titles, omit repeated progress and bound the changed lines", async () => {
  const { ToolProgress, contextOf, todosOf } = await import("../src/agents/acp/updates.js");
  const progress = new ToolProgress();
  const base = { toolCallId: "1", sessionUpdate: "tool_call_update" };
  assert.equal(progress.step({ ...base, sessionUpdate: "tool_call", title: "Edit docs" }), "Edit docs");
  const done = { ...base, status: "completed", content: [{ type: "diff", path: "README.md", oldText: "same\nold", newText: "same\nnew" }] };
  assert.equal(progress.step(done), "Edit docs · 完成\nREADME.md\n- old\n+ new");
  assert.equal(progress.step(done), undefined);
  assert.deepEqual(todosOf({ sessionUpdate: "plan", entries: [{ content: "Review", status: "completed" }] }), [{ content: "Review", status: "completed" }]);
  assert.equal(contextOf({ sessionUpdate: "usage_update", used: 8, size: 0 }), undefined);
});

test("AGY 直读本地 transcript_full.jsonl 与 conversation_summaries.db，不启动 CLI 进程", async () => {
  const agyDir = path.join(root, "agy-data");
  const sid = "3fb6c965-d443-4a05-872d-89560decdf40";
  const proj = path.join(root, "proj-agy");
  fs.mkdirSync(proj, { recursive: true });
  const logsDir = path.join(agyDir, "brain", sid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(path.join(agyDir, "conversation_summaries.db"));
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
    last_modified_time TEXT NOT NULL, workspace_uris TEXT NOT NULL,
    parent_conversation_id TEXT NOT NULL DEFAULT ''
  )`);
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)");
  insert.run(sid, "加速历史加载", "2026-12-03T12:30:00Z", JSON.stringify([pathToFileURL(proj).href, pathToFileURL(path.join(root, ".agent-loft/data/uploads/web%3A1")).href]), "");
  insert.run("subagent-11111111", "子任务", "2026-12-03T12:31:00Z", JSON.stringify([pathToFileURL(proj).href]), sid);
  db.close();

  const lines = [
    JSON.stringify({
      step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-03T12:27:39Z",
      content: "<USER_REQUEST>\n看一下代码<agent-loft-context>\n隐藏上下文\n</agent-loft-context>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>",
    }),
    JSON.stringify({
      step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-03T12:27:45Z",
      thinking: "Inspecting local storage",
      tool_calls: [
        { name: "update_steps", args: { steps: [{ title: "读代码", status: "done" }, { title: "写测试", status: "in_progress" }] } },
        { name: "run_command", args: { CommandLine: "\"git status\"", toolSummary: "\"Git status\"" } },
        { name: "ask_question", args: { questions: [{ question: "怎么改？", options: ["(Recommended) 直读本地", "只加缓存"], is_multi_select: false }] } },
      ],
    }),
    JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", content: "OK" }),
    JSON.stringify({ step_index: 3, source: "MODEL", type: "GENERIC", content: "clean" }),
    JSON.stringify({ step_index: 4, source: "MODEL", type: "GENERIC", content: "Created At: 2026-12-03T20:27:50+08:00\nCompleted At: 2026-12-03T20:27:55+08:00\nA1: (Recommended) 直读本地" }),
    JSON.stringify({ step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-03T12:28:00Z", content: "已完成优化。" }),
    "{broken-trailing-line",
  ];
  fs.writeFileSync(path.join(logsDir, "transcript_full.jsonl"), lines.join("\n"));

  const prevDir = process.env.AGY_APP_DATA_DIR;
  const prevPath = config().agents.agy.path;
  process.env.AGY_APP_DATA_DIR = agyDir;
  const cfg = structuredClone(config());
  cfg.agents.agy.path = path.join(root, "must-not-spawn-agy");
  saveConfig(cfg);
  try {
    const listed = await driver.listSessions(proj, 10);
    assert.deepEqual(listed.map(s => [s.id, s.title, s.cwd]), [[sid, "加速历史加载", proj]]);
    assert.equal(await driver.sessionExists(sid), true);
    assert.equal(await driver.sessionTitle(sid, proj), "加速历史加载");

    const history = await driver.readHistory(sid, proj);
    assert.equal(history.length, 4);
    assert.equal(history[0]?.role, "user");
    assert.equal(history[0]?.text, "看一下代码");
    assert.equal(history[1]?.role, "assistant");
    assert.equal(history[1]?.segment, true);
    assert.deepEqual(history[1]?.todos, [{ content: "读代码", status: "completed" }, { content: "写测试", status: "in_progress" }]);
    assert.ok(history[1]?.steps?.some(s => s.includes("Inspecting local storage")));
    assert.ok(history[1]?.steps?.some(s => s.includes("Git status")));
    assert.equal(history[2]?.role, "question");
    assert.deepEqual(history[2]?.question?.selections, [[0]]);
    assert.equal(history[2]?.question?.skipped, false);
    assert.equal(history[3]?.role, "assistant");
    assert.equal(history[3]?.text, "已完成优化。");
  } finally {
    if (prevDir === undefined) delete process.env.AGY_APP_DATA_DIR;
    else process.env.AGY_APP_DATA_DIR = prevDir;
    const restore = structuredClone(config());
    restore.agents.agy.path = prevPath;
    saveConfig(restore);
  }
});

test("AGY 目录按 CLI 版本持久化缓存且 agyHealth 后台不反复拉起 agy models", { timeout: 15000 }, async () => {
  const { readCatalog, invalidateAgyCatalog } = await import("../src/agents/agy/catalog.js");
  const { agentHealth, invalidateHealth } = await import("../src/agents/health.js");
  const cli = path.join(root, "fake-agy-catalog-health");
  const versionFile = path.join(root, "agy-ver.txt");
  const logFile = path.join(root, "agy-invocations.jsonl");
  fs.writeFileSync(versionFile, "1.0.0\n");

  const acpFixture = fileURLToPath(new URL("./fixtures/agy-acp.mjs", import.meta.url));
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
if (args.includes("--version")) {
  process.stdout.write(fs.readFileSync(${JSON.stringify(versionFile)}, "utf8"));
  process.exit(0);
}
if (args.includes("models")) {
  process.stdout.write("gemini-pro\\tGemini Pro\\n");
  process.exit(0);
}
if (args.includes("acp")) {
  const child = spawn(process.execPath, [${JSON.stringify(acpFixture)}], { stdio: "inherit" });
  child.on("exit", code => process.exit(code ?? 0));
} else {
  process.exit(1);
}
`;
  fs.writeFileSync(cli, script);
  fs.chmodSync(cli, 0o700);

  const prev = structuredClone(config().agents.agy);
  const cfg = structuredClone(config());
  cfg.agents.agy.enabled = true;
  cfg.agents.agy.path = cli;
  saveConfig(cfg);
  invalidateAgyCatalog(true);
  invalidateHealth();

  const invocations = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as string[])
    : [];
  const acpCalls = () => invocations().filter(a => a.includes("acp"));
  const modelsCalls = () => invocations().filter(a => a.includes("models"));

  try {
    // 1. 首次读取目录：拉起一次带 --log-file /dev/null 的 ACP 探针
    const c1 = await readCatalog();
    assert.ok(c1.models.length > 0 && c1.commands.length > 0);
    assert.equal(acpCalls().length, 1);
    assert.ok(acpCalls()[0]!.includes("--log-file"));

    // 2. 再次读取 & 模拟服务重启（清内存缓存但保留 SQLite）：命中持久化缓存，零拉起 ACP
    const c2 = await readCatalog();
    assert.deepEqual(c2, c1);
    invalidateAgyCatalog(false);
    const c3 = await readCatalog();
    assert.deepEqual(c3, c1);
    assert.equal(acpCalls().length, 1);

    // 3. 后台体检 agentHealth(false)：已有同版本持久化目录缓存，只跑 --version，不拉起 agy models
    const h1 = (await agentHealth(false)).find(a => a.id === "agy");
    assert.equal(h1?.installed, true);
    assert.equal(h1?.loggedIn, true);
    assert.equal(h1?.version, "1.0.0");
    assert.equal(modelsCalls().length, 0);

    // 4. 手动点击「重新检查」agentHealth(true)：走 --log-file /dev/null models 实时核验一次
    const h2 = (await agentHealth(true)).find(a => a.id === "agy");
    assert.equal(h2?.loggedIn, true);
    assert.equal(modelsCalls().length, 1);
    assert.ok(modelsCalls()[0]!.includes("--log-file"));

    // 5. 模拟 AGY 升级到 2.0.0：清内存缓存后目录自动重探一次，随后再次稳定零拉起
    fs.writeFileSync(versionFile, "2.0.0\n");
    invalidateHealth();
    const c4 = await readCatalog();
    assert.ok(c4.models.length > 0);
    assert.equal(acpCalls().length, 2);
    invalidateAgyCatalog(false);
    await readCatalog();
    assert.equal(acpCalls().length, 2);
  } finally {
    invalidateAgyCatalog(true);
    invalidateHealth();
    const restore = structuredClone(config());
    restore.agents.agy = prev;
    saveConfig(restore);
  }
});
