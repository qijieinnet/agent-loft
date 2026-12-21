// 菜单栏（右上角）图标：默认是 App 图标；设置里选了额度或资源、并且查到了数据时，每一项各自渲染成独立的
// 菜单栏圆环图标（见 tray-image.js），保持系统原生间距，且支持按住 ⌘ 拖动排序并记住位置。
//   - 鼠标移上去：弹出面板（不抢焦点），列出各服务器的额度、设备资源、待处理、运行中；鼠标离开图标和面板就收起；
//   - 点击：面板固定住（拿到焦点，可以点里面的东西），点别处收起；
//   - 双击：打开主窗口（面板收起）；右键是菜单（打开主窗口、立即刷新、退出）。
// 系统自带的悬停文字提示在菜单栏里经常不出来，而且没法排版，所以不用。
//
// Windows 的托盘：没有悬停弹出，点一下弹出面板（任务栏在下面时面板在图标上方），再点或点别处收起；
// 双击、右键和 macOS 一样。
// Linux 的托盘（AppIndicator）不给点击事件，只能挂菜单：菜单里「额度和待处理」把面板弹在屏幕右上角。
import { BrowserWindow, Menu, nativeImage, nativeTheme, screen, Tray } from "electron";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { metricBars } from "./metric-selection.js";
import { quotaBars, renderQuotaImages } from "./tray-image.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const MAC = process.platform === "darwin";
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

/** @type {Tray | null} 默认图标（macOS 无圆环图标时兜底；Windows / Linux 唯一的托盘图标） */
let defaultTray = null;
/** @type {Map<string, { tray: Tray, signature: string }>} macOS 下每项额度或资源对应的独立菜单栏图标 */
const barTrays = new Map();
/** @type {Tray | null} 当前弹出面板对齐的菜单栏图标 */
let activeTray = null;
/** @type {Tray | null} 正在等待悬停延迟弹出的图标 */
let peekTray = null;
/** @type {BrowserWindow | null} */
let popover = null;
/** @type {BrowserWindow | null} 悬停设备资源条时在旁弹出的详情面板 */
let detailPopover = null;
let detailServerId = null;
let detailAnchor = null;
let detailHeight = 200;
let detailHideTimer = null;
let detailWatchTimer = null;
let actions = null;
/** 面板是鼠标悬停弹出来的（还没点过）：鼠标一离开就收 */
let peeking = false;
let peekTimer = null;
let watchTimer = null;
/** 面板内容高度：窗口高度随内容更新 */
let contentHeight = 240;
/** 上次收起的时间：Windows 上点托盘图标会先让面板失焦收起，紧接着的那次点击不该再把它打开 */
let hiddenAt = 0;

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

