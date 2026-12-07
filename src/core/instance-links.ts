// Cross-instance communication channels: pairing, token auth, scope control,
// Cloudflare Access credentials, and shared M2M HTTP transport.
import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";
import { sql, transaction } from "./db.js";
import { selfName } from "./servers.js";
import { INSTANCE_LINK_V1 } from "./service-paths.js";
import { getUser } from "./users.js";

export type LinkScope = "memory-sync" | "memo-sync";

export interface LinkScopeDef {
  id: LinkScope;
  label: string;
  description: string;
}

export const LINK_SCOPES: readonly LinkScopeDef[] = [
  { id: "memory-sync", label: "记忆同步", description: "同步个人档案、记忆条目、摘要与聊天正文" },
  { id: "memo-sync", label: "备忘录同步", description: "跨设备同步内置本地笔记库（文档、图片与目录）" },
];

const VALID_SCOPES = new Set<string>(LINK_SCOPES.map((s) => s.id));
export const DEFAULT_LINK_SCOPES: LinkScope[] = LINK_SCOPES.map((s) => s.id);

export const deviceIdPattern = /^[0-9a-f]{32}$/;
export const tokenPattern = /^[a-f0-9]{64}$/;
export const linkIdPattern = /^[a-z0-9_-]{4,40}$/;

export type AccessToken = { clientId: string; clientSecret: string };

export interface OutboundLinkRow {
  user_id: string;
  id: string;
  name: string;
  url: string;
  remote_device: string;
  token: string;
  scopes: string;
  access_client_id: string | null;
  access_client_secret: string | null;
  created_at: number;
  last_used: number | null;
  last_error: string | null;
}

export interface OutboundLinkInfo {
  id: string;
  name: string;
  url: string;
  remoteDevice: string;
  scopes: LinkScope[];
  accessConfigured: boolean;
  createdAt: number;
  lastUsed: number | null;
  lastError: string | null;
  usedBy: string[];
}

export interface InboundPeerInfo {
  device: string;
  name: string;
  scopes: LinkScope[];
  createdAt: number;
  lastSeen: number | null;
}

export interface AuthenticatedPeer {
  user_id: string;
  device: string;
  name: string;
  scopes: LinkScope[];
}

export class ServiceHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ServiceHttpError";
  }
}

export class LinkAuthError extends Error {
  constructor(
    public readonly status: 401 | 403,
    message: string,
  ) {
    super(message);
    this.name = "LinkAuthError";
  }
}

type LinkConsumer = {
  label: string;
  usesOutbound: (userId: string, linkId: string) => boolean;
  onOutboundRemoved?: (userId: string, linkId: string) => void;
};

const consumers = new Map<string, LinkConsumer>();

export function registerLinkConsumer(id: string, consumer: LinkConsumer): void {
  consumers.set(id, consumer);
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const randomHex = (bytes = 16) => randomBytes(bytes).toString("hex");
const activeUser = (u: string) => {
  const user = getUser(u);
  return !!user && !user.disabled;
};

function clipName(raw: unknown, fallback = ""): string {
  const cleaned = [...String(raw ?? "").trim()].slice(0, 60).join("");
  return cleaned || fallback;
}

export function localInstanceName(): string {
  return clipName(selfName(config().servers), "agent-loft");
}

export function normalizeScopes(raw: unknown, fallback?: LinkScope[]): LinkScope[] {
  if (raw === undefined) return fallback ? [...fallback] : [...DEFAULT_LINK_SCOPES];
  if (!Array.isArray(raw)) throw new Error("能力权限格式无效");
  const out = [...new Set(raw.map((s) => String(s)).filter((s): s is LinkScope => VALID_SCOPES.has(s)))];
  if (!out.length) throw new Error("请至少选择一项通道能力");
  return out;
}

function parseStoredScopes(raw: string): LinkScope[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((s): s is LinkScope => typeof s === "string" && VALID_SCOPES.has(s));
  } catch {
    return [];
  }
}

export function normalizeServiceEndpoint(raw: string): string {
  let url: URL;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error("请输入对端实例的 HTTPS 地址");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("请输入对端实例的 HTTPS 地址");
  }
  return url.origin + url.pathname.replace(/\/$/, "");
}

