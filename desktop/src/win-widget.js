// Windows 底部任务栏贴边状态条：固定停靠在底部左下角或右下角，以矢量圆环展示账号额度与设备资源，
// 悬停即弹出完整详情面板，左键单击直接恢复主窗口，右键可一键切换左下/右下或切回原生托盘圆环。
import { BrowserWindow, Menu, screen } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { metricBars } from "./metric-selection.js";
import { quotaBars } from "./quota-selection.js";
import { sameBounds } from "./window-focus.js";
import { computeWinWidgetBounds, describeTrayBar } from "./win-widget-layout.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === "win32";
const PEEK_DELAY = 150;
const TOPMOST_INTERVAL = 2500;

let widgetWin = null;
let widgetReady = false;
let lastPayload = null;
let lastOptions = null;
let peekTimer = null;
let topmostTimer = null;
let screenHooked = false;
let handlers = null;

function stopTimers() {
  clearTimeout(peekTimer);
  peekTimer = null;
  clearInterval(topmostTimer);
  topmostTimer = null;
}

function startTopmostWatch() {
  if (topmostTimer) return;
  topmostTimer = setInterval(() => {
    if (!widgetWin || widgetWin.isDestroyed() || !widgetWin.isVisible()) {
      clearInterval(topmostTimer);
      topmostTimer = null;
      return;
    }
    if (handlers?.isSuppressed?.()) return;
    widgetWin.setAlwaysOnTop(true, "screen-saver");
    widgetWin.moveTop();
  }, TOPMOST_INTERVAL);
}

function applyBounds(win, bounds) {
  if (!win || win.isDestroyed() || !bounds) return;
  if (sameBounds(win.getBounds(), bounds)) return;
  // Windows 非 100% DPI 下对 resizable:false 窗口调 setBounds 容易产生尺寸漂移，临时放开再锁定可保证像素精确
  win.setResizable(true);
  win.setBounds(bounds);
  win.setResizable(false);
}

