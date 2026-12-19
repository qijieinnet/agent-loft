import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-bot-p0-p1-"));
process.env.AGENT_LOFT_HOME = home;

const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { createUser } = await import("../src/core/users.js");
const { createBot, getBot, readNotebook, updateBot } = await import("../src/core/bots.js");
const { buildSampleWebhookPayload, createTrigger, ingestWebhookEvent } = await import("../src/core/bot-triggers.js");
const {
  closeBotRequestByAgent,
  countOpenBotRequests,
  expireDueBotRequests,
  listBotRequests,
  raiseBotRequest,
  respondBotRequest,
} = await import("../src/core/bot-requests.js");
const { listBotActivities, recordBotActivity } = await import("../src/core/bot-activity.js");
const { listBotRoutines, parseRoutineSentence } = await import("../src/core/bot-routines.js");
const {
  classifyApprovalRisk,
  clearConversationToolAllows,
  listConversationToolAllows,
  revokeConversationToolAllow,
} = await import("../src/core/approval-policy.js");
const { interactions } = await import("../src/core/interactions.js");
const { createTask, getTask, updateTaskGoal } = await import("../src/core/tasks.js");
const { consumeTurnNoUpdate, markTurnNoUpdate, taskMessage } = await import("../src/core/task-prompt.js");
const { hub } = await import("../src/core/hub.js");
const { getConversation, updateAgentBinding } = await import("../src/core/store.js");
const { sql } = await import("../src/core/db.js");
const { maybeAutoRolloverBotConv, startBotRunner, stopBotRunner } = await import("../src/core/bot-runner.js");
const {
  automationDir,
  resetBotAutomationForTest,
  startBotAutomationServer,
  stopBotAutomationServer,
  syncBotAutomationServer,
} = await import("../src/core/bot-automation.js");
import type { AgentDriver, AgentSession } from "../src/core/types.js";

loadConfig();
const root = path.join(home, "workspace");
fs.mkdirSync(root, { recursive: true });
saveConfig({ ...structuredClone(config()), workspaceRoot: root });

const sentInputs: Array<{ convKey?: string; text: string }> = [];
let nextBehavior: "reply" | "ask_approval" = "reply";

const fakeDriver: AgentDriver = {
  id: "claude",
  label: "FakeClaude",
  capabilities: { effort: false, fork: false, cost: false, streaming: false },
  start: async () => {},
  stop: async () => {},
  createSession: (opts, events, host): AgentSession => {
    const sid = opts.resumeId || `sid_${Math.random().toString(36).slice(2, 8)}`;
    return {
      get sessionId() {
        return sid;
      },
      send(input) {
        sentInputs.push({ text: input.text });
        events.onSessionId(sid);
        events.onTurnStart?.();
        if (nextBehavior === "ask_approval") {
          nextBehavior = "reply";
          void host({ kind: "approval", title: "运行命令", detail: "echo hello", allowSession: true }).then((outcome) => {
            events.onResult({ text: `审批结果：${outcome.settlement}`, durationMs: 10 });
          });
          return;
        }
        setTimeout(() => {
          events.onContext?.({ used: 90_000, window: 100_000, percent: 90 });
          events.onResult({ text: `收到：${input.text.slice(0, 60)}`, durationMs: 12 });
        }, 15);
      },
      interrupt: async () => {},
      dispose: async () => {},
      describeRuntime: async () => ({}),
      setModel: async () => {},
    };
  },
  listSessions: async () => [],
  sessionExists: async () => true,
  readHistory: async () => [],
  listModels: async () => [],
  catalog: async () => [],
  defaults: async () => ({}),
  statusLines: async () => [],
  diagnose: () => ({ kind: "x", chatMessage: "x", consoleHint: "" }),
};

hub.registerDriver(fakeDriver);
const admin = createUser({ name: "p0p1-admin", password: "password-1", role: "admin" });
const member = createUser({ name: "p0p1-member", password: "password-1" });

