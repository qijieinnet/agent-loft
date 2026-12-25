import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-bot-delegation-"));
process.env.AGENT_LOFT_HOME = home;

const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { createUser, getUser } = await import("../src/core/users.js");
const { createExpert } = await import("../src/core/experts.js");
const { hub } = await import("../src/core/hub.js");
const { interactions } = await import("../src/core/interactions.js");
const { addMemoryEntry, setMemoryOptions } = await import("../src/core/memory.js");
const { sessionMemory } = await import("../src/core/personal.js");
const { getConversation } = await import("../src/core/store.js");
const { stripContext } = await import("../src/core/expert-prompt.js");
const { addBotMember, botPromptBlock, createBot } = await import("../src/core/bots.js");
const { DELEGATION_DEFAULT_TIMEOUT_MS, DELEGATION_MAX_TIMEOUT_MS, executeBotDelegation, listDelegatableBots, validateDelegation } = await import("../src/core/bot-delegation.js");
const { startTasksBridge, stopTasksBridge } = await import("../src/core/tasks-bridge.js");
const { signTaskCaller, TASK_TOOL_TIMEOUT_SEC, tasksSocketPath } = await import("../src/core/tasks-mcp.js");

loadConfig();
const wsRoot = path.join(home, "workspace");
fs.mkdirSync(wsRoot, { recursive: true });
saveConfig({ ...structuredClone(config()), workspaceRoot: wsRoot });

let lastReceivedPrompt = "";
let lastSessionExpertName = "";
let lastSessionMemoPrompt = "";
let lastSessionDeveloperPrompt = "";
let lastSessionConvKey = "";
let replyFactory: (text: string, convExpert?: string, convKey?: string) => string | Promise<string> = (text, ex) =>
  `[${ex ?? "bot"}] 查询结果：本月总支出 ¥4,280（收到：${text.slice(0, 30)}）`;

hub.registerDriver({
  id: "claude",
  label: "FakeClaude",
  capabilities: { effort: false, fork: false, cost: false, streaming: false },
  start: async () => {},
  stop: async () => {},
  createSession: (opts, events) => {
    const exName = opts.expert?.name ?? "Claude";
    const memoPrompt = opts.memoPrompt ?? "";
    const devPrompt = opts.developerPrompt ?? "";
    const convKey = opts.tasks?.convKey ?? "";
    return {
      sessionId: `fake-${Date.now()}`,
      send: (input) => {
        lastReceivedPrompt = input.text;
        lastSessionExpertName = exName;
        lastSessionMemoPrompt = memoPrompt;
        lastSessionDeveloperPrompt = devPrompt;
        lastSessionConvKey = convKey;
        setImmediate(async () => {
          events.onTurnStart?.();
          try {
            const text = await replyFactory(input.text, exName, convKey);
            events.onResult({ text, durationMs: 12, tokens: 42 });
          } catch (err) {
            events.onError(err instanceof Error ? err : new Error(String(err)));
          }
        });
      },
      interrupt: async () => {},
      setModel: async () => {},
      describeRuntime: async () => ({ model: "fake" }),
      dispose: async () => {},
    };
  },
  listSessions: async () => [],
  sessionExists: async () => true,
  readHistory: async () => [],
  listModels: async () => [],
  catalog: async () => [],
  defaults: async () => ({}),
  statusLines: async () => [],
  diagnose: (err) => ({ kind: "unknown", chatMessage: String(err), consoleHint: "" }),
});

const admin = getUser(createUser({ name: "dlg-admin", password: "password-1", role: "admin" }).id)!;
const alice = getUser(createUser({ name: "dlg-alice", password: "password-1", role: "member" }).id)!;

const generalExpert = createExpert(admin.id, {
  name: "日常助理",
  engine: "claude",
  access: "web",
  shared: true,
  prompt: "日常问答助理，没有本地账本文件权限。",
});
const ledgerExpert = createExpert(admin.id, {
  name: "账本专家",
  engine: "claude",
  access: "read",
  shared: true,
  prompt: "负责查询本地账本和统计收支。",
});

const botA = createBot(admin.id, { expertId: generalExpert.id, name: "日常助手 A", soul: "负责综合汇总" }, ["claude"]);
const botB = createBot(admin.id, { expertId: ledgerExpert.id, name: "账本管家 B", soul: "负责查账与预算" }, ["claude"]);
const botC = createBot(admin.id, { expertId: generalExpert.id, name: "分析助手 C" }, ["claude"]);
const botD = createBot(admin.id, { expertId: generalExpert.id, name: "归档助手 D" }, ["claude"]);

