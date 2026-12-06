// 通用事件触发器（Trigger）与 Zero-LLM 预检层：
//   - webhook：外部系统 Bearer Token 推送（仅存 SHA-256 哈希），支持字段路径去重、规则匹配与冷却防抖；
//   - internal：订阅 agent-loft 内部事件（如本机数据库备份 backupEvents，仅管理员可建）；
//   - http_poll：服务端确定性定时拉取，对比 ETag / Last-Modified / SHA-256 / JSON 游标，无变化 0 Token 短路，内置 SSRF 防护；
//   - heartbeat：Bot 周期巡检状态记录与事件落盘。
import crypto from "node:crypto";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import ipaddr from "ipaddr.js";
import { canManageSystemTriggers, getBot, getBotForUser, isAgyMonitoringRestricted, isBotOwner } from "./bots.js";
import { sql, transaction } from "./db.js";
import { getUser } from "./users.js";

export type TriggerKind = "webhook" | "internal" | "http_poll" | "heartbeat";
export type TriggerMode = "record_only" | "notify_direct" | "analyze_and_notify";
export type TriggerSeverity = "normal" | "urgent";

export type TriggerConfig = {
  /** webhook: JSON 字段路径，用于提取幂等去重键（如 "runId" / "event.id"） */
  dedupPath?: string;
  /** webhook: 状态字段路径（如 "status" / "state"） */
  statusPath?: string;
  /** webhook: 摘要/消息字段路径（如 "message" / "summary"） */
  summaryPath?: string;
  /** webhook: 匹配规则：any 全部放行 / equals 指定状态相等 / not_equals 不等于某值 / status_changed 状态变更时触发 */
  matchOp?: "any" | "equals" | "not_equals" | "status_changed";
  /** webhook: matchOp 对应的值（如 "failed" / "ok"） */
  matchValue?: string;
  /** 冷却时间（秒，0 表示不限） */
  cooldownSec?: number;
  /** internal: 订阅的内部事件名（目前支持 "backup"） */
  eventType?: "backup";
  /** internal(backup): 仅失败时触发（默认 true） */
  onlyOnFailure?: boolean;
  /** http_poll: 轮询 URL */
  url?: string;
  /** http_poll: 轮询间隔（分钟，最小 5，最大 1440） */
  intervalMin?: number;
  /** http_poll: 可选 JSON 游标路径（如 "0.id" / "tag_name"） */
  cursorPath?: string;
  /** http_poll: 允许请求内网地址（仅管理员） */
  allowPrivate?: boolean;
  /** http_poll: 可选自定义请求头（如 Authorization / X-API-Key）；对外返回时自动脱敏 */
  headers?: Record<string, string>;
  /** analyze_and_notify: 交给模型分析时的补充提示（可选） */
  analysisPrompt?: string;
};

export type TriggerCursorState = {
  lastStatus?: string;
  lastHash?: string;
  lastEtag?: string;
  lastModified?: string;
  lastCursor?: string;
  lastCheckAt?: number;
  lastError?: string;
};

export type BotTrigger = {
  id: string;
  botId: string;
  owner: string;
  name: string;
  kind: TriggerKind;
  config: TriggerConfig;
  hasSecret: boolean;
  mode: TriggerMode;
  severity: TriggerSeverity;
  cursorState: TriggerCursorState;
  enabled: boolean;
  lastSeenAt?: number;
  lastTriggeredAt?: number;
  createdAt: number;
};

export type BotEventStatus = "pending" | "analyzing" | "notified" | "silent" | "archived" | "failed" | "cancelled";

export type EventDeliveryState = {
  attempts?: number;
  channels?: Record<string, "sent" | "failed" | "skipped" | "quiet_deferred">;
  error?: string;
  notifiedAt?: number;
};

export type BotEventRecord = {
  id: number;
  triggerId: string;
  botId: string;
  owner: string;
  dedupKey: string;
  status: BotEventStatus;
  summary: string;
  payload?: string;
  analysisConvKey?: string;
  deliveryState: EventDeliveryState;
  leaseUntil: number;
  createdAt: number;
};

