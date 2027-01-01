// MCP 服务：由 agent-loft 按人管理，专家（core/experts.ts）勾选了哪些，开会话时就挂哪些。
//
// 传输方式：
//   - stdio：本机起一个进程（command + args + 环境变量）；
//   - http / sse：连一个地址（url + 请求头）。
// 环境变量和请求头可以标成密钥：网页上不回显，只说填没填。值只交给 MCP 进程 / 请求头，不进 agent 的提示词。
// 和技能一样是「信任型」的：能执行命令的专家读得到 data/ 下的文件，包括这里的值。
//
// stdio 会在服务器上直接执行命令，不受专家权限（只联网、只读……）的约束，所以只有管理员能添加；
// 成员以前建的 stdio 不再启动（可以删）。
//
// 共享：作者打开 shared，其他账号就能在专家 / 内置 Agent 里选它。共享的是「定义」（命令、地址、
// 普通的环境变量和请求头），标成密钥的那几项每个人填自己的值（data/mcp-values.json），作者的不会给出去。
// 用别人共享的 MCP，调用它的工具前一律先弹授权卡。
//
// 机器上原有的 MCP（Claude 的 ~/.claude.json、Codex 的 config.toml）只给管理员选，id 写成 machine:<名字>。
// 内置的 Claude Code / Codex 专家按 builtin-agents.ts 的个人默认选择加载；管理员默认沿用机器配置。
//
// 存储：data/mcp.json，所有人的放在一起，只有主进程读写。
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { dataDir, readJson, writeJsonAtomic } from "../home.js";
import { currentMcpOAuthAccessToken, getMcpOAuthView, purgeMcpOAuth, type McpOAuthConfig } from "./mcp-oauth.js";
import { MEMORY_MCP_NAME } from "./memory-mcp.js";
import { DEVICE_BROWSER_MCP_NAME, DEVICE_DESKTOP_MCP_NAME } from "./device-control.js";
import { MCP_HUB_NAME, MEMOS_MCP_NAME, SKILLS_MCP_NAME, TASKS_MCP_NAME } from "./tasks-mcp.js";
import { getUser, listUsers } from "./users.js";

export type McpPair = { name: string; value: string; secret: boolean };

export type McpServer = {
  id: string;
  owner: string;
  /** 服务名：工具在 agent 里叫 mcp__<name>__<工具>，同一个人的不能重名 */
  name: string;
  description: string;
  type: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  url?: string;
  /** stdio 的环境变量 */
  env: McpPair[];
  /** http 的请求头 */
  headers: McpPair[];
  /** 可选：OAuth 2.1 登录配置（仅 http / sse） */
  oauth?: McpOAuthConfig;
  /** 调用这个服务的工具前先弹授权卡（默认不问：是用户自己给专家挂的）。别人用共享的一律要问 */
  ask: boolean;
  /** 共享给所有账号：别人能选它，密钥项填自己的值 */
  shared?: boolean;
  createdAt: number;
  updatedAt: number;
};

