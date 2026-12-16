import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ContextUsage, InteractionOutcome, InteractionSpec, TodoItem, TokenUsage, TurnResult } from "../src/core/types.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "loft-omp-"));
process.env.AGENT_LOFT_HOME = root;
const { config, saveConfig } = await import("../src/core/config.js");
const { dataDir } = await import("../src/home.js");
const { OmpDriver } = await import("../src/agents/omp/driver.js");
const { launchSpec, ompEnv, ompHome, ompPath, parseModelsJson, resetCatalogCache } = await import("../src/agents/omp/sdk.js");
const { agentHealth } = await import("../src/agents/health.js");
const { parseCommand } = await import("../src/core/commands.js");
const { canUseExpert } = await import("../src/core/experts.js");
const { createUser, updateUser } = await import("../src/core/users.js");
const { cleanVars } = await import("../src/core/skills.js");
const { botExpertSelection } = await import("../src/core/feishu-experts.js");
const { hub } = await import("../src/core/hub.js");
const { flushAcpShutdowns } = await import("../src/agents/acp/protocol.js");
const { closeDatabaseForTest } = await import("../src/core/db.js");
const { pickDriver } = await import("../src/core/memory-curator.js");

after(async () => {
  await hub.shutdown();
  await flushAcpShutdowns();
  closeDatabaseForTest();
  fs.rmSync(root, { recursive: true, force: true });
});

function useTestCli(ompHomeDir: string) {
  const cli = path.join(root, "omp");
  fs.copyFileSync(new URL("./fixtures/omp-acp.mjs", import.meta.url), cli);
  fs.chmodSync(cli, 0o700);
  const cfg = structuredClone(config());
  cfg.workspaceRoot = root;
  cfg.agents.claude.enabled = false;
  cfg.agents.codex.enabled = false;
  cfg.agents.omp.enabled = true;
  cfg.agents.omp.path = cli;
  cfg.agents.omp.home = ompHomeDir;
  saveConfig(cfg);
  resetCatalogCache();
  return cli;
}

test("OMP 作为独立引擎注册：默认关闭、独立于 pi、支持 /omp 命令与飞书专家选择", () => {
  const admin = createUser({ name: "omp-admin", role: "admin", password: "test-password" });
  const cfg = structuredClone(config());
  assert.equal(cfg.agents.omp.enabled, false);
  assert.equal(cfg.agents.omp.path, "omp");
  assert.equal(cfg.agents.pi.enabled, false);
  cfg.agents.omp.enabled = true;
  saveConfig(cfg);
  assert.equal(config().agents.pi.enabled, false);
  assert.equal(canUseExpert(admin.id, "omp"), true);
  assert.deepEqual(parseCommand("/omp"), { kind: "agent", agent: "omp" });
  assert.deepEqual(botExpertSelection(["omp"], "omp").agents, ["omp"]);
});

test("环境变量、目录与路径隔离：技能无法覆盖 PI_CODING_AGENT_DIR，禁止指向 data/pi 或相对路径", () => {
  assert.throws(() => cleanVars([{ name: "PI_CODING_AGENT_DIR" }]), /系统或 agent 自己要用的变量/);
  assert.throws(() => cleanVars([{ name: "OMP_PROFILE" }]), /系统或 agent 自己要用的变量/);

  const ompHomeDir = path.join(root, "omp-env-home");
  useTestCli(ompHomeDir);
  const env = ompEnv({ PI_CODING_AGENT_DIR: "/tmp/evil", OMP_PROFILE: "evil", NORMAL_VAR: "ok" });
  assert.equal(env.PI_CODING_AGENT_DIR, path.resolve(ompHomeDir));
  assert.equal(env.OMP_PROFILE, undefined);
  assert.equal(env.NORMAL_VAR, "ok");

  // 禁止相对路径可执行文件与重合 data/pi
  const prev = structuredClone(config());
  try {
    const badPath = structuredClone(prev);
    badPath.agents.omp.path = "./local/omp";
    saveConfig(badPath);
    assert.throws(() => ompPath(), /不安全/);

    const badHome = structuredClone(prev);
    badHome.agents.omp.path = prev.agents.omp.path;
    badHome.agents.omp.home = path.join(dataDir, "pi");
    saveConfig(badHome);
    assert.throws(() => ompHome(), /重合/);
  } finally {
    saveConfig(prev);
  }
});

