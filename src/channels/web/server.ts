// Web 渠道：静态页面 + REST + WebSocket。
//
// WebSocket 上跑的是实时的东西：订阅某条会话的事件流（断线重连按 seq 补发）、
// 发消息、点授权 / 作答。手机切到后台再回来，连接会断，重连后用 since 把错过的补上。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { config, onConfigChange } from "../../core/config.js";
import { parseCommand } from "../../core/commands.js";
import { GLOBAL_ALWAYS_DENIED, hub, type EventEnvelope, type Origin } from "../../core/hub.js";
import { interactions, type Interaction } from "../../core/interactions.js";
import { weixinEvents } from "../weixin/events.js";
import { getConversation, updateConversation } from "../../core/store.js";
import { taskTimeZone } from "../../core/task-schedule.js";
import { findTask, taskEvents, taskPush } from "../../core/tasks.js";
import { approvalPolicyEvents } from "../../core/approval-policy.js";
import { activityEvents } from "../../core/bot-activity.js";
import { requestEvents } from "../../core/bot-requests.js";
import { botEvents, botMemberUserIds } from "../../core/bots.js";
import {
  botChannelEvents,
  canAccessBotChannel,
  channelUserIds,
  getBotChannel,
  type BotChannelMessage,
  type BotChannelTask,
} from "../../core/bot-channels.js";
import { canHandleInteraction, channelDelegations, channelSchedule } from "../../core/bot-channel-orchestrator.js";
import { triggerEvents } from "../../core/bot-triggers.js";
import { registerBotNotifiers } from "../../core/bot-notifier.js";
import { skillEvents } from "../../core/skills.js";
import { expertEvents } from "../../core/experts.js";
import { enforceTerminalAccess, killAllTerminals, terminalEvents, watchTerminalAccess } from "../../core/terminals.js";
import { RUNNING_VERSION } from "../../core/upgrade.js";
import { RealtimeRelay, RELAY_RATE } from "../../core/realtime-relay.js";
import type { ApprovalDecision, RealtimeEvent, Settlement } from "../../core/types.js";
import { getUser, isAdmin, legacyOwnerId, listUsers, userEvents, type User } from "../../core/users.js";
import { currentUser, handleApi, takeUploads } from "./api.js";
import { latestConvSeq } from "../../core/conv-messages.js";
import { serverIdentity } from "../../core/server-identity.js";
import { claimMessage, pruneIdempotency } from "../../core/idempotency.js";
import { EPOCH } from "./native-sync.js";
import { authEvents, bearerSession, ensureSetupToken, pruneDeviceSessions, socketUser } from "./auth.js";
import { canSeeKey, sessionVisibleTo } from "./access.js";
import { cookies } from "./http.js";
import { buildCssBundle, webAssets, parseVersioned, stampIndex } from "./assets.js";
import { compressedFile, compressibleExt, MIN_SIZE, pickEncoding } from "./compress.js";
import { COOKIE } from "./api.js";
import { HttpError, pageHeaders, sameOrigin, SECURITY_HEADERS, sendJson } from "./http.js";
import { hasSubscriptions, pushToAll } from "./push.js";
import { closeListener, listen, listening, rebind } from "./listen.js";
import { closeTerminalClients, pingTerminalClients, recheckTerminalClients, upgradeTerminal } from "./terminal.js";
import { closeMemoRooms } from "./memo-collab.js";
import { closeDesktopClients, pingDesktopClients, recheckDesktopClients, upgradeDesktop } from "./desktop.js";
import { stopDesktop } from "../../core/desktop.js";

const require = createRequire(import.meta.url);
const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../web");

/** 包的根目录。有的包（dompurify）的 exports 没放出 package.json，只能从入口往上找。 */
function pkgDir(pkg: string): string {
  try {
    return path.dirname(require.resolve(`${pkg}/package.json`));
  } catch {
    let dir = path.dirname(require.resolve(pkg));
    while (!fs.existsSync(path.join(dir, "package.json")) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    return dir;
  }
}

function pkgFile(pkg: string, rel: string): string {
  return path.join(pkgDir(pkg), rel);
}

/** 前端依赖直接从 node_modules 里给，不走 CDN（国内访问 CDN 不稳定） */
const VENDOR: Record<string, () => string> = {
  "/vendor/marked.js": () => pkgFile("marked", "lib/marked.esm.js"),
  "/vendor/purify.js": () => pkgFile("dompurify", "dist/purify.es.mjs"),
  "/vendor/hljs.js": () => pkgFile("@highlightjs/cdn-assets", "es/highlight.min.js"),
  "/vendor/hljs-light.css": () => pkgFile("@highlightjs/cdn-assets", "styles/github.min.css"),
  "/vendor/hljs-dark.css": () => pkgFile("@highlightjs/cdn-assets", "styles/github-dark.min.css"),
  "/vendor/xterm.js": () => pkgFile("@xterm/xterm", "lib/xterm.mjs"),
  "/vendor/xterm.css": () => pkgFile("@xterm/xterm", "css/xterm.css"),
  "/vendor/xterm-fit.js": () => pkgFile("@xterm/addon-fit", "lib/addon-fit.mjs"),
  // 回复里的 ```chart / ```mermaid：都很大，用到时才用 <script> 加载（单文件 UMD，挂到 window 上）
  "/vendor/echarts.js": () => pkgFile("echarts", "dist/echarts.min.js"),
  "/vendor/mermaid.js": () => pkgFile("mermaid", "dist/mermaid.min.js"),
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
};

/**
 * 不带指纹的地址 no-cache + Last-Modified：每次都向服务端确认一下，没变就回 304。
 * 升级后前端的 js、css 和 vendor 都会变，但地址不变，带 max-age 的话刷新页面还会拿到旧的。
 * 带最新指纹的地址（见 assets.ts）内容不会再变，immutable：下次打开不用再问。
 */
function serveFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, immutable = false): void {
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end("not found");
      return;
    }
    const lastModified = new Date(Math.floor(stat.mtimeMs / 1000) * 1000);
    const since = Date.parse(req.headers["if-modified-since"] ?? "");
    const headers = {
      ...pageHeaders(),
      "Cache-Control": immutable ? "max-age=31536000, immutable" : "no-cache",
      "Last-Modified": lastModified.toUTCString(),
    };
    // 页面本身不回 304：它的 CSP（允许谁嵌、能嵌谁）跟着设置变，304 带回的新头浏览器不一定换上。
    // 平时页面走 serveIndex，这里的判断留给它出错时的退路
    if (!Number.isNaN(since) && lastModified.getTime() <= since && path.extname(file) !== ".html") {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const type = MIME[path.extname(file)] ?? "application/octet-stream";
    // 文本压一下（压好的存在内存里）；对方不收、太小、压失败了就原样给
    const text = compressibleExt(path.extname(file));
    const encoding = text && stat.size >= MIN_SIZE ? pickEncoding(req.headers) : undefined;
    const raw = () => {
      res.writeHead(200, { ...headers, "Content-Type": type, "Content-Length": stat.size, ...(text ? { Vary: "Accept-Encoding" } : {}) });
      fs.createReadStream(file).pipe(res);
    };
    if (!encoding) return raw();
    compressedFile(file, stat.mtimeMs, stat.size, encoding, () => fs.promises.readFile(file)).then(
      (body) => {
        if (res.headersSent || res.destroyed) return;
        res.writeHead(200, { ...headers, "Content-Type": type, "Content-Encoding": encoding, "Content-Length": body.length, Vary: "Accept-Encoding" });
        res.end(body);
      },
      () => {
        if (!res.headersSent && !res.destroyed) raw();
      },
    );
  });
}

