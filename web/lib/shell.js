import { $app, fill, h, icon } from "./dom.js";
import { api } from "./api.js";
import { closeMenu, showMenu } from "./overlay.js";
import { cancelRelays, forgetRelay, syncRelay } from "./shell-relay.js";
import { createFederation } from "./shell-federation.js";
import { LAST, LAST_STAGE, cachedOwner, clearDirectory, saveDirectory } from "./shell-cache.js";
import { currentPushSub, releaseForeignPushSub } from "./push.js";
import { setHostKeyboardControl } from "./keyboard.js";
import { desktop, desktopFrameless, desktopMac, desktopWebServers, framed, isAdmin, S, ui } from "../state.js";

/** 老版本桌面端（v5 及以前）自己带顶栏切换器，屏蔽 Web 切换器；v6+ 全窗口桌面端由 Web 接管多服务器融合 */
const desktopBlocksWebServers = !!desktop && !desktopWebServers;
const hostMacInset = () => desktopFrameless && desktopMac && !document.documentElement.classList.contains("desktop-fullscreen");

// ---------- 多服务器：左上角切换到别的 agent-loft ----------
//
// 像 Codex 桌面端左上角那样切换。别的服务器的页面原样嵌在 iframe 里，各自登录、各自直连自己的
// 服务端（回复流、终端、远程桌面都不经过这台）；切走时 iframe 只是藏起来，连接一直在。
// 同一份前端两种身份：
//   - 外壳（host）：服务端配了别的服务器（bootstrap 的 servers），这台页面管着一排 iframe；
//   - 被嵌（guest）：自己在外壳的 iframe 里，左上角的切换列表由外壳发过来，点了告诉外壳。
// 两边用 postMessage 说话，只认对方的 origin：外壳只认列表里那台的地址、且是自己那个 iframe 发来的；
// 被嵌的只认 window.parent（服务端的 frame-ancestors 保证了它是允许嵌这台的地址）。
//
// 推送：手机上只有添加到主屏幕的外壳能订阅。外壳把订阅连同签名用的密钥发给各台，各台存到自己的
// 服务端，之后直接推到手机上（服务端 push.ts 的 relay）；点开通知回到外壳，地址里的 srv= 说是哪台。

const NS = "agent-loft";
/** 外壳自己在列表里的 id（和服务端 core/servers.ts 的 SELF_ID 一致） */
export const HOME = "home";
/** 跨服融合模式（和服务端 core/servers.ts 的 ALL_ID 一致） */
export const ALL = "all";

/** 页面加载完了还没报到：多半是被拒绝嵌入、卡在登录网关，或者连不上 */
const READY_WAIT_MS = 4000;
/** 一直没加载完 */
const LOAD_WAIT_MS = 25000;

export const SH = {
  /** "host"：外壳；"guest"：被嵌着；null：没有多服务器 */
  role: null,
  /** [{ id, name, icon, url?, pending, busy, state }]，第一个是外壳自己。state：idle / ready / loading / down */
  servers: [],
  /** 仅有本地目录时不向 iframe 分发任何订阅。 */
  cached: false,
  /** 外壳上正在显示哪台（可以是具体服务器 id，也可以是 ALL 融合模式） */
  current: HOME,
  /** 融合模式下右侧舞台当前显示的服务器 id（HOME 或某台远端服务器） */
  stage: HOME,
  /** 被嵌时：这台在外壳列表里的 id，外壳现在是不是正显示着这台，外壳的地址，是否处于仅舞台模式 */
  self: null,
  active: true,
  stageOnly: false,
  hostOrigin: null,
  /** 要转给各台的推送订阅 { subscription, vapid }（外壳上开了通知才有） */
  push: null,
};

/** 当前是否处于多服务器「全部」融合模式（仅外壳侧） */
export function isAllMode() {
  return SH.role === "host" && SH.current === ALL && SH.servers.length >= 2;
}

/** 被嵌在融合模式的右侧舞台中（隐藏自己的侧栏与审批托盘） */
export function isStageOnly() {
  return SH.role === "guest" && SH.stageOnly;
}

/** 当前右侧主舞台归属哪台服务器（仅外壳侧有意义） */
export function activeStageServer() {
  if (SH.role !== "host") return HOME;
  return SH.current === ALL ? SH.stage : SH.current;
}

/** 当前右侧主舞台对应的服务器元数据（含 id/name/icon） */
export function stageServerInfo() {
  if (SH.role !== "host") return null;
  const id = activeStageServer();
  return SH.servers.find((s) => s.id === id) ?? null;
}

/** 这个页面现在是不是用户眼前那一个：外壳切到了别的服务器、或者被嵌着但没在显示，就不算 */
export function shownHere() {
  if (SH.role === "host") return activeStageServer() === HOME;
  if (SH.role === "guest") return SH.active;
  return true;
}

const emit = (name, detail) => document.dispatchEvent(new CustomEvent(name, { detail }));

// ---------- 左上角的切换按钮 ----------

/** 挂着切换按钮的容器：侧栏顶部、登录页、iframe 还没就绪时的浮动按钮。同名的后挂的顶替先挂的 */
const mounted = new Map();

export function mountSwitcher(name, el) {
  const bootEl = mounted.get("boot");
  if (name !== "boot" && bootEl && !bootEl.isConnected) {
    if (ui.menu?.anchor?.parentElement === bootEl) closeMenu();
    mounted.delete("boot");
  }
  el.classList.add("server-switcher");
  mounted.set(name, el);
  renderSwitcher(el);
  return el;
}

function rerender() {
  for (const [name, el] of mounted) {
    if (name === "boot" && !el.isConnected) {
      if (ui.menu?.anchor?.parentElement === el) closeMenu();
      mounted.delete(name);
      continue;
    }
    renderSwitcher(el);
  }
  // 切换器重绘会更新 hidden；已就绪的 iframe 不能再被加载期间的浮动按钮盖住。
  for (const f of frames.values()) f.pill.hidden = f.ready && !f.booting;
  emit("aim:servers");
}

const currentId = () => (SH.role === "guest" ? SH.self : SH.current);