test("MCP 隔离覆盖文件与系统提示文件：走 0600 临时文件，写入失败则 fail-closed 拒绝启动", () => {
  const ompHomeDir = path.join(root, "omp-overlay-home");
  useTestCli(ompHomeDir);

  const built = launchSpec({
    cwd: root,
    disableProjectMcp: true,
    append: "SECRET_USER_MEMORY=hello",
  });
  try {
    const promptIdx = built.spawn.args.indexOf("--append-system-prompt");
    assert.ok(promptIdx >= 0);
    const promptArg = built.spawn.args[promptIdx + 1]!;
    // 命令行里是临时文件路径而非敏感原文
    assert.ok(!promptArg.includes("SECRET_USER_MEMORY"));
    assert.equal(fs.readFileSync(promptArg, "utf8"), "SECRET_USER_MEMORY=hello");

    const cfgIdx = built.spawn.args.indexOf("--config");
    assert.ok(cfgIdx >= 0);
    const overlay = JSON.parse(fs.readFileSync(built.spawn.args[cfgIdx + 1]!, "utf8"));
    assert.deepEqual(overlay, { mcp: { shared: false, enableProjectConfig: false } });
  } finally {
    built.cleanup();
  }

  // 覆盖目录被普通文件占住导致写入失败 -> 必须直接抛错拒绝启动
  const overlayDir = path.join(dataDir, "omp");
  fs.rmSync(overlayDir, { recursive: true, force: true });
  fs.writeFileSync(overlayDir, "not-a-dir");
  try {
    assert.throws(() => launchSpec({ cwd: root, disableProjectMcp: true }), /无法创建 OMP 隔离配置文件/);
  } finally {
    fs.rmSync(overlayDir, { force: true });
  }
});

test("parseModelsJson 正确解析 chat 模型与各模型独立的思考档位，容忍非对象 JSON", () => {
  assert.deepEqual(parseModelsJson("null"), []);
  const models = parseModelsJson(
    JSON.stringify({
      models: [
        null,
        { provider: "cpa-openai", kind: "chat", id: "gpt-6.2-sol", selector: "cpa-openai/gpt-6.2-sol", name: "gpt-6.2-sol", thinking: ["low", "high"] },
        { provider: "cpa-openai", kind: "embedding", id: "embed-1", selector: "cpa-openai/embed-1", name: "embed-1" },
        { provider: "cpa-google", kind: "chat", id: "gemini-4-neon", selector: "cpa-google/gemini-4-neon", name: "gemini-4-neon", thinking: ["minimal", "low", "high"] },
      ],
    }),
    "cpa-google/gemini-4-neon",
  );
  assert.equal(models.length, 2);
  assert.deepEqual(models[0], {
    id: "cpa-openai/gpt-6.2-sol",
    label: "gpt-6.2-sol",
    description: "cpa-openai",
    efforts: ["off", "auto", "low", "high"],
  });
  assert.deepEqual(models[1], {
    id: "cpa-google/gemini-4-neon",
    label: "gemini-4-neon",
    description: "cpa-google",
    efforts: ["off", "auto", "minimal", "low", "high"],
    isDefault: true,
  });
});

