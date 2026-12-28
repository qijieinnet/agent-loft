import RFB from "../vendor/novnc/core/rfb.js";
import { fill, h, icon, isTouch, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { copyText } from "../lib/markdown.js";
import { modal, showMenu } from "../lib/overlay.js";
import { S } from "../state.js";
import { renderSidebar } from "./sidebar.js";
import { createTouch } from "./desktop-touch.js";

// ---------- 远程桌面（noVNC） ----------
// 画面、鼠标、键盘、剪贴板都走 VNC 协议：页面 ↔ /ws/desktop ↔ 服务端的 VNC（Linux 上是 agent-loft 按需起的 x11vnc）。
// 进来时不自动连，点了「连接」才连（Linux 上会起 x11vnc）。
// 离开远程控制页时连接不断，画面在后台照常更新；断线了自己重连，点了「断开」才不连。
// 手机上：触摸事件由 desktop-touch.js 接管（触控板 / 触摸两种模式、双指本地放大），下面多一排按键。
// 画质：除了「原画」，服务端都会把画面缩小、压成 JPEG 再发过来（vnc-transcode.ts），换画质要重连。
// 多块屏：可以只看其中一块（服务端只截那块再缩），名字是系统里的显示器名称；也只在转码时管用，换屏幕要重连。

/** 画质档位：和服务端 DESKTOP_QUALITIES / MACOS_NATIVE_PRESETS 对应 */
const QUALITIES = [
  ["smooth", "流畅", "长边 1280，最省流量"],
  ["standard", "标准", "长边 1920"],
  ["high", "高清", "长边 2560"],
  ["original", "原画", "原生分辨率（VNC 下无损，仅建议局域网）"],
];
const savedQuality = localStorage.getItem("aim.deskQuality");
const savedMode = localStorage.getItem("aim.deskMode");

/** 连上后问几次有哪几块屏：macOS 的要服务端从画面里学，刚连上时可能还没学到 */
const MONITOR_POLLS = 6;
/** 实时性能指标轮询间隔 */
const STATS_POLL_MS = 1200;

const D = {
  rfb: null,
  quality: QUALITIES.some(([id]) => id === savedQuality) ? savedQuality : "standard",
  /** macOS 可选模式："" 按服务端设置，"native" 原生高速 H.264，"vnc" VNC 兜底 */
  mode: savedMode === "native" || savedMode === "vnc" ? savedMode : "",
  /** 本次连接实际使用的源（"native" | "vnc"）与 macOS 辅助功能权限状态 */
  activeSource: "",
  accessibility: null,
  /** 只看第几块屏（从 1 数），0 是全部 */
  monitor: Number(localStorage.getItem("aim.deskMonitor")) || 0,
  /** 远程那边有哪几块屏：[{ name }]，不到两块时不显示选屏幕 */
  monitors: [],
  monitorPoll: 0,
  /** 实时性能 HUD 开关与最新指标 */
  showStats: localStorage.getItem("aim.deskStats") === "1",
  statsExpanded: false,
  stats: null,
  statsTimer: 0,
  /** idle / connecting / connected / error */
  state: "idle",
  message: "",
  /** 用户想不想连着：点了「断开」就是 false，不再自动重连 */
  want: false,
  backoff: 1000,
  retry: 0,
  /** 缩放到窗口里（否则按原始大小、可以滚动）。手机上一直缩放到窗口，靠双指放大 */
  fit: isTouch || localStorage.getItem("aim.deskFit") !== "0",
  /** 按一下就粘住的修饰键（keysym），下一个按键 / 点击带上它们 */
  mods: new Set(),
  viewOnly: false,
  name: "",
  /** 远程那边最近复制的文字 */
  remoteClip: "",
  pane: null,
  tools: null,
  screen: null,
  status: null,
  hud: null,
};

function setLive(on) {
  if (S.remoteLive.desktop === on) return;
  S.remoteLive.desktop = on;
  renderSidebar();
}

/** 远程控制页切到「桌面」：没连着时中间一个「连接」按钮，点了才连 */
export function showDesktop(pane, tools) {
  if (!D.pane) {
    D.pane = pane;
    D.status = h("div", { class: "desk-status" });
    D.screen = h("div", { class: "desk-screen" });
    D.zoomBadge = h("button", { class: "desk-zoom", hidden: true, onclick: () => D.touch?.resetZoom() });
    D.hint = h("div", { class: "desk-hint", hidden: true });
    D.idle = h(
      "div",
      { class: "desk-idle", hidden: true },
      icon("monitor"),
      h("div", { class: "muted" }, "远程桌面未连接"),
      h("button", { class: "btn primary", onclick: reconnect }, icon("plug"), "连接桌面"),
    );
    D.keysBtn = isTouch
      ? h("button", { class: "desk-fbtn", title: "按键", "aria-label": "按键", onclick: () => toggleFullKeys() }, icon("keyboard"))
      : null;
    D.exitFull = h("button", { class: "desk-fbtn", title: "退出全屏", "aria-label": "退出全屏", onclick: () => setFull(false) }, icon("shrink"));
    D.fullBar = h("div", { class: "desk-fullbar", hidden: true }, D.exitFull, D.keysBtn);
    D.hud = h("button", {
      class: "desk-hud",
      type: "button",
      hidden: true,
      title: "点击展开/收起采集、编码与延迟明细",
      onclick: () => {
        D.statsExpanded = !D.statsExpanded;
        renderHud();
      },
    });
    D.viewport = h("div", { class: "desk-viewport" }, D.screen, D.hud, D.zoomBadge, D.hint, D.idle, D.fullBar);
    D.keyInput = isTouch ? mobileKeyInput() : null;
    D.keyRow = isTouch ? keyRow() : null;
    fill(pane, D.status, D.viewport, D.keyRow, D.keyInput);
    if (isTouch) {
      D.touch = createTouch({
        viewport: D.viewport,
        screen: D.screen,
        send: sendPointer,
        active: () => D.state === "connected",
        mods: { down: holdMods, up: releaseMods },
        onZoom: (z) => {
          D.zoomBadge.hidden = z <= 1.01;
          D.zoomBadge.textContent = `${z.toFixed(1)}× · 还原`;
        },
      });
    }
  }
  D.tools = tools;
  renderTools();
  renderStatus();
}

/** 当前生效的桌面模式（仅 macOS 支持 native/vnc 切换） */
function effectiveMode() {
  if (!S.remote?.desktop?.nativeAvailable) return "vnc";
  if (D.mode === "native" || D.mode === "vnc") return D.mode;
  return S.remote?.desktop?.source === "auto" ? "native" : "vnc";
}

function setDesktopMode(next) {
  D.mode = next;
  localStorage.setItem("aim.deskMode", next);
  renderTools();
  toast(next === "native" ? "已切换为 macOS 原生高速模式" : "已切换为 VNC 模式（兼容锁屏）");
  if (D.want || D.state === "error") reconnect();
}

async function connect() {
  clearTimeout(D.retry);
  if (!D.want || D.rfb) return;
  D.state = "connecting";
  D.message = "";
  D.stats = null;
  D.accessibility = null;
  render();
  const mode = effectiveMode();
  const modeQs = S.remote?.desktop?.nativeAvailable ? `&mode=${mode}` : "";
  let password;
  try {
    const res = await api(`/api/desktop/session${S.remote?.desktop?.nativeAvailable ? `?mode=${mode}` : ""}`, { method: "POST" });
    password = res.password;
    D.activeSource = res.source ?? mode;
    D.accessibility = typeof res.accessibility === "boolean" ? res.accessibility : null;
    if (Array.isArray(res.screens) && res.screens.length) D.monitors = res.screens;
  } catch (err) {
    return fail(err.message, err.status !== 403 && err.status !== 503);
  }
  // 等密码的这会儿里点了断开，或者又发起了一次连接（切回前台、点了重连）：这次作罢
  if (!D.want || D.rfb) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const rfb = new RFB(D.screen, `${proto}://${location.host}/ws/desktop?q=${D.quality}&screen=${D.monitor}${modeQs}`, { credentials: { password }, shared: true, wsProtocols: [] });
  D.rfb = rfb;
  rfb.scaleViewport = D.fit;
  // 不裁剪：原始大小时 noVNC 的画面容器自己出滚动条
  rfb.clipViewport = false;
  rfb.resizeSession = false;
  rfb.viewOnly = D.viewOnly;
  rfb.showDotCursor = true;
  // 画面没铺满时的边：和外框一个颜色，别再多出一圈灰
  rfb.background = "#111";
  rfb.qualityLevel = 6;
  rfb.compressionLevel = 2;
  // 握手卡住了（VNC 服务不回话之类）：别一直「正在连接」，断开后按退避重连
  const stuck = setTimeout(() => {
    if (D.rfb !== rfb || D.state !== "connecting") return;
    D.rfb = null;
    rfb.disconnect();
    fail("连了 20 秒还没连上桌面，正在重试…", true);
  }, 20_000);
  rfb.addEventListener("disconnect", () => clearTimeout(stuck));
  rfb.addEventListener("connect", () => {
    clearTimeout(stuck);
    D.state = "connected";
    D.backoff = 1000;
    setLive(true);
    render();
    syncStatsPoll();
    loadMonitors(rfb, MONITOR_POLLS);
    // 第一帧到了画布才有大小
    setTimeout(() => {
      D.touch?.connected();
      rotateHint();
    }, 300);
  });
  rfb.addEventListener("disconnect", (e) => {
    if (D.rfb !== rfb) return;
    D.rfb = null;
    D.stats = null;
    stopStatsPoll();
    setLive(false);
    if (!D.want) {
      // 认证失败之后 noVNC 还会报一次断开：别把「认证失败」盖成「已断开」
      if (D.state !== "error") D.state = "idle";
      return render();
    }
    // 意外断开（网络、服务重启、x11vnc 被停）：问一下还能不能用，能用就过一会儿重连
    void api("/api/remote").then(
      (r) => {
        if (!r.desktop?.allowed || !r.desktop.available) {
          // 权限或设置变了：侧栏、远程控制页跟着更新
          document.dispatchEvent(new Event("aim:remote"));
          return fail("远程桌面现在用不了了", false);
        }
        fail(e.detail?.clean ? "桌面连接已断开，正在重连…" : "连接断了，正在重连…", true);
      },
      () => fail("连不上服务器，正在重连…", true),
    );
  });
  // 只给得出密码：要用户名的认证（macOS 屏幕共享没开 VNC 密码时只剩苹果自己的认证）、没填密码却要密码的，
  // 再交一次也还是缺，noVNC 会一直要下去，页面停在「正在连接桌面…」：直接说清楚
  rfb.addEventListener("credentialsrequired", (e) => {
    const types = e.detail?.types ?? ["password"];
    if (!types.includes("username") && (password || !types.includes("password"))) return rfb.sendCredentials({ password });
    D.want = false;
    D.rfb = null;
    rfb.disconnect();
    fail(
      types.includes("username")
        ? "这个 VNC 服务要用户名登录（macOS 屏幕共享没开 VNC 密码）：在 设置 → 实例管理 → 终端与桌面 里填上 Mac 的用户名和登录密码"
        : "VNC 服务要密码，但设置里还没填：在 设置 → 实例管理 → 终端与桌面 里填上 VNC 密码",
      false,
    );
  });
  rfb.addEventListener("securityfailure", (e) => {
    D.want = false;
    // noVNC 按单字节读原因：服务端（苹果认证）给的是 UTF-8 的中文，转回来
    let reason = String(e.detail?.reason ?? "");
    try {
      reason = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(reason, (c) => c.charCodeAt(0)));
    } catch {
      // 本来就不是 UTF-8：原样用
    }
    reason = reason.replace(/[\s!！.。]+$/, "");
    fail(`VNC 认证失败${reason ? `（${reason}）` : ""}。用的是已有的 VNC 服务的话，检查设置里的用户名和密码`, false);
  });
  rfb.addEventListener("clipboard", (e) => (D.remoteClip = e.detail.text ?? ""));
  rfb.addEventListener("desktopname", (e) => {
    D.name = e.detail.name ?? "";
    renderStatus();
  });
}