/** 开会话时交给 agent 的样子（Claude 的 McpServerConfig 同形） */
export type McpSpec =
  | { type: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | ({ type: "http" } | { type: "sse" }) & { url: string; headers: Record<string, string> };

export const MCP_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PAIR_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const RESERVED = new Set([MEMORY_MCP_NAME, TASKS_MCP_NAME, SKILLS_MCP_NAME, MEMOS_MCP_NAME, MCP_HUB_NAME, DEVICE_BROWSER_MCP_NAME, DEVICE_DESKTOP_MCP_NAME]);
export const MACHINE_PREFIX = "machine:";

export const MCP_LIMITS = { perUser: 50, description: 500, command: 1000, args: 50, arg: 2000, pairs: 30, value: 4000, url: 2000 };

const storePath = path.join(dataDir, "mcp.json");
/** 别人共享的 MCP，每个人自己填的密钥：用户 id → MCP id → 项名 → 值 */
const valuesPath = path.join(dataDir, "mcp-values.json");

/** 有变化。users：受影响的人（作者；共享的就是所有人），他们用着的会话空闲下来要换上新的 */
export const mcpEvents = new EventEmitter<{ changed: [users: string[], id: string] }>();

function touched(s: Pick<McpServer, "owner" | "shared">, wasShared = false): string[] {
  return s.shared || wasShared ? [...new Set([s.owner, ...listUsers().map((u) => u.id)])] : [s.owner];
}

let cache: McpServer[] | null = null;

function load(): McpServer[] {
  cache ??= readJson<McpServer[]>(storePath, []).filter((s) => s && typeof s.id === "string" && typeof s.owner === "string" && MCP_NAME.test(s.name));
  return cache;
}

function save(): void {
  writeJsonAtomic(storePath, load());
}

export function resetMcpCache(): void {
  cache = null;
}

export function listMcp(owner: string): McpServer[] {
  return load()
    .filter((s) => s.owner === owner)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function getMcp(id: string): McpServer | undefined {
  return load().find((s) => s.id === id);
}

/** 这个服务能不能启动：stdio 要作者是管理员（成员以前建的不再启动） */
export function runnable(s: McpServer): boolean {
  return s.type !== "stdio" || getUser(s.owner)?.role === "admin";
}

/** 这个人能不能用：自己的，或者别人共享出来的（作者账号还在、没被停用） */
export function canUseMcp(userId: string, s: McpServer | string | undefined): boolean {
  const server = typeof s === "string" ? getMcp(s) : s;
  if (!server || !runnable(server)) return false;
  if (server.owner === userId) return true;
  const author = getUser(server.owner);
  const user = getUser(userId);
  return server.shared === true && !!author && !author.disabled && !!user && !user.disabled;
}

/** 这个人能选的：自己的在前，别人共享的在后 */
export function listUsableMcp(userId: string): McpServer[] {
  const others = load()
    .filter((s) => s.owner !== userId && canUseMcp(userId, s))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [...listMcp(userId), ...others];
}

function allValues(): Record<string, Record<string, Record<string, string>>> {
  return readJson<Record<string, Record<string, Record<string, string>>>>(valuesPath, {});
}

/** 这个人给别人共享的 MCP 填的密钥 */
export function mcpUserValues(userId: string, id: string): Record<string, string> {
  return allValues()[userId]?.[id] ?? {};
}

/** 填自己的密钥：只能填作者标成密钥的项；空字符串 / null = 清掉，没给的项不变 */
export function setMcpUserValues(userId: string, id: string, raw: unknown): void {
  const s = getMcp(id);
  if (!s || s.owner === userId || !canUseMcp(userId, s)) throw new Error("这个 MCP 不存在");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("格式不对");
  const secretNames = new Set([...s.env, ...s.headers].filter((p) => p.secret).map((p) => p.name));
  const all = allValues();
  const mine = { ...(all[userId]?.[id] ?? {}) };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!secretNames.has(k)) throw new Error(`「${k}」不是这个 MCP 要填的密钥`);
    if (v === null || v === undefined || v === "") delete mine[k];
    else {
      const value = String(v);
      if (value.length > MCP_LIMITS.value) throw new Error(`「${k}」的值太长`);
      mine[k] = value;
    }
  }
  (all[userId] ??= {})[id] = mine;
  writeJsonAtomic(valuesPath, all);
  mcpEvents.emit("changed", [userId], id);
}

function dropValues(pred: (userId: string, id: string) => boolean): void {
  const all = allValues();
  let changed = false;
  for (const [u, byId] of Object.entries(all)) {
    for (const id of Object.keys(byId)) {
      if (!pred(u, id)) continue;
      delete byId[id];
      changed = true;
    }
    if (!Object.keys(byId).length) delete all[u];
  }
  if (changed) writeJsonAtomic(valuesPath, all);
}

export type McpInput = {
  name?: unknown;
  description?: unknown;
  type?: unknown;
  command?: unknown;
  args?: unknown;
  url?: unknown;
  env?: unknown;
  headers?: unknown;
  oauth?: unknown;
  ask?: unknown;
  shared?: unknown;
};

