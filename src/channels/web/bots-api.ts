// Bot Web REST API 与外部 Webhook 接收入口。
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  addBotMember,
  botUnavailableReason,
  createBot,
  defaultConvKeyForMember,
  deleteBot,
  ensureMemberDmConv,
  getBotForUser,
  isAgyMonitoringRestricted,
  isBotSharingBlocked,
  listBotsForUser,
  readNotebook,
  removeBotMember,
  rolloverBotConversation,
  shareableUsersForBot,
  tasksOfBotForUser,
  transferBotOwnership,
  updateBot,
  updateNotebook,
  type Bot,
  type BotMember,
} from "../../core/bots.js";
import {
  createTrigger,
  deleteTrigger,
  getTrigger,
  ingestWebhookEvent,
  listBotEvents,
  listTriggers,
  redactTrigger,
  retryBotEventDelivery,
  rotateTriggerSecret,
  updateTrigger,
  verifyWebhookToken,
} from "../../core/bot-triggers.js";
import { drainBotRunner, pollHttpTrigger } from "../../core/bot-runner.js";
import { config } from "../../core/config.js";
import { hub } from "../../core/hub.js";
import { interactions } from "../../core/interactions.js";
import { addMemoryEntry, listBotMemoryItems, removeMemoryItem } from "../../core/memory.js";
import { getConversation } from "../../core/store.js";
import { pushOptions } from "../../core/tasks.js";
import { getUser, type User } from "../../core/users.js";
import { getWeixinAccount } from "../../core/weixin-accounts.js";
import { resolveWeixinBoundBot } from "../weixin/conversation.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";

function mapErr(err: unknown): never {
  if (err instanceof HttpError) throw err;
  throw new HttpError(400, err instanceof Error ? err.message : String(err));
}