/** 问服务端有哪几块屏；还没学到（macOS 的刚连上）就过一会儿再问，连接换了就不问了 */
function loadMonitors(rfb, left) {
  clearTimeout(D.monitorPoll);
  void api("/api/desktop/screens").then(
    ({ screens }) => {
      if (D.rfb !== rfb) return;
      D.monitors = screens;
      renderTools();
      if (screens.length < 2 && left > 1) D.monitorPoll = setTimeout(() => loadMonitors(rfb, left - 1), 1500);
    },
    () => {},
  );
}

/** 出错了：retry 为真时按退避重连 */
function fail(message, retry) {
  D.state = "error";
  D.message = message;
  setLive(false);
  if (retry && D.want) {
    D.retry = setTimeout(() => void connect(), D.backoff);
    D.backoff = Math.min(D.backoff * 2, 30_000);
  }
  render();
}

function disconnect() {
  D.want = false;
  clearTimeout(D.retry);
  stopStatsPoll();
  const rfb = D.rfb;
  D.rfb = null;
  D.stats = null;
  D.accessibility = null;
  D.state = "idle";
  setLive(false);
  rfb?.disconnect();
  render();
}

function reconnect() {
  D.want = true;
  D.backoff = 1000;
  if (D.rfb) {
    const rfb = D.rfb;
    D.rfb = null;
    rfb.disconnect();
  }
  void connect();
}