export const TRIGGER_LIMITS = {
  perBot: 15,
  name: 60,
  payloadBytes: 16_000,
  eventsKeptPerBot: 200,
};

export const triggerEvents = new EventEmitter<{
  changed: [botId: string];
  eventQueued: [eventId: number, botId: string];
}>();

type TriggerRow = {
  id: string;
  bot_id: string;
  owner: string;
  name: string;
  kind: string;
  config: string;
  secret_hash: string | null;
  mode: string;
  severity: string;
  cursor_state: string;
  enabled: number;
  last_seen_at: number | null;
  last_triggered_at: number | null;
  created_at: number;
};

type EventRow = {
  id: number;
  trigger_id: string;
  bot_id: string;
  owner: string;
  dedup_key: string;
  status: string;
  summary: string;
  payload: string | null;
  analysis_conv_key: string | null;
  delivery_state: string;
  lease_until: number;
  created_at: number;
};

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function rowToTrigger(row: TriggerRow): BotTrigger {
  return {
    id: row.id,
    botId: row.bot_id,
    owner: row.owner,
    name: row.name,
    kind: row.kind as TriggerKind,
    config: safeJson<TriggerConfig>(row.config, {}),
    hasSecret: !!row.secret_hash,
    mode: row.mode as TriggerMode,
    severity: row.severity === "urgent" ? "urgent" : "normal",
    cursorState: safeJson<TriggerCursorState>(row.cursor_state, {}),
    enabled: row.enabled === 1,
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.last_triggered_at ? { lastTriggeredAt: row.last_triggered_at } : {}),
    createdAt: row.created_at,
  };
}

function rowToEvent(row: EventRow): BotEventRecord {
  return {
    id: row.id,
    triggerId: row.trigger_id,
    botId: row.bot_id,
    owner: row.owner,
    dedupKey: row.dedup_key,
    status: row.status as BotEventStatus,
    summary: row.summary,
    ...(row.payload ? { payload: row.payload } : {}),
    ...(row.analysis_conv_key ? { analysisConvKey: row.analysis_conv_key } : {}),
    deliveryState: safeJson<EventDeliveryState>(row.delivery_state, {}),
    leaseUntil: row.lease_until,
    createdAt: row.created_at,
  };
}

export function hashSecret(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function newSecret(): { token: string; hash: string } {
  const token = crypto.randomBytes(32).toString("hex");
  return { token, hash: hashSecret(token) };
}

/** 校验 IP 是否属于私网 / 回环 / 链路本地 / 保留地址（SSRF 防护） */
export function isPrivateIp(address: string): boolean {
  try {
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
      parsed = (parsed as ipaddr.IPv6).toIPv4Address();
    }
    return parsed.range() !== "unicast";
  } catch {
    return true;
  }
}

/** 校验 HTTP 轮询 URL 合法性与 SSRF 约束 */
export async function validatePollUrl(rawUrl: string, allowPrivate: boolean): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw new Error("轮询地址格式无效");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("轮询地址只支持 http 或 https");
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate) {
    if (u.protocol !== "https:") throw new Error("普通成员的轮询地址必须使用 https");
    if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
      throw new Error("不允许轮询本机或内网地址");
    }
    if (ipaddr.isValid(host)) {
      if (isPrivateIp(host)) throw new Error("不允许轮询私网或保留 IP 地址");
    } else {
      const resolved = await dns.lookup(host, { all: true }).catch(() => []);
      if (!resolved.length) throw new Error("无法解析轮询域名");
      if (resolved.some((r) => isPrivateIp(r.address))) {
        throw new Error("轮询域名解析到内网地址，已拒绝");
      }
    }
  }
  return u;
}

const SENSITIVE_HEADER_RE = /auth|token|key|secret|cookie|pass/i;
const HEADER_MASK = "••••";