function ensureWidget() {
  if (widgetWin && !widgetWin.isDestroyed()) return widgetWin;
  widgetReady = false;
  widgetWin = new BrowserWindow({
    width: 72,
    height: 36,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(here, "preload-shell.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  widgetWin.removeMenu();
  widgetWin.setAlwaysOnTop(true, "screen-saver");
  widgetWin.webContents.once("did-finish-load", () => {
    widgetReady = true;
    if (!widgetWin || widgetWin.isDestroyed() || !lastPayload) return;
    widgetWin.webContents.send("shell:state", lastPayload);
    if (lastOptions?.visible) {
      applyBounds(widgetWin, lastOptions.bounds);
      widgetWin.setAlwaysOnTop(true, "screen-saver");
      widgetWin.showInactive();
      startTopmostWatch();
    }
  });
  widgetWin.on("closed", () => {
    stopTimers();
    widgetWin = null;
    widgetReady = false;
  });
  void widgetWin.loadFile(path.join(here, "shell/win-widget.html"));
  return widgetWin;
}

function hookScreenEvents() {
  if (!WIN || screenHooked) return;
  screenHooked = true;
  const reposition = () => {
    if (!lastOptions?.visible || !widgetWin || widgetWin.isDestroyed()) return;
    const next = computeWinWidgetBounds({
      count: lastOptions.count,
      corner: lastOptions.corner,
      display: screen.getPrimaryDisplay(),
      trayBounds: handlers?.getTrayBounds?.() ?? null,
    });
    if (!next) return;
    lastOptions.bounds = next;
    applyBounds(widgetWin, next);
  };
  for (const ev of ["display-metrics-changed", "display-added", "display-removed"]) {
    screen.on(ev, reposition);
  }
}

export function initWinWidget(h) {
  handlers = h;
  hookScreenEvents();
}

export function destroyWinWidget() {
  stopTimers();
  lastPayload = null;
  lastOptions = null;
  if (widgetWin && !widgetWin.isDestroyed()) widgetWin.destroy();
  widgetWin = null;
  widgetReady = false;
}

export function winWidgetWebContents() {
  return widgetWin && !widgetWin.isDestroyed() ? widgetWin.webContents : null;
}

/**
 * 按当前服务器额度、设备资源与偏好设置同步 Windows 底部贴边状态条。
 * @param {{
 *   servers: any[],
 *   prefs: { trayItems: string[], trayBarMode: string, trayMetricItems: string[], winWidgetMode: string, winWidgetCorner: "bottom-left" | "bottom-right" },
 *   dark: boolean,
 *   trayBounds?: Electron.Rectangle | null,
 *   suppressed?: boolean,
 * }} params
 */
export function syncWinWidget({ servers, prefs, dark, trayBounds = null, suppressed = false }) {
  if (!WIN) return;
  if (prefs.winWidgetMode !== "dock") {
    destroyWinWidget();
    return;
  }

  const bars = [...quotaBars(servers, prefs.trayItems, prefs.trayBarMode), ...metricBars(servers, prefs.trayMetricItems)];
  if (!bars.length) {
    destroyWinWidget();
    return;
  }
  if (suppressed) {
    stopTimers();
    lastOptions = { ...(lastOptions ?? {}), visible: false };
    if (widgetWin && !widgetWin.isDestroyed() && widgetWin.isVisible()) widgetWin.hide();
    return;
  }

  const display = screen.getPrimaryDisplay();
  const bounds = computeWinWidgetBounds({
    count: bars.length,
    corner: prefs.winWidgetCorner,
    display,
    trayBounds,
  });
  if (!bounds) return;

  const serversById = new Map(servers.map((s) => [s.id, s]));
  const items = bars.map((bar) => ({
    ...bar,
    label: describeTrayBar(bar, serversById),
  }));
  const payload = {
    mode: "win-widget",
    dark: !!dark,
    corner: prefs.winWidgetCorner,
    bars: items,
  };
  const payloadKey = JSON.stringify(payload);
  const changedPayload = !lastPayload || JSON.stringify(lastPayload) !== payloadKey;
  lastPayload = payload;
  lastOptions = { visible: true, count: bars.length, corner: prefs.winWidgetCorner, bounds };

  const win = ensureWidget();
  applyBounds(win, bounds);
  if (widgetReady) {
    if (changedPayload) win.webContents.send("shell:state", payload);
    if (!win.isVisible()) {
      win.setAlwaysOnTop(true, "screen-saver");
      win.showInactive();
    }
    startTopmostWatch();
  }
}

export function winWidgetSnapshot() {
  return lastPayload;
}

export function winWidgetEnter() {
  if (!WIN || !widgetWin || widgetWin.isDestroyed() || !widgetWin.isVisible()) return;
  clearTimeout(peekTimer);
  peekTimer = setTimeout(() => {
    peekTimer = null;
    if (!widgetWin || widgetWin.isDestroyed() || !widgetWin.isVisible()) return;
    handlers?.showPopoverAtRect?.(widgetWin.getBounds(), { peek: true });
  }, PEEK_DELAY);
}

export function winWidgetLeave() {
  clearTimeout(peekTimer);
  peekTimer = null;
}

export function winWidgetClick() {
  clearTimeout(peekTimer);
  peekTimer = null;
  handlers?.hidePopover?.();
  handlers?.showMain?.();
}

export function winWidgetContextMenu() {
  if (!WIN || !widgetWin || widgetWin.isDestroyed()) return;
  clearTimeout(peekTimer);
  peekTimer = null;
  handlers?.hidePopover?.();
  const corner = lastOptions?.corner === "bottom-right" ? "bottom-right" : "bottom-left";
  const nextCorner = corner === "bottom-left" ? "bottom-right" : "bottom-left";
  const rect = widgetWin.getBounds();
  Menu.buildFromTemplate([
    { label: "打开 Agent Loft", click: () => handlers?.showMain?.() },
    { label: "额度和待处理…", click: () => handlers?.showPopoverAtRect?.(rect, { peek: false }) },
    { type: "separator" },
    { label: nextCorner === "bottom-right" ? "移到底部右下角" : "移到底部左下角", click: () => handlers?.setCorner?.(nextCorner) },
    { label: "切换为右下角原生托盘圆环", click: () => handlers?.setMode?.("tray") },
    { label: "隐藏底部状态条", click: () => handlers?.setMode?.("off") },
    { type: "separator" },
    { label: "桌面端设置…", click: () => handlers?.openSettings?.() },
    { label: "立即刷新", click: () => handlers?.refresh?.() },
  ]).popup({ window: widgetWin });
}
