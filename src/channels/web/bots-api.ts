// Bot Web REST API 与外部 Webhook 接收入口。
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  addBotMember,
  botConvKeysForUser,
  botUnavailableReason,
  createBot,
  createBotThread,
  defaultConvKeyForMember,
  deleteBot,
  deleteBotThread,
  effectiveBotToolsForUser,
  ensureDefaultConvKeyForMember,
  ensureMemberDmConv,
  getBotForUser,
  isAgyMonitoringRestricted,
  isBotSharingBlocked,
  listBotsForUser,
  listBotThreads,
  readNotebook,
  removeBotMember,
  rolloverBotConversation,
  shareableUsersForBot,
  tasksOfBotForUser,
  transferBotOwnership,
  updateBot,
  updateBotThread,
  updateNotebook,
  type Bot,
  type BotMember,
} from "../../core/bots.js";
import {
  buildSampleWebhookPayload,
  createTrigger,
  deleteTrigger,
  getTrigger,
  ingestWebhookEvent,
  listBotEvents,
  listTriggers,
  recordTriggerEvent,
  redactTrigger,
  retryBotEventDelivery,
  rotateTriggerSecret,
  updateTrigger,
  verifyWebhookToken,
} from "../../core/bot-triggers.js";
import { listBotActivities, recordBotActivity, type BotActivityKind } from "../../core/bot-activity.js";
import { countOpenBotRequests, listBotRequests, respondBotRequest, type RespondBotRequestAction } from "../../core/bot-requests.js";
import { taskTimeZone } from "../../core/task-schedule.js";
import { listBotRoutines, parseRoutineSentence } from "../../core/bot-routines.js";
import { drainBotRunner, pollHttpTrigger } from "../../core/bot-runner.js";
import { config } from "../../core/config.js";
import { hub } from "../../core/hub.js";
import { interactions } from "../../core/interactions.js";
import {
  addMemoryEntry,
  botScope,
  countScopedMemoryItems,
  listBotMemoryItems,
  listScopedMemoryItems,
  normalizeKind,
  readScopedMemoryLog,
  removeMemoryItem,
  restoreScopedMemoryItem,
  setScopedMemoryTier,
  undoScopedMemoryChange,
  updateScopedMemoryItem,
} from "../../core/memory.js";
import { getMemoryItemEvidence } from "../../core/memory-evidence.js";
import { GitError } from "../../core/git.js";
import { probeWorktree } from "../../core/worktree.js";
import { getConversation, listConversations, type Conversation } from "../../core/store.js";
import { pushOptions } from "../../core/tasks.js";
import { canUseFiles, getUser, type User } from "../../core/users.js";
import { getWeixinAccount } from "../../core/weixin-accounts.js";
import { resolveWeixinBoundBot } from "../weixin/conversation.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";

function mapErr(err: unknown): never {
  if (err instanceof HttpError) throw err;
  throw new HttpError(400, err instanceof Error ? err.message : String(err));
}

function threadSummary(c: Conversation, userId: string) {
  return {
    key: c.key, title: c.title, createdAt: c.createdAt, activeAt: c.activeAt,
    busy: hub.isBusyForDisplay(c.key),
    pending: interactions.listPending(c.key).length,
    unread: (c.resultAt ?? 0) > (c.resultReadAt?.[userId] ?? 0),
    ...(c.worktree ? { worktree: { branch: c.worktree.branch, baseBranch: c.worktree.baseBranch } } : {}),
    ...(c.botThreadArchivedAt ? { botThreadArchivedAt: c.botThreadArchivedAt } : {}),
  };
}

