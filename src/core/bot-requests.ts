// Bot 非阻塞请求收件箱（Requests Inbox）：
//   把后台巡检、事件分析、定时任务或常规对话中「不阻塞当前轮次、可延迟回应」的人机协作事项持久化下来：
//   - kind: question（延迟提问）、step（需用户在外部链接完成的一步）、notice（重要须知确认）、access（申请配置凭据，不存明文值）；
//   - 生命周期：open -> answered / done / dismissed / withdrawn / expired（7 天自动过期，dismissed 24 小时内可重新打开）；
//   - 当用户回答或标记完成后，作为一条新消息投递回 Bot 对话续跑（Late Answer）。
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { recordBotActivity } from "./bot-activity.js";
import { deliverBotNotification } from "./bot-notifier.js";
import { botUnavailableReason, defaultConvKeyForMember, getBot, getBotForUser } from "./bots.js";
import { sql } from "./db.js";
import { hub } from "./hub.js";
import { getUser } from "./users.js";

export type BotRequestKind = "question" | "step" | "notice" | "access";
export type BotRequestState = "open" | "answered" | "done" | "dismissed" | "withdrawn" | "expired";

export type BotRequest = {
  id: string;
  botId: string;
  convKey: string;
  owner: string;
  kind: BotRequestKind;
  state: BotRequestState;
  title: string;
  body: string;
  linkUrl?: string;
  options?: string[];
  multiSelect: boolean;
  answerText?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  closedAt?: number;
  closedBy?: string;
};

type RequestRow = {
  id: string;
  bot_id: string;
  conv_key: string;
  owner: string;
  kind: string;
  state: string;
  title: string;
  body: string;
  link_url: string | null;
  options_json: string | null;
  multi_select: number;
  answer_text: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  closed_at: number | null;
  closed_by: string | null;
};

export const BOT_REQUEST_TTL_MS = 7 * 24 * 60 * 60_000;
export const BOT_REQUEST_REOPEN_WINDOW_MS = 24 * 60 * 60_000;
export const BOT_REQUEST_MAX_OPEN_PER_BOT = 50;

export const requestEvents = new EventEmitter<{
  changed: [botId: string];
}>();

function parseOptions(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const list = parsed.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 12);
    return list.length ? list : undefined;
  } catch {
    return undefined;
  }
}

function rowToRequest(r: RequestRow): BotRequest {
  const options = parseOptions(r.options_json);
  return {
    id: r.id,
    botId: r.bot_id,
    convKey: r.conv_key,
    owner: r.owner,
    kind: r.kind as BotRequestKind,
    state: r.state as BotRequestState,
    title: r.title,
    body: r.body,
    ...(r.link_url ? { linkUrl: r.link_url } : {}),
    ...(options ? { options } : {}),
    multiSelect: r.multi_select === 1,
    ...(r.answer_text ? { answerText: r.answer_text } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at,
    ...(r.closed_at ? { closedAt: r.closed_at } : {}),
    ...(r.closed_by ? { closedBy: r.closed_by } : {}),
  };
}

function validateHttpsLink(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error("外部步骤链接格式无效");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("为安全起见，外部步骤链接仅允许 https:// 地址");
  }
  return parsed.toString().slice(0, 1000);
}

const VALID_KINDS = new Set<BotRequestKind>(["question", "step", "notice", "access"]);