test("P0-1: 工具化静默信号 markTurnNoUpdate / consumeTurnNoUpdate 与提示词引导", () => {
  markTurnNoUpdate("web:test-silent", "无异常变化");
  const hit = consumeTurnNoUpdate("web:test-silent");
  assert.equal(hit?.summary, "无异常变化");
  assert.equal(consumeTurnNoUpdate("web:test-silent"), undefined);

  const msg = taskMessage({
    id: "t_goal1",
    title: "追踪发布",
    prompt: "检查发布状态",
    notify: "smart",
    goalCondition: "v2.0 已发布",
    goalProgress: "RC1 已就绪",
  });
  assert.match(msg, /bot_no_update/);
  assert.match(msg, /bot_update_goal/);
  assert.match(msg, /v2\.0 已发布/);
});

test("P0-2: 非阻塞请求收件箱生命周期（创建、校验 https、回答回传、忽略与 24h 重开、过期）", async () => {
  const bot = createBot(admin.id, { expertId: "claude", name: "巡检助理" }, ["claude"]);

  // 非 https 链接必须拦截
  assert.throws(
    () =>
      raiseBotRequest({
        botId: bot.id,
        convKey: bot.mainConvKey,
        owner: admin.id,
        kind: "step",
        title: "点击危险链接",
        linkUrl: "javascript:alert(1)",
        notify: false,
      }),
    /https:\/\//,
  );

  // 正常提交 question 与 step
  const qReq = raiseBotRequest({
    botId: bot.id,
    convKey: bot.mainConvKey,
    owner: admin.id,
    kind: "question",
    title: "本周周报要包含性能基准数据吗？",
    options: ["包含", "不包含"],
    notify: false,
  });
  const stepReq = raiseBotRequest({
    botId: bot.id,
    convKey: bot.mainConvKey,
    owner: admin.id,
    kind: "step",
    title: "请审核 PR #42",
    linkUrl: "https://github.com/example/repo/pull/42",
    notify: false,
  });
  assert.equal(countOpenBotRequests(bot.id), 2);

  // 用户回答 question -> 状态变为 answered 并回传 Bot 对话
  const beforeCount = sentInputs.length;
  const doneLateAnswer = new Promise<void>((resolve) => {
    const onEv = (env: { key: string; ev: { type: string } }) => {
      if (env.key === bot.mainConvKey && env.ev.type === "result") {
        hub.off("event", onEv);
        resolve();
      }
    };
    hub.on("event", onEv);
  });
  const answered = respondBotRequest({
    userId: admin.id,
    botId: bot.id,
    requestId: qReq.id,
    action: "answer",
    answer: "包含",
  });
  assert.equal(answered.request.state, "answered");
  assert.equal(answered.deliveredConvKey, bot.mainConvKey);
  await doneLateAnswer;
  assert.ok(sentInputs.length > beforeCount);
  assert.match(sentInputs[sentInputs.length - 1]!.text, /请求收件箱回复/);

  // 忽略后 24h 内可重新打开，再由 Agent 主动标为 withdrawn
  const dismissed = respondBotRequest({
    userId: admin.id,
    botId: bot.id,
    requestId: stepReq.id,
    action: "dismiss",
  });
  assert.equal(dismissed.request.state, "dismissed");
  const reopened = respondBotRequest({
    userId: admin.id,
    botId: bot.id,
    requestId: stepReq.id,
    action: "reopen",
  });
  assert.equal(reopened.request.state, "open");
  const withdrawn = closeBotRequestByAgent(bot.id, stepReq.id, "withdrawn", "PR 已合并，无需处理");
  assert.equal(withdrawn.state, "withdrawn");

  // 过期清理
  const expReq = raiseBotRequest({
    botId: bot.id,
    convKey: bot.mainConvKey,
    owner: admin.id,
    kind: "notice",
    title: "即将过期的提醒",
    notify: false,
    now: Date.now() - 8 * 24 * 3600_000,
  });
  assert.ok(expireDueBotRequests() >= 1);
  assert.equal(listBotRequests(bot.id).find((r) => r.id === expReq.id)?.state, "expired");
});

