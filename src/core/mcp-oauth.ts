// 外接 MCP 的 OAuth 2.1 客户端支持（RFC 9728 / RFC 8414 / OIDC Discovery / RFC 7591 DCR / PKCE）。
//
// 适用场景：Notion 官方 MCP（https://mcp.notion.com/mcp）、Linear、Cloudflare、Sentry 等远程 HTTP/SSE MCP。
// 凭据按「用户 id × MCP 服务 id」隔离保存（data/mcp-oauth.json），共享的 MCP 各自登录自己的账号，令牌互不可见。
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import {
  auth,
  extractWWWAuthenticateParams,
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { dataDir, readJson, writeJsonAtomic } from "../home.js";

export type McpOAuthConfig = {
  /** 是否启用 OAuth 2.1 登录授权 */
  enabled: boolean;
  /** 可选：预注册客户端 ID（留空时自动通过 RFC 7591 动态注册） */
  clientId?: string;
  /** 可选：预注册客户端密钥（不回显到前端） */
  clientSecret?: string;
  /** 可选：自定义权限范围（空格分隔；留空按服务端元数据自动协商） */
  scope?: string;
};

export type McpOAuthTarget = {
  id: string;
  name: string;
  type: "stdio" | "http" | "sse";
  url?: string;
  oauth?: McpOAuthConfig;
};

export type StoredMcpOAuth = {
  serverUrl: string;
  redirectUri?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  expiresAt?: number;
  discoveryState?: OAuthDiscoveryState;
  authorizedAt?: number;
  refreshedAt?: number;
  issuer?: string;
  lastError?: string;
};

export type McpOAuthStatus = "disconnected" | "authorized" | "expired" | "error";

export type McpOAuthView = {
  enabled: boolean;
  hasClientId: boolean;
  clientId?: string;
  hasClientSecret: boolean;
  scope?: string;
  status: McpOAuthStatus;
  authorizedAt?: number;
  expiresAt?: number;
  hasRefreshToken?: boolean;
  issuer?: string;
  lastError?: string;
};

export type McpOAuthFlowView = {
  flowId: string;
  serverId: string;
  status: "pending" | "exchanging" | "done" | "error" | "cancelled";
  authorizationUrl?: string;
  redirectUri: string;
  manualRecommended: boolean;
  error?: string;
  createdAt: number;
};

export class McpOAuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpOAuthRequiredError";
  }
}

type OAuthStore = Record<string, Record<string, StoredMcpOAuth>>;

type PendingFlow = {
  flowId: string;
  state: string;
  userId: string;
  serverId: string;
  serverName: string;
  serverUrl: string;
  redirectUri: string;
  manualRecommended: boolean;
  oauthConfig: McpOAuthConfig;
  codeVerifier: string;
  authorizationUrl: string;
  clientInformation?: OAuthClientInformationMixed;
  discoveryState?: OAuthDiscoveryState;
  status: "pending" | "exchanging" | "done" | "error" | "cancelled";
  error?: string;
  createdAt: number;
  timer: NodeJS.Timeout;
};

const storePath = path.join(dataDir, "mcp-oauth.json");
const FLOW_TTL_MS = 15 * 60_000;
const FLOW_RETAIN_MS = 5 * 60_000;
const OAUTH_HTTP_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 8_000;
const REFRESH_SKEW_MS = 60_000;
const DEFAULT_RUNTIME_REDIRECT_URI = "http://127.0.0.1/api/mcp/oauth/callback";

/** 授权登录完成或退出登录时触发，通知连接池回收旧连接与工具缓存（静默刷新令牌不触发） */
export const mcpOAuthEvents = new EventEmitter<{ changed: [users: string[], serverId: string] }>();

let storeCache: OAuthStore | null = null;
const flowsById = new Map<string, PendingFlow>();
const flowsByState = new Map<string, PendingFlow>();
const refreshLocks = new Map<string, Promise<OAuthTokens | undefined>>();

function loadStore(): OAuthStore {
  if (!storeCache) {
    const raw = readJson<OAuthStore>(storePath, {});
    storeCache = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }
  return storeCache;
}