export function buildBotSummary(
  userId: string, bot: Bot, membership: BotMember, members: BotMember[],
  allThreads = listBotThreads(bot.id, userId, { includeArchived: true }),
) {
  const enabled = hub.enabledAgents().map((d) => d.id);
  const unavailable = botUnavailableReason(bot, enabled);
  let resolvedDmKey = membership.dmConvKey;
  if (membership.role === "member" && (!resolvedDmKey || !getConversation(resolvedDmKey) || getConversation(resolvedDmKey)!.hidden)) {
    try {
      resolvedDmKey = ensureMemberDmConv(bot.id, userId);
    } catch {
      // 引擎受限或历史不可用时保持原样
    }
  }
  const effectiveMembership: BotMember = resolvedDmKey !== membership.dmConvKey ? { ...membership, dmConvKey: resolvedDmKey } : membership;
  const mainConv = getConversation(bot.mainConvKey);
  const sharedConv = bot.sharedConvKey ? getConversation(bot.sharedConvKey) : undefined;
  const dmConv = effectiveMembership.dmConvKey ? getConversation(effectiveMembership.dmConvKey) : undefined;
  const primaryConv = (membership.role === "owner" ? mainConv : dmConv) ?? mainConv ?? sharedConv ?? dmConv;
  const expert = primaryConv ? hub.expertBadge(primaryConv) : { id: bot.expertId, name: bot.name, icon: "🤖", color: "#5b7cfa" };
  const threads = allThreads.filter((c) => !c.botThreadArchivedAt).map((c) => threadSummary(c, userId));
  const convKeys = botConvKeysForUser(bot, effectiveMembership, allThreads);
  const tasks = tasksOfBotForUser(bot, effectiveMembership, userId, convKeys);
  const triggers = listTriggers(bot.id);
  const nb = readNotebook(bot.id, userId);
  const busy = convKeys.some((k) => hub.isBusyForDisplay(k));
  const pending = convKeys.reduce((acc, k) => acc + interactions.listPending(k).length, 0);
  const activeAt = convKeys.reduce((latest, k) => Math.max(latest, getConversation(k)?.activeAt ?? 0), bot.updatedAt);
  const isShared = members.length > 1;
  const effectiveTools = effectiveBotToolsForUser(bot, userId);

  return {
    id: bot.id,
    owner: bot.owner,
    engine: bot.engine,
    tools: effectiveTools,
    memberToolsCustom: membership.role === "member" ? membership.tools != null : false,
    expertId: bot.expertId,
    expert,
    name: bot.name,
    description: bot.description,
    ...(bot.avatar ? { avatar: bot.avatar } : {}),
    soul: bot.soul,
    isOwner: membership.role === "owner",
    isShared,
    sharingBlocked: isBotSharingBlocked(bot),
    analysisBlocked: isAgyMonitoringRestricted(bot),
    isPrimary: bot.isPrimary,
    mainConvKey: membership.role === "owner" ? bot.mainConvKey : undefined,
    sharedConvKey: bot.sharedConvKey,
    dmConvKey: membership.role === "member" ? effectiveMembership.dmConvKey : undefined,
    defaultConvKey: defaultConvKeyForMember(bot, effectiveMembership),
    cwd: primaryConv?.cwd,
    agent: primaryConv?.agent,
    unavailable,
    busy,
    pending,
    activeAt,
    threads,
    archivedThreadCount: allThreads.length - threads.length,
    taskCount: tasks.length,
    triggerCount: triggers.length,
    openRequestCount: countOpenBotRequests(bot.id),
    notebook: nb,
    scoutAgent: bot.scoutAgent,
    scoutModel: bot.scoutModel,
    notifyPolicy: membership.notifyPolicy,
    ownerNotifyPolicy: bot.notifyPolicy,
    heartbeat: bot.heartbeat,
    autoRollover: bot.autoRollover,
    automation: bot.automation,
    members: members.map((m) => {
      const u = getUser(m.userId);
      return {
        userId: m.userId,
        name: u?.name ?? m.userId,
        role: m.role,
        joinedAt: m.joinedAt,
      };
    }),
  };
}

