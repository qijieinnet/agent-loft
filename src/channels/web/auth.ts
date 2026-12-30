// Web 登录鉴权。
//
// 这个页面能让 agent 在这台机器上执行命令，等同于一个远程 shell，所以：
//   - 密码用 scrypt 哈希存，不存明文（账号见 core/users.ts）；
//   - 一个用户都没有时，必须拿终端 / 日志里打印的一次性设置码才能建第一个管理员
//     （否则谁先打开页面谁就成了主人）；
//   - 登录态是随机 token，服务端只存它的哈希，HttpOnly cookie；
//   - 同一 IP 连续输错会被锁一段时间。
import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import { EventEmitter } from "node:events";
import path from "node:path";
import { config, saveConfig } from "../../core/config.js";
import { sql, transaction } from "../../core/db.js";
import { createUser, getUser, hasUsers, legacyOwnerId, updateUser, userEvents, type PublicUser, type User } from "../../core/users.js";
import { dataDir, fileStamp, readJson, writeJsonAtomic } from "../../home.js";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 登录态被撤销（退出、改密码、踢设备、用户被停用 / 删除）时通知 WebSocket 那边立刻断开对应连接 */
export const authEvents = new EventEmitter<{ revoked: [] }>();
userEvents.on("changed", () => authEvents.emit("revoked"));
const sessionsPath = path.join(dataDir, "web-sessions.json");
const setupTokenPath = path.join(dataDir, "web-setup-token");

export type WebSession = {
  /** 升级前的登录态没有这个字段：读的时候认给迁移出来的那个管理员（legacyOwnerId） */
  userId?: string;
  createdAt: number;
  expiresAt: number;
  lastSeen: number;
  ip: string;
  userAgent: string;
};

let sessions: Record<string, WebSession> | null = null;
let loadedStamp = "";

function forgetSession(store: Record<string, WebSession>, id: string): void {
  if (!store[id]) return;
  delete store[id];
}

function readSessions(): Record<string, WebSession> {
  // 终端里 agent-loft passwd 会清空登录态：文件变了就重新读，让被踢的设备立刻失效
  const stamp = fileStamp(sessionsPath);
  if (!sessions || stamp !== loadedStamp) {
    sessions = readJson<Record<string, WebSession>>(sessionsPath, {});
    loadedStamp = stamp;
  }
  return sessions;
}

// 调用者持有 SQLite 写锁。旧登录态补归属、清理过期设备和 JSON 改写一起串行执行。
function loadSessions(): Record<string, WebSession> {
  const sessions = readSessions();
  const now = Date.now();
  let stamped = false;
  for (const [id, s] of Object.entries(sessions)) {
    if (s.expiresAt < now) {
      forgetSession(sessions, id);
      stamped = true;
    }
    else if (!s.userId) {
      // 升级前的登录态：认给迁移出来的管理员，并且记下来，之后那个管理员被删了也不会换人
      const owner = legacyOwnerId();
      if (owner) {
        s.userId = owner;
        stamped = true;
      }
    }
  }
  if (stamped) saveSessions();
  return sessions;
}