function saveStore(): void {
  writeJsonAtomic(storePath, loadStore());
}

export function resetMcpOAuthState(): void {
  storeCache = null;
  for (const flow of flowsById.values()) clearTimeout(flow.timer);
  flowsById.clear();
  flowsByState.clear();
  refreshLocks.clear();
}

function getRecord(userId: string, serverId: string): StoredMcpOAuth | undefined {
  return loadStore()[userId]?.[serverId];
}

function setRecord(userId: string, serverId: string, record: StoredMcpOAuth): void {
  const all = loadStore();
  (all[userId] ??= {})[serverId] = record;
  saveStore();
}

function deleteRecord(userId: string, serverId: string): boolean {
  const all = loadStore();
  const byUser = all[userId];
  if (!byUser || !Object.hasOwn(byUser, serverId)) return false;
  delete byUser[serverId];
  if (!Object.keys(byUser).length) delete all[userId];
  saveStore();
  return true;
}

function dropFlow(flow: PendingFlow, status: "cancelled" | "error", error?: string): void {
  clearTimeout(flow.timer);
  flowsByState.delete(flow.state);
  if (flow.status === "pending" || flow.status === "exchanging") {
    flow.status = status;
    if (error) flow.error = error;
  }
  scheduleFlowCleanup(flow);
}

function scheduleFlowCleanup(flow: PendingFlow): void {
  clearTimeout(flow.timer);
  flow.timer = setTimeout(() => {
    if (flowsById.get(flow.flowId) === flow) flowsById.delete(flow.flowId);
    if (flowsByState.get(flow.state) === flow) flowsByState.delete(flow.state);
  }, FLOW_RETAIN_MS);
  flow.timer.unref?.();
}

export function purgeMcpOAuth(pred: (userId: string, serverId: string) => boolean): void {
  const all = loadStore();
  let changed = false;
  for (const [u, byId] of Object.entries(all)) {
    for (const id of Object.keys(byId)) {
      if (!pred(u, id)) continue;
      delete byId[id];
      changed = true;
    }
    if (!Object.keys(byId).length) delete all[u];
  }
  if (changed) saveStore();
  for (const flow of [...flowsById.values()]) {
    if (pred(flow.userId, flow.serverId)) {
      dropFlow(flow, "cancelled", "MCP 配置已变更，授权会话已取消");
      flowsById.delete(flow.flowId);
    }
  }
}

function computeExpiresAt(tokens: OAuthTokens, now = Date.now()): number | undefined {
  if (typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in) && tokens.expires_in > 0) {
    return now + tokens.expires_in * 1000;
  }
  return undefined;
}

function timedFetch(timeoutMs: number): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetch(input, { ...init, signal });
  };
}

function staticClientInfo(
  oauth: McpOAuthConfig | undefined,
  existing?: OAuthClientInformationMixed,
): OAuthClientInformationMixed | undefined {
  if (!oauth?.clientId) return undefined;
  const matchedIssuer = existing?.client_id === oauth.clientId && typeof existing.issuer === "string" ? existing.issuer : undefined;
  return {
    client_id: oauth.clientId,
    ...(oauth.clientSecret ? { client_secret: oauth.clientSecret } : {}),
    ...(matchedIssuer ? { issuer: matchedIssuer } : {}),
  };
}

function dcrRedirectMatches(info: OAuthClientInformationMixed | undefined, redirectUri: string): boolean {
  if (!info) return false;
  if ("redirect_uris" in info && Array.isArray(info.redirect_uris)) {
    return info.redirect_uris.includes(redirectUri);
  }
  return true;
}

function makeClientMetadata(redirectUri: string, scope?: string): OAuthClientMetadata {
  return {
    client_name: "Agent Loft",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(scope ? { scope } : {}),
  };
}

function formatOAuthError(err: unknown): string {
  if (err instanceof McpOAuthRequiredError) return err.message;
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "连接 OAuth 授权服务器超时";
    return err.message.replace(/\s+/g, " ").trim().slice(0, 320);
  }
  return String(err).slice(0, 320);
}

