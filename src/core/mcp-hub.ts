import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { dataDir, readJson, writeJsonAtomic } from "../home.js";
import { approvalPolicyEvents, classifyStructuredActionRisk, getToolGrantGeneration, revokeToolAllowEverywhere } from "./approval-policy.js";
import { botChannelEvents, getChannelUser, isMultiActorChannel, readOnlyTopic } from "./bot-channels.js";
import { getBot } from "./bots.js";
import { resolveBuiltinMcp } from "./builtin-agents.js";
import { config, onConfigChange } from "./config.js";
import {
  activeChannelActorOf,
  assertIsolatedBrowserArgs,
  DEVICE_BROWSER_MCP_NAME,
  DEVICE_DESKTOP_MCP_NAME,
  deviceControlEvents,
  effectiveDeviceActor,
  ensureDesktopDaemonReady,
  resolvedDeviceControlMcp,
} from "./device-control.js";
import { canUseExpert, expertTools, getExpert, isBuiltin, resolveMcp, type ResolvedMcp } from "./experts.js";
import { hub } from "./hub.js";
import { interactions } from "./interactions.js";
import { getMcp, mcpEvents, type McpServer } from "./mcp.js";
import {
  createRuntimeMcpOAuthProvider,
  ensureFreshMcpOAuthTokens,
  getMcpOAuthStatus,
  hasMcpOAuthTokens,
  isOAuthUnauthorizedError,
  mcpOAuthEvents,
  McpOAuthRequiredError,
} from "./mcp-oauth.js";
import { memoryOwnerOf } from "./personal.js";
import { getConversation } from "./store.js";
import { TASK_TOOL_TIMEOUT_SEC } from "./tasks-mcp.js";
import { ensureUploadsDir } from "./uploads.js";
import { getUser, userEvents } from "./users.js";

export { mcpHubPrompt, shouldUseMcpHub } from "./tasks-mcp.js";

const DISCOVERY_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 10 * 60_000;
const RESULT_BYTES = 200 * 1024;
const cachePath = path.join(dataDir, "mcp-tool-cache.json");

type IndexedTool = Pick<Tool, "name" | "description" | "inputSchema" | "annotations">;
type ToolIndex = { userId: string; server?: string; updatedAt: number; tools: IndexedTool[] };
type Reply = { text: string; isError?: boolean };
type PoolEntry = {
  key: string;
  userId: string;
  server: string;
  abort: AbortController;
  ready: Promise<Client>;
  close?: () => Promise<void>;
  forceClose?: () => Promise<boolean>;
  escalateKill?: () => void;
  closing?: Promise<boolean>;
  retireWhenIdle?: boolean;
  stderr: string;
  active: number;
  idle?: NodeJS.Timeout;
};
type ActiveDeviceCall = {
  userId: string;
  convKey: string;
  server: string;
  key: string;
  ask: boolean;
  entry?: PoolEntry;
  abort: AbortController;
};
type Discovery = { userId: string; server: string; abort: AbortController; ready: Promise<ToolIndex> };

let cache: Map<string, ToolIndex> | undefined;
let generation = 0;
const pool = new Map<string, PoolEntry>();
const closing = new Set<Promise<void>>();
const discovery = new Map<string, Discovery>();
const activeDeviceCalls = new Set<ActiveDeviceCall>();

function scopeOf(userId: string, convKey: string) {
  const conv = getConversation(convKey);
  const user = getUser(userId);
  if (!conv || !user || user.disabled || memoryOwnerOf(conv) !== userId) {
    throw new Error("这条对话不属于当前用户，无法访问外接 MCP。");
  }
  if (readOnlyTopic(convKey)) {
    throw new Error("只读话题无法访问外接 MCP。");
  }
  if (process.env.AGENT_LOFT_MCP_HUB === "0" || conv.agent === "trae" || !isBuiltin(conv.agent) ||
      config().agents[conv.agent].enabled === false || !canUseExpert(userId, conv.expert ?? conv.agent)) {
    throw new Error("当前对话无法访问外接 MCP。");
  }
  const bot = conv.botId ? getBot(conv.botId) : undefined;
  if ((conv.botId && !bot) || (bot?.engine && !canUseExpert(bot.owner, bot.engine))) {
    throw new Error("当前对话的 Bot 已不可用。");
  }
  const expert = conv.expert ? getExpert(conv.expert) : undefined;
  if (conv.expert && expert?.engine !== conv.agent) throw new Error("当前对话的专家已不可用。");
  const multiActor = conv.botRole === "channel" && (!conv.botChannelId || isMultiActorChannel(conv.botChannelId));
  const activeActorId = conv.botRole === "channel" ? activeChannelActorOf(convKey) : undefined;
  const isActorChannelMember =
    conv.botRole === "channel" && activeActorId && !activeActorId.startsWith("fs:")
      ? !!(conv.botChannelId && getChannelUser(conv.botChannelId, activeActorId))
      : undefined;
  const deviceActor = effectiveDeviceActor(conv, userId, {
    multiActorChannel: multiActor,
    activeActorId,
    isActorChannelMember,
  });
  let resolved = expert
    ? resolveMcp({ owner: userId, engine: expert.engine, mcp: expertTools(userId, expert).mcp }, user.role === "admin")
    : resolveBuiltinMcp(userId, conv.agent, bot, deviceActor);
  if (expert && expert.access === "exec") {
    const device = resolvedDeviceControlMcp(deviceActor);
    resolved = {
      ...resolved,
      mcp: { ...resolved.mcp, ...device.mcp },
      descriptions: { ...resolved.descriptions, ...device.descriptions },
      ask: [...new Set([...resolved.ask, ...device.ask])],
    };
  }
  return {
    mcp: Object.fromEntries(Object.entries(resolved.mcp).filter(([name]) => Object.hasOwn(resolved.descriptions, name))),
    ask: new Set(resolved.ask),
    descriptions: resolved.descriptions,
    serverIds: resolved.serverIds ?? {},
    deviceActor,
  };
}