function renderSwitcher(el) {
  const id = currentId();
  const isAll = id === ALL;
  const cur = isAll ? { id: ALL, name: "全部" } : SH.servers.find((s) => s.id === id);
  const menu = ui.menu?.anchor?.parentElement === el ? ui.menu : null;
  el.hidden = desktopBlocksWebServers || !SH.role || SH.servers.length < 2 || !cur;
  if (el.hidden) {
    if (menu) closeMenu();
    return fill(el);
  }
  // 别的服务器上有等你处理的：在按钮旁标出来，不用点开才知道（全部模式下侧栏已统一展示，不再重复红点）
  const ask = isAll ? 0 : SH.servers.filter((s) => s !== cur).reduce((n, s) => n + (s.pending || 0), 0);
  const btn = h(
    "button",
    { class: `server-switch${isAll ? " is-all" : ""}`, title: "切换服务器", "aria-haspopup": "menu" },
    h("span", { class: "srv-name" }, cur.name),
    h("span", { class: "srv-chev" }, icon("down")),
  );
  btn.onclick = () => {
    if (ui.menu?.anchor === btn) return closeMenu();
    openSwitchMenu(btn);
  };
  fill(el, btn, ask ? h("span", { class: "srv-badge", title: `别的服务器上有 ${ask} 项等你处理` }, ask) : null);
  if (menu) {
    menu.anchor = btn;
    updateSwitchMenu(menu);
  }
}

function openSwitchMenu(btn) {
  const items = [
    {
      class: "srv-item srv-item-all",
      label: [
        h("span", { class: "srv-item-name", "data-server": ALL }, "全部"),
        h("span", { hidden: true }),
      ],
      onclick: () => pickServer(ALL),
    },
    "sep",
    ...SH.servers.map((s) => ({
      class: "srv-item",
      label: [
        h("span", { class: "srv-item-name", "data-server": s.id }, s.name),
        h("span", { hidden: true }),
      ],
      onclick: () => pickServer(s.id),
    })),
  ];
  // 服务器在外壳那台的设置里管：被嵌着的页面里不放入口（那是另一台的设置）
  if (SH.role === "host" && isAdmin()) items.push("sep", { class: "srv-manage", label: "管理服务器…", onclick: () => emit("aim:open-settings", "服务器") });
  showMenu(btn, items);
  ui.menu.anchor = btn;
  updateSwitchMenu(ui.menu);
}

function updateSwitchMenu(menu) {
  const totalPending = SH.servers.reduce((n, s) => n + (s.pending || 0), 0);
  const totalBusy = SH.servers.reduce((n, s) => n + (s.busy || 0), 0);
  for (const name of menu.querySelectorAll(".srv-item-name")) {
    const id = name.dataset.server;
    const row = name.parentElement;
    if (id === ALL) {
      row.setAttribute("aria-current", String(currentId() === ALL));
      name.classList.toggle("shimmer", totalBusy > 0);
      if (totalBusy > 0) row.title = `共 ${totalBusy} 个对话正在运行`;
      else row.removeAttribute("title");
      const status = name.nextElementSibling;
      status.hidden = !totalPending;
      status.className = "srv-badge";
      status.textContent = totalPending || "";
      if (totalPending) status.title = `共 ${totalPending} 项等你处理`;
      else status.removeAttribute("title");
      continue;
    }
    const s = SH.servers.find((server) => server.id === id);
    if (!s) return closeMenu();
    row.setAttribute("aria-current", String(s.id === currentId()));
    if (name.textContent !== s.name) name.textContent = s.name;
    name.classList.toggle("shimmer", !!s.busy);
    if (s.busy) row.title = `${s.busy} 个对话正在运行`;
    else row.removeAttribute("title");
    const status = name.nextElementSibling;
    status.hidden = !s.pending && s.state !== "down";
    status.className = s.pending ? "srv-badge" : "srv-down";
    status.textContent = s.pending || (s.state === "down" ? "没连上" : "");
    if (s.pending) status.title = `${s.pending} 项等你处理`;
    else status.removeAttribute("title");
  }
}

function pickServer(id) {
  if (id === currentId()) return;
  emit("aim:server-leave");
  if (SH.role === "host") switchServer(id);
  else if (SH.role === "guest") toHost({ t: "switch", to: id });
}

// ---------- 外壳 ----------

/** id → { s, wrap, iframe, overlay, pill, ready, loaded, timers, queue, insets } */
const frames = new Map();
/** 已从列表移除、还在等远端退订完成的页面 */
const retiringFrames = new Set();
let cleanupId = 0;
let box = null;
/** 这台自己的待处理、运行数（sidebar.js 报上来） */
let local = { pending: 0, busy: 0 };

const federation = createFederation({
  getServers: () => SH.servers,
  getHomeId: () => HOME,
  getGuestFrame: (id) => frames.get(id),
  canFrame: (url) => canFrame(url),
  getOwnerId: () => S.user?.id || cachedOwner(),
  onChange: () => emit("aim:federation"),
  onServerState: (id, patch) => {
    const s = SH.servers.find((x) => x.id === id);
    if (!s) return;
    if (s.pending === patch.pending && s.busy === patch.busy && s.state === patch.state) return;
    Object.assign(s, patch);
    rerender();
    broadcastServers();
  },
});

export function getFederationState(serverId) {
  return federation.getState(serverId);
}

export function refreshFederation(serverId) {
  return serverId ? federation.refreshServer(serverId, { force: true }) : federation.refreshAll({ force: true });
}

export function warmupFederation() {
  if (isAllMode()) void federation.refreshAll();
}

export function waitForFederationLanding(timeoutMs = 1200) {
  if (!isAllMode()) return Promise.resolve();
  return federation.waitForFresh(timeoutMs);
}

export function loadRemoteDirPage(serverId, dir, limit) {
  return federation.loadDirPage(serverId, dir, limit);
}

export function loadRemoteImPage(serverId, params) {
  return federation.loadImPage(serverId, params);
}

export function searchRemoteServer(serverId, q, expert) {
  return federation.searchRemote(serverId, q, expert);
}

export function fetchRemoteQuota(serverId, opts) {
  return federation.fetchQuota(serverId, opts);
}

export function fetchRemoteMetrics(serverId) {
  return federation.fetchMetrics(serverId);
}

export function settleRemoteInteraction(serverId, id, body) {
  return federation.settleInteraction(serverId, id, body);
}

export function settleRemoteInteractionBatch(serverId, ids, decision) {
  return federation.settleInteractionBatch(serverId, ids, decision);
}

const post = (f, msg) => f.iframe.contentWindow?.postMessage({ ns: NS, ...msg }, f.s.url);

function sendWhenReady(f, msg) {
  if (f.ready) post(f, msg);
  else f.queue.push(msg);
}

const publicServers = () => SH.servers.map(({ id, name, icon: ic, pending, busy, state }) => ({ id, name, icon: ic, pending, busy, state }));

let broadcastQueued = false;
/** 列表、角标变了：告诉各台（它们左上角的切换按钮要跟着变）。连着几次变化只发一次 */
function broadcastServers() {
  if (broadcastQueued) return;
  broadcastQueued = true;
  queueMicrotask(() => {
    broadcastQueued = false;
    const servers = publicServers();
    for (const f of frames.values()) if (f.ready) post(f, { t: "servers", servers });
  });
}

function stateOf(f) {
  return f.ready ? "ready" : f.down ? "down" : "loading";
}