/**
 * 探测 MCP 端点返回 401 时的 WWW-Authenticate（RFC 9728 resource_metadata 与 scope）。
 * 探测失败不阻断流程，交由 SDK 的标准 well-known 发现兜底。
 */
async function probeWwwAuthenticate(server: McpOAuthTarget): Promise<{ resourceMetadataUrl?: URL; scope?: string }> {
  if (!server.url) return {};
  const f = timedFetch(PROBE_TIMEOUT_MS);
  try {
    const res = server.type === "sse"
      ? await f(server.url, { method: "GET", headers: { Accept: "text/event-stream" }, redirect: "manual" })
      : await f(server.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "agent-loft", version: "1.0.0" } },
          }),
          redirect: "manual",
        });
    try {
      if (res.status === 401) {
        const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(res);
        return { resourceMetadataUrl, scope };
      }
    } finally {
      await res.body?.cancel().catch(() => {});
    }
  } catch {
    // 忽略探测异常，继续标准 well-known 发现
  }
  return {};
}

export function getMcpOAuthStatus(userId: string, server: McpOAuthTarget): McpOAuthStatus {
  const rec = getRecord(userId, server.id);
  if (!rec || (server.url && rec.serverUrl !== server.url)) return "disconnected";
  if (rec.tokens?.access_token) {
    if (rec.expiresAt && Date.now() >= rec.expiresAt && !rec.tokens.refresh_token) return "expired";
    return "authorized";
  }
  if (rec.lastError) return "error";
  return "disconnected";
}

export function hasMcpOAuthTokens(userId: string, server: McpOAuthTarget): boolean {
  const rec = getRecord(userId, server.id);
  return !!(rec && (!server.url || rec.serverUrl === server.url) && rec.tokens?.access_token);
}

/** 供前端展示的 OAuth 摘要（绝不返回 access_token、refresh_token、clientSecret） */
export function getMcpOAuthView(server: McpOAuthTarget, viewerId: string, includeOwnerFields: boolean): McpOAuthView | undefined {
  if (server.type === "stdio") return undefined;
  const enabled = server.oauth?.enabled === true;
  const rec = getRecord(viewerId, server.id);
  const validRec = rec && (!server.url || rec.serverUrl === server.url) ? rec : undefined;
  const status = enabled ? getMcpOAuthStatus(viewerId, server) : "disconnected";
  return {
    enabled,
    hasClientId: !!server.oauth?.clientId,
    ...(includeOwnerFields && server.oauth?.clientId ? { clientId: server.oauth.clientId } : {}),
    hasClientSecret: !!server.oauth?.clientSecret,
    ...(includeOwnerFields && server.oauth?.scope ? { scope: server.oauth.scope } : {}),
    status,
    ...(validRec?.authorizedAt ? { authorizedAt: validRec.authorizedAt } : {}),
    ...(validRec?.expiresAt ? { expiresAt: validRec.expiresAt } : {}),
    ...(validRec?.tokens ? { hasRefreshToken: !!validRec.tokens.refresh_token } : {}),
    ...(validRec?.issuer ? { issuer: validRec.issuer } : {}),
    ...(validRec?.lastError ? { lastError: validRec.lastError } : {}),
  };
}

function flowView(flow: PendingFlow): McpOAuthFlowView {
  return {
    flowId: flow.flowId,
    serverId: flow.serverId,
    status: flow.status,
    ...(flow.status === "pending" && flow.authorizationUrl ? { authorizationUrl: flow.authorizationUrl } : {}),
    redirectUri: flow.redirectUri,
    manualRecommended: flow.manualRecommended,
    ...(flow.error ? { error: flow.error } : {}),
    createdAt: flow.createdAt,
  };
}