function oauthTargetFor(serverId: string | undefined): McpServer | undefined {
  if (!serverId) return undefined;
  const s = getMcp(serverId);
  return s && s.type !== "stdio" && s.oauth?.enabled ? s : undefined;
}

/** 设备控制服务按真实发起人 deviceActor 归属连接池与缓存，普通外接 MCP 仍按会话 owner 归属 */
function poolOwnerFor(userId: string, server: string, deviceActor: string | null): string {
  return DEVICE_MCP_SERVERS.has(server) && deviceActor ? deviceActor : userId;
}

function fingerprint(userId: string, name: string, spec: ResolvedMcp, oauthServer?: McpServer): string {
  const sorted = (values: Record<string, string>) => Object.fromEntries(Object.keys(values).sort().map((key) => [key, values[key]]));
  const canonical = spec.type === "stdio"
    ? { type: spec.type, command: spec.command, args: spec.args, env: sorted(spec.env) }
    : { type: spec.type, url: spec.url, headers: sorted(spec.headers), ...(oauthServer ? { oauth: oauthServer.id } : {}) };
  return crypto.createHash("sha256").update(`${userId}\n${name}\n${JSON.stringify(canonical)}`).digest("hex");
}

function toolCache(): Map<string, ToolIndex> {
  return cache ??= new Map(
    Object.entries(readJson<Record<string, ToolIndex>>(cachePath, {}) ?? {})
      .filter(([, index]) => typeof index?.userId === "string" && Array.isArray(index.tools)),
  );
}

function saveCache(): void {
  try {
    writeJsonAtomic(cachePath, Object.fromEntries(toolCache()));
  } catch {
    console.warn("[MCP 网关] 工具索引未能写入磁盘，本进程仍可使用内存索引。");
  }
}

function retire(entry: PoolEntry, force = false): Promise<boolean> {
  // 桌面控制在途有活跃调用时，统一强制终止上游进程并确认退出
  const urgent = force || (entry.server === DEVICE_DESKTOP_MCP_NAME && entry.active > 0);
  if (entry.closing) {
    if (urgent) {
      entry.escalateKill?.();
      if (entry.forceClose) return entry.forceClose().catch(() => false);
    }
    return entry.closing;
  }
  if (pool.get(entry.key) === entry) pool.delete(entry.key);
  clearTimeout(entry.idle);
  const closed = Promise.resolve()
    .then(async () => {
      if (urgent && entry.forceClose) return await entry.forceClose();
      await entry.close?.();
      return true;
    })
    .catch(() => false);
  entry.closing = closed;
  const track = closed.then(() => undefined);
  closing.add(track);
  void track.finally(() => closing.delete(track));
  entry.abort.abort();
  return closed;
}

/** 桌面在途操作尚未确认结束时，禁止提前断开传输层（否则会丢失独立守护进程的完成确认），改为移出连接池并在排空后强停 */
function retireOrDeferDesktop(entry: PoolEntry): void {
  if (entry.server === DEVICE_DESKTOP_MCP_NAME && entry.active > 0) {
    if (pool.get(entry.key) === entry) pool.delete(entry.key);
    entry.retireWhenIdle = true;
    return;
  }
  void retire(entry, entry.server === DEVICE_DESKTOP_MCP_NAME);
}

function invalidateUserExternalMcp(users: string[]): void {
  const affected = new Set(users);
  for (const [key, listing] of discovery) {
    if (DEVICE_MCP_SERVERS.has(listing.server) || !affected.has(listing.userId)) continue;
    discovery.delete(key);
    listing.abort.abort();
  }
  for (const entry of pool.values()) {
    if (DEVICE_MCP_SERVERS.has(entry.server) || !affected.has(entry.userId)) continue;
    void retire(entry);
  }
  let changed = false;
  for (const [key, index] of toolCache()) {
    if ((index.server && DEVICE_MCP_SERVERS.has(index.server)) || !affected.has(index.userId)) continue;
    changed = toolCache().delete(key) || changed;
  }
  if (changed) saveCache();
}

mcpEvents.on("changed", invalidateUserExternalMcp);
mcpOAuthEvents.on("changed", invalidateUserExternalMcp);

const DEVICE_MCP_SERVERS = new Set([DEVICE_BROWSER_MCP_NAME, DEVICE_DESKTOP_MCP_NAME]);

export const DEVICE_DESKTOP_TOOL_KEY = "device:desktop";
export const DEVICE_BROWSER_TOOL_KEY = "device:browser";

/** 精准回收设备控制连接池、工具缓存、会话临时放行与挂起中的旧审批卡，不中断无关的普通外接 MCP */
function invalidateDeviceMcpPools(servers: Set<string> = DEVICE_MCP_SERVERS): void {
  if (servers.has(DEVICE_DESKTOP_MCP_NAME)) {
    revokeToolAllowEverywhere(DEVICE_DESKTOP_TOOL_KEY);
  }
  if (servers.has(DEVICE_BROWSER_MCP_NAME)) {
    revokeToolAllowEverywhere(DEVICE_BROWSER_TOOL_KEY);
  }
  for (const [key, listing] of discovery) {
    if (!servers.has(listing.server)) continue;
    discovery.delete(key);
    listing.abort.abort();
  }
  for (const entry of pool.values()) {
    if (servers.has(entry.server)) retireOrDeferDesktop(entry);
  }
  for (const call of activeDeviceCalls) {
    if (!servers.has(call.server)) continue;
    call.abort.abort(new Error("设备控制配置已变更，工具调用已取消。"));
    if (call.entry) retireOrDeferDesktop(call.entry);
  }
  let changed = false;
  for (const [key, index] of toolCache()) {
    if (index.server && servers.has(index.server)) changed = toolCache().delete(key) || changed;
  }
  if (changed) saveCache();
}