// 手机切回前台、网络恢复：断着的马上重连
const wake = () => {
  if (D.want && !D.rfb && document.visibilityState === "visible") reconnect();
};
document.addEventListener("visibilitychange", wake);
window.addEventListener("online", wake);

// ---------- 工具栏和状态 ----------

function render() {
  renderTools();
  renderStatus();
  renderHud();
}

function renderStatus() {
  if (!D.status) return;
  const warnAccessibility = D.state === "connected" && D.activeSource === "native" && D.accessibility === false;
  const text =
    D.state === "connected"
      ? warnAccessibility
        ? "未授「辅助功能」权限：当前仅可观看，请在 设置 → 终端与桌面 申请权限后恢复键鼠控制"
        : null
      : D.state === "connecting"
        ? "正在连接桌面…"
        : D.state === "error"
          ? D.message
          : null;
  D.status.hidden = !text;
  const showVncFallback = D.state === "error" && S.remote?.desktop?.nativeAvailable && effectiveMode() === "native";
  fill(
    D.status,
    text ? h("span", { class: D.state === "error" ? "error-text" : "muted" }, text) : null,
    D.state === "error" && !D.want ? h("button", { class: "btn small", onclick: reconnect }, "重试") : null,
    showVncFallback ? h("button", { class: "btn small", onclick: () => setDesktopMode("vnc") }, "改用 VNC") : null,
  );
  // 没连着（还没点过连接、点了断开）：中间的「连接桌面」
  D.idle.hidden = D.state !== "idle";
  D.screen.classList.toggle("dim", D.state !== "connected");
  D.touch?.refresh();
}