export function getMcpOAuthFlow(userId: string, serverId: string, flowId?: string): McpOAuthFlowView | null {
  if (flowId) {
    const f = flowsById.get(flowId);
    if (!f || f.userId !== userId || f.serverId !== serverId) return null;
    return flowView(f);
  }
  let latest: PendingFlow | undefined;
  for (const f of flowsById.values()) {
    if (f.userId === userId && f.serverId === serverId && (!latest || f.createdAt > latest.createdAt)) {
      latest = f;
    }
  }
  return latest ? flowView(latest) : null;
}

export function cancelMcpOAuthFlow(userId: string, serverId: string, flowId?: string): void {
  for (const f of [...flowsById.values()]) {
    if (f.userId !== userId || f.serverId !== serverId) continue;
    if (flowId && f.flowId !== flowId) continue;
    dropFlow(f, "cancelled", "已取消授权");
  }
}

export function disconnectMcpOAuth(userId: string, serverId: string): void {
  cancelMcpOAuthFlow(userId, serverId);
  const removed = deleteRecord(userId, serverId);
  if (removed) mcpOAuthEvents.emit("changed", [userId], serverId);
}

/** 发起交互式 OAuth 2.1 授权：自动发现元数据、必要时执行 DCR，生成带 PKCE 和 state 的授权链接 */
export async function startMcpOAuthFlow(opts: {
  userId: string;
  server: McpOAuthTarget;
  redirectUri: string;
  manualRecommended: boolean;
}): Promise<McpOAuthFlowView> {
  const { userId, server, redirectUri, manualRecommended } = opts;
  if (server.type === "stdio" || !server.url) throw new Error("只有 HTTP 或 SSE 类型的 MCP 支持 OAuth 登录");
  if (!server.oauth?.enabled) throw new Error("这个 MCP 未开启 OAuth 登录");

  // 取消同一用户对该服务之前的未完成授权
  cancelMcpOAuthFlow(userId, server.id);

  const existing = getRecord(userId, server.id);
  const reusable = existing && existing.serverUrl === server.url ? existing : undefined;
  const flowId = crypto.randomUUID();
  const state = crypto.randomBytes(24).toString("base64url");

  let stagedClient: OAuthClientInformationMixed | undefined =
    staticClientInfo(server.oauth, reusable?.clientInformation) ??
    (reusable?.redirectUri === redirectUri && dcrRedirectMatches(reusable.clientInformation, redirectUri)
      ? reusable.clientInformation
      : undefined);
  let stagedDiscovery: OAuthDiscoveryState | undefined;
  let codeVerifier = "";
  let authorizationUrl = "";

  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return redirectUri;
    },
    get clientMetadata() {
      return makeClientMetadata(redirectUri, server.oauth?.scope);
    },
    state() {
      return state;
    },
    clientInformation() {
      return stagedClient;
    },
    saveClientInformation(info) {
      stagedClient = info;
    },
    // 交互式登录强制进入授权页，避免静默复用旧 refresh_token 导致无法切换账号/工作区
    tokens() {
      return undefined;
    },
    saveTokens() {
      // 交互式授权码流程不会在此阶段直接拿到令牌
    },
    redirectToAuthorization(url) {
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error("授权服务器返回了不安全的跳转地址");
      }
      authorizationUrl = url.toString();
    },
    saveCodeVerifier(verifier) {
      codeVerifier = verifier;
    },
    codeVerifier() {
      return codeVerifier;
    },
    discoveryState() {
      return stagedDiscovery;
    },
    saveDiscoveryState(s) {
      stagedDiscovery = s;
    },
    invalidateCredentials(scope) {
      if (scope === "all" || scope === "client") {
        stagedClient = staticClientInfo(server.oauth);
      }
      if (scope === "all" || scope === "discovery") {
        stagedDiscovery = undefined;
      }
      if (scope === "all" || scope === "verifier") {
        codeVerifier = "";
      }
    },
  };

  const probed = await probeWwwAuthenticate(server);
  let result: "AUTHORIZED" | "REDIRECT";
  try {
    result = await auth(provider, {
      serverUrl: server.url,
      scope: probed.scope || server.oauth.scope || undefined,
      resourceMetadataUrl: probed.resourceMetadataUrl,
      fetchFn: timedFetch(OAUTH_HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`OAuth 发现或客户端注册失败：${formatOAuthError(err)}`);
  }

  if (result !== "REDIRECT" || !authorizationUrl || !codeVerifier) {
    throw new Error("未能从 MCP 服务端获取 OAuth 授权地址");
  }

  const flow: PendingFlow = {
    flowId,
    state,
    userId,
    serverId: server.id,
    serverName: server.name,
    serverUrl: server.url,
    redirectUri,
    manualRecommended,
    oauthConfig: { ...server.oauth },
    codeVerifier,
    authorizationUrl,
    clientInformation: stagedClient,
    discoveryState: stagedDiscovery,
    status: "pending",
    createdAt: Date.now(),
    timer: setTimeout(() => {
      if (flow.status === "pending") {
        dropFlow(flow, "error", "授权已超时，请重新点击登录");
      }
    }, FLOW_TTL_MS),
  };
  flow.timer.unref?.();
  flowsById.set(flowId, flow);
  flowsByState.set(state, flow);
  return flowView(flow);
}

async function exchangeFlowCode(flow: PendingFlow, code: string): Promise<{ ok: true; serverName: string; serverId: string } | { ok: false; serverName: string; error: string }> {
  let finalClient = flow.clientInformation;
  let finalDiscovery = flow.discoveryState;
  let savedTokens: OAuthTokens | undefined;

  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return flow.redirectUri;
    },
    get clientMetadata() {
      return makeClientMetadata(flow.redirectUri, flow.oauthConfig.scope);
    },
    clientInformation() {
      return finalClient;
    },
    saveClientInformation(info) {
      finalClient = info;
    },
    tokens() {
      return savedTokens;
    },
    saveTokens(tokens) {
      savedTokens = tokens;
    },
    redirectToAuthorization() {
      throw new Error("授权码交换未返回令牌");
    },
    saveCodeVerifier() {},
    codeVerifier() {
      return flow.codeVerifier;
    },
    discoveryState() {
      return finalDiscovery;
    },
    saveDiscoveryState(s) {
      finalDiscovery = s;
    },
  };

  try {
    const res = await auth(provider, {
      serverUrl: flow.serverUrl,
      authorizationCode: code,
      scope: flow.oauthConfig.scope || undefined,
      fetchFn: timedFetch(OAUTH_HTTP_TIMEOUT_MS),
    });
    if (res !== "AUTHORIZED" || !savedTokens?.access_token) {
      throw new Error("服务端未返回有效的访问令牌");
    }
    const now = Date.now();
    const record: StoredMcpOAuth = {
      serverUrl: flow.serverUrl,
      redirectUri: flow.redirectUri,
      ...(finalClient ? { clientInformation: finalClient } : {}),
      tokens: savedTokens,
      ...(computeExpiresAt(savedTokens, now) ? { expiresAt: computeExpiresAt(savedTokens, now) } : {}),
      ...(finalDiscovery ? { discoveryState: finalDiscovery } : {}),
      authorizedAt: now,
      refreshedAt: now,
      issuer: savedTokens.issuer ?? finalDiscovery?.authorizationServerUrl,
    };
    setRecord(flow.userId, flow.serverId, record);
    flow.status = "done";
    delete flow.error;
    scheduleFlowCleanup(flow);
    mcpOAuthEvents.emit("changed", [flow.userId], flow.serverId);
    return { ok: true, serverName: flow.serverName, serverId: flow.serverId };
  } catch (err) {
    const message = formatOAuthError(err);
    flow.status = "error";
    flow.error = message;
    scheduleFlowCleanup(flow);
    return { ok: false, serverName: flow.serverName, error: message };
  }
}