function setFrameState(f) {
  if (f.stale) return;
  f.s.state = stateOf(f);
  f.wrap.classList.toggle("loading", (!f.ready || f.booting) && !f.down && !f.dismissed);
  f.overlay.hidden = !f.down || f.dismissed;
  if (f.down) {
    fill(
      f.overlay,
      h(
        "div",
        { class: "srv-card" },
        h("h3", {}, `${f.s.name} 没有响应`),
        h(
          "ul",
          {},
          h("li", {}, "那台还没允许这台嵌入：点「打开并授权」，在新页面里确认"),
          h("li", {}, "前面有登录网关（比如 Cloudflare Access）：在新页面里先验证一次"),
          h("li", {}, "那台的 agent-loft 版本太旧（要支持多服务器的版本），或者现在连不上"),
        ),
        h(
          "div",
          { class: "row" },
          h("button", { class: "btn primary", onclick: () => openForAuth(f.s) }, "打开并授权"),
          h("button", { class: "btn", onclick: () => reloadFrame(f) }, "重试"),
          h("button", { class: "btn ghost", onclick: () => ((f.dismissed = true), setFrameState(f)) }, "关掉提示"),
        ),
      ),
    );
  }
  rerender();
  broadcastServers();
}

/** 在新标签页打开那台，带上 allow-embed：那边的管理员确认后就允许这台嵌入，再通知这边重新加载 */
export function openForAuth(s) {
  window.open(`${s.url}/?allow-embed=${encodeURIComponent(location.origin)}`, "_blank");
}

function waitReady(f, ms) {
  clearTimeout(f.timer);
  f.timer = setTimeout(() => {
    if (f.ready) return;
    f.down = true;
    setFrameState(f);
  }, ms);
}

/**
 * 页面加载时 CSP 的 frame-src 里有哪些地址（服务端按当时的列表出的）。之后新加的，
 * 要刷新页面拿到新的 CSP 才嵌得进来
 */
let frameable = null;
export const canFrame = (url) => !!frameable?.has(url);

function createFrame(s) {
  if (!canFrame(s.url)) {
    const f = { s, iframe: h("iframe", { title: s.name }), ready: false, down: true, dismissed: false, queue: [], timer: 0, stale: true };
    f.overlay = h(
      "div",
      { class: "srv-overlay" },
      h("div", { class: "srv-card" }, h("h3", {}, `${s.name} 是刚加的`), h("p", {}, "刷新一下页面才能打开它。"), h("div", { class: "row" }, h("button", { class: "btn primary", onclick: () => location.reload() }, "刷新页面"))),
    );
    f.pill = mountSwitcher(`pill:${s.id}`, h("div", { class: "srv-pill" }));
    f.wrap = h("div", { class: "server-frame" }, f.overlay, f.pill);
    frames.set(s.id, f);
    box.append(f.wrap);
    s.state = "down";
    return f;
  }
  const iframe = h("iframe", {
    src: `${s.url}/`,
    title: s.name,
    // 语音输入、复制粘贴、远程桌面全屏
    allow: "microphone; clipboard-read; clipboard-write; fullscreen; autoplay; screen-wake-lock",
    allowfullscreen: true,
  });
  const f = { s, iframe, ready: false, down: false, dismissed: false, queue: [], timer: 0 };
  f.overlay = h("div", { class: "srv-overlay" });
  f.pill = mountSwitcher(`pill:${s.id}`, h("div", { class: "srv-pill" }));
  f.wrap = h("div", { class: "server-frame" }, iframe, f.overlay, f.pill);
  iframe.addEventListener("load", () => {
    // 页面加载完还没报到：等一小会儿，还没有就提示
    if (!f.ready) waitReady(f, READY_WAIT_MS);
  });
  waitReady(f, LOAD_WAIT_MS);
  frames.set(s.id, f);
  box.append(f.wrap);
  setFrameState(f);
  return f;
}

function reloadFrame(f) {
  f.ready = false;
  f.down = false;
  f.dismissed = false;
  f.iframe.src = `${f.s.url}/`;
  waitReady(f, LOAD_WAIT_MS);
  setFrameState(f);
}

function dropFrame(f) {
  clearTimeout(f.timer);
  mounted.delete(`pill:${f.s.id}`);
  frames.delete(f.s.id);
  f.wrap.hidden = true;
  if (!f.ready || !SH.push) {
    f.wrap.remove();
    return Promise.resolve();
  }
  // postMessage 是异步的，等远端完成退订再销毁页面；超时也要回收失联的 iframe。
  retiringFrames.add(f);
  return new Promise((resolve) => {
    f.cleanupId = ++cleanupId;
    f.finishCleanup = () => {
      clearTimeout(f.timer);
      retiringFrames.delete(f);
      f.wrap.remove();
      resolve();
    };
    f.timer = setTimeout(f.finishCleanup, 8000);
    post(f, { t: "push-off", endpoint: SH.push.subscription.endpoint, request: f.cleanupId });
  });
}

/** 安全区（刘海、底部横条）：iframe 里拿到的多半是 0，由外壳在外面垫上差额 */
function safeInsets() {
  const probe = h("div", {
    style: {
      position: "fixed",
      visibility: "hidden",
      pointerEvents: "none",
      paddingTop: "env(safe-area-inset-top)",
      paddingRight: "env(safe-area-inset-right)",
      paddingBottom: "env(safe-area-inset-bottom)",
      paddingLeft: "env(safe-area-inset-left)",
    },
  });
  document.body.append(probe);
  const cs = getComputedStyle(probe);
  const out = { top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0, bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0 };
  probe.remove();
  return out;
}

function padFrame(f) {
  const mine = safeInsets();
  const theirs = f.insets ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const allDesktop = SH.current === ALL && innerWidth > 768;
  const gapPx = (k) => (k === "left" && allDesktop ? 0 : Math.max(0, mine[k] - (theirs[k] || 0)));
  const bottomPx = gapPx("bottom");
  f.wrap.style.paddingTop = `${gapPx("top")}px`;
  f.wrap.style.paddingRight = `${gapPx("right")}px`;
  f.wrap.style.paddingLeft = `${gapPx("left")}px`;
  // 键盘弹起时由外壳 .server-frames 统一避让，底部安全区必须随 --kb-inset 归零，避免输入框下方多出 34px 空白
  f.wrap.style.paddingBottom = bottomPx ? `max(0px, ${bottomPx}px - var(--kb-inset, 0px))` : "0px";
}
addEventListener("resize", () => {
  for (const f of frames.values()) padFrame(f);
});
document.addEventListener("aim:kb", (e) => {
  if (SH.role !== "host") return;
  const open = !!e.detail?.open;
  for (const f of frames.values()) {
    if (f.ready) post(f, { t: "kb", hostKb: true, open });
  }
});