export function parseAccessToken(value: unknown): AccessToken | null {
  if (value === null) return null;
  const token = value as Partial<AccessToken> | undefined;
  const valid = (s: unknown): s is string => typeof s === "string" && /^[!-~]{1,1024}$/.test(s) && s.trim() === s;
  if (!valid(token?.clientId) || !valid(token?.clientSecret)) {
    throw new Error("请填写有效的 Client ID 和 Client Secret");
  }
  return { clientId: token.clientId, clientSecret: token.clientSecret };
}

export function getIdentity(userId: string): string | undefined {
  const row = sql("SELECT device FROM link_identity WHERE user_id=?").get(userId) as { device: string } | undefined;
  return row?.device;
}

export function ensureIdentity(userId: string, preferredDevice?: string): string {
  return transaction(() => {
    const existing = getIdentity(userId);
    if (existing) return existing;
    const device = preferredDevice && deviceIdPattern.test(preferredDevice) ? preferredDevice : randomHex(16);
    sql("INSERT INTO link_identity(user_id,device) VALUES(?,?)").run(userId, device);
    return device;
  });
}

// ---------- Inbound (Other instances connecting TO this instance) ----------

export function issueLinkInvite(userId: string, scopes?: unknown): { code: string; expires: number; scopes: LinkScope[] } {
  return transaction(() => {
    if (!activeUser(userId)) throw new Error("账号不可用");
    const allowed = normalizeScopes(scopes, DEFAULT_LINK_SCOPES);
    ensureIdentity(userId);
    const code = randomHex(16);
    const expires = Date.now() + 10 * 60_000;
    sql("INSERT OR REPLACE INTO link_invite(user_id,hash,scopes,expires) VALUES(?,?,?,?)").run(
      userId,
      hash(code),
      JSON.stringify(allowed),
      expires,
    );
    return { code, expires, scopes: allowed };
  });
}

export function redeemLinkInvite(code: string, device: string, remoteName?: unknown) {
  return transaction(() => {
    const trimmed = String(code ?? "").trim();
    if (!deviceIdPattern.test(trimmed) || !deviceIdPattern.test(device)) {
      throw new Error("无效配对码或实例标识");
    }
    const invite = sql("DELETE FROM link_invite WHERE hash=? AND expires>? RETURNING user_id,scopes").get(
      hash(trimmed),
      Date.now(),
    ) as { user_id: string; scopes: string } | undefined;
    if (!invite || !activeUser(invite.user_id)) throw new Error("配对码无效或已过期");
    const selfDevice = ensureIdentity(invite.user_id);
    if (selfDevice === device) throw new Error("不能与当前实例自身配对");
    const scopes = parseStoredScopes(invite.scopes);
    const effectiveScopes = scopes.length ? scopes : [...DEFAULT_LINK_SCOPES];
    const token = randomHex(32);
    const name = clipName(remoteName);
    const now = Date.now();
    sql(
      `INSERT INTO link_inbound(user_id,device,name,hash,scopes,created_at,last_seen)
       VALUES(?,?,?,?,?,?,NULL)
       ON CONFLICT(user_id,device) DO UPDATE SET
         name=CASE WHEN excluded.name!='' THEN excluded.name ELSE link_inbound.name END,
         hash=excluded.hash,
         scopes=excluded.scopes`,
    ).run(invite.user_id, device, name, hash(token), JSON.stringify(effectiveScopes), now);
    return {
      version: 1,
      token,
      peerId: selfDevice,
      relay: selfDevice, // Backward-compatible field for older memory-sync clients.
      name: localInstanceName(),
      scopes: effectiveScopes,
    };
  });
}

export function authenticatePeer(token: string, requiredScope?: LinkScope): AuthenticatedPeer | undefined {
  if (!tokenPattern.test(token)) return undefined;
  const row = sql("SELECT user_id,device,name,scopes FROM link_inbound WHERE hash=?").get(hash(token)) as
    | { user_id: string; device: string; name: string; scopes: string }
    | undefined;
  if (!row || !activeUser(row.user_id)) return undefined;
  const scopes = parseStoredScopes(row.scopes);
  if (requiredScope && !scopes.includes(requiredScope)) {
    throw new LinkAuthError(403, `该实例通道未授权「${LINK_SCOPES.find((s) => s.id === requiredScope)?.label ?? requiredScope}」能力`);
  }
  return { user_id: row.user_id, device: row.device, name: row.name, scopes };
}

export function touchInboundPeer(userId: string, device: string): void {
  sql("UPDATE link_inbound SET last_seen=? WHERE user_id=? AND device=?").run(Date.now(), userId, device);
}