function callBridge(userId: string, convKey: string, tool: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(tasksSocketPath);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      sock.write(`${JSON.stringify({ user: userId, conv: convKey, sig: signTaskCaller(userId, convKey), tool, args })}\n`);
    });
    sock.on("data", (chunk) => {
      buf += chunk;
      const n = buf.indexOf("\n");
      if (n >= 0) {
        sock.destroy();
        resolve(JSON.parse(buf.slice(0, n)) as { text: string; isError?: boolean });
      }
    });
    sock.on("error", reject);
  });
}

test("跨 Bot 双向同步通信：发现能力、审批确认、目标 Bot 用自身权限查询并回传结果", async (t) => {
  startTasksBridge();
  t.after(() => stopTasksBridge());

  assert.equal(DELEGATION_DEFAULT_TIMEOUT_MS, 120 * 60_000, "跨 Bot 委托默认超时应为 120 分钟");
  assert.equal(DELEGATION_MAX_TIMEOUT_MS, 120 * 60_000, "跨 Bot 委托上限超时应为 120 分钟");
  assert.equal(TASK_TOOL_TIMEOUT_SEC, 120 * 60, "内置任务 MCP 工具超时应为 120 分钟");

  // 1. 能力发现：botA 能看到 botB（含“能读文件”权限与职责），看不到自己
  const list = listDelegatableBots(admin.id, botA.id);
  const foundB = list.find((b) => b.id === botB.id);
  assert.ok(foundB);
  assert.equal(foundB!.accessLabel, "能读文件");
  assert.ok(!list.some((b) => b.id === botA.id));

  // 2. 经 MCP 桥接列出可委托 Bot
  const discover = await callBridge(admin.id, botA.mainConvKey, "bot_delegate", {});
  assert.ok(!discover.isError);
  assert.ok(discover.text.includes("账本管家 B"));
  assert.ok(discover.text.includes("能读文件"));

  // 3. 发起同步委托：弹授权卡，用户批准后，目标 Bot 用自己的“账本专家”执行并直接回传查询结果
  const notices: string[] = [];
  const onEv = (env: { key: string; ev: { type: string; text?: string } }) => {
    if (env.key === botA.mainConvKey && env.ev.type === "notice" && env.ev.text) notices.push(env.ev.text);
  };
  hub.on("event", onEv);
  t.after(() => hub.off("event", onEv));

  let approvalDetail = "";
  const onIx = (ix: { id: string; convKey: string; spec: { kind: string; detail?: string } }) => {
    if (ix.convKey === botA.mainConvKey && ix.spec.kind === "approval") {
      approvalDetail = ix.spec.detail ?? "";
      interactions.decide(ix.id, "allow-once", "测试批准");
    }
  };
  interactions.on("created", onIx);
  t.after(() => interactions.off("created", onIx));

  let verifiedDuringTurn: Record<string, unknown> | undefined;
  const prevFactory = replyFactory;
  replyFactory = async (text, ex, convKey) => {
    if (convKey) {
      const check = await callBridge(admin.id, convKey, "bot_verify_delegation", {});
      verifiedDuringTurn = JSON.parse(check.text) as Record<string, unknown>;
    }
    return prevFactory(text, ex, convKey);
  };
  t.after(() => { replyFactory = prevFactory; });

  const res = await callBridge(admin.id, botA.mainConvKey, "bot_delegate", {
    target_bot_id: botB.id,
    instruction: "请查询本月餐饮和总支出明细",
    wait: true,
    mode: "isolated",
  });

  assert.ok(!res.isError, res.text);
  assert.ok(approvalDetail.includes("账本管家 B"), "授权卡应标明目标 Bot");
  assert.ok(approvalDetail.includes("能读文件"), "授权卡应标明目标权限范围");
  assert.ok(approvalDetail.includes("同步等待结果回传"), "授权卡应标明回传方式");
  assert.equal(lastSessionExpertName, "账本专家", "应使用目标 Bot 自己的专家执行");
  assert.ok(lastReceivedPrompt.includes("请查询本月餐饮和总支出明细"));
  assert.ok(lastReceivedPrompt.includes("<agent-loft-context>"), "委托消息应附带平台验权上下文");
  assert.match(lastReceivedPrompt, /当前服务端时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, "委托上下文应注入当前服务端时间");
  assert.ok(lastReceivedPrompt.includes("bot_verify_delegation"), "委托上下文应引导通过服务端工具核验");
  assert.ok(lastReceivedPrompt.includes("发起人「dlg-admin」（本 Bot 所有者本人）"), "委托上下文应标明所有者身份");
  assert.ok(lastReceivedPrompt.includes("跨 Bot 授权卡"), "委托上下文应明确说明已通过跨 Bot 授权卡审批");
  assert.ok(!stripContext(lastReceivedPrompt).includes("<agent-loft-context>"), "展示给用户的文本应剥离平台上下文");
  assert.ok(lastSessionMemoPrompt.includes("本 Bot 所有者「dlg-admin」本人"), "目标隔离会话系统背景应确认所有者身份");
  assert.match(lastSessionMemoPrompt, /当前服务端时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, "目标隔离会话系统背景应注入当前服务端时间");
  assert.ok(lastSessionMemoPrompt.includes("bot_verify_delegation"), "目标隔离会话系统背景应提供服务端核验指引");
  assert.equal(verifiedDuringTurn?.verified, true, "目标 Bot 轮次内调用 bot_verify_delegation 应返回服务端验证通过");
  assert.equal(verifiedDuringTurn?.approved_via_card, true);
  assert.match(String(verifiedDuringTurn?.current_date ?? ""), /^\d{4}-\d{2}-\d{2}$/, "核验结果应包含本地当前日期");
  assert.match(String(verifiedDuringTurn?.current_time ?? ""), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, "核验结果应包含本地当前时间");
  assert.equal((verifiedDuringTurn?.requester as { is_bot_owner?: boolean })?.is_bot_owner, true);
  assert.equal((verifiedDuringTurn?.source_bot as { name?: string })?.name, "日常助手 A");
  assert.equal(verifiedDuringTurn?.approved_instruction, "请查询本月餐饮和总支出明细");

  // 普通非委托会话（以及委托结束后的会话）不可伪造核验通过
  const normalCheck = JSON.parse((await callBridge(admin.id, botB.mainConvKey, "bot_verify_delegation", {})).text) as { verified: boolean };
  assert.equal(normalCheck.verified, false, "普通会话不得返回 verified: true");
  const afterCheck = JSON.parse((await callBridge(admin.id, lastSessionConvKey, "bot_verify_delegation", {})).text) as { verified: boolean };
  assert.equal(afterCheck.verified, false, "委托结束后凭据应自动回收");

  assert.ok(res.text.includes("本月总支出 ¥4,280"), "Bot A 应在同一轮拿到 Bot B 的查询结果");
  assert.ok(notices.some((n) => n.includes("已收到 Bot「账本管家 B」的协助回复")), "发起方对话应留下协作审计记录");
});