/** noVNC 是一堆互相 import 的 ES module：整个 core/、vendor/ 目录按原样给，只给 .js */
function novncFile(pathname: string): string | undefined {
  const rel = pathname.slice("/vendor/novnc/".length);
  if (!/^(core|vendor)\/[\w./-]+\.js$/.test(rel) || rel.split("/").includes("..")) return undefined;
  return path.join(pkgDir("@novnc/novnc"), rel);
}

/** 指纹要盖住的 vendor 文件。noVNC 是一整个目录，看它的 package.json 就够了 */
function vendorFiles(): string[] {
  const files: string[] = [];
  for (const resolve of [...Object.values(VENDOR), () => pkgFile("@novnc/novnc", "package.json")]) {
    try {
      files.push(resolve());
    } catch {
      // 没装上的包：请求它时本来就是 404
    }
  }
  return files;
}

/** 最近一次算出的指纹。每次打开页面都重算；带指纹的请求只跟它比，不用每个文件都扫一遍目录 */
let latestAssets: ReturnType<typeof webAssets> | undefined;

function refreshAssets() {
  const job = webAssets(RUNNING_VERSION, webRoot, vendorFiles());
  latestAssets = job;
  job.catch(() => {
    if (latestAssets === job) latestAssets = undefined;
  });
  return job;
}

/** 合并后的单份工作台 CSS 缓存（按资产指纹失效，避免每次请求重读 28 个 CSS 文件） */
let cssBundleCache: { token: string; body: Buffer } | null = null;

async function getCssBundleBuffer(token: string): Promise<Buffer> {
  if (cssBundleCache?.token === token) return cssBundleCache.body;
  const indexHtml = await fs.promises.readFile(path.join(webRoot, "index.html"), "utf8");
  const body = Buffer.from(await buildCssBundle(webRoot, indexHtml), "utf8");
  cssBundleCache = { token, body };
  return body;
}

function serveCssBundle(req: http.IncomingMessage, res: http.ServerResponse, immutable: boolean, token: string): void {
  void (async () => {
    const raw = await getCssBundleBuffer(token);
    const encoding = raw.length >= MIN_SIZE ? pickEncoding(req.headers) : undefined;
    const body = encoding ? await compressedFile(`css-bundle#${token}`, 0, raw.length, encoding, async () => raw) : raw;
    if (res.headersSent || res.destroyed) return;
    res.writeHead(200, {
      ...pageHeaders(),
      "Cache-Control": immutable ? "max-age=31536000, immutable" : "no-cache",
      "Content-Type": MIME[".css"]!,
      "Content-Length": body.length,
      Vary: "Accept-Encoding",
      ...(encoding ? { "Content-Encoding": encoding } : {}),
    });
    res.end(body);
  })().catch(() => {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(500, SECURITY_HEADERS);
      res.end();
    }
  });
}

/**
 * 页面本身：资源地址写成带指纹的。每次都重新给，不回 304（它的 CSP 跟着设置变，见 serveFile）。
 * 指纹算失败了就退回原样的页面：地址不带指纹，慢一点但能用。
 */
function serveIndex(req: http.IncomingMessage, res: http.ServerResponse, file: string): void {
  void (async () => {
    const [{ token, assets, bundle }, stat] = await Promise.all([refreshAssets(), fs.promises.stat(file)]);
    const read = async () =>
      Buffer.from(
        stampIndex(await fs.promises.readFile(file, "utf8"), token, assets, {
          bundleCss: true,
          bundleEntry: bundle?.entry,
          preloads: bundle?.preloads,
        }),
      );
    const encoding = stat.size >= MIN_SIZE ? pickEncoding(req.headers) : undefined;
    const body = encoding ? await compressedFile(`${file}#${token}`, stat.mtimeMs, stat.size, encoding, read) : await read();
    if (res.headersSent || res.destroyed) return;
    res.writeHead(200, {
      ...pageHeaders(),
      "Cache-Control": "no-cache",
      "Content-Type": MIME[".html"]!,
      "Content-Length": body.length,
      Vary: "Accept-Encoding",
      ...(encoding ? { "Content-Encoding": encoding } : {}),
    });
    res.end(body);
  })().catch(() => {
    if (!res.headersSent && !res.destroyed) serveFile(req, res, file);
  });
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
  // Retired links must not fall through to the workbench SPA.
  if (/^\/(?:open-bot\/?$|bot(?:\/|$))/.test(url.pathname)) {
    res.writeHead(404, SECURITY_HEADERS);
    res.end();
    return;
  }
  const versioned = parseVersioned(url.pathname);
  if (versioned) {
    // 带指纹的只给资源。没有扩展名的地址不回退到页面：这种请求不会是用户打开页面
    if (!path.extname(versioned.pathname) || path.extname(versioned.pathname) === ".html") {
      res.writeHead(404, SECURITY_HEADERS);
      res.end();
      return;
    }
    void (latestAssets ?? refreshAssets())
      .catch(() => undefined)
      .then((assets) => {
        try {
          servePath(req, res, versioned.pathname, assets?.token === versioned.token, assets?.token ?? versioned.token);
        } catch (err) {
          console.error("[web] 静态文件出错:", err);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        }
      });
    return;
  }
  // 切换器可以在不启动对方整个工作台的情况下同步推送。旧版忽略参数，仍能通过原有握手注册。
  if (url.pathname === "/" && url.searchParams.get("loft-relay") === "1") {
    return serveFile(req, res, path.join(webRoot, "relay.html"));
  }
  servePath(req, res, url.pathname, false, "unversioned");
}

function servePath(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, immutable: boolean, token = "unversioned"): void {
  if (pathname === "/css/bundle.css") {
    return serveCssBundle(req, res, immutable, token);
  }
  if (pathname.startsWith("/vendor/novnc/")) {
    const file = novncFile(pathname);
    if (file) return serveFile(req, res, file, immutable);
    res.writeHead(404, SECURITY_HEADERS);
    res.end();
    return;
  }
  const vendor = VENDOR[pathname];
  if (vendor) {
    try {
      serveFile(req, res, vendor(), immutable);
    } catch {
      res.writeHead(404);
      res.end();
    }
    return;
  }
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    res.end("bad request");
    return;
  }
  if (rel.includes("\0")) {
    res.writeHead(400, SECURITY_HEADERS);
    res.end("bad request");
    return;
  }
  if (rel === "/" || !path.extname(rel)) rel = "/index.html"; // 单页应用
  const file = path.resolve(webRoot, `.${rel}`);
  if (!file.startsWith(webRoot + path.sep)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (file.startsWith(path.join(webRoot, "bot") + path.sep)) {
    res.writeHead(404, SECURITY_HEADERS);
    res.end();
    return;
  }
  if (file === path.join(webRoot, "index.html")) return serveIndex(req, res, file);
  serveFile(req, res, file, immutable);
}

