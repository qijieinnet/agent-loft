// Agent Loft 桌面端（macOS 为主，也打 Windows、Linux 包）。
//
// 无顶栏全窗口模式：主窗口直接从 y=0 100% 铺满主入口 Web 界面（macOS 使用 hiddenInset 红绿灯，
// 由 Web 侧在侧栏顶部避让并提供拖动区）；多服务器切换与「全部」融合模式完全由 Web 端承接。
// 支持 ⌘N / Ctrl+N 新开独立全窗口（共享登录态、各自独立浏览不同会话）；桌面端专属设置与用量汇总
// 通过系统菜单（⌘, / ⌘⇧U）或托盘菜单以独立原生窗口打开；菜单栏/托盘仍常驻提供各服额度、设备资源与待处理。
import { app, BaseWindow, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, Notification, powerMonitor, screen, systemPreferences, WebContentsView } from "electron";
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
  createExtraView,
  directorySyncRuntime,
  dispose,
  inheritRemoteCookies,
  monitoredServer,
  monitoredServers,
  openLocalNetworkPrivacy,
  pageOwner,
  pageWantsQuota,
  primaryDirectoryRuntime,
  probe,
  pruneNonPrimaryViews,
  publicState,
  refreshAll,
  refreshMetrics,
  refreshPage,
  refreshQuota,
  reload,
  refreshServerVersion,
  rt,
  servers,
  setMonitoredContext,
  setPageQuota,
  setPageState,
  syncDirectory,
  syncPrimaryDirectory,
  trustCert,
  upgradeServer,
  viewFor,
} from "./servers.js";
import { resolveLocalMatch, transposeDirectory } from "./directory-sync.js";
import { metricTargets } from "./metric-selection.js";
import {
  bringWindowToFront,
  centeredBoundsOnArea,
  clampBoundsToWorkAreas,
  createFocusCoordinator,
  demoteWindow,
  isUsableWindow,
  isValidContentBounds,
  sameBounds,
  shouldRestoreOnActivate,
  shouldSaveWindowBounds,
} from "./window-focus.js";
import { loadStore, store } from "./store.js";
import { applyUpdate, checkUpdates, local, loginAgent, refreshLocal, scheduleUpdates, system, systemState } from "./system.js";
import { runSmoke, prepareSmoke, smoke } from "./smoke.js";
import {
  createTray,
  defaultTrayBounds,
  detailPopoverWebContents,
  disposeTrayPopovers,
  hideMetricDetail,
  hidePopover,
  isWindowsTaskbarDark,
  metricDetailId,
  metricDetailResize,
  openPopoverForTest,
  popoverResize,
  popoverWebContents,
  refreshWindowsTaskbarTheme,
  setTrayQuota,
  setTrayUnread,
  showMetricDetail,
  showPopoverAtRect,
} from "./tray.js";
import {
  destroyWinWidget,
  initWinWidget,
  syncWinWidget,
  winWidgetClick,
  winWidgetContextMenu,
  winWidgetEnter,
  winWidgetLeave,
  winWidgetSnapshot,
  winWidgetWebContents,
} from "./win-widget.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
/** 「这台 Mac」/「这台电脑」 */
const THIS_PC = isMac ? "这台 Mac" : "这台电脑";

// 按最近获得焦点的顺序排列。主窗口直接铺满主入口 Web 界面；⌘N 窗口共享登录 session、各自独立浏览。
// shellView（本地兜底页/向导）按需创建，一旦切入正常 Web 页面则延迟自动销毁，避免常驻多余 Chromium 渲染进程。
/** @typedef {{ win: BaseWindow, shellView: WebContentsView | null, shellReleaseTimer: ReturnType<typeof setTimeout> | null,
 * isPrimary: boolean, shown: boolean, initialShowTimer: ReturnType<typeof setTimeout> | null, allowAutoShow: boolean,
 * extraView: WebContentsView | null, extraServerId: string | null,
 * pageView: WebContentsView | null, viewBounds: Electron.Rectangle | null,
 * showingPage: boolean }} AppWindow */
/** @type {AppWindow[]} */
const windows = [];
/** 独立原生「桌面端设置 / 用量汇总」窗口（按需创建，关闭即销毁） */
/** @type {{ win: BaseWindow, shellView: WebContentsView, panel: "manage" | "usage" } | null} */
let utilityWin = null;

const windowForShell = (wc) => windows.find((w) => w.shellView && !w.shellView.webContents.isDestroyed() && w.shellView.webContents === wc);
const windowForPage = (wc) => windows.find((w) => w.pageView?.webContents === wc || w.extraView?.webContents === wc);
const focusCoord = createFocusCoordinator({
  getCurrent: () => windows[0] ?? null,
  getTargetWebContents: targetWebContents,
  onMenuSync: () => rebuildMenu(),
});
let quitting = false;

// 开发时用另一个配置目录，不碰日常在用的那份
if (process.env.AGENT_LOFT_DESKTOP_HOME) app.setPath("userData", path.resolve(process.env.AGENT_LOFT_DESKTOP_HOME));
if (smoke) prepareSmoke();

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else if (isWin) {
  // Windows 的通知要认 AppUserModelID，和安装程序建的快捷方式一致（package.json 的 build.appId）
  app.setAppUserModelId("com.qijieinnet.agentloft");
}

// ---------- 状态 ----------

/** 主窗口打开的主入口服务器：优先上次设定的主入口，其次本机，最后列表第一台 */
function primaryServerId() {
  const last = store.lastActive();
  if (last && store.server(last)) return last;
  const loc = localServerId();
  if (loc) return loc;
  return store.servers()[0]?.id ?? null;
}

function shellWindowState(wc) {
  if (utilityWin && utilityWin.shellView.webContents === wc) {
    return {
      mode: "utility",
      activeId: primaryServerId(),
      primaryId: primaryServerId(),
      managing: true,
      panel: utilityWin.panel,
      fullscreen: !utilityWin.win.isDestroyed() && utilityWin.win.isFullScreen(),
    };
  }
  const group = wc ? windowForShell(wc) : windows[0];
  return {
    mode: "fallback",
    activeId: primaryServerId(),
    primaryId: primaryServerId(),
    managing: false,
    panel: "manage",
    fullscreen: !!group && !group.win.isDestroyed() && group.win.isFullScreen(),
  };
}