/** 浏览器回调（GET /api/mcp/oauth/callback） */
export async function completeMcpOAuthByState(params: {
  state?: string | null;
  code?: string | null;
  error?: string | null;
  errorDescription?: string | null;
}): Promise<{ ok: boolean; serverName?: string; serverId?: string; error?: string }> {
  const state = params.state?.trim() ?? "";
  if (!state) return { ok: false, error: "回调缺少 state 参数，请回到 Agent Loft 重新发起登录。" };
  const flow = flowsByState.get(state);
  if (!flow || flow.status !== "pending") {
    return { ok: false, error: "授权会话不存在、已完成或已过期，请回到 Agent Loft 重新发起登录。" };
  }
  flowsByState.delete(state);
  flow.status = "exchanging";

  if (params.error) {
    const desc = params.errorDescription?.trim();
    const message = desc ? `${desc} (${params.error})` : `授权被拒绝或失败（${params.error}）`;
    flow.status = "error";
    flow.error = message;
    scheduleFlowCleanup(flow);
    return { ok: false, serverName: flow.serverName, error: message };
  }

  const code = params.code?.trim() ?? "";
  if (!code) {
    flow.status = "error";
    flow.error = "回调缺少授权码（code）";
    scheduleFlowCleanup(flow);
    return { ok: false, serverName: flow.serverName, error: flow.error };
  }

  return exchangeFlowCode(flow, code);
}

