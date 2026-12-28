import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_WATCHDOG_CONFIG,
  detectStepLoop,
  evaluateRunHealth,
  normalizeStepSignature,
  parseCheckinVerdict,
} from "../src/core/channel-watchdog.js";

// ---------- L1 确定性规则单测 ----------

test("L1 normalizeStepSignature 归一化易变数字与哈希，并避免正常探索误判打转", () => {
  const a = normalizeStepSignature("tool", "ps -p 12345 && git show a1b2c3d4e5");
  const b = normalizeStepSignature("tool", "ps -p 98765 && git show deadbeef12");
  assert.equal(a, b);
  assert.match(a, /^tool:ps -p <n> && git show <hex>$/);

  // 思考/说明步骤与无参数笼统工具名不参与打转计数
  assert.equal(normalizeStepSignature("thinking", "正在分析代码结构"), "");
  assert.equal(normalizeStepSignature("note", "步骤说明"), "");
  assert.equal(normalizeStepSignature("tool", "读取文件"), "");
  assert.equal(normalizeStepSignature("tool", "Edit"), "");

  // 长路径读不同文件：保留尾部文件名，不误判为同一操作
  const prefix = "/Users/qijie/project/very-long-monorepo-workspace-directory-name/packages/core/src/modules/";
  const f1 = normalizeStepSignature("tool", `read_file ${prefix}alpha.ts`);
  const f2 = normalizeStepSignature("tool", `read_file ${prefix}beta.ts`);
  assert.notEqual(f1, f2);

  // 分段读同一个文件的不同行号或翻页：保留范围差异，不误判为原地打转
  const p1 = normalizeStepSignature("tool", "read_file src/hub.ts L1-L100");
  const p2 = normalizeStepSignature("tool", "read_file src/hub.ts L101-L200");
  assert.notEqual(p1, p2);
  const pg1 = normalizeStepSignature("tool", "fetch_issues page=1");
  const pg2 = normalizeStepSignature("tool", "fetch_issues page=2");
  assert.notEqual(pg1, pg2);
});

test("L1 detectStepLoop 识别窗口内重复打转", () => {
  const sig = normalizeStepSignature("tool", "grep -rn foo src/");
  assert.equal(detectStepLoop([sig, sig, sig, sig], 5, 8).looped, false);
  const looped = detectStepLoop(["tool:ls", sig, sig, "tool:pwd", sig, sig, sig], 5, 8);
  assert.equal(looped.looped, true);
  assert.equal(looped.count, 5);
  assert.equal(looped.signature, sig);
});

test("L1 evaluateRunHealth 静默卡死、等待交互豁免与硬超时兜底", () => {
  const t0 = 1_000_000;
  // 等待人工交互时不误报卡死
  const pending = evaluateRunHealth({
    now: t0 + 60 * 60_000,
    startedAt: t0,
    lastActivityAt: t0,
    totalSteps: 5,
    recentSigs: [],
    hasPendingInteraction: true,
    isDelegated: true,
    autoCheckinCount: 0,
    lastCheckinAt: 0,
    checkinInFlight: false,
  });
  assert.equal(pending.alert, undefined);
  assert.equal(pending.shouldAutoCheckin, false);
  assert.equal(pending.shouldHardStop, false);

  // 静默 9 分钟：触发 stall 预警 + 允许自动巡检
  const stalled = evaluateRunHealth({
    now: t0 + 9 * 60_000,
    startedAt: t0,
    lastActivityAt: t0,
    totalSteps: 12,
    recentSigs: [],
    hasPendingInteraction: false,
    isDelegated: true,
    autoCheckinCount: 0,
    lastCheckinAt: 0,
    checkinInFlight: false,
  });
  assert.equal(stalled.alert?.kind, "stall");
  assert.equal(stalled.shouldAutoCheckin, true);
  assert.equal(stalled.shouldHardStop, false);

  // 静默 46 分钟：触发硬中断兜底（不再浪费 Token 巡检）
  const hardStop = evaluateRunHealth({
    now: t0 + 46 * 60_000,
    startedAt: t0,
    lastActivityAt: t0,
    totalSteps: 12,
    recentSigs: [],
    hasPendingInteraction: false,
    isDelegated: true,
    autoCheckinCount: 0,
    lastCheckinAt: 0,
    checkinInFlight: false,
  });
  assert.equal(hardStop.alert?.kind, "stall");
  assert.equal(hardStop.shouldHardStop, true);
  assert.equal(hardStop.shouldAutoCheckin, false);
});