function stopStatsPoll() {
  clearInterval(D.statsTimer);
  D.statsTimer = 0;
}

function syncStatsPoll() {
  stopStatsPoll();
  if (!D.showStats || D.state !== "connected") return renderHud();
  const pull = () => {
    if (!D.showStats || D.state !== "connected") return;
    void api("/api/desktop/stats").then(
      ({ stats }) => {
        D.stats = stats ?? null;
        if (typeof stats?.accessibility === "boolean") D.accessibility = stats.accessibility;
        renderHud();
      },
      () => {},
    );
  };
  pull();
  D.statsTimer = setInterval(pull, STATS_POLL_MS);
}

function toggleStats() {
  D.showStats = !D.showStats;
  localStorage.setItem("aim.deskStats", D.showStats ? "1" : "0");
  renderTools();
  syncStatsPoll();
}

function formatRate(kbps) {
  if (!kbps || kbps < 1) return "0 KB/s";
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
  return `${Math.round(kbps / 8)} KB/s`;
}

function renderHud() {
  if (!D.hud) return;
  if (!D.showStats || D.state !== "connected") {
    D.hud.hidden = true;
    return;
  }
  D.hud.hidden = false;
  const st = D.stats;
  if (!st) {
    fill(D.hud, h("div", { class: "desk-hud-row" }, h("span", { class: "desk-hud-dot" }), h("span", {}, "统计采集中…")));
    return;
  }
  const tag =
    st.engine === "macos-native"
      ? st.codec === "h264"
        ? "原生 H.264"
        : "原生 JPEG"
      : st.engine === "vnc-bridge"
        ? "VNC 原画"
        : "VNC 转码";
  const rtt = st.rttMs;
  const dotCls =
    st.engine === "vnc-bridge"
      ? "good"
      : (rtt !== null && rtt >= 200) || (st.fps > 0 && st.fps < 5)
        ? "bad"
        : (rtt !== null && rtt >= 80) || (st.fps > 0 && st.fps < 15)
          ? "warn"
          : "good";
  const mainItems = [
    h("span", { class: `desk-hud-dot ${dotCls}` }),
    h("span", { class: "desk-hud-tag" }, tag),
    st.width > 0 ? h("span", {}, `${st.width}×${st.height}`) : null,
    st.engine !== "vnc-bridge" ? h("span", {}, `${Math.round(st.fps)} fps`) : null,
    rtt !== null ? h("span", {}, `${rtt} ms`) : null,
    h("span", {}, formatRate(st.kbps)),
  ];
  const subParts = [];
  if (st.srcWidth && st.srcHeight && (st.srcWidth !== st.width || st.srcHeight !== st.height)) {
    subParts.push(`源 ${st.srcWidth}×${st.srcHeight}`);
  }
  if (st.captureMs !== null) subParts.push(`采集 ${st.captureMs}ms`);
  if (st.encodeMs !== null) subParts.push(`编码 ${st.encodeMs}ms`);
  if (st.droppedFrames > 0) subParts.push(`丢帧 ${st.droppedFrames}`);
  if (st.continuous) subParts.push("持续推送");
  fill(
    D.hud,
    h("div", { class: "desk-hud-row" }, ...mainItems),
    D.statsExpanded && subParts.length ? h("div", { class: "desk-hud-sub" }, subParts.join(" · ")) : null,
  );
}