/** 计算当前方案 A+ 跨服目录同步状态与转置后的本机融合目录 */
function effectiveSyncedDirectory() {
  const hubId = store.prefs().directoryHubId;
  const hubServer = hubId ? store.server(hubId) : null;
  const localId = localServerId();
  const localServer = localId ? store.server(localId) : null;
  const primaryId = primaryServerId();
  const runtime = directorySyncRuntime();
  if (!hubServer || !localServer || hubId === localId) {
    return {
      hubId: null,
      active: false,
      needsLocalPrimary: false,
      status: "idle",
      syncing: false,
      error: null,
      fetchedAt: 0,
      match: { id: null, source: null },
      rawList: [],
      transposed: null,
    };
  }
  const cache = store.directoryCache(hubId);
  const match = resolveLocalMatch({
    directory: cache,
    localServer,
    localInstanceId: rt(localId).instanceId,
    probedMatchId: cache?.probedLocalMatchId ?? null,
    manualLocalMatchId: cache?.manualLocalMatchId ?? null,
  });
  const active = primaryId === localId;
  const transposed = transposeDirectory({
    localServer,
    hubServer,
    directory: cache,
    localMatchId: match.id,
  });
  const status = runtime.hubId === hubId && runtime.status !== "idle"
    ? runtime.status
    : cache?.fetchedAt
      ? "cached"
      : "idle";
  return {
    hubId,
    hubName: hubServer.name,
    active,
    needsLocalPrimary: !active,
    status,
    syncing: runtime.hubId === hubId && runtime.syncing,
    error: runtime.hubId === hubId ? runtime.error : null,
    fetchedAt: cache?.fetchedAt ?? 0,
    match,
    rawList: cache?.list ?? [],
    transposed,
  };
}

function directoryPayloadForPage() {
  const info = effectiveSyncedDirectory();
  if (info.active && info.transposed) {
    return { mode: "synced", servers: info.transposed };
  }
  return { mode: "none", servers: null };
}

function pushDirectoryToWindows() {
  const pid = primaryServerId();
  if (!pid) return;
  const payload = directoryPayloadForPage();
  const mainWc = rt(pid).view?.webContents;
  if (mainWc && !mainWc.isDestroyed()) mainWc.send("page:servers", payload);
  for (const group of windows) {
    if (group.extraServerId !== pid) continue;
    const wc = group.extraView?.webContents;
    if (wc && !wc.isDestroyed()) wc.send("page:servers", payload);
  }
}

function triggerDirectorySync({ force = false } = {}) {
  const pid = primaryServerId();
  if (pid && store.server(pid)) {
    void syncPrimaryDirectory(pid, { force });
  }
  const hubId = store.prefs().directoryHubId;
  const localId = localServerId();
  if (!hubId || !localId || hubId === localId || !store.server(hubId)) return;
  void syncDirectory(hubId, { primaryId: pid, localId });
}

/** 同步完整监控列表（主入口 + 主入口目录/中心目录同步出来的远端服务器） */
function syncMonitoredList({ probeNew = false } = {}) {
  const pid = primaryServerId();
  const ds = effectiveSyncedDirectory();
  const list = setMonitoredContext({
    primaryId: pid,
    syncedDirectory: ds.active ? ds.transposed : null,
  });
  if (probeNew) {
    for (const s of list) {
      if (s.id !== pid && rt(s.id).status === "unknown") void probe(s.id);
    }
  }
  return list;
}

function primaryDirectoryState() {
  const pid = primaryServerId();
  const cache = pid ? store.directoryCache(pid) : null;
  const runtime = primaryDirectoryRuntime();
  const status = runtime.primaryId === pid && runtime.status !== "idle"
    ? runtime.status
    : cache?.fetchedAt
      ? "cached"
      : "idle";
  return {
    primaryId: pid,
    status,
    syncing: runtime.primaryId === pid && runtime.syncing,
    error: runtime.primaryId === pid ? runtime.error : null,
    fetchedAt: cache?.fetchedAt ?? 0,
    count: cache?.list?.length ?? 0,
  };
}