// ---------- WebSocket ----------

type Client = {
  ws: WebSocket;
  subs: Set<string>;
  channelSubs: Set<string>;
  alive: boolean;
  token: string;
  /** 登录的用户。每次复查登录态时刷新（角色可能被改了） */
  user: User;
  /** 页面在前台，且正看着哪条会话（前端在切会话、切前后台时上报） */
  visible: boolean;
  viewing: string | null;
  /** 本设备应用是否在前台、它的推送订阅（与当前会话及空闲计时无关）。 */
  foreground: boolean;
  pushEndpoint: string | null;
  /** 最后一次收到这个页面的消息（含 ping） */
  seen: number;
  /** 这个页面正在打的语音对话：声音经这里中转（relay 建好之前是 undefined） */
  rt?: { key: string; relay?: RealtimeRelay; startedAt?: number };
};

/** 一块麦克风 PCM 的上限（正常是 20ms ≈ 1KB） */
const MAX_AUDIO_CHUNK = 64 * 1024;
/** 发给页面的声音积压超过这么多就丢（手机网络卡住时别越攒越多、越放越晚） */
const MAX_AUDIO_BACKLOG = 256 * 1024;

/** 收掉这个页面的语音中转；stopCall：顺带让 Codex 挂断 */
function endRelay(client: Client, stopCall: boolean): void {
  const rt = client.rt;
  if (!rt) return;
  client.rt = undefined;
  if (rt.relay) {
    rt.relay.close();
    if (rt.startedAt) console.log(`[rt] ${rt.key} 通话结束 ${relaySummary(rt.relay.stats, Date.now() - rt.startedAt)}`);
  }
  if (stopCall) void hub.realtimeStop(rt.key).catch(() => {});
}

function relaySummary(s: RealtimeRelay["stats"], ms: number): string {
  const pct = (n: number, total: number) => (total ? `${((n / total) * 100).toFixed(1)}%` : "0%");
  return [
    `时长 ${Math.round(ms / 1000)}s`,
    `下行 收 ${s.rxPackets} 包 丢 ${s.rxLost}（${pct(s.rxLost, s.rxPackets + s.rxLost)}）补 ${s.rxConcealed}`,
    `上行 发 ${s.txFrames} 帧 断流 ${s.txUnderruns} 次 丢 ${s.txDropped} 帧`,
  ].join(" · ");
}

/** 浏览器那头报上来的播放 / 采集统计（数字字段才要，防止乱写日志） */
function clientRtSummary(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const parts: string[] = [];
  const labels: Record<string, string> = { starves: "播放放空", jitter: "其中抖动", jbMs: "缓冲", skippedMs: "跳过", sendDropped: "采集丢块", micLost: "麦克风中断", ua: "" };
  for (const [k, label] of Object.entries(labels)) {
    const v = (raw as Record<string, unknown>)[k];
    if (k === "ua") {
      if (typeof v === "string") parts.push(v.slice(0, 40).replace(/[^\w ./-]/g, ""));
    } else if (typeof v === "number" && Number.isFinite(v)) parts.push(`${label} ${Math.round(v)}${k.endsWith("Ms") ? "ms" : ""}`);
  }
  return parts.length ? parts.join(" · ") : undefined;
}

/** 登录态已失效（退出、被踢、用户被停用 / 删除）的连接：断开。客户端收到 4401 会回到登录页 */
function checkClient(client: Client): User | undefined {
  const user = socketUser(client.token);
  if (user) {
    client.user = user;
    // 角色被改了（管理员降成成员）：已经订阅着的、现在看不到的会话，事件不能再推给他
    for (const key of client.subs) if (!canSeeKey(user, key)) client.subs.delete(key);
    return user;
  }
  client.ws.close(4401, "登录已失效");
  clients.delete(client);
  return undefined;
}
const clients = new Set<Client>();

function send(client: Client, msg: unknown): void {
  if (client.ws.readyState === client.ws.OPEN) client.ws.send(JSON.stringify(msg));
}

function broadcastEvent(env: EventEnvelope): void {
  // 侧边栏需要知道哪条会话有动静；正文只推给订阅了的
  const listChanged = ["user", "meta", "state", "result", "error"].includes(env.ev.type);
  const info = listChanged ? hub.info(env.key) : undefined;
  for (const client of [...clients]) {
    // 订阅时已经核对过是不是他的会话
    if (client.subs.has(env.key)) send(client, { t: "ev", ...env });
    if (info && canSeeKey(client.user, env.key)) send(client, { t: "conv", info });
  }
}

/** 语音对话的字幕和状态：只推给订阅了这条对话的页面（不进缓冲区，刷新后不重放） */
function broadcastRealtime({ key, ev }: { key: string; ev: RealtimeEvent }): void {
  for (const client of clients) {
    if (ev.type === "closed" && client.rt?.key === key && client.rt.relay) endRelay(client, false);
    if (client.subs.has(key) && canSeeKey(client.user, key)) send(client, { t: "rt", key, ev });
  }
}

function broadcastInteraction(i: Interaction): void {
  for (const client of clients) if (canSeeKey(client.user, i.convKey) && canHandleInteraction(client.user.id, i)) send(client, { t: "ix", interaction: i });
}

/** 某人的定时任务变了（增删改、跑完一次）：只告诉他自己开着的页面，页面自己去重新拉 */
function broadcastTasks(owner: string): void {
  for (const client of clients) if (client.user.id === owner) send(client, { t: "tasks", tz: taskTimeZone(owner) });
}

function broadcastProjectDeleted(project: { owner: string; path: string; keys: string[] }): void {
  for (const client of clients) if (client.user.id === project.owner) send(client, { t: "project-deleted", path: project.path, keys: project.keys });
}

/** 某人的终端开了 / 结束了：他开着的页面重新拉终端列表（别的设备上开的也能接上） */
function broadcastTerminals(owner: string): void {
  for (const client of clients) if (client.user.id === owner) send(client, { t: "remote" });
}

/** 用户改了（比如远程控制权限被开通 / 收回）、远程控制的设置改了：页面重新问一下能用什么 */
function broadcastUsersChanged(): void {
  for (const client of clients) send(client, { t: "remote" });
  broadcastExperts();
}

function broadcastExperts(): void {
  for (const client of clients) send(client, { t: "experts" });
}

/** 技能变了：以前装过别人技能的人也受影响，通知所有人重新拉（列表很小） */
function broadcastSkills(): void {
  for (const client of clients) send(client, { t: "skills" });
}

// ---------- 系统通知（Web Push） ----------

/**
 * 仅在当前推送设备正处于前台且正在查看同一会话/群组时跳过推送；
 * 电脑桌面端或其它设备的查看状态不再静音手机，查看其它会话时也照常提醒。
 * 页面每 25 秒发一次 ping；40 秒没收到它的任何消息就不算前台（手机锁屏/切后台断连兜底）。
 */
