import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-bot-channels-"));
process.env.AGENT_LOFT_HOME = home;

const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { database, closeDatabaseForTest } = await import("../src/core/db.js");
const { createUser, getUser } = await import("../src/core/users.js");
const { getConversation, isExpired, updateAgentBinding, updateConversation } = await import("../src/core/store.js");
const { canSeeConv } = await import("../src/channels/web/access.js");
const { addMemoryEntry, setMemoryOptions } = await import("../src/core/memory.js");
const { sessionMemory } = await import("../src/core/personal.js");
const { createBot, deleteBot, updateBot } = await import("../src/core/bots.js");
const { hub } = await import("../src/core/hub.js");
const {
  addBotToChannel,
  addChannelMemory,
  addChannelUser,
  appendChannelMessage,
  botChannelEvents,
  archiveBotChannel,
  canAccessBotChannel,
  channelPromptBlock,
  channelUnreadCount,
  createChannelTopic,
  deleteChannelTopic,
  listChannelTopics,
  markChannelRead,
  markChannelTopicRead,
  updateChannelTopic,
  clearChannelHistory,
  createBotChannel,
  deleteBotChannel,
  deleteChannelMemory,
  findChannelByFeishuChat,
  getBotChannel,
  getChannelBot,
  listBotChannelsForUser,
  listChannelBots,
  listChannelMemories,
  listChannelMessages,
  listChannelContext,
  getChannelTask,
  readChannelNotebook,
  removeBotFromChannel,
  removeChannelUser,
  resetChannelContext,
  restoreBotChannel,
  updateBotChannel,
  updateChannelBot,
  updateChannelNotebook,
} = await import("../src/core/bot-channels.js");
const {
  buildChannelTurnPrompt,
  cancelQueuedChannelMessage,
  channelBusyBotIds,
  channelSchedule,
  channelTopicStates,
  channelPendingInteractions,
  stopChannelTask,
  steerChannelTask,
  compactChannelContext,
  executeChannelAssign,
  executeChannelReply,
  executeChannelTransfer,
  executeSendToChannel,
  fireChannelScheduledTask,
  jumpChannelMessage,
  parseChannelMentions,
  registerChannelMirror,
  resolveChannelRecipients,
  sendChannelMessage,
  startBotChannelOrchestrator,
  stopBotChannelOrchestrator,
  stopChannelRuns,
} = await import("../src/core/bot-channel-orchestrator.js");

loadConfig();
const wsRoot = path.join(home, "workspace");
const projDir = path.join(wsRoot, "demo-repo");
const sharedDir = path.join(wsRoot, "shared-docs");
fs.mkdirSync(projDir, { recursive: true });
fs.mkdirSync(sharedDir, { recursive: true });
saveConfig({ ...structuredClone(config()), workspaceRoot: wsRoot, sessionTtlMs: 1000 });