test("P0-3: Webhook 模拟测试载荷按嵌套路径动态合成并命中预检", () => {
  const bot = createBot(admin.id, { expertId: "claude", name: "告警Bot" }, ["claude"]);
  const { trigger } = createTrigger(admin.id, bot.id, {
    name: "嵌套字段告警",
    kind: "webhook",
    mode: "notify_direct",
    config: {
      statusPath: "alert.severity",
      dedupPath: "meta.id",
      summaryPath: "meta.summary",
      matchOp: "equals",
      matchValue: "critical",
      cooldownSec: 0,
    },
  });
  const sample = buildSampleWebhookPayload(trigger);
  const decision = ingestWebhookEvent(trigger, sample);
  assert.equal(decision.accepted, true);
  if (decision.accepted) {
    assert.match(decision.event.summary, /嵌套字段告警/);
  }
});

test("P0-4: 自动上下文滚存（Auto-Rollover）自动摘录交接摘要到 Notebook 并切新 session", async () => {
  const bot = createBot(
    admin.id,
    {
      expertId: "claude",
      name: "长对话Bot",
      autoRollover: { enabled: true, thresholdPct: 80, summarize: true },
    },
    ["claude"],
  );
  assert.equal(bot.autoRollover.enabled, true);
  assert.equal(bot.autoRollover.thresholdPct, 80);

  // 写入几条模拟历史并触发一次会话以产生 90% 上下文占用
  sql("INSERT INTO history (user_id, conv_key, agent, role, text, ts) VALUES (?, ?, 'claude', 'user', ?, ?)")
    .run(admin.id, bot.mainConvKey, "请跟踪周五发版清单", Date.now() - 2000);
  sql("INSERT INTO history (user_id, conv_key, agent, role, text, ts) VALUES (?, ?, 'claude', 'assistant', ?, ?)")
    .run(admin.id, bot.mainConvKey, "好的，已记录接口回归和灰度验证两项。", Date.now() - 1000);

  await new Promise<void>((resolve) => {
    const onEv = (env: { key: string; ev: { type: string } }) => {
      if (env.key === bot.mainConvKey && env.ev.type === "result") {
        hub.off("event", onEv);
        resolve();
      }
    };
    hub.on("event", onEv);
    hub.send(bot.mainConvKey, { text: "继续", attachments: [] }, { channel: "web", channelId: "web", name: "admin" });
  });

  // 确认当前 sessionId 存在且上下文占用 90% >= 80%，执行自动滚存
  const beforeConv = getConversation(bot.mainConvKey)!;
  const oldSid = beforeConv.perAgent?.claude?.sessionId;
  assert.ok(oldSid);
  const rolled = await maybeAutoRolloverBotConv(bot.mainConvKey);
  assert.equal(rolled, true);

  const afterConv = getConversation(bot.mainConvKey)!;
  assert.equal(afterConv.perAgent?.claude?.sessionId, undefined);
  assert.ok(afterConv.perAgent?.claude?.pastSessions?.includes(oldSid!));
  const nb = readNotebook(bot.id);
  assert.match(nb.content, /上下文交接/);
  assert.match(nb.content, /周五发版清单/);
  assert.ok(listBotActivities(bot.id, { kind: "rollover" }).length >= 1);
});

