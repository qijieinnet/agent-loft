// 每台服务器的运行时：独立的 session 分区、常驻的页面视图、在线状态、额度、待处理。
//
// 页面就是服务器自己的 Web 界面，原样加载。每台服务器一个 persist 分区，cookie、
// localStorage、Service Worker 互不相干，同时登录多台不会串。切到别的服务器时视图只是
// 从窗口上摘下来，不销毁：WebSocket 一直连着，通知照样能收到。
//
// 服务器前面可能挡着 Cloudflare Access 之类的登录网关（邮箱验证码、Google / GitHub 登录）：
//   - 登录流程就在服务器视图里走完，网关写的 cookie 落在这台服务器自己的分区里；
//   - 探测时发现被网关拦下（跳去了登录页）记成 "access" 状态，验证过期时提醒并把页面
//     带到登录页；
//   - 也可以配 Cloudflare 的 Service Token，请求自动带上，完全不用人去验证。
import { net, session, shell, WebContentsView } from "electron";
import { EventEmitter } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { store } from "./store.js";
import { canReadMetrics } from "./metric-selection.js";
import { createPageLoader } from "./page-loader.js";
import { attachLoadErrorHandler, LOCAL_NETWORK_PRIVACY_URL } from "./load-error.js";
import { rewriteEmbedHeaders } from "./cookie-rewrite.js";
import { buildMonitoredServers, normalizeDirectoryPayload, resolveLocalMatch } from "./directory-sync.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE_PRELOAD = path.join(here, "preload-page.cjs");

/** 页面里允许的权限：通知、剪贴板、麦克风（语音输入）、全屏。其余一律拒绝。 */
const ALLOWED_PERMISSIONS = new Set(["notifications", "clipboard-sanitized-write", "clipboard-read", "media", "fullscreen"]);

/** Cloudflare Access 的登录页都在 <团队名>.cloudflareaccess.com 上 */
const CF_LOGIN_HOST = /(^|\.)cloudflareaccess\.com$/i;

/**
 * @typedef {{
 *   status: "unknown" | "online" | "login" | "setup" | "offline" | "access",
 *   error?: string,
 *   access?: { kind: "cloudflare" | "gateway", url: string },
 *   loadFailed?: { code: number, message: string },
 *   connecting?: boolean,
 *   cert?: { fingerprint: string, subject: string, issuer: string, error: string },
 *   instanceId?: string,
 *   quotas?: any[], quotaAt?: number, quotaFullAt?: number, quotaError?: string,
 *   isAdmin?: boolean, metrics?: object, metricsAt?: number, metricsError?: string,
 *   metricsUnsupported?: boolean, metricsForbidden?: boolean,
 *   server?: { at: number, unsupported?: boolean, version?: string, latest?: string | null, updateAvailable?: boolean,
 *              canUpgrade?: boolean, reason?: string, service?: string | null },
 *   upgrading?: boolean,
 *   pending: { id: string, key: string, title: string, conv: string }[],
 *   busy: number,
 *   unread: number,
 *   view?: Electron.WebContentsView,
 * }} Runtime
 */

/**
 * 状态有变化就 emit("change")，主进程据此重画侧栏、菜单栏和 Dock 角标；
 * 原本在线、突然要重新过网关验证时 emit("access-expired", id)，主进程弹通知。
 */
export const servers = new EventEmitter();

/** @type {Map<string, Runtime>} */
const runtimes = new Map();
/** webContents.id → 服务器 id：页面通过 preload 发来的消息靠它认是哪台 */
const viewOwner = new Map();
const configuredSessions = new WeakSet();
const pageLoaders = new WeakMap();

/** 当前主入口 id 与自动合并后的完整监控列表（主入口 + 自动同步的远端服务器） */
let activePrimaryId = null;
/** @type {Array<{ id: string, name: string, icon?: string, url: string, certFingerprint?: string, authDomains?: string[], serviceToken?: { clientId: string, secret: string }, source: "primary" | "directory" | "hub", isPrimary: boolean, remoteId: string | null }>} */
let monitoredList = [];
/** @type {Map<string, any>} */
let monitoredById = new Map();

/** 同步桌面端当前监控的服务器清单（由 main.js 在主入口或目录变化时刷新） */
export function setMonitoredContext({ primaryId = null, syncedDirectory = null } = {}) {
  activePrimaryId = primaryId ?? null;
  const primary = primaryId ? store.server(primaryId) ?? null : null;
  const primaryDirectory = primaryId ? store.directoryCache(primaryId) : null;
  const hubId = store.prefs().directoryHubId;
  const hubServer = hubId ? store.server(hubId) ?? null : null;
  const next = buildMonitoredServers({
    primary,
    primaryDirectory,
    syncedDirectory,
    storedServers: store.servers(),
    hubServer,
  });
  const prevIds = new Set(monitoredList.map((s) => s.id));
  const nextIds = new Set(next.map((s) => s.id));
  monitoredList = next;
  monitoredById = new Map(next.map((s) => [s.id, s]));

  // 清理已从目录中移除的纯目录远端运行时（保留仍存在的持久化服务器）
  for (const id of prevIds) {
    if (!nextIds.has(id) && !store.server(id)) {
      dispose(id);
    }
  }
  return monitoredList;
}

export function monitoredServers() {
  if (monitoredList.length) return monitoredList;
  const stored = store.servers();
  return stored.map((s, i) => ({ ...s, source: i === 0 ? "primary" : "stored", isPrimary: i === 0, remoteId: null }));
}

export function monitoredServer(id) {
  if (!id) return undefined;
  return monitoredById.get(id) ?? store.server(id);
}

/** 查 API / 探活使用的 Electron Session：目录同步远端直接复用主入口的 Session（共享 Web 端登录态，不新建额外分区） */
function apiSessionFor(id) {
  const srv = monitoredServer(id);
  if (srv && !srv.isPrimary && srv.source === "directory" && activePrimaryId && store.server(activePrimaryId)) {
    return sessionFor(activePrimaryId);
  }
  if (store.server(id)) return sessionFor(id);
  if (activePrimaryId && store.server(activePrimaryId)) return sessionFor(activePrimaryId);
  return sessionFor(id);
}

let changeQueued = false;
function changed() {
  if (changeQueued) return;
  changeQueued = true;
  queueMicrotask(() => {
    changeQueued = false;
    servers.emit("change");
  });
}

/** @returns {Runtime} */
export function rt(id) {
  let r = runtimes.get(id);
  if (!r) {
    r = { status: "unknown", pending: [], busy: 0, unread: 0 };
    runtimes.set(id, r);
  }
  return r;
}

const probes = new WeakMap();
const metricsLoading = new WeakMap();