function cleanPollHeaders(raw: unknown, prev?: Record<string, string>): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [kRaw, vRaw] of Object.entries(raw as Record<string, unknown>)) {
    const k = kRaw.trim();
    if (!k) continue;
    if (!/^[A-Za-z0-9-]+$/.test(k) || k.length > 64) throw new Error(`请求头名称无效：${k}`);
    if (/^(?:host|content-length|connection|transfer-encoding)$/i.test(k)) continue;
    let v = typeof vRaw === "string" ? vRaw.trim() : "";
    if (!v) continue;
    if (/[\r\n]/.test(v) || v.length > 2000) throw new Error(`请求头 ${k} 值格式无效`);
    // 前端把打码后的敏感头原样传回来时，保留旧值
    if (v === HEADER_MASK && prev) {
      const oldKey = Object.keys(prev).find((ok) => ok.toLowerCase() === k.toLowerCase());
      if (oldKey) v = prev[oldKey]!;
    }
    out[k] = v;
    count++;
    if (count >= 10) break;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 对外返回 Trigger 时，脱敏 HTTP 轮询里的敏感请求头值 */
export function redactTrigger(t: BotTrigger): BotTrigger {
  if (!t.config.headers) return t;
  const masked: Record<string, string> = {};
  for (const [k, v] of Object.entries(t.config.headers)) {
    masked[k] = SENSITIVE_HEADER_RE.test(k) ? HEADER_MASK : v;
  }
  return { ...t, config: { ...t.config, headers: masked } };
}

function cleanConfig(kind: TriggerKind, raw: unknown, isAdminUser: boolean, prevCfg?: TriggerConfig): TriggerConfig {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const str = (k: string, max = 120) => (typeof r[k] === "string" ? (r[k] as string).trim().slice(0, max) : undefined);
  const cooldownRaw = r.cooldownSec !== undefined ? Number(r.cooldownSec) : 0;
  const cooldownSec = Number.isFinite(cooldownRaw) ? Math.max(0, Math.min(86_400, Math.round(cooldownRaw))) : 0;
  const analysisPrompt = str("analysisPrompt", 1000);

  if (kind === "webhook") {
    const matchOp = (["any", "equals", "not_equals", "status_changed"] as const).includes(r.matchOp as "any")
      ? (r.matchOp as TriggerConfig["matchOp"])
      : "any";
    return {
      dedupPath: str("dedupPath") || "eventId",
      statusPath: str("statusPath") || "status",
      summaryPath: str("summaryPath") || "message",
      matchOp,
      ...(str("matchValue") ? { matchValue: str("matchValue") } : {}),
      cooldownSec,
      ...(analysisPrompt ? { analysisPrompt } : {}),
    };
  }
  if (kind === "internal") {
    if (!isAdminUser) throw new Error("只有管理员可以创建系统内部事件监听");
    const eventType = r.eventType === "backup" || !r.eventType ? "backup" : null;
    if (!eventType) throw new Error("不支持的内部事件类型");
    return {
      eventType,
      onlyOnFailure: r.onlyOnFailure !== false,
      cooldownSec,
      ...(analysisPrompt ? { analysisPrompt } : {}),
    };
  }
  if (kind === "http_poll") {
    const url = str("url", 1000);
    if (!url) throw new Error("请填写轮询地址");
    const allowPrivate = r.allowPrivate === true;
    if (allowPrivate && !isAdminUser) throw new Error("只有管理员可以开启内网地址轮询");
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("只支持 http / https");
      if (!allowPrivate && parsed.protocol !== "https:") throw new Error("公网轮询必须使用 https");
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : "轮询地址格式无效");
    }
    const intervalRaw = r.intervalMin !== undefined ? Number(r.intervalMin) : 30;
    const intervalMin = Number.isFinite(intervalRaw) ? Math.max(5, Math.min(1440, Math.round(intervalRaw))) : 30;
    const headers = r.headers !== undefined ? cleanPollHeaders(r.headers, prevCfg?.headers) : prevCfg?.headers;
    return {
      url,
      intervalMin,
      ...(str("cursorPath") ? { cursorPath: str("cursorPath") } : {}),
      ...(allowPrivate ? { allowPrivate: true } : {}),
      ...(headers ? { headers } : {}),
      cooldownSec,
      ...(analysisPrompt ? { analysisPrompt } : {}),
    };
  }
  return { cooldownSec, ...(analysisPrompt ? { analysisPrompt } : {}) };
}

