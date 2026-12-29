import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-bots-core-"));
process.env.AGENT_LOFT_HOME = home;

const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { database, sql } = await import("../src/core/db.js");
const { createUser, getUser } = await import("../src/core/users.js");
const { createExpert, updateExpert } = await import("../src/core/experts.js");
const { getConversation, isExpired, updateAgentBinding } = await import("../src/core/store.js");
const { canSeeConv } = await import("../src/channels/web/access.js");
const { addMemoryEntry, listBotMemoryItems, memoryPrompt, searchMemory, setMemoryOptions } = await import("../src/core/memory.js");
const { purgeUserData, sessionMemory } = await import("../src/core/personal.js");
const {
  addBotMember,
  botPromptBlock,
  botUnavailableReason,
  createBot,
  defaultConvKeyForMember,
  deleteBot,
  effectiveBotToolsForUser,
  ensureMemberDmConv,
  getBot,
  getBotForUser,
  isAgyMonitoringRestricted,
  isBotSharingBlocked,
  listBotsForUser,
  readNotebook,
  removeBotMember,
  rolloverBotConversation,
  shareableUsersForBot,
  transferBotOwnership,
  updateBot,
  updateNotebook,
} = await import("../src/core/bots.js");
const {
  createTrigger,
  evaluatePollResult,
  getTrigger,
  ingestWebhookEvent,
  isPrivateIp,
  listBotEvents,
  redactTrigger,
  rotateTriggerSecret,
  updateTrigger,
  validatePollUrl,
  verifyWebhookToken,
} = await import("../src/core/bot-triggers.js");
const { deliverBotNotification, flushDueMorningDigests, isInQuietHours, registerBotNotifiers } = await import("../src/core/bot-notifier.js");

loadConfig();
const wsRoot = path.join(home, "workspace");
fs.mkdirSync(wsRoot, { recursive: true });
saveConfig({ ...structuredClone(config()), workspaceRoot: wsRoot, sessionTtlMs: 1000 });

const admin = getUser(createUser({ name: "bot-admin", password: "password-1", role: "admin" }).id)!;
const alice = getUser(createUser({ name: "bot-alice", password: "password-1", role: "member" }).id)!;
const bob = getUser(createUser({ name: "bot-bob", password: "password-1", role: "member" }).id)!;