// 注册可控的 Fake Claude 驱动，支持同步记录提示词、按需挂起回包和响应中断
const capturedPrompts: Array<{ cwd: string; text: string; extra?: string }> = [];
let holdDriver = false;
const readonlySessions: { access: string; tasks: unknown }[] = [];
const heldTurns: Array<{ input: string; finish: () => void; interrupted: boolean }> = [];
hub.registerDriver({
  id: "claude",
  label: "FakeClaude",
  capabilities: { effort: false, fork: false, cost: false, streaming: true },
  start: async () => {},
  stop: async () => {},
  createSession: (opts, events) => {
    if (opts.expert?.id === "channel-readonly") readonlySessions.push({ access: opts.expert.access, tasks: opts.tasks });
    const sid = `fake-sid-${Math.random().toString(36).slice(2, 8)}`;
    let activeTurn: { input: string; finish: () => void; interrupted: boolean } | null = null;
    return {
      get sessionId() {
        return sid;
      },
      send(input) {
        capturedPrompts.push({ cwd: opts.cwd, text: input.text, ...(opts.memoPrompt ? { extra: opts.memoPrompt } : {}) });
        const reply = `已收到并处理：${input.text.slice(-80)}`;
        const complete = () => {
          events.onSessionId(sid);
          events.onTurnStart?.();
          events.onStep("thinking", "正在分析群组上下文");
          events.onTextDelta(reply);
          events.onResult({ text: reply, durationMs: 12 });
        };
        if (holdDriver) {
          const turn = {
            input: input.text,
            interrupted: false,
            finish: () => {
              if (turn.interrupted || activeTurn !== turn) return;
              activeTurn = null;
              complete();
            },
          };
          activeTurn = turn;
          heldTurns.push(turn);
          setTimeout(() => {
            if (turn.interrupted || activeTurn !== turn) return;
            events.onSessionId(sid);
            events.onTurnStart?.();
            events.onTextDelta(`处理中:${input.text.slice(-20)}`);
          }, 5);
          return;
        }
        setTimeout(complete, 15);
      },
      async interrupt() {
        if (activeTurn) {
          activeTurn.interrupted = true;
          activeTurn = null;
          events.onError(new Error("interrupted"));
        }
      },
      async setModel() {},
      describeRuntime: async () => ({}),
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
  diagnose: () => ({ kind: "x", chatMessage: "x", consoleHint: "" }),
});

startBotChannelOrchestrator();

const alice = getUser(createUser({ name: "ch-alice", password: "password-1", role: "admin" }).id)!;
const bob = getUser(createUser({ name: "ch-bob", password: "password-1", role: "member" }).id)!;

const feBot = createBot(alice.id, { expertId: "claude", name: "前端专家", soul: "精通 Web 前端 UI 与 CSS" }, ["claude"]);
const beBot = createBot(alice.id, { expertId: "claude", name: "后端专家", soul: "精通 Node.js 与 SQLite" }, ["claude"]);

test("Bot 群组数据库表正确初始化", () => {
  const db = database();
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
  for (const tbl of [
    "bot_channels",
    "bot_channel_bots",
    "bot_channel_users",
    "bot_channel_topics",
    "bot_channel_topic_reads",
    "bot_channel_messages",
    "bot_channel_tasks",
    "bot_channel_memories",
    "bot_channel_notebooks",
  ]) {
    assert.ok(tables.includes(tbl), `表 ${tbl} 应该存在`);
  }
});

test("旧群组表兼容引用和协作字段，已有消息仍可读，重复启动安全", () => {
  database().exec(`DROP INDEX IF EXISTS bot_channel_messages_topic;
    DROP INDEX IF EXISTS bot_channel_messages_topic_seq;
    ALTER TABLE bot_channel_messages DROP COLUMN quote_text;
    ALTER TABLE bot_channel_messages DROP COLUMN collaboration_json;
    ALTER TABLE bot_channel_messages DROP COLUMN intro_length;
    ALTER TABLE bot_channel_messages DROP COLUMN topic_id;
    INSERT INTO bot_channel_messages (id,channel_id,seq,author_kind,author_id,author_name,text,status,created_at,updated_at)
    VALUES ('legacy','old',-1,'user','u','用户','原消息','completed',1,1)`);
  closeDatabaseForTest();
  for (let i = 0; i < 2; i++) {
    const columns = database().prepare("PRAGMA table_info(bot_channel_messages)").all();
    for (const field of ["quote_text", "collaboration_json", "intro_length", "topic_id"]) assert.ok(columns.some(c => c.name === field));
    const msg = listChannelMessages("old")[0]!;
    assert.equal(msg.text, "原消息");
    assert.equal(msg.quoteText, undefined);
    assert.equal(msg.collaboration, undefined);
    closeDatabaseForTest();
  }
});

test("群组 CRUD、成员 Bot 管理、共享目录、飞书绑定与底层隐藏会话豁免过期", () => {
  const ch = createBotChannel(
    alice.id,
    {
      name: "Agent Loft 开发",
      title: "专职仓库开发与维护",
      instructions: "提到本项目默认指 demo-repo。",
      icon: "🛠️",
      color: "#10b981",
      cwd: projDir,
      folders: [sharedDir],
      botIds: [feBot.id, beBot.id],
      leadBotId: beBot.id,
      isolated: true,
      autoRoute: true,
      feishuBotId: "fs_1",
      feishuChatId: "oc_group_123",
    },
    ["claude"],
  );

  assert.equal(ch.leadBotId, beBot.id);
  assert.equal(ch.cwd, projDir);
  assert.deepEqual(ch.folders, [sharedDir]);
  assert.equal(findChannelByFeishuChat("fs_1", "oc_group_123")?.id, ch.id);

  const bots = listChannelBots(ch.id);
  assert.equal(bots.length, 2);
  const feConv = getConversation(bots[0]!.convKey)!;
  assert.equal(feConv.botRole, "channel");
  assert.equal(feConv.botChannelId, ch.id);
  assert.equal(feConv.hidden, true);
  assert.equal(feConv.cwd, projDir);
  assert.equal(isExpired(feConv, Date.now() + 999_999), false);
  assert.equal(canSeeConv(alice, feConv), true);
  assert.equal(canSeeConv(bob, feConv), false);

  // 更新职责备注与负责人
  updateChannelBot(alice.id, ch.id, feBot.id, { roleNote: "负责前端页面", isLead: true });
  assert.equal(getBotChannel(ch.id)?.leadBotId, feBot.id);
  assert.equal(getChannelBot(ch.id, feBot.id)?.roleNote, "负责前端页面");

  // 归档与恢复
  archiveBotChannel(alice.id, ch.id);
  assert.equal(listBotChannelsForUser(alice.id).some((x) => x.channel.id === ch.id), false);
  assert.equal(listBotChannelsForUser(alice.id, { includeArchived: true }).some((x) => x.channel.id === ch.id), true);
  restoreBotChannel(alice.id, ch.id);
  assert.equal(listBotChannelsForUser(alice.id).some((x) => x.channel.id === ch.id), true);

  // 移除 Bot 自动重选负责人
  removeBotFromChannel(alice.id, ch.id, feBot.id);
  assert.equal(getBotChannel(ch.id)?.leadBotId, beBot.id);
  addBotToChannel(alice.id, ch.id, feBot.id, "负责前端页面", ["claude"]);

  // 清理
  assert.equal(deleteBotChannel(alice.id, ch.id), true);
  assert.equal(getBotChannel(ch.id), undefined);
});

test("群组记忆隔离、多人共享隐私边界与系统提示拼装", () => {
  setMemoryOptions(alice.id, { enabled: true });
  addMemoryEntry(alice.id, "Alice 的私人密码提示绝不能泄露", "user", { tier: "core" });

  const ch = createBotChannel(
    alice.id,
    {
      name: "隐私隔离测试群组",
      instructions: "只讨论公开项目",
      cwd: projDir,
      botIds: [feBot.id],
      isolated: true,
    },
    ["claude"],
  );
  addChannelMemory(ch.id, "本项目测试命令为 npm test", "manual", alice.id);
  updateChannelNotebook(ch.id, "## 当前进度\n已完成数据库表设计", alice.id);

  const cb = getChannelBot(ch.id, feBot.id)!;
  const conv = getConversation(cb.convKey)!;

  // 开启隔离时 sessionMemory 严格返回 undefined（不注入个人私有记忆）
  assert.equal(sessionMemory(conv), undefined);

  // channelPromptBlock 注入群组指令、目录、成员、Notebook 和群组专属记忆
  const block = channelPromptBlock(conv)!;
  assert.match(block, /隐私隔离测试群组/);
  assert.match(block, /只讨论公开项目/);
  assert.match(block, /已完成数据库表设计/);
  assert.match(block, /本项目测试命令为 npm test/);

  // 关闭隔离且为个人私有群组时，可访问个人/Bot 记忆；但一旦邀请 Bob 成为多人共享群组，立即强制禁止个人记忆
  updateBotChannel(alice.id, ch.id, { isolated: false });
  assert.ok(sessionMemory(conv));

  addChannelUser(alice.id, ch.id, bob.id);
  assert.equal(canAccessBotChannel(bob, ch.id), true);
  assert.equal(canSeeConv(bob, conv), true);
  assert.equal(sessionMemory(conv), undefined, "多人共享群组绝不能注入创建者个人私有记忆");
  assert.match(channelPromptBlock(conv)!, /多人共享群组安全边界/);

  // 移除 Bob
  removeChannelUser(alice.id, ch.id, bob.id);
  assert.equal(canAccessBotChannel(bob, ch.id), false);

  // 群组记忆删除
  const mems = listChannelMemories(ch.id);
  assert.equal(mems.length, 1);
  assert.equal(deleteChannelMemory(ch.id, mems[0]!.id), true);
  assert.equal(listChannelMemories(ch.id).length, 0);
  assert.equal(readChannelNotebook(ch.id).rev, 2);

  deleteBotChannel(alice.id, ch.id);
});

test("@提及解析、单/多 Bot 路由、through_seq 增量同步、上下文重置与压缩", { timeout: 5000 }, async t => {
  const ch = createBotChannel(
    alice.id,
    {
      name: "研发协作群组",
      instructions: "前后端协同开发",
      cwd: projDir,
      botIds: [feBot.id, beBot.id],
      leadBotId: beBot.id,
      autoRoute: true,
    },
    ["claude"],
  );
  const bots = listChannelBots(ch.id);

  // @提及解析
  assert.deepEqual(parseChannelMentions("请 @前端专家 改一下样式", bots).botIds, [feBot.id]);
  assert.deepEqual(parseChannelMentions("@全体 同步一下今日进度", bots).botIds.sort(), [feBot.id, beBot.id].sort());

  // 未点名走负责人
  const rLead = resolveChannelRecipients({ channel: ch, channelBots: bots, text: "帮我看一下接口报错" });
  assert.deepEqual(rLead.botIds, [beBot.id]);
  assert.equal(rLead.reason, "lead");

  // 订阅完成事件，避免并发测试下靠固定延时猜测派发结束时间。
  const completed = new Promise<void>(resolve => {
    const listener = (id: string, message: import("../src/core/bot-channels.js").BotChannelMessage) => {
      if (id === ch.id && message.authorId === feBot.id && message.status === "completed") resolve();
    };
    botChannelEvents.on("message", listener);
    t.after(() => { botChannelEvents.off("message", listener); });
  });
  // 发送一条消息给前端专家，并验证流式完成与增量同步
  const sent = await sendChannelMessage({
    channelId: ch.id,
    userId: alice.id,
    text: "@前端专家 帮我加上导航栏",
  });
  assert.deepEqual(sent.dispatchedBotIds, [feBot.id]);

  // 等待 FakeClaude 完成回复
  await completed;
  const msgsAfter = listChannelMessages(ch.id);
  assert.ok(msgsAfter.some((m) => m.authorKind === "bot" && m.authorId === feBot.id && m.status === "completed"));

  // 此时后端专家的 through_seq 还是 0，构建它的下一轮输入应该自动包含前端专家刚说的话！
  const beCb = getChannelBot(ch.id, beBot.id)!;
  const latestSeq = msgsAfter[msgsAfter.length - 1]!.seq;
  const deltaPrompt = buildChannelTurnPrompt({
    channel: getBotChannel(ch.id)!,
    cb: beCb,
    upToSeq: latestSeq,
    directInstruction: "请接手写对应 API",
    senderLabel: "用户「ch-alice」",
    isLeadRouting: false,
  });
  assert.match(deltaPrompt, /<channel-recent-messages>/);
  assert.match(deltaPrompt, /前端专家/);

  const ref = msgsAfter.find(m => m.authorKind === "bot" && m.authorId === feBot.id)!;
  const excerpt = appendChannelMessage({
    channelId: ch.id, authorKind: "user", authorId: alice.id, authorName: "alice",
    text: "请解释", replyToId: ref.id, quoteText: "导航栏",
  });
  assert.equal(excerpt.quoteText, "导航栏");
  const precise = buildChannelTurnPrompt({
    channel: ch, cb: beCb, upToSeq: excerpt.seq, triggerMsg: excerpt,
    directInstruction: excerpt.text, senderLabel: "alice", isLeadRouting: false,
  });
  assert.ok(precise.includes(`> 引用片段 [${ref.id} · ${ref.authorName}]：导航栏`));
  assert.doesNotMatch(precise, /> 引用消息/);
  assert.deepEqual(resolveChannelRecipients({ channel: ch, channelBots: bots, text: excerpt.text, replyToId: ref.id }).botIds, [feBot.id]);

  // 压缩上下文：写入摘要并滚存会话
  updateAgentBinding(beCb.convKey, "claude", { sessionId: "old-session-1" });
  const compacted = compactChannelContext(alice.id, ch.id);
  assert.ok(compacted.compactedCount >= 2);
  assert.ok(compacted.channel.summaryText.includes("压缩时段"));
  assert.equal(getConversation(beCb.convKey)?.perAgent.claude?.sessionId, undefined);

  // 开启新对话：插入分隔线并推进 reset_seq
  const divider = resetChannelContext(alice.id, ch.id);
  assert.equal(divider.status, "divider");
  assert.equal(getBotChannel(ch.id)?.resetSeq, divider.seq);

  // 清空历史：消息清空但群组配置和记忆保留
  addChannelMemory(ch.id, "保留这条记忆", "manual", alice.id);
  clearChannelHistory(alice.id, ch.id);
  assert.equal(listChannelMessages(ch.id).length, 0);
  assert.equal(listChannelMemories(ch.id).length, 1);

  deleteBotChannel(alice.id, ch.id);
});

test("协作消息关联实际发起轮次，互问复用目录锁，异步委托与整单转交独立记录", { timeout: 8000 }, async t => {
  const ch = createBotChannel(alice.id, {
    name: "协作分支", cwd: projDir, botIds: [beBot.id, feBot.id], leadBotId: beBot.id,
  }, ["claude"]);
  const fromConvKey = getChannelBot(ch.id, beBot.id)!.convKey;
  const params = { channelId: ch.id, fromBotId: beBot.id, fromConvKey, targetBotId: feBot.id };
  holdDriver = true;
  heldTurns.length = 0;
  t.after(() => {
    holdDriver = false;
    stopChannelRuns(alice.id, ch.id);
    heldTurns.length = 0;
    deleteBotChannel(alice.id, ch.id);
  });
  const started = new Promise<void>(resolve => {
    const onDelta = (id: string) => { if (id === ch.id) resolve(); };
    botChannelEvents.on("delta", onDelta);
    t.after(() => { botChannelEvents.off("delta", onDelta); });
  });
  const { userMessage } = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "核对备份" });
  await started;
  holdDriver = false;
  const messages = () => listChannelMessages(ch.id);
  const parent = messages().find(m => m.authorKind === "bot")!;
  const question = await executeChannelReply({ ...params, messageId: userMessage.id, text: "是否完整？" });
  assert.ok(question.ok);
  const ask = messages().find(m => m.collaboration?.kind === "reply")!;
  assert.equal(ask.replyToId, userMessage.id);
  assert.equal(ask.collaboration?.parentMessageId, parent.id);
  assert.equal(messages().find(m => m.id === question.messageId)?.replyToId, ask.id);
  const intro = messages().find(m => m.id === parent.id)!;
  assert.ok(intro.introLength && intro.introLength === intro.text.length);
  const assigned = await executeChannelAssign({ ...params, task: "检查日志" });
  const notice = messages().find(m => m.collaboration?.kind === "assign")!;
  assert.deepEqual(notice.collaboration, { kind: "assign", parentMessageId: parent.id, targetName: feBot.name, subject: "检查日志", wait: true });
  assert.equal(assigned.messageId, notice.id);
  assert.equal(assigned.waited, false);
  await executeChannelAssign({ ...params, task: "另行复查", wait: false });
  await executeChannelTransfer({ ...params, task: "接手" });
  const pending = messages().filter(m => m.status === "queued");
  assert.deepEqual(pending.map(m => m.collaboration?.kind), ["assign", "assign", "transfer"]);
  stopChannelRuns(alice.id, ch.id, feBot.id);
  assert.ok(messages().filter(m => pending.some(q => q.id === m.id)).every(m => m.status === "cancelled"));
  heldTurns[0]!.finish();
  assert.equal(messages().find(m => m.id === parent.id)?.status, "waiting");
  const deadline = Date.now() + 2000;
  while (getChannelTask(parent.taskId!)?.state !== "completed" && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  const final = messages().find(m => m.id === parent.id)!;
  assert.equal(final.status, "completed");
  assert.equal(final.introLength, undefined, "驱动单独返回最终正文时，从头显示");
});

test("群组等待汇总的子回复只写时间线，转交、异步派发、普通消息和定时任务照常通知", { timeout: 5000 }, async t => {
  const ch = createBotChannel(alice.id, {
    name: "群组通知", botIds: [beBot.id, feBot.id], leadBotId: beBot.id,
  }, ["claude"]);
  t.after(() => deleteBotChannel(alice.id, ch.id));
  const send = t.mock.method(hub, "send");
  const mirrored: string[] = [];
  t.after(registerChannelMirror((channel, msg) => {
    if (channel.id === ch.id) mirrored.push(msg.id);
  }));
  const peer = {
    channelId: ch.id, fromBotId: beBot.id, fromConvKey: getChannelBot(ch.id, beBot.id)!.convKey, targetBotId: feBot.id,
  };
  const target = { channelId: ch.id, userId: alice.id, targetBotIds: [feBot.id] };
  const replies = () => listChannelMessages(ch.id).filter(m => m.authorKind === "bot" && m.status === "completed");
  const origins = () => send.mock.calls.map(call => call.arguments[2].channel);

  const assigned = await executeChannelAssign({ ...peer, task: "检查日志", wait: true });
  const reply = await executeChannelReply({ ...peer, text: "确认原因" });
  const forwarded = await executeSendToChannel({ ...target, text: "汇总数据", wait: true });
  assert.deepEqual(replies().map(m => m.text), [assigned.text, reply.answer, forwarded.results?.[0]?.text]);
  assert.deepEqual(origins(), ["bot-delegate", "bot-delegate", "bot-delegate"]);
  assert.deepEqual(mirrored, []);

  // 同一成员按顺序处理，等待最后的定时任务即可检查前面异步轮次的镜像。
  await executeChannelTransfer({ ...peer, task: "接手" });
  await executeChannelAssign({ ...peer, task: "独立跟进", wait: false });
  await executeSendToChannel({ ...target, text: "另行处理", wait: false });
  await sendChannelMessage({ ...target, text: "普通消息" });
  await fireChannelScheduledTask({ channelId: ch.id, botId: feBot.id, taskTitle: "巡检", promptText: "检查", smart: false });
  assert.deepEqual(origins().slice(3), ["web", "web", "web", "web", "web"]);
  assert.equal(replies().length, 8);
  assert.deepEqual(mirrored, replies().slice(3).map(m => m.id));
});

test("群组内多 Bot 协作（assign / transfer / reply 上限保护）、send_to_channel 与定时任务", async () => {
  const ch = createBotChannel(
    alice.id,
    {
      name: "协作验证群组",
      cwd: projDir,
      botIds: [feBot.id, beBot.id],
      leadBotId: beBot.id,
    },
    ["claude"],
  );
  const beCb = getChannelBot(ch.id, beBot.id)!;

  // 1. channel_assign（同步等待返回结果，并在群组中公开记录）
  const assigned = await executeChannelAssign({
    channelId: ch.id,
    fromBotId: beBot.id,
    fromConvKey: beCb.convKey,
    targetBotId: feBot.id,
    task: "实现群组卡片组件",
    expectedResult: "返回组件路径",
    resources: [`workspace:${projDir}`],
    wait: true,
  });
  assert.equal(assigned.ok, true);
  assert.match(assigned.text, /已收到并处理/);

  // 2. 禁止派单给自己
  await assert.rejects(
    () => executeChannelAssign({ channelId: ch.id, fromBotId: beBot.id, fromConvKey: beCb.convKey, targetBotId: beBot.id, task: "self" }),
    /不能将子任务分配给自己/,
  );

  // 3. channel_transfer（异步转交）
  const transferred = await executeChannelTransfer({
    channelId: ch.id,
    fromBotId: beBot.id,
    fromConvKey: beCb.convKey,
    targetBotId: feBot.id,
    task: "接手排查样式问题",
  });
  assert.ok(transferred.taskId.startsWith("ctask_"));
  await new Promise((r) => setTimeout(r, 60));

  // 4. channel_reply（同一根请求上限 2 次，第 3 次被拒绝防死循环）
  const r1 = await executeChannelReply({
    channelId: ch.id,
    fromBotId: beBot.id,
    fromConvKey: beCb.convKey,
    targetBotId: feBot.id,
    text: "接口字段名确认是 channelId 吗？",
  });
  assert.equal(r1.ok, true);
  const r2 = await executeChannelReply({
    channelId: ch.id,
    fromBotId: beBot.id,
    fromConvKey: beCb.convKey,
    targetBotId: feBot.id,
    text: "再确认一下分页参数名",
  });
  assert.equal(r2.ok, true);
  await assert.rejects(
    () =>
      executeChannelReply({
        channelId: ch.id,
        fromBotId: beBot.id,
        fromConvKey: beCb.convKey,
        targetBotId: feBot.id,
        text: "第三次追问应该被拦截",
      }),
    /上限/,
  );

  // 5. send_to_channel（从私聊 Bot 把任务投递进群组并等待结果）
  const forwarded = await executeSendToChannel({
    userId: alice.id,
    fromBotName: "私人助理",
    channelId: ch.id,
    text: "请统计本周代码提交情况",
    wait: true,
  });
  assert.equal(forwarded.channelName, "协作验证群组");
  assert.equal(forwarded.results?.length, 1);
  assert.equal(forwarded.results?.[0]?.ok, true);

  // 6. 群组定时任务执行
  const taskRes = await fireChannelScheduledTask({
    channelId: ch.id,
    taskTitle: "每日巡检",
    promptText: "检查仓库状态",
    smart: true,
  });
  assert.equal(taskRes.ok, true);
  assert.equal(taskRes.status, "notified");

  // 7. 删除某个 Bot 时自动从群组移除并重选负责人
  const tempBot = createBot(alice.id, { expertId: "claude", name: "临时测试Bot" }, ["claude"]);
  addBotToChannel(alice.id, ch.id, tempBot.id, "", ["claude"]);
  updateChannelBot(alice.id, ch.id, tempBot.id, { isLead: true });
  assert.equal(getBotChannel(ch.id)?.leadBotId, tempBot.id);
  deleteBot(alice.id, tempBot.id);
  assert.equal(getChannelBot(ch.id, tempBot.id), undefined);
  assert.notEqual(getBotChannel(ch.id)?.leadBotId, tempBot.id);

  deleteBotChannel(alice.id, ch.id);
});

test("群组运行被中断或底层会话空闲时，自动结束流式状态并清除忙碌标记", () => {
  const ch = createBotChannel(
    alice.id,
    {
      name: "忙碌状态收尾测试",
      cwd: projDir,
      botIds: [feBot.id],
      leadBotId: feBot.id,
    },
    ["claude"],
  );
  const feCb = getChannelBot(ch.id, feBot.id)!;

  // 1. 收到 turn_start 后进入 busy，随后收到 notice(interrupted) 应立即结束为 cancelled
  hub.emitEvent(feCb.convKey, { type: "turn_start" });
  assert.deepEqual(channelBusyBotIds(ch.id), [feBot.id]);
  hub.emitEvent(feCb.convKey, { type: "notice", text: "已中断。", interrupted: true });
  assert.deepEqual(channelBusyBotIds(ch.id), []);
  assert.equal(listChannelMessages(ch.id).at(-1)?.status, "cancelled");

  // 2. 收到 turn_start 后进入 busy，随后底层直接发 state(busy: false) 也应兜底收尾
  hub.emitEvent(feCb.convKey, { type: "turn_start" });
  assert.deepEqual(channelBusyBotIds(ch.id), [feBot.id]);
  hub.emitEvent(feCb.convKey, { type: "state", busy: false });
  assert.deepEqual(channelBusyBotIds(ch.id), []);
  assert.equal(listChannelMessages(ch.id).at(-1)?.status, "error");

  deleteBotChannel(alice.id, ch.id);
});

test("无目录锁的群组连发消息按 Bot 串行排队不串流，支持打断并发送（插队）、撤销排队与停止取消", async () => {
  // 故意不配 cwd，验证即使没有 workspace 锁，同一 Bot 连发也会按 convKey 严格串行排队
  const ch = createBotChannel(
    alice.id,
    {
      name: "无目录排队与插队群组",
      botIds: [feBot.id],
      leadBotId: feBot.id,
    },
    ["claude"],
  );

  const waitUntil = async (fn: () => boolean, timeoutMs = 3000) => {
    const start = Date.now();
    while (!fn()) {
      if (Date.now() - start > timeoutMs) throw new Error("等待条件超时");
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  holdDriver = true;
  heldTurns.length = 0;
  try {
    // 1. 连发两条消息：第一条立即执行，第二条进入 queued（不提前覆盖第一条，不产生 error）
    const m1 = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "第一条任务" });
    assert.equal(m1.userMessage.status, "completed");
    await waitUntil(() => heldTurns.length === 1);

    const m2 = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "第二条排队" });
    assert.equal(m2.userMessage.status, "queued");
    assert.deepEqual(channelBusyBotIds(ch.id), [feBot.id]);
    assert.equal(listChannelMessages(ch.id).filter((m) => m.status === "error").length, 0, "连发绝不把前一条标为被覆盖错误");

    // 放行第一条后，第二条自动出队转为 completed 并完成
    holdDriver = false;
    heldTurns.shift()!.finish();
    await waitUntil(() => {
      const msgs = listChannelMessages(ch.id);
      const u2 = msgs.find((m) => m.id === m2.userMessage.id);
      const b2 = msgs.find((m) => m.authorKind === "bot" && m.replyToId === m2.userMessage.id);
      return u2?.status === "completed" && b2?.status === "completed";
    });
    assert.equal(listChannelMessages(ch.id).filter((m) => m.status === "error").length, 0);

    // 2. 插队（打断并发送）与撤销排队：挂起 A，依次排队 B、C、D；撤销 D，插队 C -> A 被中止，C 先于 B 执行，B 紧随其后
    holdDriver = true;
    heldTurns.length = 0;
    const msgA = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "任务A" });
    await waitUntil(() => heldTurns.length === 1);
    const msgB = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "任务B" });
    const msgC = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "任务C插队" });
    const msgD = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "任务D撤销" });
    assert.equal(msgB.userMessage.status, "queued");
    assert.equal(msgC.userMessage.status, "queued");
    assert.equal(msgD.userMessage.status, "queued");

    // 撤销 D：删除消息并返回原文草稿
    const draftD = cancelQueuedChannelMessage(alice.id, ch.id, msgD.userMessage.id);
    assert.equal(draftD.text, "任务D撤销");
    assert.equal(listChannelMessages(ch.id).some((m) => m.id === msgD.userMessage.id), false);

    // 插队 C：打断 A，立即执行 C，B 随后接着执行
    holdDriver = false;
    const blocker = listChannelMessages(ch.id).find(m => m.replyToId === msgA.userMessage.id)!;
    const jumped = await jumpChannelMessage(alice.id, ch.id, msgC.userMessage.id, undefined, [blocker.id]);
    assert.equal(jumped.jumped, true);

    await waitUntil(() => {
      const msgs = listChannelMessages(ch.id);
      const bC = msgs.find((m) => m.authorKind === "bot" && m.replyToId === msgC.userMessage.id);
      const bB = msgs.find((m) => m.authorKind === "bot" && m.replyToId === msgB.userMessage.id);
      return bC?.status === "completed" && bB?.status === "completed";
    });

    const finalMsgs = listChannelMessages(ch.id);
    const botA = finalMsgs.find((m) => m.authorKind === "bot" && m.replyToId === msgA.userMessage.id);
    const botC = finalMsgs.find((m) => m.authorKind === "bot" && m.replyToId === msgC.userMessage.id);
    const botB = finalMsgs.find((m) => m.authorKind === "bot" && m.replyToId === msgB.userMessage.id);
    assert.equal(botA?.status, "cancelled", "被打断的任务 A 应标记为 cancelled");
    assert.ok(botC && botB && botC.seq < botB.seq, "插队的任务 C 必须先于仍在排队的任务 B 执行");

    // 3. 手动停止：正在跑的标为 cancelled，排队中的用户消息也标为 cancelled（没有发出）
    holdDriver = true;
    heldTurns.length = 0;
    await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "准备被停" });
    await waitUntil(() => heldTurns.length === 1);
    const queuedDropped = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "没来得及发" });
    assert.equal(queuedDropped.userMessage.status, "queued");
    stopChannelRuns(alice.id, ch.id);
    const afterStop = listChannelMessages(ch.id).find((m) => m.id === queuedDropped.userMessage.id);
    assert.equal(afterStop?.status, "cancelled");
    assert.deepEqual(channelBusyBotIds(ch.id), []);
  } finally {
    holdDriver = false;
    heldTurns.length = 0;
    deleteBotChannel(alice.id, ch.id);
    stopBotChannelOrchestrator();
  }
});