// ---------- CRUD ----------

export function listTriggers(botId: string): BotTrigger[] {
  const rows = sql("SELECT * FROM bot_triggers WHERE bot_id = ? ORDER BY created_at DESC").all(botId) as TriggerRow[];
  return rows.map(rowToTrigger);
}

export function listEnabledTriggersByKind(kind: TriggerKind): BotTrigger[] {
  const rows = sql("SELECT * FROM bot_triggers WHERE kind = ? AND enabled = 1").all(kind) as TriggerRow[];
  return rows.map(rowToTrigger);
}

export function getTrigger(id: string): BotTrigger | undefined {
  const row = sql("SELECT * FROM bot_triggers WHERE id = ?").get(id) as TriggerRow | undefined;
  return row ? rowToTrigger(row) : undefined;
}

export type CreateTriggerInput = {
  name: string;
  kind: TriggerKind;
  mode?: TriggerMode;
  severity?: TriggerSeverity;
  config?: TriggerConfig;
  enabled?: boolean;
};

export function createTrigger(actorId: string, botId: string, input: CreateTriggerInput): { trigger: BotTrigger; secret?: string } {
  const bot = getBot(botId);
  if (!bot || bot.archivedAt) throw new Error("找不到这个 Bot");
  if (!isBotOwner(botId, actorId)) throw new Error("只有 Bot 所有者可以管理事件监听");
  const user = getUser(actorId);
  const count = (sql("SELECT COUNT(*) AS n FROM bot_triggers WHERE bot_id = ?").get(botId) as { n: number }).n;
  if (count >= TRIGGER_LIMITS.perBot) throw new Error(`单个 Bot 最多创建 ${TRIGGER_LIMITS.perBot} 个事件监听`);

  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ").slice(0, TRIGGER_LIMITS.name) : "";
  if (!name) throw new Error("请填写事件监听名称");
  if (!["webhook", "internal", "http_poll"].includes(input.kind)) throw new Error("无效的事件源类型");
  const mode: TriggerMode = ["record_only", "notify_direct", "analyze_and_notify"].includes(String(input.mode))
    ? (input.mode as TriggerMode)
    : "notify_direct";
  if (mode === "analyze_and_notify" && isAgyMonitoringRestricted(bot)) {
    throw new Error("Antigravity（agy）不允许用于事件监听的「AI 分析推送」高频监控分析；请改用「规则直推（0 Token）/ 仅记录」，或在 Bot 设置中配置其他 Scout 引擎");
  }
  const severity: TriggerSeverity = input.severity === "urgent" ? "urgent" : "normal";
  const cfg = cleanConfig(input.kind, input.config, canManageSystemTriggers(user));
  const id = `trg_${crypto.randomBytes(6).toString("hex")}`;
  const sec = input.kind === "webhook" ? newSecret() : undefined;
  const now = Date.now();

  sql(`
    INSERT INTO bot_triggers (id, bot_id, owner, name, kind, config, secret_hash, mode, severity, cursor_state, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
  `).run(
    id,
    botId,
    bot.owner,
    name,
    input.kind,
    JSON.stringify(cfg),
    sec?.hash ?? null,
    mode,
    severity,
    input.enabled === false ? 0 : 1,
    now,
  );

  const trigger = getTrigger(id)!;
  triggerEvents.emit("changed", botId);
  return { trigger, ...(sec ? { secret: sec.token } : {}) };
}