// 未访问过的机台不加载工作台。切走后保留已经打开的页面、终端和输入框。
function ensureFrame(id) {
  const s = SH.servers.find(server => server.id === id);
  if (s && id !== HOME && id !== ALL && !frames.has(id)) createFrame(s);
  return frames.get(id);
}

function setHostStageInert(inert) {
  if (ui.layout) {
    for (const child of ui.layout.children) {
      if (child === ui.sidebar || child.classList.contains("scrim") || child.classList.contains("approval-tray")) continue;
      child.inert = inert;
    }
  } else if (ui.main) {
    ui.main.inert = inert;
  }
}

function flushDesktopDragRegions() {
  if (desktop) void document.documentElement.offsetHeight;
}

function showCurrent() {
  const allMode = SH.role === "host" && SH.current === ALL && SH.servers.length >= 2;
  const stage = allMode ? SH.stage : SH.current;
  const remoteStage = SH.role === "host" && stage !== HOME;
  S.shellRemote = remoteStage;
  document.documentElement.classList.toggle("shell-remote", remoteStage);
  document.documentElement.classList.toggle("shell-all", allMode);
  document.documentElement.classList.toggle("shell-all-remote", allMode && remoteStage);
  if (!box) {
    $app.inert = false;
    setHostStageInert(false);
    flushDesktopDragRegions();
    return;
  }
  // 切离本机时清掉旧会话地址，尚未消费的通知由 applyLanding 转交目标机台。
  const clearHash = remoteStage && location.hash && !new URLSearchParams(location.search).has("srv");
  history.replaceState({ ...history.state, loftServer: SH.current, loftStage: stage }, "",
    clearHash ? location.pathname + location.search : location.href);
  box.hidden = !remoteStage;
  for (const [id, f] of frames) f.wrap.classList.toggle("on", id === stage);
  // 单服模式切到远端时整页 inert；融合模式保留外壳侧栏与审批托盘可交互，仅把底层本机主舞台设 inert
  $app.inert = remoteStage && !allMode;
  setHostStageInert(remoteStage && allMode);
  // 同步刷新一次布局，强制 Electron / Blink 立即重新上报 DraggableRegionsChanged（避免旧顶栏 drag 残留）
  flushDesktopDragRegions();
}

function notifyFramesActive() {
  const stage = activeStageServer();
  const stageOnly = isAllMode();
  const macInset = hostMacInset();
  for (const f of frames.values()) {
    if (f.ready) post(f, { t: "active", current: stage, stageOnly, macInset });
  }
}

if (desktopFrameless && desktopMac) {
  document.addEventListener("aim:desktop-fullscreen", () => {
    if (SH.role === "host") notifyFramesActive();
  });
}

// 缓存目录可能过期。只重试未命中的启动目标，期间的主动切换优先。
let pendingLanding = null;
/** 记录每次服务器/舞台切换的序号，用于识别冷启动竞速期间用户是否已主动切换 */
let navSeq = 0;

export function shellNavSeq() {
  return navSeq;
}

/** 外壳上切到哪台（或切到 ALL 融合模式） */
export function switchServer(id) {
  if (SH.role !== "host") return;
  if (id !== ALL && !SH.servers.some((s) => s.id === id)) return;
  navSeq++;
  pendingLanding = null;
  closeMenu();
  const prev = SH.current;
  if (id === ALL) {
    if (prev !== ALL) {
      // 切进全部模式时保留当前右侧正在看的服务器，避免画面跳走
      SH.stage = SH.servers.some((s) => s.id === prev) ? prev : HOME;
    }
  } else {
    SH.stage = id;
    ensureFrame(id);
  }
  // 冷启动时 applyShellInfo 已经选中通知对应的机台，仍要记住这次选择。
  localStorage.setItem(LAST, id);
  localStorage.setItem(LAST_STAGE, SH.stage);
  if (id !== prev) {
    SH.current = id;
    showCurrent();
    federation.setActive(isAllMode());
    notifyFramesActive();
    emit("aim:shell-active");
    rerender();
  }
  const f = frames.get(activeStageServer());
  if (f) {
    padFrame(f);
    f.iframe.focus();
  }
}

/** 融合模式下切换右侧舞台到指定服务器，并可选打开目标会话/群组/视图 */
export function switchStage(serverId, target = null) {
  if (SH.role !== "host" || !SH.servers.some((s) => s.id === serverId)) return;
  if (!isAllMode()) {
    switchServer(serverId);
    if (target) {
      if (serverId === HOME) emit("aim:shell-open-target", target);
      else {
        const f = frames.get(serverId);
        if (f) sendWhenReady(f, { t: "open-target", target });
      }
    }
    return;
  }
  const changed = SH.stage !== serverId;
  navSeq++;
  pendingLanding = null;
  SH.stage = serverId;
  localStorage.setItem(LAST_STAGE, serverId);
  const f = serverId === HOME ? null : ensureFrame(serverId);
  if (changed) {
    showCurrent();
    notifyFramesActive();
    emit("aim:shell-active");
    rerender();
  }
  if (serverId === HOME) {
    if (target) emit("aim:shell-open-target", target);
  } else if (f) {
    padFrame(f);
    if (target) sendWhenReady(f, { t: "open-target", target });
    f.iframe.focus();
  }
}

/**
 * 点了别的服务器的通知：切过去，让那台打开那条对话。srv 不认识（列表里删掉了）返回 false，
 * 留在这台；若已在「全部」融合模式，则保持融合模式仅切换右侧舞台。
 */
export function routeToServer(srv, key) {
  if (SH.role !== "host" || !srv || srv === HOME) return false;
  if (!SH.servers.some((s) => s.id === srv)) return false;
  if (isAllMode()) {
    switchStage(srv, key ? { kind: "open", key } : null);
    return true;
  }
  switchServer(srv);
  const f = frames.get(srv);
  if (!f) return false;
  if (key) sendWhenReady(f, { t: "open", key });
  return true;
}

/** 按服务器 URL 定位并打开目标会话（供桌面端托盘点击远端服务器时跳转到 Web 对应实例） */
export function routeToServerByUrl(url, key) {
  if (SH.role !== "host" || !url) return false;
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return false;
  }
  if (origin === location.origin) {
    if (isAllMode()) switchStage(HOME, key ? { kind: "open", key } : null);
    else switchServer(HOME);
    return true;
  }
  const match = SH.servers.find((s) => s.id !== HOME && s.url === origin);
  return match ? routeToServer(match.id, key) : false;
}

let baseShellInfo = null;
let desktopOverride = null;