export function buildBotSummary(userId: string, bot: Bot, membership: BotMember, members: BotMember[]) {
  const enabled = hub.enabledAgents().map((d) => d.id);
  const unavailable = botUnavailableReason(bot, enabled);
  const mainConv = getConversation(bot.mainConvKey);
  const sharedConv = bot.sharedConvKey ? getConversation(bot.sharedConvKey) : undefined;
  const dmConv = membership.dmConvKey ? getConversation(membership.dmConvKey) : undefined;
  const primaryConv = mainConv ?? sharedConv ?? dmConv;
  const expert = primaryConv ? hub.expertBadge(primaryConv) : { id: bot.expertId, name: bot.name, icon: "🤖", color: "#5b7cfa" };
  const tasks = tasksOfBotForUser(bot, membership, userId);
  const triggers = listTriggers(bot.id);
  const nb = readNotebook(bot.id);
  const convKeys = [
    ...(membership.role === "owner" ? [bot.mainConvKey] : []),
    ...(bot.sharedConvKey ? [bot.sharedConvKey] : []),
    ...(membership.dmConvKey && membership.dmConvKey !== bot.mainConvKey ? [membership.dmConvKey] : []),
  ];
  const busy = convKeys.some((k) => hub.isBusy(k));
  const pending = convKeys.reduce((acc, k) => acc + interactions.listPending(k).length, 0);
  const activeAt = Math.max(
    bot.updatedAt,
    ...convKeys.map((k) => getConversation(k)?.activeAt ?? 0),
  );
  const isShared = members.length > 1 || !!bot.sharedConvKey;

  return {
    id: bot.id,
    owner: bot.owner,
    expertId: bot.expertId,
    expert,
    name: bot.name,
    ...(bot.avatar ? { avatar: bot.avatar } : {}),
    soul: bot.soul,
    isOwner: membership.role === "owner",
    isShared,
    sharingBlocked: isBotSharingBlocked(bot),
    analysisBlocked: isAgyMonitoringRestricted(bot),
    isPrimary: bot.isPrimary,
    mainConvKey: membership.role === "owner" ? bot.mainConvKey : undefined,
    sharedConvKey: bot.sharedConvKey,
    dmConvKey: membership.role === "member" ? membership.dmConvKey : undefined,
    defaultConvKey: defaultConvKeyForMember(bot, membership),
    cwd: primaryConv?.cwd,
    agent: primaryConv?.agent,
    unavailable,
    busy,
    pending,
    activeAt,
    taskCount: tasks.length,
    triggerCount: triggers.length,
    notebook: nb,
    scoutAgent: bot.scoutAgent,
    scoutModel: bot.scoutModel,
    notifyPolicy: membership.notifyPolicy,
    ownerNotifyPolicy: bot.notifyPolicy,
    heartbeat: bot.heartbeat,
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
  return listBotsForUser(userId).map(({ bot, membership, members }) => buildBotSummary(userId, bot, membership, members));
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
          expertId: String(body.expertId ?? ""),
          name: typeof body.name === "string" ? body.name : undefined,
          avatar: typeof body.avatar === "string" ? body.avatar : undefined,
          soul: typeof body.soul === "string" ? body.soul : undefined,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          isPrimary: body.isPrimary === true,
          scoutAgent: typeof body.scoutAgent === "string" ? body.scoutAgent : undefined,
          scoutModel: typeof body.scoutModel === "string" ? body.scoutModel : undefined,
          notifyPolicy: body.notifyPolicy,
          heartbeat: body.heartbeat,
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

  // GET /api/bots/:id — 详情（含任务、触发器、事件收件箱、Bot 专属记忆、可共享成员、已绑定飞书专属机器人）
  if (!sub && method === "GET") {
    const summary = buildBotSummary(user.id, bot, membership, members);
    const tasks = tasksOfBotForUser(bot, membership, user.id);
    const triggers = listTriggers(bot.id).map(redactTrigger);
    const events = listBotEvents(user.id, bot.id, 40);
    const memoryOwner = bot.sharedConvKey ? bot.owner : user.id;
    const memories = listBotMemoryItems(memoryOwner, bot.id);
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
      updateBot(
        user.id,
        bot.id,
        {
          ...(body.name !== undefined ? { name: String(body.name) } : {}),
          ...(body.avatar !== undefined ? { avatar: body.avatar === null ? null : String(body.avatar) } : {}),
          ...(body.soul !== undefined ? { soul: String(body.soul) } : {}),
          ...(body.expertId !== undefined ? { expertId: String(body.expertId) } : {}),
          ...(body.isPrimary !== undefined ? { isPrimary: body.isPrimary === true } : {}),
          ...(body.scoutAgent !== undefined ? { scoutAgent: body.scoutAgent === null ? null : String(body.scoutAgent) } : {}),
          ...(body.scoutModel !== undefined ? { scoutModel: body.scoutModel === null ? null : String(body.scoutModel) } : {}),
          ...(body.notifyPolicy !== undefined ? { notifyPolicy: body.notifyPolicy } : {}),
          ...(body.heartbeat !== undefined ? { heartbeat: body.heartbeat } : {}),
        },
        enabled,
      );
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

  // GET / PUT /api/bots/:id/notebook
  if (sub === "notebook") {
    if (method === "GET") {
      sendJson(res, 200, { notebook: readNotebook(bot.id) });
      return;
    }
    if (method === "PUT") {
      const body = await readJsonBody<{ content?: unknown; rev?: unknown }>(req);
      try {
        const expectedRev = typeof body.rev === "number" ? body.rev : undefined;
        const nb = updateNotebook(bot.id, String(body.content ?? ""), user.id, expectedRev);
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
    const convKey = typeof body.convKey === "string" && body.convKey ? body.convKey : defaultConvKeyForMember(bot, membership);
    try {
      if (hub.isBusy(convKey)) throw new HttpError(409, "当前对话正在回复中，请等这一轮结束后再开启新话题");
      await hub.drop(convKey, "Bot 开启新话题（保留工作状态本与记忆）");
      const result = rolloverBotConversation(user.id, bot.id, convKey, {
        ...(typeof body.note === "string" ? { note: body.note } : {}),
      });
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
        const { bot: updated } = addBotMember(user.id, bot.id, String(body.userId ?? ""));
        if (updated.sharedConvKey) hub.emitEvent(updated.sharedConvKey, { type: "meta" });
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
          sendJson(res, 200, result);
          return;
        }
        const decision = ingestWebhookEvent(cur, {
          eventId: `test-${Date.now()}`,
          status: cur.config.matchValue || "failed",
          message: "这是一条手动触发的测试事件",
          test: true,
        });
        if (decision.accepted) void drainBotRunner();
        sendJson(res, 200, decision);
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

  // Bot-scoped memories
  if (sub === "memories") {
    const memOwner = bot.sharedConvKey ? bot.owner : user.id;
    if (!subId && method === "GET") {
      sendJson(res, 200, { items: listBotMemoryItems(memOwner, bot.id) });
      return;
    }
    if (!subId && method === "POST") {
      const body = await readJsonBody<{ text?: unknown; tier?: unknown }>(req);
      try {
        const { item } = addMemoryEntry(memOwner, String(body.text ?? ""), "user", {
          tier: body.tier === "active" ? "active" : "core",
          botId: bot.id,
        });
        hub.memoryChanged(memOwner);
        sendJson(res, 201, { item });
        return;
      } catch (err) {
        mapErr(err);
      }
    }
    if (subId && method === "DELETE") {
      if (bot.sharedConvKey && membership.role !== "owner") {
        throw new HttpError(403, "只有 Bot 所有者可以删除共享记忆");
      }
      const existing = listBotMemoryItems(memOwner, bot.id).find((i) => i.id === subId);
      if (!existing) throw new HttpError(404, "该记忆条目不存在");
      removeMemoryItem(memOwner, subId, { actor: "user" });
      hub.memoryChanged(memOwner);
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  throw new HttpError(404, "Bot 接口不存在");
}