const SEEN_MS = 40_000;
function foregroundDevice(endpoint: string, owner: string | undefined, targetKey: string): boolean {
  const now = Date.now();
  for (const client of clients) {
    if (
      client.foreground &&
      client.pushEndpoint === endpoint &&
      client.user.id === owner &&
      client.viewing === targetKey &&
      now - client.seen < SEEN_MS &&
      checkClient(client)
    ) {
      return true;
    }
  }
  return false;
}

/** 通知正文用：去掉 markdown 记号，压成一行。40 字在 iPhone 通知收起时能完整显示 */
export function plainPreview(text: string, max = 40): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " [图片] ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~#>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

/**
 * 把通知归属的底层会话 key 映射为前端点击跳转目标：
 * 群组成员底层隐藏会话（botRole="channel"）统一指向对应群组（channel/<id> 与 /#channel/<id>），
 * 避免点开推送后跳进底层的单 Bot 接收会话。
 */
export function resolveNoticeTarget(key: string): { key: string; url: string; channelId?: string } {
  const conv = getConversation(key);
  const [channelId, topicId] = conv?.botRole === "channel" && conv.botChannelId
    ? [conv.botChannelId, key.split(":topic:")[1]]
    : key.startsWith("channel/") ? key.split("/").slice(1) : [];
  if (channelId) {
    const path = topicId ? [channelId, topicId] : [channelId];
    return { key: "channel/" + path.join("/"), url: "/#channel/" + path.map(encodeURIComponent).join("/"), channelId };
  }
  return { key, url: `/#${encodeURIComponent(key)}` };
}

function convName(key: string): string {
  const conv = getConversation(key);
  if (!conv) return "Agent Loft";
  if (conv.botRole === "channel" && conv.botChannelId) {
    const ch = getBotChannel(conv.botChannelId);
    if (ch?.name) return `#${ch.name}`;
  }
  return conv.title?.trim() || hub.label(conv.agent);
}

/** 只提醒 Web 自己的会话，且只提醒 Web / 语音 / 定时发送发起的轮次：微信、飞书或后台触发的动静留在原渠道 */
function isWebConv(key: string): boolean {
  return getConversation(key)?.channel === "web";
}

export function shouldNotifyWeb(key: string, origin?: Origin): boolean {
  if (origin?.channel === "task") {
    const task = findTask(origin.channelId);
    return task ? taskPush(task).includes("web") : isWebConv(key);
  }
  if (!origin) return isWebConv(key);
  if (origin.channel === "web" || origin.channel === "voice") return true;
  if (origin.channel === "schedule") return isWebConv(key);
  return false;
}

type Notice = { title: string; body: string; tag: string };

/**
 * 一条要提醒的动静，走两条路：
 *   - 广播给所有连着的页面（t: "notice"）：桌面端据此弹系统通知，要不要弹由它自己判断
 *     （它知道自己是不是正看着这条会话）。普通网页忽略。
 *   - Web Push：各推送设备互不干扰（电脑端打开聊天也不屏蔽手机），仅跳过正处于前台且正在看同一会话的该设备。
 */
function deliverNotice(key: string, notice: Notice, ix?: Interaction): void {
  const target = resolveNoticeTarget(key);
  for (const client of clients) if (canSeeKey(client.user, key) && (!ix || canHandleInteraction(client.user.id, ix))) send(client, { t: "notice", key: target.key, ...notice });
  if (!hasSubscriptions()) return;
  // 只推给这条会话的主人（没记主人的订阅算迁移出来的那个管理员的）
  const legacy = legacyOwnerId();
  void pushToAll({ ...notice, url: target.url }, (owner) => {
    const u = getUser(owner ?? legacy);
    return !!u && !u.disabled && canSeeKey(u, key) && (!ix || canHandleInteraction(u.id, ix));
  }, (endpoint, owner) => !foregroundDevice(endpoint, owner ?? legacy, target.key));
}

function onWeixinUndelivered({ key, body }: { key: string; body: string }): void {
  deliverNotice(key, { title: "微信 · 消息没发出去", body: plainPreview(body), tag: `weixin:${key}` });
}

function pushEvent(env: EventEnvelope): void {
  const ev = env.ev;
  if (ev.type !== "result" && ev.type !== "error") return;
  // 定时任务这次判断不用提醒
  if (ev.type === "result" && ev.silent) return;
  // 定时任务的结果按任务选的推送渠道：没选 Web 就不推；选了的话发到飞书 / 微信对话里的也推
  const task = ev.type === "result" && ev.task ? findTask(ev.task.id) : undefined;
  const origin = ev.origin ?? hub.currentTurnOrigin(env.key);
  if (task ? !taskPush(task).includes("web") : !shouldNotifyWeb(env.key, origin)) return;
  const name = convName(env.key);
  const payload =
    ev.type === "result"
      ? ev.task
        ? { title: `⏰ ${ev.task.title}`, body: plainPreview(ev.text) || "（没有文字回复）" }
        : { title: `${name} · 回复完成`, body: plainPreview(ev.text) || "（没有文字回复）" }
      : { title: `${name} · 出错了`, body: plainPreview(ev.message) };
  deliverNotice(env.key, { ...payload, tag: `reply:${env.key}:${Date.now()}` });
}

export const APPROVAL_NOTICE_DEBOUNCE_MS = 300;

export function approvalNoticeTag(targetKey: string): string {
  return `ix-approval:${targetKey}`;
}

/** 合并同会话多条待授权通知文案（单条保持原样，多条合并为 1 条带数量提示） */
export function buildApprovalNoticePayload(name: string, items: Interaction[]): { title: string; body: string } {
  if (items.length <= 1) {
    const first = items[0];
    return { title: `${name} · 需要授权`, body: plainPreview(first?.spec.title ?? "") };
  }
  const hasHighRisk = items.some((x) => x.spec.kind === "approval" && x.spec.highRisk);
  const firstTitle = plainPreview(items[0]!.spec.title.replace(/^需要授权：/, ""), 24);
  return {
    title: `${name} · ${items.length} 项待授权${hasHighRisk ? "（含高风险）" : ""}`,
    body: firstTitle ? `${firstTitle} 等 ${items.length} 项操作` : `共 ${items.length} 项操作等待确认`,
  };
}

const approvalNoticeTimers = new Map<string, NodeJS.Timeout>();

function shouldNotifyApproval(i: Interaction): boolean {
  const origin = hub.currentTurnOrigin(i.convKey);
  return origin?.channel === "bot-delegate" ? isWebConv(i.convKey) : shouldNotifyWeb(i.convKey, origin);
}