function snapshot(wc = null) {
  const list = syncMonitoredList();
  return {
    servers: list.map((s) => ({
      id: s.id,
      name: s.name,
      icon: s.icon ?? null,
      url: s.url,
      source: s.source,
      isPrimary: !!s.isPrimary,
      remoteId: s.remoteId ?? null,
      trusted: !!s.certFingerprint,
      authDomains: s.authDomains ?? [],
      // Secret 不出主进程，界面只知道有没有配
      serviceTokenId: s.serviceToken?.clientId ?? null,
      ...publicState(s.id),
    })),
    storedServers: store.servers().map((s) => ({
      id: s.id,
      name: s.name,
      icon: s.icon ?? null,
      url: s.url,
      trusted: !!s.certFingerprint,
      authDomains: s.authDomains ?? [],
      serviceTokenId: s.serviceToken?.clientId ?? null,
      ...publicState(s.id),
    })),
    ...shellWindowState(wc),
    prefs: store.prefs(),
    version: app.getVersion(),
    onboarded: store.onboarded(),
    localId: localServerId(),
    primaryDirectory: primaryDirectoryState(),
    directorySync: effectiveSyncedDirectory(),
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
  disposePrimaryAndReload(server.id);
}

function disposePrimaryAndReload(id) {
  dispose(id);
  for (const group of windows) {
    if (group.extraServerId === id && group.extraView) {
      if (!group.extraView.webContents.isDestroyed()) group.extraView.webContents.close();
      group.extraView = null;
      group.extraServerId = null;
    }
  }
  if (store.server(id)) {
    if (primaryServerId() === id) viewFor(id);
    void probe(id);
  }
  broadcast();
}

/** 本机服务端还不在列表里就加上，叫「本机」 */
function ensureLocalServer() {
  const existing = localServerId();
  if (existing) return existing;
  const server = store.addServer("本机", localUrl(), "💻");
  if (!store.lastActive()) store.setLastActive(server.id);
  syncMonitoredList();
  if (primaryServerId() === server.id) viewFor(server.id);
  broadcast();
  return server.id;
}

// ---------- 防休眠（见 awake.js） ----------

function localSessionActive() {
  const id = localServerId();
  const r = id ? rt(id) : null;
  return !!r && r.status === "online" && (r.busy > 0 || r.pending.length > 0);
}

/** @type {ReturnType<typeof createAwake> | null} 在 app ready 之后才建（要用 powerMonitor） */
let awake = null;
/** @type {ReturnType<typeof createApple> | null} 连接苹果应用（见 apple.js），只有 macOS */
let apple = null;

function anyWindowFullscreen() {
  const mainFs = windows.some((g) => !g.win.isDestroyed() && g.win.isFullScreen());
  const utilFs = !!utilityWin && !utilityWin.win.isDestroyed() && utilityWin.win.isFullScreen();
  return mainFs || utilFs;
}

function updateTray(state) {
  const { trayItems, trayBarMode, trayMetricItems, winWidgetMode } = state.prefs;
  const useBarTrays = isMac || (isWin && winWidgetMode === "tray");
  void setTrayQuota(state.servers, trayItems, trayBarMode, trayMetricItems, { enabled: useBarTrays });
  if (isWin) {
    syncWinWidget({
      servers: state.servers,
      prefs: state.prefs,
      dark: isWindowsTaskbarDark(),
      trayBounds: defaultTrayBounds(),
      suppressed: quitting || suspended || locked || anyWindowFullscreen(),
    });
  }
}

function broadcast() {
  awake?.evaluate();
  const base = snapshot();
  for (const group of windows) {
    const wc = group.shellView && !group.shellView.webContents.isDestroyed() ? group.shellView.webContents : null;
    if (wc) wc.send("shell:state", { ...base, ...shellWindowState(wc) });
    layout(group);
  }
  if (utilityWin && !utilityWin.shellView.webContents.isDestroyed()) {
    const uwc = utilityWin.shellView.webContents;
    uwc.send("shell:state", { ...base, ...shellWindowState(uwc) });
  }
  for (const wc of [popoverWebContents(), detailPopoverWebContents()]) {
    if (wc && !wc.isDestroyed()) wc.send("shell:state", base);
  }
  const unread = base.servers.reduce((n, s) => n + s.unread, 0);
  if (isMac) app.dock?.setBadge(unread ? String(unread) : "");
  else if (process.platform === "linux") app.setBadgeCount(unread);
  setTrayUnread(unread);
  updateTray(base);
  scheduleMetrics(base.servers);
  rebuildMenu();
}

servers.on("change", broadcast);
servers.on("primary-directory-change", () => {
  syncMonitoredList({ probeNew: true });
  broadcast();
});
servers.on("directory-change", () => {
  syncMonitoredList({ probeNew: true });
  pushDirectoryToWindows();
  broadcast();
});
servers.on("auth-popup-closed", () => triggerDirectorySync({ force: true }));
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

servers.on("access-expired", (id) => {
  const server = monitoredServer(id);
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
  if (!lookingAtPrimary()) addUnread(id);
});

// ---------- 主窗口（无顶栏全窗口 Web）与 ⌘N 多窗口 ----------

function lookingAtPrimary() {
  const front = windows[0];
  return !!front && !front.win.isDestroyed() && front.showingPage && front.win.isFocused();
}

function makeCurrent(group, { deferMenu = false } = {}) {
  const index = windows.indexOf(group);
  if (index <= 0) return;
  windows.splice(index, 1);
  windows.unshift(group);
  if (deferMenu) focusCoord.scheduleMenuSync();
  else rebuildMenu();
}

function sendFullscreen(group) {
  if (!group || group.win.isDestroyed()) return;
  const fs = group.win.isFullScreen();
  const wc = group.pageView?.webContents;
  if (wc && !wc.isDestroyed()) wc.send("page:fullscreen", fs);
}

function visibleWorkAreas() {
  const primary = screen.getPrimaryDisplay().workArea;
  const others = screen
    .getAllDisplays()
    .map((d) => d.workArea)
    .filter((a) => !sameBounds(a, primary));
  return [primary, ...others];
}

function revealInitialWindow(group) {
  clearTimeout(group.initialShowTimer);
  group.initialShowTimer = null;
  if (group.shown || group.win.isDestroyed()) return;
  group.shown = true;
  if (!group.allowAutoShow) return;
  makeCurrent(group);
  layout(group);
  group.win.show();
}

function cancelShellRelease(group) {
  if (!group?.shellReleaseTimer) return;
  clearTimeout(group.shellReleaseTimer);
  group.shellReleaseTimer = null;
}

function releaseShellView(group) {
  cancelShellRelease(group);
  const sv = group?.shellView;
  if (!sv) return;
  group.shellView = null;
  if (!group.win.isDestroyed() && group.win.contentView.children.includes(sv)) {
    group.win.contentView.removeChildView(sv);
  }
  if (!sv.webContents.isDestroyed()) sv.webContents.close();
}

/** 窗口切入正常 Web 视图后延迟释放隐藏的本地兜底页，释放一个常驻 Chromium 渲染进程 */
function scheduleShellRelease(group) {
  if (!group?.shellView || group.shellReleaseTimer) return;
  group.shellReleaseTimer = setTimeout(() => {
    group.shellReleaseTimer = null;
    if (!group.win.isDestroyed() && group.showingPage && group.shellView) {
      releaseShellView(group);
    }
  }, 2000);
}

function ensureShellView(group) {
  cancelShellRelease(group);
  if (group.shellView && !group.shellView.webContents.isDestroyed()) return group.shellView;
  const shellView = new WebContentsView({
    webPreferences: {
      preload: path.join(here, "preload-shell.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      ...(isMac ? { transparent: true } : {}),
    },
  });
  group.shellView = shellView;
  shellView.webContents.setZoomMode("isolated");
  shellView.setBackgroundColor(isMac ? "#00000000" : nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#ffffff");
  shellView.webContents.once("did-finish-load", () => {
    if (!shellView.webContents.isDestroyed()) {
      shellView.webContents.send("shell:state", snapshot(shellView.webContents));
    }
    revealInitialWindow(group);
  });
  void shellView.webContents.loadFile(path.join(here, "shell/index.html"), { query: { mode: "fallback" } });
  return shellView;
}

function createWindow({ isPrimary = windows.length === 0, bounds } = {}) {
  const saved = clampBoundsToWorkAreas(bounds ?? store.bounds(), visibleWorkAreas(), { minWidth: 760, minHeight: 500 });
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
          // 红绿灯竖直居中在 Web 侧栏顶部 38px 安全区里（按钮约 14px 高）
          trafficLightPosition: { x: 14, y: 12 },
          vibrancy: "sidebar",
          backgroundColor: "#00000000",
        }
      : {
          autoHideMenuBar: true,
          backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#ffffff",
          ...(process.platform === "linux" ? { icon: path.join(here, "../assets/icon.png") } : {}),
        }),
  });

  /** @type {AppWindow} */
  const group = {
    win,
    shellView: null,
    shellReleaseTimer: null,
    isPrimary,
    shown: false,
    initialShowTimer: null,
    allowAutoShow: Boolean(bounds || !isPrimary || !openedAtLogin()),
    extraView: null,
    extraServerId: null,
    pageView: null,
    viewBounds: null,
    showingPage: false,
  };
  windows.push(group);

  win.on("resize", () => layout(group));
  for (const ev of ["enter-full-screen", "leave-full-screen"]) {
    win.on(ev, () => {
      sendFullscreen(group);
      broadcast();
    });
  }
  for (const ev of ["resized", "moved"]) win.on(ev, () => saveBounds(group));
  win.on("focus", () => {
    makeCurrent(group, { deferMenu: true });
    if (group.showingPage) {
      const pid = primaryServerId();
      if (pid) clearUnread(pid);
      focusCoord.schedulePageFocus(group);
    }
  });
  win.on("blur", () => focusCoord.cancel(group));
  for (const ev of ["minimize", "hide"]) {
    win.on(ev, () => {
      focusCoord.cancel(group);
      // 隐藏或最小化后清空缓存尺寸，确保 Windows 下重新 show/restore 时必定重设子视图 bounds 触发重绘
      group.viewBounds = null;
      if (demoteWindow(windows, group)) focusCoord.scheduleMenuSync();
    });
  }
  for (const ev of ["show", "restore"]) {
    win.on(ev, () => {
      group.shown = true;
      if (isWin) win.flashFrame(false);
      layout(group, { force: isWin });
    });
  }
  win.on("close", (e) => {
    if (quitting) return;
    focusCoord.cancel(group);
    // 最后一个主窗口关闭时隐藏到托盘，保持后台通知连接不断
    if (windows.length === 1) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    focusCoord.cancel(group);
    clearTimeout(group.initialShowTimer);
    group.initialShowTimer = null;
    const index = windows.indexOf(group);
    if (index >= 0) windows.splice(index, 1);
    releaseShellView(group);
    if (group.extraView && !group.extraView.webContents.isDestroyed()) {
      group.extraView.webContents.close();
      group.extraView = null;
    }
    // 若主窗口被关且仍有其他窗口，将队首窗口提升为持久化主窗口
    if (!quitting && group.isPrimary && windows.length && !windows.some((w) => w.isPrimary)) {
      windows[0].isPrimary = true;
      layout(windows[0]);
    }
    rebuildMenu();
  });
  layout(group);
  if (!group.shown) {
    // 兜底：无论主入口 Web 页还是兜底页，最迟 450ms 显示窗口
    group.initialShowTimer = setTimeout(() => revealInitialWindow(group), 450);
  }
  return group;
}

