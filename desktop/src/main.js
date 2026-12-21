// Agent Loft 桌面端（macOS 为主，也打 Windows、Linux 包）。
//
// 每个窗口：顶上一条服务器标签栏（本地页面 shell/index.html，macOS 上红绿灯也在这条里），下面整块是
// 当前服务器自己的 Web 界面。每台服务器的页面常驻后台，WebSocket 一直连着；服务器推来的提醒由页面经
// preload 转给这里，弹系统通知（桌面端收不到 Web Push）。菜单栏（Windows / Linux 是托盘）另有图标，
// 鼠标移上去 / 点一下弹出各服务器的额度和待处理（见 tray.js）。
// Windows / Linux 用系统自己的标题栏，菜单栏默认收起（按 Alt 出来）。
import { app, BaseWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, Notification, powerMonitor, screen, systemPreferences, WebContentsView } from "electron";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApple } from "./apple.js";
import { createAwake } from "./awake.js";
import { openedAtLogin, setOpenAtLogin, syncOpenAtLogin } from "./autostart.js";
import { localPort, localUrl, readSetupToken } from "./local-server.js";
import {
  addUnread,
  applyAuth,
  callApi,
  clearUnread,
  dispose,
  pageOwner,
  pageWantsQuota,
  probe,
  publicState,
  refreshAll,
  refreshMetrics,
  refreshPage,
  refreshQuota,
  reload,
  refreshServerVersion,
  rt,
  servers,
  setPageQuota,
  setPageState,
  trustCert,
  upgradeServer,
  viewFor,
} from "./servers.js";
import { metricTargets } from "./metric-selection.js";
import { detachedBounds, tabBarHeight, tabIndex, takeTab } from "./tab-layout.js";
import { createTabDrag } from "./tab-drag.js";
import {
  bringWindowToFront,
  createFocusCoordinator,
  demoteWindow,
  isUsableWindow,
  sameBounds,
  shouldRestoreOnActivate,
} from "./window-focus.js";
import { loadStore, store } from "./store.js";
import { applyUpdate, checkUpdates, local, loginAgent, refreshLocal, scheduleUpdates, system, systemState } from "./system.js";
import { runSmoke, prepareSmoke, smoke } from "./smoke.js";
import {
  createTray,
  detailPopoverWebContents,
  hideMetricDetail,
  hidePopover,
  metricDetailId,
  metricDetailResize,
  openPopoverForTest,
  popoverResize,
  popoverWebContents,
  setTrayQuota,
  setTrayUnread,
  showMetricDetail,
} from "./tray.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const isMac = process.platform === "darwin";
/** 「这台 Mac」/「这台电脑」 */
const THIS_PC = isMac ? "这台 Mac" : "这台电脑";
/** 顶栏的高度，和 shell/shell.css 里的 --bar 一致 */
const BAR = 40;

// 按最近获得焦点的顺序排列。服务器页面始终由 servers.js 持有，每台只属于一个窗口。
/** @typedef {{ win: BaseWindow, shellView: WebContentsView, tabs: Set<string>, activeId: string | null,
 * managing: boolean, panel: string, barHeight: number, tabRects: { left: number, right: number }[] }} TabWindow */
/** @type {TabWindow[]} */
const windows = [];
const owner = id => windows.find(w => w.tabs.has(id));
const windowFor = wc => windows.find(w => w.shellView.webContents === wc);
const serverOrder = () => store.servers().map(s => s.id);
const visibleTabs = group => group ? serverOrder().filter(id => group.tabs.has(id)) : [];
const tabDrag = createTabDrag(windows, BAR, moveTab);
const focusCoord = createFocusCoordinator({
  getCurrent: () => windows[0] ?? null,
  getTargetWebContents: targetWebContents,
  onMenuSync: () => rebuildMenu(),
});
let quitting = false;

// 开发时用另一个配置目录，不碰日常在用的那份
if (process.env.AGENT_LOFT_DESKTOP_HOME) app.setPath("userData", path.resolve(process.env.AGENT_LOFT_DESKTOP_HOME));
if (smoke) prepareSmoke();

if (!app.requestSingleInstanceLock()) app.quit();
// Windows 的通知要认 AppUserModelID，和安装程序建的快捷方式一致（package.json 的 build.appId）
if (process.platform === "win32") app.setAppUserModelId("com.qijieinnet.agentloft");

// ---------- 状态 ----------

function windowState(group) {
  return {
    activeId: group?.activeId ?? null,
    managing: group?.managing ?? false,
    panel: group?.panel ?? "manage",
    tabIds: visibleTabs(group),
    fullscreen: !!group && !group.win.isDestroyed() && group.win.isFullScreen(),
  };
}

function snapshot(group = windows[0]) {
  return {
    servers: store.servers().map((s) => ({
      id: s.id,
      name: s.name,
      icon: s.icon ?? null,
      url: s.url,
      trusted: !!s.certFingerprint,
      authDomains: s.authDomains ?? [],
      // Secret 不出主进程，界面只知道有没有配
      serviceTokenId: s.serviceToken?.clientId ?? null,
      ...publicState(s.id),
    })),
    ...windowState(group),
    prefs: store.prefs(),
    version: app.getVersion(),
    onboarded: store.onboarded(),
    localId: localServerId(),
    system: systemState(),
    awake: awake?.state() ?? null,
    apple: apple?.state() ?? null,
    metricDetailId: metricDetailId(),
  };
}

/** 列表里代表本机服务端的那一项（地址是 127.0.0.1 / localhost 加本机端口） */
function localServerId() {
  const url = new URL(localUrl());
  const candidates = [url.origin, `http://localhost:${url.port}`];
  return store.servers().find((s) => candidates.includes(s.url))?.id ?? null;
}

/**
 * 本机服务端的端口改了（网页设置里改的，或者手改了配置文件）：列表里指向旧端口的「本机」跟着换过去。
 * 在桌面端里改的会经 page:moved 当场换好；这里兜住在浏览器里改的情况。
 */