test("OMP ACP 完整流程：授权卡、多段文本分隔、思考摘要、用量/重启费用、原生计划模式、模型热切换、分叉与后台 complete", { timeout: 15000 }, async () => {
  const ompHomeDir = path.join(root, "omp-home");
  fs.mkdirSync(ompHomeDir, { recursive: true });
  useTestCli(ompHomeDir);

  const driver = new OmpDriver();
  assert.equal(driver.id, "omp");
  assert.deepEqual((await driver.catalog()).map((m) => m.id), [
    "cpa-openai/gpt-6.2-sol",
    "cpa-google/gemini-4-neon",
    "cpa-openai/plain-model",
  ]);

  let result = deferred<TurnResult>();
  let permReq = deferred<InteractionSpec>();
  let permDec = deferred<InteractionOutcome>();
  const steps: [string, string][] = [];
  let usage: TokenUsage | undefined;
  let ctx: ContextUsage | undefined;
  let todos: TodoItem[] | undefined;

  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const session = driver.createSession(
    { cwd: workDir, uploadsDir: workDir },
    {
      onSessionId() {},
      onTextDelta() {},
      onText() {},
      onStep: (k, t) => steps.push([k, t]),
      onUsage: (u) => { usage = u; },
      onContext: (c) => { ctx = c; },
      onTodos: (t) => { todos = t; },
      onResult: (r) => result.resolve(r),
      onError: (e) => result.reject(e),
    },
    async (spec) => {
      permReq.resolve(spec);
      return permDec.promise;
    },
  );

  try {
    // 第 1 轮：触发权限审批 -> 允许一次 -> 验证多段正文补空行、思考合并、用量与费用
    session.send({ text: "run-bash", attachments: [] });
    const req = await permReq.promise;
    assert.equal(req.kind, "approval");
    assert.match(req.title, /echo hi/);
    permDec.resolve({ settlement: "allow-once", answers: {} });
    const r1 = await result.promise;
    assert.equal(r1.text, "Part1\n\nPart2");
    assert.equal(r1.tokens, 675);
    assert.equal(r1.costUsd, 0.0125);
    assert.deepEqual(usage, { input: 100, output: 25, cacheRead: 500, cacheWrite: 50, reasoning: undefined });
    assert.deepEqual(ctx, { used: 1200, window: 200000, percent: 0.6 });
    assert.ok(steps.some(([k, t]) => k === "thinking" && t.includes("Need to run a shell command.")));

    // 第 2 轮：热切换模型、思考档位与原生计划模式
    await session.setModel("cpa-google/gemini-4-neon", "low");
    await session.setPlan(true);
    result = deferred<TurnResult>();
    session.send({ text: "check-mode", attachments: [] });
    const r2 = await result.promise;
    assert.equal(r2.text, "mode=plan model=cpa-google/gemini-4-neon thinking=low");
    assert.deepEqual(todos, [{ content: "Inspect code", status: "completed" }]);

    // 切到不支持思考档位的模型会自动清空 effort
    await session.setModel("cpa-openai/plain-model");
    assert.equal(session.peekRuntime().effort, undefined);

    // 切到完全允许模式重启进程，验证重启后费用不被历史最大值吃掉（应为新进程的完整 0.0125）
    await session.setPlan(false);
    await session.setPermission("full");
    result = deferred<TurnResult>();
    session.send({ text: "run-bash", attachments: [] });
    const r3 = await result.promise;
    assert.equal(r3.text, "Part1\n\nPart2");
    assert.equal(r3.costUsd, 0.0125);

    // 严格权限语义：ACP 只提供 allow_always 时绝不升级放行，必须返回 cancelled
    await session.setPermission("ask");
    result = deferred<TurnResult>();
    session.send({ text: "only-always-perm", attachments: [] });
    const r4 = await result.promise;
    assert.equal(r4.text, "perm=cancelled:");

    // 会话分叉（通过 ACP session/fork）
    assert.ok(session.sessionId);
    const forkedId = await driver.forkAt(session.sessionId, workDir);
    assert.ok(forkedId && forkedId !== session.sessionId);

    // 后台 complete() 走独立临时会话目录，不污染用户 sessions
    const json = await driver.complete({
      system: "return json",
      prompt: "json-probe",
      schema: { type: "object", properties: { ok: { type: "boolean" } } },
    });
    assert.deepEqual(json, { ok: true, engine: "omp" });
    assert.equal(fs.existsSync(path.join(ompHomeDir, "sessions")), false);
  } finally {
    await session.dispose();
    await driver.stop();
  }
});