/** 手机竖着看横的桌面：提示一次横过来 */
function rotateHint() {
  const c = D.screen.querySelector("canvas");
  if (!isTouch || !c || innerHeight <= innerWidth || c.width <= c.height || sessionStorage.getItem("aim.deskRotate")) return;
  sessionStorage.setItem("aim.deskRotate", "1");
  D.hint.textContent = "横过来看更大 · 双指张开可以放大";
  D.hint.hidden = false;
  setTimeout(() => (D.hint.hidden = true), 5000);
}

/** 手势发来的鼠标：按帧缓冲坐标直接发（noVNC 的公开接口没有这个） */
function sendPointer(x, y, mask) {
  if (D.state !== "connected" || D.viewOnly || !D.rfb?._sock) return;
  RFB.messages.pointerEvent(D.rfb._sock, x, y, mask);
}

function tool(label, iconName, onclick, opts = {}) {
  return h(
    "button",
    { class: `icon-btn desk-tool${opts.on ? " on" : ""}`, title: label, "aria-label": label, disabled: opts.disabled, onclick },
    icon(iconName),
  );
}

function renderTools() {
  if (!D.tools || D.tools.closest(".remote-pane")?.querySelector(".remote-body:not([hidden])") !== D.pane) return;
  const on = D.state === "connected";
  const trackpad = D.touch?.mode === "trackpad";
  fill(
    D.tools,
    D.touch ? tool(trackpad ? "触控板模式（点一下换成触摸模式）" : "触摸模式（点一下换成触控板模式）", trackpad ? "pointer" : "hand", toggleTouchMode) : null,
    D.touch ? tool("手势说明", "help", openGestureHelp) : null,
    tool("剪贴板", "clipboard", openClipboard, { disabled: !on }),
    tool("发送按键", "command", (e) => openKeysMenu(e.currentTarget), { disabled: !on || D.viewOnly }),
    tool(D.viewOnly ? "只看（点一下恢复控制）" : "只看不控制", "eye", toggleViewOnly, { on: D.viewOnly }),
    tool(`画质：${QUALITIES.find(([id]) => id === D.quality)[1]}${S.remote?.desktop?.nativeAvailable ? ` · ${effectiveMode() === "native" ? "原生" : "VNC"}` : ""}`, "gauge", (e) => openQualityMenu(e.currentTarget)),
    tool(D.showStats ? "隐藏实时性能指标" : "显示实时性能指标（FPS / 延迟 / 码率）", "activity", toggleStats, { on: D.showStats }),
    D.monitors.length > 1 ? tool(`屏幕：${monitorName()}`, "monitor", (e) => openMonitorMenu(e.currentTarget)) : null,
    // 手机上靠双指放大，不切原始大小
    isTouch ? null : tool(D.fit ? "原始大小" : "缩放到窗口", D.fit ? "maximize" : "restore", toggleFit),
    tool("全屏", "expand", () => setFull(true)),
    on || D.state === "connecting" ? tool("断开连接", "unplug", disconnect) : tool("连接", "plug", reconnect),
  );
}

// 全屏：浏览器支持就用真全屏；iPhone 的 Safari 不支持元素全屏，改成铺满整个页面（盖住顶栏、侧栏）
const fsEnabled = () => document.fullscreenEnabled || document.webkitFullscreenEnabled;
const fsElement = () => document.fullscreenElement ?? document.webkitFullscreenElement;

function setFull(on) {
  if (on) {
    if (fsEnabled()) {
      const req = D.pane.requestFullscreen ?? D.pane.webkitRequestFullscreen;
      // 被浏览器拒了（比如不是用户点的）：退回铺满页面
      Promise.resolve(req?.call(D.pane)).catch(() => D.pane.classList.add("desk-full"));
    } else D.pane.classList.add("desk-full");
  } else {
    D.pane.classList.remove("desk-full");
    if (fsElement() === D.pane) (document.exitFullscreen ?? document.webkitExitFullscreen)?.call(document);
  }
  syncFull();
}