export function listBotSummariesForUser(userId: string) {
  // bootstrap 与 WS 刷新一次返回全部 Bot，只扫描一次会话表。
  const byBot = new Map<string, Conversation[]>();
  for (const conv of listConversations()) {
    if (conv.botRole !== "thread" || !conv.botId || conv.owner !== userId || conv.hidden) continue;
    const threads = byBot.get(conv.botId) ?? [];
    threads.push(conv);
    byBot.set(conv.botId, threads);
  }
  return listBotsForUser(userId).map(({ bot, membership, members }) => {
    const threads = (byBot.get(bot.id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    return buildBotSummary(userId, bot, membership, members, threads);
  });
}

/** 外部 Webhook 接收入口（免登录，独立 Bearer Token 鉴权）：POST /api/bot-hooks/:triggerId */
export async function handleBotWebhook(req: IncomingMessage, res: ServerResponse, triggerId: string): Promise<void> {
  const m = /^Bearer\s+([0-9a-f]{32,128})$/i.exec(req.headers.authorization ?? "");
  const token = m?.[1] ?? "";
  const trigger = verifyWebhookToken(triggerId, token);
  if (!trigger) throw new HttpError(401, "Webhook 凭据无效");
  if (!trigger.enabled) throw new HttpError(403, "该事件监听已停用");

  const body = await readJsonBody<unknown>(req, 64 * 1024);
  const decision = ingestWebhookEvent(trigger, body);
  if (decision.accepted) {
    void drainBotRunner();
    sendJson(res, 200, { accepted: true, eventId: decision.event.id });
    return;
  }
  sendJson(res, 200, { accepted: false, reason: decision.reason });
}

/** 已登录用户的 Bot API：/api/bots 和 /api/bots/... */
export async function handleBotsApi(req: IncomingMessage, res: ServerResponse, url: URL, user: User): Promise<void> {
  const method = req.method ?? "GET";
  const p = url.pathname;
  const enabled = hub.enabledAgents().map((d) => d.id);

  // GET /api/bots
  if (p === "/api/bots" && method === "GET") {
    sendJson(res, 200, {
      bots: listBotSummariesForUser(user.id),
      pushOptions: pushOptions(user.id),
      isAdmin: user.role === "admin",
    });
    return;
  }

  // POST /api/bots
  if (p === "/api/bots" && method === "POST") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const bot = createBot(
        user.id,
        {
          engine: String(body.engine ?? body.expertId ?? ""),
          tools: body.tools,
          name: typeof body.name === "string" ? body.name : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
          avatar: typeof body.avatar === "string" ? body.avatar : undefined,
          soul: typeof body.soul === "string" ? body.soul : undefined,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          isPrimary: body.isPrimary === true,
          scoutAgent: typeof body.scoutAgent === "string" ? body.scoutAgent : undefined,
          scoutModel: typeof body.scoutModel === "string" ? body.scoutModel : undefined,
          notifyPolicy: body.notifyPolicy,
          heartbeat: body.heartbeat,
          autoRollover: body.autoRollover,
          automation: body.automation,
        },
        enabled,
      );
      const found = getBotForUser(user.id, bot.id)!;
      hub.emitEvent(bot.mainConvKey, { type: "meta" });
      sendJson(res, 201, { bot: buildBotSummary(user.id, found.bot, found.membership, found.members) });
      return;
    } catch (err) {
      mapErr(err);
    }
  }

  // 5 段子路径：POST /api/bots/:id/memories/log/:logId/undo
  const botLogUndo = /^\/api\/bots\/([^/]+)\/memories\/log\/(\d+)\/undo$/.exec(p);
  if (botLogUndo && method === "POST") {
    const target = getBotForUser(user.id, decodeURIComponent(botLogUndo[1]!));
    if (!target) throw new HttpError(404, "找不到这个 Bot");
    const { bot: b } = target;
    try {
      const entry = undoScopedMemoryChange(botScope(user.id, b.id), Number(botLogUndo[2]));
      hub.botMemoryChanged(b.id, new Set([user.id]));
      sendJson(res, 200, entry);
      return;
    } catch (err) {
      mapErr(err);
    }
  }

  // 匹配 /api/bots/:id(/sub...)?
  const m = /^\/api\/bots\/([^/]+)(?:\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?)?$/.exec(p);
  if (!m) throw new HttpError(404, "Bot 接口不存在");
  const botId = decodeURIComponent(m[1]!);
  const sub = m[2];
  const subId = m[3] ? decodeURIComponent(m[3]) : undefined;
  const subAction = m[4];

  const found = getBotForUser(user.id, botId);
  if (!found) throw new HttpError(404, "找不到这个 Bot");
  const { bot, membership, members } = found;

  if (sub === "threads" && !subAction) {
    try {
      if (!subId && method === "GET") {
        const archived = url.searchParams.get("archived") === "1";
        const cwd = getConversation(bot.mainConvKey)?.cwd;
        const worktreeProbe = cwd && canUseFiles(user) ? await probeWorktree(cwd) : { eligible: false };
        const threads = listBotThreads(botId, user.id, { includeArchived: archived })
          .filter((c) => !!c.botThreadArchivedAt === archived).map((c) => threadSummary(c, user.id));
        sendJson(res, 200, { threads, worktreeProbe });
        return;
      }
      if (subId) {
        const conv = getConversation(subId);
        if (!conv || conv.hidden || conv.botId !== botId || conv.botRole !== "thread" || conv.owner !== user.id) {
          throw new HttpError(404, "找不到这个并行窗口");
        }
        if (method === "DELETE" && conv.worktree && !canUseFiles(user)) throw new HttpError(403, "没有清理隔离工作树的权限");
      }
      let thread: Conversation | undefined;
      if ((!subId && method === "POST") || (subId && method === "PATCH")) {
        const body = await readJsonBody<{ title?: string; cwd?: string; worktree?: boolean; baseBranch?: string; archived?: boolean }>(req);
        if (!body || typeof body !== "object" || Array.isArray(body) ||
          [body.title, body.cwd, body.baseBranch].some((v) => v !== undefined && typeof v !== "string") ||
          [body.worktree, body.archived].some((v) => v !== undefined && typeof v !== "boolean")) {
          throw new HttpError(400, "窗口参数格式不正确");
        }
        if (subId) {
          if (body.title === undefined && body.archived === undefined) throw new HttpError(400, "请指定标题或归档状态");
          thread = updateBotThread(botId, user.id, subId, body);
        } else {
          if (body.worktree && !canUseFiles(user)) throw new HttpError(403, "没有使用隔离工作树的权限");
          thread = await createBotThread(botId, user.id, body);
        }
        hub.emitEvent(thread.key, { type: "meta" });
      } else if (subId && method === "DELETE") {
        await deleteBotThread(botId, user.id, subId);
      } else {
        throw new HttpError(404, "窗口接口不存在");
      }
      const next = getBotForUser(user.id, botId);
      if (!next) throw new HttpError(404, "找不到这个 Bot");
      sendJson(res, method === "POST" ? 201 : 200, {
        ...(thread ? { key: thread.key, info: hub.info(thread.key) } : { ok: true }),
        bot: buildBotSummary(user.id, next.bot, next.membership, next.members),
      });
      return;
    } catch (err) {
      if (err instanceof GitError) {
        sendJson(res, err.status, { error: err.message, ...err.extra });
        return;
      }
      mapErr(err);
    }
  }

  // GET /api/bots/:id — 详情（含任务、触发器、事件收件箱、Bot 专属记忆、可共享成员、已绑定飞书专属机器人）
  if (!sub && method === "GET") {
    const summary = buildBotSummary(user.id, bot, membership, members);
    const tasks = tasksOfBotForUser(bot, membership, user.id);
    const triggers = listTriggers(bot.id).map(redactTrigger);
    const events = listBotEvents(user.id, bot.id, 40);
    const routines = listBotRoutines(user.id, bot, membership);
    const requests = listBotRequests(bot.id, { limit: 50 });
    const activities = listBotActivities(bot.id, { limit: 80 });
    const memories = listBotMemoryItems(user.id, bot.id);
    const boundFeishuBots = config()
      .feishu.bots.filter((fb) => fb.boundBotId === bot.id)
      .map((fb) => ({ id: fb.id, name: fb.name, enabled: fb.enabled }));
    const wxAcc = getWeixinAccount(user.id);
    const wxResolved = wxAcc ? resolveWeixinBoundBot(user.id) : { state: "none" as const };
    const weixinBinding = {
      linked: !!wxAcc,
      bound: (wxResolved.state === "ok" || wxResolved.state === "unavailable") && wxResolved.bot.id === bot.id,
      ...(wxResolved.state === "ok" || wxResolved.state === "unavailable"
        ? { boundBotId: wxResolved.bot.id, boundBotName: wxResolved.bot.name, boundConvKey: wxResolved.convKey }
        : {}),
    };
    sendJson(res, 200, {
      bot: summary,
      tasks,
      triggers,
      events,
      routines,
      requests,
      activities,
      memories,
      boundFeishuBots,
      weixinBinding,
      shareableUsers: shareableUsersForBot(user.id, bot.id),
      pushOptions: pushOptions(user.id),
      isAdmin: user.role === "admin",
    });
    return;
  }

  // PATCH /api/bots/:id
  if (!sub && method === "PATCH") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const convKeys = [
        bot.mainConvKey,
        ...(bot.sharedConvKey ? [bot.sharedConvKey] : []),
        ...members.filter((m) => m.role === "member" && m.dmConvKey).map((m) => m.dmConvKey!),
        ...listConversations()
          .filter((c) => c.botId === bot.id && c.botRole === "thread" && !c.hidden && !c.botThreadArchivedAt)
          .map((c) => c.key),
      ];
      const prevCwds = new Map(convKeys.map((k) => [k, getConversation(k)?.cwd]));
      updateBot(
        user.id,
        bot.id,
        {
          ...(body.name !== undefined ? { name: String(body.name) } : {}),
          ...(body.description !== undefined ? { description: String(body.description) } : {}),
          ...(body.avatar !== undefined ? { avatar: body.avatar === null ? null : String(body.avatar) } : {}),
          ...(body.soul !== undefined ? { soul: String(body.soul) } : {}),
          ...(body.engine !== undefined || (body.expertId !== undefined && body.expertId !== bot.expertId)
            ? { engine: String(body.engine ?? body.expertId) } : {}),
          ...(body.tools !== undefined ? { tools: body.tools } : {}),
          ...(body.cwd !== undefined ? { cwd: body.cwd === null ? null : String(body.cwd) } : {}),
          ...(body.isPrimary !== undefined ? { isPrimary: body.isPrimary === true } : {}),
          ...(body.scoutAgent !== undefined ? { scoutAgent: body.scoutAgent === null ? null : String(body.scoutAgent) } : {}),
          ...(body.scoutModel !== undefined ? { scoutModel: body.scoutModel === null ? null : String(body.scoutModel) } : {}),
          ...(body.notifyPolicy !== undefined ? { notifyPolicy: body.notifyPolicy } : {}),
          ...(body.heartbeat !== undefined ? { heartbeat: body.heartbeat } : {}),
          ...(body.autoRollover !== undefined ? { autoRollover: body.autoRollover } : {}),
          ...(body.automation !== undefined ? { automation: body.automation } : {}),
        },
        enabled,
      );
      // 工作目录变更时，经 hub.cd 释放内存中旧目录进程并向前端广播 meta 更新
      for (const k of convKeys) {
        const nextConv = getConversation(k);
        if (nextConv && nextConv.cwd !== prevCwds.get(k)) {
          await hub.cd(k, nextConv.cwd);
        } else if (nextConv && (body.engine !== undefined || body.expertId !== undefined)) {
          hub.emitEvent(k, { type: "meta" });
        }
      }
      const next = getBotForUser(user.id, bot.id)!;
      sendJson(res, 200, { bot: buildBotSummary(user.id, next.bot, next.membership, next.members) });
      return;
    } catch (err) {
      mapErr(err);
    }
  }

  // DELETE /api/bots/:id
  if (!sub && method === "DELETE") {
    try {
      deleteBot(user.id, bot.id);
      sendJson(res, 200, { ok: true });
      return;
    } catch (err) {
      mapErr(err);
    }
  }

  // GET / PUT /api/bots/:id/notebook（按当前用户隔离）
  if (sub === "notebook") {
    if (method === "GET") {
      sendJson(res, 200, { notebook: readNotebook(bot.id, user.id) });
      return;
    }
    if (method === "PUT") {
      const body = await readJsonBody<{ content?: unknown; rev?: unknown }>(req);
      try {
        const expectedRev = typeof body.rev === "number" ? body.rev : undefined;
        const nb = updateNotebook(bot.id, String(body.content ?? ""), user.id, expectedRev, user.id);
        sendJson(res, 200, { notebook: nb });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
  }

  // POST /api/bots/:id/rollover — 上下文无感滚存
  if (sub === "rollover" && method === "POST") {
    const body = await readJsonBody<{ convKey?: unknown; note?: unknown }>(req);
    const convKey = typeof body.convKey === "string" && body.convKey ? body.convKey : ensureDefaultConvKeyForMember(bot, membership);
    try {
      if (hub.isBusy(convKey)) throw new HttpError(409, "当前对话正在回复中，请等这一轮结束后再开启新话题");
      await hub.drop(convKey, "Bot 开启新话题（保留工作状态本与记忆）");
      const result = rolloverBotConversation(user.id, bot.id, convKey, {
        ...(typeof body.note === "string" ? { note: body.note } : {}),
      });
      if (result.rolled) {
        recordBotActivity({
          botId: bot.id,
          convKey,
          actor: `user:${user.id}`,
          kind: "rollover",
          summary: "手动开启新话题（上下文滚存）",
          detail: typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 400) : undefined,
          outcome: "ok",
        });
      }
      hub.emitEvent(convKey, { type: "meta" });
      sendJson(res, 200, result);
      return;
    } catch (err) {
      mapErr(err);
    }
  }

  // POST /api/bots/:id/dm — 共享 Bot 成员打开/创建个人私聊
  if (sub === "dm" && method === "POST") {
    try {
      const key = ensureMemberDmConv(bot.id, user.id);
      hub.emitEvent(key, { type: "meta" });
      sendJson(res, 200, { key });
      return;
    } catch (err) {
      mapErr(err);
    }
  }

  // POST /api/bots/:id/members  |  DELETE /api/bots/:id/members/:userId
  if (sub === "members") {
    if (!subId && method === "POST") {
      const body = await readJsonBody<{ userId?: unknown }>(req);
      try {
        const { member } = addBotMember(user.id, bot.id, String(body.userId ?? ""));
        if (member.dmConvKey) hub.emitEvent(member.dmConvKey, { type: "meta" });
        const next = getBotForUser(user.id, bot.id)!;
        sendJson(res, 201, { bot: buildBotSummary(user.id, next.bot, next.membership, next.members) });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
    if (subId && method === "DELETE") {
      try {
        removeBotMember(user.id, bot.id, subId);
        sendJson(res, 200, { ok: true });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
  }

  // POST /api/bots/:id/transfer
  if (sub === "transfer" && method === "POST") {
    const body = await readJsonBody<{ userId?: unknown }>(req);
    try {
      transferBotOwnership(user.id, bot.id, String(body.userId ?? ""));
      sendJson(res, 200, { ok: true });
      return;
    } catch (err) {
      mapErr(err);
    }
  }

  // Triggers CRUD + rotate + test
  if (sub === "triggers") {
    if (!subId && method === "GET") {
      sendJson(res, 200, { triggers: listTriggers(bot.id).map(redactTrigger) });
      return;
    }
    if (!subId && method === "POST") {
      const body = await readJsonBody<Record<string, unknown>>(req);
      try {
        const created = createTrigger(user.id, bot.id, {
          name: String(body.name ?? ""),
          kind: body.kind as "webhook" | "internal" | "http_poll",
          mode: body.mode as "record_only" | "notify_direct" | "analyze_and_notify" | undefined,
          severity: body.severity as "normal" | "urgent" | undefined,
          config: body.config as Record<string, unknown> | undefined,
          enabled: body.enabled !== false,
        });
        sendJson(res, 201, { ...created, trigger: redactTrigger(created.trigger) });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
    if (subId && !subAction && method === "PATCH") {
      const cur = getTrigger(subId);
      if (!cur || cur.botId !== bot.id) throw new HttpError(404, "事件监听不存在");
      const body = await readJsonBody<Record<string, unknown>>(req);
      try {
        const updated = updateTrigger(user.id, subId, {
          ...(body.name !== undefined ? { name: String(body.name) } : {}),
          ...(body.mode !== undefined ? { mode: body.mode as "record_only" | "notify_direct" | "analyze_and_notify" } : {}),
          ...(body.severity !== undefined ? { severity: body.severity as "normal" | "urgent" } : {}),
          ...(body.config !== undefined ? { config: body.config as Record<string, unknown> } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled === true } : {}),
        });
        sendJson(res, 200, { trigger: redactTrigger(updated) });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
    if (subId && !subAction && method === "DELETE") {
      const cur = getTrigger(subId);
      if (!cur || cur.botId !== bot.id) throw new HttpError(404, "事件监听不存在");
      try {
        deleteTrigger(user.id, subId);
        sendJson(res, 200, { ok: true });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
    if (subId && subAction === "rotate" && method === "POST") {
      const cur = getTrigger(subId);
      if (!cur || cur.botId !== bot.id) throw new HttpError(404, "事件监听不存在");
      try {
        sendJson(res, 200, rotateTriggerSecret(user.id, subId));
        return;
      } catch (err) {
        mapErr(err);
      }
    }
    if (subId && subAction === "test" && method === "POST") {
      const cur = getTrigger(subId);
      if (!cur || cur.botId !== bot.id) throw new HttpError(404, "事件监听不存在");
      if (membership.role !== "owner") throw new HttpError(403, "只有 Bot 所有者可以触发测试");
      try {
        if (cur.kind === "http_poll") {
          const result = await pollHttpTrigger(cur);
          if (result.changed) void drainBotRunner();
          recordBotActivity({
            botId: bot.id,
            actor: `user:${user.id}`,
            kind: "trigger",
            summary: `手动试运行 HTTP 轮询「${cur.name}」：${result.changed ? "检测到变化" : result.error ? `失败（${result.error}）` : "无变化"}`,
            outcome: result.error ? "failed" : "ok",
          });
          sendJson(res, 200, result);
          return;
        }
        if (cur.kind === "internal") {
          const decision = recordTriggerEvent(cur, {
            dedupKey: `test-internal-${Date.now()}`,
            summary: `${cur.name}：手动触发的内部备份测试事件`,
            payload: { test: true, ok: false, name: "test-backup.db", error: "模拟测试事件" },
          });
          if (decision.accepted) void drainBotRunner();
          recordBotActivity({
            botId: bot.id,
            actor: `user:${user.id}`,
            kind: "trigger",
            summary: `手动试运行内部监听「${cur.name}」`,
            outcome: decision.accepted ? "ok" : "silent",
          });
          sendJson(res, 200, decision);
          return;
        }
        const sample = buildSampleWebhookPayload(cur);
        const decision = ingestWebhookEvent(cur, sample);
        if (decision.accepted) void drainBotRunner();
        recordBotActivity({
          botId: bot.id,
          actor: `user:${user.id}`,
          kind: "trigger",
          summary: `手动发送 Webhook 测试事件「${cur.name}」：${decision.accepted ? "已入队" : `未命中（${decision.reason}）`}`,
          detail: JSON.stringify(sample),
          outcome: decision.accepted ? "ok" : "silent",
        });
        sendJson(res, 200, { ...decision, sample });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
  }

  // Events inbox + retry
  if (sub === "events") {
    if (!subId && method === "GET") {
      sendJson(res, 200, { events: listBotEvents(user.id, bot.id, 60) });
      return;
    }
    if (subId && subAction === "retry" && method === "POST") {
      try {
        const ok = retryBotEventDelivery(user.id, bot.id, Number(subId));
        if (!ok) throw new HttpError(409, "该事件记录当前无法重试");
        void drainBotRunner();
        sendJson(res, 200, { ok: true });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
  }

  // Requests inbox: GET /api/bots/:id/requests | POST /api/bots/:id/requests/:reqId/respond
  if (sub === "requests") {
    if (!subId && method === "GET") {
      const onlyOpen = url.searchParams.get("open") === "1";
      sendJson(res, 200, { requests: listBotRequests(bot.id, { onlyOpen, limit: 60 }) });
      return;
    }
    if (subId && subAction === "respond" && method === "POST") {
      const body = await readJsonBody<{ action?: unknown; answer?: unknown; deliver?: unknown }>(req);
      const action = String(body.action ?? "") as RespondBotRequestAction;
      if (!["answer", "done", "dismiss", "reopen"].includes(action)) {
        throw new HttpError(400, "无效的请求处理动作（可选 answer / done / dismiss / reopen）");
      }
      try {
        const result = respondBotRequest({
          userId: user.id,
          botId: bot.id,
          requestId: subId,
          action,
          ...(typeof body.answer === "string" ? { answer: body.answer } : {}),
          ...(body.deliver === false ? { deliverToBot: false } : {}),
        });
        sendJson(res, 200, result);
        return;
      } catch (err) {
        mapErr(err);
      }
    }
  }

  // Activity ledger: GET /api/bots/:id/activities
  if (sub === "activities" && !subId && method === "GET") {
    const rawKind = url.searchParams.get("kind")?.trim();
    const limit = Number(url.searchParams.get("limit") ?? 80);
    const kind = rawKind ? (rawKind as BotActivityKind) : undefined;
    sendJson(res, 200, { activities: listBotActivities(bot.id, { ...(kind ? { kind } : {}), limit }) });
    return;
  }

  // Unified Routines: GET /api/bots/:id/routines | POST /api/bots/:id/routines/parse
  if (sub === "routines") {
    if (!subId && method === "GET") {
      sendJson(res, 200, { routines: listBotRoutines(user.id, bot, membership) });
      return;
    }
    if (subId === "parse" && method === "POST") {
      const body = await readJsonBody<{ sentence?: unknown }>(req);
      const parsed = parseRoutineSentence(String(body.sentence ?? ""), Date.now(), taskTimeZone(user.id));
      sendJson(res, 200, parsed);
      return;
    }
  }

  // Bot-scoped memories（按成员独立隔离，每人可完整维护自己在该 Bot 下的专属记忆）
  if (sub === "memories") {
    const memOwner = user.id;
    const scope = botScope(memOwner, bot.id);
    if (!subId && method === "GET") {
      const view = url.searchParams.get("view");
      const items =
        view === "archive" || view === "trash"
          ? listScopedMemoryItems(scope, view)
          : listBotMemoryItems(memOwner, bot.id);
      sendJson(res, 200, { items, counts: countScopedMemoryItems(scope) });
      return;
    }
    if (subId === "log" && !subAction && method === "GET") {
      const before = Number(url.searchParams.get("before"));
      sendJson(res, 200, { log: readScopedMemoryLog(scope, { limit: 30, ...(before > 0 ? { before } : {}) }) });
      return;
    }
    if (!subId && method === "POST") {
      const body = await readJsonBody<{ text?: unknown; tier?: unknown; kind?: unknown }>(req);
      try {
        const kind = body.kind !== undefined ? normalizeKind(body.kind) : undefined;
        const { item } = addMemoryEntry(memOwner, String(body.text ?? ""), "user", {
          tier: body.tier === "active" ? "active" : "core",
          ...(kind ? { kind } : {}),
          botId: bot.id,
        });
        hub.botMemoryChanged(bot.id, new Set([user.id]));
        sendJson(res, 201, { item });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
    if (subId && subAction === "evidence" && method === "GET") {
      const detail = getMemoryItemEvidence(scope, subId);
      if (!detail) throw new HttpError(404, "该记忆条目不存在");
      sendJson(res, 200, detail);
      return;
    }
    if (subId && subAction === "restore" && method === "POST") {
      try {
        const item = restoreScopedMemoryItem(scope, subId, "user");
        hub.botMemoryChanged(bot.id, new Set([user.id]));
        sendJson(res, 200, { item });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
    if (subId && !subAction && method === "PATCH") {
      const body = await readJsonBody<{ text?: unknown; tier?: unknown; kind?: unknown }>(req);
      try {
        const tier = body.tier === "core" || body.tier === "active" || body.tier === "archive" ? body.tier : undefined;
        const kind = body.kind !== undefined ? normalizeKind(body.kind) : undefined;
        if (tier) setScopedMemoryTier(scope, subId, tier, { actor: "user" });
        const cur = listScopedMemoryItems(scope, "live").find((i) => i.id === subId);
        const item =
          typeof body.text === "string" || kind
            ? updateScopedMemoryItem(scope, subId, typeof body.text === "string" ? body.text : (cur?.text ?? ""), {
                actor: "user",
                ...(kind ? { kind } : {}),
              })
            : cur;
        hub.botMemoryChanged(bot.id, new Set([user.id]));
        sendJson(res, 200, { item });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
    if (subId && !subAction && method === "DELETE") {
      const existing = listScopedMemoryItems(scope, "live").find((i) => i.id === subId) ?? listScopedMemoryItems(scope, "archive").find((i) => i.id === subId);
      if (!existing) throw new HttpError(404, "该记忆条目不存在");
      removeMemoryItem(memOwner, subId, { actor: "user" });
      hub.botMemoryChanged(bot.id, new Set([user.id]));
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  throw new HttpError(404, "Bot 接口不存在");
}