async function withHeldChannel(cwd: string | undefined, body: (id: string) => Promise<void>) {
  startBotChannelOrchestrator();
  const ch = createBotChannel(alice.id, {
    name: "调度回归", botIds: [feBot.id, beBot.id], leadBotId: feBot.id, cwd,
  }, ["claude"]);
  addChannelUser(alice.id, ch.id, bob.id);
  holdDriver = true;
  heldTurns.length = 0;
  try {
    await body(ch.id);
  } finally {
    stopChannelRuns(alice.id, ch.id, undefined, true);
    holdDriver = false;
    heldTurns.length = 0;
    deleteBotChannel(alice.id, ch.id);
    stopBotChannelOrchestrator();
  }
}

async function waitForTurns(n: number) {
  const deadline = Date.now() + 5000;
  while (heldTurns.length < n && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.equal(heldTurns.length, n);
}

test("单人群组变为多人时撤销会话授权，移除成员后旧卡不能扩大范围", async () => {
  const { interactions } = await import("../src/core/interactions.js");
  await withHeldChannel(projDir, async channelId => {
    removeChannelUser(alice.id, channelId, bob.id);
    const key = getChannelBot(channelId, feBot.id)!.convKey;
    await sendChannelMessage({ channelId, userId: alice.id, text: "检查目录" });
    await waitForTurns(1);
    const ask = () => interactions.create(key, { kind: "approval", title: "运行命令",
      detail: "ls", scopedApproval: true, allowSession: true }, 10000, 42);
    const card = () => interactions.listPending(key)[0]!;
    const first = ask();
    assert.ok(interactions.decide(card().id, "allow-session", "甲", alice.id));
    assert.equal((await first).settlement, "allow-once");
    assert.equal((await ask()).settlement, "allow-once");
    addChannelUser(alice.id, channelId, bob.id);
    const again = ask();
    assert.ok(interactions.decide(card().id, "deny", "甲"));
    assert.equal((await again).settlement, "deny");
    heldTurns.at(-1)!.finish();
    await sendChannelMessage({ channelId, userId: bob.id, text: "检查目录" });
    await waitForTurns(2);
    const pending = ask();
    const id = card().id;
    removeChannelUser(alice.id, channelId, bob.id);
    assert.equal(interactions.decide(id, "allow-task", "乙", bob.id), undefined);
    assert.equal(interactions.decide(id, "allow-actor-session", "乙", bob.id), undefined);
    assert.equal(interactions.decide(id, "allow-always", "乙", bob.id), undefined);
    interactions.cancelAll(key, "已移除");
    assert.equal((await pending).settlement, "cancelled");
  });
});

test("多人群组授权隔离发起人、任务、引擎和高风险操作，重置后重新询问", async () => {
  const { interactions } = await import("../src/core/interactions.js");
  await withHeldChannel(projDir, async channelId => {
    const key = getChannelBot(channelId, feBot.id)!.convKey;
    const run = async (userId: string, externalActorId?: string) => {
      const n = heldTurns.length;
      await sendChannelMessage({ channelId, userId, externalActorId, text: "检查目录" });
      await waitForTurns(n + 1);
    };
    const ask = (detail = "ls", owner = 17, scopedApproval = true) => interactions.create(key,
      { kind: "approval", title: "运行命令", detail, scopedApproval, alwaysLabel: "总是允许" }, 10000, owner);
    const pending = () => interactions.listPending(key);
    await run(alice.id);
    const first = ask(), parallel = ask(), risk = ask("git push"), forced = ask("MCP", 17, false);
    const card = pending()[0]!;
    assert.ok(card.spec.kind === "approval" && card.spec.allowTask && card.spec.allowActorSession && !card.spec.allowSession && !card.spec.alwaysLabel);
    assert.equal(interactions.decide(card.id, "allow-task", "乙", bob.id), undefined);
    assert.ok(interactions.decide(card.id, "allow-task", "甲", alice.id));
    for (const p of [first, parallel, ask()]) assert.equal((await p).settlement, "allow-once");
    assert.equal(pending().length, 2);
    for (const ix of pending()) {
      assert.equal(interactions.decide(ix.id, "allow-actor-session", "甲", alice.id), undefined);
      assert.ok(interactions.decide(ix.id, "deny", "甲"));
    }
    assert.equal((await risk).settlement, "deny");
    assert.equal((await forced).settlement, "deny");
    heldTurns.at(-1)!.finish();
    await run(alice.id);
    const again = ask();
    assert.ok(interactions.decide(pending()[0]!.id, "allow-actor-session", "甲", alice.id));
    assert.equal((await again).settlement, "allow-once");
    heldTurns.at(-1)!.finish();
    await run(bob.id);
    const other = ask();
    assert.ok(interactions.decide(pending()[0]!.id, "deny", "乙"));
    assert.equal((await other).settlement, "deny");
    heldTurns.at(-1)!.finish();
    await run(alice.id);
    assert.equal((await ask()).settlement, "allow-once");
    const changed = ask("ls", 18);
    assert.ok(interactions.decide(pending()[0]!.id, "deny", "甲"));
    assert.equal((await changed).settlement, "deny");
    heldTurns.at(-1)!.finish();
    resetChannelContext(alice.id, channelId);
    await run(alice.id);
    const fresh = ask();
    assert.ok(interactions.decide(pending()[0]!.id, "deny", "甲"));
    assert.equal((await fresh).settlement, "deny");
    heldTurns.at(-1)!.finish();
    updateBotChannel(alice.id, channelId, { feishuChatId: "oc_scope" });
    await run(alice.id, "fs:anonymous");
    const external = ask();
    const ix = pending()[0]!;
    assert.ok(ix.spec.kind === "approval" && ix.spec.allowTask && !ix.spec.allowActorSession);
    assert.equal(interactions.decide(ix.id, "allow-actor-session", "甲", alice.id), undefined);
    assert.ok(interactions.decide(ix.id, "allow-task", "甲", alice.id));
    assert.equal((await external).settlement, "allow-once");
    assert.equal((await ask()).settlement, "allow-once");
  });
});

test("跨用户、跨 Bot 的目录锁不能被插队或停止绕过，单项撤销保留原消息与其他目标", async () => {
  await withHeldChannel(projDir, async channelId => {
    const a = await sendChannelMessage({ channelId, userId: alice.id, text: "A" });
    await waitForTurns(1);
    const b = await sendChannelMessage({ channelId, userId: bob.id, text: "B", targetBotIds: [beBot.id, feBot.id] });
    const schedule = channelSchedule(channelId);
    assert.equal(schedule.filter(t => t.state === "queued").length, 2);
    assert.ok(schedule.some(t => "reason" in t && t.reason.includes("共享目录") && !t.mayJump));
    await assert.rejects(jumpChannelMessage(bob.id, channelId, b.userMessage.id), /不能打断/);
    await assert.rejects(jumpChannelMessage(alice.id, channelId, b.userMessage.id), /自己/);
    await assert.rejects(stopChannelTask(bob.id, channelId, a.taskIds[0]!), /自己/);
    assert.throws(() => stopChannelRuns(bob.id, channelId, undefined, true), /创建者/);
    assert.throws(() => cancelQueuedChannelMessage(alice.id, channelId, b.userMessage.id), /自己/);
    cancelQueuedChannelMessage(bob.id, channelId, b.userMessage.id, b.taskIds[0]);
    assert.equal(channelSchedule(channelId).length, 2);
    assert.ok(listChannelMessages(channelId).some(m => m.id === b.userMessage.id));
    stopChannelRuns(bob.id, channelId);
    assert.equal(heldTurns[0]!.interrupted, false);
    assert.deepEqual(channelBusyBotIds(channelId), [feBot.id]);
  });
});

test("B 的上下文不会提前读取排队的 C，单任务停止保留后续队列", async () => {
  await withHeldChannel(undefined, async channelId => {
    const post = (text: string) => sendChannelMessage({ channelId, userId: alice.id, text });
    const a = await post("A");
    await waitForTurns(1);
    await post("B");
    await post("future-C-only");
    await stopChannelTask(alice.id, channelId, a.taskIds[0]!);
    await waitForTurns(2);
    assert.ok(!heldTurns[1]!.input.includes("future-C-only"));
    heldTurns[1]!.finish();
    await waitForTurns(3);
    assert.match(heldTurns[2]!.input, /future-C-only/);
  });
});

test("同一 Bot 跨话题并行，回复沿用话题，主会话不注入话题内容，删除群组清理话题", async () => {
  let key = "";
  await withHeldChannel(undefined, async channelId => {
    const post = (text: string) => sendChannelMessage({ channelId, userId: alice.id, text });
    await post("main-only");
    await waitForTurns(1);
    const topic = await sendChannelMessage({ channelId, userId: bob.id, text: "topic-only", mode: "topic" });
    await waitForTurns(2);
    assert.ok(!heldTurns[1]!.input.includes("main-only"));
    const reply = listChannelMessages(channelId).find(m => m.replyToId === topic.userMessage.id)!;
    key = reply.convKey!;
    assert.ok(key.endsWith(":topic:" + topic.userMessage.topicId));
    const follow = await sendChannelMessage({ channelId, userId: bob.id, text: "continue-topic", replyToId: reply.id });
    assert.equal(follow.userMessage.status, "queued");
    assert.equal(follow.userMessage.topicId, topic.userMessage.topicId);
    heldTurns[1]!.finish();
    await waitForTurns(3);
    assert.match(heldTurns[2]!.input, /continue-topic/);
    assert.equal(listChannelMessages(channelId).find(m => m.replyToId === follow.userMessage.id)?.convKey, key);
    heldTurns[0]!.finish();
    await post("next-main");
    await waitForTurns(4);
    assert.doesNotMatch(heldTurns[3]!.input, /topic-only|continue-topic/);
  });
  assert.ok(key && !getConversation(key));
});

test("只读话题并行，写操作等待所有读者，后续读者不越过排队写任务", async () => {
  await withHeldChannel(projDir, async channelId => {
    const read = () => sendChannelMessage({ channelId, userId: bob.id, text: "查看目录", mode: "read" });
    await read();
    await read();
    await waitForTurns(2);
    assert.equal(readonlySessions.at(-1)?.access, "read");
    assert.equal(readonlySessions.at(-1)?.tasks, undefined);
    const write = await sendChannelMessage({ channelId, userId: alice.id, text: "写文件" });
    assert.equal(write.userMessage.status, "queued");
    assert.equal((await read()).userMessage.status, "queued");
    heldTurns[0]!.finish();
    assert.equal(channelSchedule(channelId).filter(x => x.state === "queued").length, 2);
    heldTurns[1]!.finish();
    await waitForTurns(3);
    assert.match(heldTurns[2]!.input, /写文件/);
    heldTurns[2]!.finish();
    await waitForTurns(4);
  });
});

test("无工具问答可在同目录写入时执行，且不会读到主会话内容", async () => {
  await withHeldChannel(projDir, async channelId => {
    await sendChannelMessage({ channelId, userId: alice.id, text: "draft-main" });
    await waitForTurns(1);
    await sendChannelMessage({ channelId, userId: bob.id, text: "单独聊", mode: "ask" });
    await waitForTurns(2);
    assert.equal(readonlySessions.at(-1)?.access, "web");
    assert.doesNotMatch(heldTurns[1]!.input, /draft-main/);
    assert.equal(channelSchedule(channelId).filter(t => t.state === "running").length, 2);
  });
});

test("无工具问答与只读话题跳过 Git 快照，不记录其他任务的文件", async () => {
  const { execFileSync } = await import("node:child_process");
  const { finishTurnSnapshot } = await import("../src/core/turn-changes.js");
  const dir = fs.mkdtempSync(path.join(wsRoot, "snapshot-"));
  execFileSync("git", ["init", "--quiet", dir]);
  await withHeldChannel(dir, async channelId => {
    for (const mode of ["read", "ask"] as const) {
      const msg = await sendChannelMessage({ channelId, userId: alice.id, text: "只读", mode });
      await waitForTurns(mode === "read" ? 1 : 2);
      const key = listChannelMessages(channelId).find(m => m.replyToId === msg.userMessage.id)!.convKey!;
      fs.writeFileSync(path.join(dir, "writer-" + mode), "其他任务");
      assert.equal(hub.busyInRepo(null, dir), false);
      assert.equal(await finishTurnSnapshot(key, dir, () => true), null);
      heldTurns.at(-1)!.finish();
    }
  });
});

test("多目标部分执行时撤销等待项不会撤掉已执行目标的消息", async () => {
  await withHeldChannel(undefined, async channelId => {
    await sendChannelMessage({ channelId, userId: alice.id, text: "A" });
    await waitForTurns(1);
    const b = await sendChannelMessage({ channelId, userId: bob.id, text: "B", targetBotIds: [feBot.id, beBot.id] });
    await waitForTurns(2);
    const status = () => channelSchedule(channelId).filter(t => t.messageId === b.userMessage.id);
    assert.deepEqual(status().map(t => t.state).sort(), ["queued", "running"]);
    cancelQueuedChannelMessage(bob.id, channelId, b.userMessage.id, b.taskIds[0]);
    assert.deepEqual(status().map(t => t.state), ["running"]);
    assert.ok(listChannelMessages(channelId).some(m => m.id === b.userMessage.id));
  });
});

test("同一 Bot 最多同时执行四个独立话题，释放后自动开始下一项", async () => {
  await withHeldChannel(undefined, async channelId => {
    for (let i = 1; i <= 5; i++) {
      await sendChannelMessage({ channelId, userId: alice.id, text: "task-" + i, mode: "topic" });
    }
    await waitForTurns(4);
    assert.ok(channelSchedule(channelId).some(t => "reason" in t && t.reason.includes("并发名额")));
    heldTurns[1]!.finish();
    await waitForTurns(5);
    assert.match(heldTurns[4]!.input, /task-5/);
  });
});

test("中断 RPC 返回后等待 Codex 终态，迟到事件和补充不跨用户串轮", { timeout: 12000 }, async t => {
  const { appServer } = await import("../src/agents/codex/app-server.js");
  const { CodexDriver } = await import("../src/agents/codex/driver.js");
  const { CodexSession } = await import("../src/agents/codex/session.js");
  const calls: string[] = [];
  let turn = 0;
  const threadId = "mock-scheduling";
  let rejectInterrupt = true;
  const driver = new CodexDriver();
  let engine!: InstanceType<typeof CodexSession>;
  driver.createSession = (opts, events, host) => (engine = new CodexSession(opts, events, host));
  hub.registerDriver(driver);
  t.mock.method(appServer, "call", async (method: string, params: { expectedTurnId?: string }) => {
    if (method === "turn/interrupt" && rejectInterrupt) throw new Error("模拟中断失败");
    if (method === "config/read") return { config: {} };
    if (method === "thread/start") return { thread: { id: threadId } };
    if (method === "turn/start") return { turn: { id: "turn-" + ++turn } };
    if (method === "turn/steer") {
      calls.push(params.expectedTurnId!);
      return { turnId: params.expectedTurnId };
    }
    return {};
  });
  startBotChannelOrchestrator();
  const bot = createBot(alice.id, { engine: "codex", name: "回归测试" }, ["codex"]);
  const ch = createBotChannel(alice.id, { name: "原轮次绑定", cwd: projDir, botIds: [bot.id] }, ["codex"]);
  addChannelUser(alice.id, ch.id, bob.id);
  const waitTurn = async (n: number) => {
    for (let i = 0; i < 250 && turn < n; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(turn, n);
    engine.handleNotification("turn/started", { threadId, turn: { id: "turn-" + n } });
  };
  const end = (n: number) => engine.handleNotification("turn/completed", {
    threadId, turn: { id: "turn-" + n, status: n === 1 ? "interrupted" : "completed" },
  });
  try {
    const a = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "A" });
    await waitTurn(1);
    const b = await sendChannelMessage({ channelId: ch.id, userId: bob.id, text: "B" });
    await assert.rejects(stopChannelTask(alice.id, ch.id, a.taskIds[0]!), /模拟中断失败/);
    assert.equal(getChannelTask(b.taskIds[0]!)?.state, "queued");
    rejectInterrupt = false;
    await stopChannelTask(alice.id, ch.id, a.taskIds[0]!);
    assert.equal(getChannelTask(b.taskIds[0]!)?.state, "queued");
    await assert.rejects(steerChannelTask(bob.id, ch.id, b.taskIds[0]!, "过早的补充"));
    end(1);
    await waitTurn(2);
    end(1);
    assert.equal(getChannelTask(a.taskIds[0]!)?.state, "cancelled");
    assert.equal(getChannelTask(b.taskIds[0]!)?.state, "running");
    const { interactions } = await import("../src/core/interactions.js");
    const { canHandleInteraction } = await import("../src/core/bot-channel-orchestrator.js");
    const key = getChannelBot(ch.id, bot.id)!.convKey;
    assert.deepEqual(await engine.handleServerRequest("item/commandExecution/requestApproval",
      { threadId, turnId: "turn-1", command: "ls" }), { decision: "decline" });
    assert.equal(interactions.listPending(key).length, 0);
    const command = (n: number) => engine.handleServerRequest("item/commandExecution/requestApproval",
      { threadId, turnId: "turn-" + n, command: "git status" });
    const permission = command(2);
    const approval = interactions.listPending(key)[0]!;
    assert.ok(approval.spec.kind === "approval" && approval.spec.allowActorSession);
    assert.ok(interactions.decide(approval.id, "allow-actor-session", "乙", bob.id));
    assert.deepEqual(await permission, { decision: "accept" });
    assert.deepEqual(await command(2), { decision: "accept" });
    await steerChannelTask(bob.id, ch.id, b.taskIds[0]!, "补充 B");
    assert.deepEqual(calls, ["turn-2"]);
    for (const n of [2, 3]) {
      engine.handleNotification("item/completed", { threadId, turnId: "turn-" + n, item: {
        type: "agentMessage", id: "q" + n, text: "确认？", delivery: "async",
        questions: [{ title: "确认？", options: ["是", "否"] }],
      } });
      const card = interactions.listPending(key)[0]!;
      assert.ok(card.spec.detached);
      if (n === 2) end(n);
      assert.ok(canHandleInteraction(bob.id, card));
      assert.ok(!canHandleInteraction(alice.id, card));
      assert.ok(interactions.answerWithText(card.id, "同意", "测试"));
      await new Promise(r => setImmediate(r));
      if (n === 3) {
        assert.equal(turn, 3);
        assert.ok(channelSchedule(ch.id).some(s => s.state === "queued" && s.actorId === bob.id));
        end(n);
      }
      await waitTurn(n + 1);
      assert.ok(channelSchedule(ch.id).some(s => s.state === "running" && s.actorId === bob.id));
    }
    engine.handleNotification("item/completed", { threadId, turnId: "turn-4", item: {
      type: "agentMessage", id: "q4", text: "确认？", delivery: "async",
      questions: [{ title: "确认？", options: ["是", "否"] }],
    } });
    const pending = interactions.listPending(key)[0]!;
    const other = await sendChannelMessage({ channelId: ch.id, userId: alice.id, text: "甲的任务" });
    end(4);
    await waitTurn(5);
    const aliceApproval = command(5);
    const aliceCard = interactions.listPending(key).find(ix => ix.spec.kind === "approval")!;
    assert.ok(canHandleInteraction(alice.id, aliceCard));
    assert.ok(interactions.decide(aliceCard.id, "deny", "甲"));
    assert.deepEqual(await aliceApproval, { decision: "decline" });
    assert.ok(interactions.isPending(pending.id));
    assert.ok(!canHandleInteraction(alice.id, pending));
    assert.ok(canHandleInteraction(bob.id, pending));
    assert.ok(interactions.answerWithText(pending.id, "乙的回答", "测试"));
    await new Promise(r => setImmediate(r));
    assert.equal(getChannelTask(other.taskIds[0]!)?.state, "running");
    assert.ok(channelSchedule(ch.id).some(s => s.actorId === bob.id && s.state === "queued"));
    end(5);
    await waitTurn(6);
    assert.deepEqual(await command(6), { decision: "accept" });
    assert.ok(channelSchedule(ch.id).some(s => s.actorId === bob.id && s.state === "running"));
    end(6);
    assert.equal(getChannelTask(b.taskIds[0]!)?.state, "completed");
  } finally {
    deleteBotChannel(alice.id, ch.id);
    stopBotChannelOrchestrator();
  }
});