test("P1-1 回归：中断成功后立刻发送下一轮，等待超过 1.5s 不会误杀新一轮进程", { timeout: 10000 }, async () => {
  const ompHomeDir = path.join(root, "omp-interrupt-home");
  fs.mkdirSync(ompHomeDir, { recursive: true });
  useTestCli(ompHomeDir);

  const workDir = path.join(root, "work-int");
  fs.mkdirSync(workDir, { recursive: true });
  const driver = new OmpDriver();
  let result = deferred<TurnResult>();
  let errBox = deferred<unknown>();
  const started = deferred<void>();

  const session = driver.createSession(
    { cwd: workDir, uploadsDir: workDir },
    {
      onSessionId() {},
      onTextDelta: () => started.resolve(),
      onText() {},
      onStep() {},
      onResult: (r) => result.resolve(r),
      onError: (e) => errBox.resolve(e),
    },
    async () => ({ settlement: "allow-once", answers: {} }),
  );

  try {
    session.send({ text: "slow-turn", attachments: [] });
    await started.promise;
    await session.interrupt();
    const err = await errBox.promise;
    assert.match(String(err), /interrupted/);

    // 立刻发送下一轮并持续超过 1.5s（slow-turn 需 2.5s），确认不会被旧定时器杀死
    result = deferred<TurnResult>();
    errBox = deferred<unknown>();
    session.send({ text: "slow-turn", attachments: [] });
    const r2 = await Promise.race([
      result.promise,
      errBox.promise.then((e) => { throw e; }),
    ]);
    assert.equal(r2.text, "working...done");
  } finally {
    await session.dispose();
  }
});

test("P1-2 回归：full 运行中收紧权限/开启计划模式立刻回收旧进程；缺失 mode 项时计划模式拒绝发送", { timeout: 10000 }, async () => {
  const ompHomeDir = path.join(root, "omp-perm-tighten");
  fs.mkdirSync(ompHomeDir, { recursive: true });
  useTestCli(ompHomeDir);

  const workDir = path.join(root, "work-perm");
  fs.mkdirSync(workDir, { recursive: true });
  const driver = new OmpDriver();
  let result = deferred<TurnResult>();
  let errBox = deferred<unknown>();
  const started = deferred<void>();
  let permAsked = 0;

  const session = driver.createSession(
    { cwd: workDir, uploadsDir: workDir, permission: "full" },
    {
      onSessionId() {},
      onTextDelta: () => started.resolve(),
      onText() {},
      onStep() {},
      onResult: (r) => result.resolve(r),
      onError: (e) => errBox.resolve(e),
    },
    async () => {
      permAsked++;
      return { settlement: "allow-once", answers: {} };
    },
  );

  try {
    // 以 full 运行慢轮次，途中收紧到 ask -> 立刻中止旧的 --auto-approve 进程
    session.send({ text: "slow-turn", attachments: [] });
    await started.promise;
    await session.setPermission("ask");
    const err = await errBox.promise;
    assert.match(String(err), /interrupted/);

    // 下一轮新进程不再带 --auto-approve，必须弹审批卡
    result = deferred<TurnResult>();
    errBox = deferred<unknown>();
    session.send({ text: "run-bash", attachments: [] });
    await result.promise;
    assert.equal(permAsked, 1);
  } finally {
    await session.dispose();
  }

  // 缺失 mode 配置项时，plan 模式必须报错阻断，不能静默继续
  const prevNoMode = process.env.OMP_TEST_NO_MODE;
  process.env.OMP_TEST_NO_MODE = "1";
  const failPlan = deferred<unknown>();
  const planSession = driver.createSession(
    { cwd: workDir, uploadsDir: workDir, plan: true },
    {
      onSessionId() {},
      onTextDelta() {},
      onText() {},
      onStep() {},
      onResult() {},
      onError: (e) => failPlan.resolve(e),
    },
    async () => ({ settlement: "deny", answers: {} }),
  );
  try {
    planSession.send({ text: "hello", attachments: [] });
    const err = await failPlan.promise;
    assert.match(String(err), /mode|计划/);
  } finally {
    if (prevNoMode === undefined) delete process.env.OMP_TEST_NO_MODE;
    else process.env.OMP_TEST_NO_MODE = prevNoMode;
    await planSession.dispose();
  }
});