let lastLocalPort = localPort();
function followLocalPort() {
  const port = localPort();
  if (port === lastLocalPort) return;
  const old = [`http://127.0.0.1:${lastLocalPort}`, `http://localhost:${lastLocalPort}`];
  lastLocalPort = port;
  const server = store.servers().find((s) => old.includes(s.url));
  if (!server) return;
  try {
    store.updateServer(server.id, { url: localUrl() });
  } catch {
    return; // 新地址已经在列表里了
  }
  dispose(server.id);
  viewFor(server.id);
  broadcast();
  void probe(server.id);
}

/** 本机服务端还不在列表里就加上，叫「本机」 */
function ensureLocalServer(group) {
  const existing = localServerId();
  if (existing) return existing;
  const server = store.addServer("本机", localUrl(), "💻");
  (windows.includes(group) ? group : windows[0]).tabs.add(server.id);
  viewFor(server.id);
  broadcast();
  return server.id;
}

// ---------- 防休眠（见 awake.js） ----------

/**
 * 本机服务端有会话在跑、或在等授权 / 回答。只看本机那一项：远程服务器在别的机器上跑，这台睡不睡和它无关。
 * 会话状态来自本机页面经 preload 报上来的 busy / pending，页面连不上（不在线）时不算。
 */
function localSessionActive() {
  const id = localServerId();
  const r = id ? rt(id) : null;
  return !!r && r.status === "online" && (r.busy > 0 || r.pending.length > 0);
}

/** @type {ReturnType<typeof createAwake> | null} 在 app ready 之后才建（要用 powerMonitor） */
let awake = null;
/** @type {ReturnType<typeof createApple> | null} 连接苹果应用（见 apple.js），只有 macOS */
let apple = null;

function updateTray(state) {
  const { trayItems, trayBarMode, trayMetricItems } = state.prefs;
  void setTrayQuota(state.servers, trayItems, trayBarMode, trayMetricItems);
}

function broadcast() {
  awake?.evaluate();
  const state = snapshot();
  for (const group of windows) {
    const wc = group.shellView.webContents;
    if (!wc.isDestroyed()) wc.send("shell:state", { ...state, ...windowState(group) });
    layout(group);
  }
  for (const wc of [popoverWebContents(), detailPopoverWebContents()]) {
    if (wc && !wc.isDestroyed()) wc.send("shell:state", state);
  }
  const unread = state.servers.reduce((n, s) => n + s.unread, 0);
  if (isMac) app.dock?.setBadge(unread ? String(unread) : "");
  // Linux 上部分桌面（Unity、KDE）的启动器认这个；其他平台没有角标，托盘提示里带上数字
  else if (process.platform === "linux") app.setBadgeCount(unread);
  setTrayUnread(unread);
  updateTray(state);
  scheduleMetrics(state.servers);
  rebuildMenu();
}

servers.on("change", broadcast);
// 高频采样不重排主窗口，也不重建设置页。
servers.on("metrics", () => {
  const state = snapshot();
  updateTray(state);
  if (popoverOpen) {
    popoverWebContents()?.send("shell:state", state);
    detailPopoverWebContents()?.send("shell:state", state);
  }
});
system.on("change", broadcast);
system.on("show-update", () => showManage("update"));

// 原本在线的服务器要重新过网关验证（Cloudflare Access 会话过期）：后台页面收不到任何
// 消息了，得提醒一声
servers.on("access-expired", (id) => {
  const server = store.server(id);
  if (!server || !Notification.isSupported()) return;
  const kind = rt(id).access?.kind === "cloudflare" ? "Cloudflare Access" : "登录网关";
  const note = new Notification({
    title: `「${server.name}」需要重新验证`,
    body: `${kind}的登录已过期，验证之前收不到这台服务器的通知。点这里去验证。`,
  });
  const tag = `${id}:access`;
  liveNotices.get(tag)?.close();
  note.on("click", () => openTarget(id));
  note.on("close", () => liveNotices.get(tag) === note && liveNotices.delete(tag));
  liveNotices.set(tag, note);
  note.show();
  if (!lookingAt(id)) addUnread(id);
});

// ---------- 窗口 ----------

function lookingAt(id) {
  const group = owner(id);
  return group?.activeId === id && !group.managing && group.win.isFocused();
}

// 程序主动打开窗口时，系统的 focus 事件可能晚于菜单刷新；focus 事件里延迟合并菜单重建，避免在 macOS 焦点切换中同步重刷 NSMenu。
function makeCurrent(group, { deferMenu = false } = {}) {
  const index = windows.indexOf(group);
  if (index <= 0) return;
  windows.splice(index, 1);
  windows.unshift(group);
  if (deferMenu) focusCoord.scheduleMenuSync();
  else rebuildMenu();
}

