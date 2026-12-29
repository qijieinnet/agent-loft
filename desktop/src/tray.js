// 菜单栏（右上角）图标：默认是 App 图标；设置里选了额度或资源、并且查到了数据时，每一项各自渲染成独立的
// 菜单栏圆环图标（见 tray-image.js），保持系统原生间距，且支持按住 ⌘ 拖动排序并记住位置。
//   - 鼠标移上去：弹出面板（不抢焦点），列出各服务器的额度、设备资源、待处理、运行中；鼠标离开图标和面板就收起；
//   - 点击：面板固定住（拿到焦点，可以点里面的东西），点别处收起；
//   - 双击：打开主窗口（面板收起）；右键是菜单（打开主窗口、立即刷新、退出）。
// 系统自带的悬停文字提示在菜单栏里经常不出来，而且没法排版，所以不用。
//
// Windows 的托盘：单击 / 双击图标直接打开主窗口（避免系统托盘 `^` 溢出面板下单击弹面板导致失焦闪退、
// 双击被吞）；右键菜单提供「额度和待处理…」入口弹出状态面板，也支持直接打开主窗口 / 设置 / 退出。
// Linux 的托盘（AppIndicator）不给点击事件，只能挂菜单：菜单里「额度和待处理」把面板弹在屏幕右上角。
import { BrowserWindow, Menu, nativeImage, nativeTheme, screen, Tray } from "electron";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { metricBars } from "./metric-selection.js";
import { quotaBars, renderQuotaImages } from "./tray-image.js";
import { sameBounds } from "./window-focus.js";
import { describeTrayBar } from "./win-widget-layout.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const MAC = process.platform === "darwin";
const WIN = process.platform === "win32";
const LINUX = process.platform === "linux";
const ICON = path.join(here, "../assets/trayTemplate.png");
const APP_ICON = path.join(here, "../assets/icon.png");
const POPOVER_WIDTH = 360;
const DETAIL_WIDTH = 264;
const DETAIL_GAP = 8;
/** 鼠标停在图标上多久弹出、离开多久收起 */
const PEEK_DELAY = 150;
const LEAVE_DELAY = 300;
const DETAIL_HIDE_DELAY = 160;
/** 隐藏后闲置一段时间自动销毁渲染进程，避免常驻占用内存 */
const POPOVER_IDLE_DESTROY_MS = 45_000;
const DETAIL_IDLE_DESTROY_MS = 10_000;

/** @type {Tray | null} 默认图标（macOS 无圆环图标时兜底；Windows / Linux 唯一的托盘图标） */
let defaultTray = null;
/** @type {Map<string, { tray: Tray, signature: string }>} macOS 下每项额度或资源对应的独立菜单栏图标 */
const barTrays = new Map();
/** @type {Tray | null} 当前弹出面板对齐的菜单栏图标 */
let activeTray = null;
/** @type {Electron.Rectangle | null} 外部锚点（如 Windows 底部贴边状态条） */
let activeAnchorRect = null;
/** @type {Tray | null} 正在等待悬停延迟弹出的图标 */
let peekTray = null;
/** Windows 任务栏是否为深色（默认按 nativeTheme 兜底，异步读取 SystemUsesLightTheme 校正） */
let winTaskbarDark = nativeTheme.shouldUseDarkColors;
/** @type {BrowserWindow | null} */
let popover = null;
/** @type {BrowserWindow | null} 悬停设备资源条时在旁弹出的详情面板 */
let detailPopover = null;
let detailReady = false;
let pendingDetailState = null;
let detailServerId = null;
let detailAnchor = null;
let detailHeight = 200;
let detailHideTimer = null;
let detailWatchTimer = null;
let popoverIdleTimer = null;
let detailIdleTimer = null;
let actions = null;
/** 面板是鼠标悬停弹出来的（还没点过）：鼠标一离开就收 */
let peeking = false;
let peekTimer = null;
let watchTimer = null;
/** 面板内容高度：窗口高度随内容更新 */
let contentHeight = 240;
/** 面板首屏是否已加载完毕：避免 Windows / Linux 首次弹出时先闪空白框 */
let popoverReady = false;
/** 首屏加载完成前收到的弹出请求 */
let pendingPopoverShow = null;
/** 上次非悬停弹出时间：Windows 右键菜单关闭瞬间会短暂带走焦点，用于防秒收 */
let shownAt = 0;
let blurTimer = null;