test("L1 evaluateRunHealth 步数里程碑、冷却期与自动巡检上限", () => {
  const t0 = 1_000_000;
  // 达到 45 步且未触发异常，可触发阶段性巡检
  const milestone = evaluateRunHealth({
    now: t0 + 5 * 60_000,
    startedAt: t0,
    lastActivityAt: t0 + 5 * 60_000 - 10_000,
    totalSteps: DEFAULT_WATCHDOG_CONFIG.stepCheckinInterval,
    recentSigs: [],
    hasPendingInteraction: false,
    isDelegated: true,
    autoCheckinCount: 0,
    lastCheckinAt: 0,
    checkinInFlight: false,
  });
  assert.equal(milestone.alert, undefined);
  assert.equal(milestone.shouldAutoCheckin, true);

  // 冷却期内不重复触发
  const inCooldown = evaluateRunHealth({
    now: t0 + 25 * 60_000,
    startedAt: t0,
    lastActivityAt: t0 + 24 * 60_000,
    totalSteps: 90,
    recentSigs: [],
    hasPendingInteraction: false,
    isDelegated: true,
    autoCheckinCount: 1,
    lastCheckinAt: t0 + 20 * 60_000,
    checkinInFlight: false,
  });
  assert.equal(inCooldown.alert?.kind, "long_run");
  assert.equal(inCooldown.shouldAutoCheckin, false);

  // 达到最大自动巡检次数（3 次）后不再自动巡检
  const capped = evaluateRunHealth({
    now: t0 + 40 * 60_000,
    startedAt: t0,
    lastActivityAt: t0 + 30 * 60_000,
    totalSteps: 140,
    recentSigs: [],
    hasPendingInteraction: false,
    isDelegated: true,
    autoCheckinCount: DEFAULT_WATCHDOG_CONFIG.maxAutoCheckins,
    lastCheckinAt: t0 + 10 * 60_000,
    checkinInFlight: false,
  });
  assert.equal(capped.alert?.kind, "stall");
  assert.equal(capped.shouldAutoCheckin, false);
});

// ---------- L2 裁决解析单测 ----------

test("L2 parseCheckinVerdict 解析纯 JSON、代码块、夹杂文本与兜底", () => {
  const ok = parseCheckinVerdict(`{"verdict":"ok","reason":"正在按计划改单测，方向正确"}`);
  assert.equal(ok.verdict, "ok");
  assert.match(ok.reason, /方向正确/);
  assert.equal(ok.guidance, undefined);

  const steer = parseCheckinVerdict(
    `巡检结果如下：\n\`\`\`json\n{"verdict":"steer","reason":"反复查进程偏离主线","guidance":"立刻停止查进程，直接运行 npm test"}\n\`\`\``,
  );
  assert.equal(steer.verdict, "steer");
  assert.match(steer.reason, /偏离主线/);
  assert.match(steer.guidance ?? "", /npm test/);

  const stop = parseCheckinVerdict(`建议：{"verdict":"stop","reason":"已修改错误仓库"} 请处理`);
  assert.equal(stop.verdict, "stop");
  assert.match(stop.reason, /错误仓库/);

  const fallback = parseCheckinVerdict("无法输出 JSON，但看起来仍在正常推进");
  assert.equal(fallback.verdict, "ok");
  assert.match(fallback.reason, /正常推进/);
});

// ---------- L1 + L2 + L3 编排集成测试 ----------