function delegate(channelId: string, task: string, targetBotId = beBot.id, dependsOn: string[] = []) {
  return executeChannelAssign({ channelId, fromBotId: feBot.id, fromConvKey: getChannelBot(channelId, feBot.id)!.convKey,
    targetBotId, task, dependsOn });
}

const reviewBot = createBot(alice.id, { expertId: "claude", name: "复审专家", soul: "审核" }, ["claude"]);

test("委托立即返回，释放目录后再开发，审核收到前置结果，原消息仅汇总一次", async t => {
  await withHeldChannel(projDir, async channelId => {
    addBotToChannel(alice.id, channelId, reviewBot.id, "", ["claude"]);
    const mirrored: string[] = [];
    t.after(registerChannelMirror((ch, m) => { if (ch.id === channelId) mirrored.push(m.id); }));
    const root = await sendChannelMessage({ channelId, userId: alice.id, text: "开发及审核" });
    await waitForTurns(1);
    const parent = () => listChannelMessages(channelId).find(m => m.taskId === root.taskIds[0])!;
    const id = parent().id;
    const dev = await delegate(channelId, "开发");
    assert.equal(dev.waited, false);
    await assert.rejects(delegate(channelId, "错误依赖", reviewBot.id, ["unknown"]), /同一轮/);
    const review = await delegate(channelId, "审核", reviewBot.id, [dev.taskId]);
    assert.equal(getChannelTask(dev.taskId)?.state, "queued");
    assert.equal(getChannelTask(review.taskId)?.state, "queued");
    heldTurns[0]!.finish();
    await waitForTurns(2);
    assert.equal(getChannelTask(root.taskIds[0]!)?.state, "waiting");
    assert.equal(parent().status, "waiting");
    assert.equal(channelSchedule(channelId)[0]?.state, "waiting");
    assert.equal(getChannelTask(review.taskId)?.state, "queued");
    assert.equal(getChannelTask(dev.taskId)?.state, "running");
    assert.deepEqual(mirrored, []);
    heldTurns[1]!.finish();
    await waitForTurns(3);
    assert.ok(heldTurns[2]!.input.includes(dev.taskId));
    assert.ok(heldTurns[2]!.input.includes(getChannelTask(dev.taskId)!.resultText!.slice(0, 6)));
    assert.equal(parent().status, "waiting");
    heldTurns[2]!.finish();
    botChannelEvents.emit("changed", [], channelId);
    botChannelEvents.emit("changed", [], channelId);
    await waitForTurns(4);
    assert.ok(heldTurns[3]!.input.includes(review.taskId));
    assert.equal(parent().status, "streaming");
    assert.deepEqual(mirrored, []);
    heldTurns[3]!.finish();
    assert.equal(parent().status, "completed");
    assert.deepEqual(mirrored, [id]);
    assert.equal(getChannelTask(root.taskIds[0]!)?.state, "completed");
  });
});