/** ⌘N / Ctrl+N 新开独立全窗口（共享登录态，独立浏览不同会话） */
function openNewWindow() {
  const pid = primaryServerId();
  if (!store.onboarded() || !pid) return showMain();
  const base = windows[0]?.win && !windows[0].win.isDestroyed() ? windows[0].win.getNormalBounds() : store.bounds();
  let bounds;
  if (base) {
    const area = screen.getDisplayMatching(base).workArea;
    const width = Math.min(base.width, area.width);
    const height = Math.min(base.height, area.height);
    const x = Math.min(Math.max(area.x, base.x + 28), area.x + Math.max(0, area.width - width));
    const y = Math.min(Math.max(area.y, base.y + 28), area.y + Math.max(0, area.height - height));
    bounds = { x, y, width, height };
  }
  const group = createWindow({ isPrimary: windows.length === 0, bounds });
  broadcast();
  return group;
}

let boundsTimer = null;
function saveBounds(group) {
  if (windows.length !== 1) return;
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    const { win } = group;
    if (windows.length !== 1 || !win || win.isDestroyed()) return;
    const next = win.getNormalBounds();
    if (shouldSaveWindowBounds(win, next)) store.setBounds(next);
  }, 500);
}

/** 全窗口布局：正常在线时 Web 视图从 y=0 占满 100%，仅在引导或离线故障时按需创建本地兜底页 */
function layout(group, { force = false } = {}) {
  const { win } = group;
  if (win.isDestroyed()) return;
  if (win.isMinimized()) return;
  const { width, height } = win.getContentBounds();
  const fullBounds = { x: 0, y: 0, width, height };
  if (!isValidContentBounds(fullBounds)) return;
  const pid = primaryServerId();
  const server = pid ? store.server(pid) : null;
  const r = pid ? rt(pid) : null;
  const canShowPage = store.onboarded() && !!server && !r?.loadFailed && !r?.connecting;

  let want = null;
  if (canShowPage) {
    if (group.isPrimary) {
      want = viewFor(pid);
    } else {
      if (group.extraServerId !== pid || !group.extraView || group.extraView.webContents.isDestroyed()) {
        if (group.extraView && !group.extraView.webContents.isDestroyed()) group.extraView.webContents.close();
        group.extraView = createExtraView(pid);
        group.extraServerId = pid;
      }
      want = group.extraView;
    }
  }

  const activeView = want ?? ensureShellView(group);
  for (const child of win.contentView.children) {
    if (child !== activeView) win.contentView.removeChildView(child);
  }
  const added = !win.contentView.children.includes(activeView);
  if (added) win.contentView.addChildView(activeView);

  if (want) {
    scheduleShellRelease(group);
    if (!group.shown && !want.webContents.isDestroyed()) {
      if (!want.webContents.isLoading()) revealInitialWindow(group);
      else want.webContents.once("dom-ready", () => revealInitialWindow(group));
    }
  }

  if (force || added || group.showingPage !== !!want || group.pageView !== want || !sameBounds(group.viewBounds, fullBounds)) {
    group.viewBounds = fullBounds;
    group.pageView = want;
    group.showingPage = !!want;
    activeView.setBounds(fullBounds);
    if (want) sendFullscreen(group);
  }
}

function targetWebContents(group) {
  if (!group) return null;
  const view = group.showingPage && group.pageView ? group.pageView : group.shellView;
  return view && !view.webContents.isDestroyed() ? view.webContents : null;
}

function showWindow(group) {
  if (!group || group.win.isDestroyed()) return;
  focusCoord.cancel();
  makeCurrent(group);
  if (!group.win.isMinimized() && !group.win.isMaximized() && !group.win.isFullScreen()) {
    const cur = group.win.getBounds();
    const clamped = clampBoundsToWorkAreas(cur, visibleWorkAreas(), { minWidth: 760, minHeight: 500 });
    if (clamped && !sameBounds(cur, clamped)) group.win.setBounds(clamped);
  }
  bringWindowToFront(group.win, {
    isMac,
    isWin,
    appHidden: isMac ? () => app.isHidden() : undefined,
    appShow: isMac ? () => app.show() : undefined,
  });
  layout(group, { force: isWin });
}

function showMain() {
  const target = windows.find(isUsableWindow) ?? windows[0] ?? createWindow({ isPrimary: true });
  if (target) showWindow(target);
}

// ---------- 独立原生「桌面端设置 / 用量汇总」窗口 ----------