function flushApprovalNotice(targetKey: string): void {
  const existing = approvalNoticeTimers.get(targetKey);
  if (existing) {
    clearTimeout(existing);
    approvalNoticeTimers.delete(targetKey);
  }
  const pending = interactions
    .listPending()
    .filter((ix) => ix.spec.kind === "approval" && resolveNoticeTarget(ix.convKey).key === targetKey && shouldNotifyApproval(ix));
  if (pending.length === 0) return;

  const first = pending[0]!;
  const target = resolveNoticeTarget(first.convKey);
  const name = convName(first.convKey);
  const tag = approvalNoticeTag(target.key);

  for (const client of clients) {
    const mine = pending.filter((ix) => canSeeKey(client.user, ix.convKey) && canHandleInteraction(client.user.id, ix));
    if (mine.length === 0) continue;
    const payload = buildApprovalNoticePayload(name, mine);
    send(client, { t: "notice", key: target.key, ...payload, tag });
  }
  if (!hasSubscriptions()) return;
  const legacy = legacyOwnerId();
  for (const pub of listUsers()) {
    const u = getUser(pub.id);
    if (!u || u.disabled) continue;
    const mine = pending.filter((ix) => canSeeKey(u, ix.convKey) && canHandleInteraction(u.id, ix));
    if (mine.length === 0) continue;
    const payload = buildApprovalNoticePayload(name, mine);
    void pushToAll(
      { ...payload, tag, url: target.url },
      (owner) => (owner ?? legacy) === u.id,
      (endpoint, owner) => !foregroundDevice(endpoint, owner ?? legacy, target.key),
    );
  }
}

function onApprovalSettledNotice(i: Interaction): void {
  if (i.spec.kind !== "approval") return;
  const target = resolveNoticeTarget(i.convKey);
  const remaining = interactions
    .listPending()
    .filter((ix) => ix.spec.kind === "approval" && resolveNoticeTarget(ix.convKey).key === target.key);
  if (remaining.length === 0) {
    const timer = approvalNoticeTimers.get(target.key);
    if (timer) {
      clearTimeout(timer);
      approvalNoticeTimers.delete(target.key);
    }
  }
  const tag = approvalNoticeTag(target.key);
  for (const client of clients) {
    if (!canSeeKey(client.user, i.convKey)) continue;
    const stillMine = remaining.some((ix) => canSeeKey(client.user, ix.convKey) && canHandleInteraction(client.user.id, ix));
    if (!stillMine) send(client, { t: "notice-clear", key: target.key, tag });
  }
}

function pushInteraction(i: Interaction): void {
  if (!shouldNotifyApproval(i)) return;
  if (i.spec.kind === "approval") {
    const target = resolveNoticeTarget(i.convKey);
    const prev = approvalNoticeTimers.get(target.key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => flushApprovalNotice(target.key), APPROVAL_NOTICE_DEBOUNCE_MS);
    timer.unref?.();
    approvalNoticeTimers.set(target.key, timer);
    return;
  }
  const name = convName(i.convKey);
  const payload = { title: `${name} · 有问题要你回答`, body: plainPreview(i.spec.questions[0]?.question ?? i.spec.title) };
  deliverNotice(i.convKey, { ...payload, tag: `ix:${i.id}` }, i);
}

const BY = "已在 Web 处理";