/** 复核所有在途设备调用的实时作用域（覆盖成员被移出群组、账号撤权、角色降级、配置变化） */
function revokeInvalidActiveDeviceCalls(): void {
  for (const call of activeDeviceCalls) {
    let valid = false;
    try {
      const current = scopeOf(call.userId, call.convKey);
      const next = Object.hasOwn(current.mcp, call.server) ? current.mcp[call.server] : undefined;
      const subjectId = poolOwnerFor(call.userId, call.server, current.deviceActor);
      valid = !!next && fingerprint(subjectId, call.server, next) === call.key && (call.ask || !current.ask.has(call.server));
    } catch {
      valid = false;
    }
    if (!valid) {
      call.abort.abort(new Error("权限或群组成员资格已变更，设备操作已取消。"));
      if (call.entry) retireOrDeferDesktop(call.entry);
    }
  }
}

/** 仅回收权限已失效或配置已漂移的设备控制连接，避免影响无关用户或普通外接 MCP */
function pruneRevokedDeviceMcpPools(): void {
  const isEntryStillAuthorized = (subjectId: string, server: string, key: string): boolean => {
    const resolved = resolvedDeviceControlMcp(subjectId).mcp[server];
    return !!resolved && fingerprint(subjectId, server, resolved) === key;
  };
  for (const [key, listing] of discovery) {
    if (!DEVICE_MCP_SERVERS.has(listing.server)) continue;
    if (isEntryStillAuthorized(listing.userId, listing.server, key)) continue;
    discovery.delete(key);
    listing.abort.abort();
  }
  for (const entry of pool.values()) {
    if (!DEVICE_MCP_SERVERS.has(entry.server)) continue;
    if (isEntryStillAuthorized(entry.userId, entry.server, entry.key)) continue;
    retireOrDeferDesktop(entry);
  }
  revokeInvalidActiveDeviceCalls();
  let changed = false;
  for (const [key, index] of toolCache()) {
    if (!index.server || !DEVICE_MCP_SERVERS.has(index.server)) continue;
    if (isEntryStillAuthorized(index.userId, index.server, key)) continue;
    changed = toolCache().delete(key) || changed;
  }
  if (changed) saveCache();
}

approvalPolicyEvents.on("revoked", (convKey, toolKey) => {
  if (!convKey) return; // 全局变更由连接池统一回收。
  for (const call of activeDeviceCalls) {
    const key = call.server === DEVICE_DESKTOP_MCP_NAME ? DEVICE_DESKTOP_TOOL_KEY : DEVICE_BROWSER_TOOL_KEY;
    if (call.convKey === convKey && (!toolKey || key === toolKey)) call.abort.abort();
  }
});

deviceControlEvents.on("changed", (tool) => {
  if (tool === "browser") invalidateDeviceMcpPools(new Set([DEVICE_BROWSER_MCP_NAME]));
  else if (tool === "desktop") invalidateDeviceMcpPools(new Set([DEVICE_DESKTOP_MCP_NAME]));
  else invalidateDeviceMcpPools();
});
userEvents.on("changed", (accessChanged) => {
  if (accessChanged) {
    pruneRevokedDeviceMcpPools();
    revokeToolAllowEverywhere(DEVICE_DESKTOP_TOOL_KEY);
    revokeToolAllowEverywhere(DEVICE_BROWSER_TOOL_KEY);
  }
});
botChannelEvents.on("changed", () => {
  revokeInvalidActiveDeviceCalls();
});
onConfigChange((next, prev) => {
  const servers = new Set<string>();
  if (JSON.stringify(next.deviceControl.browser) !== JSON.stringify(prev.deviceControl.browser)) servers.add(DEVICE_BROWSER_MCP_NAME);
  if (JSON.stringify(next.deviceControl.desktop) !== JSON.stringify(prev.deviceControl.desktop)) servers.add(DEVICE_DESKTOP_MCP_NAME);
  if (servers.size) invalidateDeviceMcpPools(servers);
});

/**
 * 电脑桌面是全局独占资源：串行执行 cua-driver 调用；
 * - 排队期间收到取消信号立即退出不执行；
 * - 在途被取消/撤权/配置变更时立即向调用方返回取消错误，但通过 holdLockUntil 继续持有互斥锁直至上游返回完成确认
 *   （覆盖直连 stdio 与代理到独立 CuaDriver.app 守护进程两种模型），超时或无法确认退出则 fail-closed 暂停后续桌面调用。
 */
let desktopLockChain: Promise<void> = Promise.resolve();
let desktopDrainTimeoutMs = 15_000;
let desktopUncertainReason: string | undefined;

export function _setDesktopDrainTimeoutForTest(ms?: number): void {
  desktopDrainTimeoutMs = ms ?? 15_000;
}

async function withDesktopLock<T>(
  signal: AbortSignal,
  fn: (holdLockUntil: (tail: Promise<unknown>) => void) => Promise<T>,
): Promise<T> {
  if (desktopUncertainReason) throw new Error(desktopUncertainReason);
  if (signal.aborted) throw new Error("本轮任务已停止，桌面操作已取消。");
  const previous = desktopLockChain;
  let releaseLock!: () => void;
  desktopLockChain = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  try {
    await untilAbort(previous, signal);
  } catch {
    void previous.finally(() => releaseLock());
    throw new Error("本轮任务已停止，排队中的桌面操作已取消。");
  }
  if (desktopUncertainReason) {
    releaseLock();
    throw new Error(desktopUncertainReason);
  }
  if (signal.aborted) {
    releaseLock();
    throw new Error("本轮任务已停止，桌面操作已取消。");
  }
  let tail: Promise<unknown> | undefined;
  try {
    return await fn((p) => {
      tail = p;
    });
  } finally {
    if (tail) {
      void tail.finally(() => releaseLock());
    } else {
      releaseLock();
    }
  }
}