/** 合并桌面端同步目录与本机服务端自配目录（同步目录优先，以 URL 与 ID 去重） */
export function mergeShellInfo(base, override) {
  if (!override?.list?.length) return base ?? null;
  if (!base?.list?.length) return override;
  const list = [...override.list];
  const seenUrls = new Set(list.map((s) => s.url));
  const seenIds = new Set([HOME, ALL, ...list.map((s) => s.id)]);
  for (const s of base.list) {
    if (!s?.url || seenUrls.has(s.url) || seenIds.has(s.id)) continue;
    seenUrls.add(s.url);
    seenIds.add(s.id);
    list.push(s);
  }
  return { self: override.self, list };
}

/** 桌面端推送方案 A+ 同步目录（或传 null 关闭并回退本机自配列表） */
export function applyDesktopShellInfo(override, want) {
  desktopOverride = desktopWebServers && override?.list?.length ? override : null;
  if (S.user) applyShellInfo(baseShellInfo, want, false);
}

/**
 * 服务端给的列表（bootstrap 的 servers）。启动时、设置里改了之后调；null 就是没有别的服务器了。
 * 首次调用时 want 选择单服或全部模式，wantStage 指定全部模式下要显示的机台。
 */
export function applyShellInfo(rawInfo, want, cached = false, wantStage, opts = {}) {
  if (desktopBlocksWebServers || framed) return;
  if (!cached) baseShellInfo = rawInfo ?? null;
  const info = !cached && desktopOverride && desktopWebServers ? mergeShellInfo(rawInfo, desktopOverride) : rawInfo;
  const wasCached = SH.cached;
  SH.cached = cached;
  if (!cached && S.user) void saveDirectory(S.user.id, info);
  // 缓存目录可能比入口页面旧，首次在线列表补齐可加载的机台。之后设置变更仍需刷新。
  const fromCache = wasCached && !cached;
  if (!frameable || fromCache) frameable = new Set((info?.list ?? []).map((s) => s.url));
  if (desktopOverride && desktopWebServers) {
    for (const s of desktopOverride.list) if (s?.url) frameable.add(s.url);
  }
  if (SH.push) {
    for (const s of SH.servers) {
      if (s.id === HOME || info?.list.some(next => next.id === s.id && next.url === s.url)) continue;
      forgetRelay(s);
      if (!frames.has(s.id)) syncRelay(s, SH.push, S.user?.id, true);
    }
  }
  if (!info?.list?.length) return closeHost();
  const first = SH.role !== "host";
  SH.role = "host";
  const old = new Map(SH.servers.map((s) => [s.id, s]));
  SH.servers = [
    { id: HOME, name: info.self.name, icon: info.self.icon, ...local, state: cached ? "loading" : "ready" },
    ...info.list.map((s) => ({ pending: 0, busy: 0, state: "idle", ...old.get(s.id), ...s })),
  ];
  if (!box) {
    box = h("div", { class: "server-frames", hidden: true });
    document.body.append(box);
  }
  for (const f of [...frames.values()]) {
    const s = SH.servers.find((x) => x.id === f.s.id);
    if (!s || s.url !== f.s.url) dropFrame(f);
    else f.s = s;
  }
  for (const f of frames.values()) {
    f.iframe.title = f.s.name;
    setFrameState(f);
  }
  rerender();
  if (first) {
    SH.current = want ?? localStorage.getItem(LAST) ?? HOME;
    SH.stage = SH.current === ALL ? (wantStage ?? localStorage.getItem(LAST_STAGE) ?? HOME) : SH.current;
  } else if (fromCache && pendingLanding) {
    SH.current = pendingLanding.current;
    SH.stage = pendingLanding.stage;
  }
  pendingLanding = null;
  if (!SH.servers.some(s => s.id === SH.stage)) {
    if (cached) pendingLanding = { current: SH.current, stage: SH.stage };
    if (SH.current !== ALL) SH.current = HOME;
    SH.stage = HOME;
  }
  const selected = ensureFrame(activeStageServer());
  showCurrent();
  // 移动端冷启动（侧栏默认收起）或仅加载缓存目录时默认错峰；但「全部」模式无目标冷启动需立即并发拉取远端摘要以按时间定位
  federation.setActive(isAllMode(), { defer: !opts.immediateFederation && (cached || innerWidth <= 768) });
  if (selected) padFrame(selected);
  emit("aim:shell-active");
  rerender();
  broadcastServers();
  if (!cached) void refreshShellPush();
}

function closeHost() {
  pendingLanding = null;
  SH.cached = false;
  if (SH.role !== "host") return;
  federation.reset();
  const cleanup = Promise.all([...frames.values()].map(dropFrame));
  SH.push = null;
  SH.role = null;
  SH.servers = [];
  SH.current = HOME;
  SH.stage = HOME;
  showCurrent();
  const oldBox = box;
  box = null;
  void cleanup.then(() => oldBox?.remove());
  emit("aim:shell-active");
  rerender();
}

/** 网络失败保留目录。入口失去登录或切换账号时立即丢弃旧页面，不影响各机台自己的登录。 */
export function resetShell() {
  if (SH.cached) fill($app);
  relayRevision++;
  cancelRelays();
  SH.push = null;
  baseShellInfo = null;
  closeHost();
  frameable = null;
  return clearDirectory();
}

export function markHomeOffline() {
  if (!SH.cached) return;
  SH.servers[0].state = "down";
  rerender();
  broadcastServers();
}

const remoteReadySentAt = new Map();
function notifyDesktopRemoteReady(url) {
  if (!desktopWebServers || !desktop?.remoteReady || !url) return;
  const now = Date.now();
  if (now - (remoteReadySentAt.get(url) ?? 0) < 15_000) return;
  remoteReadySentAt.set(url, now);
  desktop.remoteReady(url);
}