test("无目录冲突的两项委托可并行，用户新消息等待原会话汇总", async () => {
  await withHeldChannel(undefined, async channelId => {
    addBotToChannel(alice.id, channelId, reviewBot.id, "", ["claude"]);
    const first = await sendChannelMessage({ channelId, userId: alice.id, text: "并行检查" });
    await waitForTurns(1);
    const next = await sendChannelMessage({ channelId, userId: bob.id, text: "其他需求" });
    const a = await delegate(channelId, "检查 A");
    const b = await delegate(channelId, "检查 B", reviewBot.id);
    await waitForTurns(3);
    assert.equal(getChannelTask(a.taskId)?.state, "running");
    assert.equal(getChannelTask(b.taskId)?.state, "running");
    heldTurns[0]!.finish();
    heldTurns[1]!.finish();
    heldTurns[2]!.finish();
    await waitForTurns(4);
    assert.equal(getChannelTask(first.taskIds[0]!)?.state, "running");
    assert.equal(getChannelTask(next.taskIds[0]!)?.state, "queued");
    assert.ok(heldTurns[3]!.input.includes(a.taskId) && heldTurns[3]!.input.includes(b.taskId));
    heldTurns[3]!.finish();
    await waitForTurns(5);
    assert.match(heldTurns[4]!.input, /其他需求/);
    heldTurns[4]!.finish();
    assert.deepEqual(channelBusyBotIds(channelId), []);
  });
});

