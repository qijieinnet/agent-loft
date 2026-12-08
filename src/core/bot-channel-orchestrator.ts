// Bot 频道编排引擎：
//   - 统一消息入站：@提及解析、回复定向、单 Bot 直通、多 Bot 并行与负责人路由；
//   - 增量上下文同步：按每个 Bot 的 through_seq / summary_version 仅注入自上次以来频道内的新消息；
//   - 资源串行锁：同一共享目录/资源（workspace:<path> / browser）的写任务自动排队，避免多 Bot 互相覆盖；
//   - Hub 事件桥接：把底层各 Bot Conversation 的流式输出、思考步骤、结果、报错与审批卡实时映射回统一频道时间线；
//   - 频道内协作执行：channel_assign / channel_transfer / channel_reply / send_to_channel / 频道定时任务执行与上下文压缩。
import path from "node:path";
import {
  advanceChannelBotCursor,
  appendChannelMessage,
  applyChannelCompaction,
  botChannelEvents,
  canAccessBotChannel,
  countRootTaskAssignments,
  createChannelTask,
  getBotChannel,
  getChannelBot,
  getChannelBotByConvKey,
  getChannelMessage,
  latestChannelSeq,
  listChannelBots,
  listChannelMessages,
  markChannelRead,
  updateChannelMessage,
  updateChannelTask,
  type BotChannel,
  type BotChannelBot,
  type BotChannelMessage,
  type BotChannelStep,
  type BotChannelTask,
} from "./bot-channels.js";
import { botUnavailableReason, getBot, type Bot } from "./bots.js";
import { getExpert, isBuiltin } from "./experts.js";
import { hub, type EventEnvelope } from "./hub.js";
import { interactions, type Interaction } from "./interactions.js";
import { getConversation } from "./store.js";
import { isSilentReply, stripSilentMark } from "./task-prompt.js";
import type { AttachmentInfo, SavedAttachment, TurnChanges } from "./types.js";
import { getUser } from "./users.js";

const MAX_ASSIGN_DEPTH = 3;
const MAX_SUBTASKS_PER_ROOT = 8;
const MAX_PEER_REPLIES_PER_ROOT = 2;
const DELTA_MAX_CHARS = 32_000;
const DELTA_MAX_MESSAGES = 40;
const COLLAB_TIMEOUT_MS = 30 * 60_000;

// ---------- 运行态追踪 ----------

type RunWaiter = {
  resolve: (outcome: { ok: boolean; text: string; messageId: string; error?: string }) => void;
  timer?: NodeJS.Timeout;
};

type ActiveRun = {
  channelId: string;
  botId: string;
  convKey: string;
  messageId: string;
  taskId?: string;
  rootTaskId?: string;
  chain: string[];
  depth: number;
  text: string;
  steps: BotChannelStep[];
  footer?: string;
  changes?: TurnChanges;
  waiters: RunWaiter[];
  releaseLocks: () => void;
};

/** convKey -> 当前正在频道中执行的 Bot 轮次 */
const activeRuns = new Map<string, ActiveRun>();
/** convKey -> 最近完成的消息 id（用于承接 result 之后晚到的 turn_changes 事件） */
const lastCompletedMsgByConv = new Map<string, string>();
/** rootTaskId -> 已经发生的 channel_reply 次数（上限 2 次防死循环） */
const rootReplyCounts = new Map<string, number>();
/** 资源串行锁队列：resourceKey -> tail promise */
const resourceQueues = new Map<string, Promise<void>>();

/** 外部镜像钩子（例如飞书群聊绑定到频道时，把频道 Bot 回复镜像回飞书群） */
type ChannelMirrorFn = (channel: BotChannel, message: BotChannelMessage) => void | Promise<void>;
const mirrorListeners = new Set<ChannelMirrorFn>();

export function registerChannelMirror(fn: ChannelMirrorFn): () => void {
  mirrorListeners.add(fn);
  return () => {
    mirrorListeners.delete(fn);
  };
}

function notifyMirrors(channelId: string, msg: BotChannelMessage): void {
  const ch = getBotChannel(channelId);
  if (!ch || !mirrorListeners.size) return;
  for (const fn of mirrorListeners) {
    Promise.resolve(fn(ch, msg)).catch((err) => {
      console.error("[bot-channels] 外部镜像发送失败:", err instanceof Error ? err.message : err);
    });
  }
}

// ---------- 资源串行锁 ----------

function normalizeResourceKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return "";
  if (trimmed.toLowerCase() === "browser") return "browser";
  if (trimmed.toLowerCase().startsWith("workspace:")) {
    const p = trimmed.slice("workspace:".length).trim();
    return p ? `workspace:${path.resolve(p)}` : "";
  }
  return trimmed.toLowerCase();
}