export function updateTrigger(actorId: string, triggerId: string, patch: Partial<CreateTriggerInput>): BotTrigger {
  const cur = getTrigger(triggerId);
  if (!cur) throw new Error("事件监听不存在");
  if (!isBotOwner(cur.botId, actorId)) throw new Error("只有 Bot 所有者可以修改事件监听");
  const user = getUser(actorId);
  const name = patch.name !== undefined ? patch.name.trim().replace(/\s+/g, " ").slice(0, TRIGGER_LIMITS.name) : cur.name;
  if (!name) throw new Error("请填写事件监听名称");
  const mode = patch.mode && ["record_only", "notify_direct", "analyze_and_notify"].includes(patch.mode) ? patch.mode : cur.mode;
  const bot = getBot(cur.botId);
  if (mode === "analyze_and_notify" && bot && isAgyMonitoringRestricted(bot)) {
    throw new Error("Antigravity（agy）不允许用于事件监听的「AI 分析推送」高频监控分析；请改用「规则直推（0 Token）/ 仅记录」，或在 Bot 设置中配置其他 Scout 引擎");
  }
  const severity = patch.severity === "urgent" ? "urgent" : patch.severity === "normal" ? "normal" : cur.severity;
  const cfg = patch.config !== undefined ? cleanConfig(cur.kind, { ...cur.config, ...patch.config }, canManageSystemTriggers(user), cur.config) : cur.config;
  const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled ? 1 : 0;

  sql("UPDATE bot_triggers SET name = ?, config = ?, mode = ?, severity = ?, enabled = ? WHERE id = ?")
    .run(name, JSON.stringify(cfg), mode, severity, enabled, triggerId);
  triggerEvents.emit("changed", cur.botId);
  return getTrigger(triggerId)!;
}

export function rotateTriggerSecret(actorId: string, triggerId: string): { trigger: BotTrigger; secret: string } {
  const cur = getTrigger(triggerId);
  if (!cur) throw new Error("事件监听不存在");
  if (!isBotOwner(cur.botId, actorId)) throw new Error("只有 Bot 所有者可以轮换密钥");
  if (cur.kind !== "webhook") throw new Error("只有 Webhook 监听支持密钥轮换");
  const sec = newSecret();
  sql("UPDATE bot_triggers SET secret_hash = ? WHERE id = ?").run(sec.hash, triggerId);
  triggerEvents.emit("changed", cur.botId);
  return { trigger: getTrigger(triggerId)!, secret: sec.token };
}

export function deleteTrigger(actorId: string, triggerId: string): boolean {
  const cur = getTrigger(triggerId);
  if (!cur) return false;
  if (!isBotOwner(cur.botId, actorId)) throw new Error("只有 Bot 所有者可以删除事件监听");
  transaction(() => {
    sql("DELETE FROM bot_events WHERE trigger_id = ?").run(triggerId);
    sql("DELETE FROM bot_triggers WHERE id = ?").run(triggerId);
  });
  triggerEvents.emit("changed", cur.botId);
  return true;
}

/** 恒定时间校验 Webhook Bearer Token，返回对应的 Trigger */
export function verifyWebhookToken(triggerId: string, token: string): BotTrigger | undefined {
  if (!triggerId || !token) return undefined;
  const row = sql("SELECT * FROM bot_triggers WHERE id = ? AND kind = 'webhook'").get(triggerId) as TriggerRow | undefined;
  if (!row || !row.secret_hash) return undefined;
  const got = Buffer.from(hashSecret(token), "hex");
  const want = Buffer.from(row.secret_hash, "hex");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return undefined;
  return rowToTrigger(row);
}

// ---------- Zero-LLM 确定性预检 ----------

/** 按点路径从对象中读取标量字符串（如 "data.status" / "items.0.id"） */
export function extractPath(obj: unknown, pathStr: string | undefined): string | undefined {
  if (!pathStr || obj === null || obj === undefined) return undefined;
  let cur: unknown = obj;
  for (const part of pathStr.split(".").filter(Boolean)) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  if (cur === null || cur === undefined) return undefined;
  if (typeof cur === "string") return cur.trim();
  if (typeof cur === "number" || typeof cur === "boolean") return String(cur);
  return undefined;
}

function setNestedPath(target: Record<string, unknown>, pathStr: string | undefined, value: string): void {
  if (!pathStr) return;
  const parts = pathStr.split(".").filter(Boolean);
  if (!parts.length) return;
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    if (key === "__proto__" || key === "constructor" || key === "prototype") return;
    if (!cur[key] || typeof cur[key] !== "object" || Array.isArray(cur[key])) cur[key] = {};
    cur = cur[key] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (leaf === "__proto__" || leaf === "constructor" || leaf === "prototype") return;
  cur[leaf] = value;
}