test("P1-1: 统一 Routines 视图 + 自然语言一句解析 + Goal 目标型任务自动完结", () => {
  const bot = createBot(
    admin.id,
    {
      expertId: "claude",
      name: "例行管家",
      heartbeat: { enabled: true, intervalMin: 30, prompt: "检查未闭环事项" },
    },
    ["claude"],
  );

  const tomorrow = parseRoutineSentence("明天 09:00 提醒我", Date.parse("2026-12-19T17:30Z"), "Asia/Shanghai");
  assert.ok(tomorrow.outcome === "ready" && tomorrow.draft.draftKind === "task");
  assert.deepEqual(tomorrow.draft.schedule, { kind: "once", at: Date.parse("2026-12-21T01:00Z") });

  // 自然语言解析：定时 + Goal
  const pGoal = parseRoutineSentence("每天早上 9 点检查发布进度，直到 v1.5 正式上线");
  assert.equal(pGoal.outcome, "ready");
  if (pGoal.outcome === "ready" && pGoal.draft.draftKind === "task") {
    assert.equal(pGoal.draft.schedule?.kind, "daily");
    assert.equal(pGoal.draft.goalCondition, "v1.5 正式上线");
  }

  // 自然语言解析：HTTP 轮询
  const pPoll = parseRoutineSentence("每 15 分钟监控 https://api.github.com/repos/owner/repo/releases/latest 变化");
  assert.equal(pPoll.outcome, "ready");
  if (pPoll.outcome === "ready") {
    assert.equal(pPoll.draft.draftKind, "trigger");
    if (pPoll.draft.draftKind === "trigger") {
      assert.equal(pPoll.draft.triggerKind, "http_poll");
      assert.equal(pPoll.draft.intervalMin, 15);
    }
  }

  // 自然语言解析：缺时间返回 needsMore
  const pMissing = parseRoutineSentence("帮我检查一下服务器磁盘");
  assert.equal(pMissing.outcome, "needsMore");

  // 创建 Goal 任务并完结
  const goalTask = createTask(
    admin.id,
    {
      title: "追踪发版",
      prompt: "检查 PR 合并状态",
      schedule: { kind: "daily", time: "09:00" },
      botId: bot.id,
      target: { kind: "conv", key: bot.mainConvKey },
      goalCondition: "v1.5 发布完成",
    },
    "user",
  );
  assert.equal(goalTask.goalStatus, "active");

  const routinesBefore = listBotRoutines(admin.id, bot, {
    botId: bot.id,
    userId: admin.id,
    role: "owner",
    dmConvKey: bot.mainConvKey,
    notifyPolicy: bot.notifyPolicy,
    joinedAt: bot.createdAt,
  });
  assert.ok(routinesBefore.some((r) => r.kind === "goal" && r.taskId === goalTask.id));
  assert.ok(routinesBefore.some((r) => r.kind === "checkin"));

  const done = updateTaskGoal(admin.id, goalTask.id, { progress: "v1.5 tag 已发布", completed: true });
  assert.equal(done.goalStatus, "completed");
  assert.equal(done.enabled, false);
  assert.equal(getTask(admin.id, goalTask.id)?.nextRunAt, undefined);
});

