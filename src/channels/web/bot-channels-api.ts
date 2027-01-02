// Bot 群组 Web REST API（/api/channels/*）。
import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  addBotToChannel,
  addChannelMemory,
  addChannelUser,
  archiveBotChannel,
  canAccessBotChannel,
  canManageBotChannel,
  channelMemoryScope,
  channelUserIds,
  createChannelTopic,
  engineSupportsReadOnlyTopic,
  ensureChannelBotConversation,
  getChannelBot,
  listChannelTopics,
  requireChannelTopic,
  updateChannelTopic,
  deleteChannelTopic,
  markChannelTopicRead,
  supportsReadOnlyTopic,
  clearChannelHistory,
  clearChannelMemories,
  countChannelMemories,
  createBotChannel,
  deleteBotChannel,
  deleteChannelMemory,
  deleteChannelMessage,
  getBotChannel,
  getBotChannelForUser,
  isChannelSharingBlocked,
  isSharedBotChannel,
  isMultiActorChannel,
  topicConvKey,
  latestChannelSeq,
  listBotChannelsForUser,
  listChannelBots,
  listChannelMemories,
  listChannelMessages,
  listChannelTasks,
  listChannelUsers,
  markChannelRead,
  readChannelMemoryLog,
  readChannelNotebook,
  removeBotFromChannel,
  removeChannelUser,
  resetChannelContext,
  restoreBotChannel,
  restoreChannelMemory,
  shareableUsersForChannel,
  undoChannelMemoryChange,
  updateBotChannel,
  updateChannelBot,
  updateChannelMemory,
  updateChannelNotebook,
  botChannelEvents,
  type BotChannel,
  type BotChannelBot,
  notifyChannelDynamicContextChanged,
  type BotChannelMessage,
  type BotChannelUser,
} from "../../core/bot-channels.js";
import { listUnsynthesizedItems, normalizeKind, readMemory } from "../../core/memory.js";
import { getMemoryItemEvidence } from "../../core/memory-evidence.js";
import {
  applyProfileCorrection,
  clearMemoryProfile,
  listMemoryProfileRevisions,
  readMemoryProfile,
  restoreMemoryProfileRevision,
} from "../../core/memory-profile.js";
import { pickDriver, synthesizeChannelProfileNow } from "../../core/memory-curator.js";
import {
  cancelQueuedChannelMessage,
  channelBusyBotIds,
  channelDelegations,
  channelSchedule,
  channelTopicStates,
  inspectChannelTask,
  stopChannelTask,
  steerChannelTask,
  channelPendingInteractions,
  compactChannelContext,
  currentChannelRunOf,
  jumpChannelMessage,
  sendChannelMessage,
  stopChannelRuns,
} from "../../core/bot-channel-orchestrator.js";
import { botUnavailableReason, getBot, listBotsForUser, setBotDefaultEngine } from "../../core/bots.js";
import { listConversationToolAllows, revokeConversationToolAllow } from "../../core/approval-policy.js";
import { config } from "../../core/config.js";
import { claimMessage } from "../../core/idempotency.js";
import { hub } from "../../core/hub.js";
import { getConversation } from "../../core/store.js";
import { createTask, listChannelScheduledTasks } from "../../core/tasks.js";
import type { AttachmentInfo, SavedAttachment } from "../../core/types.js";
import { resolveUploadFile, saveBuffer, sniff, uploadKeyOf } from "../../core/uploads.js";
import { getUser, isAdmin, type User } from "../../core/users.js";
import { HttpError, readBody, readJsonBody, sendJson } from "./http.js";

function mapErr(err: unknown): never {
  if (err instanceof HttpError) throw err;
  throw new HttpError(400, err instanceof Error ? err.message : String(err));
}

/** 群组内暂存的上传附件：uploadId -> { channelId, attachment } */
const channelUploads = new Map<string, { channelId: string; attachment: SavedAttachment; at: number }>();

function resolveChannelUploads(channelId: string, ids: unknown): SavedAttachment[] {
  if (!Array.isArray(ids) || !ids.length) return [];
  const entries = ids.map((id) => (typeof id === "string" ? channelUploads.get(id) : undefined));
  const bad = entries.filter((e) => !e || e.channelId !== channelId || !fs.existsSync(e.attachment.path)).length;
  if (bad > 0) throw new HttpError(410, `有 ${bad} 个附件已失效，请重新上传`);
  return entries.map((e) => e!.attachment);
}

/** 撤销排队群组消息时，将原附件重新注册为有效 uploadId 供编辑重发。 */
function restoreChannelDraftUploads(channelId: string, files: readonly AttachmentInfo[]) {
  let missing = 0;
  const expectedKey = `channel:${channelId}`;
  const restored = files.flatMap((file) => {
    const resolved = resolveUploadFile(file.path);
    if (!resolved || uploadKeyOf(resolved) !== expectedKey || !fs.existsSync(resolved)) {
      missing++;
      return [];
    }
    try {
      const head = Buffer.alloc(12);
      const fd = fs.openSync(resolved, "r");
      try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
      const size = fs.statSync(resolved).size;
      const attachment: SavedAttachment = { ...file, path: resolved, size, mediaType: sniff(head)?.mediaType };
      const id = `cu_${crypto.randomBytes(6).toString("hex")}`;
      channelUploads.set(id, { channelId, attachment, at: Date.now() });
      return [{
        id,
        name: file.name,
        kind: file.kind,
        size,
        path: resolved,
        ...(file.kind === "image" ? { url: `/api/file?path=${encodeURIComponent(resolved)}` } : {}),
      }];
    } catch {
      missing++;
      return [];
    }
  });
  return { uploads: restored, missing };
}