test("群组委托任务 L1 哨兵预警、L2 只读巡检（ok/steer/stop）与清理", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-ch-watchdog-"));
  process.env.AGENT_LOFT_HOME = home;

  const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
  const { closeDatabaseForTest } = await import("../src/core/db.js");
  const { createUser, getUser } = await import("../src/core/users.js");
  const { getConversation } = await import("../src/core/store.js");
  const { createBot } = await import("../src/core/bots.js");
  const { hub } = await import("../src/core/hub.js");
  const {
    botChannelEvents,
    createBotChannel,
    getChannelBot,
    listChannelMessages,
  } = await import("../src/core/bot-channels.js");
  const {
    channelDelegations,
    executeChannelAssign,
    inspectChannelTask,
    runChannelWatchdogOnceForTest,
    sendChannelMessage,
    setWatchdogConfigForTest,
    startBotChannelOrchestrator,
    stopBotChannelOrchestrator,
  } = await import("../src/core/bot-channel-orchestrator.js");

  loadConfig();
  const wsRoot = path.join(home, "workspace");
  fs.mkdirSync(wsRoot, { recursive: true });
  saveConfig({ ...structuredClone(config()), workspaceRoot: wsRoot, sessionTtlMs: 60_000 });

  let nextCheckinReply = `{"verdict":"ok","reason":"进度正常，继续执行"}`;
  const steeredTexts: string[] = [];
  const inspectConvKeys: string[] = [];
  const heldTurns: Array<{
    input: string;
    finish: (text?: string) => void;
    interrupted: boolean;
  }> = [];

  hub.registerDriver({
    id: "claude",
    label: "FakeWatchdogDriver",
    capabilities: { effort: false, fork: false, cost: false, streaming: true },
    start: async () => {},
    stop: async () => {},
    createSession: (opts, events) => {
      const sid = `fake-wd-${Math.random().toString(36).slice(2, 8)}`;
      let currentTurn: {
        input: string;
        interrupted: boolean;
        finish: (text?: string) => void;
      } | null = null;
      return {
        get sessionId() {
          return sid;
        },
        send(input) {
          // L2 只读巡检会话：立即返回 JSON 裁决
          if (opts.expert?.id === "channel-readonly" && input.text.includes("只读巡检")) {
            const reply = nextCheckinReply;
            setTimeout(() => {
              events.onSessionId(sid);
              events.onTurnStart?.();
              events.onTextDelta(reply);
              events.onResult({ text: reply, durationMs: 5 });
            }, 5);
            return;
          }
          // 其余会话：保持挂起以便测试 L1/L2/L3 行为
          const turn = {
            input: input.text,
            interrupted: false,
            finish: (text = "已完成") => {
              if (turn.interrupted || currentTurn !== turn) return;
              currentTurn = null;
              events.onTextDelta(text);
              events.onResult({ text, durationMs: 10 });
            },
          };
          currentTurn = turn;
          heldTurns.push(turn);
          setTimeout(() => {
            if (turn.interrupted || currentTurn !== turn) return;
            events.onSessionId(sid);
            events.onTurnStart?.();
            events.onStep("tool", "npm test");
          }, 5);
        },
        async steer(text: string) {
          steeredTexts.push(text);
          events.onStep("thinking", "收到主 Bot 纠偏指令");
        },
        async interrupt() {
          if (currentTurn) {
            currentTurn.interrupted = true;
            currentTurn = null;
            events.onError(new Error("interrupted"));
          }
        },
        async setModel() {},
        describeRuntime: async () => ({}),
        dispose: async () => {
          currentTurn = null;
        },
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
  });

  startBotChannelOrchestrator();
  setWatchdogConfigForTest({
    stallMs: 60_000,
    hardStopStallMs: 10 * 60_000,
    longRunMs: 5 * 60_000,
    loopRepeatThreshold: 5,
    loopWindowSize: 8,
    stepCheckinInterval: 45,
    checkinCooldownMs: 60_000,
    maxAutoCheckins: 3,
  });

  const alerts: Array<{ channelId: string; title: string; body: string }> = [];
  const onAlert = (channelId: string, alert: { title: string; body: string }) => {
    alerts.push({ channelId, title: alert.title, body: alert.body });
  };
  botChannelEvents.on("alert", onAlert);

  const origDrop = hub.drop.bind(hub);
  hub.drop = (key: string, note: string) => {
    if (key.includes(":read_chk_")) inspectConvKeys.push(key);
    return origDrop(key, note);
  };

  try {
    const user = getUser(createUser({ name: "wd-tester", password: "password-1", role: "admin" }).id)!;
    const lead = createBot(user.id, { expertId: "claude", name: "塔斯", soul: "主负责人" }, ["claude"]);
    const worker = createBot(user.id, { expertId: "claude", name: "伊娃", soul: "执行子 Bot" }, ["claude"]);
    const ch = createBotChannel(
      user.id,
      {
        name: "研发群",
        cwd: wsRoot,
        botIds: [lead.id, worker.id],
        leadBotId: lead.id,
        autoRoute: true,
      },
      ["claude"],
    );

    const waitForTurns = async (n: number) => {
      for (let i = 0; i < 60 && heldTurns.length < n; i++) await new Promise((r) => setTimeout(r, 15));
      assert.ok(heldTurns.length >= n, `expected >= ${n} turns, got ${heldTurns.length}`);
    };

    // 1) 用户发消息给主 Bot（挂起）
    await sendChannelMessage({ channelId: ch.id, userId: user.id, text: "帮我重构前端页面", targetBotIds: [lead.id] });
    await waitForTurns(1);

    // 2) 主 Bot 委托子 Bot 执行任务并结束自己本轮进入 waiting，子 Bot 开始执行
    const leadConvKey = getChannelBot(ch.id, lead.id)!.convKey;
    const assigned = await executeChannelAssign({
      channelId: ch.id,
      fromBotId: lead.id,
      fromConvKey: leadConvKey,
      targetBotId: worker.id,
      task: "修改表单并跑单测",
      expectedResult: "单测通过",
    });
    assert.equal(assigned.ok, true);
    heldTurns[0]!.finish("已派发给伊娃处理");
    await waitForTurns(2);
    await new Promise((r) => setTimeout(r, 30));

    const delegs0 = channelDelegations(ch.id);
    assert.equal(delegs0.length, 1);
    const d0 = delegs0[0]!;
    assert.equal(d0.botId, worker.id);
    assert.equal(d0.canInspect, true);
    assert.equal(d0.canSteer, true);
    assert.ok(d0.noticeMessageId);
    const msgsBeforeCheckin = listChannelMessages(ch.id, { limit: 100 }).length;

    // 3) 模拟静默超过 stallMs：触发 L1 stall 预警 + L2 自动巡检（返回 ok）
    runChannelWatchdogOnceForTest(Date.now() + 90_000);
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!.title, /进度预警/);
    const delegs1 = channelDelegations(ch.id);
    assert.equal(delegs1[0]?.alert?.kind, "stall");
    assert.equal(delegs1[0]?.lastCheckin?.verdict, "ok");
    assert.equal(delegs1[0]?.lastCheckin?.byBotName, "塔斯");
    // ok 裁决保持静默，不往群时间线刷多余消息
    assert.equal(listChannelMessages(ch.id, { limit: 100 }).length, msgsBeforeCheckin);
    // 临时巡检会话已清理
    assert.ok(inspectConvKeys.length >= 1);
    for (const k of inspectConvKeys) {
      assert.equal(getConversation(k), undefined);
    }

    // 再次 tick 同一 stall 不会重复刷推送告警
    runChannelWatchdogOnceForTest(Date.now() + 95_000);
    assert.equal(alerts.length, 1);

    // 4) 手动巡检返回 steer：自动调用 worker.steer 并写入简洁群提示
    nextCheckinReply = `{"verdict":"steer","reason":"一直在查进程未推进","guidance":"直接执行 npm test 并回报结果"}`;
    const steerRes = await inspectChannelTask(user.id, ch.id, d0.taskId);
    assert.equal(steerRes.verdict, "steer");
    assert.equal(steerRes.manual, true);
    assert.equal(steeredTexts.length, 1);
    assert.match(steeredTexts[0]!, /npm test/);
    const sysAfterSteer = listChannelMessages(ch.id, { limit: 100 }).filter((m) => m.authorKind === "system");
    assert.ok(sysAfterSteer.some((m) => m.text.includes("塔斯") && m.text.includes("纠偏")));

    // 5) 手动巡检返回 stop：自动中断子任务并写入简洁群提示
    nextCheckinReply = `{"verdict":"stop","reason":"改动范围偏离目标，建议停止"}`;
    const stopRes = await inspectChannelTask(user.id, ch.id, d0.taskId);
    assert.equal(stopRes.verdict, "stop");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(heldTurns[1]?.interrupted, true);
    const sysAfterStop = listChannelMessages(ch.id, { limit: 100 }).filter((m) => m.authorKind === "system");
    assert.ok(sysAfterStop.some((m) => m.text.includes("叫停") && m.text.includes("伊娃")));

    // 清理可能恢复的主 Bot 汇总轮次
    for (const t of heldTurns) t.finish("结束");
    await new Promise((r) => setTimeout(r, 40));
  } finally {
    hub.drop = origDrop;
    botChannelEvents.off("alert", onAlert);
    setWatchdogConfigForTest(undefined);
    stopBotChannelOrchestrator();
    closeDatabaseForTest();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