export function listInboundPeers(userId: string): InboundPeerInfo[] {
  const rows = sql("SELECT device,name,scopes,created_at,last_seen FROM link_inbound WHERE user_id=? ORDER BY created_at DESC, device").all(
    userId,
  ) as { device: string; name: string; scopes: string; created_at: number; last_seen: number | null }[];
  return rows.map((r) => ({
    device: r.device,
    name: r.name,
    scopes: parseStoredScopes(r.scopes),
    createdAt: r.created_at,
    lastSeen: r.last_seen,
  }));
}

export function updateInboundScopes(userId: string, device: string, scopes: unknown): void {
  const allowed = normalizeScopes(scopes);
  const res = sql("UPDATE link_inbound SET scopes=? WHERE user_id=? AND device=?").run(JSON.stringify(allowed), userId, device);
  if (!res.changes) throw new Error("未找到对应的已配对实例");
}

export function revokeInboundPeer(userId: string, device: string): void {
  sql("DELETE FROM link_inbound WHERE user_id=? AND device=?").run(userId, device);
}

// ---------- Outbound (This instance connecting TO remote instances) ----------

function toOutboundInfo(row: OutboundLinkRow): OutboundLinkInfo {
  const usedBy: string[] = [];
  for (const [id, consumer] of consumers) {
    if (consumer.usesOutbound(row.user_id, row.id)) usedBy.push(id);
  }
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    remoteDevice: row.remote_device,
    scopes: parseStoredScopes(row.scopes),
    accessConfigured: !!(row.access_client_id && row.access_client_secret),
    createdAt: row.created_at,
    lastUsed: row.last_used,
    lastError: row.last_error,
    usedBy,
  };
}

export function getOutboundRow(userId: string, linkId: string): OutboundLinkRow | undefined {
  return sql("SELECT * FROM link_outbound WHERE user_id=? AND id=?").get(userId, linkId) as OutboundLinkRow | undefined;
}

export function getOutboundLink(userId: string, linkId: string): OutboundLinkInfo | undefined {
  const row = getOutboundRow(userId, linkId);
  return row ? toOutboundInfo(row) : undefined;
}

export function listOutboundLinks(userId: string): OutboundLinkInfo[] {
  const rows = sql("SELECT * FROM link_outbound WHERE user_id=? ORDER BY created_at ASC, id ASC").all(userId) as unknown as OutboundLinkRow[];
  return rows.map(toOutboundInfo);
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export async function servicePost<T extends Record<string, unknown> = Record<string, unknown>>(
  baseUrl: string,
  servicePath: string,
  body: unknown,
  options: { access?: AccessToken | null; token?: string; timeoutMs?: number; maxBytes?: number } = {},
): Promise<T> {
  const { access, token, timeoutMs = 45_000, maxBytes = DEFAULT_MAX_BYTES } = options;
  const response = await fetch(baseUrl + servicePath, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(access ? { "CF-Access-Client-Id": access.clientId, "CF-Access-Client-Secret": access.clientSecret } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const redirected = response.status >= 300 && response.status < 400;
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const html = contentType.includes("text/html");
  if (!response.ok || html) {
    if (redirected || html) {
      await response.body?.cancel();
      throw new ServiceHttpError(
        response.status,
        `对端返回跳转或网页（HTTP ${response.status}），请检查实例地址及 /api/services/* 的 Cloudflare Access 服务策略和令牌`,
      );
    }
    let detail = "";
    if (contentType.includes("application/json")) {
      try {
        const text = (await response.text()).slice(0, 4096);
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === "string" && parsed.error.trim()) detail = parsed.error.trim();
      } catch {
        // Ignore malformed error body.
      }
    } else {
      await response.body?.cancel();
    }
    if (response.status === 401) {
      throw new ServiceHttpError(401, detail || "对端拒绝了通道凭据（HTTP 401），请检查是否已被撤销并重新配对");
    }
    throw new ServiceHttpError(response.status, detail || `对端返回 HTTP ${response.status}`);
  }
  const data: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body!) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("对端响应过大");
    data.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(data).toString()) as T;
}