test("依赖失败跳过审核，负责人收到原因并可继续派发下一轮", async () => {
  await withHeldChannel(undefined, async channelId => {
    addBotToChannel(alice.id, channelId, reviewBot.id, "", ["claude"]);
    await sendChannelMessage({ channelId, userId: alice.id, text: "处理" });
    await waitForTurns(1);
    const dev = await delegate(channelId, "开发");
    const review = await delegate(channelId, "审核", reviewBot.id, [dev.taskId]);
    await waitForTurns(2);
    await stopChannelTask(alice.id, channelId, dev.taskId);
    assert.equal(getChannelTask(review.taskId)?.state, "cancelled");
    heldTurns[0]!.finish();
    await waitForTurns(3);
    assert.match(heldTurns[2]!.input, /前置任务未成功/);
    await assert.rejects(delegate(channelId, "跨轮引用", reviewBot.id, [dev.taskId]), /同一轮/);
    const retry = await delegate(channelId, "修复");
    await waitForTurns(4);
    heldTurns[3]!.finish();
    assert.equal(getChannelTask(retry.taskId)?.state, "completed");
    heldTurns[2]!.finish();
    await waitForTurns(5);
    assert.ok(heldTurns[4]!.input.includes(retry.taskId));
    heldTurns[4]!.finish();
  });
});

test("停止等待中的主任务会联动取消必要委托，不允许他人停止，不重复唤醒", async () => {
  await withHeldChannel(projDir, async channelId => {
    const root = await sendChannelMessage({ channelId, userId: alice.id, text: "处理" });
    await waitForTurns(1);
    const dev = await delegate(channelId, "开发");
    const review = await delegate(channelId, "审核", beBot.id, [dev.taskId]);
    heldTurns[0]!.finish();
    await waitForTurns(2);
    await assert.rejects(stopChannelTask(bob.id, channelId, root.taskIds[0]!), /自己/);
    await stopChannelTask(alice.id, channelId, root.taskIds[0]!);
    await new Promise(r => setTimeout(r, 25));
    for (const id of [root.taskIds[0]!, dev.taskId, review.taskId]) assert.equal(getChannelTask(id)?.state, "cancelled");
    assert.ok(heldTurns[1]!.interrupted);
    assert.equal(heldTurns.length, 2);
    assert.deepEqual(channelBusyBotIds(channelId), []);
  });
});

test("必要委托不可整单转交，中断失败后不能继续派单，重试停止仍有效", async t => {
  await withHeldChannel(projDir, async channelId => {
    addBotToChannel(alice.id, channelId, reviewBot.id, "", ["claude"]);
    const root = await sendChannelMessage({ channelId, userId: alice.id, text: "开发" });
    await waitForTurns(1);
    const dev = await delegate(channelId, "开发");
    heldTurns[0]!.finish();
    await waitForTurns(2);
    const next = { channelId, fromBotId: beBot.id, fromConvKey: getChannelBot(channelId, beBot.id)!.convKey,
      targetBotId: reviewBot.id, task: "代做" };
    await assert.rejects(executeChannelTransfer(next), /不能整单转交/);
    const stop = t.mock.method(hub, "stop", async () => { throw new Error("模拟中断失败"); });
    try {
      await assert.rejects(stopChannelTask(alice.id, channelId, root.taskIds[0]!), /重试停止/);
      assert.equal(getChannelTask(root.taskIds[0]!)?.state, "waiting");
      await assert.rejects(executeChannelAssign(next), /正在停止/);
    } finally { stop.mock.restore(); }
    await stopChannelTask(alice.id, channelId, root.taskIds[0]!);
    assert.equal(getChannelTask(dev.taskId)?.state, "cancelled");
    assert.equal(getChannelTask(root.taskIds[0]!)?.state, "cancelled");
    assert.equal(heldTurns.length, 2);
  });
});

test("派单后负责人仍在推理时停止，立即阻止下级派单，中断失败时保留重试入口", async t => {
  for (const delayed of [false, true]) {
    await withHeldChannel(undefined, async channelId => {
      addBotToChannel(alice.id, channelId, reviewBot.id, "", ["claude"]);
      const root = await sendChannelMessage({ channelId, userId: alice.id, text: "并行开发" });
      const rootId = root.taskIds[0]!;
      await waitForTurns(1);
      const dev = await delegate(channelId, "开发");
      await waitForTurns(2);
      const childKey = getChannelBot(channelId, beBot.id)!.convKey;
      const actual = hub.stop.bind(hub);
      const stop = t.mock.method(hub, "stop", async (key: string) => {
        if (key === childKey) throw new Error("模拟成员停止失败");
        return delayed ? "已请求中断，等待终态" : actual(key);
      });
      try {
        await assert.rejects(stopChannelTask(alice.id, channelId, rootId), /重试停止/);
        await assert.rejects(executeChannelAssign({ channelId, fromBotId: beBot.id, fromConvKey: childKey,
          targetBotId: reviewBot.id, task: "代做" }), /正在停止/);
        if (delayed) heldTurns[0]!.finish();
        assert.equal(getChannelTask(rootId)?.state, "waiting");
        assert.equal(channelSchedule(channelId).find(i => i.taskId === rootId)?.state, "waiting");
      } finally { stop.mock.restore(); }
      await stopChannelTask(alice.id, channelId, rootId);
      assert.equal(getChannelTask(dev.taskId)?.state, "cancelled");
      assert.equal(getChannelTask(rootId)?.state, "cancelled");
      assert.deepEqual(channelBusyBotIds(channelId), []);
      assert.equal(heldTurns.length, 2);
    });
  }
});