test("用户拒绝跨 Bot 委托授权卡：目标 Bot 绝不被唤醒", async (t) => {
  startTasksBridge();
  t.after(() => stopTasksBridge());
  lastReceivedPrompt = "";

  const onIx = (ix: { id: string; convKey: string }) => {
    if (ix.convKey === botA.mainConvKey) interactions.decide(ix.id, "deny", "测试拒绝");
  };
  interactions.on("created", onIx);
  t.after(() => interactions.off("created", onIx));

  const res = await callBridge(admin.id, botA.mainConvKey, "bot_delegate", {
    target_bot_id: botB.id,
    instruction: "查询隐私账本",
  });
  assert.equal(res.isError, true);
  assert.ok(res.text.includes("没有同意"));
  assert.equal(lastReceivedPrompt, "", "拒绝后目标 Bot 不应收到任何消息");
});

test("防循环委托（A → B → A）与嵌套深度上限（最多 2 层）", async () => {
  let innerCheckError = "";
  let depthCheckError = "";

  replyFactory = async (_text, exName) => {
    if (exName === "账本专家") {
      // 找到当前正在运行的 delegation 会话（botB）
      const dlgConv = [...hub.list()].find((c) => c.botId === botB.id && c.botRole === "delegation")!;
      // 1) 尝试 B -> A 循环委托，必须被拦截
      try {
        validateDelegation({ userId: admin.id, fromConvKey: dlgConv.key, fromBotId: botB.id, targetBotId: botA.id });
      } catch (err) {
        innerCheckError = err instanceof Error ? err.message : String(err);
      }
      // 2) 允许 B -> C（深度 2），再在 C 里尝试 C -> D（深度 3）必须被拦截
      const nested = await executeBotDelegation({
        userId: admin.id,
        fromConvKey: dlgConv.key,
        fromBotId: botB.id,
        targetBotId: botC.id,
        instruction: "二层协助",
        wait: true,
      });
      assert.equal(nested.ok, true);
      return `账本+二层汇总：${nested.reply}`;
    }
    // 在 botC 的二层委托里尝试第三层 C -> D
    const dlgC = [...hub.list()].find((c) => c.botId === botC.id && c.botRole === "delegation");
    if (dlgC) {
      try {
        validateDelegation({ userId: admin.id, fromConvKey: dlgC.key, fromBotId: botC.id, targetBotId: botD.id });
      } catch (err) {
        depthCheckError = err instanceof Error ? err.message : String(err);
      }
    }
    return "C 已完成";
  };

  const out = await executeBotDelegation({
    userId: admin.id,
    fromConvKey: botA.mainConvKey,
    fromBotId: botA.id,
    targetBotId: botB.id,
    instruction: "触发嵌套测试",
    wait: true,
  });

  assert.equal(out.ok, true);
  assert.ok(out.reply?.includes("C 已完成"));
  assert.ok(innerCheckError.includes("循环委托"), `应拦截循环委托，实际：${innerCheckError}`);
  assert.ok(depthCheckError.includes("上限"), `应拦截超深嵌套，实际：${depthCheckError}`);

  replyFactory = (text, ex) => `[${ex ?? "bot"}] ok:${text.slice(0, 20)}`;
});