export function raiseBotRequest(input: {
  botId: string;
  convKey: string;
  owner: string;
  kind: BotRequestKind;
  title: string;
  body?: string;
  linkUrl?: string;
  options?: string[];
  multiSelect?: boolean;
  notify?: boolean;
  now?: number;
}): BotRequest {
  const bot = getBot(input.botId);
  if (!bot || bot.archivedAt) throw new Error("Bot 不存在或已归档");
  if (!VALID_KINDS.has(input.kind)) throw new Error("不支持的请求类型（可选 question / step / notice / access）");
  const title = input.title.trim().slice(0, 140);
  if (!title) throw new Error("请求标题不能为空");
  const body = (input.body ?? "").trim().slice(0, 2000);
  const linkUrl = validateHttpsLink(input.linkUrl);
  const options = Array.isArray(input.options)
    ? [...new Set(input.options.map((x) => String(x ?? "").trim().slice(0, 100)).filter(Boolean))].slice(0, 12)
    : undefined;
  const multiSelect = input.multiSelect === true && !!options?.length;
  const now = input.now ?? Date.now();

  expireDueBotRequests(now);
  const openCount = (sql("SELECT COUNT(*) AS n FROM bot_requests WHERE bot_id = ? AND state = 'open'").get(input.botId) as { n: number }).n;
  if (openCount >= BOT_REQUEST_MAX_OPEN_PER_BOT) {
    throw new Error(`该 Bot 未处理请求已达上限（${BOT_REQUEST_MAX_OPEN_PER_BOT} 条），请先清理旧请求`);
  }

  const id = `breq_${crypto.randomBytes(5).toString("hex")}`;
  const expiresAt = now + BOT_REQUEST_TTL_MS;
  sql(`
    INSERT INTO bot_requests (
      id, bot_id, conv_key, owner, kind, state, title, body, link_url, options_json, multi_select,
      answer_text, created_at, updated_at, expires_at, closed_at, closed_by
    ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL)
  `).run(
    id,
    input.botId,
    input.convKey,
    input.owner,
    input.kind,
    title,
    body,
    linkUrl ?? null,
    options?.length ? JSON.stringify(options) : null,
    multiSelect ? 1 : 0,
    now,
    now,
    expiresAt,
  );

  const created = getBotRequest(id)!;
  recordBotActivity({
    botId: input.botId,
    convKey: input.convKey,
    actor: "bot",
    kind: "request",
    summary: `发起待处理请求（${input.kind}）：${title}`,
    detail: body || undefined,
    outcome: "pending",
    at: now,
  });
  requestEvents.emit("changed", input.botId);

  if (input.notify !== false) {
    const KIND_TITLE: Record<BotRequestKind, string> = {
      question: "待回答问题",
      step: "需你完成一步操作",
      notice: "重要提醒",
      access: "需要配置凭据/权限",
    };
    void deliverBotNotification(
      {
        botId: input.botId,
        title: `${bot.name} · ${KIND_TITLE[input.kind]}`,
        body: [title, body.slice(0, 200)].filter(Boolean).join("\n"),
        convKey: input.convKey,
        severity: "normal",
        tag: `bot-req-${id}`,
      },
      now,
    ).catch(() => {});
  }

  return created;
}

export function getBotRequest(id: string): BotRequest | undefined {
  const row = sql("SELECT * FROM bot_requests WHERE id = ?").get(id) as RequestRow | undefined;
  return row ? rowToRequest(row) : undefined;
}

export function listBotRequests(
  botId: string,
  opts: { onlyOpen?: boolean; limit?: number } = {},
  now = Date.now(),
): BotRequest[] {
  expireDueBotRequests(now);
  const limit = Math.max(1, Math.min(100, Math.round(opts.limit ?? 50)));
  const rows = opts.onlyOpen
    ? (sql("SELECT * FROM bot_requests WHERE bot_id = ? AND state = 'open' ORDER BY created_at DESC LIMIT ?").all(botId, limit) as RequestRow[])
    : (sql(`
        SELECT * FROM bot_requests WHERE bot_id = ?
        ORDER BY CASE state WHEN 'open' THEN 0 ELSE 1 END, created_at DESC
        LIMIT ?
      `).all(botId, limit) as RequestRow[]);
  return rows.map(rowToRequest);
}

export function countOpenBotRequests(botId: string, now = Date.now()): number {
  expireDueBotRequests(now);
  return (sql("SELECT COUNT(*) AS n FROM bot_requests WHERE bot_id = ? AND state = 'open'").get(botId) as { n: number }).n;
}

export function expireDueBotRequests(now = Date.now()): number {
  const rows = sql("SELECT DISTINCT bot_id FROM bot_requests WHERE state = 'open' AND expires_at <= ?").all(now) as { bot_id: string }[];
  if (!rows.length) return 0;
  const info = sql("UPDATE bot_requests SET state = 'expired', updated_at = ?, closed_at = ?, closed_by = 'system' WHERE state = 'open' AND expires_at <= ?").run(now, now, now);
  for (const r of rows) requestEvents.emit("changed", r.bot_id);
  return Number(info.changes ?? 0);
}

/** Agent 主动标记完成或撤回自己发起的请求 */
export function closeBotRequestByAgent(
  botId: string,
  requestId: string,
  state: "done" | "withdrawn",
  note?: string,
  now = Date.now(),
): BotRequest {
  const req = getBotRequest(requestId);
  if (!req || req.botId !== botId) throw new Error("找不到该请求");
  if (req.state !== "open") return req;
  const cleanNote = note?.trim().slice(0, 500) || null;
  sql(`
    UPDATE bot_requests
    SET state = ?, answer_text = COALESCE(?, answer_text), updated_at = ?, closed_at = ?, closed_by = 'bot'
    WHERE id = ?
  `).run(state, cleanNote, now, now, requestId);
  recordBotActivity({
    botId,
    convKey: req.convKey,
    actor: "bot",
    kind: "request",
    summary: `${state === "done" ? "已确认完成" : "已撤回"}请求：${req.title}`,
    detail: cleanNote ?? undefined,
    outcome: "ok",
    at: now,
  });
  requestEvents.emit("changed", botId);
  return getBotRequest(requestId)!;
}

export type RespondBotRequestAction = "answer" | "done" | "dismiss" | "reopen";