function barSignature(bar) {
  if (bar.kind === "metric") return `m:${bar.metric}:${bar.ring}`;
  return "ring" in bar ? `r:${bar.agent}:${bar.ring}` : `s:${bar.agent}:${bar.top}:${bar.bottom}`;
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

/** 托盘的右键菜单（Linux 上是唯一的入口，所以多一项弹出面板） */
function contextMenu() {
  return Menu.buildFromTemplate([
    { label: "打开 Agent Loft", click: () => actions.showMain() },
    ...(actions.newWindow ? [{ label: "新建窗口", accelerator: MAC ? "Command+N" : "Ctrl+N", click: () => actions.newWindow() }] : []),
    // 开关：面板可能拿不到焦点（桌面的防抢焦点），失焦收起就不灵了，这里也得能收起
    ...(LINUX ? [{ label: popover?.isVisible() ? "收起额度面板" : "额度和待处理…", click: () => (popover?.isVisible() ? hidePopover() : showPopover({ peek: false })) }] : []),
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
  defaultTray = new Tray(trayIcon());
  activeTray = defaultTray;
  defaultTray.setToolTip("Agent Loft");

  if (LINUX) {
    defaultTray.setContextMenu(contextMenu());
    // 少数不走 AppIndicator 的托盘会给点击：直接打开主窗口
    defaultTray.on("click", () => actions.showMain());
    return defaultTray;
  }

  defaultTray.on("click", () => {
    if (popover?.isVisible()) return hidePopover();
    if (Date.now() - hiddenAt < 300) return;
    showPopover({ peek: false, anchor: defaultTray });
  });
  defaultTray.on("double-click", () => {
    hidePopover();
    actions.showMain();
  });
  defaultTray.on("right-click", () => {
    hidePopover();
    defaultTray.popUpContextMenu(contextMenu());
  });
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

function applyBarTrays(bars, renderedByKey) {
  const wantedKeys = new Set(bars.map((b) => b.key));
  let readyCount = 0;

  for (const bar of bars) {
    const existing = barTrays.get(bar.key);
    const image = renderedByKey.get(bar.key) ?? null;
    if (existing && !existing.tray.isDestroyed()) {
      if (image) {
        existing.tray.setImage(image);
        existing.signature = barSignature(bar);
      }
      readyCount++;
    } else if (image) {
      readyCount++;
    }
  }

  // 一个圆环图标都没画出来时保留默认图标，不能让菜单栏里没有任何入口
  if (readyCount === 0) {
    ensureDefaultMacTray();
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
  // 用户按住 ⌘ 拖动过位置后，macOS 会按固定 guid 自动还原各自的位置。
  for (let i = bars.length - 1; i >= 0; i--) {
    const bar = bars[i];
    if (barTrays.has(bar.key)) continue;
    const image = renderedByKey.get(bar.key);
    if (!image) continue;
    const t = createMacTray(image, trayGuid(bar.key));
    barTrays.set(bar.key, { tray: t, signature: barSignature(bar) });
  }

  // 已有独立圆环图标后，收掉默认图标
  if (defaultTray && !defaultTray.isDestroyed()) defaultTray.destroy();
  defaultTray = null;

  // 若有某项临时没画出来，清空签名以便下次刷新重试
  const complete = bars.every((bar) => {
    const entry = barTrays.get(bar.key);
    return entry && !entry.tray.isDestroyed() && entry.signature === barSignature(bar);
  });
  if (!complete) wantState = null;

  syncAnchorAfterTrayChange();
}

/**
 * macOS：按各服务器的额度和设备资源更新菜单栏图标。每一项各自渲染成一个独立的菜单栏图标（带固定 guid，可按住 ⌘
 * 拖动排序且重启后保持位置）；一个都没选、或者选的都还没查到数据，用默认图标。其他平台的托盘图标太小放不下，不变。
 */
export function setTrayQuota(servers, items, mode, metricItems = []) {
  if (!MAC || !actions) return Promise.resolve();
  const bars = [...quotaBars(servers, items, mode), ...metricBars(servers, metricItems)];
  const nextState = bars.length ? JSON.stringify(bars) : null;
  if (nextState === wantState) return Promise.resolve();
  wantState = nextState;
  const seq = ++renderSeq;

  if (!bars.length) {
    ensureDefaultMacTray();
    for (const entry of barTrays.values()) {
      if (!entry.tray.isDestroyed()) entry.tray.destroy();
    }
    barTrays.clear();
    syncAnchorAfterTrayChange();
    return Promise.resolve();
  }

  const toRender = bars.filter((bar) => {
    const entry = barTrays.get(bar.key);
    return !entry || entry.tray.isDestroyed() || entry.signature !== barSignature(bar);
  });
  if (!toRender.length) {
    applyBarTrays(bars, new Map());
    return Promise.resolve();
  }

  return renderQuotaImages(toRender).then((images) => {
    // 画的这段时间里又变了：以最新的为准
    if (seq !== renderSeq) return;
    const rendered = new Map();
    if (images) {
      toRender.forEach((bar, i) => {
        if (images[i]) rendered.set(bar.key, images[i]);
      });
    }
    applyBarTrays(bars, rendered);
  });
}

/** 未读数：macOS 在 Dock 角标上（main.js），其他平台放进托盘的悬停提示 */
export function setTrayUnread(n) {
  if (MAC || !defaultTray || defaultTray.isDestroyed()) return;
  defaultTray.setToolTip(n ? `Agent Loft · ${n} 条未读` : "Agent Loft");
}

function ensurePopover() {
  if (popover && !popover.isDestroyed()) return popover;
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
    peeking = false;
    clearInterval(watchTimer);
  });
  popover.on("blur", () => {
    if (!peeking) hidePopover();
  });
  popover.on("hide", () => {
    hideMetricDetail(true);
    actions?.onPopoverHidden?.();
  });
  popover.on("closed", () => {
    hideMetricDetail(true);
    actions?.onPopoverHidden?.();
  });
  // Esc 收起
  popover.webContents.on("before-input-event", (_e, input) => {
    if (input.type === "keyDown" && input.key === "Escape") hidePopover();
  });
  // Linux 的托盘菜单要跟着面板开关换文字
  if (LINUX) for (const ev of ["show", "hide"]) popover.on(ev, () => defaultTray?.setContextMenu(contextMenu()));
  void popover.loadFile(path.join(here, "shell/popover.html"));
  return popover;
}

function place(win) {
  const anchor = activeTray && !activeTray.isDestroyed() ? activeTray : firstLiveTray();
  const trayBounds = anchor ? anchor.getBounds() : { x: 0, y: 0, width: 0, height: 0 };
  const point = trayBounds.width ? trayBounds : screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(point).workArea;
  const bottom = area.y + area.height;
  const above = trayBounds.width && trayBounds.y > area.y + area.height / 2;
  const edge = !trayBounds.width ? area.y + 8 : above ? Math.min(trayBounds.y, bottom) - 8 : Math.max(area.y, trayBounds.y + trayBounds.height) + 4;
  const room = above ? edge - area.y : bottom - edge;
  const height = Math.min(contentHeight, Math.max(120, room - 8));
  const center = trayBounds.width ? trayBounds.x + trayBounds.width / 2 : area.x + area.width;
  const x = Math.max(area.x + 8, Math.min(Math.round(center - POPOVER_WIDTH / 2), area.x + area.width - POPOVER_WIDTH - 8));
  win.setBounds({ x, y: Math.round(above ? edge - height : edge), width: POPOVER_WIDTH, height });
  if (detailPopover && !detailPopover.isDestroyed() && detailPopover.isVisible()) placeDetail();
}

function ensureDetailPopover() {
  if (detailPopover && !detailPopover.isDestroyed()) return detailPopover;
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
  detailPopover.setBounds({ x, y, width: DETAIL_WIDTH, height });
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
  detailServerId = String(serverId);
  if (anchor && Number.isFinite(anchor.top)) {
    detailAnchor = { top: anchor.top, height: Number.isFinite(anchor.height) ? anchor.height : 28 };
  }
  const win = ensureDetailPopover();
  placeDetail();
  if (state) win.webContents.send("shell:state", state);
  if (!win.isVisible()) win.showInactive();
}

export function hideMetricDetail(immediate = false) {
  clearDetailTimers();
  if (!detailPopover || detailPopover.isDestroyed()) {
    detailServerId = null;
    return;
  }
  const closeNow = () => {
    clearDetailTimers();
    detailServerId = null;
    if (detailPopover && !detailPopover.isDestroyed() && detailPopover.isVisible()) detailPopover.hide();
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

function showPopover({ peek, anchor } = {}) {
  const win = ensurePopover();
  const wasVisible = win.isVisible();
  const nextAnchor = anchor && !anchor.isDestroyed() ? anchor : activeTray && !activeTray.isDestroyed() ? activeTray : firstLiveTray();
  const anchorChanged = nextAnchor !== activeTray;
  activeTray = nextAnchor;
  peeking = peek;
  clearInterval(watchTimer);
  if (!wasVisible || anchorChanged) place(win);
  if (peek) {
    win.showInactive();
    watchLeave();
  } else {
    win.show();
    win.focus();
  }
  if (!wasVisible) actions.onPopoverShown();
}

/**
 * 悬停弹出时盯着鼠标：离开图标和面板（中间那几像素的缝也算在内）一小会儿就收起。
 * 面板没有焦点时页面里的鼠标事件不一定可靠，直接问系统鼠标在哪。
 */
function watchLeave() {
  let outSince = 0;
  watchTimer = setInterval(() => {
    if (!peeking || !popover || popover.isDestroyed() || !popover.isVisible()) return clearInterval(watchTimer);
    const anchor = activeTray && !activeTray.isDestroyed() ? activeTray : firstLiveTray();
    if (!anchor) return hidePopover();
    const p = screen.getCursorScreenPoint();
    const t = anchor.getBounds();
    const b = popover.getBounds();
    const inside = (r, pad) => p.x >= r.x - pad && p.x <= r.x + r.width + pad && p.y >= r.y - pad && p.y <= r.y + r.height + pad;
    // 图标和面板之间的竖条
    const bridge = { x: Math.min(t.x, b.x), y: t.y, width: Math.max(t.width, b.width), height: b.y - t.y };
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
    if (inside(t, 2) || inside(b, 4) || inDetailArea || (inside(bridge, 0) && p.x >= t.x - 8 && p.x <= t.x + t.width + 8)) {
      outSince = 0;
      return;
    }
    if (!outSince) outSince = Date.now();
    else if (Date.now() - outSince >= LEAVE_DELAY) hidePopover();
  }, 80);
}

export function hidePopover() {
  clearInterval(watchTimer);
  peeking = false;
  hideMetricDetail(true);
  if (popover && !popover.isDestroyed() && popover.isVisible()) {
    popover.hide();
    hiddenAt = Date.now();
  }
  // macOS 的 NSPanel 调用 hide() 后不一定触发 hide 事件。
  actions?.onPopoverHidden?.();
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