test("P1-3 回归：成员无 OMP 权限时记忆整理 pickDriver 拒绝返回 OMP", () => {
  const member = createUser({ name: "omp-no-perm-member", role: "member", password: "test-password" });
  updateUser(member.id, { permissions: { agents: [] } });
  const driver = new OmpDriver();
  hub.registerDriver(driver);
  const prev = structuredClone(config());
  try {
    const cfg = structuredClone(prev);
    cfg.agents.omp.enabled = true;
    saveConfig(cfg);
    assert.equal(pickDriver(member.id, { agent: "omp" }), undefined);
    assert.equal(pickDriver(member.id, { agent: "auto" }), undefined);

    updateUser(member.id, { permissions: { agents: ["omp"] } });
    assert.equal(pickDriver(member.id, { agent: "omp" })?.id, "omp");
  } finally {
    saveConfig(prev);
  }
});

test("P2-6/7/8 回归：Hub /steer 接通、后台 complete 超时杀进程删目录、失效模型明确报错、健康检查忽略 stderr", { timeout: 15000 }, async () => {
  const ompHomeDir = path.join(root, "omp-p2-home");
  fs.mkdirSync(ompHomeDir, { recursive: true });
  useTestCli(ompHomeDir);
  const workDir = path.join(root, "work-p2");
  fs.mkdirSync(workDir, { recursive: true });
  const driver = new OmpDriver();

  // P2-8: 显式指定不存在的模型必须报错，不能静默回退
  const modelErr = deferred<unknown>();
  const badModelSession = driver.createSession(
    { cwd: workDir, uploadsDir: workDir, model: "cpa-openai/unknown-model" },
    {
      onSessionId() {},
      onTextDelta() {},
      onText() {},
      onStep() {},
      onResult() {},
      onError: (e) => modelErr.resolve(e),
    },
    async () => ({ settlement: "deny", answers: {} }),
  );
  try {
    badModelSession.send({ text: "hello", attachments: [] });
    assert.match(String(await modelErr.promise), /未提供模型/);
  } finally {
    await badModelSession.dispose();
  }

  // P2-7: complete() 超时后立刻回收子进程并清理临时 probe 目录
  const pidFile = path.join(root, "hang.pid");
  const prevPidFile = process.env.OMP_TEST_PID_FILE;
  process.env.OMP_TEST_PID_FILE = pidFile;
  const tmpBefore = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("agent-loft-omp-probe-")));
  try {
    await assert.rejects(
      () =>
        driver.complete({
          system: "sys",
          prompt: "hang-forever",
          schema: { type: "object" },
          timeoutMs: 400,
        }),
      /超时/,
    );
    await new Promise((r) => setTimeout(r, 350));
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      assert.throws(() => process.kill(pid, 0), "超时后子进程必须已退出");
    }
    const tmpAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("agent-loft-omp-probe-") && !tmpBefore.has(n));
    assert.deepEqual(tmpAfter, []);
  } finally {
    if (prevPidFile === undefined) delete process.env.OMP_TEST_PID_FILE;
    else process.env.OMP_TEST_PID_FILE = prevPidFile;
  }

  // P2-6: 通过 Hub 发送 /steer 真正触达 OmpSession.steer()
  const admin = createUser({ name: "omp-steer-admin", role: "admin", password: "test-password" });
  hub.registerDriver(driver);
  const convKey = "web:omp-steer-test";
  hub.ensure({ key: convKey, channel: "web", channelId: "web", defaultAgent: "omp", owner: admin.id, cwd: workDir });
  const gotDelta = deferred<void>();
  const gotResult = deferred<string>();
  const onHubEvent = ({ key, ev }: { key: string; ev: { type: string; text?: string } }) => {
    if (key !== convKey) return;
    if (ev.type === "delta" && ev.text?.includes("working")) gotDelta.resolve();
    if (ev.type === "result") gotResult.resolve(ev.text ?? "");
  };
  hub.on("event", onHubEvent);
  try {
    hub.send(convKey, { text: "slow-turn", attachments: [] }, { channel: "web", channelId: "web", name: "admin" });
    await gotDelta.promise;
    hub.send(convKey, { text: "/steer add-detail", attachments: [] }, { channel: "web", channelId: "web", name: "admin" });
    const finalText = await gotResult.promise;
    assert.match(finalText, /steered:add-detail/);
  } finally {
    hub.off("event", onHubEvent);
    await hub.drop(convKey, "test-done");
  }

  // 健康检查：即使 stderr 输出告警也能正确解析 stdout JSON
  const prevWarn = process.env.OMP_TEST_STDERR_WARN;
  process.env.OMP_TEST_STDERR_WARN = "1";
  try {
    const h = (await agentHealth(true)).find((a) => a.id === "omp");
    assert.equal(h?.installed, true);
    assert.equal(h?.loggedIn, true);
    assert.match(h?.account ?? "", /3 个模型/);
  } finally {
    if (prevWarn === undefined) delete process.env.OMP_TEST_STDERR_WARN;
    else process.env.OMP_TEST_STDERR_WARN = prevWarn;
  }
});