function createWindow(ids, activeId, bounds) {
  const saved = bounds ?? store.bounds();
  const win = new BaseWindow({
    width: saved?.width ?? 1280,
    height: saved?.height ?? 820,
    ...(saved ? { x: saved.x, y: saved.y } : {}),
    minWidth: 760,
    minHeight: 500,
    show: false,
    title: "Agent Loft",
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset",
          // 红绿灯竖直居中在顶栏里（按钮约 14px 高）
          trafficLightPosition: { x: 14, y: (BAR - 14) / 2 },
          vibrancy: "sidebar",
          backgroundColor: "#00000000",
        }
      : {
          // 系统标题栏；菜单栏收起，按 Alt 出来。底色和顶栏（shell.css 里的 --bg-2）一致，免得打开时闪白
          autoHideMenuBar: true,
          backgroundColor: nativeTheme.shouldUseDarkColors ? "#2c2c2e" : "#f5f5f7",
          // Windows 用 exe 自带的图标；Linux 窗口图标要自己给
          ...(process.platform === "linux" ? { icon: path.join(here, "../assets/icon.png") } : {}),
        }),
  });

  const shellView = new WebContentsView({
    webPreferences: {
      preload: path.join(here, "preload-shell.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      transparent: true,
    },
  });
  const group = {
    win, shellView, tabs: new Set(ids), activeId, barHeight: BAR, tabRects: [],
    managing: !activeId || !store.onboarded(), panel: "manage",
    shellBounds: null, pageView: null, pageBounds: null,
  };
  windows.push(group);
  // 本地页面共用 file: 源，缩放只应影响当前窗口，不应连带改变别的标签栏和托盘面板。
  shellView.webContents.setZoomMode("isolated");
  shellView.setBackgroundColor("#00000000");
  win.contentView.addChildView(shellView);
  shellView.webContents.once("did-finish-load", () => {
    if (!win.isDestroyed() && (bounds || !openedAtLogin())) {
      makeCurrent(group);
      win.show();
    }
  });
  void shellView.webContents.loadFile(path.join(here, "shell/index.html"));

  win.on("resize", () => layout(group));
  for (const ev of ["enter-full-screen", "leave-full-screen"]) win.on(ev, broadcast);
  for (const ev of ["resized", "moved"]) win.on(ev, () => saveBounds(group));
  win.on("focus", () => {
    makeCurrent(group, { deferMenu: true });
    if (group.managing && group.panel === "manage") void apple?.refresh();
    if (group.activeId && !group.managing) {
      clearUnread(group.activeId);
      focusCoord.schedulePageFocus(group);
    }
  });
  win.on("blur", () => {
    tabDrag.cancel(group);
    focusCoord.cancel(group);
  });
  for (const ev of ["minimize", "hide"]) {
    win.on(ev, () => {
      tabDrag.cancel(group);
      focusCoord.cancel(group);
      if (demoteWindow(windows, group)) focusCoord.scheduleMenuSync();
    });
  }
  shellView.webContents.on("did-start-loading", () => tabDrag.cancel(group));
  shellView.webContents.on("render-process-gone", () => tabDrag.cancel(group));
  win.on("close", (e) => {
    if (quitting) return;
    tabDrag.cancel(group);
    focusCoord.cancel(group);
    // 最后一个窗口沿用关闭到托盘。关掉其他窗口时把其标签归还给最近使用的窗口。
    if (windows.length === 1) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    tabDrag.cancel(group);
    focusCoord.cancel(group);
    const index = windows.indexOf(group);
    if (index >= 0) windows.splice(index, 1);
    if (!shellView.webContents.isDestroyed()) shellView.webContents.close();
    if (!quitting && windows.length && group.tabs.size) {
      for (const id of group.tabs) windows[0].tabs.add(id);
      broadcast();
    }
  });
  return group;
}

let boundsTimer = null;
function saveBounds(group) {
  // 只记单窗口位置，独立窗口的临时位置不影响下次启动。
  if (windows.length !== 1) return;
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    const { win } = group;
    if (windows.length === 1 && !win.isDestroyed() && !win.isFullScreen()) store.setBounds(win.getNormalBounds());
  }, 500);
}

/** 顶栏下面挂当前服务器的页面；管理面板、连不上时只显示桌面端自己的内容 */
function layout(group) {
  const { win, shellView, activeId, managing } = group;
  if (win.isDestroyed() || shellView.webContents.isDestroyed()) return;
  group.barHeight = tabBarHeight(BAR, shellView.webContents.getZoomFactor());
  const { width, height } = win.getContentBounds();
  const title = windows.length > 1 && !managing ? store.server(activeId)?.name : null;
  const caption = title ? title + " · Agent Loft" : "Agent Loft";
  if (win.getTitle() !== caption) win.setTitle(caption);
  const shellBounds = { x: 0, y: 0, width, height };
  if (!sameBounds(group.shellBounds, shellBounds)) {
    group.shellBounds = shellBounds;
    shellView.setBounds(shellBounds);
  }
  const want = !managing && activeId && store.server(activeId) && !rt(activeId).loadFailed && !rt(activeId).connecting ? viewFor(activeId) : null;
  for (const child of win.contentView.children) {
    if (child !== shellView && child !== want) win.contentView.removeChildView(child);
  }
  if (want) {
    const added = !win.contentView.children.includes(want);
    if (added) win.contentView.addChildView(want);
    const y = group.barHeight;
    const pageBounds = { x: 0, y, width, height: Math.max(0, height - y) };
    if (added || group.pageView !== want || !sameBounds(group.pageBounds, pageBounds)) {
      group.pageView = want;
      group.pageBounds = pageBounds;
      want.setBounds(pageBounds);
    }
  } else {
    group.pageView = null;
    group.pageBounds = null;
  }
}

function targetWebContents({ win, shellView, activeId, managing }) {
  const page = activeId && !managing && rt(activeId).view;
  const view = page && win.contentView.children.includes(page) ? page : shellView;
  return view?.webContents ?? null;
}

function showWindow(group) {
  if (!group || group.win.isDestroyed()) return;
  focusCoord.cancel();
  makeCurrent(group);
  bringWindowToFront(group.win, {
    isMac,
    appHidden: isMac ? () => app.isHidden() : undefined,
    appShow: isMac ? () => app.show() : undefined,
  });
}

function showMain() {
  const target = windows.find(isUsableWindow) ?? windows[0];
  if (target) showWindow(target);
}

function select(id, group = windows[0]) {
  if (id) group = owner(id);
  if (!group) return;
  group.activeId = id;
  group.managing = !id;
  if (id) {
    store.setLastActive(id);
    clearUnread(id);
    if (rt(id).status !== "online") void probe(id);
  }
  broadcast();
  if (!group.win.isFocused()) {
    showWindow(group);
    focusCoord.schedulePageFocus(group);
  } else {
    focusCoord.schedulePageFocus(group, { immediate: true });
  }
}

function showManage(what = "manage", group = windows[0]) {
  showWindow(group);
  group.managing = true;
  group.panel = "manage";
  broadcast();
  group.shellView.webContents.send("shell:show", what);
}

function showUsage(group = windows[0]) {
  showWindow(group);
  group.managing = true;
  group.panel = "usage";
  broadcast();
}