/** 按触发器配置的字段路径与匹配规则，合成一份必然能验证链路的模拟测试载荷 */
export function buildSampleWebhookPayload(trigger: BotTrigger, now = Date.now()): Record<string, unknown> {
  const cfg = trigger.config;
  const out: Record<string, unknown> = { test: true, sentAt: new Date(now).toISOString() };
  const dedupVal = `test-${now}`;
  let statusVal = "failed";
  if (cfg.matchOp === "equals") {
    statusVal = cfg.matchValue || "failed";
  } else if (cfg.matchOp === "not_equals") {
    statusVal = cfg.matchValue === "failed" ? "warning" : "failed";
  } else if (cfg.matchOp === "status_changed") {
    statusVal = trigger.cursorState.lastStatus === "failed" ? "recovered" : "failed";
  }
  setNestedPath(out, cfg.dedupPath || "eventId", dedupVal);
  setNestedPath(out, cfg.statusPath || "status", statusVal);
  setNestedPath(out, cfg.summaryPath || "message", `模拟测试事件（${trigger.name} · status=${statusVal}）`);
  return out;
}

export type PrecheckDecision =
  | { accepted: false; reason: "disabled" | "duplicate" | "rule_unmatched" | "cooldown" | "unchanged" }
  | { accepted: true; event: BotEventRecord };

/** Webhook 入站 Zero-LLM 预检与幂等入库（单事务更新游标与事件） */
export function ingestWebhookEvent(trigger: BotTrigger, body: unknown, now = Date.now()): PrecheckDecision {
  if (!trigger.enabled) return { accepted: false, reason: "disabled" };
  const cfg = trigger.config;
  const payloadStr = JSON.stringify(body ?? {}).slice(0, TRIGGER_LIMITS.payloadBytes);
  const statusVal = extractPath(body, cfg.statusPath);
  const explicitDedup = extractPath(body, cfg.dedupPath);
  const dedupKey = explicitDedup || crypto.createHash("sha256").update(payloadStr).digest("hex").slice(0, 24);
  const summaryRaw = extractPath(body, cfg.summaryPath);
  const summary = summaryRaw
    ? `${trigger.name}：${summaryRaw}`.slice(0, 300)
    : statusVal
      ? `${trigger.name} · 状态：${statusVal}`
      : `${trigger.name} 收到新事件（${dedupKey}）`;

  return transaction(() => {
    const freshRow = sql("SELECT * FROM bot_triggers WHERE id = ?").get(trigger.id) as TriggerRow | undefined;
    if (!freshRow || freshRow.enabled !== 1) return { accepted: false as const, reason: "disabled" as const };
    const fresh = rowToTrigger(freshRow);
    const prevStatus = fresh.cursorState.lastStatus;
    const nextCursor: TriggerCursorState = {
      ...fresh.cursorState,
      ...(statusVal !== undefined ? { lastStatus: statusVal } : {}),
      lastCheckAt: now,
    };

    // 先记下 last_seen_at 与当前状态
    sql("UPDATE bot_triggers SET last_seen_at = ?, cursor_state = ? WHERE id = ?")
      .run(now, JSON.stringify(nextCursor), trigger.id);

    // 1. 规则过滤（Zero-LLM）
    const op = cfg.matchOp ?? "any";
    const matchVal = cfg.matchValue ?? "";
    let matched = true;
    if (op === "equals") matched = statusVal === matchVal;
    else if (op === "not_equals") matched = statusVal !== matchVal;
    else if (op === "status_changed") matched = statusVal !== undefined && statusVal !== prevStatus;
    if (!matched) return { accepted: false as const, reason: "rule_unmatched" as const };

    // 2. 冷却期拦截（防告警风暴）
    const cooldownMs = (cfg.cooldownSec ?? 0) * 1000;
    if (cooldownMs > 0 && fresh.lastTriggeredAt && now - fresh.lastTriggeredAt < cooldownMs) {
      return { accepted: false as const, reason: "cooldown" as const };
    }

    // 3. 幂等去重入库
    const res = sql(`
      INSERT OR IGNORE INTO bot_events (trigger_id, bot_id, owner, dedup_key, status, summary, payload, delivery_state, lease_until, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, '{}', 0, ?)
    `).run(trigger.id, trigger.botId, trigger.owner, dedupKey, summary, payloadStr, now);

    if (!res.changes) return { accepted: false as const, reason: "duplicate" as const };

    sql("UPDATE bot_triggers SET last_triggered_at = ? WHERE id = ?").run(now, trigger.id);
    trimBotEvents(trigger.botId);
    const ev = rowToEvent(sql("SELECT * FROM bot_events WHERE id = ?").get(Number(res.lastInsertRowid)) as EventRow);
    triggerEvents.emit("eventQueued", ev.id, ev.botId);
    triggerEvents.emit("changed", ev.botId);
    return { accepted: true as const, event: ev };
  });
}

