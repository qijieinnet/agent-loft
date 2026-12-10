import crypto from "node:crypto";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { dataDir, readJson, writeJsonAtomic } from "../home.js";
import { getBot } from "./bots.js";
import { resolveBuiltinMcp } from "./builtin-agents.js";
import { config } from "./config.js";
import { canUseExpert, expertTools, getExpert, isBuiltin, resolveMcp, type ResolvedMcp } from "./experts.js";
import { hub } from "./hub.js";
import { interactions } from "./interactions.js";
import { mcpEvents } from "./mcp.js";
import { memoryOwnerOf } from "./personal.js";
import { getConversation } from "./store.js";
import { TASK_TOOL_TIMEOUT_SEC } from "./tasks-mcp.js";
import { getUser } from "./users.js";

export { mcpHubPrompt, shouldUseMcpHub } from "./tasks-mcp.js";

const DISCOVERY_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 10 * 60_000;
const RESULT_BYTES = 200 * 1024;
const cachePath = path.join(dataDir, "mcp-tool-cache.json");

type IndexedTool = Pick<Tool, "name" | "description" | "inputSchema" | "annotations">;
type ToolIndex = { userId: string; updatedAt: number; tools: IndexedTool[] };
type Reply = { text: string; isError?: boolean };
type PoolEntry = {
  key: string;
  userId: string;
  abort: AbortController;
  ready: Promise<Client>;
  close?: () => Promise<void>;
  stderr: string;
  active: number;
  idle?: NodeJS.Timeout;
};
type Discovery = { userId: string; abort: AbortController; ready: Promise<ToolIndex> };

let cache: Map<string, ToolIndex> | undefined;
let generation = 0;
const pool = new Map<string, PoolEntry>();
const closing = new Set<Promise<void>>();
const discovery = new Map<string, Discovery>();