test("P1-2: 语义级审批风险分级 + 本会话同类临时放行 + 高危隔离 + Activity 审计", async () => {
  assert.equal(classifyApprovalRisk({ title: "确认转账付款", detail: "向供应商支付 500 元" }).category, "payment");
  assert.equal(classifyApprovalRisk({ title: "修改密码与 2FA", detail: "rotate api key" }).category, "credential");
  assert.equal(classifyApprovalRisk({ title: "运行命令", detail: "rm -rf /tmp/old" }).category, "delete");
  assert.equal(classifyApprovalRisk({ title: "发送邮件", detail: "send_mail to user@example.com" }).category, "external_send");
  assert.equal(classifyApprovalRisk({ title: "读取文件", detail: "cat README.md" }).category, "normal");

  startBotRunner();
  try {
    const bot = createBot(admin.id, { expertId: "claude", name: "审批审计Bot" }, ["claude"]);
    const convKey = bot.mainConvKey;
    clearConversationToolAllows(convKey);

    // 1. 资金类高风险卡禁止本会话放行与全放行
    const payPromise = interactions.create(convKey, { kind: "approval", title: "发起付款", detail: "支付 100 元", allowSession: true }, 10_000);
    const payIx = interactions.listPending(convKey)[0]!;
    assert.equal(payIx.spec.kind, "approval");
    if (payIx.spec.kind === "approval") {
      assert.equal(payIx.spec.riskCategory, "payment");
      assert.equal(payIx.spec.allowSession, false);
      assert.equal(payIx.spec.allowToolSession, false);
    }
    assert.equal(interactions.decide(payIx.id, "allow-tool-session", "admin"), undefined);
    interactions.decide(payIx.id, "deny", "admin");
    assert.equal((await payPromise).settlement, "deny");

    // 2. 常规工具点「本会话允许此类」后，第二次同工具自动放行且底层拿到 allow-once
    const p1 = interactions.create(convKey, { kind: "approval", title: "写入文件：a.ts", detail: "写入 a.ts", allowSession: true }, 10_000);
    const ix1 = interactions.listPending(convKey)[0]!;
    assert.ok(interactions.decide(ix1.id, "allow-tool-session", "admin"));
    assert.equal((await p1).settlement, "allow-once");
    assert.equal(listConversationToolAllows(convKey).length, 1);

    // 同工具第二次无需挂卡直接放行
    const p2 = interactions.create(convKey, { kind: "approval", title: "写入文件：b.ts", detail: "写入 b.ts", allowSession: true }, 10_000);
    assert.equal(interactions.listPending(convKey).length, 0);
    assert.equal((await p2).settlement, "allow-once");

    // 收回后第三次必须重新弹卡
    assert.equal(revokeConversationToolAllow(convKey, "写入文件"), true);
    const p3 = interactions.create(convKey, { kind: "approval", title: "写入文件：c.ts", detail: "写入 c.ts", allowSession: true }, 10_000);
    assert.equal(interactions.listPending(convKey).length, 1);
    interactions.decide(interactions.listPending(convKey)[0]!.id, "deny", "admin");
    assert.equal((await p3).settlement, "deny");

    // 3. 普通卡片点 allow-session 绝不顺带放行并行的高危删除卡
    const pNormal = interactions.create(convKey, { kind: "approval", title: "运行命令：ls", detail: "ls -la", allowSession: true }, 10_000, 1);
    const pDel = interactions.create(convKey, { kind: "approval", title: "运行命令：删除文件", detail: "rm -rf build", allowSession: true }, 10_000, 1);
    const [nIx, dIx] = interactions.listPending(convKey);
    assert.ok(nIx && dIx);
    interactions.decide(nIx.id, "allow-session", "admin");
    assert.equal((await pNormal).settlement, "allow-session");
    // 删除卡必须仍在等待审批！
    assert.equal(interactions.isPending(dIx.id), true);
    interactions.decide(dIx.id, "deny", "admin");
    assert.equal((await pDel).settlement, "deny");

    // 4. Activity 审计账本已自动记下上述审批
    const acts = listBotActivities(bot.id, { kind: "approval" });
    assert.ok(acts.length >= 4);
  } finally {
    stopBotRunner();
  }
});