test("数据库清理与 Bot 核心表初始化", () => {
  const db = database();
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
  for (const legacy of ["bot_reminders", "bot_inbox", "bot_notice_devices", "bot_device_reads"]) {
    assert.ok(!tables.includes(legacy), `旧表 ${legacy} 应该已清理`);
  }
  for (const fresh of ["bots", "bot_members", "bot_notebooks", "bot_triggers", "bot_events"]) {
    assert.ok(tables.includes(fresh), `新表 ${fresh} 应该存在`);
  }
  const cols = (db.prepare("PRAGMA table_info(memory_items)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("bot_id"), "memory_items 应包含 bot_id 列");
});

test("形态 A：个人私有 Bot 严格隔离（管理员也不能看成员私人 Bot）且豁免闲置过期", () => {
  const aliceBot = createBot(alice.id, { expertId: "claude", name: "Alice 私人管家", soul: "回复简洁" }, ["claude"]);
  const mainConv = getConversation(aliceBot.mainConvKey)!;
  assert.equal(mainConv.botId, aliceBot.id);
  assert.equal(mainConv.botRole, "main");
  assert.equal(canSeeConv(alice, mainConv), true);
  assert.equal(canSeeConv(bob, mainConv), false);
  // 严格个人隔离：连管理员也不能越权查看成员的私人 Bot 会话
  assert.equal(canSeeConv(admin, mainConv), false);

  // Bot 主对话不受 sessionTtlMs 闲置过期影响
  assert.equal(isExpired(mainConv, Date.now() + 3600_000), false);

  // 上下文无感滚存：sessionId 归入 pastSessions，摘要写入 Notebook
  updateAgentBinding(mainConv.key, "claude", { sessionId: "sess-old-1" });
  const rolled = rolloverBotConversation(alice.id, aliceBot.id, mainConv.key, { note: "已完成 NAS 巡检配置" });
  assert.equal(rolled.rolled, true);
  assert.equal(rolled.previousSessionId, "sess-old-1");
  const after = getConversation(mainConv.key)!;
  assert.equal(after.perAgent.claude?.sessionId, undefined);
  assert.deepEqual(after.perAgent.claude?.pastSessions, ["sess-old-1"]);
  assert.ok(readNotebook(aliceBot.id).content.includes("已完成 NAS 巡检配置"));
});

test("形态 B：共享 Bot（纯各自私聊 + 按人隔离记忆/状态本/工具 + 成员退出/移除）", () => {
  // 给 admin 和 alice 各自配置私密的个人记忆与自我介绍
  setMemoryOptions(admin.id, { enabled: true, about: "这是管理员的私人自我介绍 SECRET_ABOUT" });
  addMemoryEntry(admin.id, "管理员的私人银行卡密码提示 SECRET_PERSONAL", "user");
  setMemoryOptions(alice.id, { enabled: true, about: "这是 Alice 的个人介绍 ALICE_ABOUT" });
  addMemoryEntry(alice.id, "Alice 喜欢喝拿铁 ALICE_PERSONAL", "user");

  const familyBot = createBot(admin.id, { expertId: "claude", name: "家庭管家", soul: "热情周到" }, ["claude"]);
  // 给 admin 和 alice 各自在这个 Bot 下加一条专属记忆
  addMemoryEntry(admin.id, "管理员的专属待办 ADMIN_BOT_MEM", "user", { botId: familyBot.id });
  addMemoryEntry(alice.id, "Alice 的专属待办 ALICE_BOT_MEM", "user", { botId: familyBot.id });

  // 邀请 alice 加入共享 Bot：不再创建共享对话，直接为 alice 创建专属私聊与独立状态本
  const { bot: shared, member: aliceMember } = addBotMember(admin.id, familyBot.id, alice.id);
  assert.equal(shared.sharedConvKey, undefined, "新共享成员不应自动创建共享对话");
  assert.ok(aliceMember.dmConvKey, "添加成员时应直接创建专属私聊");
  const dmConv = getConversation(aliceMember.dmConvKey!)!;
  assert.equal(dmConv.botRole, "dm");
  assert.equal(dmConv.owner, alice.id);
  assert.equal(defaultConvKeyForMember(shared, aliceMember), aliceMember.dmConvKey);

  // 权限边界：admin 与 alice 各自只能看自己的私聊，bob 均不可见
  assert.equal(canSeeConv(admin, getConversation(shared.mainConvKey)!), true);
  assert.equal(canSeeConv(alice, getConversation(shared.mainConvKey)!), false);
  assert.equal(canSeeConv(alice, dmConv), true);
  assert.equal(canSeeConv(admin, dmConv), false);
  assert.equal(canSeeConv(bob, dmConv), false);

  // 关键安全检查：alice 私聊携带 alice 自己的个人记忆 + alice 的 Bot 专属记忆，绝不含 admin 任何记忆
  const aliceMem = sessionMemory(dmConv);
  assert.ok(aliceMem, "成员私聊应加载成员个人记忆与 Bot 专属记忆");
  assert.equal(aliceMem!.userId, alice.id);
  assert.ok(aliceMem!.prompt.includes("ALICE_ABOUT"));
  assert.ok(aliceMem!.prompt.includes("ALICE_PERSONAL"));
  assert.ok(aliceMem!.prompt.includes("ALICE_BOT_MEM"));
  assert.ok(!aliceMem!.prompt.includes("SECRET_ABOUT"), "成员私聊不得泄露 owner 自我介绍");
  assert.ok(!aliceMem!.prompt.includes("SECRET_PERSONAL"), "成员私聊不得泄露 owner 个人记忆");
  assert.ok(!aliceMem!.prompt.includes("ADMIN_BOT_MEM"), "成员私聊不得泄露 owner 的 Bot 记忆");

  // 私有普通对话的 memoryPrompt 不会混入 Bot 专属记忆
  const normalPrompt = memoryPrompt(admin.id)!;
  assert.ok(normalPrompt.includes("SECRET_PERSONAL"));
  assert.ok(!normalPrompt.includes("ADMIN_BOT_MEM"));

  // ensureMemberDmConv 幂等返回同一条私聊
  assert.equal(ensureMemberDmConv(familyBot.id, alice.id), aliceMember.dmConvKey);

  // 成员可独立改自己的通知策略与个人工具配置，但不能改 Bot 名称/人设
  assert.throws(() => updateBot(alice.id, familyBot.id, { name: "篡改名" }), /所有者/);
  updateBot(alice.id, familyBot.id, { notifyPolicy: { channels: ["web"], quietHours: { enabled: true, start: "22:00", end: "07:00" }, fallback: true } });
  updateBot(alice.id, familyBot.id, { tools: { skills: [], mcp: [] } });
  assert.deepEqual(effectiveBotToolsForUser(getBot(familyBot.id)!, alice.id), { skills: [], mcp: [] });
  updateBot(alice.id, familyBot.id, { tools: null });

  // Notebook 按成员严格隔离：alice 更新自己的状态本不会覆盖 admin 的状态本
  updateNotebook(familyBot.id, "- 管理员自己的待办", admin.id, undefined, admin.id);
  updateNotebook(familyBot.id, "- Alice 自己的采购清单：牛奶、鸡蛋", alice.id, undefined, alice.id);
  assert.ok(readNotebook(familyBot.id, admin.id).content.includes("管理员自己的待办"));
  assert.ok(!readNotebook(familyBot.id, admin.id).content.includes("牛奶"));
  assert.ok(readNotebook(familyBot.id, alice.id).content.includes("牛奶、鸡蛋"));
  assert.ok(!readNotebook(familyBot.id, alice.id).content.includes("管理员自己的待办"));

  // Bot 提示词拼装只注入当前对话主人的工作状态本
  const aliceBlock = botPromptBlock(dmConv)!;
  assert.ok(aliceBlock.includes("牛奶、鸡蛋"));
  assert.ok(!aliceBlock.includes("管理员自己的待办"));

  // Notebook 乐观锁校验
  const nb = readNotebook(familyBot.id, alice.id);
  assert.throws(() => updateNotebook(familyBot.id, "过期提交", alice.id, nb.rev - 1, alice.id), /已被更新/);

  // 移除成员后清理其状态本与成员资格
  assert.equal(removeBotMember(admin.id, familyBot.id, alice.id), true);
  assert.equal(readNotebook(familyBot.id, alice.id).content, "");
  assert.equal(getBotForUser(alice.id, familyBot.id), undefined);
});

test("专家撤权与引擎停用检测（禁止静默换引擎）+ 删号转让与清理", () => {
  const sharedEx = createExpert(admin.id, { name: "共享运维", engine: "claude", shared: true, access: "read", prompt: "运维助手" });
  const bobBot = createBot(bob.id, { expertId: sharedEx.id, name: "Bob 运维" }, ["claude"]);
  assert.equal(botUnavailableReason(bobBot, ["claude"]), undefined);
  assert.ok(botUnavailableReason(bobBot, ["codex"])?.includes("已被停用"));

  // 取消共享后立即提示不可用
  updateExpert(admin.id, sharedEx.id, { shared: false });
  assert.ok(botUnavailableReason(bobBot, ["claude"])?.includes("取消共享"));

  const detached = updateBot(bob.id, bobBot.id, { engine: "claude", tools: { skills: [], mcp: [] } }, ["claude"]);
  assert.equal(detached.engine, "claude");
  assert.equal(botUnavailableReason(detached, ["claude"]), undefined);
  assert.equal(getConversation(detached.mainConvKey)?.expert, undefined);
  // 删号时：共享 Bot 自动转让给活跃成员，私人 Bot 自动清理
  const tempOwner = createUser({ name: "temp-owner", password: "password-1" });
  const ownShared = createBot(tempOwner.id, { expertId: "claude", name: "待转让 Bot" }, ["claude"]);
  const ownPrivate = createBot(tempOwner.id, { expertId: "claude", name: "待清理私人 Bot" }, ["claude"]);
  addBotMember(tempOwner.id, ownShared.id, alice.id);
  purgeUserData(tempOwner.id);
  assert.equal(getBot(ownShared.id)?.owner, alice.id, "共享 Bot 应自动转让给活跃成员");
  assert.ok(getBot(ownPrivate.id)?.archivedAt, "私人 Bot 应随删号归档清理");
  assert.ok(listBotsForUser(alice.id).some((x) => x.bot.id === ownShared.id));

  // 手动转让和删除
  addBotMember(alice.id, ownShared.id, bob.id);
  const transferred = transferBotOwnership(alice.id, ownShared.id, bob.id);
  assert.equal(transferred.owner, bob.id);
  assert.equal(deleteBot(bob.id, ownShared.id), true);
});

test("Trigger Zero-LLM 预检、Webhook 密钥轮换、HTTP 轮询游标与 SSRF 防护", async () => {
  const bot = createBot(admin.id, { expertId: "claude", name: "监控 Bot" }, ["claude"]);
  const { trigger, secret } = createTrigger(admin.id, bot.id, {
    name: "NAS 备份",
    kind: "webhook",
    mode: "notify_direct",
    severity: "urgent",
    config: { dedupPath: "runId", statusPath: "status", summaryPath: "msg", matchOp: "equals", matchValue: "failed", cooldownSec: 60 },
  });
  assert.ok(secret && secret.length === 64);
  assert.ok(verifyWebhookToken(trigger.id, secret!));
  assert.equal(verifyWebhookToken(trigger.id, "0".repeat(64)), undefined);

  // 轮换密钥后旧密钥立即失效
  const rotated = rotateTriggerSecret(admin.id, trigger.id);
  assert.equal(verifyWebhookToken(trigger.id, secret!), undefined);
  assert.ok(verifyWebhookToken(trigger.id, rotated.secret));

  // 1) 状态不匹配 -> Zero-LLM 短路
  const r1 = ingestWebhookEvent(rotated.trigger, { runId: "r1", status: "ok", msg: "备份正常" }, 1000);
  assert.deepEqual(r1, { accepted: false, reason: "rule_unmatched" });

  // 2) 状态匹配 -> 入库
  const r2 = ingestWebhookEvent(rotated.trigger, { runId: "r2", status: "failed", msg: "磁盘满" }, 2000);
  assert.equal(r2.accepted, true);
  if (r2.accepted) assert.ok(r2.event.summary.includes("磁盘满"));

  // 3) 冷却期内新事件 -> 拦截
  const r3 = ingestWebhookEvent(rotated.trigger, { runId: "r3", status: "failed", msg: "磁盘满2" }, 3000);
  assert.deepEqual(r3, { accepted: false, reason: "cooldown" });

  // 4) 冷却期过后，重复 runId -> 幂等去重拦截
  const r4 = ingestWebhookEvent(rotated.trigger, { runId: "r2", status: "failed", msg: "磁盘满" }, 100_000);
  assert.deepEqual(r4, { accepted: false, reason: "duplicate" });
  assert.equal(listBotEvents(admin.id, bot.id).length, 1);

  // HTTP 轮询游标预检（首次建立基线不误报，内容不变短路，游标更新才触发）
  const { trigger: pollTrg } = createTrigger(admin.id, bot.id, {
    name: "版本更新",
    kind: "http_poll",
    mode: "notify_direct",
    config: { url: "https://example.com/release.json", intervalMin: 15, cursorPath: "tag_name" },
  });
  assert.deepEqual(evaluatePollResult(pollTrg, { status: 200, bodyText: JSON.stringify({ tag_name: "v1.0.0" }) }, 1000), { accepted: false, reason: "unchanged" });
  const freshPoll = sql("SELECT * FROM bot_triggers WHERE id = ?").get(pollTrg.id) as { cursor_state: string };
  const pollWithCursor = { ...pollTrg, cursorState: JSON.parse(freshPoll.cursor_state) };
  assert.deepEqual(evaluatePollResult(pollWithCursor, { status: 200, bodyText: JSON.stringify({ tag_name: "v1.0.0" }) }, 2000), { accepted: false, reason: "unchanged" });
  const changed = evaluatePollResult(pollWithCursor, { status: 200, bodyText: JSON.stringify({ tag_name: "v1.1.0" }) }, 3000);
  assert.equal(changed.accepted, true);

  // SSRF 防护：普通成员不能建系统内部事件，也不能轮询私网 IP
  assert.throws(() => createTrigger(alice.id, createBot(alice.id, { expertId: "claude", name: "Alice测试" }, ["claude"]).id, { name: "备份", kind: "internal" }), /管理员/);
  assert.equal(isPrivateIp("127.0.0.1"), true);
  assert.equal(isPrivateIp("192.168.1.10"), true);
  assert.equal(isPrivateIp("8.8.8.8"), false);
  await assert.rejects(() => validatePollUrl("https://127.0.0.1/secret", false), /私网|内网/);
});

test("BotNotifier：安静时段抑制/紧急穿透 + 微信失败自动降级到 Web", async () => {
  // 跨午夜安静时段测试
  const q = { enabled: true, start: "23:00", end: "08:00" };
  const late = new Date();
  late.setHours(23, 30, 0, 0);
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  assert.equal(isInQuietHours(q, late.getTime()), true);
  assert.equal(isInQuietHours(q, noon.getTime()), false);

  const bot = createBot(
    admin.id,
    {
      expertId: "claude",
      name: "通知测试 Bot",
      notifyPolicy: { channels: ["weixin"], quietHours: q, fallback: true },
    },
    ["claude"],
  );

  const webCalls: string[] = [];
  registerBotNotifiers({
    weixin: async () => false, // 模拟微信 24h 窗口过期拒发
    web: async (_uid, p) => {
      webCalls.push(p.body);
      return true;
    },
    feishu: null,
  });

  // 1) 安静时段内 normal 级别被抑制，不调用推送
  const quietRes = await deliverBotNotification({ botId: bot.id, title: "普通提醒", body: "晚安", severity: "normal", tag: "t1" }, late.getTime());
  assert.equal(quietRes.delivered, true);
  assert.equal(webCalls.length, 0);
  assert.equal(quietRes.state.channels?.[`${admin.id}:weixin`], "quiet_deferred");

  // 2) 安静时段内 urgent 级别穿透，且微信失败后自动降级到 Web
  const urgentRes = await deliverBotNotification({ botId: bot.id, title: "紧急告警", body: "磁盘故障", severity: "urgent", tag: "t2" }, late.getTime());
  assert.equal(urgentRes.delivered, true);
  assert.equal(webCalls.length, 1);
  assert.ok(webCalls[0]!.includes("自动降级"));

  registerBotNotifiers({ web: null, feishu: null, weixin: null });
});

test("Bot 专属记忆列表接口", () => {
  const bot = createBot(alice.id, { expertId: "claude", name: "学习搭档" }, ["claude"]);
  addMemoryEntry(alice.id, "正在学习 Rust 生命周期", "user", { botId: bot.id });
  const list = listBotMemoryItems(alice.id, bot.id);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.botId, bot.id);
  assert.ok(getUser(alice.id));
});

test("BotNotifier：安静时段积压通知在走出安静时段后合并推送为晨报并清空队列", async () => {
  sql("DELETE FROM bot_deferred_notices").run();
  const q = { enabled: true, start: "23:00", end: "08:00" };
  const late = new Date();
  late.setHours(23, 30, 0, 0);
  const morning = new Date();
  morning.setHours(8, 15, 0, 0);

  const bot = createBot(
    alice.id,
    {
      expertId: "claude",
      name: "晨报测试 Bot",
      notifyPolicy: { channels: ["web"], quietHours: q, fallback: true },
    },
    ["claude"],
  );

  const pushed: { title: string; body: string }[] = [];
  registerBotNotifiers({
    web: async (_uid, p) => {
      pushed.push({ title: p.title, body: p.body });
      return true;
    },
    feishu: null,
    weixin: null,
  });

  try {
    // 1) 安静时段内发出两条普通通知 -> 进入延迟队列，不立刻推送
    await deliverBotNotification({ botId: bot.id, title: "备份完成", body: "耗时 12 秒", severity: "normal", tag: "d1" }, late.getTime());
    await deliverBotNotification({ botId: bot.id, title: "磁盘巡检", body: "使用率 65%", severity: "normal", tag: "d2" }, late.getTime() + 60_000);
    assert.equal(pushed.length, 0);
    const queued = sql("SELECT COUNT(*) AS n FROM bot_deferred_notices WHERE bot_id = ?").get(bot.id) as { n: number };
    assert.equal(queued.n, 2);

    // 2) 仍在安静时段内 flush -> 不发送，保留队列
    const earlyFlushed = await flushDueMorningDigests(late.getTime() + 120_000);
    assert.equal(earlyFlushed, 0);
    assert.equal(pushed.length, 0);

    // 3) 走出安静时段后 flush -> 合并成 1 条晨报并清空队列
    const morningFlushed = await flushDueMorningDigests(morning.getTime());
    assert.equal(morningFlushed, 1);
    assert.equal(pushed.length, 1);
    assert.ok(pushed[0]!.title.includes("晨报测试 Bot"));
    assert.ok(pushed[0]!.title.includes("2 条"));
    assert.ok(pushed[0]!.body.includes("备份完成") && pushed[0]!.body.includes("磁盘巡检"));

    const after = sql("SELECT COUNT(*) AS n FROM bot_deferred_notices WHERE bot_id = ?").get(bot.id) as { n: number };
    assert.equal(after.n, 0);
  } finally {
    registerBotNotifiers({ web: null, feishu: null, weixin: null });
  }
});

test("HTTP 轮询自定义认证头：脱敏返回与更新保留原密钥", () => {
  const bot = createBot(admin.id, { expertId: "claude", name: "轮询认证测试" }, ["claude"]);
  const { trigger } = createTrigger(admin.id, bot.id, {
    name: "私有 API 轮询",
    kind: "http_poll",
    mode: "notify_direct",
    config: {
      url: "https://api.example.com/status",
      intervalMin: 15,
      headers: {
        Authorization: "Bearer super-secret-token",
        "X-API-Key": "key-12345",
        Accept: "application/json",
      },
    },
  });

  // 对外脱敏：敏感头打码为 ••••，普通头明文保留
  const redacted = redactTrigger(trigger);
  assert.equal(redacted.config.headers?.Authorization, "••••");
  assert.equal(redacted.config.headers?.["X-API-Key"], "••••");
  assert.equal(redacted.config.headers?.Accept, "application/json");

  // 前端回传打码值更新其它字段时，原有敏感头值完整保留
  const updated = updateTrigger(admin.id, trigger.id, {
    name: "私有 API 轮询 v2",
    config: {
      url: "https://api.example.com/status",
      intervalMin: 20,
      headers: {
        Authorization: "••••",
        "X-API-Key": "key-67890",
        Accept: "application/vnd.custom+json",
      },
    },
  });
  const stored = getTrigger(updated.id)!;
  assert.equal(stored.config.headers?.Authorization, "Bearer super-secret-token");
  assert.equal(stored.config.headers?.["X-API-Key"], "key-67890");
  assert.equal(stored.config.headers?.Accept, "application/vnd.custom+json");

  // 含换行符的非法头被拒绝
  assert.throws(
    () =>
      updateTrigger(admin.id, trigger.id, {
        config: {
          url: "https://api.example.com/status",
          headers: { Authorization: "Bearer bad\r\nInjected: 1" },
        },
      }),
    /格式无效/,
  );
});

test("AGY Bot 策略约束：禁止多人共享、禁止将 AGY 用于高频监控分析与巡检", () => {
  const prevCfg = structuredClone(config());
  const nextCfg = structuredClone(prevCfg);
  nextCfg.agents.agy = { ...nextCfg.agents.agy, enabled: true, owner: admin.id };
  saveConfig(nextCfg);
  try {
    // 1. 不能直接创建开启 Heartbeat 的 AGY Bot，也不能把 agy 设为 Scout 引擎
    assert.throws(
      () => createBot(admin.id, { expertId: "agy", name: "AGY 巡检", heartbeat: { enabled: true, intervalMin: 30 } }, ["agy", "claude"]),
      /周期自主巡检/,
    );
    assert.throws(
      () => createBot(admin.id, { expertId: "claude", name: "错误 Scout", scoutAgent: "agy" }, ["agy", "claude"]),
      /后台监控\/分析引擎/,
    );

    const agyBot = createBot(admin.id, { expertId: "agy", name: "个人 AGY 助手" }, ["agy", "claude"]);
    assert.equal(isBotSharingBlocked(agyBot), true);
    assert.equal(isAgyMonitoringRestricted(agyBot), true);

    // 2. 不允许共享给其他成员、不返回可共享名单、不允许转让
    assert.deepEqual(shareableUsersForBot(admin.id, agyBot.id), []);
    assert.throws(() => addBotMember(admin.id, agyBot.id, alice.id), /不允许添加共享成员/);
    assert.throws(() => transferBotOwnership(admin.id, agyBot.id, alice.id), /不能转让/);

    // 3. 已开启多人共享的普通 Bot 不能切换到 agy
    const sharedBot = createBot(admin.id, { expertId: "claude", name: "团队共享 Bot" }, ["agy", "claude"]);
    addBotMember(admin.id, sharedBot.id, alice.id);
    assert.throws(() => updateBot(admin.id, sharedBot.id, { expertId: "agy" }, ["agy", "claude"]), /不能切换到个人账号绑定引擎/);
    assert.throws(() => updateBot(admin.id, sharedBot.id, { scoutAgent: "agy" }, ["agy", "claude"]), /后台监控\/分析引擎/);

    // 4. 纵深防御：即使存在历史 agy 会话，canAccessBotConv 也严格只放行 owner
    const agyConv = getConversation(agyBot.mainConvKey)!;
    assert.equal(canSeeConv(admin, agyConv), true);
    assert.equal(canSeeConv(alice, { ...agyConv, botRole: "shared" }), false);

    // 5. AGY Bot 未配置其他 Scout 时：禁止 Heartbeat，禁止 analyze_and_notify，但允许 0-Token notify_direct / record_only
    assert.throws(
      () => updateBot(admin.id, agyBot.id, { heartbeat: { enabled: true, intervalMin: 60 } }, ["agy", "claude"]),
      /周期自主巡检/,
    );
    assert.throws(
      () =>
        createTrigger(admin.id, agyBot.id, {
          name: "AI 分析告警",
          kind: "webhook",
          mode: "analyze_and_notify",
        }),
      /高频监控分析/,
    );
    const { trigger: directTrg } = createTrigger(admin.id, agyBot.id, {
      name: "0-Token 直推",
      kind: "webhook",
      mode: "notify_direct",
    });
    assert.equal(directTrg.mode, "notify_direct");
    assert.throws(
      () => updateTrigger(admin.id, directTrg.id, { mode: "analyze_and_notify" }),
      /高频监控分析/,
    );

    // 6. 配置非 AGY 的 Scout 引擎后，允许开启 Heartbeat 与 AI 分析监听；但此时若清空 Scout 回退到 AGY 则被拒绝
    const withScout = updateBot(
      admin.id,
      agyBot.id,
      { scoutAgent: "claude", heartbeat: { enabled: true, intervalMin: 60 } },
      ["agy", "claude"],
    );
    assert.equal(isAgyMonitoringRestricted(withScout), false);
    // 即便配了 claude 做 Scout，主引擎仍是 agy，依旧禁止多人共享
    assert.equal(isBotSharingBlocked(withScout), true);
    assert.throws(() => addBotMember(admin.id, agyBot.id, alice.id), /不允许添加共享成员/);

    const { trigger: aiTrg } = createTrigger(admin.id, agyBot.id, {
      name: "由 Claude Scout 分析",
      kind: "webhook",
      mode: "analyze_and_notify",
    });
    assert.equal(aiTrg.mode, "analyze_and_notify");

    // 清空 scoutAgent 会导致回退到 agy，因存在 Heartbeat 和 AI 分析监听而被拒绝
    assert.throws(() => updateBot(admin.id, agyBot.id, { scoutAgent: null }, ["agy", "claude"]), /周期自主巡检/);
    updateBot(admin.id, agyBot.id, { heartbeat: { enabled: false } }, ["agy", "claude"]);
    assert.throws(() => updateBot(admin.id, agyBot.id, { scoutAgent: null }, ["agy", "claude"]), /AI 分析推送/);

    // 7. 已有 AI 分析监听或 Heartbeat 的普通 Bot 不能直接切回 agy
    const monBot = createBot(admin.id, { expertId: "claude", name: "监控 Bot", heartbeat: { enabled: true, intervalMin: 30 } }, ["agy", "claude"]);
    assert.throws(() => updateBot(admin.id, monBot.id, { expertId: "agy" }, ["agy", "claude"]), /周期自主巡检/);
  } finally {
    saveConfig(prevCfg);
  }
});

test("updateBot 修改工作目录：同步主/共享/私聊对话并清理旧 sessionId，支持恢复默认并拒绝越界路径", () => {
  const dirA = path.join(config().workspaceRoot, "bot-cwd-a");
  const dirB = path.join(config().workspaceRoot, "bot-cwd-b");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const bot = createBot(admin.id, { expertId: "claude", name: "目录修改测试 Bot", cwd: dirA }, ["claude"]);
  const { member: aliceMember } = addBotMember(admin.id, bot.id, alice.id);
  const dmKey = aliceMember.dmConvKey!;

  // 模拟已有历史 sessionId
  updateAgentBinding(bot.mainConvKey, "claude", { sessionId: "sess-old-main" });
  updateAgentBinding(dmKey, "claude", { sessionId: "sess-old-dm" });
  assert.equal(getConversation(bot.mainConvKey)!.cwd, dirA);

  // 普通成员不能改目录
  assert.throws(() => updateBot(alice.id, bot.id, { cwd: dirB }, ["claude"]), /只有 Bot 所有者/);
  // 工作区外路径被拒绝
  assert.throws(() => updateBot(admin.id, bot.id, { cwd: "/etc" }, ["claude"]), /工作目录无效/);

  // 切换到 dirB：主对话与成员私聊全部同步更新，且旧 sessionId 被清理
  updateBot(admin.id, bot.id, { cwd: dirB }, ["claude"]);
  for (const key of [bot.mainConvKey, dmKey]) {
    const conv = getConversation(key)!;
    assert.equal(conv.cwd, dirB);
    assert.equal(conv.cwdExplicit, true);
    assert.equal(conv.perAgent.claude?.sessionId, undefined);
  }

  // 传 null 恢复默认工作区目录
  updateBot(admin.id, bot.id, { cwd: null }, ["claude"]);
  assert.equal(getConversation(bot.mainConvKey)!.cwd, config().workspaceRoot);
  assert.equal(getConversation(dmKey)!.cwd, config().workspaceRoot);
});

test("共享 Bot 成员工具继承过滤 + 自定义覆盖 + 通知自动落点到成员私聊", async () => {
  const { createSkill, installSkill } = await import("../src/core/skills.js");
  const { createMcp } = await import("../src/core/mcp.js");
  const { deliverBotNotification, registerBotNotifiers } = await import("../src/core/bot-notifier.js");

  const privSkill = createSkill(admin.id, { name: "owner-private-skill", description: "私有技能", body: "private" }, "manual");
  const pubSkill = createSkill(admin.id, { name: "family-shared-skill", description: "共享技能", body: "shared", visibility: "all" }, "manual");
  installSkill(alice.id, pubSkill.id, true);
  const aliceSkill = createSkill(alice.id, { name: "alice-own-skill", description: "Alice 私有技能", body: "alice" }, "manual");

  const privMcp = createMcp(admin.id, { name: "owner_priv_mcp", type: "http", url: "https://example.test/priv", shared: false });
  const pubMcp = createMcp(admin.id, { name: "family_pub_mcp", type: "http", url: "https://example.test/pub", shared: true });
  const aliceMcp = createMcp(alice.id, { name: "alice_own_mcp", type: "http", url: "https://example.test/alice", shared: false });

  const bot = createBot(
    admin.id,
    {
      engine: "claude",
      name: "家庭工具助手",
      tools: { skills: [privSkill.id, pubSkill.id], mcp: [privMcp.id, pubMcp.id] },
    },
    ["claude"],
  );
  const { member: aliceMember } = addBotMember(admin.id, bot.id, alice.id);

  // 未自定义时：成员自动继承所有者工具中自己可用的共享子集（不含所有者私有技能/MCP）
  assert.deepEqual(effectiveBotToolsForUser(bot, admin.id), { skills: [privSkill.id, pubSkill.id], mcp: [privMcp.id, pubMcp.id] });
  assert.deepEqual(effectiveBotToolsForUser(bot, alice.id), { skills: [pubSkill.id], mcp: [pubMcp.id] });

  // 成员自定义工具：可以加入自己的技能和 MCP，不影响所有者
  updateBot(alice.id, bot.id, { tools: { skills: [pubSkill.id, aliceSkill.id], mcp: [aliceMcp.id] } });
  assert.deepEqual(effectiveBotToolsForUser(getBot(bot.id)!, alice.id), { skills: [pubSkill.id, aliceSkill.id], mcp: [aliceMcp.id] });
  assert.deepEqual(effectiveBotToolsForUser(getBot(bot.id)!, admin.id), { skills: [privSkill.id, pubSkill.id], mcp: [privMcp.id, pubMcp.id] });

  // 传 tools: null 恢复跟随默认共享子集
  updateBot(alice.id, bot.id, { tools: null });
  assert.deepEqual(effectiveBotToolsForUser(getBot(bot.id)!, alice.id), { skills: [pubSkill.id], mcp: [pubMcp.id] });

  // 通知分发传入 owner 的 mainConvKey 时，成员自动校正落点到成员自己的私聊 dmConvKey
  const delivered: Array<{ userId: string; key: string }> = [];
  registerBotNotifiers({
    web: async (userId, payload) => {
      delivered.push({ userId, key: payload.key });
      return true;
    },
    feishu: null,
    weixin: null,
  });
  try {
    await deliverBotNotification({
      botId: bot.id,
      title: "巡检提醒",
      body: "测试通知落点",
      convKey: bot.mainConvKey,
      tag: "test-dm-route",
    });
    assert.deepEqual(
      delivered.find((d) => d.userId === admin.id),
      { userId: admin.id, key: bot.mainConvKey },
    );
    assert.deepEqual(
      delivered.find((d) => d.userId === alice.id),
      { userId: alice.id, key: aliceMember.dmConvKey! },
    );
  } finally {
    registerBotNotifiers({ web: null, feishu: null, weixin: null });
  }
});

test("Bot 专属快捷指令：仅所有者可配置、持久化读写、允许中英文与原引擎同名指令", () => {
  const bot = createBot(admin.id, { expertId: "claude", name: "指令测试 Bot" }, ["claude"]);
  assert.deepEqual(bot.commands, []);
  addBotMember(admin.id, bot.id, alice.id);

  // 普通成员不能修改 Bot 的快捷指令
  assert.throws(
    () => updateBot(alice.id, bot.id, { commands: [{ name: "日报", description: "", prompt: "写日报" }] }),
    /只有 Bot 所有者可以修改该设置/,
  );

  // 所有者可配置中英文与与引擎内置同名的指令（如 status）
  updateBot(admin.id, bot.id, {
    commands: [
      { name: "/Status", description: "项目状态", prompt: "汇报当前项目进展" },
      { name: "总结", description: "总结参数", prompt: "请总结：$ARGUMENTS" },
    ],
  });
  const saved = getBot(bot.id)!;
  assert.deepEqual(saved.commands, [
    { name: "status", description: "项目状态", prompt: "汇报当前项目进展" },
    { name: "总结", description: "总结参数", prompt: "请总结：$ARGUMENTS" },
  ]);

  // 重复指令名严格校验报错
  assert.throws(
    () => updateBot(admin.id, bot.id, { commands: [{ name: "status", prompt: "a" }, { name: "status", prompt: "b" }] }),
    /重复/,
  );
});