function handleClientMessage(client: Client, raw: string): void {
  // 每条消息都复查登录态：握手时有效不代表现在还有效（改了密码、被踢了）
  const user = checkClient(client);
  if (!user) return;
  client.seen = Date.now();
  let msg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    msg = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  const rid = msg.rid;
  const ack = (ok: boolean, extra: Record<string, unknown> = {}) => send(client, { t: "ack", rid, ok, ...extra });
  const key = typeof msg.key === "string" ? msg.key : "";

  let pending: ReturnType<typeof claimMessage> | undefined;
  try {
    switch (msg.t) {
      case "ping":
        send(client, { t: "pong" });
        return;

      case "sub": {
        if (!getConversation(key) || !canSeeKey(user, key)) return ack(false, { error: "会话不存在" });
        client.subs.add(key);
        const since = typeof msg.since === "number" ? msg.since : 0;
        // 客户端的 seq 来自上一个进程（比现在的还大），或者换了实例：补不了，整页重拉
        const staleEpoch = typeof msg.epoch === "string" && msg.epoch !== EPOCH;
        // since=0：刚打开，历史由 REST 拉，这里只补正在进行的那一轮
        const events =
          staleEpoch || since > hub.currentSeq() ? null : since > 0 ? hub.eventsSince(key, since) : hub.liveTurn(key);
        send(client, {
          t: "replay",
          epoch: EPOCH,
          latestConvSeq: latestConvSeq(key),
          key,
          reset: events === null,
          events: events ?? [],
          seq: hub.currentSeq(),
          busy: hub.isBusyForDisplay(key),
          pending: interactions.listPending(key).filter(i => canHandleInteraction(user.id, i)),
        });
        return ack(true);
      }

      case "presence":
        client.visible = msg.visible === true;
        client.viewing = typeof msg.key === "string" && msg.key ? msg.key : null;
        client.foreground = msg.foreground === true;
        client.pushEndpoint = typeof msg.pushEndpoint === "string" && msg.pushEndpoint.length <= 4096 ? msg.pushEndpoint : null;
        return;

      case "read-result": {
        const conv = getConversation(key);
        const at = msg.at;
        if (!conv?.resultAt || !canSeeKey(user, key) || typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0 || at > conv.resultAt) return;
        const previous = conv.resultReadAt?.[user.id] ?? 0;
        const receipt = { t: "result-read", key, at: Math.max(previous, at) };
        if (at <= previous) return send(client, receipt);
        updateConversation(key, { resultReadAt: { ...conv.resultReadAt, [user.id]: at } });
        for (const peer of clients) if (peer.user.id === user.id) send(peer, receipt);
        return;
      }

      case "unsub":
        client.subs.delete(key);
        return ack(true);

      case "ch-sub": {
        const channelId = typeof msg.channelId === "string" ? msg.channelId : "";
        if (!channelId || !canAccessBotChannel(user, channelId)) return ack(false, { error: "群组不存在或无权访问" });
        client.channelSubs.add(channelId);
        return ack(true);
      }

      case "ch-unsub": {
        const channelId = typeof msg.channelId === "string" ? msg.channelId : "";
        if (channelId) client.channelSubs.delete(channelId);
        else client.channelSubs.clear();
        return ack(true);
      }

      case "send": {
        const conversation = getConversation(key);
        if (!conversation || conversation.botRole === "channel" || !canSeeKey(user, key)) return ack(false, { error: "会话不存在" });
        const claim = claimMessage(user.id, "conv:" + key, msg.clientMsgId);
        if (claim.duplicate) return ack(true, claim.duplicate);
        pending = claim;
        const reject = (error: string) => {
          claim.cancel();
          ack(false, { error });
        };
        // 异步指令完成后写回失败，保留 accepted 占位，避免重试重复执行。
        const finish = (result: Record<string, unknown> = {}) => {
          try {
            ack(true, claim.complete(result));
          } catch (err) {
            console.error("[web] 消息结果写回失败", err);
            ack(false, { error: "消息已受理，请稍后核对结果" });
          }
        };
        const text = typeof msg.text === "string" ? msg.text : "";
        if (msg.mode === "steer") {
          if (conversation.botRole === "shared" || (Array.isArray(msg.uploads) && msg.uploads.length)) {
            return reject("仅支持私聊纯文本补充");
          }
          if (typeof msg.steerId !== "string" || !msg.steerId) return reject("缺少补充目标");
          void hub.steer(key, text, { channel: "web", channelId: "web", name: user.name }, msg.steerId)
            .then(() => finish(), err => reject(String(err)));
          return;
        }
        const attachments = takeUploads(key, msg.uploads);
        if (!text.trim() && attachments.length === 0) return reject("空消息");
        // Bot 对话只走该 Bot 自己的斜杠快捷指令（不走引擎内置命令）；普通会话继续按 parseCommand 拦截内置命令。
        const isBotConv = !!conversation.botId;
        const command = isBotConv || attachments.length > 0 || msg.skipCommand === true ? null : parseCommand(text);
        if (command && command.kind !== "chat") {
          const allowedAgents = hub.enabledAgents().map((d) => d.id);
          void hub
            .command(key, command, {
              allowedAgents,
              by: "Web 命令",
              approverId: user.id,
              ...(() => {
                const sessionVisible = sessionVisibleTo(user);
                return sessionVisible ? { sessionVisible } : {};
              })(),
              convVisible: (k) => canSeeKey(user, k),
              allowGlobalAlways: isAdmin(user),
              allowFullAccess: isAdmin(user),
            })
            .then((reply) => finish({ reply, info: hub.info(key) }),
              err => reject(err instanceof Error ? err.message : String(err)));
          return;
        }
        const curConv = getConversation(key);
        const isSharedBot = curConv?.botRole === "shared";
        const sendText = isSharedBot && text.trim() ? `【${user.name}】${text}` : text;
        hub.send(
          key,
          { text: sendText, attachments },
          { channel: "web", channelId: "web", name: isSharedBot ? user.name : "Web" },
          undefined,
          { skipCommand: msg.skipCommand === true },
        );
        pending = undefined;
        return finish();
      }

      case "rt": {
        // 实时语音对话：服务器自己和 OpenAI 建 WebRTC，声音在这条 WebSocket 上中转（二进制帧，24kHz 16 位 PCM）。
        // start 等连上了才 ack；stop 挂断
        const conversation = getConversation(key);
        if (!conversation || conversation.botRole === "channel" || !canSeeKey(user, key)) return ack(false, { error: "会话不存在" });
        if (msg.op === "start") {
          endRelay(client, false);
          const rt: NonNullable<Client["rt"]> = { key };
          client.rt = rt;
          client.subs.add(key);
          const opts = {
            ...(typeof msg.voice === "string" && msg.voice ? { voice: msg.voice } : {}),
            ...(typeof msg.language === "string" && msg.language ? { language: msg.language } : {}),
          };
          void (async () => {
            const { relay, offer } = await RealtimeRelay.create();
            if (client.rt !== rt) {
              relay.close();
              throw new Error("已挂断");
            }
            rt.relay = relay;
            rt.startedAt = Date.now();
            relay.onAudio = (pcm) => {
              if (client.ws.readyState === client.ws.OPEN && client.ws.bufferedAmount < MAX_AUDIO_BACKLOG) client.ws.send(pcm, { binary: true });
            };
            relay.onFailed = (reason) => {
              if (client.rt !== rt) return;
              endRelay(client, true);
              send(client, { t: "rt", key, ev: { type: "closed", reason } });
            };
            const answer = await hub.realtimeStart(key, offer, opts);
            if (client.rt !== rt) throw new Error("已挂断");
            await relay.accept(answer);
            ack(true, { rate: RELAY_RATE });
          })().catch((err) => {
            if (client.rt === rt) endRelay(client, true);
            ack(false, { error: err instanceof Error ? err.message : String(err) });
          });
          return;
        }
        const clientStats = clientRtSummary(msg.stats);
        if (clientStats) console.log(`[rt] ${key} 浏览器 ${clientStats}`);
        if (msg.op === "stats") return ack(true);
        if (msg.op === "stop") {
          if (client.rt?.key === key) endRelay(client, false);
          void hub.realtimeStop(key).then(() => ack(true), (err) => ack(false, { error: err instanceof Error ? err.message : String(err) }));
          return;
        }
        return ack(false, { error: "未知操作" });
      }

      case "ix": {
        if (msg.op === "decide-batch") {
          const rawIds = Array.isArray(msg.ids) ? msg.ids.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
          const ids = [...new Set(rawIds)].slice(0, 50);
          const decision = String(msg.decision ?? "") as ApprovalDecision;
          if (ids.length === 0) return ack(false, { error: "缺少待处理的请求" });
          if (decision === "allow-always") return ack(false, { error: "批量授权不支持「总是允许」" });
          const targets = ids.map((rid) => interactions.get(rid));
          const allowed = targets.filter((t): t is Interaction => !!t && canSeeKey(user, t.convKey) && canHandleInteraction(user.id, t));
          if (allowed.length !== ids.length) return ack(false, { error: "包含已失效或无权处理的请求" });
          const settled = interactions.decideBatch(ids, decision, BY, user.id);
          if (settled.length === 0) {
            const firstSettled = interactions.get(ids[0]!)?.settled;
            return ack(false, { error: firstSettled ? `已经处理过了（${firstSettled.by}）` : "请求已失效或不允许批量放行" });
          }
          return ack(true, { count: settled.length });
        }
        const id = String(msg.id ?? "");
        const target = interactions.get(id);
        if (!target || !canSeeKey(user, target.convKey) || !canHandleInteraction(user.id, target)) return ack(false, { error: "请求已失效" });
        let ok = false;
        let error: string | undefined;
        switch (msg.op) {
          case "decide":
            if (msg.decision === "allow-always" && target.spec.kind === "approval" && target.spec.alwaysGlobal && !isAdmin(user)) {
              return ack(false, { error: GLOBAL_ALWAYS_DENIED });
            }
            ok = !!interactions.decide(id, String(msg.decision) as Settlement, BY, user.id);
            break;
          case "select":
            ok = !!interactions.select(id, Number(msg.q), Number(msg.o), msg.v !== false, BY);
            break;
          case "submit": {
            const r = interactions.submit(id, BY);
            ok = !!r && !("missing" in r);
            if (r && "missing" in r) error = "还有问题没选";
            break;
          }
          case "skip":
            ok = !!interactions.skip(id, "已在 Web 跳过，agent 会按合理的默认继续");
            break;
          case "text":
            ok = interactions.answerWithText(id, String(msg.text ?? ""), BY);
            break;
        }
        if (!ok && !error) {
          const settled = interactions.get(id)?.settled;
          error = settled ? `已经处理过了（${settled.by}）` : "请求已失效";
        }
        return ack(ok, error ? { error } : {});
      }
    }
  } catch (err) {
    pending?.cancel();
    ack(false, { error: err instanceof Error ? err.message : String(err) });
  }
}

// ---------- 启动 ----------

let server: http.Server | null = null;
let wss: WebSocketServer | null = null;
let heartbeat: NodeJS.Timeout | null = null;
let cleanup: NodeJS.Timeout | undefined;
function pruneNativeState() {
  pruneIdempotency();
  pruneDeviceSessions();
}
let stopWatchingListen: (() => void) | null = null;
let stopWatchingRemote: (() => void) | null = null;