test("OMP 直读本地 JSONL 会话列表与历史：不启动 CLI 进程且容忍损坏/null 行", async () => {
  const ompHomeDir = path.join(root, "omp-local");
  const proj = path.join(root, "proj-omp");
  const sid = "01a277e6-5d86-7782-a12c-ab7f990dfb60";
  const sessDir = path.join(ompHomeDir, "sessions", "-proj-omp");
  fs.mkdirSync(sessDir, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });

  const lines = [
    "null",
    "123",
    "[]",
    "{broken-json",
    JSON.stringify({ type: "title", v: 1, title: "", updatedAt: "2026-12-15T04:12:00.000Z" }),
    JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-12-15T04:11:55.000Z", cwd: proj }),
    JSON.stringify({
      type: "message", id: "u1", parentId: null, timestamp: "2026-12-15T04:11:56.000Z",
      message: { role: "user", content: [{ type: "text", text: "帮我检查构建错误<agent-loft-context>\n隐藏\n</agent-loft-context>" }, { type: "image", data: "x" }] },
    }),
    JSON.stringify({
      type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-15T04:11:58.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Inspect package scripts first" },
          { type: "toolCall", id: "t1", name: "read", arguments: { path: "package.json" } },
          { type: "toolCall", id: "t2", name: "bash", arguments: { command: "npm run typecheck" } },
          { type: "text", text: "已经定位并修好了。" },
        ],
      },
    }),
  ];
  fs.writeFileSync(path.join(sessDir, `2026-12-15T04-11-55-000Z_${sid}.jsonl`), lines.join("\n") + "\n");

  const cfg = structuredClone(config());
  cfg.agents.omp.home = ompHomeDir;
  cfg.agents.omp.path = path.join(root, "must-not-spawn-omp");
  saveConfig(cfg);

  const driver = new OmpDriver();
  const listed = await driver.listSessions(proj, 10);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, sid);
  assert.equal(listed[0]?.title, "帮我检查构建错误");
  assert.equal(await driver.sessionExists(sid, proj), true);
  assert.equal(await driver.sessionTitle(sid), "帮我检查构建错误");

  const history = await driver.readHistory(sid, proj);
  assert.equal(history.length, 2);
  assert.equal(history[0]?.role, "user");
  assert.equal(history[0]?.text, "帮我检查构建错误\n📎 图片");
  assert.equal(history[1]?.role, "assistant");
  assert.equal(history[1]?.text, "已经定位并修好了。");
  assert.deepEqual(history[1]?.steps, [
    "💭 Inspect package scripts first",
    "📖 read: package.json",
    "🔧 $ npm run typecheck",
  ]);
});