async function acquireResources(resources: string[]): Promise<() => void> {
  const keys = [...new Set(resources.map(normalizeResourceKey).filter(Boolean))].sort();
  if (!keys.length) return () => {};
  const releases: (() => void)[] = [];
  for (const key of keys) {
    const prev = resourceQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    resourceQueues.set(key, chained);
    await prev;
    releases.push(() => {
      release();
      if (resourceQueues.get(key) === chained) resourceQueues.delete(key);
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (let i = releases.length - 1; i >= 0; i--) releases[i]!();
  };
}

function defaultResourcesForBot(channel: BotChannel, bot: Bot): string[] {
  const ex = isBuiltin(bot.expertId) ? undefined : getExpert(bot.expertId);
  const canWrite = !ex || ex.access === "edit" || ex.access === "exec";
  if (!canWrite) return [];
  const dir = channel.cwd || channel.folders[0];
  return dir ? [`workspace:${dir}`] : [];
}

// ---------- @提及解析与路由 ----------

/** 从消息文本里解析 @BotName 或 @botId 或 @all / @全体 */
export function parseChannelMentions(text: string, channelBots: BotChannelBot[]): { botIds: string[]; mentionAll: boolean } {
  const bots = channelBots
    .map((cb) => ({ cb, bot: getBot(cb.botId) }))
    .filter((x): x is { cb: BotChannelBot; bot: Bot } => !!x.bot && !x.bot.archivedAt)
    .sort((a, b) => b.bot.name.length - a.bot.name.length);

  if (/(?:^|[\s(（])@(?:all|全体|所有人)(?=$|[\s,，.。:：;；)）!！?？])/iu.test(text)) {
    return { botIds: bots.map((x) => x.bot.id), mentionAll: true };
  }

  const matched: string[] = [];
  const seen = new Set<string>();
  const lower = text.toLowerCase();

  for (const { bot } of bots) {
    const candidates = [bot.name, bot.id].filter(Boolean);
    for (const cand of candidates) {
      const escaped = cand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?:^|[\\s(（])@${escaped}(?=$|[\\s,，.。:：;；)）!！?？])`, "iu");
      if (re.test(text) || lower.includes(`@${cand.toLowerCase()} `)) {
        if (!seen.has(bot.id)) {
          seen.add(bot.id);
          matched.push(bot.id);
        }
        break;
      }
    }
  }
  return { botIds: matched, mentionAll: false };
}

export function resolveChannelRecipients(params: {
  channel: BotChannel;
  channelBots: BotChannelBot[];
  text: string;
  explicitBotIds?: string[];
  replyToId?: string;
}): { botIds: string[]; reason: "explicit" | "mention" | "reply" | "single" | "lead" } {
  const { channel, channelBots, text, explicitBotIds, replyToId } = params;
  const enabled = hub.enabledAgents().map((d) => d.id);
  const availableIds = new Set(
    channelBots
      .map((cb) => getBot(cb.botId))
      .filter((b): b is Bot => !!b && !b.archivedAt && !botUnavailableReason(b, enabled))
      .map((b) => b.id),
  );

  // 1. 显式指定目标 Bot
  const explicit = [...new Set((explicitBotIds ?? []).filter((id) => availableIds.has(id)))];
  if (explicit.length > 0) return { botIds: explicit, reason: "explicit" };

  // 2. 消息中 @ 提及
  const mentions = parseChannelMentions(text, channelBots);
  const mentioned = mentions.botIds.filter((id) => availableIds.has(id));
  if (mentioned.length > 0) return { botIds: mentioned, reason: "mention" };

  // 3. 回复某位 Bot 的消息
  if (replyToId) {
    const ref = getChannelMessage(replyToId);
    if (ref && ref.channelId === channel.id && ref.authorKind === "bot" && availableIds.has(ref.authorId)) {
      return { botIds: [ref.authorId], reason: "reply" };
    }
  }

  // 4. 单成员直通
  const availList = channelBots.map((cb) => cb.botId).filter((id) => availableIds.has(id));
  if (availList.length === 1) return { botIds: availList, reason: "single" };

  // 5. 多成员未点名：交给频道负责人（Lead），由负责人直接答复或通过 channel_transfer / channel_assign 调度专业成员
  if (channel.leadBotId && availableIds.has(channel.leadBotId)) {
    return { botIds: [channel.leadBotId], reason: "lead" };
  }
  return { botIds: availList.slice(0, 1), reason: "lead" };
}

// ---------- 增量上下文拼装 ----------

function formatMessageForDelta(m: BotChannelMessage): string {
  const kindLabel =
    m.authorKind === "user"
      ? "用户"
      : m.authorKind === "bot"
        ? "Bot"
        : m.authorKind === "task"
          ? "定时任务"
          : "系统";
  const replyTag = m.replyToId ? ` 回复 ${m.replyToId}` : "";
  const attachTag = m.attachments.length ? ` [附件: ${m.attachments.map((a) => a.name).join(", ")}]` : "";
  const body = m.text.length > 4000 ? `${m.text.slice(0, 3800)}\n…[已截断，完整内容可用 channel_history 查看 messageId="${m.id}"]` : m.text;
  return `[#${m.seq} | ${m.id} | ${m.authorName} (${kindLabel})${replyTag}]${attachTag}\n${body}`;
}

export function buildChannelTurnPrompt(params: {
  channel: BotChannel;
  cb: BotChannelBot;
  triggerMsg?: BotChannelMessage;
  upToSeq: number;
  directInstruction: string;
  senderLabel: string;
  isLeadRouting: boolean;
  extraGuidance?: string;
}): string {
  const { channel, cb, triggerMsg, upToSeq, directInstruction, senderLabel, isLeadRouting, extraGuidance } = params;
  const parts: string[] = [];

  // 如果频道做过上下文压缩且该 Bot 还没看到新版摘要，注入精简摘要
  if (channel.summaryVersion > cb.summaryVersion && channel.summaryText.trim()) {
    parts.push(`<channel-summary version="${channel.summaryVersion}" through_seq="${channel.summaryThroughSeq}">\n${channel.summaryText.trim()}\n</channel-summary>`);
  }

  // 拉取自上次 through_seq 之后（且在 reset_seq 之后）的频道增量消息（排除当前触发消息自身）
  const sinceSeq = Math.max(cb.throughSeq, channel.resetSeq);
  const deltaMsgs = listChannelMessages(channel.id, { afterSeq: sinceSeq, limit: DELTA_MAX_MESSAGES }).filter(
    (m) => m.seq <= upToSeq && m.status !== "divider" && m.id !== triggerMsg?.id && m.text.trim().length > 0,
  );

  if (deltaMsgs.length > 0) {
    const rendered: string[] = [];
    let chars = 0;
    for (let i = deltaMsgs.length - 1; i >= 0; i--) {
      const line = formatMessageForDelta(deltaMsgs[i]!);
      if (rendered.length > 0 && chars + line.length > DELTA_MAX_CHARS) break;
      rendered.unshift(line);
      chars += line.length;
    }
    if (rendered.length > 0) {
      parts.push(
        `<channel-recent-messages>\n以下是自你上次查看以来频道 #${channel.name} 中的新消息（供同步上下文）：\n${rendered.join("\n\n")}\n</channel-recent-messages>`,
      );
    }
  }

  if (isLeadRouting && channel.autoRoute) {
    parts.push(
      `（路由提示：你是频道「${channel.name}」的负责人，本条消息未点名具体 Bot。如果其他成员明显更擅长该任务，优先用 \`channel_transfer\` 整单转交，或用 \`channel_assign\` 拆分协作后汇总；若属于你职责范围或简单问题，直接回复即可。）`,
    );
  }
  if (extraGuidance) parts.push(extraGuidance);

  if (triggerMsg?.replyToId) {
    const ref = getChannelMessage(triggerMsg.replyToId);
    if (ref) {
      parts.push(`> 引用消息 [${ref.id} · ${ref.authorName}]：${ref.text.slice(0, 400)}`);
    }
  }

  parts.push(`${senderLabel}：\n${directInstruction}`);
  return parts.join("\n\n");
}

// ---------- 核心派发到单个频道内 Bot ----------

async function dispatchToChannelBot(params: {
  channel: BotChannel;
  botId: string;
  promptText: string;
  attachments?: SavedAttachment[];
  originName: string;
  task?: BotChannelTask;
  replyToId?: string;
  resources?: string[];
  chain?: string[];
  depth?: number;
  wait?: boolean;
}): Promise<{ messageId: string; result?: { ok: boolean; text: string; error?: string } }> {
  const { channel, botId, promptText, attachments = [], originName, task, replyToId, chain = [botId], depth = 0, wait = false } = params;
  const cb = getChannelBot(channel.id, botId);
  const bot = getBot(botId);
  if (!cb || !bot || bot.archivedAt) {
    throw new Error(`频道成员 Bot（${botId}）不可用`);
  }
  const enabled = hub.enabledAgents().map((d) => d.id);
  const unavail = botUnavailableReason(bot, enabled);
  if (unavail) throw new Error(`Bot「${bot.name}」不可用：${unavail}`);

  const conv = getConversation(cb.convKey);
  if (!conv) throw new Error(`频道 Bot 底层会话丢失：${cb.convKey}`);

  // 创建流式占位消息，用户立即可见哪位 Bot 正在思考/干活
  const placeholder = appendChannelMessage({
    channelId: channel.id,
    authorKind: "bot",
    authorId: bot.id,
    authorName: bot.name,
    text: "",
    ...(replyToId ? { replyToId } : {}),
    ...(task ? { taskId: task.id } : {}),
    convKey: cb.convKey,
    status: "streaming",
    steps: [],
  });

  const lockResources = params.resources?.length ? params.resources : defaultResourcesForBot(channel, bot);
  const releaseLocks = await acquireResources(lockResources);

  const waiters: RunWaiter[] = [];
  let waitPromise: Promise<{ ok: boolean; text: string; messageId: string; error?: string }> | undefined;
  if (wait) {
    waitPromise = new Promise((resolve) => {
      const waiter: RunWaiter = {
        resolve,
        timer: setTimeout(() => {
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve({ ok: false, text: "", messageId: placeholder.id, error: "等待频道成员回复超时" });
        }, COLLAB_TIMEOUT_MS),
      };
      waiter.timer?.unref();
      waiters.push(waiter);
    });
  }

  // 如果同一个 convKey 之前有未结清的 run，先温柔收尾
  const prevRun = activeRuns.get(cb.convKey);
  if (prevRun) {
    finalizeRun(cb.convKey, { ok: false, text: prevRun.text, error: "被新任务覆盖" });
  }

  const run: ActiveRun = {
    channelId: channel.id,
    botId: bot.id,
    convKey: cb.convKey,
    messageId: placeholder.id,
    ...(task ? { taskId: task.id, rootTaskId: task.rootTaskId } : {}),
    chain,
    depth,
    text: "",
    steps: [],
    waiters,
    releaseLocks,
  };
  activeRuns.set(cb.convKey, run);

  if (task) updateChannelTask(task.id, { ownerBotId: bot.id, state: "running" });

  // 推进该 Bot 的阅读游标
  advanceChannelBotCursor(channel.id, bot.id, placeholder.seq, channel.summaryVersion);

  try {
    hub.send(
      cb.convKey,
      { text: promptText, attachments },
      { channel: "web", channelId: `channel:${channel.id}`, name: originName },
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    finalizeRun(cb.convKey, { ok: false, text: "", error: errMsg });
    if (wait) return { messageId: placeholder.id, result: { ok: false, text: "", error: errMsg } };
    throw err;
  }

  if (wait && waitPromise) {
    const outcome = await waitPromise;
    return { messageId: placeholder.id, result: { ok: outcome.ok, text: outcome.text, ...(outcome.error ? { error: outcome.error } : {}) } };
  }
  return { messageId: placeholder.id };
}

function finalizeRun(
  convKey: string,
  outcome: { ok: boolean; text: string; footer?: string; changes?: TurnChanges; error?: string },
): void {
  const run = activeRuns.get(convKey);
  if (!run) return;
  activeRuns.delete(convKey);
  run.releaseLocks();

  const finalText = outcome.ok
    ? (outcome.text || run.text || "（无回复内容）")
    : (outcome.text || run.text || `执行出错：${outcome.error || "未知错误"}`);

  const updated = updateChannelMessage(run.messageId, {
    text: finalText,
    status: outcome.ok ? "completed" : "error",
    steps: run.steps,
    ...(outcome.footer ? { footer: outcome.footer } : {}),
    ...(outcome.changes ? { changes: outcome.changes } : {}),
  });

  if (updated) {
    lastCompletedMsgByConv.set(convKey, updated.id);
    advanceChannelBotCursor(run.channelId, run.botId, updated.seq);
    notifyMirrors(run.channelId, updated);
  }

  if (run.taskId) {
    updateChannelTask(run.taskId, {
      state: outcome.ok ? "completed" : "failed",
      ...(outcome.ok ? { resultText: finalText } : { error: outcome.error || "执行失败" }),
    });
  }

  for (const w of run.waiters) {
    if (w.timer) clearTimeout(w.timer);
    w.resolve({
      ok: outcome.ok,
      text: finalText,
      messageId: run.messageId,
      ...(outcome.error ? { error: outcome.error } : {}),
    });
  }
  run.waiters.length = 0;
}

// ---------- 外部 API：向频道发消息 / 停止运行 / 压缩上下文 ----------

export async function sendChannelMessage(params: {
  channelId: string;
  userId: string;
  text: string;
  attachments?: SavedAttachment[];
  targetBotIds?: string[];
  replyToId?: string;
  authorNameOverride?: string;
}): Promise<{ userMessage: BotChannelMessage; dispatchedBotIds: string[]; taskIds: string[] }> {
  const { channelId, userId, attachments = [], targetBotIds, replyToId, authorNameOverride } = params;
  const user = getUser(userId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("频道不存在");
  if (channel.archivedAt) throw new Error("该频道已归档，请先恢复后再发送消息");
  if (!canAccessBotChannel(user, channelId)) throw new Error("无权向该频道发送消息");

  const text = String(params.text ?? "").trim();
  if (!text && !attachments.length) throw new Error("消息内容不能为空");

  const channelBots = listChannelBots(channelId);
  if (!channelBots.length) throw new Error("该频道还没有成员 Bot，请先在频道设置中添加至少一个 Bot");

  const resolved = resolveChannelRecipients({
    channel,
    channelBots,
    text,
    ...(targetBotIds ? { explicitBotIds: targetBotIds } : {}),
    ...(replyToId ? { replyToId } : {}),
  });
  if (!resolved.botIds.length) {
    throw new Error("频道中没有当前可用的成员 Bot（请检查引擎是否已启用）");
  }

  const attachmentInfos: AttachmentInfo[] = attachments.map((a) => ({
    kind: a.kind,
    name: a.name,
    path: a.path,
    size: a.size,
  }));

  const authorName = authorNameOverride || user?.name || userId;
  const userMessage = appendChannelMessage({
    channelId,
    authorKind: "user",
    authorId: userId,
    authorName,
    text,
    attachments: attachmentInfos,
    ...(replyToId ? { replyToId } : {}),
    targetBotIds: resolved.botIds,
    status: "completed",
  });
  markChannelRead(userId, channelId, userMessage.seq);

  const taskIds: string[] = [];
  const isLeadRouting = resolved.reason === "lead" && channelBots.length > 1;

  for (const botId of resolved.botIds) {
    const cb = getChannelBot(channelId, botId);
    if (!cb) continue;
    const task = createChannelTask({
      channelId,
      ownerBotId: botId,
      requestMsgId: userMessage.id,
      instruction: text || `[附件] ${attachmentInfos.map((a) => a.name).join(", ")}`,
      expectedResult: "完成频道内用户请求并直接回复结论。",
      state: "queued",
    });
    taskIds.push(task.id);

    const promptText = buildChannelTurnPrompt({
      channel,
      cb,
      triggerMsg: userMessage,
      upToSeq: userMessage.seq,
      directInstruction: text || "请处理用户上传的附件。",
      senderLabel: `用户「${authorName}」在频道 #${channel.name} 中发来消息`,
      isLeadRouting,
    });

    // 异步派发，支持多 Bot 并行（同目录写锁会自动串行排队）
    void dispatchToChannelBot({
      channel,
      botId,
      promptText,
      attachments,
      originName: `${authorName} (#${channel.name})`,
      task,
      replyToId: userMessage.id,
      chain: [botId],
      depth: 0,
      wait: false,
    }).catch((err) => {
      console.error(`[bot-channels] 派发给 Bot ${botId} 失败:`, err);
      appendChannelMessage({
        channelId,
        authorKind: "system",
        authorId: "system",
        authorName: "系统",
        text: `无法派发给成员：${err instanceof Error ? err.message : String(err)}`,
        status: "error",
      });
    });
  }

  return { userMessage, dispatchedBotIds: resolved.botIds, taskIds };
}

export function stopChannelRuns(actorId: string, channelId: string, botId?: string): string[] {
  const actor = getUser(actorId);
  if (!canAccessBotChannel(actor, channelId)) throw new Error("无权操作此频道");
  const stopped: string[] = [];
  for (const cb of listChannelBots(channelId)) {
    if (botId && cb.botId !== botId) continue;
    if (hub.isBusy(cb.convKey) || activeRuns.has(cb.convKey)) {
      void hub.stop(cb.convKey);
      finalizeRun(cb.convKey, { ok: false, text: activeRuns.get(cb.convKey)?.text || "已手动停止", error: "已停止" });
      stopped.push(cb.botId);
    }
  }
  return stopped;
}

export function channelBusyBotIds(channelId: string): string[] {
  const out: string[] = [];
  for (const cb of listChannelBots(channelId)) {
    if (hub.isBusy(cb.convKey) || activeRuns.has(cb.convKey)) out.push(cb.botId);
  }
  return out;
}

export function channelPendingInteractions(channelId: string): Interaction[] {
  const out: Interaction[] = [];
  for (const cb of listChannelBots(channelId)) {
    out.push(...interactions.listPending(cb.convKey));
  }
  return out;
}

/** 压缩频道上下文：提炼近期消息要点写入频道摘要并滚存所有成员 Bot 会话 */
export function compactChannelContext(actorId: string, channelId: string): { channel: BotChannel; compactedCount: number } {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("频道不存在");
  if (!canAccessBotChannel(actor, channelId)) throw new Error("无权操作此频道");

  const sinceSeq = Math.max(channel.resetSeq, channel.summaryThroughSeq);
  const msgs = listChannelMessages(channelId, { afterSeq: sinceSeq, limit: 120 }).filter(
    (m) => m.status === "completed" && m.text.trim().length > 0 && m.authorKind !== "system",
  );
  if (!msgs.length) throw new Error("暂无可压缩的新对话记录");

  const lines: string[] = [];
  if (channel.summaryText.trim()) {
    lines.push("【前序摘要】", channel.summaryText.trim().slice(0, 3500), "");
  }
  lines.push(`【压缩时段：#${msgs[0]!.seq} ~ #${msgs[msgs.length - 1]!.seq}（共 ${msgs.length} 条消息）】`);
  let budget = 7500;
  for (const m of msgs) {
    const snippet = m.text.replace(/\s+/g, " ").trim().slice(0, 220);
    const line = `- ${m.authorName}：${snippet}`;
    if (budget - line.length < 0) break;
    lines.push(line);
    budget -= line.length;
  }

  const summary = lines.join("\n").slice(0, 11_500);
  const throughSeq = msgs[msgs.length - 1]!.seq;
  const updated = applyChannelCompaction(channelId, summary, throughSeq);
  return { channel: updated, compactedCount: msgs.length };
}

// ---------- 频道内协作工具实现（供 tasks-bridge.ts 调用） ----------

export function currentChannelRunOf(convKey: string): ActiveRun | undefined {
  return activeRuns.get(convKey);
}

/** 派发子任务给同频道另一位成员 Bot */
export async function executeChannelAssign(params: {
  channelId: string;
  fromBotId: string;
  fromConvKey: string;
  targetBotId: string;
  task: string;
  expectedResult?: string;
  resources?: string[];
  wait?: boolean;
}): Promise<{ taskId: string; messageId: string; waited: boolean; ok: boolean; text: string; error?: string }> {
  const { channelId, fromBotId, fromConvKey, targetBotId, resources = [], wait = true } = params;
  if (fromBotId === targetBotId) throw new Error("不能将子任务分配给自己");
  const channel = getBotChannel(channelId);
  if (!channel || channel.archivedAt) throw new Error("频道不存在或已归档");
  const targetCb = getChannelBot(channelId, targetBotId);
  const targetBot = getBot(targetBotId);
  const fromBot = getBot(fromBotId);
  if (!targetCb || !targetBot || targetBot.archivedAt) throw new Error("目标 Bot 不在当前频道中或已不可用");

  const callerRun = activeRuns.get(fromConvKey);
  const depth = (callerRun?.depth ?? 0) + 1;
  const chain = [...(callerRun?.chain ?? [fromBotId]), targetBotId];
  if (depth > MAX_ASSIGN_DEPTH) throw new Error(`频道内协作层级已达上限（${MAX_ASSIGN_DEPTH}），请直接收口回答`);
  if ((callerRun?.chain ?? [fromBotId]).includes(targetBotId)) {
    throw new Error(`检测到频道内循环派单（${chain.join(" → ")}），已拦截`);
  }

  const rootTaskId = callerRun?.rootTaskId ?? callerRun?.taskId;
  if (rootTaskId && countRootTaskAssignments(rootTaskId) >= MAX_SUBTASKS_PER_ROOT) {
    throw new Error(`当前请求已派发 ${MAX_SUBTASKS_PER_ROOT} 个子任务，已达上限，请直接基于现有结果总结`);
  }

  const instruction = params.task.trim().slice(0, 8000);
  const expectedResult = (params.expectedResult || "完成子任务并给出清晰结论。").trim().slice(0, 2000);
  if (!instruction) throw new Error("子任务内容不能为空");

  const notice = appendChannelMessage({
    channelId,
    authorKind: "system",
    authorId: fromBotId,
    authorName: fromBot?.name || fromBotId,
    text: `**${fromBot?.name || fromBotId}** 向 **@${targetBot.name}** 派发子任务：${instruction.slice(0, 240)}${instruction.length > 240 ? "…" : ""}`,
    targetBotIds: [targetBotId],
    status: "completed",
  });

  const subtask = createChannelTask({
    channelId,
    ...(callerRun?.taskId ? { parentTaskId: callerRun.taskId } : {}),
    ...(rootTaskId ? { rootTaskId } : {}),
    ownerBotId: targetBotId,
    requestMsgId: notice.id,
    instruction,
    expectedResult,
    resources,
    state: "queued",
  });

  const promptText = buildChannelTurnPrompt({
    channel,
    cb: targetCb,
    triggerMsg: notice,
    upToSeq: notice.seq,
    directInstruction: `${instruction}\n\n期望产出：${expectedResult}`,
    senderLabel: `同频道成员「${fromBot?.name || fromBotId}」向你派发子任务（任务 ID: ${subtask.id}）`,
    isLeadRouting: false,
    extraGuidance: "请直接完成该子任务并在本轮输出结构化结果；结果会同时展示在频道中并回传给发起成员汇总。",
  });

  const dispatched = await dispatchToChannelBot({
    channel,
    botId: targetBotId,
    promptText,
    originName: `${fromBot?.name || fromBotId} 派单`,
    task: subtask,
    replyToId: notice.id,
    resources,
    chain,
    depth,
    wait,
  });

  if (wait && dispatched.result) {
    return {
      taskId: subtask.id,
      messageId: dispatched.messageId,
      waited: true,
      ok: dispatched.result.ok,
      text: dispatched.result.text,
      ...(dispatched.result.error ? { error: dispatched.result.error } : {}),
    };
  }
  return {
    taskId: subtask.id,
    messageId: dispatched.messageId,
    waited: false,
    ok: true,
    text: `已将子任务（${subtask.id}）异步派发给「${targetBot.name}」。`,
  };
}

/** 将整单任务转交给同频道另一位成员 Bot */
export async function executeChannelTransfer(params: {
  channelId: string;
  fromBotId: string;
  fromConvKey: string;
  targetBotId: string;
  task: string;
  expectedResult?: string;
  resources?: string[];
}): Promise<{ taskId: string; messageId: string }> {
  const res = await executeChannelAssign({ ...params, wait: false });
  return { taskId: res.taskId, messageId: res.messageId };
}

/** 向同频道另一位成员简短追问/核对（每根任务上限 2 次） */
export async function executeChannelReply(params: {
  channelId: string;
  fromBotId: string;
  fromConvKey: string;
  targetBotId: string;
  messageId?: string;
  text: string;
}): Promise<{ ok: boolean; answer: string; messageId: string; error?: string }> {
  const { channelId, fromBotId, fromConvKey, targetBotId, messageId } = params;
  if (fromBotId === targetBotId) throw new Error("只能向同频道的其他成员发起追问");
  const channel = getBotChannel(channelId);
  if (!channel || channel.archivedAt) throw new Error("频道不存在或已归档");
  const targetCb = getChannelBot(channelId, targetBotId);
  const targetBot = getBot(targetBotId);
  const fromBot = getBot(fromBotId);
  if (!targetCb || !targetBot || targetBot.archivedAt) throw new Error("目标 Bot 不在当前频道中");

  const question = params.text.trim().slice(0, 2000);
  if (!question) throw new Error("追问内容不能为空");

  const callerRun = activeRuns.get(fromConvKey);
  const rootKey = callerRun?.rootTaskId ?? callerRun?.messageId ?? fromConvKey;
  const used = rootReplyCounts.get(rootKey) ?? 0;
  if (used >= MAX_PEER_REPLIES_PER_ROOT) {
    throw new Error(`本轮请求已达到同频道互问次数上限（${MAX_PEER_REPLIES_PER_ROOT} 次），请基于已有信息直接完成回答`);
  }
  rootReplyCounts.set(rootKey, used + 1);
  if (rootReplyCounts.size > 500) {
    const firstKey = rootReplyCounts.keys().next().value;
    if (firstKey) rootReplyCounts.delete(firstKey);
  }

  const askMsg = appendChannelMessage({
    channelId,
    authorKind: "system",
    authorId: fromBotId,
    authorName: fromBot?.name || fromBotId,
    text: `**${fromBot?.name || fromBotId}** 向 **@${targetBot.name}** 追问：${question}`,
    ...(messageId ? { replyToId: messageId } : {}),
    targetBotIds: [targetBotId],
    status: "completed",
  });

  const promptText = buildChannelTurnPrompt({
    channel,
    cb: targetCb,
    triggerMsg: askMsg,
    upToSeq: askMsg.seq,
    directInstruction: question,
    senderLabel: `同频道成员「${fromBot?.name || fromBotId}」向你发起简短核对`,
    isLeadRouting: false,
    extraGuidance: "这是同频道成员的内部核对提问（不是用户的新需求）。请用简短清晰的答复直接回答对方问题，不要再调用 channel_reply / channel_assign / channel_transfer。",
  });

  const dispatched = await dispatchToChannelBot({
    channel,
    botId: targetBotId,
    promptText,
    originName: `${fromBot?.name || fromBotId} 追问`,
    replyToId: askMsg.id,
    chain: [...(callerRun?.chain ?? [fromBotId]), targetBotId],
    depth: (callerRun?.depth ?? 0) + 1,
    wait: true,
  });

  return {
    ok: dispatched.result?.ok ?? false,
    answer: dispatched.result?.text ?? "",
    messageId: dispatched.messageId,
    ...(dispatched.result?.error ? { error: dispatched.result.error } : {}),
  };
}

/** 从私聊 Bot 或其他会话把工作直接投递到指定频道 */
export async function executeSendToChannel(params: {
  userId: string;
  fromBotName?: string;
  channelId: string;
  text: string;
  targetBotIds?: string[];
  wait?: boolean;
}): Promise<{ channelName: string; messageId: string; botIds: string[]; results?: Array<{ botId: string; botName: string; ok: boolean; text: string }> }> {
  const { userId, fromBotName, channelId, targetBotIds, wait = false } = params;
  const user = getUser(userId);
  const channel = getBotChannel(channelId);
  if (!channel || channel.archivedAt) throw new Error("目标频道不存在或已归档");
  if (!canAccessBotChannel(user, channelId)) throw new Error("无权向该频道发送工作");

  const text = params.text.trim();
  if (!text) throw new Error("发送到频道的任务说明不能为空");

  const channelBots = listChannelBots(channelId);
  if (!channelBots.length) throw new Error("目标频道还没有添加任何成员 Bot");

  const resolved = resolveChannelRecipients({
    channel,
    channelBots,
    text,
    ...(targetBotIds ? { explicitBotIds: targetBotIds } : {}),
  });
  if (!resolved.botIds.length) throw new Error("目标频道中没有可用的成员 Bot");

  const senderName = fromBotName ? `${user?.name || userId}（经 ${fromBotName} 转交）` : (user?.name || userId);
  const userMsg = appendChannelMessage({
    channelId,
    authorKind: "user",
    authorId: userId,
    authorName: senderName,
    text,
    targetBotIds: resolved.botIds,
    status: "completed",
  });

  const isLeadRouting = resolved.reason === "lead" && channelBots.length > 1;
  const results: Array<{ botId: string; botName: string; ok: boolean; text: string }> = [];

  for (const botId of resolved.botIds) {
    const cb = getChannelBot(channelId, botId);
    const bot = getBot(botId);
    if (!cb || !bot) continue;
    const task = createChannelTask({
      channelId,
      ownerBotId: botId,
      requestMsgId: userMsg.id,
      instruction: text,
      expectedResult: "完成跨对话转交到本频道的工作并回复结论。",
      state: "queued",
    });
    const promptText = buildChannelTurnPrompt({
      channel,
      cb,
      triggerMsg: userMsg,
      upToSeq: userMsg.seq,
      directInstruction: text,
      senderLabel: `${senderName} 发来跨对话工作简报`,
      isLeadRouting,
    });
    const out = await dispatchToChannelBot({
      channel,
      botId,
      promptText,
      originName: senderName,
      task,
      replyToId: userMsg.id,
      chain: [botId],
      depth: 0,
      wait,
    });
    if (wait && out.result) {
      results.push({ botId, botName: bot.name, ok: out.result.ok, text: out.result.text });
    }
  }

  return {
    channelName: channel.name,
    messageId: userMsg.id,
    botIds: resolved.botIds,
    ...(wait ? { results } : {}),
  };
}

/** 定时任务发到频道时执行，并把结果写入统一频道消息流 */
export async function fireChannelScheduledTask(params: {
  channelId: string;
  botId?: string;
  taskTitle: string;
  promptText: string;
  smart: boolean;
}): Promise<{ ok: boolean; status: "notified" | "silent" | "error"; text: string; messageId?: string }> {
  const channel = getBotChannel(params.channelId);
  if (!channel || channel.archivedAt) {
    return { ok: false, status: "error", text: "目标频道不存在或已归档" };
  }
  const bots = listChannelBots(channel.id);
  const chosenBotId =
    (params.botId && bots.some((b) => b.botId === params.botId) ? params.botId : undefined) ??
    channel.leadBotId ??
    bots[0]?.botId;
  if (!chosenBotId) {
    return { ok: false, status: "error", text: "频道中没有成员 Bot" };
  }
  const cb = getChannelBot(channel.id, chosenBotId);
  if (!cb) return { ok: false, status: "error", text: "频道成员 Bot 丢失" };

  const triggerMsg = appendChannelMessage({
    channelId: channel.id,
    authorKind: "task",
    authorId: "task",
    authorName: `定时任务「${params.taskTitle}」`,
    text: params.promptText,
    targetBotIds: [chosenBotId],
    status: "completed",
  });

  const task = createChannelTask({
    channelId: channel.id,
    ownerBotId: chosenBotId,
    requestMsgId: triggerMsg.id,
    instruction: params.promptText,
    expectedResult: "完成定时任务检查并汇报结论。",
    state: "queued",
  });

  const fullPrompt = buildChannelTurnPrompt({
    channel,
    cb,
    triggerMsg,
    upToSeq: triggerMsg.seq,
    directInstruction: params.promptText,
    senderLabel: `频道定时任务「${params.taskTitle}」触发`,
    isLeadRouting: false,
  });

  const out = await dispatchToChannelBot({
    channel,
    botId: chosenBotId,
    promptText: fullPrompt,
    originName: `定时任务「${params.taskTitle}」`,
    task,
    replyToId: triggerMsg.id,
    chain: [chosenBotId],
    depth: 0,
    wait: true,
  });

  if (!out.result?.ok) {
    return { ok: false, status: "error", text: out.result?.error || out.result?.text || "执行失败", messageId: out.messageId };
  }
  const silent = params.smart && isSilentReply(out.result.text);
  const cleanText = stripSilentMark(out.result.text);
  if (silent && cleanText !== out.result.text) {
    updateChannelMessage(out.messageId, { text: cleanText || "（本次检查无更新）" });
  }
  return { ok: true, status: silent ? "silent" : "notified", text: cleanText, messageId: out.messageId };
}

// ---------- Hub 与 Interactions 实时事件桥接 ----------

function onHubEvent(env: EventEnvelope): void {
  const conv = getConversation(env.key);
  if (!conv || conv.botRole !== "channel" || !conv.botChannelId) return;
  const channelId = conv.botChannelId;
  const botId = conv.botId || getChannelBotByConvKey(env.key)?.botId;
  if (!botId) return;

  const ev = env.ev;

  if (ev.type === "turn_changes") {
    const active = activeRuns.get(env.key);
    if (active) {
      active.changes = ev.changes;
      return;
    }
    const lastId = lastCompletedMsgByConv.get(env.key);
    if (lastId) updateChannelMessage(lastId, { changes: ev.changes });
    return;
  }

  if (ev.type === "turn_start") {
    let run = activeRuns.get(env.key);
    if (!run) {
      const bot = getBot(botId);
      const placeholder = appendChannelMessage({
        channelId,
        authorKind: "bot",
        authorId: botId,
        authorName: bot?.name || botId,
        text: "",
        convKey: env.key,
        status: "streaming",
        steps: [],
      });
      run = {
        channelId,
        botId,
        convKey: env.key,
        messageId: placeholder.id,
        chain: [botId],
        depth: 0,
        text: "",
        steps: [],
        waiters: [],
        releaseLocks: () => {},
      };
      activeRuns.set(env.key, run);
    }
    return;
  }

  const run = activeRuns.get(env.key);
  if (!run) return;

  if (ev.type === "step") {
    run.steps.push({ kind: ev.kind, text: ev.text });
    if (run.steps.length > 80) run.steps = run.steps.slice(-80);
    botChannelEvents.emit("step", channelId, run.messageId, botId, ev.kind, ev.text);
    return;
  }

  if (ev.type === "delta") {
    run.text += ev.text;
    botChannelEvents.emit("delta", channelId, run.messageId, botId, ev.text);
    return;
  }

  if (ev.type === "text") {
    if (ev.text && ev.text.length >= run.text.length) run.text = ev.text;
    return;
  }

  if (ev.type === "result") {
    const finalText = ev.text || run.text;
    finalizeRun(env.key, {
      ok: true,
      text: finalText,
      ...(ev.footer ? { footer: ev.footer } : {}),
      ...(run.changes ? { changes: run.changes } : {}),
    });
    return;
  }

  if (ev.type === "error") {
    finalizeRun(env.key, {
      ok: false,
      text: run.text,
      error: ev.message || "执行出错",
    });
    return;
  }

  if (ev.type === "notice" && ev.interrupted) {
    finalizeRun(env.key, {
      ok: false,
      text: run.text || "已中断。",
      error: "已中断",
    });
    return;
  }

  if (ev.type === "state" && !ev.busy) {
    finalizeRun(env.key, {
      ok: false,
      text: run.text || "已结束",
      error: "已结束",
    });
  }
}

function onInteraction(ix: Interaction): void {
  const conv = getConversation(ix.convKey);
  if (!conv || conv.botRole !== "channel" || !conv.botChannelId) return;
  botChannelEvents.emit("interaction", conv.botChannelId, ix);
}

let started = false;

export function startBotChannelOrchestrator(): void {
  if (started) return;
  started = true;
  hub.on("event", onHubEvent);
  interactions.on("created", onInteraction);
  interactions.on("updated", onInteraction);
  interactions.on("settled", onInteraction);
}

export function stopBotChannelOrchestrator(): void {
  if (!started) return;
  started = false;
  hub.off("event", onHubEvent);
  interactions.off("created", onInteraction);
  interactions.off("updated", onInteraction);
  interactions.off("settled", onInteraction);
  for (const key of [...activeRuns.keys()]) {
    finalizeRun(key, { ok: false, text: activeRuns.get(key)?.text || "", error: "服务停止" });
  }
}