/** 按稳定标识生成标准 UUID（v5 格式），让 macOS 按 NSStatusItem.autosaveName 记住拖动后的位置 */
function trayGuid(name) {
  const bytes = createHash("sha1").update(`agent-loft:tray:${name}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function firstLiveTray() {
  for (const entry of barTrays.values()) {
    if (!entry.tray.isDestroyed()) return entry.tray;
  }
  return defaultTray && !defaultTray.isDestroyed() ? defaultTray : null;
}

function barSignature(bar, dark = true) {
  const suffix = WIN ? `:${dark ? "d" : "l"}` : "";
  if (bar.kind === "metric") return `m:${bar.metric}:${bar.ring}${suffix}`;
  return ("ring" in bar ? `r:${bar.agent}:${bar.ring}` : `s:${bar.agent}:${bar.top}:${bar.bottom}`) + suffix;
}

/** 读取 Windows 任务栏深浅色（SystemUsesLightTheme = 0 表示深色任务栏） */
export function refreshWindowsTaskbarTheme(onChange) {
  if (!WIN) return;
  execFile(
    "reg.exe",
    ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", "/v", "SystemUsesLightTheme"],
    { windowsHide: true, timeout: 2000 },
    (err, stdout) => {
      const m = !err && String(stdout).match(/SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i);
      const next = m ? parseInt(m[1], 16) === 0 : nativeTheme.shouldUseDarkColors;
      if (next !== winTaskbarDark) {
        winTaskbarDark = next;
        onChange?.();
      }
    },
  );
}

export function isWindowsTaskbarDark() {
  return winTaskbarDark;
}

/** macOS：黑白模板图（系统按深浅色着色）；其他平台：彩色 App 图标，裁掉四周的留白再缩小 */
function trayIcon() {
  if (MAC) {
    const icon = nativeImage.createFromPath(ICON);
    icon.setTemplateImage(true);
    return icon;
  }
  const full = nativeImage.createFromPath(APP_ICON);
  const { width } = full.getSize();
  // 图标按 macOS 的网格画，主体占 824/1024，四周是透明留白和投影
  const pad = Math.round((width * 100) / 1024);
  const body = full.crop({ x: pad, y: pad, width: width - 2 * pad, height: width - 2 * pad });
  if (LINUX) return body.resize({ width: 32, height: 32, quality: "best" });
  const icon = nativeImage.createEmpty();
  for (const [scaleFactor, px] of [[1, 16], [1.25, 20], [1.5, 24], [2, 32]]) {
    icon.addRepresentation({ scaleFactor, buffer: body.resize({ width: px, height: px, quality: "best" }).toPNG() });
  }
  return icon;
}

/** 托盘的右键菜单（Windows / Linux 在菜单里提供额度与待处理面板入口） */
function contextMenu() {
  return Menu.buildFromTemplate([
    { label: "打开 Agent Loft", click: () => actions.showMain() },
    ...(actions.newWindow ? [{ label: "新建窗口", accelerator: MAC ? "Command+N" : "Ctrl+N", click: () => actions.newWindow() }] : []),
    // Windows 托盘单击直接恢复主窗口、Linux AppIndicator 不给左键点击，二者统一经右键菜单开关状态面板
    ...(!MAC ? [{ label: popover?.isVisible() ? "收起额度面板" : "额度和待处理…", click: () => (popover?.isVisible() ? hidePopover() : showPopover({ peek: false, anchor: defaultTray })) }] : []),
    ...(actions.openSettings ? [{ label: "桌面端设置…", accelerator: MAC ? "Command+," : "Ctrl+,", click: () => actions.openSettings() }] : []),
    { label: "立即刷新", click: () => actions.refresh() },
    { type: "separator" },
    // 快捷键只是显示用；Linux 的托盘菜单不支持，带上会报 GTK 警告
    { label: "退出 Agent Loft", accelerator: MAC ? "Command+Q" : undefined, click: () => actions.quit() },
  ]);
}

function createMacTray(image, guid) {
  const t = new Tray(image, guid);
  t.on("mouse-enter", () => {
    clearTimeout(peekTimer);
    peekTray = null;
    if (popover?.isVisible()) {
      // 悬停弹出的面板开着时，鼠标划到另一个圆环图标上，把面板移过去
      if (peeking && activeTray !== t) {
        activeTray = t;
        place(popover);
      }
      return;
    }
    peekTray = t;
    peekTimer = setTimeout(() => {
      if (t.isDestroyed()) return;
      peekTray = null;
      showPopover({ peek: true, anchor: t });
    }, PEEK_DELAY);
  });
  t.on("mouse-leave", () => {
    if (peekTray === t) {
      clearTimeout(peekTimer);
      peekTray = null;
    }
  });
  t.on("mouse-down", (event) => {
    // 按住 ⌘ 拖动调整菜单栏位置时，收起悬停面板免得挡路
    if (event?.metaKey) {
      clearTimeout(peekTimer);
      peekTray = null;
      hidePopover();
    }
  });
  t.on("click", (event) => {
    clearTimeout(peekTimer);
    peekTray = null;
    if (event?.metaKey) return;
    // 悬停弹出来的：点一下就固定住；已经固定在同一图标上的：再点收起
    if (popover?.isVisible() && !peeking && activeTray === t) return hidePopover();
    showPopover({ peek: false, anchor: t });
  });
  // 双击的第一下已经按单击把面板固定出来了，这里收起面板、打开主窗口
  t.on("double-click", () => {
    clearTimeout(peekTimer);
    peekTray = null;
    hidePopover();
    actions.showMain();
  });
  t.on("right-click", () => {
    clearTimeout(peekTimer);
    peekTray = null;
    hidePopover();
    t.popUpContextMenu(contextMenu());
  });
  return t;
}

function ensureDefaultMacTray() {
  if (!defaultTray || defaultTray.isDestroyed()) {
    defaultTray = createMacTray(trayIcon(), trayGuid("default"));
  }
  return defaultTray;
}

function createWinTray(image, guid, tooltip = "Agent Loft") {
  const t = new Tray(image, guid);
  t.setToolTip(tooltip);
  // Windows：单击 / 双击托盘图标均直接恢复主窗口，避免系统托盘 `^` 溢出区单击弹面板导致失焦闪退、吞掉双击
  t.on("click", () => {
    hidePopover();
    actions.showMain();
  });
  t.on("double-click", () => {
    hidePopover();
    actions.showMain();
  });
  t.on("right-click", () => {
    hidePopover();
    t.popUpContextMenu(contextMenu());
  });
  return t;
}

function ensureDefaultWinTray() {
  if (!defaultTray || defaultTray.isDestroyed()) {
    defaultTray = createWinTray(trayIcon(), trayGuid("default"), lastUnread ? `Agent Loft · ${lastUnread} 条未读` : "Agent Loft");
  }
  return defaultTray;
}

let lastUnread = 0;

/**
 * @param {{ showMain: () => void, refresh: () => void, quit: () => void, onPopoverShown: () => void, onPopoverHidden: () => void }} handlers
 */
export function createTray(handlers) {
  actions = handlers;
  if (MAC) {
    defaultTray = ensureDefaultMacTray();
    activeTray = defaultTray;
    return defaultTray;
  }
  if (LINUX) {
    defaultTray = new Tray(trayIcon());
    activeTray = defaultTray;
    defaultTray.setToolTip("Agent Loft");
    defaultTray.setContextMenu(contextMenu());
    // 少数不走 AppIndicator 的托盘会给点击：直接打开主窗口
    defaultTray.on("click", () => actions.showMain());
    return defaultTray;
  }

  defaultTray = ensureDefaultWinTray();
  activeTray = defaultTray;
  return defaultTray;
}

/** 最近一次期望展示的圆环状态（JSON）；用递增序号丢弃过期的异步渲染结果 */
let wantState = null;
let renderSeq = 0;

function syncAnchorAfterTrayChange() {
  if (activeTray && activeTray.isDestroyed()) {
    activeTray = firstLiveTray();
    if (popover && !popover.isDestroyed() && popover.isVisible()) place(popover);
  }
  if (peekTray && peekTray.isDestroyed()) {
    clearTimeout(peekTimer);
    peekTray = null;
  }
}

function ensureDefaultPlatformTray() {
  return MAC ? ensureDefaultMacTray() : ensureDefaultWinTray();
}

function applyBarTrays(bars, renderedByKey, serversById = new Map()) {
  const wantedKeys = new Set(bars.map((b) => b.key));
  let readyCount = 0;

  for (const bar of bars) {
    const existing = barTrays.get(bar.key);
    const image = renderedByKey.get(bar.key) ?? null;
    if (existing && !existing.tray.isDestroyed()) {
      if (image) {
        existing.tray.setImage(image);
        existing.signature = barSignature(bar, winTaskbarDark);
      }
      if (WIN) existing.tray.setToolTip(describeTrayBar(bar, serversById));
      readyCount++;
    } else if (image) {
      readyCount++;
    }
  }

  // 一个圆环图标都没画出来时保留默认图标，不能让菜单栏 / 托盘里没有任何入口
  if (readyCount === 0) {
    ensureDefaultPlatformTray();
    for (const entry of barTrays.values()) {
      if (!entry.tray.isDestroyed()) entry.tray.destroy();
    }
    barTrays.clear();
    wantState = null;
    syncAnchorAfterTrayChange();
    return;
  }

  // 先清理不再展示的圆环图标
  for (const [key, entry] of barTrays) {
    if (!wantedKeys.has(key) || entry.tray.isDestroyed()) {
      if (!entry.tray.isDestroyed()) entry.tray.destroy();
      barTrays.delete(key);
    }
  }

  // macOS 上新建的 NSStatusItem 默认插在最左边；倒序创建让首次出现时按 bars 从左到右排列。
  // 用户拖动或固定位置后，macOS / Windows 会按固定 guid 自动还原各自的位置。
  for (let i = bars.length - 1; i >= 0; i--) {
    const bar = bars[i];
    if (barTrays.has(bar.key)) continue;
    const image = renderedByKey.get(bar.key);
    if (!image) continue;
    const guid = trayGuid(bar.key);
    const t = MAC ? createMacTray(image, guid) : createWinTray(image, guid, describeTrayBar(bar, serversById));
    barTrays.set(bar.key, { tray: t, signature: barSignature(bar, winTaskbarDark) });
  }

  // 已有独立圆环图标后，收掉默认图标
  if (defaultTray && !defaultTray.isDestroyed()) defaultTray.destroy();
  defaultTray = null;

  // 若有某项临时没画出来，清空签名以便下次刷新重试
  const complete = bars.every((bar) => {
    const entry = barTrays.get(bar.key);
    return entry && !entry.tray.isDestroyed() && entry.signature === barSignature(bar, winTaskbarDark);
  });
  if (!complete) wantState = null;

  syncAnchorAfterTrayChange();
}

/**
 * macOS / Windows（原生多托盘模式）：按各服务器的额度和设备资源更新独立圆环图标（带固定 guid）。
 * 未启用独立托盘圆环、一个都没选、或者选的都还没查到数据时，回退为默认图标。
 */
export function setTrayQuota(servers, items, mode, metricItems = [], { enabled = MAC } = {}) {
  if ((!MAC && !WIN) || !actions) return Promise.resolve();
  const bars = enabled ? [...quotaBars(servers, items, mode), ...metricBars(servers, metricItems)] : [];
  const nextState = bars.length ? JSON.stringify([WIN ? winTaskbarDark : null, bars]) : null;
  if (nextState === wantState) return Promise.resolve();
  wantState = nextState;
  const seq = ++renderSeq;

  if (!bars.length) {
    ensureDefaultPlatformTray();
    for (const entry of barTrays.values()) {
      if (!entry.tray.isDestroyed()) entry.tray.destroy();
    }
    barTrays.clear();
    syncAnchorAfterTrayChange();
    return Promise.resolve();
  }

  const serversById = new Map(servers.map((s) => [s.id, s]));
  const toRender = bars.filter((bar) => {
    const entry = barTrays.get(bar.key);
    return !entry || entry.tray.isDestroyed() || entry.signature !== barSignature(bar, winTaskbarDark);
  });
  if (!toRender.length) {
    applyBarTrays(bars, new Map(), serversById);
    return Promise.resolve();
  }

  return renderQuotaImages(toRender, { platform: process.platform, dark: winTaskbarDark }).then((images) => {
    // 画的这段时间里又变了：以最新的为准
    if (seq !== renderSeq) return;
    const rendered = new Map();
    if (images) {
      toRender.forEach((bar, i) => {
        if (images[i]) rendered.set(bar.key, images[i]);
      });
    }
    applyBarTrays(bars, rendered, serversById);
  });
}

/** 未读数：macOS 在 Dock 角标上（main.js），其他平台放进默认托盘的悬停提示 */
export function setTrayUnread(n) {
  lastUnread = n;
  if (MAC || !defaultTray || defaultTray.isDestroyed()) return;
  defaultTray.setToolTip(n ? `Agent Loft · ${n} 条未读` : "Agent Loft");
}

export function defaultTrayBounds() {
  const t = firstLiveTray();
  return t ? t.getBounds() : null;
}

function cancelPopoverIdleDestroy() {
  clearTimeout(popoverIdleTimer);
  popoverIdleTimer = null;
}

function schedulePopoverIdleDestroy() {
  cancelPopoverIdleDestroy();
  if (!popover || popover.isDestroyed()) return;
  popoverIdleTimer = setTimeout(() => {
    popoverIdleTimer = null;
    if (!popover || popover.isDestroyed() || popover.isVisible() || pendingPopoverShow) return;
    const win = popover;
    popover = null;
    popoverReady = false;
    win.destroy();
  }, POPOVER_IDLE_DESTROY_MS);
}

function cancelDetailIdleDestroy() {
  clearTimeout(detailIdleTimer);
  detailIdleTimer = null;
}

function scheduleDetailIdleDestroy() {
  cancelDetailIdleDestroy();
  if (!detailPopover || detailPopover.isDestroyed()) return;
  detailIdleTimer = setTimeout(() => {
    detailIdleTimer = null;
    if (!detailPopover || detailPopover.isDestroyed() || detailPopover.isVisible()) return;
    const win = detailPopover;
    detailPopover = null;
    detailReady = false;
    pendingDetailState = null;
    win.destroy();
  }, DETAIL_IDLE_DESTROY_MS);
}

function ensurePopover() {
  cancelPopoverIdleDestroy();
  if (popover && !popover.isDestroyed()) return popover;
  popoverReady = false;
  pendingPopoverShow = null;
  clearTimeout(blurTimer);
  blurTimer = null;
  popover = new BrowserWindow({
    ...(MAC
      ? {
          // NSPanel：本来就能浮在全屏应用上面，不用为此把整个 App 切成菜单栏应用（见下面 setVisibleOnAllWorkspaces）
          type: "panel",
          hiddenInMissionControl: true,
          vibrancy: "popover",
          visualEffectState: "active",
          transparent: true,
          backgroundColor: "#00000000",
          roundedCorners: true,
          // 悬停弹出时面板没有焦点：第一下点击也要算数
          acceptFirstMouse: true,
        }
      : {
          // 没有毛玻璃：不透明，底色和 popover.css 里的 --bg-2 一致
          backgroundColor: nativeTheme.shouldUseDarkColors ? "#2c2c2e" : "#f5f5f7",
        }),
    width: POPOVER_WIDTH,
    height: 240,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(here, "preload-shell.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  // skipTransformProcessType 必须带：不带的话 Electron 会把整个 App 先切成菜单栏应用再切回来，
  // 结果顶部菜单栏变空、Dock 上的图标认不出 App 在运行（不显示小点）
  if (MAC) popover.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  // Windows / Linux 上应用菜单会挂到每个窗口上，面板不要
  else popover.removeMenu();
  // 点进悬停弹出来的面板，它拿到焦点，就算固定住了
  popover.on("focus", () => {
    clearTimeout(blurTimer);
    blurTimer = null;
    peeking = false;
    clearInterval(watchTimer);
  });
  popover.on("blur", () => {
    if (peeking) return;
    // Windows 从托盘右键菜单弹出面板时，菜单收起会瞬间带走焦点；刚弹出 250ms 内延迟复核，避免闪一下就关
    if (WIN && Date.now() - shownAt < 250) {
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        blurTimer = null;
        if (popover && !popover.isDestroyed() && popover.isVisible() && !popover.isFocused() && !peeking) {
          hidePopover();
        }
      }, 140);
      return;
    }
    hidePopover();
  });
  popover.on("hide", () => {
    clearTimeout(blurTimer);
    blurTimer = null;
    hideMetricDetail(true);
    schedulePopoverIdleDestroy();
    actions?.onPopoverHidden?.();
  });
  popover.on("closed", () => {
    clearTimeout(blurTimer);
    blurTimer = null;
    cancelPopoverIdleDestroy();
    popover = null;
    popoverReady = false;
    pendingPopoverShow = null;
    hideMetricDetail(true);
    actions?.onPopoverHidden?.();
  });
  // Esc 收起
  popover.webContents.on("before-input-event", (_e, input) => {
    if (input.type === "keyDown" && input.key === "Escape") hidePopover();
  });
  popover.webContents.once("did-finish-load", () => {
    popoverReady = true;
    if (!pendingPopoverShow || !popover || popover.isDestroyed()) return;
    const req = pendingPopoverShow;
    pendingPopoverShow = null;
    revealPopover(popover, req);
  });
  // Linux 的托盘菜单要跟着面板开关换文字
  if (LINUX) for (const ev of ["show", "hide"]) popover.on(ev, () => defaultTray?.setContextMenu(contextMenu()));
  void popover.loadFile(path.join(here, "shell/popover.html"));
  return popover;
}

function currentAnchorBounds() {
  if (activeAnchorRect && activeAnchorRect.width > 0 && activeAnchorRect.height > 0) return activeAnchorRect;
  const anchor = activeTray && !activeTray.isDestroyed() ? activeTray : firstLiveTray();
  return anchor ? anchor.getBounds() : { x: 0, y: 0, width: 0, height: 0 };
}

function place(win) {
  const trayBounds = currentAnchorBounds();
  const hasTrayRect = trayBounds.width > 0 && trayBounds.height > 0;
  const point = hasTrayRect ? trayBounds : screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(point).workArea;
  const bottom = area.y + area.height;
  const above = hasTrayRect ? trayBounds.y > area.y + area.height / 2 : WIN && point.y > area.y + area.height / 2;
  const edge = !hasTrayRect
    ? above
      ? bottom - 8
      : area.y + 8
    : above
      ? Math.min(trayBounds.y, bottom) - 8
      : Math.max(area.y, trayBounds.y + trayBounds.height) + 4;
  const room = above ? edge - area.y : bottom - edge;
  const height = Math.min(contentHeight, Math.max(120, room - 8));
  const center = hasTrayRect ? trayBounds.x + trayBounds.width / 2 : WIN ? point.x : area.x + area.width;
  const x = Math.max(area.x + 8, Math.min(Math.round(center - POPOVER_WIDTH / 2), area.x + area.width - POPOVER_WIDTH - 8));
  const nextBounds = { x, y: Math.round(above ? edge - height : edge), width: POPOVER_WIDTH, height };
  if (!sameBounds(win.getBounds(), nextBounds)) win.setBounds(nextBounds);
  if (detailPopover && !detailPopover.isDestroyed() && detailPopover.isVisible()) placeDetail();
}

function ensureDetailPopover() {
  cancelDetailIdleDestroy();
  if (detailPopover && !detailPopover.isDestroyed()) return detailPopover;
  detailReady = false;
  detailPopover = new BrowserWindow({
    ...(MAC
      ? {
          type: "panel",
          hiddenInMissionControl: true,
          vibrancy: "popover",
          visualEffectState: "active",
          transparent: true,
          backgroundColor: "#00000000",
          roundedCorners: true,
        }
      : {
          backgroundColor: nativeTheme.shouldUseDarkColors ? "#2c2c2e" : "#f5f5f7",
        }),
    width: DETAIL_WIDTH,
    height: detailHeight,
    show: false,
    frame: false,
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
  if (MAC) detailPopover.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  else detailPopover.removeMenu();
  detailPopover.webContents.once("did-finish-load", () => {
    detailReady = true;
    if (pendingDetailState && detailPopover && !detailPopover.isDestroyed()) {
      detailPopover.webContents.send("shell:state", pendingDetailState);
    }
  });
  detailPopover.on("closed", () => {
    cancelDetailIdleDestroy();
    detailPopover = null;
    detailReady = false;
    pendingDetailState = null;
  });
  void detailPopover.loadFile(path.join(here, "shell/metric-detail.html"));
  return detailPopover;
}

function placeDetail() {
  if (!detailPopover || detailPopover.isDestroyed() || !popover || popover.isDestroyed()) return;
  const pb = popover.getBounds();
  const area = screen.getDisplayMatching(pb).workArea;
  const height = Math.min(detailHeight, Math.max(110, area.height - 16));
  const leftX = pb.x - DETAIL_GAP - DETAIL_WIDTH;
  const rightX = pb.x + pb.width + DETAIL_GAP;
  const preferX = leftX >= area.x + 8 ? leftX : rightX + DETAIL_WIDTH <= area.x + area.width - 8 ? rightX : leftX;
  const x = Math.max(area.x + 8, Math.min(Math.round(preferX), area.x + area.width - DETAIL_WIDTH - 8));
  const rawY = pb.y + Math.round((detailAnchor?.top ?? 0) - 10);
  const y = Math.max(area.y + 8, Math.min(rawY, area.y + area.height - height - 8));
  const nextBounds = { x, y, width: DETAIL_WIDTH, height };
  if (!sameBounds(detailPopover.getBounds(), nextBounds)) detailPopover.setBounds(nextBounds);
}

function clearDetailTimers() {
  clearTimeout(detailHideTimer);
  detailHideTimer = null;
  clearInterval(detailWatchTimer);
  detailWatchTimer = null;
}

export function showMetricDetail(serverId, anchor, state) {
  if (!popover || popover.isDestroyed() || !popover.isVisible() || !serverId) return;
  clearDetailTimers();
  cancelDetailIdleDestroy();
  detailServerId = String(serverId);
  if (anchor && Number.isFinite(anchor.top)) {
    detailAnchor = { top: anchor.top, height: Number.isFinite(anchor.height) ? anchor.height : 28 };
  }
  const win = ensureDetailPopover();
  placeDetail();
  if (state) {
    pendingDetailState = state;
    if (detailReady) win.webContents.send("shell:state", state);
  }
  if (!win.isVisible()) win.showInactive();
}

export function hideMetricDetail(immediate = false) {
  clearDetailTimers();
  if (!detailPopover || detailPopover.isDestroyed()) {
    detailServerId = null;
    pendingDetailState = null;
    return;
  }
  const closeNow = () => {
    clearDetailTimers();
    detailServerId = null;
    pendingDetailState = null;
    if (detailPopover && !detailPopover.isDestroyed() && detailPopover.isVisible()) detailPopover.hide();
    scheduleDetailIdleDestroy();
  };
  if (immediate || !detailPopover.isVisible()) return closeNow();
  detailHideTimer = setTimeout(() => {
    detailHideTimer = null;
    if (!detailPopover || detailPopover.isDestroyed() || !detailPopover.isVisible()) return closeNow();
    const p = screen.getCursorScreenPoint();
    const d = detailPopover.getBounds();
    const inDetail = p.x >= d.x - 6 && p.x <= d.x + d.width + 6 && p.y >= d.y - 6 && p.y <= d.y + d.height + 6;
    if (!inDetail) return closeNow();
    // 鼠标已移到侧边详情面板里：等鼠标离开它再收起
    let outSince = 0;
    detailWatchTimer = setInterval(() => {
      if (!detailPopover || detailPopover.isDestroyed() || !detailPopover.isVisible()) return closeNow();
      const cur = screen.getCursorScreenPoint();
      const box = detailPopover.getBounds();
      if (cur.x >= box.x - 6 && cur.x <= box.x + box.width + 6 && cur.y >= box.y - 6 && cur.y <= box.y + box.height + 6) {
        outSince = 0;
        return;
      }
      if (!outSince) outSince = Date.now();
      else if (Date.now() - outSince >= DETAIL_HIDE_DELAY) closeNow();
    }, 80);
  }, DETAIL_HIDE_DELAY);
}

export function metricDetailResize(height) {
  if (!detailPopover || detailPopover.isDestroyed()) return;
  const nextHeight = Math.max(110, Math.ceil(height));
  if (detailHeight === nextHeight) return;
  detailHeight = nextHeight;
  if (detailPopover.isVisible()) placeDetail();
}

export function metricDetailId() {
  return detailServerId;
}

export function detailPopoverWebContents() {
  return detailPopover && !detailPopover.isDestroyed() ? detailPopover.webContents : null;
}

/** 冒烟测试用：返回侧边详情面板状态与页面 */
export function metricDetailForTest() {
  return {
    visible: !!detailPopover && !detailPopover.isDestroyed() && detailPopover.isVisible(),
    serverId: detailServerId,
    bounds: detailPopover && !detailPopover.isDestroyed() ? detailPopover.getBounds() : null,
    webContents: detailPopoverWebContents(),
  };
}

function revealPopover(win, { peek, anchor, anchorRect } = {}) {
  if (!win || win.isDestroyed()) return;
  clearTimeout(blurTimer);
  blurTimer = null;
  const wasVisible = win.isVisible();
  const nextAnchor = anchor && !anchor.isDestroyed() ? anchor : activeTray && !activeTray.isDestroyed() ? activeTray : firstLiveTray();
  const nextRect = anchorRect && anchorRect.width > 0 && anchorRect.height > 0 ? anchorRect : null;
  const anchorChanged = nextAnchor !== activeTray || !sameBounds(nextRect, activeAnchorRect);
  activeTray = nextAnchor;
  activeAnchorRect = nextRect;
  peeking = peek;
  clearInterval(watchTimer);
  if (!wasVisible || anchorChanged) place(win);
  if (peek) {
    win.showInactive();
    watchLeave();
  } else {
    shownAt = Date.now();
    win.show();
    win.focus();
  }
  if (!wasVisible) actions.onPopoverShown();
}

function showPopover({ peek, anchor, anchorRect } = {}) {
  const win = ensurePopover();
  if (!popoverReady && !win.isVisible()) {
    pendingPopoverShow = { peek, anchor, anchorRect };
    return;
  }
  pendingPopoverShow = null;
  revealPopover(win, { peek, anchor, anchorRect });
}

/** 供外部锚点（如 Windows 任务栏贴边状态条）弹出或切换状态面板 */
export function showPopoverAtRect(anchorRect, { peek = true } = {}) {
  showPopover({ peek, anchorRect });
}

export function isPopoverVisible() {
  return !!popover && !popover.isDestroyed() && popover.isVisible();
}

/**
 * 悬停弹出时盯着鼠标：离开图标和面板（中间那几像素的缝也算在内）一小会儿就收起。
 * 面板没有焦点时页面里的鼠标事件不一定可靠，直接问系统鼠标在哪。
 */
function watchLeave() {
  let outSince = 0;
  watchTimer = setInterval(() => {
    if (!peeking || !popover || popover.isDestroyed() || !popover.isVisible()) return clearInterval(watchTimer);
    const t = currentAnchorBounds();
    if (!t || (!t.width && !t.height)) return hidePopover();
    const p = screen.getCursorScreenPoint();
    const b = popover.getBounds();
    const inside = (r, pad) => p.x >= r.x - pad && p.x <= r.x + r.width + pad && p.y >= r.y - pad && p.y <= r.y + r.height + pad;
    // 图标与面板之间的竖向过渡区域（兼容顶部菜单栏向下弹和底部任务栏向上弹）
    const topY = Math.min(t.y, b.y);
    const botY = Math.max(t.y + t.height, b.y + b.height);
    const bridge = { x: Math.min(t.x, b.x), y: topY, width: Math.max(t.width, b.width), height: botY - topY };
    let inDetailArea = false;
    if (detailPopover && !detailPopover.isDestroyed() && detailPopover.isVisible()) {
      const d = detailPopover.getBounds();
      const minX = Math.min(b.x, d.x);
      const maxX = Math.max(b.x + b.width, d.x + d.width);
      const minY = Math.min(b.y, d.y);
      const maxY = Math.max(b.y + b.height, d.y + d.height);
      const sideBridge = p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY;
      inDetailArea = inside(d, 4) || sideBridge;
    }
    if (inside(t, 4) || inside(b, 4) || inDetailArea || (inside(bridge, 0) && p.x >= t.x - 8 && p.x <= t.x + t.width + 8)) {
      outSince = 0;
      return;
    }
    if (!outSince) outSince = Date.now();
    else if (Date.now() - outSince >= LEAVE_DELAY) hidePopover();
  }, 80);
}

export function hidePopover() {
  clearInterval(watchTimer);
  clearTimeout(blurTimer);
  blurTimer = null;
  pendingPopoverShow = null;
  activeAnchorRect = null;
  peeking = false;
  hideMetricDetail(true);
  if (popover && !popover.isDestroyed() && popover.isVisible()) {
    popover.hide();
  }
  schedulePopoverIdleDestroy();
  // macOS 的 NSPanel 调用 hide() 后不一定触发 hide 事件。
  actions?.onPopoverHidden?.();
}

/** 退出前清理托盘弹窗与闲置回收定时器 */
export function disposeTrayPopovers() {
  cancelPopoverIdleDestroy();
  cancelDetailIdleDestroy();
  clearDetailTimers();
  clearInterval(watchTimer);
  clearTimeout(blurTimer);
  clearTimeout(peekTimer);
  if (detailPopover && !detailPopover.isDestroyed()) detailPopover.destroy();
  detailPopover = null;
  detailReady = false;
  pendingDetailState = null;
  if (popover && !popover.isDestroyed()) popover.destroy();
  popover = null;
  popoverReady = false;
  pendingPopoverShow = null;
}

/** 面板内容高度变了：窗口跟着变，顶边不动 */
export function popoverResize(height) {
  if (!popover || popover.isDestroyed()) return;
  const nextHeight = Math.max(120, Math.ceil(height));
  if (contentHeight === nextHeight) return;
  contentHeight = nextHeight;
  if (popover.isVisible()) place(popover);
}

export function popoverWebContents() {
  return popover && !popover.isDestroyed() ? popover.webContents : null;
}

/** 冒烟测试用：建好菜单栏面板（默认不显示），返回它的页面 */
export function openPopoverForTest(show = false) {
  if (show) showPopover({ peek: false });
  return ensurePopover().webContents;
}

/** 冒烟测试用：查看当前活着的菜单栏图标（是否默认图标、各自的 key 和 guid） */
export function trayStateForTest() {
  return {
    hasDefault: !!defaultTray && !defaultTray.isDestroyed(),
    defaultGuid: defaultTray && !defaultTray.isDestroyed() ? defaultTray.getGUID() : null,
    items: [...barTrays.entries()]
      .filter(([, entry]) => !entry.tray.isDestroyed())
      .map(([key, entry]) => ({ key, guid: entry.tray.getGUID(), bounds: entry.tray.getBounds() })),
  };
}