test("OMP models.yml 表单与 YAML 双模式读写：保留高级字段、0600 权限与严格校验", async () => {
  const { readOmpModelsConfig, saveOmpProvider, deleteOmpProvider, saveOmpModelsYaml, ompModelsFile, discoverOmpModels } = await import("../src/agents/omp/models-config.js");
  const { config, saveConfig } = await import("../src/core/config.js");

  const ompDir = path.join(root, "omp-models-cfg");
  const cfg = structuredClone(config());
  cfg.agents.omp.home = ompDir;
  saveConfig(cfg);

  // 1) 文件不存在时返回空视图
  const empty = readOmpModelsConfig();
  assert.equal(empty.exists, false);
  assert.equal(empty.providers.length, 0);
  assert.equal(empty.parseError, null);
  assert.equal(empty.path, path.join(ompDir, "models.yml"));

  // 2) 通过 YAML 写入含高级字段（headers / cost / name）的配置
  const initialYaml = [
    "providers:",
    "  cpa-openai:",
    "    baseUrl: https://proxy.example.com/v1",
    "    api: openai-responses",
    "    apiKey: sk-secret-123",
    "    headers:",
    "      X-Custom: keep-me",
    "    models:",
    "      - id: gpt-5.4",
    "        name: GPT 5.4 Pro",
    "        reasoning: true",
    "        input: [text, image]",
    "        contextWindow: 200000",
    "        maxTokens: 65536",
    "        cost:",
    "          input: 1.5",
  ].join("\n");
  const afterYaml = saveOmpModelsYaml(initialYaml);
  assert.equal(afterYaml.exists, true);
  assert.equal(afterYaml.providers.length, 1);
  assert.equal(afterYaml.providers[0]?.id, "cpa-openai");
  assert.equal(afterYaml.providers[0]?.hasKey, true);
  assert.equal(afterYaml.providers[0]?.models[0]?.name, "GPT 5.4 Pro");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(ompModelsFile()).mode & 0o777, 0o600);
  }

  // 3) 表单编辑：不传 apiKey 时沿用原 Key，且保留 headers、model.name、model.cost 等未编辑字段
  await assert.rejects(discoverOmpModels("https://proxy2.example.com/v1", "openai-responses", undefined, "cpa-openai"), /地址已更改/);
  assert.throws(() => saveOmpProvider({
    id: "cpa-openai", baseUrl: "https://proxy2.example.com/v1", api: "openai-responses", models: [{ id: "gpt-5.4" }],
  }), /地址已更改/);
  const afterEdit = saveOmpProvider({
    id: "cpa-openai",
    baseUrl: "https://proxy.example.com/v1/",
    api: "openai-responses",
    models: [{ id: "gpt-5.4", reasoning: true, image: true, contextWindow: 256000, maxTokens: 32768 }],
  });
  assert.equal(afterEdit.providers[0]?.baseUrl, "https://proxy.example.com/v1");
  assert.equal(afterEdit.providers[0]?.hasKey, true);
  assert.match(afterEdit.raw, /sk-secret-123/);
  assert.match(afterEdit.raw, /X-Custom: keep-me/);
  assert.match(afterEdit.raw, /GPT 5\.4 Pro/);
  assert.match(afterEdit.raw, /input: 1\.5/);

  // 4) 表单新增第二个服务商 & 删除第一个服务商
  saveOmpProvider({
    id: "local-ollama",
    name: "本地 Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    api: "openai-completions",
    apiKey: "",
    models: [{ id: "qwen3-coder", reasoning: false, image: false }],
  });
  const afterDel = deleteOmpProvider("cpa-openai");
  assert.deepEqual(afterDel.providers.map((p) => p.id), ["local-ollama"]);
  assert.equal(afterDel.providers[0]?.hasKey, false);

  // 5) 非法 YAML 保存时拒绝且不覆盖原文件
  const beforeBad = fs.readFileSync(ompModelsFile(), "utf8");
  assert.throws(() => saveOmpModelsYaml("providers:\n  broken: [1, 2"), /YAML 语法有误/);
  assert.throws(() => saveOmpModelsYaml("- not-a-mapping"), /顶层必须是 YAML 映射对象/);
  assert.throws(() => saveOmpModelsYaml("providers:\n  bad:\n    models:\n      - name: missing-id"), /非空字符串 id/);
  assert.equal(fs.readFileSync(ompModelsFile(), "utf8"), beforeBad);

  // 6) 磁盘上存在损坏 YAML 时 readOmpModelsConfig 优雅返回 parseError 而不抛错
  fs.writeFileSync(ompModelsFile(), "providers:\n  bad: [", "utf8");
  const broken = readOmpModelsConfig();
  assert.equal(broken.exists, true);
  assert.ok(broken.parseError && broken.parseError.includes("YAML 语法有误"));
  assert.equal(broken.providers.length, 0);
});