function onGuestMessage(f, m) {
  switch (m.t) {
    case "ready":
      f.ready = true;
      f.booting = m.booting === true;
      f.down = false;
      f.dismissed = false;
      clearTimeout(f.timer);
      f.insets = m.insets;
      padFrame(f);
      post(f, {
        t: "hello",
        self: f.s.id,
        servers: publicServers(),
        current: activeStageServer(),
        stageOnly: isAllMode(),
        macInset: hostMacInset(),
        hostKb: true,
        kbOpen: document.documentElement.classList.contains("kb-open"),
        push: SH.push,
      });
      for (const msg of f.queue.splice(0)) post(f, msg);
      federation.onGuestReady(f.s.id);
      setFrameState(f);
      notifyDesktopRemoteReady(f.s.url);
      return;
    case "rendered":
      f.booting = false;
      setFrameState(f);
      return;
    case "bye":
      // 那台的页面要换了（刷新、跳去登录网关）：等新页面报到
      f.ready = false;
      setFrameState(f);
      return;
    case "state": {
      const pending = Math.max(0, Math.min(999, Number(m.pending) || 0));
      const busy = Math.max(0, Math.min(999, Number(m.busy) || 0));
      if (pending === f.s.pending && busy === f.s.busy) return;
      Object.assign(f.s, { pending, busy });
      rerender();
      broadcastServers();
      return;
    }
    case "summary":
      if (m.summary && typeof m.summary === "object") federation.updateSummary(f.s.id, m.summary);
      return;
    case "notify":
      if (desktop?.notify && typeof m.title === "string") {
        desktop.notify({
          key: typeof m.key === "string" ? m.key : "",
          server: f.s.id,
          serverName: f.s.name,
          title: m.title,
          body: typeof m.body === "string" ? m.body : "",
          tag: typeof m.tag === "string" ? m.tag : "",
        });
      }
      return;
    case "notify-clear":
      if (desktop?.clearNotice && typeof m.tag === "string") {
        desktop.clearNotice({ server: f.s.id, tag: m.tag });
      }
      return;
    case "open-side":
      if (isAllMode()) emit("aim:open-side");
      return;
    case "stage-new":
      if (isAllMode() && typeof m.to === "string") switchStage(m.to, { kind: "new" });
      return;
    case "stage-view":
      if (isAllMode() && typeof m.to === "string" && typeof m.view === "string") switchStage(m.to, { kind: m.view });
      return;
    case "switch":
      if (typeof m.to === "string") switchServer(m.to);
      return;
  }
}

/** 融合模式下：被嵌页面把原生通知请求转发给外壳（由全窗口桌面端外壳统一弹系统通知） */
export function forwardShellNotify(notice) {
  if (SH.role === "guest" && SH.hostOrigin && notice) toHost({ t: "notify", ...notice });
}

/** 融合模式下：被嵌页面清除指定 tag 的桌面端系统通知 */
export function forwardShellNoticeClear(notice) {
  if (SH.role === "guest" && SH.hostOrigin && notice) toHost({ t: "notify-clear", ...notice });
}

/** 融合模式下：被嵌页面（Guest）点击移动端汉堡按钮时，请外壳打开统一侧栏抽屉 */
export function requestHostSidebar() {
  if (SH.role === "guest" && SH.stageOnly) toHost({ t: "open-side" });
}

/** 融合模式下：在新对话 Hero 中一键切换目标服务器并进入该服的新对话 */
export function switchNewChatServer(serverId) {
  if (isAllMode()) {
    switchStage(serverId, { kind: "new" });
  } else if (SH.role === "guest" && SH.stageOnly) {
    toHost({ t: "stage-new", to: serverId });
  }
}

/** 融合模式下：在单服功能页（定时任务/资料库/备忘录/远程控制/设置）顶栏一键切换目标服务器 */
export function switchStageView(serverId, viewKind) {
  if (isAllMode()) {
    switchStage(serverId, { kind: viewKind });
  } else if (SH.role === "guest" && SH.stageOnly) {
    toHost({ t: "stage-view", to: serverId, view: viewKind });
  }
}

function serverIconNode(s) {
  const raw = typeof s?.icon === "string" ? s.icon.trim() : "";
  if (raw) return h("span", { class: "stage-srv-emoji", "aria-hidden": "true" }, raw);
  return h("span", { class: "stage-srv-glyph", "aria-hidden": "true" }, icon("laptop"));
}

/** 融合模式下：单服功能页顶栏标题旁的紧凑服务器分段切换条（桌面端） */
export function renderStageServerTabs(viewKind) {
  if (!(isAllMode() || isStageOnly()) || SH.servers.length < 2) return null;
  const activeId = isStageOnly() ? SH.self : activeStageServer();
  return h(
    "div",
    { class: "stage-srv-tabs", role: "tablist", "aria-label": "切换服务器视图" },
    SH.servers.map((s) =>
      h(
        "button",
        {
          type: "button",
          class: `stage-srv-tab${s.id === activeId ? " on" : ""}`,
          role: "tab",
          "aria-selected": String(s.id === activeId),
          title: `查看 ${s.name}`,
          onclick: () => s.id !== activeId && switchStageView(s.id, viewKind),
        },
        s.name,
      ),
    ),
  );
}

/** 融合模式下：移动端单服功能页右上角胶囊最前面的当前服务器图标按钮，点击弹出服务器列表 */
export function renderStageServerButton(viewKind) {
  if (!(isAllMode() || isStageOnly()) || SH.servers.length < 2) return null;
  const activeId = isStageOnly() ? SH.self : activeStageServer();
  const cur = SH.servers.find((s) => s.id === activeId) ?? SH.servers[0];
  const btn = h(
    "button",
    {
      type: "button",
      class: "icon-btn stage-srv-btn",
      title: `切换服务器（当前：${cur.name}）`,
      "aria-label": `切换服务器（当前：${cur.name}）`,
      "aria-haspopup": "menu",
      onclick: () => {
        if (ui.menu?.anchor === btn) return closeMenu();
        const items = SH.servers.map((s) => ({
          class: `srv-item stage-srv-menu-item${s.id === activeId ? " active" : ""}`,
          label: [
            serverIconNode(s),
            h("span", { class: "srv-item-name" }, s.name),
            s.id === activeId ? h("span", { class: "stage-srv-check", "aria-hidden": "true" }, icon("check")) : null,
          ],
          onclick: () => s.id !== activeId && switchStageView(s.id, viewKind),
        }));
        showMenu(btn, items);
        ui.menu.anchor = btn;
        for (const row of ui.menu.querySelectorAll(".stage-srv-menu-item.active")) {
          row.setAttribute("aria-current", "true");
        }
      },
    },
    serverIconNode(cur),
  );
  return btn;
}

/** 融合模式下：被嵌页面把最新会话/Bot/群组/审批摘要推送给外壳，避免轮询延迟 */
let summaryTimer = 0;
let latestSummary = null;
export function reportShellSummary(summary) {
  if (SH.role !== "guest" || !SH.hostOrigin || !summary) return;
  latestSummary = summary;
  if (summaryTimer) return;
  summaryTimer = setTimeout(() => {
    summaryTimer = 0;
    if (SH.role === "guest" && SH.hostOrigin && latestSummary) {
      toHost({ t: "summary", summary: latestSummary });
    }
  }, 120);
}

/** 这台自己的待处理、运行数变了（侧栏重画时报）：外壳上更新自己那项，被嵌时报给外壳 */
export function reportShellState(pending, busy) {
  if (pending === local.pending && busy === local.busy) return;
  local = { pending, busy };
  if (SH.role === "host") {
    Object.assign(SH.servers[0], local);
    rerender();
    broadcastServers();
  } else if (SH.role === "guest") {
    toHost({ t: "state", ...local });
  }
}

// ---------- 推送：外壳把订阅转给各台 ----------

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

let relayRevision = 0;