export async function linkPost<T extends Record<string, unknown> = Record<string, unknown>>(
  userId: string,
  linkId: string,
  servicePath: string,
  body: unknown,
  options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<T> {
  if (!activeUser(userId)) throw new Error("账号不可用");
  const row = getOutboundRow(userId, linkId);
  if (!row) throw new Error("实例通道不存在或已移除");
  const access: AccessToken | null =
    row.access_client_id && row.access_client_secret
      ? { clientId: row.access_client_id, clientSecret: row.access_client_secret }
      : null;
  try {
    const result = await servicePost<T>(row.url, servicePath, body, {
      access,
      token: row.token,
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
    });
    sql("UPDATE link_outbound SET last_used=?,last_error=NULL WHERE user_id=? AND id=?").run(Date.now(), userId, linkId);
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "通道请求失败";
    sql("UPDATE link_outbound SET last_error=? WHERE user_id=? AND id=?").run(msg, userId, linkId);
    throw err;
  }
}

const pairingInFlight = new Set<string>();

function validatePairResult(result: Record<string, unknown>) {
  const peerId = typeof result.peerId === "string" ? result.peerId : typeof result.relay === "string" ? result.relay : "";
  if (result.version !== 1 || typeof result.token !== "string" || !tokenPattern.test(result.token)) {
    throw new Error("配对响应无效");
  }
  if (!deviceIdPattern.test(peerId)) throw new Error("无效对端实例标识");
  const scopes = Array.isArray(result.scopes)
    ? result.scopes.filter((s): s is LinkScope => typeof s === "string" && VALID_SCOPES.has(s))
    : [...DEFAULT_LINK_SCOPES];
  const remoteName = clipName(result.name);
  return { token: result.token, peerId, scopes: scopes.length ? scopes : [...DEFAULT_LINK_SCOPES], remoteName };
}

export async function createOutboundLink(
  userId: string,
  input: { url: string; code: string; name?: string; access?: unknown },
): Promise<OutboundLinkInfo> {
  if (!activeUser(userId)) throw new Error("账号不可用");
  const url = normalizeServiceEndpoint(input.url);
  const code = String(input.code ?? "").trim();
  if (!code) throw new Error("请填写配对码");
  const access = input.access === undefined ? null : parseAccessToken(input.access);
  const dup = sql("SELECT id FROM link_outbound WHERE user_id=? AND url=?").get(userId, url) as { id: string } | undefined;
  if (dup) throw new Error("该地址已配置过通道，请直接管理或重新配对现有通道");
  const lockKey = `${userId}:${url}`;
  if (pairingInFlight.has(lockKey)) throw new Error("正在配对中，请稍候");
  const device = ensureIdentity(userId);
  pairingInFlight.add(lockKey);
  try {
    const raw = await servicePost(url, INSTANCE_LINK_V1 + "/pair", {
      code,
      device,
      name: localInstanceName(),
    }, { access });
    const parsed = validatePairResult(raw);
    if (!activeUser(userId)) throw new Error("账号不可用");
    if (parsed.peerId === device) throw new Error("不能与当前实例自身配对");
    const id = "lnk_" + randomHex(6);
    const fallbackName = new URL(url).hostname;
    const name = clipName(input.name, parsed.remoteName || fallbackName);
    const now = Date.now();
    transaction(() => {
      if (sql("SELECT 1 FROM link_outbound WHERE user_id=? AND url=?").get(userId, url)) {
        throw new Error("该地址已配置过通道");
      }
      sql(
        `INSERT INTO link_outbound(user_id,id,name,url,remote_device,token,scopes,access_client_id,access_client_secret,created_at,last_used,last_error)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)`,
      ).run(
        userId,
        id,
        name,
        url,
        parsed.peerId,
        parsed.token,
        JSON.stringify(parsed.scopes),
        access?.clientId ?? null,
        access?.clientSecret ?? null,
        now,
        now,
      );
    });
    return getOutboundLink(userId, id)!;
  } finally {
    pairingInFlight.delete(lockKey);
  }
}

export async function repairOutboundLink(
  userId: string,
  linkId: string,
  input: { code: string; access?: unknown },
): Promise<OutboundLinkInfo> {
  if (!activeUser(userId)) throw new Error("账号不可用");
  const existing = getOutboundRow(userId, linkId);
  if (!existing) throw new Error("实例通道不存在");
  const code = String(input.code ?? "").trim();
  if (!code) throw new Error("请填写配对码");
  const access: AccessToken | null =
    input.access === undefined
      ? existing.access_client_id && existing.access_client_secret
        ? { clientId: existing.access_client_id, clientSecret: existing.access_client_secret }
        : null
      : parseAccessToken(input.access);
  const lockKey = `${userId}:${existing.url}`;
  if (pairingInFlight.has(lockKey)) throw new Error("正在配对中，请稍候");
  const device = ensureIdentity(userId);
  pairingInFlight.add(lockKey);
  try {
    const raw = await servicePost(existing.url, INSTANCE_LINK_V1 + "/pair", {
      code,
      device,
      name: localInstanceName(),
    }, { access });
    const parsed = validatePairResult(raw);
    if (!activeUser(userId)) throw new Error("账号不可用");
    if (existing.remote_device && existing.remote_device !== parsed.peerId) {
      throw new Error("配对码属于其他账号或实例，如需连接新实例请新建通道");
    }
    transaction(() => {
      const stillThere = getOutboundRow(userId, linkId);
      if (!stillThere) throw new Error("实例通道不存在");
      sql(
        `UPDATE link_outbound
         SET remote_device=?, token=?, scopes=?,
             access_client_id=?, access_client_secret=?,
             last_used=?, last_error=NULL
         WHERE user_id=? AND id=?`,
      ).run(
        parsed.peerId,
        parsed.token,
        JSON.stringify(parsed.scopes),
        access?.clientId ?? null,
        access?.clientSecret ?? null,
        Date.now(),
        userId,
        linkId,
      );
    });
    return getOutboundLink(userId, linkId)!;
  } finally {
    pairingInFlight.delete(lockKey);
  }
}

export function updateOutboundLink(
  userId: string,
  linkId: string,
  patch: { name?: unknown; access?: unknown },
): OutboundLinkInfo {
  const existing = getOutboundRow(userId, linkId);
  if (!existing) throw new Error("实例通道不存在");
  const nextName = patch.name !== undefined ? clipName(patch.name) : existing.name;
  if (!nextName) throw new Error("通道名称不能为空");
  let clientId = existing.access_client_id;
  let clientSecret = existing.access_client_secret;
  if (patch.access !== undefined) {
    const access = parseAccessToken(patch.access);
    clientId = access?.clientId ?? null;
    clientSecret = access?.clientSecret ?? null;
  }
  sql("UPDATE link_outbound SET name=?, access_client_id=?, access_client_secret=? WHERE user_id=? AND id=?").run(
    nextName,
    clientId,
    clientSecret,
    userId,
    linkId,
  );
  return getOutboundLink(userId, linkId)!;
}

export async function pingOutboundLink(
  userId: string,
  linkId: string,
): Promise<{ ok: true; latencyMs: number; remoteName: string; scopes: LinkScope[] }> {
  const started = Date.now();
  const res = await linkPost<{ ok?: boolean; peerId?: string; name?: string; scopes?: unknown }>(
    userId,
    linkId,
    INSTANCE_LINK_V1 + "/ping",
    {},
    { timeoutMs: 15_000 },
  );
  const latencyMs = Math.max(0, Date.now() - started);
  const scopes = Array.isArray(res.scopes)
    ? res.scopes.filter((s): s is LinkScope => typeof s === "string" && VALID_SCOPES.has(s))
    : undefined;
  if (scopes) {
    sql("UPDATE link_outbound SET scopes=? WHERE user_id=? AND id=?").run(JSON.stringify(scopes), userId, linkId);
  }
  return {
    ok: true,
    latencyMs,
    remoteName: clipName(res.name),
    scopes: scopes ?? getOutboundLink(userId, linkId)?.scopes ?? [],
  };
}

export function removeOutboundLink(userId: string, linkId: string): void {
  transaction(() => {
    const res = sql("DELETE FROM link_outbound WHERE user_id=? AND id=?").run(userId, linkId);
    if (!res.changes) return;
    for (const consumer of consumers.values()) {
      consumer.onOutboundRemoved?.(userId, linkId);
    }
  });
}

export function servePing(peer: AuthenticatedPeer) {
  touchInboundPeer(peer.user_id, peer.device);
  return {
    ok: true,
    version: 1,
    peerId: ensureIdentity(peer.user_id),
    name: localInstanceName(),
    scopes: peer.scopes,
  };
}

export function removeUserLinks(userId: string): void {
  transaction(() => {
    for (const t of ["link_identity", "link_invite", "link_inbound", "link_outbound"]) {
      sql(`DELETE FROM ${t} WHERE user_id=?`).run(userId);
    }
  });
}