/**
 * 全屏时画面左上角「退出全屏」（手机上没有 Esc；真全屏在电脑上按 Esc 就行，不显示）。
 * 手机上全屏时下面那排键先收起来，左上角的「按键」拉出来
 */
function syncFull() {
  if (!D.pane) return;
  const pseudo = D.pane.classList.contains("desk-full");
  const full = pseudo || fsElement() === D.pane;
  if (full !== D.pane.classList.contains("full")) {
    D.pane.classList.toggle("full", full);
    toggleFullKeys(false);
  }
  D.fullBar.hidden = !(pseudo || (isTouch && full));
}

function toggleFullKeys(open = !D.pane.classList.contains("keys-open")) {
  D.pane.classList.toggle("keys-open", open);
  D.keysBtn?.classList.toggle("on", open);
  if (!open && document.activeElement === D.keyInput) D.keyInput.blur();
}
document.addEventListener("fullscreenchange", syncFull);
document.addEventListener("webkitfullscreenchange", syncFull);

function toggleViewOnly() {
  D.viewOnly = !D.viewOnly;
  if (D.rfb) D.rfb.viewOnly = D.viewOnly;
  toast(D.viewOnly ? "只看：鼠标键盘不会发给桌面" : "已恢复控制");
  renderTools();
}

/** 选画质（macOS 上一并支持切换「原生高速 / VNC 兜底」）：存下来，连着的话马上重连 */
function openQualityMenu(anchor) {
  const modeItems = S.remote?.desktop?.nativeAvailable
    ? [
        {
          label: `${effectiveMode() === "native" ? "✓ " : "　 "}原生高速 · 硬件 H.264 60fps（推荐）`,
          onclick: () => {
            if (effectiveMode() === "native") return;
            setDesktopMode("native");
          },
        },
        {
          label: `${effectiveMode() === "vnc" ? "✓ " : "　 "}VNC 模式 · 兼容锁屏界面`,
          onclick: () => {
            if (effectiveMode() === "vnc") return;
            setDesktopMode("vnc");
          },
        },
        "sep",
      ]
    : [];
  showMenu(anchor, [
    ...modeItems,
    ...QUALITIES.map(([id, name, hint]) => ({
      label: `${id === D.quality ? "✓ " : "　 "}${name} · ${hint}`,
      onclick: () => {
        if (id === D.quality) return;
        D.quality = id;
        localStorage.setItem("aim.deskQuality", id);
        renderTools();
        toast(`画质：${name}`);
        if (D.want) reconnect();
      },
    })),
  ]);
}

function monitorName() {
  return D.monitors[D.monitor - 1]?.name ?? "全部屏幕";
}

/** 选只看哪块屏：存下来，连着的话马上重连。VNC 原画是原样转发，截不了 */
function openMonitorMenu(anchor) {
  if (D.quality === "original" && effectiveMode() !== "native") {
    return toast("VNC 原画是原样转发，只能看全部屏幕；换成流畅、标准、高清或原生模式才能选", 3000);
  }
  showMenu(
    anchor,
    [{ name: "全部屏幕" }, ...D.monitors].map(({ name }, i) => ({
      label: `${i === (D.monitors[D.monitor - 1] ? D.monitor : 0) ? "✓ " : "　 "}${name}`,
      onclick: () => {
        if (i === D.monitor) return;
        D.monitor = i;
        localStorage.setItem("aim.deskMonitor", String(i));
        renderTools();
        toast(`屏幕：${name}`);
        if (D.want) reconnect();
      },
    })),
  );
}

function toggleFit() {
  D.fit = !D.fit;
  localStorage.setItem("aim.deskFit", D.fit ? "1" : "0");
  if (D.rfb) D.rfb.scaleViewport = D.fit;
  renderTools();
}

function toggleTouchMode() {
  const next = D.touch.mode === "trackpad" ? "touch" : "trackpad";
  D.touch.setMode(next);
  toast(next === "trackpad" ? "触控板模式：手指滑动移动指针，轻点单击" : "触摸模式：点哪里就点哪里", 3000);
  renderTools();
}