test("上级未保存等待点就重启，必要下级不得单独唤醒", async () => {
  await withHeldChannel(undefined, async channelId => {
    addBotToChannel(alice.id, channelId, reviewBot.id, "", ["claude"]);
    const root = await sendChannelMessage({ channelId, userId: alice.id, text: "开发" });
    await waitForTurns(1);
    const dev = await delegate(channelId, "开发");
    await waitForTurns(2);
    await executeChannelAssign({ channelId, fromBotId: beBot.id, fromConvKey: getChannelBot(channelId, beBot.id)!.convKey,
      targetBotId: reviewBot.id, task: "核查" });
    await waitForTurns(3);
    heldTurns[1]!.finish();
    assert.equal(getChannelTask(dev.taskId)?.state, "waiting");
    stopBotChannelOrchestrator();
    // 模拟旧进程关闭，丢弃驱动尚未发出的 turn_start。
    await Promise.all([feBot, reviewBot].map(bot => hub.stop(getChannelBot(channelId, bot.id)!.convKey)));
    startBotChannelOrchestrator();
    await new Promise(r => setImmediate(r));
    assert.equal(getChannelTask(root.taskIds[0]!)?.state, "cancelled");
    assert.equal(getChannelTask(dev.taskId)?.state, "cancelled");
    assert.deepEqual(channelBusyBotIds(channelId), []);
  });
});

test("新对话不会恢复分隔线之前的汇总", async () => {
  await withHeldChannel(projDir, async channelId => {
    const root = await sendChannelMessage({ channelId, userId: alice.id, text: "旧请求" });
    await waitForTurns(1);
    await delegate(channelId, "旧任务");
    heldTurns[0]!.finish();
    await waitForTurns(2);
    resetChannelContext(alice.id, channelId);
    heldTurns[1]!.finish();
    await new Promise(r => setImmediate(r));
    assert.equal(getChannelTask(root.taskIds[0]!)?.state, "cancelled");
    assert.equal(heldTurns.length, 2);
  });
});

test("飞书已绑定用户在等待及汇总中途换群均不镜像到新群", async t => {
  const { createLinkCode, redeemLinkCode, unlink } = await import("../src/core/feishu-links.js");
  const origin = { botId: "fs_join", openId: "ou_join", chatId: "oc_original" };
  redeemLinkCode(createLinkCode(alice.id).code, origin.botId, origin.openId);
  t.after(() => { unlink(origin.botId, origin.openId); });
  for (const late of [false, true]) {
    await withHeldChannel(projDir, async channelId => {
      const sent: string[] = [];
      t.after(registerChannelMirror((ch, m) => { if (ch.id === channelId) sent.push(m.id); }));
      updateBotChannel(alice.id, channelId, { feishuChatId: origin.chatId, feishuBotId: origin.botId });
      const root = await sendChannelMessage({ channelId, userId: alice.id, text: "核对", feishuOrigin: origin });
      await waitForTurns(1);
      await delegate(channelId, "开发");
      heldTurns[0]!.finish();
      await waitForTurns(2);
      if (late) {
        heldTurns[1]!.finish();
        await waitForTurns(3);
      }
      updateBotChannel(alice.id, channelId, { feishuChatId: "oc_new" });
      heldTurns[late ? 2 : 1]!.finish();
      await new Promise(r => setImmediate(r));
      if (!late) assert.equal(getChannelTask(root.taskIds[0]!)?.state, "cancelled");
      assert.deepEqual(sent, []);
    });
  }
});

test("长时间开发不会因派发计时被中止，重启恢复等待中的负责人且不重跑未确认的操作", async t => {
  await withHeldChannel(projDir, async channelId => {
    const root = await sendChannelMessage({ channelId, userId: alice.id, text: "处理" });
    await waitForTurns(1);
    const dev = await delegate(channelId, "开发");
    heldTurns[0]!.finish();
    await waitForTurns(2);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      t.mock.timers.tick(3 * 60 * 60_000);
      assert.equal(getChannelTask(dev.taskId)?.state, "running");
      assert.equal(heldTurns[1]!.interrupted, false);
    } finally { t.mock.timers.reset(); }
    stopBotChannelOrchestrator();
    assert.equal(getChannelTask(root.taskIds[0]!)?.state, "waiting");
    startBotChannelOrchestrator();
    await waitForTurns(3);
    assert.match(heldTurns[2]!.input, /cancelled/);
    heldTurns[2]!.finish();
    assert.equal(getChannelTask(root.taskIds[0]!)?.state, "completed");
  });
});

test("异步子任务显式声明读锁、none 和浏览器不能移除工作区写锁", async () => {
  await withHeldChannel(projDir, async channelId => {
    const a = await sendChannelMessage({ channelId, userId: alice.id, text: "A" });
    await waitForTurns(1);
    const child = await executeChannelAssign({ channelId, fromBotId: feBot.id,
      fromConvKey: getChannelBot(channelId, feBot.id)!.convKey, targetBotId: beBot.id, task: "子任务",
      resources: ["read:" + projDir, "none", "browser"], wait: false });
    assert.equal(getChannelTask(child.taskId)?.state, "queued");
    const read = await sendChannelMessage({ channelId, userId: bob.id, text: "只读", mode: "read" });
    await stopChannelTask(alice.id, channelId, a.taskIds[0]!);
    await waitForTurns(2);
    assert.equal(getChannelTask(read.taskIds[0]!)?.state, "queued");
    heldTurns[1]!.finish();
    await waitForTurns(3);
    heldTurns[2]!.finish();
  });
});

test("排队期间修改工作目录会重新计算锁，两个新目录写任务不会并行", async () => {
  await withHeldChannel(projDir, async channelId => {
    await sendChannelMessage({ channelId, userId: alice.id, text: "A" });
    await waitForTurns(1);
    const post = (text: string) => sendChannelMessage({ channelId, userId: bob.id, text, mode: "topic" });
    await post("B");
    updateBotChannel(alice.id, channelId, { cwd: sharedDir });
    const c = await post("C");
    heldTurns[0]!.finish();
    await waitForTurns(2);
    assert.equal(capturedPrompts.at(-1)?.cwd, sharedDir);
    assert.equal(getChannelTask(c.taskIds[0]!)?.state, "queued");
    heldTurns[1]!.finish();
    await waitForTurns(3);
  });
});