function saveSessions(): void {
  writeJsonAtomic(sessionsPath, sessions ?? {});
  loadedStamp = fileStamp(sessionsPath);
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function pushSessionId(token: string): string {
  return sha256(token);
}

export function activePushSession(id: string, userId: string): boolean {
  let session = readSessions()[id];
  if (session && !session.userId) session = transaction(() => loadSessions()[id]);
  return !!session && session.expiresAt > Date.now() && ownerOf(session) === userId;
}

function ownerOf(s: WebSession): string | undefined {
  return s.userId;
}

// ---------- 首次设置 ----------

/** 还一个用户都没有：页面上要先建管理员 */
export function needsSetup(): boolean {
  return !hasUsers();
}

/**
 * 建第一个管理员（页面上用设置码，或终端里 agent-loft passwd）。
 * 之前残留的登录态全部作废：否则它们没记用户，会被当成升级前的登录态认给这个新管理员。
 */
export function setupFirstAdmin(name: string, password: string): PublicUser {
  return transaction(() => {
    if (hasUsers()) throw new Error("已经设置过了");
    const old = loadSessions();
    const user = createUser({ name: name.trim() || "admin", password, role: "admin" });
    for (const id of Object.keys(old)) forgetSession(old, id);
    sessions = {};
    saveSessions();
    fs.rmSync(setupTokenPath, { force: true });
    authEvents.emit("revoked");
    return user;
  });
}

/** 一个用户都没有时生成（或沿用）一次性设置码，打印到日志里。 */
export function ensureSetupToken(): string | null {
  return transaction(() => {
    if (hasUsers()) return null;
    try {
      const existing = fs.readFileSync(setupTokenPath, "utf8").trim();
      if (existing) return existing;
    } catch {
      // 没有就新建
    }
    const token = crypto.randomBytes(6).toString("hex").toUpperCase();
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(setupTokenPath, token, { mode: 0o600 });
    return token;
  });
}

export function checkSetupToken(token: string): boolean {
  const expected = ensureSetupToken();
  if (!expected) return false;
  const a = Buffer.from(token.trim().toUpperCase());
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- 密码 ----------

/**
 * 改某个用户的密码：他所有已登录的设备下线。
 * 升级前那个全局密码（config.web.passwordHash）也一并清掉，旧密码从此不再有效。
 */
export function setUserPassword(userId: string, password: string): void {
  patchUser(userId, { password });
}

/**
 * 改用户（一次写盘，要么全改要么全不改），再处理副作用：
 * 改了密码或者停用了，他所有设备下线；改了密码，升级前的全局密码也作废。
 */
export function patchUser(userId: string, patch: Parameters<typeof updateUser>[1]): PublicUser {
  const updated = updateUser(userId, patch);
  if (patch.password !== undefined || patch.disabled === true) revokeUserSessions(userId);
  if (patch.password !== undefined && config().web.passwordHash) {
    const cfg = structuredClone(config());
    cfg.web.passwordHash = "";
    saveConfig(cfg);
  }
  return updated;
}

// ---------- 登录态 ----------

export function createSession(userId: string, ip: string, userAgent: string): string {
  return transaction(() => {
    const token = crypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    loadSessions()[sha256(token)] = { userId, createdAt: now, expiresAt: now + SESSION_TTL_MS, lastSeen: now, ip, userAgent };
    saveSessions();
    return token;
  });
}

/** 登录态对应的用户。用户被停用、删掉了也算无效 */
export function sessionUser(token: string | undefined): User | undefined {
  if (!token || !hasUsers()) return undefined;
  const id = sha256(token);
  const now = Date.now();
  let session = readSessions()[id];
  if (!session || session.expiresAt <= now) return undefined;
  if (!session.userId || now - session.lastSeen > 60_000) {
    session = transaction(() => {
      // 加锁后重读，另一服务可能刚踢掉这台设备。
      const current = loadSessions()[id];
      if (current && now - current.lastSeen > 60_000) {
        current.lastSeen = now;
        saveSessions();
      }
      return current;
    });
  }
  const user = getUser(session?.userId);
  return user && !user.disabled && !user.botOnly ? user : undefined;
}

export function destroySession(token: string | undefined): void {
  if (!token) return;
  return transaction(() => {
    forgetSession(loadSessions(), sha256(token));
    saveSessions();
    authEvents.emit("revoked");
  });
}

export type SessionView = WebSession & { id: string; current?: boolean; userId?: string; userName?: string };

/** 已登录的设备。给了 userId 就只列这个用户的 */
export function listSessions(userId?: string, currentToken?: string): SessionView[] {
  const current = currentToken && sha256(currentToken);
  return transaction(() => {
    return Object.entries(loadSessions())
      .filter(([, s]) => !userId || ownerOf(s) === userId)
      .map(([id, s]) => {
        const owner = ownerOf(s);
        const name = getUser(owner)?.name;
        return { ...s, id: id.slice(0, 12), ...(id === current ? { current: true } : {}), ...(owner ? { userId: owner } : {}), ...(name ? { userName: name } : {}) };
      });
  });
}

/** 踢掉一个设备。给了 userId 就只能踢这个用户自己的 */
export function revokeSession(idPrefix: string, userId?: string): boolean {
  if (!idPrefix) return false;
  return transaction(() => {
    const all = loadSessions();
    const hit = Object.keys(all).find((id) => id.startsWith(idPrefix) && (!userId || ownerOf(all[id]!) === userId));
    if (!hit) return false;
    forgetSession(all, hit);
    saveSessions();
    authEvents.emit("revoked");
    return true;
  });
}

/** 某个用户的所有设备下线 */
export function revokeUserSessions(userId: string): void {
  transaction(() => {
    sql("UPDATE device_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").run(Date.now(), userId);
    const all = loadSessions();
    for (const [id, s] of Object.entries(all)) if (ownerOf(s) === userId) forgetSession(all, id);
    saveSessions();
    authEvents.emit("revoked");
  });
}

// ---------- 防爆破 ----------
//
// 额度在「真要验密码的那一刻」同步扣掉，而不是先查后记：后者中间隔着读请求体的
// await，攻击者攒一大批请求同时提交，每个都能通过检查。

const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000;
/** 全局：就算对方能换 IP，一分钟内总共也只能试这么多次 */
const GLOBAL_MAX_PER_MIN = 30;

const attempts = new Map<string, { count: number; first: number; until: number }>();
let globalWindow = { start: 0, count: 0 };

/**
 * 占用一次尝试额度。返回 0 表示可以验证；否则返回还要等多少毫秒。
 * 同步执行，并发请求之间不会穿插。
 */
export function takeAttempt(ip: string): number {
  const now = Date.now();
  if (now - globalWindow.start >= 60_000) globalWindow = { start: now, count: 0 };
  if (globalWindow.count >= GLOBAL_MAX_PER_MIN) return globalWindow.start + 60_000 - now;

  let a = attempts.get(ip);
  if (a && a.until > now) return a.until - now;
  if (!a || now - a.first > WINDOW_MS) {
    if (attempts.size > 10_000) attempts.clear();
    a = { count: 0, first: now, until: 0 };
    attempts.set(ip, a);
  }
  if (a.count >= MAX_ATTEMPTS) {
    a.until = now + WINDOW_MS;
    return WINDOW_MS;
  }
  a.count += 1;
  globalWindow.count += 1;
  return 0;
}

/** 验证成功：这个 IP 的计数清零（全局窗口不退，防止拿一个正确密码洗额度） */
export function clearAttempts(ip: string): void {
  attempts.delete(ip);
}

// 原生设备凭据独立于 HttpOnly 会话；Access 和 Refresh 不能互换。
const DAY = 86_400_000;
const ACCESS_PREFIX = "aloft_at_";
type DeviceRow = { id: string; user_id: string; last_seen: number };

function issueTokens(deviceId: string, now: number) {
  return {
    deviceId,
    accessToken: ACCESS_PREFIX + crypto.randomBytes(32).toString("base64url"),
    refreshToken: "aloft_rt_" + crypto.randomBytes(32).toString("base64url"),
    expiresAt: now + DAY,
    refreshExpiresAt: now + 90 * DAY,
  };
}

export function createDeviceSession(userId: string, name: string, platform: string, ip: string, userAgent: string, previousId?: string) {
  let replaced = false;
  const pair = transaction(() => {
    // 仅允许重新登录本人已有的设备。客户端不能指定新设备的主键。
    const previous = previousId ? sql("SELECT id FROM device_sessions WHERE id=? AND user_id=?").get(previousId, userId) : undefined;
    const now = Date.now();
    const issued = issueTokens(previous ? String(previous.id) : "dev_" + crypto.randomBytes(16).toString("hex"), now);
    if (previous) {
      replaced = true;
      sql("DELETE FROM device_refresh_history WHERE device_id=?").run(issued.deviceId);
      sql("DELETE FROM device_sessions WHERE id=?").run(issued.deviceId);
    }
    sql(`INSERT INTO device_sessions (id,user_id,device_name,platform,access_token_hash,refresh_token_hash,
      access_expires_at,refresh_expires_at,created_at,last_seen,ip,user_agent) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(issued.deviceId, userId, name, platform, sha256(issued.accessToken), sha256(issued.refreshToken),
        issued.expiresAt, issued.refreshExpiresAt, now, now, ip, userAgent.slice(0, 512));
    return issued;
  });
  if (replaced) authEvents.emit("revoked");
  return pair;
}

export function rotateDeviceSession(token: string) {
  if (!/^aloft_rt_[A-Za-z0-9_-]{43}$/.test(token)) return;
  const hash = sha256(token);
  let revokedReplay = false;
  const result = transaction(() => {
    const now = Date.now();
    const row = sql(`SELECT id,user_id,last_seen FROM device_sessions
      WHERE refresh_token_hash=? AND revoked_at IS NULL AND refresh_expires_at>?`).get(hash, now) as DeviceRow | undefined;
    if (!row) {
      // 不在事务内抛 401，否则重放导致的吊销会被一起回滚。保留整条轮换链。
      const replay = sql("SELECT device_id FROM device_refresh_history WHERE token_hash=?").get(hash);
      if (replay) {
        const res = sql("UPDATE device_sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(now, String(replay.device_id));
        if (res.changes) revokedReplay = true;
      }
      return;
    }
    const user = getUser(row.user_id);
    if (!user || user.disabled || user.botOnly) return;
    const pair = issueTokens(row.id, now);
    sql("INSERT INTO device_refresh_history(token_hash,device_id) VALUES(?,?)").run(hash, row.id);
    sql(`UPDATE device_sessions SET access_token_hash=?,refresh_token_hash=?,access_expires_at=?,
      refresh_expires_at=?,last_seen=? WHERE id=?`).run(sha256(pair.accessToken), sha256(pair.refreshToken),
        pair.expiresAt, pair.refreshExpiresAt, now, row.id);
    return pair;
  });
  if (result || revokedReplay) authEvents.emit("revoked"); // 事务提交后再广播，避免监听器异常触发回滚
  return result;
}

function deviceSession(token: string) {
  const now = Date.now();
  const hash = sha256(token);
  const row = sql(`SELECT id,user_id,last_seen FROM device_sessions
    WHERE access_token_hash=? AND revoked_at IS NULL AND access_expires_at>?`).get(hash, now) as DeviceRow | undefined;
  if (!row) return;
  const user = getUser(row.user_id);
  if (!user || user.disabled || user.botOnly) return;
  if (now - row.last_seen > 60_000) sql("UPDATE device_sessions SET last_seen=? WHERE access_token_hash=?").run(now, hash);
  return { user, deviceId: row.id, token };
}

export function bearerSession(req: IncomingMessage) {
  const token = /^Bearer +([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
  return token?.startsWith(ACCESS_PREFIX) ? deviceSession(token) : undefined;
}

/** 只用于已经在握手时分离并验证过的凭据；Cookie 入口始终只调用 sessionUser。 */
export function socketUser(token: string) {
  return token.startsWith(ACCESS_PREFIX) ? deviceSession(token)?.user : sessionUser(token);
}

export function listDevices(userId?: string, current?: string) {
  const rows = sql(`SELECT id,user_id AS userId,device_name AS deviceName,platform,created_at AS createdAt,
    last_seen AS lastSeen,access_expires_at AS expiresAt,refresh_expires_at AS refreshExpiresAt,ip,user_agent AS userAgent
    FROM device_sessions WHERE revoked_at IS NULL AND refresh_expires_at>? ${userId ? "AND user_id=?" : ""}
    ORDER BY last_seen DESC`).all(Date.now(), ...(userId ? [userId] : []));
  return rows.map(row => ({ ...row, current: row.id === current }));
}

export function revokeDevice(deviceId: string, userId?: string): boolean {
  const result = sql(`UPDATE device_sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL
    ${userId ? "AND user_id=?" : ""}`).run(Date.now(), deviceId, ...(userId ? [userId] : []));
  if (result.changes) authEvents.emit("revoked");
  return !!result.changes;
}

export function pruneDeviceSessions(): void {
  transaction(() => {
    sql("DELETE FROM device_refresh_history WHERE device_id IN (SELECT id FROM device_sessions WHERE revoked_at IS NOT NULL OR refresh_expires_at<=?)").run(Date.now());
    sql("DELETE FROM device_sessions WHERE revoked_at IS NOT NULL OR refresh_expires_at<=?").run(Date.now());
  });
}