/** 用户处理请求（回答 / 标记完成 / 忽略 / 24h 内重新打开），并将回答/完成结果作为延迟消息回送 Bot */
export function respondBotRequest(input: {
  userId: string;
  botId: string;
  requestId: string;
  action: RespondBotRequestAction;
  answer?: string;
  deliverToBot?: boolean;
  now?: number;
}): { request: BotRequest; deliveredConvKey?: string; deliveryError?: string } {
  const found = getBotForUser(input.userId, input.botId);
  if (!found) throw new Error("无权操作该 Bot 的请求");
  const { bot, membership } = found;
  const req = getBotRequest(input.requestId);
  if (!req || req.botId !== input.botId) throw new Error("找不到该请求");
  const now = input.now ?? Date.now();
  const user = getUser(input.userId);
  const actorName = user?.name ?? input.userId;

  if (input.action === "reopen") {
    if (req.state !== "dismissed") throw new Error("只有已忽略的请求可以重新打开");
    if (req.closedAt && now - req.closedAt > BOT_REQUEST_REOPEN_WINDOW_MS) {
      throw new Error("忽略超过 24 小时，无法重新打开");
    }
    sql("UPDATE bot_requests SET state = 'open', updated_at = ?, closed_at = NULL, closed_by = NULL WHERE id = ?").run(now, req.id);
    recordBotActivity({
      botId: bot.id,
      convKey: req.convKey,
      actor: `user:${input.userId}`,
      kind: "request",
      summary: `${actorName} 重新打开了请求：${req.title}`,
      outcome: "pending",
      at: now,
    });
    requestEvents.emit("changed", bot.id);
    return { request: getBotRequest(req.id)! };
  }

  if (req.state !== "open") throw new Error("该请求已经处理过了");
  // access 类请求只允许 Bot 所有者确认，且绝不落库明文密钥
  if (req.kind === "access" && membership.role !== "owner" && input.action !== "dismiss") {
    throw new Error("凭据/权限类请求仅允许 Bot 所有者确认");
  }

  let nextState: BotRequestState;
  let storedAnswer: string | null = null;
  if (input.action === "dismiss") {
    nextState = "dismissed";
  } else if (input.action === "done") {
    nextState = "done";
    storedAnswer = req.kind === "access" ? "已按要求配置完成（凭据值不留存）" : input.answer?.trim().slice(0, 1000) || null;
  } else {
    nextState = "answered";
    const ans = (input.answer ?? "").trim();
    if (!ans) throw new Error("请填写回复内容");
    storedAnswer = req.kind === "access" ? "已配置凭据（明文值已屏蔽）" : ans.slice(0, 2000);
  }

  sql(`
    UPDATE bot_requests
    SET state = ?, answer_text = ?, updated_at = ?, closed_at = ?, closed_by = ?
    WHERE id = ?
  `).run(nextState, storedAnswer, now, now, input.userId, req.id);

  recordBotActivity({
    botId: bot.id,
    convKey: req.convKey,
    actor: `user:${input.userId}`,
    kind: "request",
    summary: `${actorName} ${nextState === "dismissed" ? "忽略了" : nextState === "done" ? "完成了" : "回复了"}请求：${req.title}`,
    detail: storedAnswer ?? undefined,
    outcome: nextState === "dismissed" ? "denied" : "ok",
    at: now,
  });
  requestEvents.emit("changed", bot.id);

  const updated = getBotRequest(req.id)!;
  let deliveredConvKey: string | undefined;
  let deliveryError: string | undefined;

  // Late Answer 回传：notice 的确认或 dismiss 默认不打扰 Bot；question/step/access 的回答与完成自动发回对话续跑
  const shouldDeliver =
    input.deliverToBot !== false &&
    nextState !== "dismissed" &&
    (req.kind !== "notice" || !!storedAnswer);

  if (shouldDeliver) {
    const enabled = hub.enabledAgents().map((d) => d.id);
    const unavailable = botUnavailableReason(bot, enabled);
    if (unavailable) {
      deliveryError = unavailable;
    } else {
      const targetConvKey = defaultConvKeyForMember(bot, membership);
      const replyText = [
        `【请求收件箱回复 · ${req.id}】`,
        `原请求（${req.kind}）：${req.title}`,
        `处理人：${actorName}`,
        `处理结果：${nextState === "done" ? "已完成" : "已回答"}${storedAnswer ? `\n回复内容：${storedAnswer}` : ""}`,
        "请基于这条后续回应继续推进相关事项。",
      ].join("\n");
      try {
        hub.send(targetConvKey, { text: replyText, attachments: [] }, {
          channel: "web",
          channelId: `request:${req.id}`,
          name: actorName,
        });
        deliveredConvKey = targetConvKey;
      } catch (err) {
        deliveryError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return {
    request: updated,
    ...(deliveredConvKey ? { deliveredConvKey } : {}),
    ...(deliveryError ? { deliveryError } : {}),
  };
}