test("取得锁后、引擎启动前切换目录时，持旧锁的任务不会在新目录执行", async () => {
  await withHeldChannel(projDir, async channelId => {
    const a = await sendChannelMessage({ channelId, userId: alice.id, text: "旧目录写入", mode: "topic" });
    updateBotChannel(alice.id, channelId, { cwd: sharedDir });
    await sendChannelMessage({ channelId, userId: bob.id, text: "新目录写入", mode: "topic" });
    await waitForTurns(1);
    // 两个目录的轮次快照并行准备，新目录先就绪时，旧任务可能尚未完成派发前校验。
    const deadline = Date.now() + 2000;
    while (getChannelTask(a.taskIds[0]!)?.state === "running" && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.equal(getChannelTask(a.taskIds[0]!)?.state, "failed");
    assert.equal(heldTurns.length, 1);
    assert.match(heldTurns[0]!.input, /新目录写入/);
  });
});

test("移除运行中的 Bot 可释放资源，移除成员后排队任务取消", async () => {
  await withHeldChannel(projDir, async channelId => {
    await sendChannelMessage({ channelId, userId: alice.id, text: "A", mode: "topic" });
    await waitForTurns(1);
    const b = await sendChannelMessage({ channelId, userId: bob.id, text: "B", targetBotIds: [beBot.id] });
    removeChannelUser(alice.id, channelId, bob.id);
    assert.equal(getChannelTask(b.taskIds[0]!)?.state, "cancelled");
    await sendChannelMessage({ channelId, userId: alice.id, text: "C", targetBotIds: [beBot.id] });
    removeBotFromChannel(alice.id, channelId, feBot.id);
    await waitForTurns(2);
    assert.ok(heldTurns[0]!.interrupted);
    assert.match(heldTurns[1]!.input, /C/);
  });
});

test("排队中的定时任务对前一轮、历史和摘要不可见，其他话题不会挤掉有效历史", async () => {
  await withHeldChannel(undefined, async channelId => {
    await sendChannelMessage({ channelId, userId: alice.id, text: "A" });
    await waitForTurns(1);
    await sendChannelMessage({ channelId, userId: alice.id, text: "主会话记录" });
    const pending = fireChannelScheduledTask({ channelId, taskTitle: "巡检", promptText: "private-schedule", smart: false });
    heldTurns[0]!.finish();
    await waitForTurns(2);
    assert.doesNotMatch(heldTurns[1]!.input, /private-schedule/);
    for (let n = 0; n < 125; n++) appendChannelMessage({
      channelId, authorKind: "user", authorId: alice.id, authorName: "甲", topicId: "other", text: "other",
    });
    assert.equal(listChannelContext(channelId, { limit: 1 })[0]?.text, "主会话记录");
    const { channel } = compactChannelContext(alice.id, channelId);
    assert.match(channel.summaryText, /主会话记录/);
    assert.doesNotMatch(channel.summaryText, /private-schedule/);
    heldTurns[1]!.finish();
    await waitForTurns(3);
    heldTurns[2]!.finish();
    await pending;
  });
});

test("过期插队请求不能打断新轮次", async () => {
  await withHeldChannel(undefined, async channelId => {
    const send = (text: string) => sendChannelMessage({ channelId, userId: alice.id, text });
    const a = await send("A");
    await waitForTurns(1);
    await send("B");
    const c = await send("C");
    const blocker = listChannelMessages(channelId).find(m => m.replyToId === a.userMessage.id)!;
    heldTurns[0]!.finish();
    await waitForTurns(2);
    await assert.rejects(jumpChannelMessage(alice.id, channelId, c.userMessage.id, c.taskIds[0], [blocker.id]), /已变化/);
    assert.equal(heldTurns[1]!.interrupted, false);
  });
});

test("父子工作区与路径别名互斥，同级目录可并行", async () => {
  const { resourceKey, resourcesConflict } = await import("../src/core/channel-resources.js");
  assert.ok(resourcesConflict(resourceKey("workspace:" + wsRoot), resourceKey("read:" + projDir)));
  assert.ok(!resourcesConflict(resourceKey("workspace:" + sharedDir), resourceKey("workspace:" + projDir)));
  assert.ok(!resourcesConflict(resourceKey("read:" + wsRoot), resourceKey("read:" + projDir)));
  assert.ok(resourcesConflict(resourceKey("workspace:" + projDir), resourceKey("workspace:" + projDir + "/../demo-repo")));
});

test("修改 Bot 引擎同步已有群组会话并保留群组工作目录", () => {
  const bot = createBot(alice.id, { engine: "claude", name: "引擎测试" }, ["claude"]);
  const channel = createBotChannel(alice.id, { name: "引擎测试", cwd: projDir, botIds: [bot.id] }, ["claude"]);
  const key = getChannelBot(channel.id, bot.id)!.convKey;
  updateBot(alice.id, bot.id, { engine: "codex", tools: { skills: [], mcp: [] } }, ["codex"]);
  const conv = getConversation(key)!;
  assert.equal(conv.agent, "codex");
  assert.equal(conv.expert, undefined);
  assert.equal(conv.cwd, projDir);
});

test("话题权限、历史补登记、独立已读游标、分页、归档及清空", async () => {
  await withHeldChannel(undefined, async channelId => {
    const outside = "non-member";
    assert.throws(() => createChannelTopic(outside, channelId), /无权/);
    const post = (text: string, topicId?: string) => appendChannelMessage({
      channelId, authorKind: "user", authorId: alice.id, authorName: "甲", text, topicId,
    });
    const old = post("旧版  只读", "read_123abc");
    database().prepare("UPDATE bot_channel_users SET read_seq = ? WHERE channel_id = ? AND user_id = ?")
      .run(old.seq, channelId, bob.id);
    const legacy = listChannelTopics(channelId)[0]!;
    assert.equal(legacy.mode, "read");
    assert.equal(legacy.title, "旧版 只读");
    assert.equal(listChannelTopics(channelId).length, 1);
    const t = createChannelTopic(bob.id, channelId, { title: "指定标题" });
    assert.match(t.id, /^topic_[a-f0-9]+$/);
    const main = post("主频道");
    const a = post("一", t.id);
    const b = post("二", t.id);
    post("三", old.topicId);
    assert.equal(channelUnreadCount(bob.id, channelId), 4);
    assert.equal(channelUnreadCount(alice.id, channelId), 0);
    assert.equal(listChannelMessages(channelId).length, 5);
    assert.deepEqual(listChannelMessages(channelId, { topicId: null }), [main]);
    assert.deepEqual(listChannelMessages(channelId, { topicId: t.id, afterSeq: a.seq }), [b]);
    assert.deepEqual(listChannelMessages(channelId, { topicId: t.id, beforeSeq: b.seq }), [a]);
    markChannelRead(bob.id, channelId);
    assert.equal(channelUnreadCount(bob.id, channelId), 3);
    markChannelTopicRead(bob.id, channelId, t.id, a.seq);
    assert.equal(markChannelTopicRead(bob.id, channelId, t.id, 0), a.seq);
    assert.equal(channelUnreadCount(bob.id, channelId), 2);
    assert.throws(() => markChannelTopicRead(outside, channelId, t.id), /无权/);
    assert.throws(() => updateChannelTopic(outside, channelId, t.id, { archived: true }), /无权/);
    assert.throws(() => deleteChannelTopic(bob.id, channelId, legacy.id), /创建者/);
    assert.equal(updateChannelTopic(alice.id, channelId, t.id, { archived: true }).title, "指定标题");
    assert.equal(channelUnreadCount(bob.id, channelId), 1);
    assert.equal(listChannelTopics(channelId).length, 1);
    assert.equal(listChannelTopics(channelId, { includeArchived: true }).length, 2);
    await assert.rejects(sendChannelMessage({ userId: bob.id, channelId, topicId: t.id, text: "不可写" }), /已归档/);
    updateChannelTopic(bob.id, channelId, t.id, { title: "已改名", archived: false });
    assert.equal(channelUnreadCount(bob.id, channelId), 2);
    assert.ok(deleteChannelTopic(bob.id, channelId, t.id));
    assert.equal(listChannelMessages(channelId, { topicId: t.id }).length, 0);
    assert.equal(listChannelTopics(channelId).length, 1);
    clearChannelHistory(alice.id, channelId);
    assert.equal(listChannelTopics(channelId, { includeArchived: true }).length, 0);
    assert.equal(database().prepare("SELECT * FROM bot_channel_topic_reads WHERE channel_id = ?").get(channelId), undefined);
  });
});

test("直发话题自动标题，主频道重置不影响追问，删除只停止目标话题和排队项", async () => {
  const { interactions } = await import("../src/core/interactions.js");
  await withHeldChannel(undefined, async channelId => {
    const { id: topicId } = createChannelTopic(bob.id, channelId);
    const send = (text: string) => sendChannelMessage({ channelId, userId: bob.id, topicId, text });
    const main = await sendChannelMessage({ channelId, userId: alice.id, text: "main-only" });
    await waitForTurns(1);
    const first = await send("首条    消息" + "🙂".repeat(48));
    await waitForTurns(2);
    const title = listChannelTopics(channelId)[0]!;
    assert.equal(title.title, "首条 消息" + "🙂".repeat(35));
    assert.equal(title.titleAuto, false);
    const key = getChannelBot(channelId, feBot.id)!.convKey + ":topic:" + topicId;
    const request = interactions.create(key, { kind: "approval", title: "运行", detail: "ls" }, 10000, 42);
    assert.equal(channelPendingInteractions(channelId, bob.id)[0]?.topicId, topicId);
    assert.equal(channelTopicStates(channelId, bob.id).get(topicId)?.pendingCount, 1);
    assert.equal(channelTopicStates(channelId, alice.id).get(topicId)?.pendingCount, 0);
    assert.ok(channelTopicStates(channelId, bob.id).get(null)?.busy);
    resetChannelContext(alice.id, channelId);
    const follow = await sendChannelMessage({ channelId, userId: bob.id, text: "追问", replyToId: first.userMessage.id });
    assert.equal(follow.userMessage.topicId, topicId);
    assert.equal(listChannelTopics(channelId)[0]?.title, title.title);
    assert.equal(channelSchedule(channelId).filter(t => t.topicId === topicId).length, 2);
    await assert.rejects(sendChannelMessage({ channelId, userId: bob.id, text: "未知", topicId: "topic_ff" }), /不存在/);
    deleteChannelTopic(alice.id, channelId, topicId);
    assert.equal((await request).settlement, "cancelled");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(heldTurns[0]!.interrupted, false);
    assert.equal(heldTurns[1]!.interrupted, true);
    assert.deepEqual(channelSchedule(channelId).map(t => t.taskId), main.taskIds);
    assert.equal(getConversation(key), undefined);
    assert.equal(getChannelTask(first.taskIds[0]!), undefined);
    assert.equal(getChannelTask(follow.taskIds[0]!), undefined);
    assert.equal(listChannelTopics(channelId).length, 0);
  });
});

test("只读和问答要求强制只读引擎，普通话题不受影响", async () => {
  await withHeldChannel(undefined, async channelId => {
    for (const mode of ["read", "ask"] as const) {
      assert.throws(() => createChannelTopic(alice.id, channelId, { mode }, ["pi"]), /Claude/);
      const created = createChannelTopic(alice.id, channelId, { mode }, ["claude"]);
      assert.ok(created.id.startsWith(mode + "_"));
      // 已建话题也须按本次实际收件人验证，不能仅凭群内还有一个可用的 Claude 放行。
      const key = getChannelBot(channelId, beBot.id)!.convKey;
      updateConversation(key, { agent: "pi" });
      try {
        const request = { channelId, userId: alice.id, text: "混合引擎", targetBotIds: [feBot.id, beBot.id] };
        await assert.rejects(sendChannelMessage({ ...request, topicId: created.id }), /Claude/);
        await assert.rejects(sendChannelMessage({ ...request, mode }), /Claude/);
        assert.equal(listChannelMessages(channelId, { topicId: created.id }).length, 0);
      } finally {
        updateConversation(key, { agent: "claude" });
      }
    }
    assert.equal(createChannelTopic(alice.id, channelId, {}, ["pi"]).mode, "topic");
    const old = await sendChannelMessage({ channelId, userId: bob.id, text: "队列问答", mode: "ask" });
    await waitForTurns(1);
    const registered = listChannelTopics(channelId).find(t => t.id === old.userMessage.topicId);
    assert.equal(registered?.title, "队列问答");
    const key = getChannelBot(channelId, feBot.id)!.convKey + ":topic:" + registered!.id;
    clearChannelHistory(alice.id, channelId);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getConversation(key), undefined);
    assert.equal(heldTurns[0]!.interrupted, true);
  });
});

test("群组专属快捷指令：配置持久化、支持 /指令 与 @Bot /指令 展开并精准路由", async () => {
  await withHeldChannel(undefined, async channelId => {
    // 非创建者不能修改群快捷指令
    assert.throws(
      () => updateBotChannel(bob.id, channelId, { commands: [{ name: "日报", description: "", prompt: "生成日报" }] }),
      /只有群组创建者可以修改群组设置/,
    );

    const updated = updateBotChannel(alice.id, channelId, {
      commands: [
        { name: "发布", description: "走发布流程", prompt: "按发布规范处理：$ARGUMENTS" },
        { name: "review", description: "代码审查", prompt: "审查最近的改动" },
      ],
    });
    assert.deepEqual(updated.commands, [
      { name: "发布", description: "走发布流程", prompt: "按发布规范处理：$ARGUMENTS" },
      { name: "review", description: "代码审查", prompt: "审查最近的改动" },
    ]);
    assert.deepEqual(getBotChannel(channelId)!.commands, updated.commands);

    // 1. 直接发 /发布 + 参数：展开为完整提示词
    const direct = await sendChannelMessage({ channelId, userId: alice.id, text: "/发布 v0.2.272" });
    assert.equal(direct.userMessage.text, "按发布规范处理：v0.2.272");

    // 2. 先 @点名 再发 /review + 补充：保留前置 @ 并精准路由到对应 Bot
    const targeted = await sendChannelMessage({ channelId, userId: bob.id, text: "@前端专家 /review 侧边栏样式" });
    assert.equal(targeted.userMessage.text, "@前端专家 审查最近的改动\n\n侧边栏样式");
    assert.deepEqual(targeted.dispatchedBotIds, [feBot.id]);
  });
});