function utilityAnchorTarget() {
  const anchorWin = windows.find((g) => !g.win.isDestroyed() && g.win.isFocused())?.win
    ?? windows.find(isUsableWindow)?.win
    ?? null;
  const anchorBounds = anchorWin && !anchorWin.isDestroyed() ? anchorWin.getBounds() : null;
  const display = anchorBounds
    ? screen.getDisplayMatching(anchorBounds)
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  return { display, anchorBounds };
}

function openUtilityWindow(panel = "manage", showWhat = null) {
  hidePopover();
  const title = panel === "usage" ? "用量汇总 · Agent Loft" : "设置 · Agent Loft";
  const { display, anchorBounds } = utilityAnchorTarget();
  if (utilityWin && !utilityWin.win.isDestroyed()) {
    utilityWin.panel = panel;
    utilityWin.win.setTitle(title);
    const curBounds = utilityWin.win.getBounds();
    const curDisplay = screen.getDisplayMatching(curBounds);
    if (curDisplay.id !== display.id) {
      const next = centeredBoundsOnArea(display.workArea, { width: curBounds.width, height: curBounds.height }, anchorBounds);
      utilityWin.win.setBounds(next);
    }
    broadcast();
    if (showWhat) utilityWin.shellView.webContents.send("shell:show", showWhat);
    bringWindowToFront(utilityWin.win, {
      isMac,
      isWin,
      appHidden: isMac ? () => app.isHidden() : undefined,
      appShow: isMac ? () => app.show() : undefined,
    });
    return utilityWin;
  }

  const initial = centeredBoundsOnArea(display.workArea, { width: 900, height: 640 }, anchorBounds);
  const win = new BrowserWindow({
    x: initial.x,
    y: initial.y,
    width: initial.width,
    height: initial.height,
    minWidth: 720,
    minHeight: 500,
    show: false,
    title,
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset",
          trafficLightPosition: { x: 16, y: 16 },
          vibrancy: "sidebar",
          backgroundColor: "#00000000",
        }
      : {
          autoHideMenuBar: true,
          backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#f5f5f7",
          ...(process.platform === "linux" ? { icon: path.join(here, "../assets/icon.png") } : {}),
        }),
    webPreferences: {
      preload: path.join(here, "preload-shell.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setZoomMode("isolated");
  for (const ev of ["enter-full-screen", "leave-full-screen"]) win.on(ev, broadcast);
  win.on("focus", () => {
    if (utilityWin?.panel === "manage") void apple?.refresh();
  });
  win.on("closed", () => {
    utilityWin = null;
    rebuildMenu();
  });

  const shellView = { webContents: win.webContents };
  utilityWin = { win, shellView, panel };
  win.webContents.once("did-finish-load", () => {
    if (win.isDestroyed()) return;
    broadcast();
    if (showWhat) win.webContents.send("shell:show", showWhat);
    win.show();
    win.focus();
  });
  void win.loadFile(path.join(here, "shell/index.html"), { query: { mode: "utility" } });
  return utilityWin;
}

function showManage(what = "manage") {
  return openUtilityWindow("manage", what === "manage" ? null : what);
}

function showUsage() {
  return openUtilityWindow("usage");
}

function selectPrimary(id, { focusMain = true } = {}) {
  if (!id || !store.server(id)) return;
  store.setLastActive(id);
  clearUnread(id);
  // 切换主入口后立即销毁旧主入口的后台页面视图，避免残留隐藏渲染进程
  pruneNonPrimaryViews(id);
  syncMonitoredList();
  void inheritRemoteCookies(id);
  if (rt(id).status !== "online") void probe(id);
  viewFor(id);
  pushDirectoryToWindows();
  triggerDirectorySync({ force: true });
  broadcast();
  if (focusMain) showMain();
}

/** 所有已监控服务器（主入口 + 自动同步远端）某段时间的用量 */
async function usageOfAll(from, to) {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(String(from)) || !day.test(String(to))) throw new Error("日期格式不对");
  return Promise.all(
    monitoredServers().map(async (s) => {
      const status = rt(s.id).status;
      if (status !== "online") return { id: s.id, status };
      try {
        const data = await callApi(s.id, `/api/usage?from=${from}&to=${to}`, { timeoutMs: 20_000 });
        return { id: s.id, rows: Array.isArray(data?.rows) ? data.rows : [], users: data?.users ?? {}, admin: !!data?.admin, localUsageIncluded: !!data?.localUsageIncluded };
      } catch (err) {
        const error = err?.status === 404 ? "服务端版本太旧，没有用量统计" : err instanceof Error ? err.message : String(err);
        return { id: s.id, error };
      }
    }),
  );
}

/** 跳到某台服务器的某条会话（点系统通知、点菜单栏托盘里的服务器或待处理项） */
function openTarget(id, key = "", extra = null) {
  hidePopover();
  const pid = primaryServerId();
  const target = id ? monitoredServer(id) : null;
  if (!pid && target && store.server(target.id)) {
    store.setLastActive(target.id);
    broadcast();
  }
  showMain();
  const front = windows[0];
  const curPrimary = primaryServerId();
  if (!front || !curPrimary) return;
  if (id) clearUnread(id);
  const wc = front.pageView?.webContents ?? viewFor(curPrimary).webContents;
  if (!wc || wc.isDestroyed()) return;
  const openExtra = extra ?? (target && target.id !== curPrimary
    ? { ...(target.remoteId ? { server: target.remoteId } : {}), url: target.url }
    : null);
  if (key || openExtra) wc.send("page:open", String(key || ""), openExtra);
}

/** 本机服务端的操作菜单 */
function popupLocalMenu(win, pos) {
  if (!win || win.isDestroyed()) return;
  const L = systemState().local;
  if (!L?.service) return;
  const quiet = (p) => void p.catch(() => {});
  Menu.buildFromTemplate([
    ...(L.running
      ? [
          { label: "重启", click: () => quiet(local.restart()) },
          { label: "停止", click: () => quiet(confirmStopLocal(win)) },
        ]
      : [{ label: "运行", click: () => quiet(local.restart()) }]),
    { label: "日志", click: () => local.logs() },
    { label: "卸载", click: () => quiet(confirmUninstallLocal(win)) },
  ]).popup({ window: win, x: Math.round(Number(pos?.x) || 0), y: Math.round(Number(pos?.y) || 40) });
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
  const pid = primaryServerId();
  const hasUtility = !!utilityWin && !utilityWin.win.isDestroyed();
  const signature = JSON.stringify([pid, current?.win.id, current?.showingPage, hasUtility, utilityWin?.panel, windows.length]);
  if (signature === menuSignature) return;
  menuSignature = signature;

  const activeWc = () => {
    if (utilityWin && !utilityWin.win.isDestroyed() && utilityWin.win.isFocused()) {
      return utilityWin.shellView.webContents;
    }
    return targetWebContents(windows[0]);
  };
  const newWindowItem = {
    id: "new-window",
    label: "新建窗口",
    accelerator: "CmdOrCtrl+N",
    click: () => openNewWindow(),
  };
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
      { label: "立即刷新托盘数据", click: manualRefresh },
      { type: "separator" },
      {
        label: "重新加载",
        accelerator: "CmdOrCtrl+R",
        click: () => {
          const front = windows[0];
          if (front?.win.isFocused() && front.showingPage && front.pageView) {
            if (front.isPrimary && pid) refreshPage(pid);
            else front.pageView.webContents.reloadIgnoringCache();
          } else {
            activeWc()?.reload();
          }
        },
      },
      { label: "开发者工具", accelerator: isMac ? "Alt+Command+I" : "Ctrl+Shift+I", click: () => activeWc()?.toggleDevTools() },
      { type: "separator" },
      { role: "resetZoom", label: "实际大小" },
      { role: "zoomIn", label: "放大" },
      { role: "zoomOut", label: "缩小" },
      { type: "separator" },
      { role: "togglefullscreen", label: "全屏" },
    ],
  };

  if (!isMac) {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: "文件",
          submenu: [
            newWindowItem,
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
        {
          label: "帮助",
          submenu: [
            {
              label: "关于 Agent Loft",
              click: () =>
                void dialog.showMessageBox(windows[0]?.win, { type: "info", message: "Agent Loft", detail: `桌面端 ${app.getVersion()}\nhttps://github.com/qijieinnet/agent-loft`, buttons: ["好"] }),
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
      {
        label: "文件",
        submenu: [
          newWindowItem,
          { role: "close", label: "关闭窗口" },
        ],
      },
      { role: "editMenu", label: "编辑" },
      viewMenu,
      { role: "windowMenu", label: "窗口" },
    ]),
  );
}

// ---------- 页面发来的（经 preload-page.cjs） ----------

const str = (v, max) => String(v ?? "").slice(0, max);
const liveNotices = new Map();

ipcMain.on("page:fullscreen-want", (e) => {
  const group = windowForPage(e.sender);
  if (group) sendFullscreen(group);
});

ipcMain.on("page:servers-want", (e) => {
  const id = pageOwner(e);
  if (!id || id !== primaryServerId()) return;
  e.sender.send("page:servers", directoryPayloadForPage());
  triggerDirectorySync();
});

ipcMain.on("page:remote-ready", (e, remoteUrl) => {
  const id = pageOwner(e);
  const hubId = store.prefs().directoryHubId;
  const hub = hubId ? store.server(hubId) : null;
  if (!id || id !== primaryServerId() || !hub) return;
  try {
    if (new URL(String(remoteUrl ?? "")).origin === hub.url) triggerDirectorySync();
  } catch {
    // 忽略非法地址
  }
});

ipcMain.on("page:notify", (e, notice) => {
  const id = pageOwner(e);
  const server = id && store.server(id);
  if (!server) return;
  const key = str(notice?.key, 300);
  const remoteSrv = str(notice?.server, 100);
  const remoteName = str(notice?.serverName, 100);
  const tag = `${id}:${remoteSrv || "self"}:${str(notice?.tag, 200)}`;
  if (!lookingAtPrimary()) addUnread(id);
  if (!Notification.isSupported()) return;
  liveNotices.get(tag)?.close();
  const title = str(notice?.title, 120) || "Agent Loft";
  const label = remoteName || (store.servers().length > 1 ? server.name : "");
  const note = new Notification({
    title: label && !isMac ? `${title} · ${label}` : title,
    subtitle: label && isMac ? label : undefined,
    body: str(notice?.body, 300),
  });
  note.on("click", () => openTarget(id, key, remoteSrv ? { server: remoteSrv } : null));
  note.on("close", () => liveNotices.get(tag) === note && liveNotices.delete(tag));
  liveNotices.set(tag, note);
  note.show();
});

ipcMain.on("page:notify-clear", (e, notice) => {
  const id = pageOwner(e);
  if (!id) return;
  const remoteSrv = str(notice?.server, 100);
  const tag = `${id}:${remoteSrv || "self"}:${str(notice?.tag, 200)}`;
  const live = liveNotices.get(tag);
  if (live) {
    liveNotices.delete(tag);
    live.close();
  }
});

ipcMain.on("page:state", (e, state) => {
  const id = pageOwner(e);
  if (id) setPageState(id, state);
});

ipcMain.on("page:quota", (e, quotas) => {
  const id = pageOwner(e);
  if (id) setPageQuota(id, quotas);
});

ipcMain.on("page:quota-want", (e) => {
  const id = pageOwner(e);
  if (id) pageWantsQuota(id);
});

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
  disposePrimaryAndReload(id);
});