function buildChannelBotItem(
  channel: BotChannel,
  cb: BotChannelBot,
  enabled: readonly string[],
  topics: readonly { id: string }[] = [],
  viewerUserId?: string,
) {
  const bot = getBot(cb.botId);
  const convInfo = hub.info(cb.convKey);
  const expert = convInfo?.expert;
  const model = convInfo?.runtimeModel || convInfo?.model;
  const effort = convInfo?.runtimeEffort || convInfo?.effort;
  const topicEngines: Record<string, { agent: string; model?: string; effort?: string; fastModel?: string }> = {};
  for (const t of topics) {
    const tInfo = hub.info(topicConvKey(cb.convKey, t.id));
    if (!tInfo) continue;
    const tModel = tInfo.runtimeModel || tInfo.model;
    const tEffort = tInfo.runtimeEffort || tInfo.effort;
    topicEngines[t.id] = {
      agent: tInfo.agent,
      ...(tModel ? { model: tModel } : {}),
      ...(tEffort ? { effort: tEffort } : {}),
      ...(tInfo.fastModel ? { fastModel: tInfo.fastModel } : {}),
    };
  }
  return {
    botId: cb.botId,
    name: bot?.name ?? "（已删除的 Bot）",
    description: bot?.description ?? "",
    ...(bot?.avatar ? { avatar: bot.avatar } : {}),
    soul: bot?.soul ?? "",
    expertId: bot?.expertId ?? "",
    ...(convInfo?.agent ? { agent: convInfo.agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(convInfo?.fastModel ? { fastModel: convInfo.fastModel } : {}),
    ...(Object.keys(topicEngines).length ? { topicEngines } : {}),
    ...(viewerUserId && bot ? { canSetDefault: bot.owner === viewerUserId } : {}),
    ...(convInfo?.usage ? { usage: convInfo.usage } : {}),
    ...(convInfo?.context ? { context: convInfo.context } : {}),
    expert,
    convKey: cb.convKey,
    isLead: channel.leadBotId === cb.botId,
    roleNote: cb.roleNote,
    throughSeq: cb.throughSeq,
    summaryVersion: cb.summaryVersion,
    busy: channelBusyBotIds(channel.id).includes(cb.botId),
    unavailableReason: bot ? botUnavailableReason(bot, enabled) : "该 Bot 已被删除",
    addedAt: cb.addedAt,
  };
}

function mergeChannelUsage(botItems: Array<{ usage?: { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number; costUsd?: number; at?: number } }>) {
  let input = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let reasoning = 0;
  let costUsd = 0;
  let hasCost = false;
  let at = 0;
  let any = false;
  for (const item of botItems) {
    const u = item.usage;
    if (!u) continue;
    any = true;
    input += u.input || 0;
    cacheRead += u.cacheRead || 0;
    cacheWrite += u.cacheWrite || 0;
    output += u.output || 0;
    reasoning += u.reasoning || 0;
    if (typeof u.costUsd === "number") {
      costUsd += u.costUsd;
      hasCost = true;
    }
    if (typeof u.at === "number" && u.at > at) at = u.at;
  }
  if (!any) return undefined;
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    ...(hasCost ? { costUsd } : {}),
    ...(at ? { at } : {}),
  };
}

export function buildChannelSummary(
  userId: string,
  channel: BotChannel,
  membership: BotChannelUser,
  bots: BotChannelBot[],
  users: BotChannelUser[],
) {
  const enabled = hub.enabledAgents().map((d) => d.id);
  const busyBots = channelBusyBotIds(channel.id);
  const pending = channelPendingInteractions(channel.id, userId);
  const allTopics = listChannelTopics(channel.id, { includeArchived: true });
  const states = channelTopicStates(channel.id, userId);
  const mainState = states.get(null)!;
  const topics = allTopics.filter(t => !t.archivedAt).map(t => ({
    ...t, busy: false, unreadCount: 0, pendingCount: 0, ...states.get(t.id),
    canDelete: channel.owner === userId || t.createdBy === userId,
  }));
  const unread = topics.reduce((n, t) => n + t.unreadCount, mainState.unreadCount);
  const latestMsgs = listChannelMessages(channel.id, { limit: 1 });
  const lastMsg = latestMsgs[0];
  const botItems = bots.map((cb) => buildChannelBotItem(channel, cb, enabled, topics, userId));
  const usage = mergeChannelUsage(botItems);
  return {
    id: channel.id,
    owner: channel.owner,
    name: channel.name,
    title: channel.title,
    instructions: channel.instructions,
    icon: channel.icon,
    color: channel.color,
    ...(channel.avatar ? { avatar: channel.avatar } : {}),
    ...(channel.cwd ? { cwd: channel.cwd } : {}),
    folders: channel.folders,
    ...(channel.leadBotId ? { leadBotId: channel.leadBotId } : {}),
    isolated: channel.isolated,
    autoRoute: channel.autoRoute,
    ...(channel.feishuChatId ? { feishuChatId: channel.feishuChatId } : {}),
    ...(channel.feishuBotId ? { feishuBotId: channel.feishuBotId } : {}),
    commands: channel.commands,
    ...(channel.archivedAt ? { archivedAt: channel.archivedAt } : {}),
    isOwner: membership.role === "owner",
    isShared: users.length > 1,
    sharingBlocked: isChannelSharingBlocked(channel.id),
    botCount: bots.length,
    userCount: users.length,
    bots: botItems,
    ...(usage ? { usage } : {}),
    busy: busyBots.length > 0,
    busyBotIds: busyBots,
    pendingCount: pending.length,
    mainState,
    topics,
    archivedTopicCount: allTopics.length - topics.length,
    canReadOnlyTopic: bots.some(cb => supportsReadOnlyTopic(cb, enabled)),
    unreadCount: unread,
    latestSeq: latestChannelSeq(channel.id),
    resetSeq: channel.resetSeq,
    summaryVersion: channel.summaryVersion,
    ...(lastMsg
      ? {
          lastMessage: {
            seq: lastMsg.seq,
            authorName: lastMsg.authorName,
            authorKind: lastMsg.authorKind,
            text: lastMsg.text.slice(0, 120),
            createdAt: lastMsg.createdAt,
          },
        }
      : {}),
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
  };
}

export function listChannelSummariesForUser(userId: string, includeArchived = false) {
  return listBotChannelsForUser(userId, { includeArchived }).map(({ channel, membership, bots, users }) =>
    buildChannelSummary(userId, channel, membership, bots, users),
  );
}

// 刷新或翻页时补齐尚未落库的流式正文，避免协作进行中只剩占位消息。
function withLiveContent(message: BotChannelMessage): BotChannelMessage {
  if (message.status !== "streaming" || !message.convKey) return message;
  const run = currentChannelRunOf(message.convKey);
  return run?.messageId === message.id ? { ...message, text: run.text, steps: run.steps } : message;
}

// 群组 Bot 引擎会话不走个人会话 API，只暴露当前单人群、当前话题中本人的授权。
function channelAllows(user: User, channelId: string, topicId?: string | null) {
  if (!canAccessBotChannel(user, channelId) || isMultiActorChannel(channelId)) return [];
  return listChannelBots(channelId).flatMap(bot => {
    const key = topicConvKey(bot.convKey, topicId ?? undefined);
    return listConversationToolAllows(key)
      .filter(a => a.actorId === user.id)
      .map(({ toolKey, label }) => ({ botId: bot.botId, toolKey, label }));
  });
}

function buildChannelDetail(user: User, channelId: string, topicId?: string | null) {
  const found = getBotChannelForUser(user.id, channelId);
  if (!found) throw new HttpError(404, "群组不存在或无权访问");
  const { channel, membership, bots, users } = found;
  const enabled = hub.enabledAgents().map((d) => d.id);
  const summary = buildChannelSummary(user.id, channel, membership, bots, users);
  const messages = listChannelMessages(channel.id, { topicId, limit: 80 });
  const notebook = readChannelNotebook(channel.id);
  const memories = listChannelMemories(channel.id);
  const memoryCounts = countChannelMemories(channel.id);
  const memScope = channelMemoryScope(channel.id);
  const memoryProfile = memScope ? readMemoryProfile(memScope) : undefined;
  const memoryUnsynthesizedCount = memScope ? listUnsynthesizedItems(memScope).length : 0;
  const tasks = listChannelTasks(channel.id, 40);
  const scheduledTasks = listChannelScheduledTasks(channel.id);
  const pending = channelPendingInteractions(channel.id, user.id);
  const members = users.map((u) => {
    const info = getUser(u.userId);
    return {
      userId: u.userId,
      name: info?.name ?? u.userId,
      role: u.role,
      userRole: info?.role ?? "member",
      readSeq: u.readSeq,
      joinedAt: u.joinedAt,
    };
  });
  const memberBotIds = new Set(bots.map((b) => b.botId));
  const availableBots =
    membership.role === "owner"
      ? listBotsForUser(user.id)
          .filter(({ bot }) => !memberBotIds.has(bot.id) && !botUnavailableReason(bot, enabled))
          .map(({ bot }) => ({ id: bot.id, name: bot.name, description: bot.description, avatar: bot.avatar, soul: bot.soul.slice(0, 120) }))
      : [];
  const shareableUsers = membership.role === "owner" ? shareableUsersForChannel(user.id, channel.id) : [];
  const feishuBots = isAdmin(user)
    ? config().feishu.bots.filter((b) => b.enabled).map((b) => ({ id: b.id, name: b.name }))
    : [];

  return {
    serverTime: Date.now(),
    channel: summary,
    sessionAllows: channelAllows(user, channelId, topicId),
    summaryText: channel.summaryText,
    summaryThroughSeq: channel.summaryThroughSeq,
    messages: messages.map(withLiveContent),
    hasMore: messages.length > 0 && listChannelMessages(channel.id, { topicId, beforeSeq: messages[0]!.seq, limit: 1 }).length > 0,
    notebook,
    memories,
    memoryCounts,
    ...(memoryProfile ? { memoryProfile } : {}),
    memoryUnsynthesizedCount,
    tasks,
    schedule: channelSchedule(channel.id),
    delegations: channelDelegations(channel.id),
    scheduledTasks,
    pending,
    members,
    availableBots,
    shareableUsers,
    feishuBots,
  };
}

export async function handleBotChannelsApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  user: User,
): Promise<void> {
  const p = url.pathname;
  const method = req.method ?? "GET";

  // GET /api/channels
  if (p === "/api/channels" && method === "GET") {
    const includeArchived = url.searchParams.get("archived") === "1";
    sendJson(res, 200, { channels: listChannelSummariesForUser(user.id, includeArchived) });
    return;
  }

  // POST /api/channels
  if (p === "/api/channels" && method === "POST") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const enabled = hub.enabledAgents().map((d) => d.id);
      const created = createBotChannel(
        user.id,
        {
          name: String(body.name ?? ""),
          ...(body.title !== undefined ? { title: String(body.title) } : {}),
          ...(body.instructions !== undefined ? { instructions: String(body.instructions) } : {}),
          ...(body.icon !== undefined ? { icon: String(body.icon) } : {}),
          ...(body.color !== undefined ? { color: String(body.color) } : {}),
          ...(body.avatar !== undefined ? { avatar: String(body.avatar) } : {}),
          ...(body.cwd !== undefined ? { cwd: String(body.cwd) } : {}),
          ...(Array.isArray(body.folders) ? { folders: body.folders.map(String) } : {}),
          ...(Array.isArray(body.botIds) ? { botIds: body.botIds.map(String) } : {}),
          ...(body.leadBotId !== undefined ? { leadBotId: String(body.leadBotId) } : {}),
          ...(body.isolated !== undefined ? { isolated: body.isolated !== false } : {}),
          ...(body.autoRoute !== undefined ? { autoRoute: body.autoRoute !== false } : {}),
          ...(body.feishuChatId !== undefined ? { feishuChatId: String(body.feishuChatId) } : {}),
          ...(body.feishuBotId !== undefined ? { feishuBotId: String(body.feishuBotId) } : {}),
        },
        enabled,
      );
      const found = getBotChannelForUser(user.id, created.id)!;
      sendJson(res, 201, {
        channel: buildChannelSummary(user.id, found.channel, found.membership, found.bots, found.users),
      });
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  const m = /^\/api\/channels\/([^/]+)(?:\/(.*))?$/.exec(p);
  if (!m) throw new HttpError(404, "未找到接口");
  const channelId = decodeURIComponent(m[1]!);
  const sub = m[2] ?? "";

  const rawTopic = url.searchParams.get("topicId");
  const topicId = rawTopic === null ? undefined : rawTopic === "main" || !rawTopic ? null : rawTopic;
  if (sub === "session-allows" && method === "DELETE") {
    const grant = channelAllows(user, channelId, topicId).find(a =>
      a.botId === url.searchParams.get("botId") && a.toolKey === url.searchParams.get("toolKey"));
    if (!grant) throw new HttpError(404, "放行已失效或无权操作");
    const bot = listChannelBots(channelId).find(b => b.botId === grant.botId)!;
    revokeConversationToolAllow(topicConvKey(bot.convKey, topicId ?? undefined), grant.toolKey);
    sendJson(res, 200, { ok: true });
    return;
  }
  const topicRoute = /^topics(?:\/([^/]+))?$/.exec(sub);
  if (topicRoute) {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const id = topicRoute[1] && decodeURIComponent(topicRoute[1]);
    try {
      if (!id && method === "GET") {
        const archived = url.searchParams.get("archived") === "1";
        const owner = getBotChannel(channelId)?.owner;
        const topics = listChannelTopics(channelId, { includeArchived: archived })
          .filter(t => !!t.archivedAt === archived)
          .map(t => ({ ...t, canDelete: owner === user.id || t.createdBy === user.id }));
        sendJson(res, 200, { topics });
      } else if (id && method === "DELETE") {
        deleteChannelTopic(user.id, channelId, id);
        sendJson(res, 200, { ok: true });
      } else if ((!id && method === "POST") || (id && method === "PATCH")) {
        const body = await readJsonBody<Record<string, unknown>>(req);
        const { title, mode, archived } = body;
        if (title !== undefined && typeof title !== "string") throw new HttpError(400, "无效的话题标题");
        if (archived !== undefined && typeof archived !== "boolean") throw new HttpError(400, "无效的归档状态");
        if (mode !== undefined && mode !== "read" && mode !== "ask" && mode !== "topic") throw new HttpError(400, "未知的话题模式");
        const topic = id ? updateChannelTopic(user.id, channelId, id, { title, archived })
          : createChannelTopic(user.id, channelId, { title, mode }, hub.enabledAgents().map(d => d.id));
        sendJson(res, 200, { topic });
      } else throw new HttpError(404, "未找到接口");
    } catch (err) { mapErr(err); }
    return;
  }

  // GET /api/channels/:id
  if (!sub && method === "GET") {
    sendJson(res, 200, buildChannelDetail(user, channelId, topicId));
    return;
  }

  // PATCH /api/channels/:id
  if (!sub && method === "PATCH") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      updateBotChannel(user.id, channelId, {
        ...(body.name !== undefined ? { name: String(body.name) } : {}),
        ...(body.title !== undefined ? { title: String(body.title) } : {}),
        ...(body.instructions !== undefined ? { instructions: String(body.instructions) } : {}),
        ...(body.icon !== undefined ? { icon: String(body.icon) } : {}),
        ...(body.color !== undefined ? { color: String(body.color) } : {}),
        ...(body.avatar !== undefined ? { avatar: body.avatar === null ? null : String(body.avatar) } : {}),
        ...(body.cwd !== undefined ? { cwd: body.cwd === null ? null : String(body.cwd) } : {}),
        ...(Array.isArray(body.folders) ? { folders: body.folders.map(String) } : {}),
        ...(body.leadBotId !== undefined ? { leadBotId: body.leadBotId === null ? null : String(body.leadBotId) } : {}),
        ...(body.isolated !== undefined ? { isolated: body.isolated === true } : {}),
        ...(body.autoRoute !== undefined ? { autoRoute: body.autoRoute === true } : {}),
        ...(body.feishuChatId !== undefined ? { feishuChatId: body.feishuChatId === null ? null : String(body.feishuChatId) } : {}),
        ...(body.feishuBotId !== undefined ? { feishuBotId: body.feishuBotId === null ? null : String(body.feishuBotId) } : {}),
        ...(body.commands !== undefined ? { commands: body.commands } : {}),
      });
      sendJson(res, 200, buildChannelDetail(user, channelId));
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // DELETE /api/channels/:id
  if (!sub && method === "DELETE") {
    try {
      const ok = deleteBotChannel(user.id, channelId);
      if (!ok) throw new HttpError(404, "群组不存在");
      sendJson(res, 200, { ok: true });
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // POST /api/channels/:id/archive | /restore
  if (sub === "archive" && method === "POST") {
    try {
      archiveBotChannel(user.id, channelId);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  if (sub === "restore" && method === "POST") {
    try {
      restoreBotChannel(user.id, channelId);
      sendJson(res, 200, buildChannelDetail(user, channelId));
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // GET /api/channels/:id/messages
  if (sub === "messages" && method === "GET") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const beforeSeq = url.searchParams.get("beforeSeq") ? Number(url.searchParams.get("beforeSeq")) : undefined;
    const afterSeq = url.searchParams.get("afterSeq") ? Number(url.searchParams.get("afterSeq")) : undefined;
    const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 60;
    const messages = listChannelMessages(channelId, {
      topicId,
      ...(beforeSeq && Number.isFinite(beforeSeq) ? { beforeSeq } : {}),
      ...(afterSeq && Number.isFinite(afterSeq) ? { afterSeq } : {}),
      ...(Number.isFinite(limit) ? { limit } : {}),
    });
    const hasMore = messages.length > 0 && listChannelMessages(channelId, { topicId, beforeSeq: messages[0]!.seq, limit: 1 }).length > 0;
    sendJson(res, 200, { messages: messages.map(withLiveContent), hasMore });
    return;
  }

  // POST /api/channels/:id/messages
  if (sub === "messages" && method === "POST") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    if (body?.clientMsgId !== undefined && !canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    let claim: ReturnType<typeof claimMessage> | undefined;
    let accepted = false;
    try {
      claim = claimMessage(user.id, "channel:" + channelId, body.clientMsgId);
      if (claim.duplicate) return sendJson(res, 200, claim.duplicate);
      if (body.mode !== undefined && !["read", "ask", "queue", "topic"].includes(String(body.mode))) {
        throw new HttpError(400, "未知的消息处理方式");
      }
      if (body.topicId !== undefined && typeof body.topicId !== "string") throw new HttpError(400, "无效的话题");
      const attachments = resolveChannelUploads(channelId, body.uploads);
      const targetBotIds = Array.isArray(body.targetBotIds) ? body.targetBotIds.map(String).filter(Boolean) : undefined;
      const replyToId = typeof body.replyToId === "string" && body.replyToId.trim() ? body.replyToId.trim() : undefined;
      const resData = await sendChannelMessage({
        onAccepted: () => { accepted = true; },
        channelId,
        userId: user.id,
        text: String(body.text ?? ""),
        topicId: body.topicId,
        mode: body.mode === "topic" || body.mode === "read" || body.mode === "ask" ? body.mode : "queue",
        attachments,
        ...(targetBotIds?.length ? { targetBotIds } : {}),
        ...(replyToId ? { replyToId } : {}),
        ...(typeof body.quoteText === "string" ? { quoteText: body.quoteText } : {}),
      });
      if (Array.isArray(body.uploads)) for (const id of body.uploads) channelUploads.delete(id);
      sendJson(res, 200, claim.complete(resData));
    } catch (err) {
      if (!accepted) claim?.cancel();
      mapErr(err);
    }
    return;
  }

  const taskControl = /^tasks\/([^/]+)\/(steer|stop|inspect)$/.exec(sub);
  if (taskControl && method === "POST") {
    const taskId = decodeURIComponent(taskControl[1]!);
    const body = await readJsonBody<Record<string, unknown>>(req).catch(() => ({} as Record<string, unknown>));
    try {
      if (taskControl[2] === "steer") {
        if (typeof body.text !== "string" || !body.text.trim() || (Array.isArray(body.uploads) && body.uploads.length)) {
          throw new HttpError(400, "补充指令仅支持文本");
        }
        const message = await steerChannelTask(user.id, channelId, taskId, body.text);
        sendJson(res, 200, { message });
      } else if (taskControl[2] === "inspect") {
        const result = await inspectChannelTask(user.id, channelId, taskId);
        sendJson(res, 200, { ok: true, result });
      } else {
        await stopChannelTask(user.id, channelId, taskId);
        sendJson(res, 200, { ok: true });
      }
    } catch (err) { mapErr(err); }
    return;
  }

  // POST /api/channels/:id/messages/:msgId/jump （打断并发送 / 插队）
  const msgJumpMatch = /^messages\/([^/]+)\/jump$/.exec(sub);
  if (msgJumpMatch && method === "POST") {
    try {
      const { blockerIds } = await readJsonBody<{ blockerIds?: string[] }>(req);
      if (!Array.isArray(blockerIds) || !blockerIds.every(id => typeof id === "string")) {
        throw new HttpError(409, "缺少要打断的任务，请刷新后重试");
      }
      const result = await jumpChannelMessage(user.id, channelId, decodeURIComponent(msgJumpMatch[1]!), url.searchParams.get("taskId") || undefined, blockerIds);
      sendJson(res, 200, result);
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // POST /api/channels/:id/messages/:msgId/cancel-queued （撤销排队并回填编辑）
  const msgCancelMatch = /^messages\/([^/]+)\/cancel-queued$/.exec(sub);
  if (msgCancelMatch && method === "POST") {
    try {
      const { attachments, ...rest } = cancelQueuedChannelMessage(user.id, channelId, decodeURIComponent(msgCancelMatch[1]!), url.searchParams.get("taskId") || undefined);
      const { uploads: restoredUploads, missing } = restoreChannelDraftUploads(channelId, attachments);
      sendJson(res, 200, { ok: true, draft: { ...rest, uploads: restoredUploads, missing } });
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // DELETE /api/channels/:id/messages/:msgId
  const msgMatch = /^messages\/([^/]+)$/.exec(sub);
  if (msgMatch && method === "DELETE") {
    try {
      if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
      const messageId = decodeURIComponent(msgMatch[1]!);
      if (channelSchedule(channelId).some(t => t.messageId === messageId || ("replyId" in t && t.replyId === messageId))) {
        throw new HttpError(409, "请先停止对应任务或撤销排队，再删除消息");
      }
      const ok = deleteChannelMessage(user.id, channelId, messageId);
      if (!ok) throw new HttpError(404, "消息不存在");
      sendJson(res, 200, { ok: true });
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // POST /api/channels/:id/upload
  if (sub === "upload" && method === "POST") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const name = decodeURIComponent(url.searchParams.get("name") || "file");
    const mediaType = req.headers["content-type"]?.split(";")[0]?.trim() || undefined;
    const raw = await readBody(req, 50 * 1024 * 1024);
    const id = `cu_${crypto.randomBytes(6).toString("hex")}`;
    const attachment = saveBuffer({
      key: `channel:${channelId}`,
      data: raw,
      name,
      ...(mediaType ? { mediaType } : {}),
      subdir: id,
    });
    channelUploads.set(id, { channelId, attachment, at: Date.now() });
    // 顺手清理超过 6 小时的孤儿上传记录
    const cutoff = Date.now() - 6 * 3600_000;
    for (const [k, v] of channelUploads) if (v.at < cutoff) channelUploads.delete(k);
    sendJson(res, 200, {
      id,
      kind: attachment.kind,
      name: attachment.name,
      path: attachment.path,
      size: attachment.size,
    });
    return;
  }

  // POST /api/channels/:id/stop
  if (sub === "stop" && method === "POST") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const botId = typeof body.botId === "string" && body.botId.trim() ? body.botId.trim() : undefined;
      if (body.all === true && body.confirm !== channelId) throw new HttpError(400, "请确认停止本群组的所有任务");
      const stopped = stopChannelRuns(user.id, channelId, botId, body.all === true);
      sendJson(res, 200, { stopped });
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // POST /api/channels/:id/read
  if (sub === "read" && method === "POST") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const body = await readJsonBody<Record<string, unknown>>(req).catch(() => ({} as Record<string, unknown>));
    const seq = typeof body.seq === "number" && Number.isFinite(body.seq) ? body.seq : undefined;
    if (body.topicId != null && typeof body.topicId !== "string") throw new HttpError(400, "无效的话题");
    try {
      const readSeq = body.topicId && body.topicId !== "main"
        ? markChannelTopicRead(user.id, channelId, body.topicId, seq)
        : markChannelRead(user.id, channelId, seq);
      sendJson(res, 200, { readSeq });
    } catch (err) { mapErr(err); }
    return;
  }

  // POST /api/channels/:id/bots
  if (sub === "bots" && method === "POST") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const botId = String(body.botId ?? "").trim();
      if (!botId) throw new Error("请选择要加入群组的 Bot");
      const roleNote = typeof body.roleNote === "string" ? body.roleNote : "";
      const enabled = hub.enabledAgents().map((d) => d.id);
      addBotToChannel(user.id, channelId, botId, roleNote, enabled);
      sendJson(res, 200, buildChannelDetail(user, channelId));
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  const botEngineMatch = /^bots\/([^/]+)\/engine$/.exec(sub);
  if (botEngineMatch && method === "POST") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const body = await readJsonBody<{
      agent?: string;
      model?: string;
      effort?: string;
      fastModel?: string;
      topicId?: string | null;
      setAsBotDefault?: boolean;
    }>(req);
    const botId = decodeURIComponent(botEngineMatch[1]!);
    const channel = getBotChannel(channelId);
    if (!channel || channel.archivedAt) throw new HttpError(404, "群组不存在");
    const member = getChannelBot(channelId, botId);
    if (!member) throw new HttpError(404, "该 Bot 不在此群组中");
    const bot = getBot(botId);
    if (!bot || bot.archivedAt) throw new HttpError(404, "Bot 不存在或已归档");
    const targetAgent = typeof body.agent === "string" ? body.agent.trim() : "";
    if (!targetAgent) throw new HttpError(400, "请指定要切换的引擎");
    const topicId = typeof body.topicId === "string" && body.topicId.trim() ? body.topicId.trim() : undefined;
    if (topicId) {
      let topic;
      try {
        topic = requireChannelTopic(user.id, channelId, topicId);
      } catch (err) {
        mapErr(err);
      }
      if ((topic.mode === "read" || topic.mode === "ask") && !engineSupportsReadOnlyTopic(targetAgent)) {
        throw new HttpError(400, "所选引擎暂不支持只读或问答话题");
      }
    }
    const convKey = ensureChannelBotConversation(channel, bot, topicId);
    const switched = await hub
      .switchEngine(convKey, {
        agent: targetAgent,
        ...(body.model !== undefined ? { model: String(body.model) } : {}),
        ...(body.effort !== undefined ? { effort: String(body.effort) } : {}),
        ...(body.fastModel !== undefined ? { fastModel: String(body.fastModel) } : {}),
        actorId: user.id,
      })
      .catch((err: Error) => {
        throw new HttpError(400, err.message);
      });
    let defaultUpdated = false;
    if (body.setAsBotDefault) {
      if (bot.owner !== user.id) throw new HttpError(403, "只有 Bot 所有者可以修改默认引擎");
      try {
        setBotDefaultEngine(
          user.id,
          botId,
          targetAgent,
          hub.enabledAgents().map((d) => d.id),
        );
        defaultUpdated = true;
      } catch (err) {
        mapErr(err);
      }
    }
    botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
    sendJson(res, 200, {
      ...switched,
      defaultUpdated,
      ...buildChannelDetail(user, channelId, topicId),
    });
    return;
  }

  const botMatch = /^bots\/([^/]+)$/.exec(sub);
  if (botMatch && method === "PATCH") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      updateChannelBot(user.id, channelId, decodeURIComponent(botMatch[1]!), {
        ...(body.roleNote !== undefined ? { roleNote: String(body.roleNote) } : {}),
        ...(body.isLead !== undefined ? { isLead: body.isLead === true } : {}),
      });
      sendJson(res, 200, buildChannelDetail(user, channelId));
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  if (botMatch && method === "DELETE") {
    try {
      removeBotFromChannel(user.id, channelId, decodeURIComponent(botMatch[1]!));
      sendJson(res, 200, buildChannelDetail(user, channelId));
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // POST /api/channels/:id/members | DELETE /api/channels/:id/members/:userId
  if (sub === "members" && method === "POST") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const targetUserId = String(body.userId ?? "").trim();
      if (!targetUserId) throw new Error("请选择要邀请的成员");
      addChannelUser(user.id, channelId, targetUserId);
      sendJson(res, 200, buildChannelDetail(user, channelId));
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  const memberMatch = /^members\/([^/]+)$/.exec(sub);
  if (memberMatch && method === "DELETE") {
    try {
      const targetUserId = decodeURIComponent(memberMatch[1]!);
      removeChannelUser(user.id, channelId, targetUserId);
      if (targetUserId === user.id) {
        sendJson(res, 200, { ok: true, left: true });
      } else {
        sendJson(res, 200, buildChannelDetail(user, channelId));
      }
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // PUT /api/channels/:id/notebook
  if (sub === "notebook" && method === "PUT") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const notebook = updateChannelNotebook(channelId, String(body.content ?? ""), user.id);
      sendJson(res, 200, { notebook });
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // GET/POST/DELETE /api/channels/:id/memories | PATCH/DELETE/POST /api/channels/:id/memories/:memId...
  if (sub === "memories" && method === "GET") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const viewParam = url.searchParams.get("view");
    const view = viewParam === "archive" || viewParam === "trash" || viewParam === "core" || viewParam === "active" ? viewParam : "live";
    const sc = channelMemoryScope(channelId);
    sendJson(res, 200, {
      memories: listChannelMemories(channelId, view),
      counts: countChannelMemories(channelId),
      ...(sc ? { profile: readMemoryProfile(sc), revisions: listMemoryProfileRevisions(sc, 15), unsynthesizedCount: listUnsynthesizedItems(sc).length } : {}),
    });
    return;
  }
  if (sub === "memories" && method === "POST") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const tier = body.tier === "core" || body.tier === "active" ? body.tier : undefined;
      const kind = body.kind !== undefined ? normalizeKind(body.kind) : undefined;
      const memory = addChannelMemory(channelId, String(body.text ?? ""), "manual", user.id, {
        ...(tier ? { tier } : {}),
        ...(kind ? { kind } : {}),
      });
      sendJson(res, 201, { memory, memories: listChannelMemories(channelId), counts: countChannelMemories(channelId) });
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  if (sub === "memories" && method === "DELETE") {
    const ch = getBotChannel(channelId);
    if (!ch || !canManageBotChannel(user, ch)) throw new HttpError(403, "只有群组创建者可以清空群组记忆");
    clearChannelMemories(channelId);
    sendJson(res, 200, { ok: true, memories: [], counts: countChannelMemories(channelId) });
    return;
  }
  if (sub === "memories/log" && method === "GET") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const before = Number(url.searchParams.get("before"));
    sendJson(res, 200, { log: readChannelMemoryLog(channelId, { limit: 30, ...(before > 0 ? { before } : {}) }) });
    return;
  }
  const chLogUndo = /^memories\/log\/(\d+)\/undo$/.exec(sub);
  if (chLogUndo && method === "POST") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    try {
      const entry = undoChannelMemoryChange(channelId, Number(chLogUndo[1]));
      sendJson(res, 200, { entry, memories: listChannelMemories(channelId), counts: countChannelMemories(channelId) });
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  const memEvMatch = /^memories\/([^/]+)\/evidence$/.exec(sub);
  if (memEvMatch && method === "GET") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const sc = channelMemoryScope(channelId);
    const detail = sc ? getMemoryItemEvidence(sc, decodeURIComponent(memEvMatch[1]!)) : undefined;
    if (!detail) throw new HttpError(404, "记忆不存在");
    sendJson(res, 200, detail);
    return;
  }
  const memRestoreMatch = /^memories\/([^/]+)\/restore$/.exec(sub);
  if (memRestoreMatch && method === "POST") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    try {
      const memory = restoreChannelMemory(channelId, decodeURIComponent(memRestoreMatch[1]!), "user");
      sendJson(res, 200, { memory, memories: listChannelMemories(channelId), counts: countChannelMemories(channelId) });
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  const memMatch = /^memories\/([^/]+)$/.exec(sub);
  if (memMatch && method === "PATCH") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const tier = body.tier === "core" || body.tier === "active" || body.tier === "archive" ? body.tier : undefined;
      if (body.tier !== undefined && !tier) throw new Error("tier 只能是 core、active 或 archive");
      const kind = body.kind !== undefined ? normalizeKind(body.kind) : undefined;
      const memory = updateChannelMemory(
        channelId,
        decodeURIComponent(memMatch[1]!),
        {
          ...(typeof body.text === "string" ? { text: body.text } : {}),
          ...(tier ? { tier } : {}),
          ...(kind ? { kind } : {}),
        },
        "user",
      );
      sendJson(res, 200, { memory, memories: listChannelMemories(channelId), counts: countChannelMemories(channelId) });
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  if (memMatch && method === "DELETE") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const ok = deleteChannelMemory(channelId, decodeURIComponent(memMatch[1]!), "user");
    if (!ok) throw new HttpError(404, "记忆不存在");
    sendJson(res, 200, { ok: true, memories: listChannelMemories(channelId), counts: countChannelMemories(channelId) });
    return;
  }

  // 群组 L2 综合记忆文档（MEMORY.md）接口
  if (sub === "memory-profile" && method === "GET") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const sc = channelMemoryScope(channelId);
    if (!sc) throw new HttpError(404, "群组不存在");
    sendJson(res, 200, {
      profile: readMemoryProfile(sc),
      revisions: listMemoryProfileRevisions(sc, 15),
      unsynthesizedCount: listUnsynthesizedItems(sc).length,
    });
    return;
  }
  if (sub === "memory-profile/synthesize" && method === "POST") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    try {
      const outcome = await synthesizeChannelProfileNow(user.id, channelId);
      const sc = channelMemoryScope(channelId)!;
      sendJson(res, 200, { ...outcome, revisions: listMemoryProfileRevisions(sc, 15) });
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  if (sub === "memory-profile/correct" && method === "POST") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const ch = getBotChannel(channelId);
    const sc = channelMemoryScope(channelId);
    if (!ch || !sc) throw new HttpError(404, "群组不存在");
    const body = await readJsonBody<{ mode?: unknown; selectedText?: unknown; correction?: unknown; citedItemIds?: unknown; recompile?: unknown }>(req);
    const mode = body.mode === "forbid" ? "forbid" : "correct";
    const memCfg = readMemory(user.id).curate;
    const driver = body.recompile === false ? undefined : pickDriver(user.id, memCfg);
    const model = memCfg.consolidateModel || memCfg.model || undefined;
    try {
      const result = await applyProfileCorrection(sc, {
        mode,
        selectedText: String(body.selectedText ?? ""),
        ...(typeof body.correction === "string" ? { correction: body.correction } : {}),
        ...(Array.isArray(body.citedItemIds) ? { citedItemIds: body.citedItemIds.map(String) } : {}),
        ...(driver ? { driver } : {}),
        ...(model ? { model } : {}),
        channelName: ch.name,
        channelInstructions: ch.instructions,
      });
      notifyChannelDynamicContextChanged(channelId);
      sendJson(res, 200, {
        ...result,
        revisions: listMemoryProfileRevisions(sc, 15),
        memories: listChannelMemories(channelId),
        counts: countChannelMemories(channelId),
      });
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  const chProfRestore = /^memory-profile\/revisions\/(\d+)\/restore$/.exec(sub);
  if (chProfRestore && method === "POST") {
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const sc = channelMemoryScope(channelId);
    if (!sc) throw new HttpError(404, "群组不存在");
    try {
      const profile = restoreMemoryProfileRevision(sc, Number(chProfRestore[1]), "user");
      notifyChannelDynamicContextChanged(channelId);
      sendJson(res, 200, { profile, revisions: listMemoryProfileRevisions(sc, 15) });
    } catch (err) {
      mapErr(err);
    }
    return;
  }
  if (sub === "memory-profile" && method === "DELETE") {
    const ch = getBotChannel(channelId);
    if (!ch || !canManageBotChannel(user, ch)) throw new HttpError(403, "只有群组创建者可以清空综合记忆文档");
    const sc = channelMemoryScope(channelId)!;
    clearMemoryProfile(sc);
    notifyChannelDynamicContextChanged(channelId);
    sendJson(res, 200, { ok: true, profile: readMemoryProfile(sc), revisions: [] });
    return;
  }

  // POST /api/channels/:id/tasks — 在群组中新建定时任务
  if (sub === "tasks" && method === "POST") {
    const ch = getBotChannel(channelId);
    if (!ch || !canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const bots = listChannelBots(channelId);
      const chosenBotId =
        typeof body.botId === "string" && bots.some((b) => b.botId === body.botId)
          ? body.botId
          : ch.leadBotId ?? bots[0]?.botId;
      const chosenBot = chosenBotId ? getBot(chosenBotId) : undefined;
      const task = createTask(
        user.id,
        {
          title: body.title,
          prompt: body.prompt,
          schedule: body.schedule,
          notify: body.notify,
          push: body.push,
          expert: chosenBot?.expertId ?? "claude",
          ...(ch.cwd ? { cwd: ch.cwd } : {}),
          channelId,
          ...(chosenBotId ? { channelBotId: chosenBotId } : {}),
          ...(body.goalCondition ? { goalCondition: body.goalCondition } : {}),
        },
        "user",
      );
      sendJson(res, 201, { task, scheduledTasks: listChannelScheduledTasks(channelId) });
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // POST /api/channels/:id/reset — 开始新对话（插入分隔线）
  if (sub === "reset" && method === "POST") {
    try {
      const divider = resetChannelContext(user.id, channelId);
      sendJson(res, 200, { divider, ...buildChannelDetail(user, channelId) });
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // POST /api/channels/:id/compact — 压缩群组上下文
  if (sub === "compact" && method === "POST") {
    try {
      const resData = compactChannelContext(user.id, channelId);
      sendJson(res, 200, { compactedCount: resData.compactedCount, ...buildChannelDetail(user, channelId) });
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  // POST /api/channels/:id/clear-history — 清空群组聊天历史（保留配置、记忆与任务）
  if (sub === "clear-history" && method === "POST") {
    try {
      clearChannelHistory(user.id, channelId);
      sendJson(res, 200, buildChannelDetail(user, channelId));
    } catch (err) {
      mapErr(err);
    }
    return;
  }

  throw new HttpError(404, "未找到接口");
}