/** 在当前窗口排序、拖到另一个窗口或拖出新窗口。只移动视图，保持页面和连接。 */
function moveTab(source, id, target, slot, point) {
  if (!windows.includes(source) || !source.tabs.has(id) || !store.server(id)) return;
  if (target && !windows.includes(target)) return;
  const order = serverOrder();
  if (target) {
    const to = tabIndex(order, target.tabs, id, slot);
    if (to < 0) return;
    store.moveServer(id, to);
    if (target === source) return broadcast();
  } else {
    const size = source.win.getNormalBounds();
    const area = screen.getDisplayNearestPoint(point).workArea;
    if (source.tabs.size === 1) {
      if (!source.win.isFullScreen() && !source.win.isMaximized()) {
        const { x, y } = detachedBounds(point, size, area);
        source.win.setPosition(x, y);
      }
      return;
    }
    // 在小屏幕上也给原窗口留出一条可拖回的标签栏。
    const bounds = detachedBounds(point, size, area, source.win.getContentBounds());
    target = createWindow([], id, bounds);
  }
  takeTab(source, order, id);
  target.tabs.add(id);
  // 先摘下旧窗口里的页面，再挂到新窗口，避免视图同时属于两个父级。
  layout(source);
  target.activeId = id;
  target.managing = false;
  if (!source.tabs.size) source.win.destroy();
  store.setLastActive(id);
  clearUnread(id);
  broadcast();
  if (target.win.isVisible() || target.win.isMinimized()) {
    showWindow(target);
    focusCoord.schedulePageFocus(target);
  }
}

function tabMenu(group, id) {
  if (!group.tabs.has(id)) return;
  const { x, y } = group.win.getContentBounds();
  const items = [{
    label: "移到新窗口", enabled: group.tabs.size > 1,
    click: () => moveTab(group, id, null, 0, { x: x + 168, y: y + 76 }),
  }];
  for (const target of windows) {
    if (target === group) continue;
    const name = store.server(target.activeId)?.name ?? "Agent Loft";
    items.push({
      label: "移到窗口「" + name + "」",
      click: () => moveTab(group, id, target, target.tabs.size),
    });
  }
  Menu.buildFromTemplate(items).popup({ window: group.win });
}

/**
 * 所有服务器某段时间的用量（和网页设置 →「用量」同一个接口，含各服务器本机直接使用的桌面端 / CLI）。
 * 不在线的不去问，连同出错的一起带上原因，界面上注明哪几台没算进去
 */
async function usageOfAll(from, to) {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(String(from)) || !day.test(String(to))) throw new Error("日期格式不对");
  return Promise.all(
    store.servers().map(async (s) => {
      const status = rt(s.id).status;
      if (status !== "online") return { id: s.id, status };
      try {
        const data = await callApi(s.id, `/api/usage?from=${from}&to=${to}`, { timeoutMs: 20_000 });
        return { id: s.id, rows: Array.isArray(data?.rows) ? data.rows : [], users: data?.users ?? {}, admin: !!data?.admin, localUsageIncluded: !!data?.localUsageIncluded };
      } catch (err) {
        // 老版本服务端没有这个接口
        const error = err?.status === 404 ? "服务端版本太旧，没有用量统计" : err instanceof Error ? err.message : String(err);
        return { id: s.id, error };
      }
    }),
  );
}

/** 跳到某台服务器的某条会话（点通知、点菜单栏里的待处理项） */
function openTarget(id, key) {
  if (!store.server(id)) return;
  hidePopover();
  select(id);
  if (key) viewFor(id).webContents.send("page:open", String(key));
}

/** 本机服务端的操作菜单。操作出错时 system.js 记下错误、卡片上显示，这里不用再管 */
function popupLocalMenu(win, pos) {
  if (!win || win.isDestroyed()) return;
  const L = systemState().local;
  if (!L?.service) return;
  const quiet = (p) => void p.catch(() => {});
  Menu.buildFromTemplate([
    // 停了以后「重启」「停止」换成一个「运行」
    ...(L.running
      ? [
          { label: "重启", click: () => quiet(local.restart()) },
          { label: "停止", click: () => quiet(confirmStopLocal(win)) },
        ]
      : [{ label: "运行", click: () => quiet(local.restart()) }]),
    { label: "日志", click: () => local.logs() },
    { label: "卸载", click: () => quiet(confirmUninstallLocal(win)) },
  ]).popup({ window: win, x: Math.round(Number(pos?.x) || 0), y: Math.round(Number(pos?.y) || BAR) });
}

async function confirmStopLocal(win) {
  const { response } = await dialog.showMessageBox(win, {
    type: "warning",
    message: "停止本机服务端？",
    detail: `停掉${THIS_PC}上的 agent-loft，停了以后手机、飞书、其他电脑都连不上它。${
      store.prefs().localWithDesktop ? "下次打开桌面端会自动运行" : "开机自启不取消，下次开机会自动运行"
    }；点「运行」可以马上恢复。配置和会话都不动。`,
    buttons: ["停止", "取消"],
    defaultId: 1,
    cancelId: 1,
  });
  if (response === 0) await local.stop();
}

async function confirmUninstallLocal(win) {
  const { response } = await dialog.showMessageBox(win, {
    type: "warning",
    message: "卸载本机服务端？",
    detail: `和 agent-loft service uninstall 一样：停掉${THIS_PC}上的 agent-loft，并取消开机自启。~/.agent-loft 里的配置和会话都保留，npm 装的程序也还在，以后点「一键安装」或执行 agent-loft service install 就能恢复。`,
    buttons: ["卸载", "取消"],
    defaultId: 1,
    cancelId: 1,
  });
  if (response === 0) await local.uninstall();
}

// ---------- 菜单 ----------