/** 手动粘贴回调地址或授权码（用于非本机局域网 HTTP 场景的兜底） */
export async function completeMcpOAuthManual(opts: {
  userId: string;
  serverId: string;
  flowId: string;
  input: string;
}): Promise<{ ok: true; serverName: string; serverId: string }> {
  const flow = flowsById.get(opts.flowId);
  if (!flow || flow.userId !== opts.userId || flow.serverId !== opts.serverId || flow.status !== "pending") {
    throw new Error("授权会话不存在或已过期，请重新点击登录");
  }
  const raw = opts.input.trim();
  if (!raw) throw new Error("请粘贴浏览器跳转后的完整地址或授权码");

  let code = "";
  if (/^https?:\/\//i.test(raw) || raw.includes("code=") || raw.includes("error=")) {
    let parsed: URL;
    try {
      parsed = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw.startsWith("?") ? `http://localhost/${raw}` : `http://localhost/?${raw}`);
    } catch {
      throw new Error("回调地址格式不对，请复制浏览器地址栏里的完整地址");
    }
    const err = parsed.searchParams.get("error");
    if (err) {
      const desc = parsed.searchParams.get("error_description");
      throw new Error(desc ? `${desc} (${err})` : `授权失败（${err}）`);
    }
    const state = parsed.searchParams.get("state");
    if (state && state !== flow.state) {
      throw new Error("回调地址的 state 与当前授权会话不匹配，请确认复制的是本次登录的跳转地址");
    }
    code = parsed.searchParams.get("code")?.trim() ?? "";
  } else {
    if (/\s/.test(raw)) throw new Error("请输入合法的回调地址或授权码");
    code = raw;
  }
  if (!code) throw new Error("回调地址里没有找到授权码（code）");

  flowsByState.delete(flow.state);
  flow.status = "exchanging";
  const result = await exchangeFlowCode(flow, code);
  if (!result.ok) throw new Error(result.error);
  return result;
}

/**
 * 串行刷新令牌（防止同一用户并发请求同时消耗旋转中的 refresh_token）。
 * 返回最新可用令牌；无法刷新或未授权时返回 undefined。
 */