/** 这个浏览器的通知订阅开了 / 关了：告诉各台。设置里开关通知后、启动时调 */
export async function refreshShellPush() {
  if (SH.role !== "host" || SH.cached) return;
  const revision = ++relayRevision;
  let next = null;
  try {
    const sub = await currentPushSub({ strict: true });
    if (revision !== relayRevision || SH.role !== "host") return;
    // 先检查归属，避免转发上一个账号的订阅。确认失效时也撤销之前已转发的订阅。
    if (sub && await releaseForeignPushSub(sub)) {
      if (revision !== relayRevision) return;
      const vapid = await api("/api/push/relay-key");
      // 订阅得是对着这台的公钥开的，各台用这把密钥签名才推得过去
      const key = sub.options?.applicationServerKey;
      if (!key || b64url(key) === vapid.publicKey) next = { subscription: sub.toJSON(), vapid };
    }
  } catch {
    // 读取浏览器订阅或服务端密钥失败时维持原订阅。
    return;
  }
  if (SH.role !== "host" || SH.cached || revision !== relayRevision) return;
  const old = SH.push;
  const push = next ?? old;
  if (push) {
    for (const s of SH.servers) {
      if (s.id === HOME || !canFrame(s.url)) continue;
      if (!next) forgetRelay(s);
      if (!frames.has(s.id)) syncRelay(s, push, S.user?.id, !next);
    }
  }
  if (old?.subscription.endpoint === next?.subscription.endpoint) return;
  SH.push = next;
  for (const f of frames.values()) {
    if (!f.ready) continue;
    if (next) post(f, { t: "push", push: next });
    else post(f, { t: "push-off", endpoint: old.subscription.endpoint });
  }
}

// ---------- 被嵌着 ----------

function toHost(msg) {
  if (SH.hostOrigin) window.parent.postMessage({ ns: NS, ...msg }, SH.hostOrigin);
}

/** 登录完了、打开过的页面才处理的：外壳让打开的对话或目标视图 */
let pendingOpen = null;
let pendingTarget = null;
let relayed = null;
let relayWork = Promise.resolve();
let relayStopped = false;

/** 把外壳转来的推送订阅存到这台的服务端（要登录了才行；同一个订阅、同一个账号只存一次） */
function applyRelayPush() {
  if (SH.role !== "guest" || !SH.push || !S.user || relayStopped) return;
  const me = SH.servers.find((s) => s.id === SH.self);
  const label = me ? `${me.icon} ${me.name}`.trim() : "";
  const name = me?.name || "";
  const mark = JSON.stringify([S.user.id, SH.push.subscription.endpoint, SH.self, label, name]);
  if (relayed === mark) return;
  relayed = mark;
  const body = {
    subscription: SH.push.subscription,
    vapid: SH.push.vapid,
    via: { origin: SH.hostOrigin, server: SH.self, label, name },
  };
  relayWork = relayWork.catch(() => {}).then(() => api("/api/push/relay", {
    method: "POST",
    body,
  })).catch((err) => {
    if (relayed === mark) relayed = null;
    console.warn("[多服务器] 通知订阅没转过来：", err.message);
  });
}

/** 退出登录或外壳移除这台：先等正在注册的请求结束，再撤销这台的订阅。 */
export function dropRelayPush(endpoint = SH.push?.subscription.endpoint, loggingOut = true) {
  if (SH.role !== "guest") return Promise.resolve();
  if (loggingOut) relayStopped = true;
  relayed = null;
  if (!S.user || typeof endpoint !== "string") return Promise.resolve();
  relayWork = relayWork.catch(() => {}).then(() => api("/api/push/unsubscribe", {
    method: "POST",
    body: { endpoint },
    // 超时回收 iframe 时，已经发出的退订请求仍能完成。
    keepalive: true,
  }));
  return relayWork;
}

async function handleGuestFedReq(m) {
  const reply = (payload) => toHost({ t: "fed-res", reqId: m.reqId, ...payload });
  try {
    let url = "";
    let init = { credentials: "same-origin" };
    if (m.action === "bootstrap") {
      const q = new URLSearchParams({ recent: String(Number(m.recent) || 15) });
      url = `/api/bootstrap?${q}`;
    } else if (m.action === "page") {
      const q = new URLSearchParams({ scope: String(m.scope || "dir"), limit: String(Number(m.limit) || 10) });
      if (m.dir) q.set("dir", String(m.dir));
      if (m.bot) q.set("bot", String(m.bot));
      if (m.user) q.set("user", String(m.user));
      if (m.at != null && m.key) {
        q.set("at", String(m.at));
        q.set("key", String(m.key));
      }
      url = `/api/conversations/page?${q}`;
    } else if (m.action === "search") {
      const q = new URLSearchParams({ q: String(m.q || "") });
      if (m.expert) q.set("expert", String(m.expert));
      url = `/api/conversations/search?${q}`;
    } else if (m.action === "ix-op" && typeof m.id === "string") {
      url = `/api/interactions/${encodeURIComponent(m.id)}/op`;
      init = {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(m.body ?? {}),
      };
    } else if (m.action === "ix-batch") {
      url = "/api/interactions/batch";
      init = {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(m.body ?? {}),
      };
    } else if (m.action === "quota") {
      url = m.force ? "/api/quota?refresh=1" : "/api/quota";
    } else if (m.action === "metrics") {
      url = "/api/system/metrics";
    } else {
      return reply({ ok: false, status: 400, error: "unsupported action" });
    }
    const r = await fetch(url, init);
    const data = await r.json().catch(() => ({}));
    if (r.status === 401) return reply({ ok: false, status: 401, authRequired: true, error: data.error || "未登录" });
    if (!r.ok) return reply({ ok: false, status: r.status, error: data.error || r.statusText });
    reply({ ok: true, status: r.status, data });
  } catch (err) {
    reply({ ok: false, status: 0, error: err?.message || "网络错误" });
  }
}