export async function waitForDesktopIdle(): Promise<void> {
  await desktopLockChain;
  if (desktopUncertainReason) throw new Error(desktopUncertainReason);
}

export async function closeMcpHub(): Promise<void> {
  generation++;
  for (const listing of discovery.values()) listing.abort.abort();
  discovery.clear();
  for (const entry of pool.values()) void retire(entry, true);
  for (const call of activeDeviceCalls) {
    call.abort.abort();
    if (call.entry) void retire(call.entry, true);
  }
  cache = undefined;
  await Promise.all([...closing, desktopLockChain]);
  desktopUncertainReason = undefined;
}

async function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function connect(entry: PoolEntry, spec: ResolvedMcp, oauthServer?: McpServer): Promise<Client> {
  const signal = AbortSignal.any([entry.abort.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
  const open = async (transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport) => {
    signal.throwIfAborted();
    const client = new Client({ name: "agent-loft-mcp-hub", version: "1.0.0" });
    // SDK 会在握手失败时自行 close，回收时也要等同一次关闭完成。
    const closeTransport = transport.close.bind(transport);
    let closed: Promise<void> | undefined;
    transport.close = () => closed ??= closeTransport();
    entry.close = () => transport.close();
    if (transport instanceof StdioClientTransport) {
      // 在 transport.start() 返回瞬间保存子进程 PID，避免 transport.close() 清空内部句柄后无法强杀
      let childPid: number | null = null;
      const startTransport = transport.start.bind(transport);
      transport.start = async () => {
        await startTransport();
        if (transport.pid) childPid = transport.pid;
      };
      const sendSig = (sig: NodeJS.Signals) => {
        const pid = transport.pid ?? childPid;
        if (!pid) return;
        try { process.kill(pid, sig); } catch {}
      };
      const isPidAlive = (): boolean => {
        const pid = transport.pid ?? childPid;
        if (!pid) return false;
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      entry.escalateKill = () => sendSig("SIGTERM");
      entry.forceClose = async (): Promise<boolean> => {
        if (transport.pid) childPid = transport.pid;
        sendSig("SIGTERM");
        const done = transport.close().catch(() => {});
        await Promise.race([done, new Promise<void>((r) => setTimeout(r, 350).unref())]);
        if (isPidAlive()) {
          sendSig("SIGKILL");
          await Promise.race([done, new Promise<void>((r) => setTimeout(r, 1500).unref())]);
          for (let i = 0; i < 20 && isPidAlive(); i++) {
            await new Promise<void>((r) => setTimeout(r, 50).unref());
          }
        } else {
          await Promise.race([done, new Promise<void>((r) => setTimeout(r, 400).unref())]);
        }
        return !isPidAlive();
      };
    }
    try {
      await untilAbort(client.connect(transport, { signal }), signal);
    } catch (err) {
      // SSE 的 start 等 endpoint 事件，也要受上面的时限约束。
      void transport.close().catch(() => {});
      throw err;
    }
    if (transport instanceof StreamableHTTPClientTransport) {
      entry.close = async () => {
        if (transport.sessionId) {
          await untilAbort(transport.terminateSession(), AbortSignal.timeout(1000)).catch(() => {});
        }
        await transport.close();
      };
    }
    client.onclose = () => retire(entry);
    if (transport instanceof SSEClientTransport) client.onerror = () => retire(entry);
    return client;
  };

  if (spec.type === "stdio") {
    if (entry.server === DEVICE_DESKTOP_MCP_NAME) {
      await untilAbort(ensureDesktopDaemonReady(spec.command, { signal }), signal);
    }
    const transport = new StdioClientTransport({ command: spec.command, args: spec.args, env: spec.env, stderr: "pipe" });
    transport.stderr?.on("data", (chunk) => { entry.stderr = (entry.stderr + String(chunk)).slice(-4096); });
    return open(transport);
  }

  const url = new URL(spec.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("MCP 地址必须使用 HTTP 或 HTTPS。");
  let headers = spec.headers;
  let authProvider: ReturnType<typeof createRuntimeMcpOAuthProvider> | undefined;
  if (oauthServer?.oauth?.enabled) {
    if (!hasMcpOAuthTokens(entry.userId, oauthServer)) {
      throw new McpOAuthRequiredError(`MCP「${entry.server}」尚未完成 OAuth 登录授权，请在「设置 → MCP」中点击「登录授权」后再试。`);
    }
    const fresh = await untilAbort(ensureFreshMcpOAuthTokens(entry.userId, oauthServer), signal);
    if (!fresh?.access_token) {
      throw new McpOAuthRequiredError(`MCP「${entry.server}」的 OAuth 授权已过期或失效，请在「设置 → MCP」中重新登录授权。`);
    }
    // 防止静态 Authorization 头覆盖 OAuthClientProvider 动态注入的 Bearer 令牌
    headers = Object.fromEntries(Object.entries(spec.headers).filter(([k]) => k.toLowerCase() !== "authorization"));
    authProvider = createRuntimeMcpOAuthProvider(entry.userId, oauthServer);
  }
  const requestInit = { headers };
  if (spec.type === "http") {
    try {
      return await open(new StreamableHTTPClientTransport(url, { requestInit, ...(authProvider ? { authProvider } : {}) }));
    } catch (err) {
      // 旧版 SSE 地址不接受 Streamable HTTP 的初始化 POST。
      if (!(err instanceof StreamableHTTPError) || ![-1, 400, 404, 405, 406, 415, 501].includes(err.code ?? 0)) throw err;
    }
  }
  return open(new SSEClientTransport(url, { requestInit, ...(authProvider ? { authProvider } : {}) }));
}

function acquire(userId: string, server: string, key: string, spec: ResolvedMcp, oauthServer?: McpServer): PoolEntry {
  let entry = pool.get(key);
  if (!entry) {
    const fresh: PoolEntry = {
      key, userId, server, abort: new AbortController(), stderr: "", active: 0,
      ready: Promise.resolve().then(() => connect(fresh, spec, oauthServer)).catch((err) => {
        retire(fresh);
        throw err;
      }),
    };
    pool.set(key, fresh);
    entry = fresh;
  }
  clearTimeout(entry.idle);
  entry.active++;
  return entry;
}

function release(entry: PoolEntry): void {
  if (--entry.active === 0 && pool.get(entry.key) === entry) {
    entry.idle = setTimeout(() => retire(entry), IDLE_TIMEOUT_MS);
    entry.idle.unref();
  }
}

function connectionFailed(entry: PoolEntry, err: unknown): boolean {
  return entry.abort.signal.aborted || err instanceof StreamableHTTPError || err instanceof SseError ||
    (err instanceof McpError && (err.code === ErrorCode.ConnectionClosed || err.code === ErrorCode.RequestTimeout)) ||
    (err instanceof Error && ["TimeoutError", "AbortError"].includes(err.name)) ||
    (err instanceof TypeError && err.message === "fetch failed");
}

function diagnostic(spec: ResolvedMcp, err: unknown, stderr = ""): string {
  if (err instanceof McpOAuthRequiredError) return err.message;
  if (isOAuthUnauthorizedError(err)) return "OAuth 授权已过期或无效，请在「设置 → MCP」中重新登录授权";
  if (err instanceof Error && (err.name === "TimeoutError" || (err instanceof McpError && err.code === ErrorCode.RequestTimeout))) {
    return "请求超时";
  }
  if (err instanceof StreamableHTTPError || err instanceof SseError) {
    if (err.code === 401) return "HTTP 401（需要认证；如果该服务支持 OAuth，请在「设置 → MCP」中开启 OAuth 登录并授权）";
    return err.code && err.code > 0 ? `HTTP ${err.code}` : "HTTP/SSE 协议错误";
  }
  if (spec.type !== "stdio") return err instanceof McpError ? `MCP 协议错误（${err.code}）` : "HTTP/SSE 连接或请求失败";
  // 启动错误可能带命令参数，进程日志也可能回显环境变量；跳过过短的标志位/单字符以免破坏报错可读性。
  const values = [...spec.args, ...Object.values(spec.env)].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
  let message = [err instanceof Error ? err.message : String(err), stderr.trim()].filter(Boolean).join(" · ");
  for (const value of values) message = message.replaceAll(value, "[已隐藏]");
  return message.replace(/\s+/g, " ").trim().slice(0, 320);
}

async function listTools(userId: string, server: string, key: string, spec: ResolvedMcp, signal: AbortSignal, oauthServer?: McpServer): Promise<IndexedTool[]> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const entry = acquire(userId, server, key, spec, oauthServer);
    try {
      const client = await untilAbort(entry.ready, signal);
      const tools: IndexedTool[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.listTools({ cursor }, { signal: AbortSignal.any([signal, entry.abort.signal]) });
        for (const { name, description, inputSchema, annotations } of page.tools) {
          tools.push({ name, description, inputSchema, annotations });
        }
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error("MCP 返回了重复的分页游标。");
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return tools;
    } catch (err) {
      if (isOAuthUnauthorizedError(err)) {
        retire(entry);
        throw new Error(diagnostic(spec, err, entry.stderr));
      }
      const failed = connectionFailed(entry, err);
      if (failed && !signal.aborted) retire(entry);
      if (!failed || signal.aborted || attempt > 0) {
        throw new Error(diagnostic(spec, err, entry.stderr));
      }
    } finally {
      release(entry);
    }
  }
}

function getIndex(userId: string, server: string, key: string, spec: ResolvedMcp, refresh: boolean, oauthServer?: McpServer): Promise<ToolIndex> {
  const saved = toolCache().get(key);
  if (saved && !refresh) return Promise.resolve(saved);
  const running = discovery.get(key);
  if (running) return running.ready;
  const abort = new AbortController();
  const ready = Promise.resolve().then(async () => {
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
    const tools = await listTools(userId, server, key, spec, signal, oauthServer);
    signal.throwIfAborted();
    const index = { userId, server, updatedAt: Date.now(), tools };
    toolCache().set(key, index);
    saveCache();
    return index;
  }).finally(() => {
    if (discovery.get(key)?.ready === ready) discovery.delete(key);
  });
  discovery.set(key, { userId, server, abort, ready });
  return ready;
}

function relevance(server: string, tool: IndexedTool, query: string, words: string[]): number {
  if (!words.length) return 0;
  const name = tool.name.toLowerCase();
  const description = tool.description?.toLowerCase() ?? "";
  if (server === query) return 400;
  if (name === query) return 300;
  if (words.every((word) => name.includes(word))) return 200;
  if (words.every((word) => `${server} ${name}`.includes(word))) return 150;
  if (words.every((word) => `${server} ${name} ${description}`.includes(word))) return 100;
  return -1;
}

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};
const MAX_SAVED_IMAGE_BYTES = 10 * 1024 * 1024;

function saveMcpImage(convKey: string, mimeType: string, base64Data: string | undefined): string | undefined {
  const ext = IMAGE_EXT_BY_MIME[mimeType.toLowerCase()];
  if (!ext || !base64Data) return undefined;
  try {
    const buf = Buffer.from(base64Data, "base64");
    if (!buf.length || buf.length > MAX_SAVED_IMAGE_BYTES) return undefined;
    const dir = ensureUploadsDir(convKey);
    const file = path.join(dir, `mcp-shot-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.${ext}`);
    fs.writeFileSync(file, buf, { mode: 0o600 });
    return file;
  } catch {
    return undefined;
  }
}

function formatResult(result: CallToolResult, convKey?: string): string {
  const parts = result.content.map((part) => {
    switch (part.type) {
      case "text": return part.text;
      case "image": {
        const saved = convKey ? saveMcpImage(convKey, part.mimeType, part.data) : undefined;
        return saved ? `[图片 · ${part.mimeType} · 已保存至 ${saved}，可直接查看]` : `[图片 · ${part.mimeType}]`;
      }
      case "audio": return `[音频 · ${part.mimeType}]`;
      case "resource_link": return `[资源链接 · ${part.name}] ${part.uri}`;
      case "resource": return `[资源] ${part.resource.uri}${"text" in part.resource ? `\n${part.resource.text}` : "（二进制）"}`;
    }
  });
  if (result.structuredContent) parts.push(`[结构化结果]\n${JSON.stringify(result.structuredContent, null, 2)}`);
  const bytes = Buffer.from(parts.join("\n\n"));
  if (bytes.length <= RESULT_BYTES) return bytes.toString("utf8") || "（工具没有返回内容）";
  const notice = "\n\n[结果超过 200 KiB，已截断]";
  let end = RESULT_BYTES - Buffer.byteLength(notice);
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + notice;
}

async function callUpstream(
  userId: string,
  convKey: string,
  deviceActor: string | null,
  server: string,
  tool: string,
  args: Record<string, unknown>,
  spec: ResolvedMcp,
  ask: boolean,
  oauthServer?: McpServer,
): Promise<Reply> {
  if (server === DEVICE_BROWSER_MCP_NAME) {
    assertIsolatedBrowserArgs(args);
  }
  const subjectId = poolOwnerFor(userId, server, deviceActor);
  const key = fingerprint(subjectId, server, spec, oauthServer);
  const sessionId = hub.liveSessionId(convKey);
  const toolKey = server === DEVICE_BROWSER_MCP_NAME ? DEVICE_BROWSER_TOOL_KEY :
    server === DEVICE_DESKTOP_MCP_NAME ? DEVICE_DESKTOP_TOOL_KEY : undefined;
  const grantGen = toolKey && getToolGrantGeneration(toolKey);
  const stopGen = hub.stopGeneration(convKey);
  const turnSignal = hub.turnSignal(convKey);
  const callAbort = new AbortController();
  const combinedSignal = AbortSignal.any([turnSignal, callAbort.signal]);
  const startedIn = generation;
  let dispatched = false;
  const stillAllowed = () => {
    if (turnSignal.aborted || hub.stopGeneration(convKey) !== stopGen) {
      throw new Error("本轮任务已停止，工具调用已取消。");
    }
    if (callAbort.signal.aborted || (!dispatched && ask && toolKey && getToolGrantGeneration(toolKey) !== grantGen)) {
      throw new Error("权限或配置已变更，工具调用已取消。");
    }
    const current = scopeOf(userId, convKey);
    const next = Object.hasOwn(current.mcp, server) ? current.mcp[server] : undefined;
    const nextOAuth = oauthTargetFor(current.serverIds[server]);
    const nextSubject = poolOwnerFor(userId, server, current.deviceActor);
    if (startedIn !== generation || !next || fingerprint(nextSubject, server, next, nextOAuth) !== key || (!ask && current.ask.has(server)) ||
        hub.liveSessionId(convKey) !== sessionId) {
      throw new Error("会话或 MCP 授权已变更，请重新发起调用。");
    }
  };

  const isDeviceTool = !!toolKey;
  const toolLabel = server === DEVICE_BROWSER_MCP_NAME
    ? "浏览器控制"
    : server === DEVICE_DESKTOP_MCP_NAME
      ? "桌面控制"
      : undefined;
  const title = server === DEVICE_BROWSER_MCP_NAME
    ? `浏览器控制：${tool}`
    : server === DEVICE_DESKTOP_MCP_NAME
      ? `桌面控制：${tool}`
      : `调用外接 MCP「${server}」`;
  // 设备控制：对完整结构化 args 做高危资金/凭据扫描（不受 600 字展示摘要截断限制）；
  // 一旦命中 payment 或 credential，即使临时放行或 ask=false 也必须强制逐次确认。
  const structuredRisk = isDeviceTool
    ? classifyStructuredActionRisk({ title, toolName: tool, args })
    : undefined;
  const forceStrictApproval = structuredRisk?.category === "payment" || structuredRisk?.category === "credential";

  if (ask || forceStrictApproval) {
    const timeout = Math.min(config().approvalTimeoutMs, (TASK_TOOL_TIMEOUT_SEC - CALL_TIMEOUT_MS / 1000 - 30) * 1000);
    const detail = structuredRisk?.category === "credential"
      ? "工具 " + tool + "（含凭据或安全设置，已隐藏参数）"
      : `工具 ${tool}\n\n${JSON.stringify(args, null, 2).slice(0, 4000)}`;
    const outcome = await interactions.create(
      convKey,
      {
        kind: "approval",
        title,
        detail,
        ...(forceStrictApproval && structuredRisk
          ? {
              ...(toolKey ? { toolKey, toolLabel, scopedToolTask: true } : {}),
              allowToolSession: false,
              highRisk: true,
              riskCategory: structuredRisk.category,
              riskLabel: structuredRisk.label,
            }
          : toolKey
            ? { toolKey, toolLabel, allowToolSession: true, scopedToolTask: true }
            : { allowToolSession: false }),
      },
      timeout,
      sessionId,
      toolKey ? subjectId : undefined,
    );
    if (outcome.settlement !== "allow-once") {
      const reason = outcome.settlement === "timeout" ? "授权超时" : outcome.settlement === "cancelled" ? "授权已取消" : "用户未批准";
      return { text: `${reason}，工具调用未执行。`, isError: true };
    }
    stillAllowed();
  }

  const isDeviceServer = DEVICE_MCP_SERVERS.has(server);
  const activeRec: ActiveDeviceCall | undefined = isDeviceServer
    ? { userId, convKey, server, key, ask, abort: callAbort }
    : undefined;
  if (activeRec) activeDeviceCalls.add(activeRec);

  const runCall = async (holdLockUntil?: (tail: Promise<unknown>) => void): Promise<Reply> => {
    stillAllowed();
    const entry = acquire(subjectId, server, key, spec, oauthServer);
    if (activeRec) activeRec.entry = entry;
    let handOffRelease = false;
    try {
      const client = await untilAbort(entry.ready, combinedSignal).catch(async (err) => {
        if (server === DEVICE_DESKTOP_MCP_NAME && (combinedSignal.aborted || entry.abort.signal.aborted)) {
          const exited = await retire(entry, true);
          if (!exited && generation === startedIn) {
            desktopUncertainReason = "桌面驱动连接中断后未能确认进程退出，为防止并发操作冲突已暂停桌面控制，请重启服务后重试。";
          }
        }
        if (turnSignal.aborted) throw new Error("本轮任务已停止，工具调用已取消。");
        if (callAbort.signal.aborted) throw new Error("权限或配置已变更，工具调用已取消。");
        throw new Error(`连接 MCP「${server}」失败（${diagnostic(spec, err, entry.stderr)}）。`);
      });
      stillAllowed();
      dispatched = true;
      if (server === DEVICE_DESKTOP_MCP_NAME) {
        // 桌面控制：不向 SDK 传入软取消信号，避免丢弃独立守护进程（如 macOS CuaDriver.app）的完成回执；
        // 软取消时立即给当前调用方返回取消错误，同时保持互斥锁直至上游 RPC 结算（或排空超时后强杀并 fail-closed）。
        const rpcPromise = client.callTool({ name: tool, arguments: args }, undefined, {
          timeout: CALL_TIMEOUT_MS,
          signal: entry.abort.signal,
        }) as Promise<CallToolResult>;
        const isClientValidationErr = (e: unknown): boolean =>
          e instanceof McpError && (e.code === ErrorCode.InvalidParams || e.code === ErrorCode.MethodNotFound);
        let rpcCompleted = false;
        try {
          const result = await untilAbort(rpcPromise, combinedSignal);
          rpcCompleted = true;
          stillAllowed();
          return { text: formatResult(result, convKey), ...(result.isError ? { isError: true } : {}) };
        } catch (err) {
          if (!rpcCompleted && combinedSignal.aborted && !entry.abort.signal.aborted) {
            handOffRelease = true;
            const drain = (async () => {
              let timer: NodeJS.Timeout | undefined;
              const timeoutP = new Promise<"timeout">((resolve) => {
                timer = setTimeout(() => resolve("timeout"), desktopDrainTimeoutMs);
                timer.unref();
              });
              // 仅明确返回结果（或参数校验错误，动作未启动）视为已确认结束；
              // 代理存活但后台断连返回 -32603、传输中断或超时均视为未能确认后台执行结束
              const outcome = await Promise.race([
                rpcPromise.then(
                  () => "ack" as const,
                  (rpcErr) => (isClientValidationErr(rpcErr) ? ("ack" as const) : ("lost" as const)),
                ),
                timeoutP,
              ]);
              if (timer) clearTimeout(timer);
              const confirmedDone = outcome === "ack" && !entry.abort.signal.aborted;
              try {
                if (!confirmedDone || entry.retireWhenIdle || entry.abort.signal.aborted) {
                  const exited = await retire(entry, true);
                  if ((!confirmedDone || !exited) && generation === startedIn) {
                    desktopUncertainReason = "上一次桌面操作中断后未能确认上游执行结束，为防止并发操作冲突已暂停桌面控制，请重启服务或重置 MCP 网关后重试。";
                  }
                }
              } finally {
                release(entry);
              }
            })();
            holdLockUntil?.(drain);
            if (turnSignal.aborted) throw new Error("本轮任务已停止，工具调用已取消。");
            throw new Error("权限或配置已变更，工具调用已取消。");
          }
          if (!rpcCompleted && !isClientValidationErr(err)) {
            // 桌面动作已派发但收到非参数类 RPC 拒绝（含代理存活而后台断连返回 -32603、代理崩溃或超时），
            // 无法确认独立后台守护进程是否已结束动作，必须 fail-closed 阻断后续桌面调用
            await retire(entry, true);
            if (generation === startedIn) {
              desktopUncertainReason = "桌面驱动在操作执行期间发生异常或连接中断，未能确认后台动作是否结束，为防止并发冲突已暂停桌面控制，请重启服务或重置 MCP 网关后重试。";
            }
          }
          if (connectionFailed(entry, err)) {
            throw new Error(`MCP「${server}」连接中断或请求超时（${diagnostic(spec, err, entry.stderr)}）。工具可能已执行，网关未重试。`);
          }
          if (err instanceof Error && /会话或 MCP 授权已变更|权限或配置已变更|本轮任务已停止/.test(err.message)) {
            throw err;
          }
          throw new Error(`MCP「${server}」调用失败（${diagnostic(spec, err, entry.stderr)}）。`);
        }
      }
      try {
        const callSignal = AbortSignal.any([entry.abort.signal, combinedSignal]);
        // SDK 默认按 CallToolResultSchema 校验，类型签名也涵盖可选的旧版结果格式。
        const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, signal: callSignal }) as CallToolResult;
        if (isDeviceServer) stillAllowed();
        return { text: formatResult(result, convKey), ...(result.isError ? { isError: true } : {}) };
      } catch (err) {
        if (turnSignal.aborted) throw new Error("本轮任务已停止，工具调用已取消。");
        if (callAbort.signal.aborted) throw new Error("权限或配置已变更，工具调用已取消。");
        if (connectionFailed(entry, err)) {
          void retire(entry);
          throw new Error(`MCP「${server}」连接中断或请求超时（${diagnostic(spec, err, entry.stderr)}）。工具可能已执行，网关未重试。`);
        }
        if (err instanceof Error && /会话或 MCP 授权已变更|权限或配置已变更|本轮任务已停止/.test(err.message)) {
          throw err;
        }
        throw new Error(`MCP「${server}」调用失败（${diagnostic(spec, err, entry.stderr)}）。`);
      }
    } finally {
      if (!handOffRelease) {
        release(entry);
        if (entry.retireWhenIdle && entry.active === 0) {
          await retire(entry, server === DEVICE_DESKTOP_MCP_NAME);
        }
      }
    }
  };
  try {
    return await (server === DEVICE_DESKTOP_MCP_NAME ? withDesktopLock(combinedSignal, (hold) => runCall(hold)) : runCall());
  } finally {
    if (activeRec) activeDeviceCalls.delete(activeRec);
  }
}