/** 内部事件或 HTTP 轮询产出事件入库 */
export function recordTriggerEvent(
  trigger: BotTrigger,
  input: { dedupKey: string; summary: string; payload?: unknown; nextCursor?: TriggerCursorState },
  now = Date.now(),
): PrecheckDecision {
  if (!trigger.enabled) return { accepted: false, reason: "disabled" };
  const payloadStr = input.payload !== undefined ? JSON.stringify(input.payload).slice(0, TRIGGER_LIMITS.payloadBytes) : null;
  return transaction(() => {
    const freshRow = sql("SELECT * FROM bot_triggers WHERE id = ?").get(trigger.id) as TriggerRow | undefined;
    if (!freshRow || freshRow.enabled !== 1) return { accepted: false as const, reason: "disabled" as const };
    const fresh = rowToTrigger(freshRow);
    const mergedCursor = { ...fresh.cursorState, ...(input.nextCursor ?? {}), lastCheckAt: now };
    sql("UPDATE bot_triggers SET last_seen_at = ?, cursor_state = ? WHERE id = ?")
      .run(now, JSON.stringify(mergedCursor), trigger.id);

    const cooldownMs = (fresh.config.cooldownSec ?? 0) * 1000;
    if (cooldownMs > 0 && fresh.lastTriggeredAt && now - fresh.lastTriggeredAt < cooldownMs) {
      return { accepted: false as const, reason: "cooldown" as const };
    }

    const res = sql(`
      INSERT OR IGNORE INTO bot_events (trigger_id, bot_id, owner, dedup_key, status, summary, payload, delivery_state, lease_until, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, '{}', 0, ?)
    `).run(trigger.id, trigger.botId, trigger.owner, input.dedupKey, input.summary.slice(0, 300), payloadStr, now);

    if (!res.changes) return { accepted: false as const, reason: "duplicate" as const };
    sql("UPDATE bot_triggers SET last_triggered_at = ? WHERE id = ?").run(now, trigger.id);
    trimBotEvents(trigger.botId);
    const ev = rowToEvent(sql("SELECT * FROM bot_events WHERE id = ?").get(Number(res.lastInsertRowid)) as EventRow);
    triggerEvents.emit("eventQueued", ev.id, ev.botId);
    triggerEvents.emit("changed", ev.botId);
    return { accepted: true as const, event: ev };
  });
}