export async function startWeb(): Promise<void> {
  serverIdentity();
  pruneNativeState();
  const { host, port } = config().web;

  server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://local");
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (!url.pathname.startsWith("/api/")) {
      try {
        serveStatic(req, res, url);
      } catch (err) {
        console.error("[web] 静态文件出错:", err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
      return;
    }
    // 只有已验证的设备凭据可跨源。隔离混带的 Cookie，且不允许跨源写入网页登录态。
    const device = bearerSession(req);
    if (device) delete req.headers.cookie;
    const cookieRoute = ["/api/setup", "/api/login", "/api/logout"].includes(url.pathname);
    if (req.method !== "GET" && !sameOrigin(req) && (!device || cookieRoute)) {
      sendJson(res, 403, { error: "跨站请求被拒绝" });
      return;
    }
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    handleApi(req, res, url).catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error("[web] 接口出错:", err);
      if (!res.headersSent) sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    });
  });

  wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    try {
      const url = new URL(req.url ?? "/", "http://local");
      const device = bearerSession(req);
      const user = ["/ws", "/ws/term", "/ws/desktop"].includes(url.pathname)
        ? device?.user ?? (sameOrigin(req) ? currentUser(req) : undefined) : undefined;
      if (!user || user.botOnly) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      const token = device?.token ?? cookies(req)[COOKIE] ?? "";
      if (url.pathname === "/ws/term") return upgradeTerminal(wss!, req, socket, head, user, token, url);
      if (url.pathname === "/ws/desktop") return upgradeDesktop(wss!, req, socket, head, user, token, url);
      wss!.handleUpgrade(req, socket, head, (ws) => {
        const client: Client = { ws, subs: new Set(), channelSubs: new Set(), alive: true, token, user, visible: false, viewing: null, foreground: false, pushEndpoint: null, seen: Date.now() };
        clients.add(client);
        ws.on("pong", () => (client.alive = true));
        ws.on("message", (data, isBinary) => {
          try {
            // 二进制帧只有一种：语音对话里麦克风的 PCM
            if (isBinary) {
              const chunk = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
              if (chunk.length <= MAX_AUDIO_CHUNK) client.rt?.relay?.pushAudio(chunk);
              return;
            }
            handleClientMessage(client, data.toString());
          } catch (err) {
            console.error("[web] 处理 WebSocket 消息出错:", err);
          }
        });
        ws.on("close", () => {
          clients.delete(client);
          endRelay(client, true);
        });
        ws.on("error", () => {
          clients.delete(client);
          endRelay(client, true);
        });
        // 首次 bootstrap 到连接建立之间也可能有授权发起或结算。只发可见请求的 ID 供页面核对。
        const approvalIds = interactions.listPending()
          .filter((i) => i.spec.kind === "approval" && canSeeKey(user, i.convKey) && canHandleInteraction(user.id, i))
          .map((i) => i.id);
        send(client, { t: "hello", seq: hub.currentSeq(), epoch: EPOCH, version: RUNNING_VERSION, serverIdentity: serverIdentity(), approvalIds });
      });
    } catch (err) {
      console.error("[web] WebSocket 握手出错:", err);
      socket.destroy();
    }
  });
  authEvents.on("revoked", onRevoked);

  // 反代 / 手机网络会悄悄掐掉空闲连接，定期 ping 一下把死连接清掉
  heartbeat = setInterval(() => {
    for (const client of [...clients]) {
      if (!checkClient(client)) continue;
      if (!client.alive) {
        client.ws.terminate();
        clients.delete(client);
        continue;
      }
      client.alive = false;
      client.ws.ping();
    }
    enforceTerminalAccess();
    pingTerminalClients();
    pingDesktopClients();
  }, 30_000);
  heartbeat.unref();
  cleanup = setInterval(() => {
    try { pruneNativeState(); } catch (err) { console.error("[web] 清理过期原生会话失败", err); }
  }, 60 * 60_000);
  cleanup.unref();

  hub.on("event", broadcastEvent);
  hub.on("realtime", broadcastRealtime);
  hub.on("project-deleted", broadcastProjectDeleted);
  hub.on("event", pushEvent);
  interactions.on("created", broadcastInteraction);
  interactions.on("created", pushInteraction);
  interactions.on("updated", broadcastInteraction);
  interactions.on("settled", broadcastInteraction);
  interactions.on("settled", onApprovalSettledNotice);
  const broadcastBots = (users: string[], botId?: string) => {
    const set = new Set(users);
    for (const client of clients) if (set.has(client.user.id)) send(client, { t: "bots", ...(botId ? { botId } : {}) });
  };
  const broadcastBotTriggers = (botId: string) => broadcastBots(botMemberUserIds(botId), botId);
  const broadcastSessionAllows = (convKey: string) => {
    const channelId = convKey.startsWith("ch:") && convKey.split(":")[1];
    if (channelId) broadcastChannels(channelUserIds(channelId), channelId);
    else hub.emitEvent(convKey, { type: "meta" });
  };
  botEvents.on("changed", broadcastBots);
  const broadcastChannels = (users: string[], channelId?: string) => {
    const set = new Set(users);
    for (const client of clients) if (set.has(client.user.id)) send(client, { t: "channels", ...(channelId ? { channelId } : {}) });
  };
  const broadcastChannelMsg = (channelId: string, message: BotChannelMessage) => {
    const allowed = new Set(channelUserIds(channelId));
    for (const client of clients) {
      if (!allowed.has(client.user.id)) continue;
      if (client.channelSubs.has(channelId)) send(client, { t: "ch-msg", channelId, message });
      else send(client, { t: "channels", channelId });
    }
  };
  const broadcastChannelDelta = (channelId: string, messageId: string, botId: string, delta: string, topicId?: string) => {
    const allowed = new Set(channelUserIds(channelId));
    for (const client of clients) {
      if (allowed.has(client.user.id) && client.channelSubs.has(channelId)) {
        send(client, { t: "ch-delta", channelId, messageId, botId, delta, ...(topicId ? { topicId } : {}) });
      }
    }
  };
  const broadcastChannelStep = (channelId: string, messageId: string, botId: string, kind: string, text: string, topicId?: string) => {
    const allowed = new Set(channelUserIds(channelId));
    for (const client of clients) {
      if (allowed.has(client.user.id) && client.channelSubs.has(channelId)) {
        send(client, { t: "ch-step", channelId, messageId, botId, kind, text, ...(topicId ? { topicId } : {}) });
      }
    }
  };
  const broadcastSchedule = (channelId: string) => {
    const allowed = new Set(channelUserIds(channelId));
    const schedule = channelSchedule(channelId);
    const delegations = channelDelegations(channelId);
    for (const client of clients) {
      if (!allowed.has(client.user.id)) continue;
      if (client.channelSubs.has(channelId)) {
        send(client, { t: "ch-schedule", channelId, schedule, delegations });
      } else if (schedule.length === 0) {
        // 群组所有在途/排队任务清零时，也通知未停留在当前群组的客户端刷新侧栏状态，防止 loading 卡住
        send(client, { t: "channels", channelId });
      }
    }
  };
  const onChannelAlert = (_channelId: string, payload: { title: string; body: string; tag: string; convKey: string }) => {
    deliverNotice(payload.convKey, { title: payload.title, body: payload.body, tag: payload.tag });
  };
  const broadcastChannelTask = (channelId: string, task: BotChannelTask) => {
    const allowed = new Set(channelUserIds(channelId));
    for (const client of clients) {
      if (allowed.has(client.user.id) && client.channelSubs.has(channelId)) {
        send(client, { t: "ch-task", channelId, task });
      }
    }
  };
  const broadcastChannelInteraction = (channelId: string, interaction: unknown) => {
    const allowed = new Set(channelUserIds(channelId));
    for (const client of clients) {
      if (!allowed.has(client.user.id)) continue;
      if (!canHandleInteraction(client.user.id, interaction as Interaction)) continue;
      if (client.channelSubs.has(channelId)) send(client, { t: "ch-ix", channelId, interaction });
      else send(client, { t: "channels", channelId });
    }
  };
  const broadcastChannelMsgDeleted = (channelId: string, messageId: string) => {
    const allowed = new Set(channelUserIds(channelId));
    for (const client of clients) {
      if (allowed.has(client.user.id) && client.channelSubs.has(channelId)) {
        send(client, { t: "ch-msg-del", channelId, messageId });
      }
    }
  };
  botChannelEvents.on("changed", broadcastChannels);
  botChannelEvents.on("message", broadcastChannelMsg);
  botChannelEvents.on("delta", broadcastChannelDelta);
  botChannelEvents.on("step", broadcastChannelStep);
  botChannelEvents.on("schedule", broadcastSchedule);
  botChannelEvents.on("alert", onChannelAlert);
  botChannelEvents.on("task", broadcastChannelTask);
  botChannelEvents.on("interaction", broadcastChannelInteraction);
  botChannelEvents.on("messageDeleted", broadcastChannelMsgDeleted);
  triggerEvents.on("changed", broadcastBotTriggers);
  requestEvents.on("changed", broadcastBotTriggers);
  activityEvents.on("changed", broadcastBotTriggers);
  approvalPolicyEvents.on("changed", broadcastSessionAllows);
  registerBotNotifiers({
    web: async (userId, payload) => {
      const target = resolveNoticeTarget(payload.key);
      let delivered = false;
      for (const client of clients) {
        if (client.user.id === userId) {
          send(client, { t: "notice", key: target.key, title: payload.title, body: payload.body, tag: payload.tag });
          delivered = true;
        }
      }
      if (hasSubscriptions()) {
        const legacy = legacyOwnerId();
        const pushed = await pushToAll(
          { title: payload.title, body: payload.body, tag: payload.tag, url: target.url },
          (owner) => (owner ?? legacy) === userId,
          (endpoint, owner) => !foregroundDevice(endpoint, owner ?? legacy, target.key),
        );
        if (pushed) delivered = true;
      }
      return delivered;
    },
  });
  (stopWeb as unknown as { _offBots?: () => void })._offBots = () => {
    botEvents.off("changed", broadcastBots);
    botChannelEvents.off("changed", broadcastChannels);
    botChannelEvents.off("message", broadcastChannelMsg);
    botChannelEvents.off("delta", broadcastChannelDelta);
    botChannelEvents.off("step", broadcastChannelStep);
    botChannelEvents.off("schedule", broadcastSchedule);
    botChannelEvents.off("alert", onChannelAlert);
    botChannelEvents.off("task", broadcastChannelTask);
    botChannelEvents.off("interaction", broadcastChannelInteraction);
    botChannelEvents.off("messageDeleted", broadcastChannelMsgDeleted);
    triggerEvents.off("changed", broadcastBotTriggers);
    requestEvents.off("changed", broadcastBotTriggers);
    activityEvents.off("changed", broadcastBotTriggers);
    approvalPolicyEvents.off("changed", broadcastSessionAllows);
    registerBotNotifiers({ web: null });
  };
  taskEvents.on("changed", broadcastTasks);
  skillEvents.on("changed", broadcastSkills);
  expertEvents.on("changed", broadcastExperts);
  terminalEvents.on("changed", broadcastTerminals);
  userEvents.on("changed", broadcastUsersChanged);
  // 微信发不出去的提醒：微信会话平时不走推送（微信自己会响），只有这时才推
  weixinEvents.on("undelivered", onWeixinUndelivered);
  watchTerminalAccess();
  // 设置里关了远程桌面 / 换了桌面来源：连着的断开，自己起的 x11vnc 停掉（下次连时按新设置起）
  stopWatchingRemote = onConfigChange((next, prev) => {
    if (JSON.stringify(next.remote) === JSON.stringify(prev.remote)) return;
    const r = next.remote;
    const p = prev.remote;
    if (!r.desktop || r.desktopSource !== p.desktopSource || r.display !== p.display) {
      closeDesktopClients();
      stopDesktop();
    }
    recheckDesktopClients();
    broadcastUsersChanged();
  });

  await listen(server, host, port);
  ready(host, port);
  // 配置文件被手改了地址 / 端口：跟着换（设置页保存时已经先换好了，这里会直接跳过）
  stopWatchingListen = onConfigChange((next) => {
    const now = listening();
    if (!now || (now.host === next.web.host && now.port === next.web.port)) return;
    rebind(next.web.host, next.web.port).catch((err) => console.error("[web] 换监听地址失败:", err instanceof Error ? err.message : err));
  });
}