test("OMP 服务端异步安装：单飞防并发、装好自动回填路径、失败返回清晰错误", async (t) => {
  const { _setOmpInstallerDepsForTest, getOmpInstallStatus, startOmpInstall } = await import("../src/agents/omp/install.js");
  t.after(() => _setOmpInstallerDepsForTest());

  // 1) 未安装 -> 异步安装成功并自动回填绝对路径
  let installed = false;
  let persistedPath = "";
  let releaseInstall!: () => void;
  let execCount = 0;

  _setOmpInstallerDepsForTest({
    probe: async () =>
      installed
        ? { installed: true, path: "/home/test/.local/bin/omp", version: "19.6.1", needsPathUpdate: true }
        : { installed: false },
    plan: async () => ({
      supported: true,
      via: "omp.sh 安装脚本",
      cmd: "/bin/sh",
      args: ["-c", "echo ok"],
      display: "curl -fsSL https://omp.sh/install | sh",
    }),
    exec: async (_cmd, _args, _env, onChunk) => {
      execCount++;
      onChunk("downloading omp...\n");
      await new Promise<void>((r) => { releaseInstall = r; });
      installed = true;
      onChunk("installed omp 19.6.1\n");
      return { code: 0, out: "downloading omp...\ninstalled omp 19.6.1\n" };
    },
    onInstalled: (p) => { persistedPath = p; },
  });

  const s0 = await getOmpInstallStatus();
  assert.equal(s0.installed, false);
  assert.equal(s0.busy, false);

  const [s1, s2] = await Promise.all([startOmpInstall(), startOmpInstall()]);
  assert.equal(s1.busy, true);
  assert.equal(s2.busy, true);
  assert.equal(execCount, 1);

  releaseInstall();
  await new Promise((r) => setTimeout(r, 30));
  const s3 = await getOmpInstallStatus();
  assert.equal(s3.busy, false);
  assert.equal(s3.installed, true);
  assert.equal(s3.ok, true);
  assert.equal(s3.version, "19.6.1");
  assert.equal(persistedPath, "/home/test/.local/bin/omp");

  // 2) 安装脚本返回非 0 时记录失败原因
  _setOmpInstallerDepsForTest({
    probe: async () => ({ installed: false }),
    plan: async () => ({
      supported: true,
      via: "omp.sh 安装脚本",
      cmd: "/bin/sh",
      args: ["-c", "exit 7"],
      display: "curl -fsSL https://omp.sh/install | sh",
    }),
    exec: async () => ({ code: 7, out: "curl: (7) Failed to connect" }),
  });

  await startOmpInstall();
  await new Promise((r) => setTimeout(r, 30));
  const failed = await getOmpInstallStatus();
  assert.equal(failed.busy, false);
  assert.equal(failed.installed, false);
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /退出码 7/);
  assert.match(failed.error ?? "", /Failed to connect/);
});