export async function mcpHubToolCall(userId: string, convKey: string, tool: string, args: Record<string, unknown>): Promise<Reply> {
  try {
    const { mcp, ask, descriptions, serverIds, deviceActor } = scopeOf(userId, convKey);
    const server = typeof args.server === "string" ? args.server.trim() : "";
    const spec = server && Object.hasOwn(mcp, server) ? mcp[server] : undefined;
    if (server && !spec) throw new Error(`MCP「${server}」未绑定到当前对话。`);

    switch (tool) {
      case "list_mcp_servers": {
        const servers = Object.keys(mcp).sort().map((name) => {
          const subjectId = poolOwnerFor(userId, name, deviceActor);
          const oauthServer = oauthTargetFor(serverIds[name]);
          const index = toolCache().get(fingerprint(subjectId, name, mcp[name]!, oauthServer));
          return {
            server: name,
            description: descriptions[name],
            ask: ask.has(name),
            cached: !!index,
            toolCount: index?.tools.length ?? 0,
            ...(oauthServer ? { oauth: getMcpOAuthStatus(subjectId, oauthServer) } : {}),
          };
        });
        return { text: JSON.stringify({ servers }) };
      }
      case "search_mcp_tools": {
        const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        const words = query.split(/[\s_-]+/).filter(Boolean);
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.min(20, Math.max(1, Math.trunc(args.limit))) : 5;
        const targets = (server ? [server] : Object.keys(mcp).sort()).map((name) => {
          const spec = mcp[name]!;
          const oauthServer = oauthTargetFor(serverIds[name]);
          const subjectId = poolOwnerFor(userId, name, deviceActor);
          const key = fingerprint(subjectId, name, spec, oauthServer);
          return { name, key, index: getIndex(subjectId, name, key, spec, args.refresh === true, oauthServer) };
        });
        const indices = await Promise.allSettled(targets.map(({ index }) => index));
        const current = scopeOf(userId, convKey);
        const warnings: string[] = [];
        const matches = targets.flatMap(({ name, key }, i) => {
          const nextSubject = poolOwnerFor(userId, name, current.deviceActor);
          const nextOAuth = oauthTargetFor(current.serverIds[name]);
          if (!Object.hasOwn(current.mcp, name) || fingerprint(nextSubject, name, current.mcp[name]!, nextOAuth) !== key) {
            warnings.push(`${name} · MCP 配置已更新，请重新搜索。`);
            return [];
          }
          const index = indices[i]!;
          if (index.status === "rejected") {
            warnings.push(`${name} · ${index.reason instanceof Error ? index.reason.message : "工具列表读取失败"}`);
            return [];
          }
          return index.value.tools.flatMap((tool) => {
            const score = relevance(name, tool, query, words);
            return score < 0 ? [] : [{ name, tool, score }];
          });
        });
        matches.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, "en") || a.tool.name.localeCompare(b.tool.name, "en"));
        const tools = matches.slice(0, limit).map(({ name, tool }) => ({
          server: name, tool: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema,
          ask: current.ask.has(name),
        }));
        return { text: JSON.stringify({ tools, ...(warnings.length ? { warnings } : {}) }) };
      }
      case "call_mcp_tool": {
        const name = typeof args.tool === "string" ? args.tool.trim() : "";
        const input = args.arguments;
        if (!spec || !name) throw new Error("请提供已绑定的 MCP 服务名和工具名。");
        if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) {
          throw new Error("arguments 必须是 JSON 对象。");
        }
        return await callUpstream(
          userId,
          convKey,
          deviceActor,
          server,
          name,
          (input ?? {}) as Record<string, unknown>,
          spec,
          ask.has(server),
          oauthTargetFor(serverIds[server]),
        );
      }
      default:
        throw new Error(`没有工具 ${tool}`);
    }
  } catch (err) {
    return { text: err instanceof Error ? err.message : String(err), isError: true };
  }
}