/** HTTP 轮询 Zero-LLM 对比：对比 ETag / Last-Modified / JSON 游标 / SHA-256 哈希 */
export function evaluatePollResult(
  trigger: BotTrigger,
  res: { status: number; etag?: string | null; lastModified?: string | null; bodyText: string },
  now = Date.now(),
): PrecheckDecision {
  const prev = trigger.cursorState;
  if (res.status === 304) {
    sql("UPDATE bot_triggers SET last_seen_at = ?, cursor_state = ? WHERE id = ?")
      .run(now, JSON.stringify({ ...prev, lastCheckAt: now, lastError: undefined }), trigger.id);
    return { accepted: false, reason: "unchanged" };
  }

  let cursorVal: string | undefined;
  let parsedJson: unknown;
  if (trigger.config.cursorPath) {
    try {
      parsedJson = JSON.parse(res.bodyText);
      cursorVal = extractPath(parsedJson, trigger.config.cursorPath);
    } catch {
      // 非 JSON 按文本哈希兜底
    }
  }
  const hash = crypto.createHash("sha256").update(res.bodyText).digest("hex").slice(0, 24);
  const etag = res.etag?.trim() || undefined;
  const lastModified = res.lastModified?.trim() || undefined;

  const unchanged =
    (cursorVal !== undefined && prev.lastCursor === cursorVal) ||
    (cursorVal === undefined && prev.lastHash === hash);

  const nextCursor: TriggerCursorState = {
    ...prev,
    lastHash: hash,
    ...(etag ? { lastEtag: etag } : {}),
    ...(lastModified ? { lastModified } : {}),
    ...(cursorVal !== undefined ? { lastCursor: cursorVal } : {}),
    lastCheckAt: now,
    lastError: undefined,
  };

  // 首次建立基线不误报，只记录游标
  const isBaseline = !prev.lastHash && prev.lastCursor === undefined;
  if (unchanged || isBaseline) {
    sql("UPDATE bot_triggers SET last_seen_at = ?, cursor_state = ? WHERE id = ?")
      .run(now, JSON.stringify(nextCursor), trigger.id);
    return { accepted: false, reason: "unchanged" };
  }

  const dedupKey = cursorVal ? `cursor:${cursorVal}` : `hash:${hash}`;
  const summary = cursorVal
    ? `${trigger.name} 检测到更新（${cursorVal}）`
    : `${trigger.name} 内容发生变化（HTTP ${res.status}）`;
  return recordTriggerEvent(
    trigger,
    {
      dedupKey,
      summary,
      payload: parsedJson ?? { status: res.status, excerpt: res.bodyText.slice(0, 2000) },
      nextCursor,
    },
    now,
  );
}

export function markTriggerPollError(triggerId: string, error: string, now = Date.now()): void {
  const cur = getTrigger(triggerId);
  if (!cur) return;
  const next: TriggerCursorState = { ...cur.cursorState, lastCheckAt: now, lastError: error.slice(0, 200) };
  sql("UPDATE bot_triggers SET cursor_state = ? WHERE id = ?").run(JSON.stringify(next), triggerId);
}

function trimBotEvents(botId: string): void {
  sql(`
    DELETE FROM bot_events
    WHERE bot_id = ? AND id NOT IN (
      SELECT id FROM bot_events WHERE bot_id = ? ORDER BY id DESC LIMIT ?
    )
  `).run(botId, botId, TRIGGER_LIMITS.eventsKeptPerBot);
}

// ---------- 事件收件箱查询与重试 ----------

export function listBotEvents(userId: string, botId: string, limit = 50): BotEventRecord[] {
  if (!getBotForUser(userId, botId)) return [];
  const cap = Math.max(1, Math.min(200, limit));
  const rows = sql("SELECT * FROM bot_events WHERE bot_id = ? ORDER BY id DESC LIMIT ?").all(botId, cap) as EventRow[];
  return rows.map(rowToEvent);
}

export function getBotEvent(eventId: number): BotEventRecord | undefined {
  const row = sql("SELECT * FROM bot_events WHERE id = ?").get(eventId) as EventRow | undefined;
  return row ? rowToEvent(row) : undefined;
}

export function retryBotEventDelivery(actorId: string, botId: string, eventId: number): boolean {
  if (!getBotForUser(actorId, botId)) throw new Error("无权操作该 Bot");
  const changed = sql(`
    UPDATE bot_events
    SET status = 'pending', lease_until = 0, delivery_state = '{}'
    WHERE id = ? AND bot_id = ? AND status IN ('failed', 'cancelled')
  `).run(eventId, botId).changes;
  if (!changed) return false;
  triggerEvents.emit("eventQueued", eventId, botId);
  triggerEvents.emit("changed", botId);
  return true;
}

export function countRecentBotEvents(botId: string, sinceMs: number): number {
  const row = sql("SELECT COUNT(*) AS n FROM bot_events WHERE bot_id = ? AND created_at > ?").get(botId, sinceMs) as { n: number };
  return row.n;
}