function ready(host: string, port: number): void {
  console.log(`[web] 已监听 http://${host}:${port}`);
  const token = ensureSetupToken();
  if (token) {
    console.log("=".repeat(56));
    console.log(`[web] 还没有设置登录密码。打开页面后输入设置码：${token}`);
    console.log("=".repeat(56));
  }
}

function onRevoked(): void {
  for (const client of [...clients]) checkClient(client);
  recheckTerminalClients();
  recheckDesktopClients();
}

export async function stopWeb(): Promise<void> {
  closeMemoRooms();
  authEvents.off("revoked", onRevoked);
  hub.off("event", broadcastEvent);
  hub.off("realtime", broadcastRealtime);
  hub.off("project-deleted", broadcastProjectDeleted);
  hub.off("event", pushEvent);
  interactions.off("created", broadcastInteraction);
  interactions.off("created", pushInteraction);
  interactions.off("updated", broadcastInteraction);
  interactions.off("settled", broadcastInteraction);
  interactions.off("settled", onApprovalSettledNotice);
  for (const timer of approvalNoticeTimers.values()) clearTimeout(timer);
  approvalNoticeTimers.clear();
  (stopWeb as unknown as { _offBots?: () => void })._offBots?.();
  taskEvents.off("changed", broadcastTasks);
  skillEvents.off("changed", broadcastSkills);
  expertEvents.off("changed", broadcastExperts);
  terminalEvents.off("changed", broadcastTerminals);
  userEvents.off("changed", broadcastUsersChanged);
  weixinEvents.off("undelivered", onWeixinUndelivered);
  stopWatchingRemote?.();
  stopWatchingRemote = null;
  closeTerminalClients();
  killAllTerminals();
  closeDesktopClients();
  stopDesktop();
  if (heartbeat) clearInterval(heartbeat);
  clearInterval(cleanup);
  for (const client of clients) client.ws.close(1001, "服务重启");
  clients.clear();
  wss?.close();
  stopWatchingListen?.();
  stopWatchingListen = null;
  await closeHttp();
}

async function closeHttp(): Promise<void> {
  closeListener();
  // http.Server 自己没有 listen（连接是 listen.ts 交过来的），close 只为断开还连着的
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server?.closeAllConnections();
  server = null;
}