const str = (v: unknown, max: number, what: string): string => {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length > max) throw new Error(`${what}太长（最多 ${max} 个字）`);
  return s;
};

/**
 * 键值对：密钥留空表示「不改」（网页上看不到原值，没重新填就沿用 prev 里的）。
 * 不是密钥的留空就是空字符串。
 */
function cleanPairs(raw: unknown, prev: McpPair[], what: string): McpPair[] {
  if (raw === undefined) return prev;
  if (!Array.isArray(raw)) throw new Error(`${what}格式不对`);
  if (raw.length > MCP_LIMITS.pairs) throw new Error(`${what}太多（最多 ${MCP_LIMITS.pairs} 个）`);
  const out: McpPair[] = [];
  const seen = new Set<string>();
  for (const item of raw as Record<string, unknown>[]) {
    const name = str(item?.name, 64, `${what}名`);
    if (!name) continue;
    if (!PAIR_NAME.test(name)) throw new Error(`${what}名「${name}」不合法：字母、数字、下划线和 -`);
    if (seen.has(name)) throw new Error(`${what}「${name}」重复了`);
    seen.add(name);
    const secret = item?.secret === true;
    let value = typeof item?.value === "string" ? item.value : "";
    if (value.length > MCP_LIMITS.value) throw new Error(`${what}「${name}」的值太长`);
    if (secret && value === "") value = prev.find((p) => p.name === name)?.value ?? "";
    out.push({ name, value, secret });
  }
  return out;
}