function scopeOf(userId: string, convKey: string) {
  const conv = getConversation(convKey);
  const user = getUser(userId);
  if (!conv || !user || user.disabled || memoryOwnerOf(conv) !== userId) {
    throw new Error("这条对话不属于当前用户，无法访问外接 MCP。");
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
  const resolved = expert
    ? resolveMcp({ owner: userId, engine: expert.engine, mcp: expertTools(userId, expert).mcp }, user.role === "admin")
    : resolveBuiltinMcp(userId, conv.agent, bot);
  return {
    mcp: Object.fromEntries(Object.entries(resolved.mcp).filter(([name]) => Object.hasOwn(resolved.descriptions, name))),
    ask: new Set(resolved.ask),
    descriptions: resolved.descriptions,
  };
}

function fingerprint(userId: string, name: string, spec: ResolvedMcp): string {
  const sorted = (values: Record<string, string>) => Object.fromEntries(Object.keys(values).sort().map((key) => [key, values[key]]));
  const canonical = spec.type === "stdio"
    ? { type: spec.type, command: spec.command, args: spec.args, env: sorted(spec.env) }
    : { type: spec.type, url: spec.url, headers: sorted(spec.headers) };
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

function retire(entry: PoolEntry): void {
  if (pool.get(entry.key) !== entry) return;
  pool.delete(entry.key);
  clearTimeout(entry.idle);
  const closed = Promise.resolve().then(() => entry.close?.()).catch(() => {});
  closing.add(closed);
  void closed.then(() => closing.delete(closed));
  entry.abort.abort();
}

mcpEvents.on("changed", (users) => {
  const affected = new Set(users);
  for (const [key, listing] of discovery) {
    if (!affected.has(listing.userId)) continue;
    discovery.delete(key);
    listing.abort.abort();
  }
  for (const entry of pool.values()) if (affected.has(entry.userId)) retire(entry);
  let changed = false;
  for (const [key, index] of toolCache()) {
    if (affected.has(index.userId)) changed = toolCache().delete(key) || changed;
  }
  if (changed) saveCache();
});

export async function closeMcpHub(): Promise<void> {
  generation++;
  for (const listing of discovery.values()) listing.abort.abort();
  discovery.clear();
  for (const entry of pool.values()) retire(entry);
  cache = undefined;
  await Promise.all(closing);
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

async function connect(entry: PoolEntry, spec: ResolvedMcp): Promise<Client> {
  const signal = AbortSignal.any([entry.abort.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
  const open = async (transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport) => {
    signal.throwIfAborted();
    const client = new Client({ name: "agent-loft-mcp-hub", version: "1.0.0" });
    // SDK 会在握手失败时自行 close，回收时也要等同一次关闭完成。
    const closeTransport = transport.close.bind(transport);
    let closed: Promise<void> | undefined;
    transport.close = () => closed ??= closeTransport();
    entry.close = () => transport.close();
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
    const transport = new StdioClientTransport({ command: spec.command, args: spec.args, env: spec.env, stderr: "pipe" });
    transport.stderr?.on("data", (chunk) => { entry.stderr = (entry.stderr + String(chunk)).slice(-4096); });
    return open(transport);
  }

  const url = new URL(spec.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("MCP 地址必须使用 HTTP 或 HTTPS。");
  const requestInit = { headers: spec.headers };
  if (spec.type === "http") {
    try {
      return await open(new StreamableHTTPClientTransport(url, { requestInit }));
    } catch (err) {
      // 旧版 SSE 地址不接受 Streamable HTTP 的初始化 POST。
      if (!(err instanceof StreamableHTTPError) || ![-1, 400, 404, 405, 406, 415, 501].includes(err.code ?? 0)) throw err;
    }
  }
  return open(new SSEClientTransport(url, { requestInit }));
}

function acquire(userId: string, key: string, spec: ResolvedMcp): PoolEntry {
  let entry = pool.get(key);
  if (!entry) {
    const fresh: PoolEntry = {
      key, userId, abort: new AbortController(), stderr: "", active: 0,
      ready: Promise.resolve().then(() => connect(fresh, spec)).catch((err) => {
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
  if (err instanceof Error && (err.name === "TimeoutError" || (err instanceof McpError && err.code === ErrorCode.RequestTimeout))) {
    return "请求超时";
  }
  if (err instanceof StreamableHTTPError || err instanceof SseError) {
    return err.code && err.code > 0 ? `HTTP ${err.code}` : "HTTP/SSE 协议错误";
  }
  if (spec.type !== "stdio") return err instanceof McpError ? `MCP 协议错误（${err.code}）` : "HTTP/SSE 连接或请求失败";
  // 启动错误可能带命令参数，进程日志也可能回显环境变量；跳过过短的标志位/单字符以免破坏报错可读性。
  const values = [...spec.args, ...Object.values(spec.env)].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
  let message = [err instanceof Error ? err.message : String(err), stderr.trim()].filter(Boolean).join(" · ");
  for (const value of values) message = message.replaceAll(value, "[已隐藏]");
  return message.replace(/\s+/g, " ").trim().slice(0, 320);
}

async function listTools(userId: string, key: string, spec: ResolvedMcp, signal: AbortSignal): Promise<IndexedTool[]> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const entry = acquire(userId, key, spec);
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

function getIndex(userId: string, key: string, spec: ResolvedMcp, refresh: boolean): Promise<ToolIndex> {
  const saved = toolCache().get(key);
  if (saved && !refresh) return Promise.resolve(saved);
  const running = discovery.get(key);
  if (running) return running.ready;
  const abort = new AbortController();
  const ready = Promise.resolve().then(async () => {
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
    const tools = await listTools(userId, key, spec, signal);
    signal.throwIfAborted();
    const index = { userId, updatedAt: Date.now(), tools };
    toolCache().set(key, index);
    saveCache();
    return index;
  }).finally(() => {
    if (discovery.get(key)?.ready === ready) discovery.delete(key);
  });
  discovery.set(key, { userId, abort, ready });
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

function formatResult(result: CallToolResult): string {
  const parts = result.content.map((part) => {
    switch (part.type) {
      case "text": return part.text;
      case "image": return `[图片 · ${part.mimeType}]`;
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

async function callUpstream(userId: string, convKey: string, server: string, tool: string, args: Record<string, unknown>, spec: ResolvedMcp, ask: boolean): Promise<Reply> {
  const key = fingerprint(userId, server, spec);
  const sessionId = hub.liveSessionId(convKey);
  const startedIn = generation;
  const stillAllowed = () => {
    const current = scopeOf(userId, convKey);
    const next = Object.hasOwn(current.mcp, server) ? current.mcp[server] : undefined;
    if (startedIn !== generation || !next || fingerprint(userId, server, next) !== key || (!ask && current.ask.has(server)) ||
        hub.liveSessionId(convKey) !== sessionId) {
      throw new Error("会话或 MCP 授权已变更，请重新发起调用。");
    }
  };

  if (ask) {
    const timeout = Math.min(config().approvalTimeoutMs, (TASK_TOOL_TIMEOUT_SEC - CALL_TIMEOUT_MS / 1000 - 30) * 1000);
    const title = `调用外接 MCP「${server}」`;
    const detail = `工具 ${tool}\n\n${JSON.stringify(args, null, 2).slice(0, 4000)}`;
    const outcome = await interactions.create(convKey, { kind: "approval", title, detail, allowToolSession: false }, timeout, sessionId);
    if (outcome.settlement !== "allow-once") {
      const reason = outcome.settlement === "timeout" ? "授权超时" : outcome.settlement === "cancelled" ? "授权已取消" : "用户未批准";
      return { text: `${reason}，工具调用未执行。`, isError: true };
    }
    stillAllowed();
  }

  const entry = acquire(userId, key, spec);
  try {
    const client = await entry.ready.catch((err) => { throw new Error(`连接 MCP「${server}」失败（${diagnostic(spec, err, entry.stderr)}）。`); });
    stillAllowed();
    try {
      // SDK 默认按 CallToolResultSchema 校验，类型签名也涵盖可选的旧版结果格式。
      const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, signal: entry.abort.signal }) as CallToolResult;
      return { text: formatResult(result), ...(result.isError ? { isError: true } : {}) };
    } catch (err) {
      if (connectionFailed(entry, err)) {
        retire(entry);
        throw new Error(`MCP「${server}」连接中断或请求超时（${diagnostic(spec, err, entry.stderr)}）。工具可能已执行，网关未重试。`);
      }
      throw new Error(`MCP「${server}」调用失败（${diagnostic(spec, err, entry.stderr)}）。`);
    }
  } finally {
    release(entry);
  }
}

export async function mcpHubToolCall(userId: string, convKey: string, tool: string, args: Record<string, unknown>): Promise<Reply> {
  try {
    const { mcp, ask, descriptions } = scopeOf(userId, convKey);
    const server = typeof args.server === "string" ? args.server.trim() : "";
    const spec = server && Object.hasOwn(mcp, server) ? mcp[server] : undefined;
    if (server && !spec) throw new Error(`MCP「${server}」未绑定到当前对话。`);

    switch (tool) {
      case "list_mcp_servers": {
        const servers = Object.keys(mcp).sort().map((name) => {
          const index = toolCache().get(fingerprint(userId, name, mcp[name]!));
          return { server: name, description: descriptions[name], ask: ask.has(name), cached: !!index, toolCount: index?.tools.length ?? 0 };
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
          const key = fingerprint(userId, name, spec);
          return { name, key, index: getIndex(userId, key, spec, args.refresh === true) };
        });
        const indices = await Promise.allSettled(targets.map(({ index }) => index));
        const current = scopeOf(userId, convKey);
        const warnings: string[] = [];
        const matches = targets.flatMap(({ name, key }, i) => {
          if (!Object.hasOwn(current.mcp, name) || fingerprint(userId, name, current.mcp[name]!) !== key) {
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
        return await callUpstream(userId, convKey, server, name, (input ?? {}) as Record<string, unknown>, spec, ask.has(server));
      }
      default:
        throw new Error(`没有工具 ${tool}`);
    }
  } catch (err) {
    return { text: err instanceof Error ? err.message : String(err), isError: true };
  }
}
