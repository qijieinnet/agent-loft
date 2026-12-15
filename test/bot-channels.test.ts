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
const { getConversation, isExpired, updateAgentBinding } = await import("../src/core/store.js");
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
const heldTurns: Array<{ input: string; finish: () => void; interrupted: boolean }> = [];
hub.registerDriver({
  id: "claude",
  label: "FakeClaude",
  capabilities: { effort: false, fork: false, cost: false, streaming: true },
  start: async () => {},
  stop: async () => {},
  createSession: (opts, events) => {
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
          events.onStep("thinking", "正在分析频道上下文");
          events.onTextDelta(reply);
          events.onResult({ text: reply, durationMs: 12 });
        };
        if (holdDriver) {
          const turn = {
            input: input.text,
            interrupted: false,
            finish: () => {
              if (turn.interrupted) return;
              activeTurn = null;
              complete();
            },
          };
          activeTurn = turn;
          heldTurns.push(turn);
          setTimeout(() => {
            if (turn.interrupted) return;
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

test("Bot 频道数据库表正确初始化", () => {
  const db = database();
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
  for (const tbl of [
    "bot_channels",
    "bot_channel_bots",
    "bot_channel_users",
    "bot_channel_messages",
    "bot_channel_tasks",
    "bot_channel_memories",
    "bot_channel_notebooks",
  ]) {
    assert.ok(tables.includes(tbl), `表 ${tbl} 应该存在`);
  }
});

test("旧频道表兼容引用和协作字段，已有消息仍可读，重复启动安全", () => {
  database().exec(`ALTER TABLE bot_channel_messages DROP COLUMN quote_text;
    ALTER TABLE bot_channel_messages DROP COLUMN collaboration_json;
    ALTER TABLE bot_channel_messages DROP COLUMN intro_length;
    INSERT INTO bot_channel_messages (id,channel_id,seq,author_kind,author_id,author_name,text,status,created_at,updated_at)
    VALUES ('legacy','old',-1,'user','u','用户','原消息','completed',1,1)`);
  closeDatabaseForTest();
  for (let i = 0; i < 2; i++) {
    const columns = database().prepare("PRAGMA table_info(bot_channel_messages)").all();
    for (const field of ["quote_text", "collaboration_json", "intro_length"]) assert.ok(columns.some(c => c.name === field));
    const msg = listChannelMessages("old")[0]!;
    assert.equal(msg.text, "原消息");
    assert.equal(msg.quoteText, undefined);
    assert.equal(msg.collaboration, undefined);
    closeDatabaseForTest();
  }
});

test("频道 CRUD、成员 Bot 管理、共享目录、飞书绑定与底层隐藏会话豁免过期", () => {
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

test("频道记忆隔离、多人共享隐私边界与系统提示拼装", () => {
  setMemoryOptions(alice.id, { enabled: true });
  addMemoryEntry(alice.id, "Alice 的私人密码提示绝不能泄露", "user", { tier: "core" });

  const ch = createBotChannel(
    alice.id,
    {
      name: "隐私隔离测试频道",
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

  // channelPromptBlock 注入频道指令、目录、成员、Notebook 和频道专属记忆
  const block = channelPromptBlock(conv)!;
  assert.match(block, /隐私隔离测试频道/);
  assert.match(block, /只讨论公开项目/);
  assert.match(block, /已完成数据库表设计/);
  assert.match(block, /本项目测试命令为 npm test/);

  // 关闭隔离且为个人私有频道时，可访问个人/Bot 记忆；但一旦邀请 Bob 成为多人共享频道，立即强制禁止个人记忆
  updateBotChannel(alice.id, ch.id, { isolated: false });
  assert.ok(sessionMemory(conv));

  addChannelUser(alice.id, ch.id, bob.id);
  assert.equal(canAccessBotChannel(bob, ch.id), true);
  assert.equal(canSeeConv(bob, conv), true);
  assert.equal(sessionMemory(conv), undefined, "多人共享频道绝不能注入创建者个人私有记忆");
  assert.match(channelPromptBlock(conv)!, /多人共享频道安全边界/);

  // 移除 Bob
  removeChannelUser(alice.id, ch.id, bob.id);
  assert.equal(canAccessBotChannel(bob, ch.id), false);

  // 频道记忆删除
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
      name: "研发协作频道",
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

  // 清空历史：消息清空但频道配置和记忆保留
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
  assert.equal(messages().find(m => m.id === assigned.messageId)?.replyToId, notice.id);
  await executeChannelAssign({ ...params, task: "另行复查", wait: false });
  await executeChannelTransfer({ ...params, task: "接手" });
  const pending = messages().filter(m => m.status === "queued");
  assert.deepEqual(pending.map(m => m.collaboration?.kind), ["assign", "transfer"]);
  stopChannelRuns(alice.id, ch.id, feBot.id);
  assert.ok(messages().filter(m => pending.some(q => q.id === m.id)).every(m => m.status === "cancelled"));
  heldTurns[0]!.finish();
  const final = messages().find(m => m.id === parent.id)!;
  assert.equal(final.status, "completed");
  assert.equal(final.introLength, undefined, "驱动单独返回最终正文时，从头显示");
});

test("频道等待汇总的子回复只写时间线，转交、异步派发、普通消息和定时任务照常通知", { timeout: 5000 }, async t => {
  const ch = createBotChannel(alice.id, {
    name: "频道通知", botIds: [beBot.id, feBot.id], leadBotId: beBot.id,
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

test("频道内多 Bot 协作（assign / transfer / reply 上限保护）、send_to_channel 与定时任务", async () => {
  const ch = createBotChannel(
    alice.id,
    {
      name: "协作验证频道",
      cwd: projDir,
      botIds: [feBot.id, beBot.id],
      leadBotId: beBot.id,
    },
    ["claude"],
  );
  const beCb = getChannelBot(ch.id, beBot.id)!;

  // 1. channel_assign（同步等待返回结果，并在频道中公开记录）
  const assigned = await executeChannelAssign({
    channelId: ch.id,
    fromBotId: beBot.id,
    fromConvKey: beCb.convKey,
    targetBotId: feBot.id,
    task: "实现频道卡片组件",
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

  // 5. send_to_channel（从私聊 Bot 把任务投递进频道并等待结果）
  const forwarded = await executeSendToChannel({
    userId: alice.id,
    fromBotName: "私人助理",
    channelId: ch.id,
    text: "请统计本周代码提交情况",
    wait: true,
  });
  assert.equal(forwarded.channelName, "协作验证频道");
  assert.equal(forwarded.results?.length, 1);
  assert.equal(forwarded.results?.[0]?.ok, true);

  // 6. 频道定时任务执行
  const taskRes = await fireChannelScheduledTask({
    channelId: ch.id,
    taskTitle: "每日巡检",
    promptText: "检查仓库状态",
    smart: true,
  });
  assert.equal(taskRes.ok, true);
  assert.equal(taskRes.status, "notified");

  // 7. 删除某个 Bot 时自动从频道移除并重选负责人
  const tempBot = createBot(alice.id, { expertId: "claude", name: "临时测试Bot" }, ["claude"]);
  addBotToChannel(alice.id, ch.id, tempBot.id, "", ["claude"]);
  updateChannelBot(alice.id, ch.id, tempBot.id, { isLead: true });
  assert.equal(getBotChannel(ch.id)?.leadBotId, tempBot.id);
  deleteBot(alice.id, tempBot.id);
  assert.equal(getChannelBot(ch.id, tempBot.id), undefined);
  assert.notEqual(getBotChannel(ch.id)?.leadBotId, tempBot.id);

  deleteBotChannel(alice.id, ch.id);
});

test("频道运行被中断或底层会话空闲时，自动结束流式状态并清除忙碌标记", () => {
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

test("无目录锁的频道连发消息按 Bot 串行排队不串流，支持打断并发送（插队）、撤销排队与停止取消", async () => {
  // 故意不配 cwd，验证即使没有 workspace 锁，同一 Bot 连发也会按 convKey 严格串行排队
  const ch = createBotChannel(
    alice.id,
    {
      name: "无目录排队与插队频道",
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
    const jumped = await jumpChannelMessage(alice.id, ch.id, msgC.userMessage.id);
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


test("修改 Bot 引擎同步已有频道会话并保留频道工作目录", () => {
  const bot = createBot(alice.id, { engine: "claude", name: "引擎测试" }, ["claude"]);
  const channel = createBotChannel(alice.id, { name: "引擎测试", cwd: projDir, botIds: [bot.id] }, ["claude"]);
  const key = getChannelBot(channel.id, bot.id)!.convKey;
  updateBot(alice.id, bot.id, { engine: "codex", tools: { skills: [], mcp: [] } }, ["codex"]);
  const conv = getConversation(key)!;
  assert.equal(conv.agent, "codex");
  assert.equal(conv.expert, undefined);
  assert.equal(conv.cwd, projDir);
});