function patch(id, values) {
  const r = rt(id);
  Object.assign(r, values);
  // 登录态或管理员身份失效时，同时作废在途请求，避免旧账号的数据重新出现。
  if ((values.status && values.status !== "online") || values.isAdmin === false) {
    probes.delete(r);
    r.isAdmin = false;
    clearMetrics(r);
  }
  changed();
}

export function ownerOf(webContents) {
  return viewOwner.get(webContents.id);
}

/**
 * 页面经 preload 发来的消息是哪台服务器的。视图在走网关登录流程时会停在第三方页面上
 * （CF 登录页、Google……），那些页面也能摸到 preload 暴露的函数，所以只认服务器自己的
 * 源、主框架发来的。
 * @param {Electron.IpcMainEvent} e
 */
export function pageOwner(e) {
  const id = viewOwner.get(e.sender.id);
  const server = id && store.server(id);
  if (!server || e.senderFrame !== e.sender.mainFrame) return undefined;
  try {
    return new URL(e.senderFrame.url).origin === server.url ? id : undefined;
  } catch {
    return undefined;
  }
}

/** 这个主机是不是登录网关：Cloudflare Access，或者用户在这台服务器上加的登录域名 */
function isAuthHost(id, hostname) {
  if (CF_LOGIN_HOST.test(hostname)) return true;
  const host = hostname.toLowerCase();
  return (monitoredServer(id)?.authDomains ?? []).some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * 去掉 UA 里的「Electron/…」和 App 名：Google 等身份源会拒绝在内嵌浏览器里登录，
 * 认的主要就是这个。剩下的和同版本的 Chrome 一样。
 */
function plainUserAgent(ua) {
  // App 名夹在「(KHTML, like Gecko)」和「Chrome/」之间，按位置去掉，不管它叫什么
  return ua.replace(/\s+Electron\/\S+/, "").replace(/\)\s+[^\s()]+\/\S+\s+(?=Chrome\/)/, ") ");
}

function sameHost(origin, hostname) {
  try {
    return new URL(origin).hostname === hostname;
  } catch {
    return false;
  }
}

/**
 * 每台服务器的 session 分区。信任新证书时会换一代：Chromium 会把「不受信任」的校验结论
 * 缓存在 session 里（重新装校验函数、断开连接都清不掉），只能换一个新分区。
 */
function partitionOf(id) {
  const gen = store.server(id)?.partitionGen ?? 0;
  return gen ? `persist:server-${id}-${gen}` : `persist:server-${id}`;
}

/**
 * 自签证书：用户确认过指纹的就放行；别的交回 Chromium 自己判断（不受信任就失败，
 * 页面加载失败时侧栏会把证书信息给用户看，让他决定要不要信任）。
 */
function installCertVerifier(id, ses) {
  ses.setCertificateVerifyProc((req, callback) => {
    if (req.errorCode !== 0) {
      // 主入口或已配置/已同步的任意远端服务器，只要已信任指纹即放行（兼容融合模式内嵌远端 iframe）
      const all = [...store.servers(), ...monitoredServers()];
      const matched = all.find((s) => sameHost(s.url, req.hostname));
      if (matched) {
        if (matched.certFingerprint && matched.certFingerprint === req.certificate.fingerprint) return callback(0);
        if (matched.id === id) {
          rt(id).cert = {
            fingerprint: req.certificate.fingerprint,
            subject: req.certificate.subjectName,
            issuer: req.certificate.issuerName,
            error: req.verificationResult,
          };
          changed();
        }
      }
    }
    callback(-3);
  });
}

/** 所有已配置或已同步目录授权的服务器 origin（用于跨站嵌入放行与权限校验） */
function allowedRemoteOrigins() {
  const set = new Set();
  for (const s of store.servers()) set.add(s.url);
  for (const s of monitoredServers()) set.add(s.url);
  const hubId = store.prefs().directoryHubId;
  const cached = hubId ? store.directoryCache(hubId) : null;
  for (const item of cached?.list ?? []) {
    if (item?.url) set.add(item.url);
  }
  const primaryCache = activePrimaryId ? store.directoryCache(activePrimaryId) : null;
  for (const item of primaryCache?.list ?? []) {
    if (item?.url) set.add(item.url);
  }
  return set;
}

function sessionFor(id) {
  const ses = session.fromPartition(partitionOf(id));
  if (configuredSessions.has(ses)) return ses;
  configuredSessions.add(ses);
  ses.cookies.on("changed", (_event, cookie) => {
    if (cookie.name !== "aim_session" || !store.server(id) || ses !== session.fromPartition(partitionOf(id))) return;
    const cookieHost = String(cookie.domain ?? "").replace(/^\./, "").toLowerCase();
    const own = store.server(id);
    if (own && sameHost(own.url, cookieHost)) {
      clearQuota(id);
      patch(id, { isAdmin: false });
      void probe(id);
      return;
    }
    // 主入口分区下，用户在融合 Web 界面里登录了某台目录同步远端：同步触发该远端探活与额度刷新
    if (id === activePrimaryId && cookieHost) {
      for (const remote of monitoredServers()) {
        if (remote.id === id || !sameHost(remote.url, cookieHost)) continue;
        clearQuota(remote.id);
        patch(remote.id, { isAdmin: false });
        void probe(remote.id);
      }
    }
  });
  ses.setUserAgent(plainUserAgent(ses.getUserAgent()));

  // Cloudflare Access 的 Service Token：匹配主入口或列表中任意已配 token 的远端服务器
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    try {
      const url = new URL(details.url);
      for (const s of store.servers()) {
        const token = store.serviceToken(s.id);
        if (!token) continue;
        const own = new URL(s.url);
        const wsProto = own.protocol === "https:" ? "wss:" : "ws:";
        if (url.host === own.host && (url.protocol === own.protocol || url.protocol === wsProto)) {
          details.requestHeaders["CF-Access-Client-Id"] = token.clientId;
          details.requestHeaders["CF-Access-Client-Secret"] = token.secret;
          break;
        }
      }
    } catch {
      // 地址解析不了：原样放过
    }
    callback({ requestHeaders: details.requestHeaders });
  });

  // 融合模式与方案 A+ 响应头适配：
  // - 主入口放行授权远端 frame-src（支持主入口与目录同步动态新增的 HTTPS 远端）
  // - 授权远端自动放行本机主入口嵌入（frame-ancestors / X-Frame-Options）+ 跨站 HTTPS Cookie 升级
  ses.webRequest.onHeadersReceived((details, callback) => {
    const own = store.server(id)?.url;
    const patched = rewriteEmbedHeaders(details.url, own, details.responseHeaders, {
      allowedRemoteOrigins: allowedRemoteOrigins(),
      allowDynamicRemoteFrames: true,
    });
    callback(patched ? { responseHeaders: patched } : {});
  });

  installCertVerifier(id, ses);

  const fromKnownServer = (origin) => {
    try {
      const o = new URL(origin).origin;
      return allowedRemoteOrigins().has(o);
    } catch {
      return false;
    }
  };
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(ALLOWED_PERMISSIONS.has(permission) && fromKnownServer(details.requestingUrl));
  });
  ses.setPermissionCheckHandler((wc, permission, origin) => ALLOWED_PERMISSIONS.has(permission) && fromKnownServer(origin));
  return ses;
}