export async function ensureFreshMcpOAuthTokens(
  userId: string,
  server: McpOAuthTarget,
  opts: { force?: boolean } = {},
): Promise<OAuthTokens | undefined> {
  if (server.type === "stdio" || !server.url || !server.oauth?.enabled) return undefined;
  const current = getRecord(userId, server.id);
  if (!current || current.serverUrl !== server.url || !current.tokens?.access_token) return undefined;

  const needsRefresh =
    opts.force === true ||
    (typeof current.expiresAt === "number" && Date.now() >= current.expiresAt - REFRESH_SKEW_MS);
  if (!needsRefresh) return current.tokens;

  if (!current.tokens.refresh_token) {
    if (typeof current.expiresAt === "number" && Date.now() >= current.expiresAt) {
      setRecord(userId, server.id, { ...current, lastError: "访问令牌已过期，请重新登录授权" });
      return undefined;
    }
    return opts.force ? undefined : current.tokens;
  }

  const lockKey = `${userId}:${server.id}`;
  const existingLock = refreshLocks.get(lockKey);
  if (existingLock) return existingLock;

  const task = (async (): Promise<OAuthTokens | undefined> => {
    const latest = getRecord(userId, server.id);
    if (!latest || latest.serverUrl !== server.url || !latest.tokens?.access_token) return undefined;
    if (!opts.force && (!latest.expiresAt || Date.now() < latest.expiresAt - REFRESH_SKEW_MS)) {
      return latest.tokens;
    }
    if (!latest.tokens.refresh_token) return undefined;

    let refreshed: OAuthTokens | undefined;
    let clientInfo = staticClientInfo(server.oauth, latest.clientInformation) ?? latest.clientInformation;
    let discovery = latest.discoveryState;
    const redirectUri = latest.redirectUri || DEFAULT_RUNTIME_REDIRECT_URI;

    const provider: OAuthClientProvider = {
      get redirectUrl() {
        return redirectUri;
      },
      get clientMetadata() {
        return makeClientMetadata(redirectUri, server.oauth?.scope);
      },
      clientInformation() {
        return clientInfo;
      },
      saveClientInformation(info) {
        // 仅允许为已有 clientId 补写 issuer，运行时不触发新的 DCR
        if (clientInfo && info.client_id === clientInfo.client_id) {
          clientInfo = info;
        }
      },
      tokens() {
        return latest.tokens;
      },
      saveTokens(next) {
        refreshed = next;
        const now = Date.now();
        const expiresAt = computeExpiresAt(next, now);
        const rec: StoredMcpOAuth = {
          ...latest,
          ...(clientInfo ? { clientInformation: clientInfo } : {}),
          ...(discovery ? { discoveryState: discovery } : {}),
          tokens: next,
          ...(expiresAt ? { expiresAt } : { expiresAt: undefined }),
          refreshedAt: now,
          issuer: next.issuer ?? latest.issuer ?? discovery?.authorizationServerUrl,
        };
        delete rec.lastError;
        setRecord(userId, server.id, rec);
      },
      redirectToAuthorization() {
        // 运行时无法弹出交互授权页
      },
      saveCodeVerifier() {},
      codeVerifier() {
        return "";
      },
      discoveryState() {
        return discovery;
      },
      saveDiscoveryState(s) {
        discovery = s;
        const rec = getRecord(userId, server.id);
        if (rec && rec.serverUrl === server.url) {
          setRecord(userId, server.id, { ...rec, discoveryState: s });
        }
      },
      invalidateCredentials(scope) {
        const rec = getRecord(userId, server.id);
        if (!rec || rec.serverUrl !== server.url) return;
        const next: StoredMcpOAuth = { ...rec, lastError: "OAuth 授权已失效或被撤销，请重新登录" };
        if (scope === "all" || scope === "tokens") {
          delete next.tokens;
          delete next.expiresAt;
        }
        if (scope === "all" || scope === "client") {
          delete next.clientInformation;
        }
        if (scope === "all" || scope === "discovery") {
          delete next.discoveryState;
        }
        setRecord(userId, server.id, next);
      },
    };

    try {
      const outcome = await auth(provider, {
        serverUrl: server.url!,
        scope: server.oauth?.scope || undefined,
        fetchFn: timedFetch(OAUTH_HTTP_TIMEOUT_MS),
      });
      if (outcome === "AUTHORIZED" && refreshed) return refreshed;
      return undefined;
    } catch {
      const rec = getRecord(userId, server.id);
      if (rec && rec.serverUrl === server.url && !rec.lastError) {
        setRecord(userId, server.id, { ...rec, lastError: "令牌刷新失败，请重新登录授权" });
      }
      return undefined;
    }
  })().finally(() => {
    if (refreshLocks.get(lockKey) === task) refreshLocks.delete(lockKey);
  });

  refreshLocks.set(lockKey, task);
  return task;
}