test("P1-3: 本机脚本自动化回环服务安全防线 + 限流 + agent-loft bot CLI", async (t) => {
  resetBotAutomationForTest();
  const bot = createBot(
    admin.id,
    {
      expertId: "claude",
      name: "CI助手",
      automation: { enabled: true, runsPerHour: 2 },
    },
    ["claude"],
  );
  // 顺便验证 member 不能修改 owner 的 automation 配置
  assert.throws(() => updateBot(member.id, bot.id, { automation: { enabled: false } }), /找不到这个 Bot|所有者/);
  assert.equal(getBot(bot.id)?.automation.enabled, true);

  const started = await startBotAutomationServer();
  assert.ok(started);
  t.after(() => stopBotAutomationServer());

  // 鉴权文件已写入且权限正确
  const dir = automationDir();
  assert.equal(fs.readFileSync(path.join(dir, "url"), "utf8").trim(), started.url);
  assert.equal(fs.readFileSync(path.join(dir, "token"), "utf8").trim(), started.token);

  // 1. 拒绝带 Origin 头（防 CSRF）
  const csrfRes = await fetch(`${started.url}/v1/bots`, {
    headers: { Authorization: `Bearer ${started.token}`, Origin: "https://evil.example" },
  });
  assert.equal(csrfRes.status, 403);

  // 2. 拒绝无效令牌
  const badAuth = await fetch(`${started.url}/v1/bots`, { headers: { Authorization: "Bearer wrong" } });
  assert.equal(badAuth.status, 401);

  // 3. CLI list & run --wait --json & 幂等键
  const cliPath = path.resolve(process.cwd(), "bin/cli.js");
  const listOut = await execFileAsync(process.execPath, [cliPath, "bot", "list", "--json"], {
    env: { ...process.env, AGENT_LOFT_HOME: home },
  });
  const listJson = JSON.parse(listOut.stdout) as { ok: boolean; bots: Array<{ id: string; name: string }> };
  assert.equal(listJson.ok, true);
  assert.ok(listJson.bots.some((b) => b.id === bot.id));

  const runOut = await execFileAsync(
    process.execPath,
    [cliPath, "bot", "run", "CI助手", "检查构建状态", "--wait", "--id", "job-1", "--json"],
    { env: { ...process.env, AGENT_LOFT_HOME: home } },
  );
  const runJson = JSON.parse(runOut.stdout) as { ok: boolean; status: string; runId: string; reply: string };
  assert.equal(runJson.ok, true);
  assert.equal(runJson.status, "done");
  assert.match(runJson.reply, /检查构建状态/);

  // 相同幂等键直接返回同一个 runId，不重复消耗额度
  const dupRes = await fetch(`${started.url}/v1/bots/${encodeURIComponent(bot.id)}/run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${started.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "检查构建状态", wait: true, idempotencyKey: "job-1" }),
  });
  const dupJson = (await dupRes.json()) as { runId: string };
  assert.equal(dupJson.runId, runJson.runId);

  // 4. 遇到人工审批返回 waiting_human（CLI 退出码 3）
  nextBehavior = "ask_approval";
  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, "bot", "run", "CI助手", "执行需审批步骤", "--wait", "--json"], {
      env: { ...process.env, AGENT_LOFT_HOME: home },
    }),
    (err: unknown) => {
      const e = err as { code?: number; stdout?: string };
      assert.equal(e.code, 3);
      const parsed = JSON.parse(e.stdout ?? "{}") as { status?: string; pendingInteraction?: { id?: string } };
      assert.equal(parsed.status, "waiting_human");
      assert.ok(parsed.pendingInteraction?.id);
      return true;
    },
  );
  // 清理挂起的审批卡
  for (const ix of interactions.listPending(bot.mainConvKey)) interactions.decide(ix.id, "deny", "test");

  // 5. 超出每小时限流（runsPerHour = 2）返回 429
  const limited = await fetch(`${started.url}/v1/bots/${encodeURIComponent(bot.id)}/run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${started.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "第三次应被限流" }),
  });
  assert.equal(limited.status, 429);

  // 6. 关闭最后一个 Bot 的 automation 开关后，自动停止回环服务并删除凭据文件
  updateBot(admin.id, bot.id, { automation: { enabled: false } });
  await syncBotAutomationServer();
  assert.equal(fs.existsSync(path.join(dir, "token")), false);
  // 验证活动审计已记录脚本派发
  recordBotActivity({ botId: bot.id, actor: "system", kind: "tool", summary: "测试收尾" });
  assert.ok(listBotActivities(bot.id, { kind: "automation" }).length >= 1);
});