test("多人权限与隐私边界：成员不能委托管理员私有 Bot；委托共享 Bot 严禁泄露所有者私人记忆", async () => {
  setMemoryOptions(admin.id, { enabled: true, about: "ADMIN_SECRET_ABOUT" });
  addMemoryEntry(admin.id, "ADMIN_SECRET_PRIVATE_FACT", "user");
  addMemoryEntry(admin.id, "家庭共享账本在 /ledger/family.csv", "user", { botId: botB.id });

  const aliceBot = createBot(alice.id, { expertId: generalExpert.id, name: "Alice 私人助理" }, ["claude"]);

  // 未共享前，alice 不能看到也不能委托 admin 的私有 botB
  assert.ok(!listDelegatableBots(alice.id, aliceBot.id).some((b) => b.id === botB.id));
  assert.throws(
    () => validateDelegation({ userId: alice.id, fromConvKey: aliceBot.mainConvKey, fromBotId: aliceBot.id, targetBotId: botB.id }),
    /找不到目标 Bot|无权/,
  );

  // admin 把 botB 共享给 alice 后，alice 可以委托 botB，但隔离会话只带 alice 自己在该 Bot 下的专属记忆，绝不带 admin 任何记忆
  addBotMember(admin.id, botB.id, alice.id);
  addMemoryEntry(alice.id, "Alice 的个人账本记录 ALICE_LEDGER", "user", { botId: botB.id });
  const res = await executeBotDelegation({
    userId: alice.id,
    fromConvKey: aliceBot.mainConvKey,
    fromBotId: aliceBot.id,
    targetBotId: botB.id,
    instruction: "查一下我的账本",
    wait: true,
  });
  assert.equal(res.ok, true);
  const dlgConv = getConversation(res.targetConvKey)!;
  assert.equal(dlgConv.botRole, "delegation");
  const mem = sessionMemory(dlgConv)!;
  assert.equal(mem.sharedBot, true);
  assert.equal(mem.userId, alice.id);
  assert.ok(mem.prompt.includes("ALICE_LEDGER"));
  assert.ok(!mem.prompt.includes("家庭共享账本"), "不得泄露管理员的 Bot 专属记忆");
  assert.ok(!mem.prompt.includes("ADMIN_SECRET_ABOUT"), "不得泄露管理员自我介绍");
  assert.ok(!mem.prompt.includes("ADMIN_SECRET_PRIVATE_FACT"), "不得泄露管理员私人记忆");
  const dlgPrompt = botPromptBlock(dlgConv) ?? "";
  assert.ok(dlgPrompt.includes("本共享 Bot 成员「dlg-alice」"), "非所有者委托应标明共享成员身份");
  assert.ok(!dlgPrompt.includes("本 Bot 所有者"), "非所有者委托绝不能标记为所有者本人");
  assert.ok(dlgPrompt.includes("严禁假设或泄露所有者或其他成员的私人隐私记忆"));
  assert.ok(lastReceivedPrompt.includes("发起人「dlg-alice」（本共享 Bot 成员）"));
  assert.ok(!lastReceivedPrompt.includes("本 Bot 所有者"));
});