/** 供直连模式（非 MCP Hub）快速读取当前已存储的未过期 access_token */
export function currentMcpOAuthAccessToken(userId: string, server: McpOAuthTarget): string | undefined {
  if (server.type === "stdio" || !server.url || !server.oauth?.enabled) return undefined;
  const rec = getRecord(userId, server.id);
  if (!rec || rec.serverUrl !== server.url || !rec.tokens?.access_token) return undefined;
  if (rec.expiresAt && Date.now() >= rec.expiresAt) return undefined;
  return rec.tokens.access_token;
}

/**
 * 为 MCP Hub 运行时传输层构造 OAuthClientProvider：
 * - 自动附带 Bearer 令牌并在即将过期时串行刷新；
 * - 遇到 401 时由 SDK 自动刷新令牌并重试请求；
 * - 令牌失效无法刷新时拒绝静默跳浏览器，交由调用方提示用户去「设置 → MCP」重新授权。
 */
export function createRuntimeMcpOAuthProvider(userId: string, server: McpOAuthTarget): OAuthClientProvider {
  const url = server.url ?? "";
  let runtimeVerifier = "";

  const currentRecord = () => {
    const rec = getRecord(userId, server.id);
    return rec && rec.serverUrl === url ? rec : undefined;
  };

  return {
    get redirectUrl() {
      return currentRecord()?.redirectUri || DEFAULT_RUNTIME_REDIRECT_URI;
    },
    get clientMetadata() {
      return makeClientMetadata(currentRecord()?.redirectUri || DEFAULT_RUNTIME_REDIRECT_URI, server.oauth?.scope);
    },
    clientInformation() {
      const rec = currentRecord();
      return staticClientInfo(server.oauth, rec?.clientInformation) ?? rec?.clientInformation;
    },
    saveClientInformation(info) {
      const rec = currentRecord();
      if (!rec) return;
      // 仅更新同一客户端的 issuer 标记
      const expectedId = server.oauth?.clientId ?? rec.clientInformation?.client_id;
      if (expectedId && info.client_id === expectedId) {
        setRecord(userId, server.id, { ...rec, clientInformation: info });
      }
    },
    async tokens() {
      const fresh = await ensureFreshMcpOAuthTokens(userId, server);
      if (fresh) return fresh;
      return currentRecord()?.tokens;
    },
    saveTokens(tokens) {
      const rec = currentRecord() ?? { serverUrl: url };
      const now = Date.now();
      const expiresAt = computeExpiresAt(tokens, now);
      const next: StoredMcpOAuth = {
        ...rec,
        tokens,
        ...(expiresAt ? { expiresAt } : { expiresAt: undefined }),
        refreshedAt: now,
        issuer: tokens.issuer ?? rec.issuer ?? rec.discoveryState?.authorizationServerUrl,
      };
      delete next.lastError;
      setRecord(userId, server.id, next);
    },
    redirectToAuthorization() {
      // 运行时静默退出，让 transport 抛出 UnauthorizedError
    },
    saveCodeVerifier(v) {
      runtimeVerifier = v;
    },
    codeVerifier() {
      return runtimeVerifier;
    },
    discoveryState() {
      return currentRecord()?.discoveryState;
    },
    saveDiscoveryState(s) {
      const rec = currentRecord();
      if (rec) setRecord(userId, server.id, { ...rec, discoveryState: s });
    },
    invalidateCredentials(scope) {
      const rec = currentRecord();
      if (!rec) return;
      const next: StoredMcpOAuth = { ...rec, lastError: "OAuth 授权已过期或被撤销，请重新登录" };
      if (scope === "all" || scope === "tokens") {
        delete next.tokens;
        delete next.expiresAt;
      }
      if (scope === "all" || scope === "client") {
        delete next.clientInformation;
      }
      if (scope === "all" || scope === "discovery") {
        delete next.discoveryState;
      }
      setRecord(userId, server.id, next);
    },
  };
}

export function isOAuthUnauthorizedError(err: unknown): boolean {
  return err instanceof UnauthorizedError || err instanceof McpOAuthRequiredError;
}