function cleanOAuth(raw: unknown, prev?: McpOAuthConfig): McpOAuthConfig | undefined {
  if (raw === undefined) return prev;
  if (raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("OAuth 配置格式不对");
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === undefined ? prev?.enabled === true : obj.enabled === true;
  if (!enabled) return undefined;
  const clientId = obj.clientId === undefined ? (prev?.clientId ?? "") : str(obj.clientId, 500, "Client ID");
  let clientSecret = prev?.clientSecret ?? "";
  if (obj.clientSecret === null || obj.clearClientSecret === true) {
    clientSecret = "";
  } else if (typeof obj.clientSecret === "string") {
    if (obj.clientSecret.length > MCP_LIMITS.value) throw new Error("Client Secret 太长");
    if (obj.clientSecret !== "") clientSecret = obj.clientSecret;
  }
  if (!clientId) clientSecret = "";
  const scope = obj.scope === undefined ? (prev?.scope ?? "") : str(obj.scope, 1000, "Scope");
  return {
    enabled: true,
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(scope ? { scope } : {}),
  };
}

function validate(owner: string, input: McpInput, prev?: McpServer): Omit<McpServer, "id" | "owner" | "createdAt" | "updatedAt"> {
  const name = prev ? prev.name : str(input.name, 32, "名字").toLowerCase();
  if (!MCP_NAME.test(name)) throw new Error("名字只能用小写字母、数字、- 和 _，以字母或数字开头，最长 32 个字");
  if (RESERVED.has(name)) throw new Error(`「${name}」是 agent-loft 自己用的名字`);
  if (!prev && listMcp(owner).some((s) => s.name === name)) throw new Error(`已经有一个叫「${name}」的 MCP 了`);
  const type = input.type === undefined ? prev?.type : input.type;
  if (type !== "stdio" && type !== "http" && type !== "sse") throw new Error("类型只能是 stdio、http 或 sse");
  const description = input.description === undefined && prev ? prev.description : str(input.description, MCP_LIMITS.description, "说明");
  const ask = input.ask === undefined && prev ? prev.ask : input.ask === true;
  const shared = input.shared === undefined && prev ? prev.shared === true : input.shared === true;
  if (type === "stdio") {
    if (getUser(owner)?.role !== "admin") throw new Error("本机进程（stdio）会在服务器上直接执行命令，只有管理员能添加或修改；可以改用 HTTP 地址");
    if (input.oauth && typeof input.oauth === "object" && (input.oauth as { enabled?: unknown }).enabled === true) {
      throw new Error("本机进程（stdio）不支持 OAuth 登录，请改用 HTTP 或 SSE 地址");
    }
    const command = input.command === undefined && prev?.command ? prev.command : str(input.command, MCP_LIMITS.command, "命令");
    if (!command) throw new Error("stdio 要填启动命令");
    let args = prev?.args ?? [];
    if (input.args !== undefined) {
      if (!Array.isArray(input.args)) throw new Error("参数格式不对");
      if (input.args.length > MCP_LIMITS.args) throw new Error(`参数太多（最多 ${MCP_LIMITS.args} 个）`);
      args = input.args.map((a) => String(a ?? ""));
      if (args.some((a) => a.length > MCP_LIMITS.arg)) throw new Error("有个参数太长");
    }
    return { name, description, type, command, args, env: cleanPairs(input.env, prev?.env ?? [], "环境变量"), headers: [], ask, shared };
  }
  const url = input.url === undefined && prev?.url ? prev.url : str(input.url, MCP_LIMITS.url, "地址");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("地址不对：要写完整的 http:// 或 https:// 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("地址只能是 http:// 或 https://");
  const oauth = cleanOAuth(input.oauth, prev?.oauth);
  return { name, description, type, url, env: [], headers: cleanPairs(input.headers, prev?.headers ?? [], "请求头"), ...(oauth ? { oauth } : {}), ask, shared };
}

export function createMcp(owner: string, input: McpInput): McpServer {
  if (listMcp(owner).length >= MCP_LIMITS.perUser) throw new Error(`每人最多 ${MCP_LIMITS.perUser} 个 MCP`);
  const now = Date.now();
  const server: McpServer = { id: `m_${crypto.randomBytes(6).toString("hex")}`, owner, ...validate(owner, input), createdAt: now, updatedAt: now };
  load().push(server);
  save();
  mcpEvents.emit("changed", touched(server), server.id);
  return server;
}

export function updateMcp(owner: string, id: string, input: McpInput): McpServer {
  const list = load();
  const idx = list.findIndex((s) => s.id === id && s.owner === owner);
  if (idx < 0) throw new Error("这个 MCP 不存在");
  const prev = list[idx]!;
  const validated = validate(owner, input, prev);
  const next: McpServer = {
    id: prev.id,
    owner: prev.owner,
    ...validated,
    createdAt: prev.createdAt,
    updatedAt: Date.now(),
  };
  list[idx] = next;
  save();
  // 取消共享：别人填的密钥和 OAuth 授权一并删掉
  if (prev.shared && !next.shared) {
    dropValues((_u, x) => x === id);
    purgeMcpOAuth((u, x) => x === id && u !== owner);
  }
  // 地址、OAuth 开关或预注册客户端变更：作废旧的 OAuth 令牌与注册信息
  const oauthReset =
    prev.url !== next.url ||
    (prev.oauth?.enabled === true) !== (next.oauth?.enabled === true) ||
    (prev.oauth?.clientId ?? "") !== (next.oauth?.clientId ?? "");
  if (oauthReset) purgeMcpOAuth((_u, x) => x === id);
  mcpEvents.emit("changed", touched(next, prev.shared), id);
  return next;
}

export function deleteMcp(owner: string, id: string): void {
  const list = load();
  const idx = list.findIndex((s) => s.id === id && s.owner === owner);
  if (idx < 0) throw new Error("这个 MCP 不存在");
  const [gone] = list.splice(idx, 1);
  save();
  dropValues((_u, x) => x === id);
  purgeMcpOAuth((_u, x) => x === id);
  mcpEvents.emit("changed", touched(gone!), id);
}

export function purgeUserMcp(owner: string): void {
  const list = load();
  const mine = list.filter((s) => s.owner === owner);
  const ids = new Set(mine.map((s) => s.id));
  dropValues((u, id) => u === owner || ids.has(id));
  purgeMcpOAuth((u, id) => u === owner || ids.has(id));
  if (!mine.length) return;
  cache = list.filter((s) => s.owner !== owner);
  save();
  if (mine.some((s) => s.shared)) mcpEvents.emit("changed", touched({ owner, shared: true }), mine[0]!.id);
}

/** 网页上看的样子：密钥不回显。viewer 不是作者时，密钥项说的是他自己填没填 */
export function mcpView(s: McpServer, viewer: string = s.owner) {
  const mine = viewer === s.owner;
  const own = mine ? {} : mcpUserValues(viewer, s.id);
  const pairs = (list: McpPair[]) =>
    list.map((p) => (p.secret ? { name: p.name, secret: true, set: mine ? p.value !== "" : !!own[p.name] } : { name: p.name, value: p.value, secret: false }));
  const oauth = getMcpOAuthView(s, viewer, mine);
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    type: s.type,
    ...(s.type === "stdio" ? { command: s.command ?? "", args: s.args ?? [], env: pairs(s.env) } : { url: s.url ?? "", headers: pairs(s.headers) }),
    ...(oauth ? { oauth } : {}),
    ask: s.ask,
    shared: s.shared === true,
    mine,
    ...(mine ? {} : { ownerName: getUser(s.owner)?.name ?? "（已删除的用户）" }),
    runnable: runnable(s),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

/** 交给 agent 的启动参数。user 不是作者（用的是共享的）：密钥项换成他自己填的，没填就不带 */
export function specOf(s: McpServer, user: string = s.owner, opts: { includeOAuthToken?: boolean } = {}): McpSpec {
  const own = user === s.owner ? undefined : mcpUserValues(user, s.id);
  const value = (p: McpPair) => (own && p.secret ? (own[p.name] ?? "") : p.value);
  if (s.type === "stdio") {
    return {
      type: "stdio",
      command: s.command ?? "",
      args: s.args ?? [],
      env: Object.fromEntries(s.env.filter((p) => !own || !p.secret || value(p) !== "").map((p) => [p.name, value(p)])),
    };
  }
  const headers = Object.fromEntries(s.headers.filter((p) => value(p) !== "").map((p) => [p.name, value(p)]));
  if (opts.includeOAuthToken && s.oauth?.enabled) {
    const token = currentMcpOAuthAccessToken(user, s);
    if (token) {
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === "authorization") delete headers[k];
      }
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return { type: s.type, url: s.url ?? "", headers };
}

// ---------- 机器上原有的 ----------

/**
 * Claude 机器级（用户范围）的 MCP：~/.claude.json 顶层的 mcpServers（设了 CLAUDE_CONFIG_DIR 就在那下面）。
 * 项目范围、插件带的不列。只认 stdio / http / sse 三种。
 */
export function claudeMachineMcp(): Record<string, McpSpec> {
  const dir = process.env.CLAUDE_CONFIG_DIR || os.homedir();
  const raw = readJson<{ mcpServers?: Record<string, Record<string, unknown>> }>(path.join(dir, ".claude.json"), {});
  const out: Record<string, McpSpec> = Object.create(null);
  for (const [name, cfg] of Object.entries(raw.mcpServers ?? {})) {
    if (!cfg || typeof cfg !== "object" || RESERVED.has(name)) continue;
    const headers = (cfg.headers && typeof cfg.headers === "object" ? cfg.headers : {}) as Record<string, string>;
    if ((cfg.type === "http" || cfg.type === "sse") && typeof cfg.url === "string") {
      out[name] = { type: cfg.type, url: cfg.url, headers };
    } else if (typeof cfg.command === "string") {
      out[name] = {
        type: "stdio",
        command: cfg.command,
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        env: (cfg.env && typeof cfg.env === "object" ? cfg.env : {}) as Record<string, string>,
      };
    }
  }
  return out;
}

export function isMachineId(id: string): boolean {
  return id.startsWith(MACHINE_PREFIX);
}

export function machineName(id: string): string {
  return id.slice(MACHINE_PREFIX.length);
}