ipcMain.on("page:quota-refresh", (e) => {
  const id = pageOwner(e);
  if (id) void refreshQuota([id], { full: true, force: true });
});

const canSetupHere = (status) => status.needsSetup && !!readSetupToken();

// ---------- 设置窗、兜底页与菜单栏面板发来的（经 preload-shell.cjs） ----------

function fromShell(e) {
  const wc = e.sender;
  return (
    e.senderFrame === wc.mainFrame &&
    e.senderFrame?.url.startsWith("file://") &&
    (!!windowForShell(wc) ||
      utilityWin?.shellView.webContents === wc ||
      wc === popoverWebContents() ||
      wc === detailPopoverWebContents() ||
      wc === winWidgetWebContents())
  );
}

function ownerDialogWindow(wc) {
  if (utilityWin && utilityWin.shellView.webContents === wc && !utilityWin.win.isDestroyed()) return utilityWin.win;
  const w = windowForShell(wc);
  if (w && !w.win.isDestroyed()) return w.win;
  return windows[0]?.win ?? null;
}

const calls = {
  select(id) {
    selectPrimary(id);
  },
  setPrimary(id) {
    selectPrimary(id);
  },
  manage() {
    showManage("manage");
  },
  showUsage() {
    showUsage();
  },
  switchUtilityPanel(panel) {
    if (panel === "usage") showUsage();
    else showManage("manage");
  },
  showMain: () => {
    hidePopover();
    showMain();
  },
  newWindow: () => {
    hidePopover();
    openNewWindow();
  },
  open: (id, key) => openTarget(id, key),

  addServer(name, url, auth, icon) {
    const server = store.addServer(name, url, icon);
    if (auth) {
      try {
        store.updateAuth(server.id, auth);
      } catch (err) {
        store.removeServer(server.id);
        throw err;
      }
    }
    if (store.servers().length === 1 || !store.lastActive()) {
      store.setLastActive(server.id);
    }
    syncMonitoredList();
    // 仅为当前主入口创建页面视图，避免给非主入口创建隐藏 Chromium 渲染进程
    if (primaryServerId() === server.id) {
      pruneNonPrimaryViews(server.id);
      viewFor(server.id);
    }
    void probe(server.id);
    broadcast();
    return server.id;
  },
  /** 单主入口配置：新建或更新桌面端唯一主入口（本机或远端），自动清理旧主入口视图并同步目录 */
  setPrimaryEndpoint(values, auth) {
    const pid = primaryServerId();
    const localId = localServerId();
    const current = pid ? store.server(pid) : null;
    const rawUrl = String(values?.url ?? "").trim();
    let targetId = null;

    // 先查是否已存在同地址的持久化条目，避免重复添加
    let existingByUrl = null;
    if (rawUrl) {
      try {
        const norm = new URL(/^[a-z]+:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`).origin;
        existingByUrl = store.servers().find((s) => s.url === norm) ?? null;
      } catch {
        // 交给 store 抛出规范的格式错误
      }
    }

    if (existingByUrl) {
      const { urlChanged } = store.updateServer(existingByUrl.id, { name: values?.name, url: values?.url, icon: values?.icon });
      const authChanged = auth ? store.updateAuth(existingByUrl.id, auth) : false;
      targetId = existingByUrl.id;
      if (urlChanged) disposePrimaryAndReload(targetId);
      else if (authChanged) void applyAuth(targetId);
    } else if (current && current.id !== localId) {
      const { urlChanged } = store.updateServer(current.id, { name: values?.name, url: values?.url, icon: values?.icon });
      const authChanged = auth ? store.updateAuth(current.id, auth) : false;
      targetId = current.id;
      if (urlChanged) disposePrimaryAndReload(targetId);
      else if (authChanged) void applyAuth(targetId);
    } else {
      const created = store.addServer(values?.name, values?.url, values?.icon);
      if (auth) {
        try {
          store.updateAuth(created.id, auth);
        } catch (err) {
          store.removeServer(created.id);
          throw err;
        }
      }
      targetId = created.id;
    }

    store.setLastActive(targetId);
    pruneNonPrimaryViews(targetId);
    syncMonitoredList();
    void inheritRemoteCookies(targetId);
    viewFor(targetId);
    void probe(targetId);
    pushDirectoryToWindows();
    triggerDirectorySync({ force: true });
    broadcast();
    return targetId;
  },
  /** 一键切换回本机服务端作为主入口 */
  useLocalPrimary() {
    const id = ensureLocalServer();
    selectPrimary(id, { focusMain: false });
    return id;
  },
  updateServer: (id, values, auth) => {
    const { urlChanged } = store.updateServer(id, { name: values?.name, url: values?.url, icon: values?.icon });
    const authChanged = auth ? store.updateAuth(id, auth) : false;
    if (urlChanged) {
      disposePrimaryAndReload(id);
    } else if (authChanged) {
      void applyAuth(id);
      broadcast();
    } else {
      broadcast();
    }
  },
  async removeServer(id) {
    const win = this;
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
    dispose(id, { clearData: true });
    for (const group of windows) {
      if (group.extraServerId === id && group.extraView) {
        if (!group.extraView.webContents.isDestroyed()) group.extraView.webContents.close();
        group.extraView = null;
        group.extraServerId = null;
      }
    }
    store.removeServer(id);
    const nextPrimary = primaryServerId();
    syncMonitoredList();
    if (nextPrimary) {
      store.setLastActive(nextPrimary);
      pruneNonPrimaryViews(nextPrimary);
      viewFor(nextPrimary);
    }
    broadcast();
    return true;
  },
  moveServer: (id, to) => {
    store.moveServer(id, Number(to));
    broadcast();
  },
  setDirectoryHub: (hubId) => {
    const next = hubId ? String(hubId) : null;
    const localId = localServerId();
    if (next && next === localId) throw new Error("不能把本机设为目录同步源");
    store.setPref("directoryHubId", next);
    if (next && localId && primaryServerId() !== localId) {
      store.setLastActive(localId);
      pruneNonPrimaryViews(localId);
      void inheritRemoteCookies(localId);
      viewFor(localId);
    } else if (next && localId) {
      void inheritRemoteCookies(localId);
    }
    syncMonitoredList();
    pushDirectoryToWindows();
    broadcast();
    if (next) triggerDirectorySync({ force: true });
  },
  refreshDirectory: () => {
    triggerDirectorySync({ force: true });
  },
  setDirectoryLocalMatch: (matchId) => {
    const hubId = store.prefs().directoryHubId;
    if (!hubId) return;
    const next = matchId ? String(matchId) : null;
    store.setDirectoryLocalMatch(hubId, next);
    pushDirectoryToWindows();
    broadcast();
    if (!next) triggerDirectorySync();
  },
  reload: (id) => reload(id),
  refreshPage: (id) => refreshPage(id),
  trustCert: (id) => trustCert(id),
  openLocalNetworkSettings: () => openLocalNetworkPrivacy(),
  refresh: manualRefresh,
  usage: (from, to) => usageOfAll(from, to),

  setPref: (key, value) => {
    if (key === "localWithDesktop") return void local.setWithDesktop(!!value);
    store.setPref(key, value);
    if (key === "openAtLogin") setOpenAtLogin(!!value);
    if (key === "quotaRefreshMin") scheduleQuota();
    if (key === "autoUpdate" || key === "updateCheckHours") scheduleUpdates();
    broadcast();
  },
  setLidGuard: (on) => awake?.setLidGuard(!!on),
  authorizeLid: () => awake?.setLidGuard(true, { force: true }),
  refreshLidGuard: () => awake?.refreshLid(),

  // ---- 苹果应用（见 apple.js） ----
  appleEnable: (signing) => apple?.enable(signing),
  async appleDisable() {
    const { response } = await dialog.showMessageBox(this, {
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
    const { response } = await dialog.showMessageBox(this, {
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
    const { response } = await dialog.showMessageBox(this, {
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
  appleMcpCopy: (what, url) => {
    const m = apple?.mcp.state();
    const token = apple?.mcp.token();
    if (!m || !token) throw new Error("MCP 服务还没准备好");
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
    if (selectId && store.server(selectId)) store.setLastActive(selectId);
    broadcast();
    showMain();
  },
  localRefresh: () => refreshLocal(),
  async localInstall() {
    await local.install();
    const status = await refreshLocal();
    return { id: ensureLocalServer(), needsSetup: canSetupHere(status) };
  },
  async localConnect() {
    const status = await refreshLocal();
    if (!status.running) throw new Error("本机的服务端没有在运行");
    return { id: ensureLocalServer(), needsSetup: canSetupHere(status) };
  },
  async localSetup(password) {
    const token = readSetupToken();
    if (!token) throw new Error("没找到设置码：服务端可能已经设置过密码了，直接在页面上登录就行");
    const id = ensureLocalServer();
    await callApi(id, "/api/setup", { method: "POST", body: { token, password: String(password ?? "") } });
    await refreshLocal();
    reload(id);
    return { id };
  },
  localMenu(pos) {
    popupLocalMenu(this, pos);
  },

  // ---- Agent 环境（任意服务器） ----
  agentHealth: (id, refresh) => callApi(id, `/api/agents/health${refresh ? "?refresh=1" : ""}`),
  installCodex: (id) => callApi(id, "/api/agents/codex/install", { method: "POST", timeoutMs: 11 * 60_000 }),
  loginAgent: async (agent) => {
    const id = localServerId();
    let sdkClaude = null;
    if (agent === "claude" && id) {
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
    const serverId = typeof id === "string" && monitoredServer(id) ? id : null;
    if (!serverId) return;
    showMetricDetail(serverId, anchor, { ...snapshot(), metricDetailId: serverId });
  },
  hideMetricDetail: (immediate) => hideMetricDetail(!!immediate),
  metricDetailResize: (height) => metricDetailResize(Number(height) || 0),
  winWidgetEnter: () => winWidgetEnter(),
  winWidgetLeave: () => winWidgetLeave(),
  winWidgetClick: () => winWidgetClick(),
  winWidgetContextMenu: () => winWidgetContextMenu(),
  quit: () => quit(),
};

ipcMain.handle("shell:state", (e) => {
  if (!fromShell(e)) return null;
  if (e.sender === winWidgetWebContents()) return winWidgetSnapshot();
  return snapshot(e.sender);
});
ipcMain.handle("shell:call", async (e, method, ...args) => {
  if (!fromShell(e) || !Object.hasOwn(calls, method)) throw new Error("不支持的操作");
  return calls[method].apply(ownerDialogWindow(e.sender), args);
});

// ---------- 定时刷新 ----------

let quotaTimer = null;
function scheduleQuota() {
  clearInterval(quotaTimer);
  quotaTimer = null;
  if (quitting || suspended || locked) return;
  quotaTimer = setInterval(() => {
    if (!quitting && !suspended && !locked) refreshAll({ quota: true });
  }, store.prefs().quotaRefreshMin * 60_000);
}

function manualRefresh() {
  refreshAll({ quota: true, metrics: true, forceQuota: true });
  triggerDirectorySync({ force: true });
}

let popoverOpen = false;
let suspended = false;
let locked = false;
let metricsTimer = null;
let metricsInterval = 0;
let pollingIds = new Set();

function scheduleMetrics(list, opening = false) {
  const { trayMetricItems, metricsRefreshSec, winWidgetMode } = store.prefs();
  const barIconsEnabled = isMac || (isWin && winWidgetMode !== "off");
  const items = barIconsEnabled ? trayMetricItems : [];
  const active = !quitting && !suspended && !locked && (popoverOpen || items.length);
  const targets = active ? metricTargets(list, items, popoverOpen) : [];
  const stale = targets.filter((s) => (opening || !pollingIds.has(s.id)) && Date.now() - (s.metricsAt ?? 0) > 3000);
  pollingIds = new Set(targets.map((s) => s.id));
  if (stale.length) void refreshMetrics(stale.map((s) => s.id));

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

if (hasSingleInstanceLock) {
  app.on("before-quit", () => {
    quitting = true;
    focusCoord.dispose();
    destroyWinWidget();
    disposeTrayPopovers();
    scheduleMetrics([]);
  });
  app.on("will-quit", () => local.stopWithDesktop());
  app.on("second-instance", () => showMain());
  app.on("activate", (_event, hasVisibleWindows) => {
    const action = shouldRestoreOnActivate(windows, hasVisibleWindows);
    if (action === "show-main") showMain();
    else if (action === "unhide-app" && isMac) app.show();
  });
  app.on("window-all-closed", () => {});

  app.whenReady().then(async () => {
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

    for (const event of ["suspend", "resume", "lock-screen", "unlock-screen"]) {
      powerMonitor.on(event, () => {
        if (event === "suspend" || event === "resume") suspended = event === "suspend";
        else locked = event === "lock-screen";
        const state = snapshot();
        scheduleMetrics(state.servers);
        scheduleQuota();
        if (isWin) updateTray(state);
      });
    }

    if (isWin) {
      refreshWindowsTaskbarTheme(() => broadcast());
      nativeTheme.on("updated", () => refreshWindowsTaskbarTheme(() => broadcast()));
      initWinWidget({
        showMain,
        openSettings: () => showManage(),
        refresh: manualRefresh,
        showPopoverAtRect,
        hidePopover,
        getTrayBounds: defaultTrayBounds,
        isSuppressed: () => quitting || suspended || locked || anyWindowFullscreen(),
        setMode: (mode) => {
          store.setPref("winWidgetMode", mode);
          broadcast();
        },
        setCorner: (corner) => {
          store.setPref("winWidgetCorner", corner);
          broadcast();
        },
      });
    }

    createTray({
      showMain,
      newWindow: openNewWindow,
      openSettings: () => showManage(),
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
        const stale = monitoredServers().filter((s) => {
          const r = rt(s.id);
          return r.status === "online" && Date.now() - (r.quotaAt ?? 0) > 60_000;
        });
        if (stale.length) void refreshQuota(stale.map((s) => s.id));
      },
    });

    // 仅为主入口预加载页面视图；先同步其他已登录服务器分区的 Cookie 再创建视图，避免远端 iframe 重过网关
    const pid = primaryServerId();
    syncMonitoredList();
    if (pid) {
      await inheritRemoteCookies(pid).catch(() => {});
      if (store.server(pid)) viewFor(pid);
      pruneNonPrimaryViews(pid);
    }
    createWindow({ isPrimary: true });
    broadcast();
    refreshAll();
    triggerDirectorySync();
    scheduleQuota();
    setInterval(() => {
      followLocalPort();
      refreshAll();
      triggerDirectorySync();
    }, 60_000);
    scheduleUpdates();
    if (app.isPackaged && store.prefs().autoUpdate && !smoke) setTimeout(() => void checkUpdates(), 15_000);
    if (smoke) void runSmoke({ openPopover: openPopoverForTest });
  });
}