function isEmbedAuthPopup(url) {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && u.searchParams.has("allow-embed");
  } catch {
    return false;
  }
}

export function openLocalNetworkPrivacy() {
  if (process.platform === "darwin") void shell.openExternal(LOCAL_NETWORK_PRIVACY_URL);
}

function openExternal(url) {
  try {
    const { protocol } = new URL(url);
    if (protocol === "http:" || protocol === "https:" || protocol === "mailto:") void shell.openExternal(url);
  } catch {
    // 不是合法地址：不管
  }
}

/** 统一挂载「授权服务器嵌入」弹窗的创建、加载失败兜底页与关闭同步。 */
function installEmbedAuthPopups(wc, id) {
  wc.setWindowOpenHandler(({ url }) => {
    if (isEmbedAuthPopup(url)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 920,
          height: 700,
          title: "授权服务器嵌入",
          webPreferences: {
            session: sessionFor(id),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
          },
        },
      };
    }
    openExternal(url);
    return { action: "deny" };
  });
  wc.on("did-create-window", (child, details) => {
    attachLoadErrorHandler(child.webContents, {
      initialUrl: details?.url ?? "",
      kind: "auth-popup",
      openLocalNetworkSettings: openLocalNetworkPrivacy,
    });
    child.once("closed", () => servers.emit("auth-popup-closed", id));
  });
}