test("异步模式（wait=false, mode=main）直接派发不阻塞", async () => {
  const res = await executeBotDelegation({
    userId: admin.id,
    fromConvKey: botA.mainConvKey,
    fromBotId: botA.id,
    targetBotId: botB.id,
    instruction: "后台帮我整理月度账单",
    wait: false,
    mode: "main",
  });
  assert.equal(res.ok, true);
  assert.equal(res.waited, false);
  assert.equal(res.mode, "main");
  assert.equal(res.targetConvKey, botB.mainConvKey);
});

test("Codex 目标 Bot 的跨 Bot 隔离会话走 developerPrompt（developerInstructions）而非仅塞进用户消息", async (t) => {
  startTasksBridge();
  t.after(() => stopTasksBridge());

  hub.registerDriver({
    id: "codex",
    label: "FakeCodex",
    capabilities: { effort: false, fork: false, cost: false, streaming: false },
    start: async () => {},
    stop: async () => {},
    createSession: (opts, events) => {
      const devPrompt = opts.developerPrompt ?? "";
      const memoPrompt = opts.memoPrompt ?? "";
      return {
        sessionId: `fake-codex-${Date.now()}`,
        send: (input) => {
          lastReceivedPrompt = input.text;
          lastSessionDeveloperPrompt = devPrompt;
          lastSessionMemoPrompt = memoPrompt;
          setImmediate(() => {
            events.onTurnStart?.();
            events.onResult({ text: "Codex 已核验并返回支出汇总", durationMs: 10, tokens: 20 });
          });
        },
        interrupt: async () => {},
        setModel: async () => {},
        describeRuntime: async () => ({ model: "gpt-5" }),
        dispose: async () => {},
      };
    },
    listSessions: async () => [],
    sessionExists: async () => true,
    readHistory: async () => [],
    listModels: async () => [],
    catalog: async () => [],
    defaults: async () => ({}),
    statusLines: async () => [],
    diagnose: (err) => ({ kind: "unknown", chatMessage: String(err), consoleHint: "" }),
  });

  const codexExpert = createExpert(admin.id, {
    name: "阿奇",
    engine: "codex",
    access: "read",
    prompt: "严格校验跨 Bot 授权的账本专家。",
  });
  const codexBot = createBot(admin.id, { expertId: codexExpert.id, name: "萧何", soul: "家庭大管家" }, ["claude", "codex"]);

  const onIx = (ix: { id: string; convKey: string }) => {
    if (ix.convKey === botA.mainConvKey) interactions.decide(ix.id, "allow-once", "批准委托萧何");
  };
  interactions.on("created", onIx);
  t.after(() => interactions.off("created", onIx));

  const res = await callBridge(admin.id, botA.mainConvKey, "bot_delegate", {
    target_bot_id: codexBot.id,
    instruction: "查询 2026 年 11 月家庭支出汇总",
    wait: true,
    mode: "isolated",
  });
  assert.ok(!res.isError, res.text);
  assert.ok(lastSessionDeveloperPrompt.includes("当前身份：常驻 Bot「萧何」"), "Codex 隔离委托应通过 developerPrompt 注入 Bot 身份与授权");
  assert.ok(lastSessionDeveloperPrompt.includes("本 Bot 所有者「dlg-admin」本人"), "developerPrompt 应标明所有者身份");
  assert.match(lastSessionDeveloperPrompt, /当前服务端时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, "Codex developerPrompt 应注入当前服务端时间");
  assert.ok(lastSessionDeveloperPrompt.includes("grant_id: dlg_"), "developerPrompt 应包含服务端签发的 grant_id");
  assert.ok(lastSessionDeveloperPrompt.includes("bot_verify_delegation"), "developerPrompt 应指引调用核验工具");
  assert.ok(!lastSessionMemoPrompt.includes("当前身份：常驻 Bot「萧何」"), "已走 developerPrompt 时不应在 memoPrompt 重复注入");
});