function onHostMessage(origin, m) {
  switch (m.t) {
    case "hello":
      SH.role = "guest";
      SH.hostOrigin = origin;
      SH.self = m.self;
      SH.servers = Array.isArray(m.servers) ? m.servers : [];
      SH.current = m.current;
      SH.active = m.current === m.self;
      SH.stageOnly = m.stageOnly === true;
      SH.push = m.push ?? null;
      document.documentElement.classList.add("in-shell");
      document.documentElement.classList.toggle("shell-stage-only", SH.stageOnly);
      if (typeof m.macInset === "boolean") {
        document.documentElement.classList.toggle("in-desktop", m.macInset);
        document.documentElement.classList.toggle("desktop-frameless", m.macInset);
        document.documentElement.classList.toggle("desktop-mac", m.macInset);
      }
      if (m.hostKb === true) setHostKeyboardControl({ active: true, kbOpen: !!m.kbOpen });
      toHost({ t: "state", ...local });
      if (latestSummary) toHost({ t: "summary", summary: latestSummary });
      emit("aim:shell-active");
      rerender();
      applyRelayPush();
      return;
    case "servers":
      if (Array.isArray(m.servers)) SH.servers = m.servers;
      rerender();
      applyRelayPush();
      return;
    case "active":
      SH.current = m.current;
      SH.active = m.current === SH.self;
      if (typeof m.stageOnly === "boolean") {
        SH.stageOnly = m.stageOnly;
        document.documentElement.classList.toggle("shell-stage-only", SH.stageOnly);
      }
      if (typeof m.macInset === "boolean") {
        document.documentElement.classList.toggle("in-desktop", m.macInset);
        document.documentElement.classList.toggle("desktop-frameless", m.macInset);
        document.documentElement.classList.toggle("desktop-mac", m.macInset);
      }
      emit("aim:shell-active");
      return;
    case "kb":
      if (m.hostKb === true) setHostKeyboardControl({ active: true, kbOpen: !!m.open });
      return;
    case "open":
      if (typeof m.key !== "string") return;
      if (S.user) emit("aim:shell-open", m.key);
      else pendingOpen = m.key;
      return;
    case "open-target":
      if (!m.target || typeof m.target !== "object") return;
      if (S.user) emit("aim:shell-open-target", m.target);
      else pendingTarget = m.target;
      return;
    case "fed-req":
      if (typeof m.reqId === "string") void handleGuestFedReq(m);
      return;
    case "push":
      SH.push = m.push ?? null;
      emit("aim:shell-active");
      applyRelayPush();
      return;
    case "push-off":
      SH.push = null;
      emit("aim:shell-active");
      void dropRelayPush(m.endpoint, false).then(() => {
        toHost({ t: "push-off-done", request: m.request });
      }).catch((err) => console.warn("[多服务器] 通知订阅没有撤销：", err.message));
      return;
  }
}

/** 页面启动完（登录了、主界面画好了）：被嵌时把攒着的事办了 */
export function shellBooted() {
  if (SH.role !== "guest") return false;
  relayStopped = false;
  toHost({ t: "state", ...local });
  if (latestSummary) toHost({ t: "summary", summary: latestSummary });
  applyRelayPush();
  if (pendingTarget) {
    const target = pendingTarget;
    pendingTarget = null;
    pendingOpen = null;
    emit("aim:shell-open-target", target);
    return true;
  }
  if (!pendingOpen) return false;
  const key = pendingOpen;
  pendingOpen = null;
  emit("aim:shell-open", key);
  return true;
}

window.addEventListener("message", (e) => {
  const m = e.data;
  if (!m || typeof m !== "object" || m.ns !== NS || typeof m.t !== "string") return;
  if (framed) {
    if (e.source !== window.parent || (SH.hostOrigin && e.origin !== SH.hostOrigin)) return;
    onHostMessage(e.origin, m);
    return;
  }
  // 删掉最后一台后 role 已经清空，仍要接收退订确认。
  for (const f of retiringFrames) {
    if (e.source === f.iframe.contentWindow && e.origin === f.s.url) {
      if (m.t === "push-off-done" && m.request === f.cleanupId) f.finishCleanup();
      return;
    }
  }
  if (SH.role !== "host") return;
  if (federation.onMessage(e)) return;
  for (const f of frames.values()) {
    if (f.iframe.contentWindow !== e.source) continue;
    if (e.origin === f.s.url) onGuestMessage(f, m);
    return;
  }
  // 新标签页里那台授权完了（openForAuth）：重新加载它
  if (m.t === "embed-allowed") {
    for (const f of frames.values()) if (f.s.url === e.origin) reloadFrame(f);
    for (const s of SH.servers) if (s.url === e.origin && isAllMode()) void federation.refreshServer(s.id);
  }
});

if (framed) {
  // 报到：外壳收到后回 hello。这条不带任何内容，发给谁都无所谓
  const booting = !$app.childElementCount;
  window.parent.postMessage({ ns: NS, t: "ready", insets: safeInsets(), booting }, "*");
  if (booting) {
    // 首屏可能是对话、登录页或错误页。三者都画在 #app，画好后才收起外壳的 Logo。
    const firstRender = new MutationObserver(() => {
      if (!$app.childElementCount) return;
      firstRender.disconnect();
      window.parent.postMessage({ ns: NS, t: "rendered" }, "*");
    });
    firstRender.observe($app, { childList: true });
  }
  addEventListener("pagehide", () => toHost({ t: "bye" }));
}

// ---------- 被别的服务器嵌：在新标签页里确认（地址带 ?allow-embed=外壳地址） ----------

/**
 * 一加载就记下来、从地址里去掉：没登录的话要等登录完才处理，那时地址早被别处改过了。
 * 要授权的外壳地址；处理过就清掉
 */
let allowEmbed = (() => {
  const params = new URLSearchParams(location.search);
  const raw = params.get("allow-embed");
  if (!raw) return null;
  params.delete("allow-embed");
  const rest = params.toString();
  history.replaceState(history.state, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  return framed ? null : raw;
})();

/** 页面启动（登录）后调。不是管理员只提示；确认了就加进允许嵌入的地址，告诉打开它的外壳重新加载 */
export async function handleAllowEmbed(confirmDialog, toast) {
  const raw = allowEmbed;
  allowEmbed = null;
  if (!raw) return;
  let origin;
  try {
    origin = new URL(raw).origin;
  } catch {
    return;
  }
  if (origin === "null" || origin === location.origin) return;
  if (!isAdmin()) {
    toast(`${origin} 想切换到这台，要这台的管理员来授权`, 6000);
    return;
  }
  let cfg;
  try {
    cfg = await api("/api/config");
  } catch (err) {
    toast(err.message);
    return;
  }
  const embedders = cfg.servers?.embedders ?? [];
  if (!embedders.includes(origin)) {
    const ok = await confirmDialog({
      title: "允许在别的服务器上切换到这台？",
      message: `${origin} 的页面左上角会多出这台，切过来时这台的页面嵌在那边显示（照样要登录这台的账号，聊天内容不经过那台）。以后不想要了，在 设置 → 实例管理 → 服务器切换 里移除。`,
      confirmText: "允许",
    });
    if (!ok) return;
    try {
      await api("/api/config", { method: "PUT", body: { servers: { embedders: [...embedders, origin] } } });
    } catch (err) {
      toast(err.message);
      return;
    }
  }
  window.opener?.postMessage({ ns: NS, t: "embed-allowed" }, origin);
  toast(window.opener ? "已允许，回到原来的页面就能切过来了" : `已允许，回到 ${origin} 刷新一下就能切过来了`, 6000);
  if (window.opener) setTimeout(() => window.close(), 1500);
}