/** 取（必要时创建）服务器的页面视图。视图常驻，切走也不销毁。 */
export function viewFor(id) {
  const r = rt(id);
  if (r.view && !r.view.webContents.isDestroyed()) return r.view;
  const server = store.server(id);
  if (!server) throw new Error("服务器不存在");

  const view = new WebContentsView({
    webPreferences: {
      session: sessionFor(id),
      preload: PAGE_PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // 不在前台的服务器也要保持 WebSocket 和计时器，否则通知会晚到
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  const wc = view.webContents;
  r.view = view;
  viewOwner.set(wc.id, id);

  // 平时只在本服务器的源里导航，外链交给系统浏览器。
  // 例外是登录网关：跳到网关之后就进入「登录流程」，网关再转去的身份源（Google、GitHub、
  // 公司 SSO……）事先不知道是哪些，所以流程中的 https 导航都放行，回到本服务器就结束。
  const ownOrigin = (url) => {
    try {
      return new URL(url).origin === store.server(id)?.url;
    } catch {
      return false;
    }
  };
  let inAuthFlow = false;
  const allowed = (url) => {
    if (ownOrigin(url)) return true;
    try {
      const u = new URL(url);
      if (u.protocol !== "https:") return false;
      return inAuthFlow || isAuthHost(id, u.hostname);
    } catch {
      return false;
    }
  };
  installEmbedAuthPopups(wc, id);
  wc.on("will-navigate", (e, url) => {
    if (allowed(url)) return;
    e.preventDefault();
    openExternal(url);
  });
  // 服务端重定向（网关把人送去登录页、登录页再送回来）不触发 will-navigate，在这里拦
  wc.on("will-redirect", (e, url, _inPlace, isMainFrame) => {
    if (!isMainFrame || allowed(url)) return;
    e.preventDefault();
    openExternal(url);
  });
  wc.on("did-navigate", (_e, url) => {
    if (ownOrigin(url)) {
      // 从网关登录回来了：重新看一下状态
      if (inAuthFlow) {
        inAuthFlow = false;
        void probe(id);
      }
      return;
    }
    try {
      if (isAuthHost(id, new URL(url).hostname) || inAuthFlow) {
        inAuthFlow = true;
        const kind = CF_LOGIN_HOST.test(new URL(url).hostname) ? "cloudflare" : "gateway";
        if (rt(id).status !== "access") {
          clearQuota(id);
          patch(id, { status: "access", access: { kind, url } });
        }
      }
    } catch {
      // 不管
    }
  });
  const loader = createPageLoader(wc, {
    url: `${server.url}/`,
    canRetry: (url) => !r.cert && ownOrigin(url),
    onConnecting: () => patch(id, { connecting: true, status: "unknown", loadFailed: undefined, error: undefined }),
    onFailure: (loadFailed) => patch(id, { connecting: false, loadFailed, status: "offline", error: loadFailed.message }),
    onLoaded: () => {
      patch(id, { connecting: false, loadFailed: undefined });
      void probe(id);
    },
  });
  pageLoaders.set(wc, loader);
  wc.on("render-process-gone", (_e, details) => {
    if (details.reason !== "clean-exit") setTimeout(() => !wc.isDestroyed() && wc.reload(), 1000);
  });
  wc.once("destroyed", () => viewOwner.delete(wc.id));

  loader.start();
  return view;
}

/** 为 ⌘N 新窗口创建独立的页面视图：共享同一服务器的登录 session，各自独立浏览不同会话，关窗即销毁。 */
export function createExtraView(id) {
  const server = store.server(id);
  if (!server) throw new Error("服务器不存在");
  const view = new WebContentsView({
    webPreferences: {
      session: sessionFor(id),
      preload: PAGE_PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  const wc = view.webContents;
  viewOwner.set(wc.id, id);
  const ownOrigin = (url) => {
    try {
      return new URL(url).origin === store.server(id)?.url;
    } catch {
      return false;
    }
  };
  let inAuthFlow = false;
  const allowed = (url) => {
    if (ownOrigin(url)) return true;
    try {
      const u = new URL(url);
      if (u.protocol !== "https:") return false;
      return inAuthFlow || isAuthHost(id, u.hostname);
    } catch {
      return false;
    }
  };
  installEmbedAuthPopups(wc, id);
  wc.on("will-navigate", (e, url) => {
    if (allowed(url)) return;
    e.preventDefault();
    openExternal(url);
  });
  wc.on("will-redirect", (e, url, _inPlace, isMainFrame) => {
    if (!isMainFrame || allowed(url)) return;
    e.preventDefault();
    openExternal(url);
  });
  wc.on("did-navigate", (_e, url) => {
    if (ownOrigin(url)) inAuthFlow = false;
    else {
      try {
        if (isAuthHost(id, new URL(url).hostname)) inAuthFlow = true;
      } catch {
        // 忽略
      }
    }
  });
  wc.once("destroyed", () => viewOwner.delete(wc.id));
  attachLoadErrorHandler(wc, {
    initialUrl: `${server.url}/`,
    kind: "server",
    serverName: server.name,
    openLocalNetworkSettings: openLocalNetworkPrivacy,
  });
  void wc.loadURL(`${server.url}/`).catch(() => {});
  return view;
}

/** 重新加载页面（连接失败后点「重试」、信任证书之后） */
export function reload(id) {
  const r = rt(id);
  const server = store.server(id);
  if (!server) return;
  r.loadFailed = undefined;
  r.cert = undefined;
  changed();
  if (r.view && !r.view.webContents.isDestroyed()) pageLoaders.get(r.view.webContents).start();
  else viewFor(id);
}

/**
 * 刷新页面（双击服务器标签、Cmd+R）：停在当前打开的会话；之前没加载成功、或者跑到别的地址去了，就重新打开首页。
 * 不用缓存：经过 Cloudflare 时 js、css 的 no-cache 可能被改成 max-age（Browser Cache TTL），
 * 普通刷新只重新确认页面本身，服务端升级后会拿到新页面配旧脚本
 */
export function refreshPage(id) {
  const r = rt(id);
  const server = store.server(id);
  if (!server) return;
  const wc = r.view?.webContents;
  if (r.connecting || r.loadFailed || r.cert || !wc || wc.isDestroyed() || !wc.getURL().startsWith(server.url)) return reload(id);
  wc.reloadIgnoringCache();
}

/** 仅销毁页面视图释放渲染进程，保留运行时状态与登录 session 分区 */
export function disposeView(id) {
  const r = runtimes.get(id);
  if (!r?.view) return;
  if (!r.view.webContents.isDestroyed()) r.view.webContents.close();
  r.view = undefined;
}

/** 释放所有非当前主入口的常驻 WebContentsView，避免后台僵尸渲染进程占内存 */
export function pruneNonPrimaryViews(primaryId) {
  for (const [id, r] of runtimes) {
    if (id === primaryId || !r.view) continue;
    disposeView(id);
  }
}

/** 地址改了 / 删除服务器：页面销毁，下次用到时重建 */
export function dispose(id, { clearData = false } = {}) {
  disposeView(id);
  runtimes.delete(id);
  if (clearData) void session.fromPartition(partitionOf(id)).clearData();
  changed();
}

/** 认证设置（登录域名、Service Token）改了：断开旧连接，页面按新设置重新加载 */
export async function applyAuth(id) {
  if (!store.server(id)) return;
  await sessionFor(id).closeAllConnections();
  reload(id);
  void probe(id);
}

/** 把旧分区的 cookie 搬到新分区（证书换了也不用重新登录 agent-loft、重新过网关） */
async function copyCookies(from, to, { crossSiteHttps = false, hostFilter = null } = {}) {
  const existing = crossSiteHttps ? await to.cookies.get({}) : null;
  let copied = 0;
  for (const c of await from.cookies.get({})) {
    const host = c.domain.replace(/^\./, "").toLowerCase();
    if (hostFilter && !hostFilter(host, c)) continue;
    const isHttpsCookie = c.secure || (crossSiteHttps && host !== "127.0.0.1" && host !== "localhost");
    const nextSameSite = crossSiteHttps && isHttpsCookie && c.sameSite !== "strict" ? "no_restriction" : c.sameSite;
    const nextSecure = crossSiteHttps && isHttpsCookie ? true : c.secure;
    if (existing?.some((e) => e.name === c.name && e.domain === c.domain && e.path === c.path && e.value === c.value && e.sameSite === nextSameSite && e.secure === nextSecure)) {
      continue;
    }
    try {
      await to.cookies.set({
        url: `${nextSecure ? "https" : "http"}://${host}${c.path}`,
        name: c.name,
        value: c.value,
        ...(c.hostOnly ? {} : { domain: c.domain }),
        path: c.path,
        secure: nextSecure,
        httpOnly: c.httpOnly,
        sameSite: nextSameSite,
        ...(c.session ? {} : { expirationDate: c.expirationDate }),
      });
      copied++;
    } catch {
      // 个别 cookie 搬不过去：大不了重新登录一次
    }
  }
  return copied;
}

/**
 * 跨分区 Cookie 自动继承：
 * 主入口切到本机（或任意服务器）后，把桌面端其他已登录服务器分区的会话/网关 Cookie（如 aim_session、
 * CF_Authorization）同步到主入口分区，并按 HTTPS 跨站 iframe 规范升级为 SameSite=None; Secure，
 * 避免融合侧栏里的远端服务器全部要求重新过 Cloudflare Access 或重新登录。
 */
export async function inheritRemoteCookies(targetId) {
  if (!targetId || !store.server(targetId)) return 0;
  const targetSes = sessionFor(targetId);
  let total = 0;
  for (const s of store.servers()) {
    if (s.id === targetId) continue;
    let srvHost;
    try {
      srvHost = new URL(s.url).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (srvHost === "127.0.0.1" || srvHost === "localhost") continue;
    const fromSes = sessionFor(s.id);
    const copied = await copyCookies(fromSes, targetSes, {
      crossSiteHttps: true,
      hostFilter: (cookieHost) => srvHost === cookieHost || srvHost.endsWith(`.${cookieHost}`),
    });
    total += copied;
  }
  return total;
}

export async function trustCert(id) {
  const cert = rt(id).cert;
  const server = store.server(id);
  if (!cert || !server) return;
  const old = sessionFor(id);
  store.updateServer(id, { certFingerprint: cert.fingerprint, partitionGen: (server.partitionGen ?? 0) + 1 });
  await copyCookies(old, sessionFor(id));
  // 页面换到新分区上重建，旧分区清掉
  const r = rt(id);
  if (r.view && !r.view.webContents.isDestroyed()) r.view.webContents.close();
  r.view = undefined;
  r.loadFailed = undefined;
  r.cert = undefined;
  void old.clearData();
  viewFor(id);
  changed();
}

// ---------- 状态和额度 ----------

/**
 * 请求服务器的接口。用 net.request 而不是 session.fetch：fetch 跟随重定向后拿不到最终
 * 地址（url 是空的），redirect: "manual" 又直接抛错；这里要的正是「被重定向去了哪」。
 * agent-loft 的 /api/* 从不重定向，所以只要发生重定向，就是被前面的网关拦下了。
 * @returns {Promise<{ redirect?: string, status: number, headers: Record<string, string | string[]>, body?: string }>}
 */
function rawRequest(ses, fullUrl, timeoutMs, { method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const req = net.request({
      url: fullUrl,
      method,
      session: ses,
      useSessionCookies: true,
      redirect: "manual",
      cache: "no-store",
    });
    const timer = setTimeout(() => {
      req.abort();
      reject(new Error("连接超时"));
    }, timeoutMs);
    const done = (fn) => (...args) => {
      clearTimeout(timer);
      fn(...args);
    };
    req.on(
      "redirect",
      done((status, _method, redirectUrl) => {
        req.abort();
        resolve({ redirect: redirectUrl, status, headers: {} });
      }),
    );
    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", done(() => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })));
      res.on("error", done(reject));
    });
    req.on("error", done(reject));
    if (body !== undefined) {
      req.setHeader("Content-Type", "application/json");
      req.end(JSON.stringify(body));
    } else {
      req.end();
    }
  });
}

function apiRequest(id, apiPath, timeoutMs, options = {}) {
  const server = monitoredServer(id);
  if (!server) return Promise.reject(new Error("服务器不存在"));
  return rawRequest(apiSessionFor(id), `${server.url}${apiPath}`, timeoutMs, options);
}

/**
 * 请求是不是被登录网关拦下了：Cloudflare Access 没有（或者过期的）CF_Authorization 时，
 * 把请求重定向到 <团队名>.cloudflareaccess.com 的登录页；有的网关直接回 401 / 403，
 * 带着 cf-access-* 之类的头。
 * @returns {{ kind: "cloudflare" | "gateway", url: string } | null}
 */
function gateOf(id, res) {
  const server = monitoredServer(id);
  if (!server) return null;
  if (res.redirect) {
    let target;
    try {
      target = new URL(res.redirect, server.url);
    } catch {
      return { kind: "gateway", url: `${server.url}/` };
    }
    const cf = CF_LOGIN_HOST.test(target.hostname) || target.pathname.startsWith("/cdn-cgi/access/");
    return { kind: cf ? "cloudflare" : "gateway", url: target.href };
  }
  if ((res.status === 401 || res.status === 403) && Object.keys(res.headers).some((n) => n.toLowerCase().startsWith("cf-access"))) {
    return { kind: "cloudflare", url: `${server.url}/` };
  }
  return null;
}

async function getJson(id, apiPath, timeoutMs, options) {
  const res = await apiRequest(id, apiPath, timeoutMs, options);
  const gate = gateOf(id, res);
  if (gate) return { gate };
  if (res.status === 401) return { unauthorized: true };
  if (res.status < 200 || res.status >= 300) {
    // agent-loft 的错误是 { error: "…" }，把说明带出来
    let message = `HTTP ${res.status}`;
    try {
      message = JSON.parse(res.body ?? "").error || message;
    } catch {
      // 不是 JSON：用状态码
    }
    throw Object.assign(new Error(message), { status: res.status });
  }
  try {
    return { body: JSON.parse(res.body ?? "") };
  } catch {
    throw new Error("返回的不是 agent-loft 的接口（地址填错了，或者被别的页面拦住了）");
  }
}

/**
 * 给主进程调服务器接口用（读 Agent 环境、首次设置密码）。带着这台服务器分区里的登录态。
 * 被网关拦下、没登录都抛错。
 */
export async function callApi(id, apiPath, { method = "GET", body, timeoutMs = 60_000 } = {}) {
  const result = await getJson(id, apiPath, timeoutMs, { method, body });
  if (result.gate) throw new Error("被登录网关拦下了，先在窗口里完成验证");
  if (result.unauthorized) throw new Error("还没登录这台服务器");
  return result.body;
}

/** 服务端版本和能不能升级。老版本的服务端没有这个接口，记成 unsupported */
export async function refreshServerVersion(id, refresh = false) {
  try {
    const v = await callApi(id, `/api/server/version${refresh ? "?refresh=1" : ""}`, { timeoutMs: 45_000 });
    patch(id, { server: { ...v, at: Date.now() } });
  } catch (err) {
    if (err?.status === 404) patch(id, { server: { unsupported: true, at: Date.now() } });
  }
}

/**
 * 让服务端自己升级（npm install -g agent-loft@latest）。跑在系统服务下的会自动重启：
 * 等它重新上线，再刷新版本信息。
 * @returns {Promise<{ from: string, to: string, restarting: boolean }>}
 */
export async function upgradeServer(id) {
  if (rt(id).upgrading) throw new Error("正在升级");
  patch(id, { upgrading: true });
  try {
    const result = await callApi(id, "/api/server/upgrade", { method: "POST", timeoutMs: 11 * 60_000 });
    if (result.restarting) {
      // 进程退出、被 launchd / systemd 拉起来，一般几秒到十几秒
      await new Promise((r) => setTimeout(r, 3000));
      for (let i = 0; i < 40; i++) {
        await probe(id);
        if (rt(id).status === "online") break;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    if (rt(id).metricsUnsupported) patch(id, { metricsUnsupported: false });
    await refreshServerVersion(id, true);
    return result;
  } finally {
    patch(id, { upgrading: false });
  }
}

/** 被网关拦下：记状态。原本在线的，说明验证过期了，提醒一下，并把页面带到登录页。 */
function gated(id, gate) {
  const r = rt(id);
  const wasOnline = r.status === "online";
  clearQuota(id);
  patch(id, { status: "access", access: gate, error: undefined });
  if (!wasOnline) return;
  servers.emit("access-expired", id);
  // 页面还停在服务器上（多半挂着「正在重连」）：重新加载，网关会把它送去登录页
  const wc = r.view?.webContents;
  const server = store.server(id);
  if (wc && !wc.isDestroyed() && server && wc.getURL().startsWith(server.url)) void wc.loadURL(`${server.url}/`);
}

/** 看看服务器在不在、登没登录。只用公开的 /api/me。 */
export async function probe(id) {
  if (!monitoredServer(id)) return;
  const r = rt(id);
  const request = Symbol();
  probes.set(r, request);
  const current = () => runtimes.get(id) === r && probes.get(r) === request;
  try {
    const { body, gate } = await getJson(id, "/api/me", 8000);
    if (!current()) return;
    if (gate) return gated(id, gate);
    const status = body?.authed ? "online" : body?.needsSetup ? "setup" : "login";
    const isAdmin = status === "online" && body?.user?.role === "admin";
    const instanceId = typeof body?.instanceId === "string" && body.instanceId ? body.instanceId : undefined;
    const wasOnline = rt(id).status === "online";
    if (status !== "online" && (rt(id).quotaAt || quotaLoading.has(id))) clearQuota(id);
    patch(id, { status, isAdmin, ...(instanceId ? { instanceId } : {}), error: undefined, access: undefined });
    if (status === "online" && (!wasOnline || !rt(id).quotaAt)) void refreshQuota([id]);
    // 服务端版本：上线时、以及每 6 小时看一次有没有新版
    const info = rt(id).server;
    if (status === "online" && !rt(id).upgrading && (!info || Date.now() - info.at > 6 * 3600_000)) void refreshServerVersion(id);
    // 主入口在线时自动同步其 Web 端配置的服务器目录，供托盘额度、设备监控与用量汇总自动复用
    if (status === "online" && id === activePrimaryId) void syncPrimaryDirectory(id);
  } catch (err) {
    // 页面仍在自动重试时保留「连接中」，避免并行探测抢先显示「连不上」。
    if (!current() || r.connecting) return;
    patch(id, { status: "offline", error: err instanceof Error ? err.message : String(err) });
  }
}

// ---------- 设备资源 ----------

function clearMetrics(r) {
  metricsLoading.delete(r);
  r.metrics = undefined;
  r.metricsAt = undefined;
  r.metricsError = undefined;
  r.metricsUnsupported = false;
  r.metricsForbidden = false;
}

async function fetchMetrics(id) {
  const r = runtimes.get(id);
  if (!r || !monitoredServer(id) || !canReadMetrics(r) || metricsLoading.has(r)) return;
  const request = Symbol();
  metricsLoading.set(r, request);
  const current = () => runtimes.get(id) === r && metricsLoading.get(r) === request;
  try {
    const result = await getJson(id, "/api/system/metrics", 9000);
    if (!current()) return;
    if (result.gate) return gated(id, result.gate);
    if (result.unauthorized) {
      clearQuota(id);
      return patch(id, { status: "login" });
    }
    // 桌面端只显示当前值，不用把历史采样点随每份 IPC 快照传给页面。
    const { cpu, memory, disk, process } = result.body;
    if (!Number.isFinite(cpu?.percent) || !Number.isFinite(memory?.percent)) throw new Error("设备资源数据不完整");
    Object.assign(r, { metrics: { cpu, memory, disk, process }, metricsAt: Date.now(), metricsError: undefined });
    servers.emit("metrics");
  } catch (err) {
    if (!current()) return;
    patch(id, {
      metrics: undefined, metricsAt: undefined,
      metricsUnsupported: err?.status === 404, metricsForbidden: err?.status === 403,
      metricsError: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (current()) metricsLoading.delete(r);
  }
}

export async function refreshMetrics(ids = monitoredServers().map(s => s.id)) {
  await Promise.all(ids.map(fetchMetrics));
}

// ---------- 额度 ----------
//
// 额度由桌面端统一去查，查到后推给各服务器的页面（新版页面在桌面端里不再自己查）。
// 服务端每条额度带着账号标识 account（同一个账号在哪台服务器上都一样）：
//   - 一轮刷新里，同一个 agent + account 只在一台服务器上问，结果分给登着同一个账号的其他几台；
//   - 第一次、以及每隔 FULL_EVERY 对每台做一次全量查询，好发现新启用的 agent、换了的账号；
//   - 没有 account 的（老版本服务端、API key 登录）照旧逐台去问。

/** 服务端对额度缓存 60 秒，这之内再问拿到的还是旧数 */
const SERVER_CACHE = 60_000;
const FULL_EVERY = 30 * 60_000;
const quotaLoading = new Map();

function clearQuota(id) {
  quotaLoading.delete(id);
  patchQuota(id, { quotas: undefined, quotaAt: 0, quotaFullAt: 0, quotaError: undefined });
}

const quotaTimers = new Map();

const accountOf = (q) => (q?.agent && q?.account ? `${q.agent}:${q.account}` : null);

/** 把这台的额度推给它的页面：页面侧栏显示的就是这份 */
function pushQuota(id) {
  const r = rt(id);
  const wc = r.view?.webContents;
  const server = store.server(id);
  if (!wc || wc.isDestroyed() || !server || !wc.getURL().startsWith(server.url + "/")) return;
  wc.send("page:quota-update", { quotas: r.quotas ?? [], at: r.quotaAt ?? 0, error: r.quotaError ?? null });
}

function patchQuota(id, values) {
  patch(id, values);
  pushQuota(id);
}

/** 只换掉 agents 里这几个的额度，其余照旧；顺序不变，新出现的接在后面 */
function mergeAgents(old, fresh, agents) {
  const byAgent = new Map(fresh.map((q) => [q.agent, q]));
  const out = [];
  for (const q of old) {
    if (!agents.includes(q.agent)) out.push(q);
    else if (byAgent.has(q.agent)) {
      out.push(byAgent.get(q.agent));
      byAgent.delete(q.agent);
    }
  }
  return [...out, ...byAgent.values()];
}

/** 刚从 from 查到的额度，分给登着同一个账号的其他服务器 */
function shareQuota(from, fresh, at) {
  const byAccount = new Map(fresh.map((q) => [accountOf(q), q]).filter(([k]) => k));
  if (byAccount.size === 0) return;
  for (const server of monitoredServers()) {
    if (server.id === from) continue;
    const r = rt(server.id);
    if (!r.quotas?.length) continue;
    let hits = 0;
    const quotas = r.quotas.map((q) => {
      const same = byAccount.get(accountOf(q));
      if (!same) return q;
      hits++;
      return same;
    });
    if (!hits) continue;
    // 全部都换成了新的，才算这台「刚更新过」
    patchQuota(server.id, { quotas, ...(hits === quotas.length ? { quotaAt: Math.max(r.quotaAt ?? 0, at), quotaError: undefined } : {}) });
  }
}

/** 查一台的额度。agents 给了就只问这几个 agent，不给就全问；force 表示用户主动触发刷新。 */
async function fetchQuota(id, agents, { force = false } = {}) {
  if (quotaLoading.has(id) || !monitoredServer(id)) return;
  const request = Symbol();
  quotaLoading.set(id, request);
  try {
    const params = new URLSearchParams();
    if (agents) params.set("agent", agents.join(","));
    if (force) params.set("refresh", "1");
    const qs = params.toString();
    const query = qs ? `?${qs}` : "";
    const result = await getJson(id, `/api/quota${query}`, 30_000);
    if (quotaLoading.get(id) !== request || !monitoredServer(id)) return;
    if (result.gate) return gated(id, result.gate);
    if (result.unauthorized) {
      clearQuota(id);
      return patch(id, { status: "login" });
    }
    const fresh = Array.isArray(result.body?.quotas) ? result.body.quotas.slice(0, 20) : [];
    const now = Date.now();
    // 老版本服务端不认 ?agent，会把全部都返回来：当成全量
    // 服务端设置里关了查额度（disabled）：也当成全量，旧的额度清掉
    const full = !agents || !!result.body?.disabled || fresh.some((q) => !agents.includes(q.agent));
    const quotas = full ? fresh : mergeAgents(rt(id).quotas ?? [], fresh, agents);
    patchQuota(id, { quotas, quotaAt: now, quotaError: undefined, ...(full ? { quotaFullAt: now } : {}) });
    shareQuota(id, fresh, now);
  } catch (err) {
    if (quotaLoading.get(id) === request) patchQuota(id, { quotaError: err instanceof Error ? err.message : String(err) });
  } finally {
    if (quotaLoading.get(id) === request) quotaLoading.delete(id);
  }
}

/**
 * 刷新额度。ids 不给就是所有在线的服务器；full 表示这几台都全量问一遍（页面上点了刷新、
 * 刚跑完一轮的那台：就是要它自己的最新数）。
 */
export async function refreshQuota(ids, { full = false, force = false } = {}) {
  const targets = (ids ?? monitoredServers().filter((s) => rt(s.id).status === "online").map((s) => s.id)).filter((id) => monitoredServer(id));
  const now = Date.now();
  const needFull = (id) => full || force || !rt(id).quotas || now - (rt(id).quotaFullAt ?? 0) > FULL_EVERY;
  /** @type {[string, string[] | undefined][]} */
  const plan = [];
  const covered = new Set();
  for (const id of targets.filter(needFull)) {
    plan.push([id, undefined]);
    for (const q of rt(id).quotas ?? []) if (accountOf(q)) covered.add(accountOf(q));
  }
  // 上次出过错的排后面：同一个账号尽量挑能查到的那台
  const rest = targets.filter((id) => !needFull(id)).sort((a, b) => Number(!!rt(a).quotaError) - Number(!!rt(b).quotaError));
  for (const id of rest) {
    const agents = [];
    for (const q of rt(id).quotas) {
      const key = accountOf(q);
      if (key && covered.has(key)) continue;
      if (key) covered.add(key);
      agents.push(q.agent);
    }
    if (agents.length) plan.push([id, agents]);
  }
  await Promise.all(plan.map(([id, agents]) => fetchQuota(id, agents, { force })));
}

/** 跑完一轮：等服务端那 60 秒缓存过期再全量问这台（至少等 10 秒），连着跑完几轮只问一次 */
function quotaAfterTurn(id) {
  const wait = Math.max(10_000, (rt(id).quotaAt ?? 0) + SERVER_CACHE + 1000 - Date.now());
  clearTimeout(quotaTimers.get(id));
  quotaTimers.set(
    id,
    setTimeout(() => {
      quotaTimers.delete(id);
      void refreshQuota([id], { full: true });
    }, wait),
  );
}

/** 页面要额度（刚加载完）：有就直接推，还没有就去查 */
export function pageWantsQuota(id) {
  if (rt(id).quotaAt) pushQuota(id);
  else void refreshQuota([id], { full: true });
}

export function refreshAll({ quota = false, metrics = false, forceQuota = false } = {}) {
  for (const { id } of monitoredServers()) {
    void probe(id).then(() => {
      if (metrics) void refreshMetrics([id]);
    });
  }
  if (quota) void refreshQuota(undefined, { full: forceQuota, force: forceQuota });
}

// ---------- 页面上报 ----------

const MAX_PENDING = 50;
const str = (v, max) => String(v ?? "").slice(0, max);

/** 页面报来的待处理和运行数（只信形状对的部分） */
export function setPageState(id, state) {
  const pending = Array.isArray(state?.pending)
    ? state.pending.slice(0, MAX_PENDING).map((p) => ({ id: str(p?.id, 100), key: str(p?.key, 300), title: str(p?.title, 200), conv: str(p?.conv, 100) }))
    : [];
  const busy = Number.isFinite(state?.busy) ? Math.max(0, Math.min(999, state.busy)) : 0;
  const r = rt(id);
  // 有会话从「运行中」变成空闲：跑完一轮了，额度多半变了
  if (busy < r.busy) quotaAfterTurn(id);
  patch(id, { pending, busy, status: "online" });
}

/** 老版本页面自己查了额度报上来（新版页面在桌面端里不查，等这边推） */
export function setPageQuota(id, quotas) {
  if (!Array.isArray(quotas)) return;
  const now = Date.now();
  const fresh = quotas.slice(0, 20);
  patch(id, { quotas: fresh, quotaAt: now, quotaFullAt: now, quotaError: undefined });
  shareQuota(id, fresh, now);
}

export function addUnread(id) {
  patch(id, { unread: rt(id).unread + 1 });
}

export function clearUnread(id) {
  if (rt(id).unread) patch(id, { unread: 0 });
}

/** 给侧栏和菜单栏面板用的快照（不含视图对象） */
export function publicState(id) {
  const { view: _view, ...rest } = rt(id);
  return rest;
}

// ---------- 方案 A+：中心目录同步与本机进程自证 ----------

/** @type {{ syncing: boolean, primaryId: string | null, status: "idle" | "synced" | "cached" | "login" | "offline", error: string | null, lastAttemptAt: number }} */
const primaryDirSync = { syncing: false, primaryId: null, status: "idle", error: null, lastAttemptAt: 0 };
let primarySyncJob = null;

export function primaryDirectoryRuntime() {
  return { ...primaryDirSync };
}

/**
 * 从主入口拉取其 Web 端配置的服务器目录，持久化缓存并通知主进程更新托盘/监控/用量列表。
 */
export async function syncPrimaryDirectory(primaryId, { force = false } = {}) {
  const primary = primaryId ? store.server(primaryId) : null;
  if (!primary) {
    Object.assign(primaryDirSync, { syncing: false, primaryId: null, status: "idle", error: null });
    return null;
  }
  if (primarySyncJob && primaryDirSync.primaryId === primaryId) return primarySyncJob;
  if (!force && primaryDirSync.primaryId === primaryId && Date.now() - primaryDirSync.lastAttemptAt < 5_000) {
    return store.directoryCache(primaryId);
  }

  const job = (async () => {
    Object.assign(primaryDirSync, { syncing: true, primaryId, error: null, lastAttemptAt: Date.now() });
    try {
      const ses = sessionFor(primaryId);
      const result = await fetchDirectoryFromSession(ses, primary);
      if (result?.dir) {
        const prev = store.directoryCache(primaryId);
        const prevKey = JSON.stringify(prev?.list ?? []);
        const nextKey = JSON.stringify(result.dir.list);
        const saved = store.setDirectoryCache(primaryId, {
          hubUrl: primary.url,
          fetchedAt: Date.now(),
          self: result.dir.self,
          list: result.dir.list,
        });
        Object.assign(primaryDirSync, { syncing: false, status: "synced", error: null });
        servers.emit("primary-directory-change", { primaryId, changed: prevKey !== nextKey });
        changed();
        return saved;
      }
      const hasCache = !!store.directoryCache(primaryId)?.fetchedAt;
      if (result?.unauthorized || result?.gate) {
        Object.assign(primaryDirSync, {
          syncing: false,
          status: hasCache ? "cached" : "login",
          error: result.gate ? "主入口需完成网关验证" : "请先登录主入口以同步服务器",
        });
      }
      changed();
      return store.directoryCache(primaryId);
    } catch (err) {
      const hasCache = !!store.directoryCache(primaryId)?.fetchedAt;
      Object.assign(primaryDirSync, {
        syncing: false,
        status: hasCache ? "cached" : "offline",
        error: err instanceof Error ? err.message : "无法读取主入口目录",
      });
      changed();
      return store.directoryCache(primaryId);
    } finally {
      if (primarySyncJob === job) primarySyncJob = null;
    }
  })();

  primarySyncJob = job;
  return job;
}

/** @type {{ syncing: boolean, hubId: string | null, status: "idle" | "synced" | "cached" | "login" | "offline", error: string | null, lastAttemptAt: number }} */
const dirSync = { syncing: false, hubId: null, status: "idle", error: null, lastAttemptAt: 0 };

export function directorySyncRuntime() {
  return { ...dirSync };
}

async function fetchDirectoryFromSession(ses, hubServer) {
  const res = await rawRequest(ses, `${hubServer.url}/api/servers/directory`, 9000);
  const gate = gateOf(hubServer.id, res);
  if (gate) return { gate };
  if (res.status === 401) return { unauthorized: true };
  if (res.status >= 200 && res.status < 300) {
    const body = JSON.parse(res.body ?? "{}");
    const dir = normalizeDirectoryPayload(body, { hubName: hubServer.name, hubIcon: hubServer.icon });
    if (dir) return { dir };
  }
  // 兼容尚未升级到 v0.2.236 的中心服：降级读取 /api/bootstrap?recent=1 的 servers 字段
  if (res.status === 404) {
    const boot = await rawRequest(ses, `${hubServer.url}/api/bootstrap?recent=1`, 12_000);
    const bootGate = gateOf(hubServer.id, boot);
    if (bootGate) return { gate: bootGate };
    if (boot.status === 401) return { unauthorized: true };
    if (boot.status >= 200 && boot.status < 300) {
      const parsed = JSON.parse(boot.body ?? "{}");
      const raw = parsed?.servers ?? { self: { id: "home", name: hubServer.name, icon: hubServer.icon ?? "" }, list: [] };
      const dir = normalizeDirectoryPayload(raw, { hubName: hubServer.name, hubIcon: hubServer.icon });
      if (dir) return { dir };
    }
    throw new Error(`HTTP ${boot.status}`);
  }
  throw new Error(`HTTP ${res.status}`);
}

/**
 * 通过一次性随机 nonce 向本机服务端申请自证，并发探测目录里的远端地址：
 * 哪个远端地址能命中同一个本机进程内存里的 nonce，即 100% 确定它就是本机。
 */
async function probeLocalMatch(localId, hubId, list, primaryId) {
  if (!localId || !list?.length) return null;
  const localServer = store.server(localId);
  if (!localServer) return null;
  let nonce;
  try {
    const res = await callApi(localId, "/api/server/self-probe", { method: "POST", timeoutMs: 5000 });
    nonce = typeof res?.nonce === "string" ? res.nonce : null;
  } catch {
    return null;
  }
  if (!nonce) return null;
  const ses = sessionFor(primaryId ?? localId);
  const hits = await Promise.all(
    list.map(async (entry) => {
      try {
        const res = await rawRequest(ses, `${entry.url}/api/server/self-probe?nonce=${encodeURIComponent(nonce)}`, 4000);
        if (res.status >= 200 && res.status < 300) {
          const body = JSON.parse(res.body ?? "{}");
          if (body?.match === true) return entry.id;
        }
      } catch {
        // 远端不可达或被登录网关拦下：忽略
      }
      return null;
    }),
  );
  const matched = hits.find(Boolean) ?? null;
  if (matched) store.setDirectoryCache(hubId, { probedLocalMatchId: matched });
  return matched;
}

let syncJob = null;

/**
 * 从中心目录源拉取最新服务器目录并持久化缓存；双 session 自动回退（兼容主窗口内直接登录中心服 iframe）。
 */
export async function syncDirectory(hubId, { primaryId = null, localId = null } = {}) {
  const hubServer = hubId ? store.server(hubId) : null;
  if (!hubServer) {
    Object.assign(dirSync, { syncing: false, hubId: null, status: "idle", error: null });
    changed();
    return null;
  }
  if (syncJob && dirSync.hubId === hubId) return syncJob;

  const job = (async () => {
    Object.assign(dirSync, { syncing: true, hubId, error: null, lastAttemptAt: Date.now() });
    changed();
    try {
      if (primaryId) await inheritRemoteCookies(primaryId);
      const sessions = [sessionFor(hubId)];
      if (primaryId && primaryId !== hubId && store.server(primaryId)) {
        sessions.push(sessionFor(primaryId));
      }
      let result = null;
      let lastErr = null;
      for (const ses of sessions) {
        try {
          const r = await fetchDirectoryFromSession(ses, hubServer);
          result = r;
          if (r.dir) break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (result?.dir) {
        const prev = store.directoryCache(hubId);
        const saved = store.setDirectoryCache(hubId, {
          hubUrl: hubServer.url,
          fetchedAt: Date.now(),
          self: result.dir.self,
          list: result.dir.list,
          probedLocalMatchId: prev?.probedLocalMatchId ?? null,
          manualLocalMatchId: prev?.manualLocalMatchId ?? null,
        });
        // 尚未识别本机对应条目时，自动尝试一次性进程自证探针
        const match = resolveLocalMatch({
          directory: saved,
          localServer: localId ? store.server(localId) : null,
          localInstanceId: localId ? rt(localId).instanceId : null,
          probedMatchId: saved.probedLocalMatchId,
          manualLocalMatchId: saved.manualLocalMatchId,
        });
        if (!match.id && match.source !== "none-manual" && localId && result.dir.list.length) {
          await probeLocalMatch(localId, hubId, result.dir.list, primaryId);
        }
        Object.assign(dirSync, { syncing: false, status: "synced", error: null });
        servers.emit("directory-change");
        changed();
        return store.directoryCache(hubId);
      }
      const hasCache = !!store.directoryCache(hubId)?.fetchedAt;
      if (result?.unauthorized || result?.gate) {
        Object.assign(dirSync, {
          syncing: false,
          status: hasCache ? "cached" : "login",
          error: result.gate ? "中心服需完成网关验证" : "请先登录中心服以同步目录",
        });
      } else {
        Object.assign(dirSync, {
          syncing: false,
          status: hasCache ? "cached" : "offline",
          error: lastErr instanceof Error ? lastErr.message : "无法连接中心服",
        });
      }
      changed();
      return store.directoryCache(hubId);
    } finally {
      if (syncJob === job) syncJob = null;
    }
  })();

  syncJob = job;
  return job;
}