let menuSignature = "";
function rebuildMenu() {
  focusCoord.cancelMenuSync();
  const current = windows[0];
  const { win, activeId, managing, shellView } = current ?? {};
  const list = store.servers();
  const tabs = visibleTabs(current);
  const signature = JSON.stringify([list.map((s) => [s.id, s.name]), win?.id, activeId, managing, tabs]);
  if (signature === menuSignature) return;
  menuSignature = signature;
  const activeWc = () => (activeId && !managing ? viewFor(activeId).webContents : shellView?.webContents);
  const settingsItem = {
    id: "desktop-settings",
    label: "设置…",
    accelerator: "CmdOrCtrl+,",
    click: () => showManage(),
  };
  const checkUpdateItem = {
    label: "检查更新…",
    click: () => {
      showManage("update");
      void checkUpdates({ manual: true });
    },
  };
  const viewMenu = {
    label: "显示",
    submenu: [
      { id: "usage-summary", label: "用量汇总", accelerator: "CmdOrCtrl+Shift+U", click: () => showUsage() },
      { type: "separator" },
      { label: "重新加载", accelerator: "CmdOrCtrl+R", click: () => (activeId && !managing ? refreshPage(activeId) : activeWc()?.reload()) },
      { label: "开发者工具", accelerator: isMac ? "Alt+Command+I" : "Ctrl+Shift+I", click: () => activeWc()?.toggleDevTools() },
      { type: "separator" },
      { role: "resetZoom", label: "实际大小" },
      { role: "zoomIn", label: "放大" },
      { role: "zoomOut", label: "缩小" },
      { type: "separator" },
      { role: "togglefullscreen", label: "全屏" },
    ],
  };
  const shortcuts = new Map(tabs.slice(0, 9).map((id, i) => [id, `CmdOrCtrl+${i + 1}`]));
  const serverMenu = {
    label: "服务器",
    submenu: [
      // 仍可通过菜单定位所有服务器，数字快捷键按当前窗口可见的标签顺序分配。
      ...list.map(s => ({
        label: s.name,
        type: "radio",
        checked: s.id === activeId && !managing,
        accelerator: shortcuts.get(s.id),
        click: () => select(s.id),
      })),
      ...(list.length ? [{ type: "separator" }] : []),
      { label: "添加服务器…", click: () => showManage("add") },
      { label: "立即刷新", click: manualRefresh },
    ],
  };
  if (!isMac) {
    // Windows / Linux：没有 App 菜单，设置、更新、退出放进「文件」；编辑菜单的默认文字是英文，自己写
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: "文件",
          submenu: [
            settingsItem,
            checkUpdateItem,
            { type: "separator" },
            { label: "退出 Agent Loft", accelerator: "Ctrl+Q", click: quit },
          ],
        },
        {
          label: "编辑",
          submenu: [
            { role: "undo", label: "撤销" },
            { role: "redo", label: "重做" },
            { type: "separator" },
            { role: "cut", label: "剪切" },
            { role: "copy", label: "复制" },
            { role: "paste", label: "粘贴" },
            { role: "selectAll", label: "全选" },
          ],
        },
        viewMenu,
        serverMenu,
        {
          label: "帮助",
          submenu: [
            {
              label: "关于 Agent Loft",
              click: () =>
                void dialog.showMessageBox(win, { type: "info", message: "Agent Loft", detail: `桌面端 ${app.getVersion()}\nhttps://github.com/qijieinnet/agent-loft`, buttons: ["好"] }),
            },
          ],
        },
      ]),
    );
    return;
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        role: "appMenu",
        submenu: [
          { role: "about", label: "关于 Agent Loft" },
          checkUpdateItem,
          { type: "separator" },
          settingsItem,
          { type: "separator" },
          { role: "hide", label: "隐藏 Agent Loft" },
          { role: "hideOthers", label: "隐藏其他" },
          { role: "unhide", label: "全部显示" },
          { type: "separator" },
          { label: "退出 Agent Loft", accelerator: "Command+Q", click: quit },
        ],
      },
      { role: "editMenu", label: "编辑" },
      viewMenu,
      serverMenu,
      { role: "windowMenu", label: "窗口" },
    ]),
  );
}

// ---------- 页面发来的（经 preload-page.cjs） ----------

const str = (v, max) => String(v ?? "").slice(0, max);
/** 通知对象要留着引用，否则被回收后点击没反应；同一个 tag 只留最新一条 */
const liveNotices = new Map();

ipcMain.on("page:notify", (e, notice) => {
  const id = pageOwner(e);
  const server = id && store.server(id);
  if (!server) return;
  const key = str(notice?.key, 300);
  const tag = `${id}:${str(notice?.tag, 200)}`;
  if (!lookingAt(id)) addUnread(id);
  if (!Notification.isSupported()) return;
  liveNotices.get(tag)?.close();
  const title = str(notice?.title, 120) || "Agent Loft";
  const multi = store.servers().length > 1;
  const note = new Notification({
    // 副标题只有 macOS 有；其他平台把服务器名接在标题后面
    title: multi && !isMac ? `${title} · ${server.name}` : title,
    subtitle: multi && isMac ? server.name : undefined,
    body: str(notice?.body, 300),
  });
  note.on("click", () => openTarget(id, key));
  note.on("close", () => liveNotices.get(tag) === note && liveNotices.delete(tag));
  liveNotices.set(tag, note);
  note.show();
});

ipcMain.on("page:state", (e, state) => {
  const id = pageOwner(e);
  if (id) setPageState(id, state);
});

// 老版本页面：自己查了额度报上来
ipcMain.on("page:quota", (e, quotas) => {
  const id = pageOwner(e);
  if (id) setPageQuota(id, quotas);
});

// 新版页面：额度由这边统一查好推过去。页面加载完来要一次；点了侧栏的额度要求刷新
ipcMain.on("page:quota-want", (e) => {
  const id = pageOwner(e);
  if (id) pageWantsQuota(id);
});

// 页面上改了服务端端口：把存着的地址换成新端口再重新打开。只认同一台主机、同一个协议，只换端口
ipcMain.on("page:moved", (e, url) => {
  const id = pageOwner(e);
  const server = id && store.server(id);
  if (!server) return;
  let next;
  let cur;
  try {
    next = new URL(String(url));
    cur = new URL(server.url);
  } catch {
    return;
  }
  if (next.protocol !== cur.protocol || next.hostname !== cur.hostname || next.port === cur.port) return;
  try {
    store.updateServer(id, { url: next.origin });
  } catch (err) {
    console.error("[服务器] 改端口后更新地址失败:", err);
    return;
  }
  dispose(id);
  viewFor(id);
  broadcast();
  void probe(id);
});