/** 两种模式各自的手势，当前的排在前面 */
function openGestureHelp() {
  const rows = (list) => h("div", { class: "gesture-list" }, list.map(([g, what]) => h("div", { class: "gesture-row" }, h("b", {}, g), h("span", {}, what))));
  const trackpad = h(
    "div",
    { class: "gesture-sec" },
    h("h4", {}, "触控板模式", D.touch.mode === "trackpad" ? "（现在）" : ""),
    rows([
      ["单指滑动", "移动指针（划得快走得远）"],
      ["轻点", "在指针处单击；连点两下是双击"],
      ["双指轻点 / 长按", "右键"],
      ["长按后拖动", "按住左键拖：选文字、拖窗口"],
      ["双指上下、左右滑", "滚动"],
      ["双指捏合", "放大缩小画面；放大后指针推到边上，画面跟着走"],
    ]),
  );
  const touch = h(
    "div",
    { class: "gesture-sec" },
    h("h4", {}, "触摸模式", D.touch.mode === "touch" ? "（现在）" : ""),
    rows([
      ["轻点", "在手指的位置单击"],
      ["长按", "右键"],
      ["长按后拖动", "按住左键拖"],
      ["单指拖动", "没放大时是按住左键拖；放大后是挪画面"],
      ["双指上下、左右滑", "滚动"],
      ["双指捏合", "放大缩小画面"],
    ]),
  );
  modal({
    title: "手势说明",
    body: h(
      "div",
      { class: "modal-body" },
      D.touch.mode === "trackpad" ? [trackpad, touch] : [touch, trackpad],
      h("div", { class: "muted" }, "下面那排键：Ctrl、Alt、Win 点一下会亮着，下一个按键或点击会带上它，再点一下取消。最左边的键盘按钮弹出键盘打字。"),
    ),
  });
}

// X11 的 keysym
const K = {
  ctrl: 0xffe3,
  alt: 0xffe9,
  super: 0xffeb,
  tab: 0xff09,
  esc: 0xff1b,
  print: 0xff61,
  del: 0xffff,
  f4: 0xffc1,
  enter: 0xff0d,
  back: 0xff08,
  left: 0xff51,
  up: 0xff52,
  right: 0xff53,
  down: 0xff54,
  home: 0xff50,
  end: 0xff57,
};

/** 按下 mods、按一下 key、再松开 mods */
function combo(mods, key) {
  const rfb = D.rfb;
  if (!rfb || D.viewOnly) return;
  for (const m of mods) rfb.sendKey(m, null, true);
  rfb.sendKey(key, null);
  for (const m of [...mods].reverse()) rfb.sendKey(m, null, false);
  // 手机上别去抢焦点：软键盘会收起来
  if (!isTouch) rfb.focus();
}

/** 按一个键，带上粘住的修饰键，用完就松开 */
function sendKey(keysym) {
  combo([...D.mods], keysym);
  if (D.mods.size) setMods(new Set());
}

function setMods(next) {
  D.mods = next;
  for (const btn of D.keyRow?.querySelectorAll("[data-mod]") ?? []) btn.classList.toggle("on", D.mods.has(Number(btn.dataset.mod)));
}

/** 手势点击、拖动前后：按下 / 松开粘住的修饰键（Ctrl+点击之类） */
let heldMods = [];
function holdMods() {
  heldMods = D.viewOnly ? [] : [...D.mods];
  for (const m of heldMods) D.rfb?.sendKey(m, null, true);
}
function releaseMods() {
  for (const m of heldMods.reverse()) D.rfb?.sendKey(m, null, false);
  if (heldMods.length) setMods(new Set());
  heldMods = [];
}

/** 手机：画面下面一排键（最左边的键盘按钮弹出软键盘） */
function keyRow() {
  const keys = [
    // 再点一下收起键盘
    [icon("keyboard"), () => (document.activeElement === D.keyInput ? D.keyInput.blur() : D.keyInput.focus()), "打字（再点一下收起）"],
    ["Esc", K.esc],
    ["Tab", K.tab],
    ["Ctrl", K.ctrl, null, true],
    ["Alt", K.alt, null, true],
    ["Win", K.super, null, true],
    ["←", K.left],
    ["↑", K.up],
    ["↓", K.down],
    ["→", K.right],
    ["Home", K.home],
    ["End", K.end],
    ["Del", K.del],
  ];
  return h(
    "div",
    { class: "term-keys desk-keys" },
    keys.map(([label, key, title, mod]) =>
      h(
        "button",
        {
          class: `term-key${typeof key === "function" ? " icon" : ""}`,
          title: title ?? undefined,
          "data-mod": mod ? String(key) : undefined,
          // 按下时别抢走焦点，不然软键盘会收起来
          onpointerdown: (e) => e.preventDefault(),
          onclick: () => {
            if (D.state !== "connected") return;
            if (typeof key === "function") return key();
            if (!mod) return sendKey(key);
            const next = new Set(D.mods);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            setMods(next);
            // 只按了修饰键就松手（比如单按 Win 打开开始菜单）：再点一下发出去
          },
          ondblclick: mod ? () => (setMods(new Set()), combo([], key)) : undefined,
        },
        label,
      ),
    ),
  );
}