ipcMain.on("page:quota-refresh", (e) => {
  const id = pageOwner(e);
  if (id) void refreshQuota([id], { full: true });
});

/**
 * 要不要在向导里直接设密码：服务端还没设过，而且这边读得到设置码。
 * 读不到的（比如 Windows 上服务端跑在 WSL 里，配置目录不在这边）交给服务端自己的页面去设
 */
const canSetupHere = (status) => status.needsSetup && !!readSetupToken();

// ---------- 主窗口和菜单栏面板发来的（经 preload-shell.cjs） ----------

/** 只接受桌面端自己的本地页面 */
function fromShell(e) {
  const wc = e.sender;
  return e.senderFrame === wc.mainFrame && e.senderFrame?.url.startsWith("file://") &&
    (windowFor(wc) || wc === popoverWebContents() || wc === detailPopoverWebContents());
}

// 有窗口上下文的处理器使用普通方法，this 由 IPC 发送者确定。
const calls = {
  select(id) { select(id ?? null, this); },
  manage() {
    hidePopover();
    showManage("manage", this);
  },
  toggleUsage() {
    if (this.managing && this.panel === "usage" && this.activeId) select(this.activeId);
    else showUsage(this);
  },
  toggleManage() {
    if (this.managing && this.panel === "manage" && this.activeId) select(this.activeId);
    else showManage("manage", this);
  },
  showUsage() {
    hidePopover();
    showUsage(this);
  },
  showMain: () => {
    hidePopover();
    showMain();
  },
  open: (id, key) => openTarget(id, key),
  moveTab(id, to) { moveTab(this, id, this, to); },
  tabMenu(id) { tabMenu(this, id); },

  addServer(name, url, auth, icon) {
    const server = store.addServer(name, url, icon);
    // 认证设置要在页面第一次加载前就位，不然第一下就被网关拦住
    if (auth) {
      try {
        store.updateAuth(server.id, auth);
      } catch (err) {
        store.removeServer(server.id);
        throw err;
      }
    }
    this.tabs.add(server.id);
    viewFor(server.id);
    select(server.id);
    return server.id;
  },
  updateServer: (id, values, auth) => {
    const { urlChanged } = store.updateServer(id, { name: values?.name, url: values?.url, icon: values?.icon });
    const authChanged = auth ? store.updateAuth(id, auth) : false;
    if (urlChanged) {
      dispose(id);
      viewFor(id);
    } else if (authChanged) {
      void applyAuth(id);
    }
    broadcast();
  },
  async removeServer(id) {
    const { win } = this;
    const server = store.server(id);
    if (!server) return false;
    const { response } = await dialog.showMessageBox(win, {
      type: "warning",
      message: `移除「${server.name}」？`,
      detail: "会同时清掉这台服务器在桌面端的登录状态。服务器本身和上面的会话不受影响。",
      buttons: ["移除", "取消"],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return false;
    const group = owner(id);
    if (!group) return false;
    takeTab(group, serverOrder(), id);
    dispose(id, { clearData: true });
    store.removeServer(id);
    if (!group.tabs.size && windows.length > 1) group.win.destroy();
    else if (!group.activeId) {
      group.managing = true;
      group.panel = "manage";
    }
    broadcast();
    return true;
  },
  moveServer: (id, to) => {
    store.moveServer(id, Number(to));
    broadcast();
  },
  reload: (id) => reload(id),
  refreshPage: (id) => refreshPage(id),
  trustCert: (id) => trustCert(id),
  refresh: manualRefresh,
  usage: (from, to) => usageOfAll(from, to),

  setPref: (key, value) => {
    // 要同时改服务端的开机自启，失败时设置不变，错误显示在本机服务端卡片上
    if (key === "localWithDesktop") return void local.setWithDesktop(!!value);
    store.setPref(key, value);
    if (key === "openAtLogin") setOpenAtLogin(!!value);
    if (key === "quotaRefreshMin") scheduleQuota();
    if (key === "autoUpdate" || key === "updateCheckHours") scheduleUpdates();
    broadcast();
  },
  /** 合盖不休眠：弹系统管理员密码框；取消了状态就不变 */
  setLidGuard: (on) => awake?.setLidGuard(!!on),
  /** 合盖不休眠已经开着、但还没装免密规则：再授权一次补上，定时休眠才能自己临时关掉它去睡 */
  authorizeLid: () => awake?.setLidGuard(true, { force: true }),
  refreshLidGuard: () => awake?.refreshLid(),

  // ---- 苹果应用（见 apple.js） ----
  appleEnable: (signing) => apple?.enable(signing),
  async appleDisable() {
    const { win } = this;
    const { response } = await dialog.showMessageBox(win, {
      type: "warning",
      message: "断开苹果应用？",
      detail: "会撤销系统给 Agent Loft Bridge 的授权，删掉 Bridge 和本机签名证书。智能体之后就读写不了这些数据了，日历、提醒事项、备忘录本身的内容不受影响。",
      buttons: ["断开", "取消"],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return false;
    await apple?.disable();
    return true;
  },
  async appleResign(signing) {
    const { win } = this;
    const { response } = await dialog.showMessageBox(win, {
      type: "warning",
      message: signing === "adhoc" ? "改成不用证书签名？" : "改成用本机证书签名？",
      detail: `换签名方式后系统会把 Bridge 当成新程序，日历、提醒事项、备忘录都要重新授权一次。${signing === "adhoc" ? "本机签名证书会删掉。" : ""}`,
      buttons: ["更换", "取消"],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return false;
    await apple?.resign(signing);
    return true;
  },
  appleRequest: (kind) => apple?.request(String(kind)),
  appleOpenPrivacy: (kind) => apple?.openPrivacy(String(kind)),
  appleConfirmWrites: (on) => apple?.setConfirmWrites(!!on),
  appleService: (name, on) => apple?.setService(String(name), !!on),
  appleRefresh: () => apple?.refresh(),
  appleMcpScope: (scope) => apple?.mcp.setScope(scope === "lan" ? "lan" : "local"),
  appleMcpPort: (port) => apple?.mcp.setPort(port),
  async appleMcpRegenerate() {
    const { win } = this;
    const { response } = await dialog.showMessageBox(win, {
      type: "warning",
      message: "重新生成 MCP token？",
      detail: "旧的 token 马上失效，已经配好的智能体（agent-loft 的 MCP 设置、Claude Code 等）都要换成新的才能继续用。",
      buttons: ["重新生成", "取消"],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return false;
    apple?.mcp.regenerate();
    return true;
  },
  /**
   * 复制接入信息到剪贴板。token 只在主进程里，不经过界面。
   * what：token 只要 token；header 请求头那一行；claude 一条 claude mcp add 命令；json 通用的 mcpServers 配置
   */
  appleMcpCopy: (what, url) => {
    const m = apple?.mcp.state();
    const token = apple?.mcp.token();
    if (!m || !token) throw new Error("MCP 服务还没准备好");
    // 只能是我们自己给出的地址之一
    const target = [m.localUrl, ...m.lanUrls].includes(url) ? url : m.localUrl;
    const text = {
      token,
      header: `Bearer ${token}`,
      claude: `claude mcp add --transport http apple ${target} --header "Authorization: Bearer ${token}"`,
      json: JSON.stringify({ mcpServers: { apple: { type: "http", url: target, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
    }[what];
    if (!text) throw new Error("不支持的格式");
    clipboard.writeText(text);
    return true;
  },

  // ---- 首次启动向导、本机服务端 ----
  finishOnboarding: (selectId) => {
    store.setOnboarded();
    if (selectId && store.server(selectId)) select(selectId);
    else broadcast();
  },
  localRefresh: () => refreshLocal(),
  /** 一键安装本机服务端：在终端里装（npm + launchd / systemd），装好后自动加进列表 */
  async localInstall() {
    await local.install();
    const status = await refreshLocal();
    return { id: ensureLocalServer(this), needsSetup: canSetupHere(status) };
  },
  /** 本机已经有服务端在跑：直接加进列表 */
  async localConnect() {
    const status = await refreshLocal();
    if (!status.running) throw new Error("本机的服务端没有在运行");
    return { id: ensureLocalServer(this), needsSetup: canSetupHere(status) };
  },
  /** 首次设置登录密码：设置码直接从 ~/.agent-loft 里读，用户不用去翻日志 */
  async localSetup(password) {
    const token = readSetupToken();
    if (!token) throw new Error("没找到设置码：服务端可能已经设置过密码了，直接在页面上登录就行");
    const id = ensureLocalServer(this);
    await callApi(id, "/api/setup", { method: "POST", body: { token, password: String(password ?? "") } });
    await refreshLocal();
    reload(id);
    return { id };
  },
  /** 本机服务端卡片的「更多」：重启 / 停止 / 日志 / 卸载（停了的时候前两个换成运行） */
  localMenu(pos) { popupLocalMenu(this.win, pos); },

  // ---- Agent 环境（任意服务器） ----
  agentHealth: (id, refresh) => callApi(id, `/api/agents/health${refresh ? "?refresh=1" : ""}`),
  /** 在服务器上装 Codex：服务端自己执行（Homebrew 或 npm），本机、远程都行 */
  installCodex: (id) => callApi(id, "/api/agents/codex/install", { method: "POST", timeoutMs: 11 * 60_000 }),
  /** 登录要在浏览器里点，只能在本机：打开终端 */
  loginAgent: async (agent) => {
    const id = localServerId();
    let sdkClaude = null;
    if (agent === "claude" && id) {
      // 系统里没装 Claude Code 时，用服务端 SDK 自带的那个 claude 登录（同一个程序）
      const health = await callApi(id, "/api/agents/health").catch(() => null);
      const cmd = health?.agents?.find((a) => a.id === "claude")?.fix?.commands?.[0];
      if (cmd) sdkClaude = cmd.replace(/^"(.*)"$/, "$1").replace(/\\(["\\$`])/g, "$1");
    }
    await loginAgent(agent, sdkClaude);
  },

  // ---- 服务端版本 ----
  checkServerVersion: (id) => refreshServerVersion(id, true),
  upgradeServer: (id) => upgradeServer(id),

  // ---- 更新 ----
  checkUpdates: () => checkUpdates({ manual: true }),
  applyUpdate: () => applyUpdate(quit),

  popoverResize: (height) => popoverResize(Number(height) || 0),
  showMetricDetail: (id, anchor) => {
    const serverId = typeof id === "string" && store.server(id) ? id : null;
    if (!serverId) return;
    showMetricDetail(serverId, anchor, { ...snapshot(), metricDetailId: serverId });
  },
  hideMetricDetail: (immediate) => hideMetricDetail(!!immediate),
  metricDetailResize: (height) => metricDetailResize(Number(height) || 0),
  quit: () => quit(),
};

ipcMain.handle("shell:state", (e) => (fromShell(e) ? snapshot(windowFor(e.sender)) : null));
ipcMain.handle("shell:call", async (e, method, ...args) => {
  if (!fromShell(e) || !Object.hasOwn(calls, method)) throw new Error("不支持的操作");
  return calls[method].apply(windowFor(e.sender) ?? windows[0], args);
});

ipcMain.on("shell:tab-rects", (e, rects) => {
  const group = windowFor(e.sender);
  if (!group || !fromShell(e) || !Array.isArray(rects) || rects.length !== group.tabs.size) return;
  if (!rects.every(r => Number.isFinite(r?.left) && Number.isFinite(r?.right))) return;
  group.tabRects = rects;
  if (group.barHeight !== tabBarHeight(BAR, e.sender.getZoomFactor())) layout(group);
});

ipcMain.on("shell:tab-drag", (e, phase, id, x, y) => {
  const group = windowFor(e.sender);
  if (group && fromShell(e)) tabDrag.handle(group, phase, id, x, y);
});

// ---------- 定时刷新 ----------

let quotaTimer = null;
function scheduleQuota() {
  clearInterval(quotaTimer);
  quotaTimer = setInterval(() => refreshAll({ quota: true }), store.prefs().quotaRefreshMin * 60_000);
}

function manualRefresh() {
  refreshAll({ quota: true, metrics: true });
}

let popoverOpen = false;
let suspended = false;
let locked = false;
let metricsTimer = null;
let metricsInterval = 0;
let pollingIds = new Set();

// 状态广播频繁。只在间隔变化时重设计时器，新增目标或打开面板时补拉过期数据。
function scheduleMetrics(list, opening = false) {
  const { trayMetricItems, metricsRefreshSec } = store.prefs();
  const items = isMac ? trayMetricItems : [];
  const active = !quitting && !suspended && !locked && (popoverOpen || items.length);
  const targets = active ? metricTargets(list, items, popoverOpen) : [];
  const stale = targets.filter(s => (opening || !pollingIds.has(s.id)) && Date.now() - (s.metricsAt ?? 0) > 3000);
  pollingIds = new Set(targets.map(s => s.id));
  if (stale.length) void refreshMetrics(stale.map(s => s.id));

  const interval = pollingIds.size ? metricsRefreshSec * 1000 : 0;
  if (interval === metricsInterval) return;
  clearInterval(metricsTimer);
  metricsInterval = interval;
  metricsTimer = interval ? setInterval(() => void refreshMetrics([...pollingIds]), interval) : null;
}

// ---------- 启动和退出 ----------

function registerMacAppIcon() {
  if (!isMac || !app.isPackaged) return;
  const bundle = path.resolve(process.resourcesPath, "../..");
  if (bundle.startsWith("/Volumes/") || bundle.includes("/AppTranslocation/")) return;
  const key = "AgentLoftRegisteredAppIcon";
  const registration = JSON.stringify([bundle, app.getVersion()]);
  try {
    if (systemPreferences.getUserDefault(key, "string") === registration) return;
    // 通知中心左侧的图标由 macOS 从应用包读取。升级后先刷新本应用的登记，再开始收通知。
    const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    execFileSync(lsregister, ["-f", bundle], { stdio: "ignore", timeout: 2000 });
    systemPreferences.setUserDefault(key, "string", registration);
  } catch (err) {
    console.warn("刷新 macOS 应用登记失败", err.message);
  }
}

function quit() {
  quitting = true;
  app.quit();
}

app.on("before-quit", () => {
  quitting = true;
  focusCoord.dispose();
  scheduleMetrics([]);
});
// 「只在桌面端运行时运行」：桌面端退出（包括关机、注销、更新后重启）时停掉本机服务端
app.on("will-quit", () => local.stopWithDesktop());
app.on("second-instance", showMain);
app.on("activate", (_event, hasVisibleWindows) => {
  const action = shouldRestoreOnActivate(windows, hasVisibleWindows);
  if (action === "show-main") showMain();
  else if (action === "unhide-app" && isMac) app.show();
});
// 窗口全关了也不退出：菜单栏 / 托盘图标还在
app.on("window-all-closed", () => {});

app.whenReady().then(() => {
  app.setName("Agent Loft");
  registerMacAppIcon();
  loadStore();
  syncOpenAtLogin(store.prefs().openAtLogin);
  void refreshLocal().then(() => local.startWithDesktop());
  awake = createAwake({
    prefs: () => store.prefs(),
    sessionActive: localSessionActive,
    handled: () => store.sleepHandled(),
    setHandled: (id, due) => store.setSleepHandled(id, due),
    lidLifted: () => store.lidLifted(),
    setLidLifted: (on) => store.setLidLifted(on),
    onChange: () => broadcast(),
  });
  apple = isMac ? createApple({ onChange: () => broadcast() }) : null;

  // 锁屏和休眠可能重叠，两个条件都解除后才继续轮询。
  for (const event of ["suspend", "resume", "lock-screen", "unlock-screen"]) {
    powerMonitor.on(event, () => {
      if (event === "suspend" || event === "resume") suspended = event === "suspend";
      else locked = event === "lock-screen";
      scheduleMetrics(snapshot().servers);
    });
  }

  createTray({
    showMain,
    refresh: manualRefresh,
    quit,
    onPopoverHidden: () => {
      if (!popoverOpen) return;
      popoverOpen = false;
      scheduleMetrics(snapshot().servers);
    },
    onPopoverShown: () => {
      popoverOpen = true;
      const state = snapshot();
      popoverWebContents()?.send("shell:state", state);
      scheduleMetrics(state.servers, true);
      // 面板打开时，过时超过一分钟的额度顺手刷一下（同一个账号只问一台）
      const stale = store.servers().filter((s) => {
        const r = rt(s.id);
        return r.status === "online" && Date.now() - (r.quotaAt ?? 0) > 60_000;
      });
      if (stale.length) void refreshQuota(stale.map((s) => s.id));
    },
  });

  // 所有服务器的页面一启动就在后台加载好：没点开过的服务器也能收到通知
  for (const s of store.servers()) viewFor(s.id);
  const last = store.lastActive();
  const activeId = last && store.server(last) ? last : (store.servers()[0]?.id ?? null);
  createWindow(serverOrder(), activeId);
  broadcast();
  refreshAll();
  scheduleQuota();
  // 在线状态每分钟看一次（只打公开的 /api/me）
  setInterval(() => {
    followLocalPort();
    refreshAll();
  }, 60_000);
  scheduleUpdates();
  if (app.isPackaged && store.prefs().autoUpdate && !smoke) setTimeout(() => void checkUpdates(), 15_000);
  if (smoke) void runSmoke({ openPopover: openPopoverForTest });
});