function openKeysMenu(anchor) {
  const r = anchor.getBoundingClientRect();
  showMenu({ x: r.right - 200, y: r.bottom + 4 }, [
    { label: "Ctrl+Alt+Del", onclick: () => D.rfb?.sendCtrlAltDel() },
    { label: "Win / Super", onclick: () => combo([], K.super) },
    { label: "Alt+Tab", onclick: () => combo([K.alt], K.tab) },
    { label: "Alt+F4", onclick: () => combo([K.alt], K.f4) },
    { label: "Esc", onclick: () => combo([], K.esc) },
    { label: "Print Screen", onclick: () => combo([], K.print) },
  ]);
}

/** 剪贴板：看远程那边复制了什么；把文字发到远程的剪贴板 */
function openClipboard() {
  const text = h("textarea", { class: "desk-clip", rows: 6, placeholder: "在这里粘贴，发到远程桌面的剪贴板" });
  text.value = D.remoteClip;
  const body = h(
    "div",
    { class: "modal-body" },
    h("div", { class: "muted" }, D.remoteClip ? "下面是远程桌面最近复制的文字。改好后点「发到远程」，再在远程那边粘贴。" : "粘贴文字后点「发到远程」，再在远程那边粘贴。"),
    text,
  );
  const copy = h("button", { class: "btn", onclick: (e) => void copyText(text.value, e.currentTarget) }, "复制到本机");
  const send = h(
    "button",
    {
      class: "btn primary",
      onclick: () => {
        D.rfb?.clipboardPasteFrom(text.value);
        close();
        toast("已发到远程剪贴板");
      },
    },
    "发到远程",
  );
  const close = modal({ title: "剪贴板", body, foot: h("div", { class: "modal-foot" }, copy, send) });
  text.focus();
}

/**
 * 手机：软键盘打的字逐个发过去（noVNC 自己只认实体键盘）。
 * 用 beforeinput 而不是 keydown：安卓的软键盘大多不报具体按了哪个键（keyCode 229），空输入框里按退格连事件都没有
 */
function mobileKeyInput() {
  const input = h("textarea", { class: "desk-keyinput", autocapitalize: "off", autocomplete: "off", autocorrect: "off", spellcheck: "false", "aria-label": "发给桌面的键盘输入" });
  // 安卓的输入法在空输入框里按退格常常什么事件都没有：里面一直留一个占位的空格，退格删它时就有 beforeinput 了
  // （删除被拦下，空格一直在）
  const SENTINEL = " ";
  const reset = () => {
    input.value = SENTINEL;
    input.setSelectionRange(SENTINEL.length, SENTINEL.length);
  };
  input.addEventListener("focus", reset);
  const typeText = (text) => {
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp === 10) sendKey(K.enter);
      else sendKey(cp < 0x100 ? cp : 0x01000000 | cp);
    }
  };
  input.addEventListener("beforeinput", (e) => {
    // 中文输入法组字中：等选完字（compositionend）再发
    if (e.isComposing || e.inputType === "insertCompositionText") return;
    e.preventDefault();
    if (e.inputType === "insertText" || e.inputType === "insertReplacementText") typeText(e.data ?? "");
    else if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") sendKey(K.enter);
    else if (e.inputType === "deleteContentBackward") sendKey(K.back);
    else if (e.inputType === "deleteContentForward") sendKey(K.del);
    else if (e.inputType === "insertFromPaste") typeText(e.dataTransfer?.getData("text/plain") ?? e.data ?? "");
  });
  input.addEventListener("compositionend", (e) => {
    typeText(e.data ?? "");
    reset();
  });
  // 实体键盘（iPad 外接键盘）的这几个键不走 beforeinput
  input.addEventListener("keydown", (e) => {
    const map = { Escape: K.esc, Tab: K.tab, ArrowLeft: K.left, ArrowUp: K.up, ArrowRight: K.right, ArrowDown: K.down };
    if (!(e.key in map)) return;
    e.preventDefault();
    sendKey(map[e.key]);
  });
  return input;
}
