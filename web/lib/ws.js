import { h } from "./dom.js";
import { api } from "./api.js";
import { desktop, framed, S, ui } from "../state.js";
import { showAuth } from "../views/auth.js";
import { applyBootstrap, bootstrapQuery, forgetProject, renderSidebar, scheduleSidebar } from "../views/sidebar.js";
import { scheduleQuota } from "../views/quota.js";
import { renderTopbar } from "../views/topbar.js";
import { applyEvent, openConversation, renderIdleNotice } from "../views/messages.js";
import { upsertInteraction } from "../views/interaction.js";
import { setBusy } from "../views/composer.js";
import { applyShellInfo, forwardShellNoticeClear, forwardShellNotify, SH, shownHere } from "./shell.js";
import { currentPushSub } from "./push.js";
import { renderScheduled } from "../views/schedule.js";
import { onRealtimeAudio, onRealtimeEvent, onSocketLost } from "../views/voice-call.js";
import { reloadExperts } from "../views/experts.js";
import { reloadPersonalBots } from "../views/bots.js";
import { currentChannelTopicId, currentChannelSummary, hasActiveChannelInput, onChannelWsEvent, resubscribeActiveChannel, scheduleReconcileStreaming } from "../views/channels.js";

function activeViewingKey() {
  if (ui.settings) return "";
  if (S.view === "channel") {
    const chId = currentChannelSummary()?.id;
    const topicId = currentChannelTopicId();
    return chId ? `channel/${chId}` + (topicId ? "/" + topicId : "") : "";
  }
  return S.view ? "" : (S.current ?? "");
}

// ---------- WebSocket ----------

export const WS = {
  sock: null,
  rid: 0,
  waiters: new Map(),
  backoff: 500,
  connected: false,
  pingTimer: null,
  pushEndpoint: null,

  stopped: false,
  epoch: null,
  hellos: 0,
  pendingReads: new Map(),

  connect() {
    if (this.stopped) return;
    if (this.sock && (this.sock.readyState === 0 || this.sock.readyState === 1)) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const sock = new WebSocket(`${proto}://${location.host}/ws`);
    // 二进制帧只有语音对话的声音
    sock.binaryType = "arraybuffer";
    this.sock = sock;
    sock.onopen = () => {
      this.connected = true;
      this.backoff = 500;
      setConnBanner(null);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.raw({ t: "ping" }), 25000);
    };
    sock.onmessage = (e) => (typeof e.data === "string" ? onWsMessage(JSON.parse(e.data)) : onRealtimeAudio(e.data));
    sock.onclose = async (e) => {
      this.connected = false;
      clearInterval(this.pingTimer);
      if (this.sock === sock) onSocketLost();
      for (const w of this.waiters.values()) w.reject(new Error("连接已断开"));
      this.waiters.clear();
      if (this.sock !== sock) return;
      // 登录已失效（改了密码、被踢下线）：回登录页，不再重连
      if (e.code === 4401) {
        this.stopped = true;
        showAuth();
        return;
      }
      if (this.stopped) return;
      // 握手被拒（401）在浏览器里只表现为 1006：问一下是不是登录态没了
      try {
        const response = await fetch("/api/me", { credentials: "same-origin" });
        const me = response.ok ? await response.json() : null;
        // 503 等错误也可能返回 JSON，只有明确的登录失效才能清空离线机台目录。
        if (this.sock !== sock || this.stopped) return;
        if (response.status === 401 || me?.authed === false) {
          this.stopped = true;
          showAuth();
          return;
        }
      } catch {
        // 网络不通，照常重连
      }
      if (document.visibilityState === "visible") setConnBanner("连接已断开，正在重连…");
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 10000);
    };
  },

  raw(msg) {
    if (this.sock?.readyState === 1) this.sock.send(JSON.stringify(msg));
  },

  request(msg, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (this.sock?.readyState !== 1) {
        reject(new Error("还没连上服务器，稍等再试"));
        return;
      }
      const rid = ++this.rid;
      this.waiters.set(rid, { resolve, reject });
      this.sock.send(JSON.stringify({ ...msg, rid }));
      setTimeout(() => {
        if (this.waiters.delete(rid)) reject(new Error("服务器没有响应"));
      }, timeoutMs);
    });
  },

  subscribe(key, since) {
    this.raw({ t: "sub", key, since, epoch: this.epoch });
  },

  /** 告诉服务器我是否在前台、正看着哪条会话：正看着的会话不推系统通知 */
  /**
   * 告诉服务端「我正看着这条会话」：看着的时候不推送。要页面在前台、有焦点，而且最近还有人在动它 ——
   * 窗口开着人走开了（电脑上停在这条会话、人在用手机），照样推
   */
  presence(forceBackground = false) {
    // 多服务器：外壳切到了别的服务器、或者这台被嵌着但没在显示，也算没在看
    const here = !forceBackground && document.visibilityState === "visible" && shownHere();
    const visible = here && document.hasFocus() && Date.now() - lastInput < IDLE_MS;
    const result = S.displayedResult;
    if (visible && !S.view && !ui.settings && !ui.layout?.classList.contains("side-open") &&
        result && result.key === S.current && result.at > (S.resultReads.get(result.key) ?? 0)) {
      S.resultReads.set(result.key, result.at);
      this.pendingReads.set(result.key, result.at);
      this.raw({ t: "read-result", ...result });
      scheduleSidebar();
    }
    // 在定时任务、远程控制页上：没在看哪条对话；在群组页上报 channel/<id>
    this.raw({
      t: "presence", visible, key: here ? activeViewingKey() : "",
      // 前台免打扰只对当前正在显示的页面生效，避免融合模式下隐藏的远端 iframe 误报前台。
      foreground: here,
      pushEndpoint: framed ? (SH.push?.subscription.endpoint ?? null) : this.pushEndpoint,
    });
  },

  async refreshPushPresence() {
    if (!framed) this.pushEndpoint = (await currentPushSub())?.endpoint ?? null;
    this.presence();
  },
};

// 切回窗口本身就算动了一下
window.addEventListener("focus", () => {
  markActive();
  WS.presence();
  clearAppNotifications();
  void WS.refreshPushPresence();
});
document.addEventListener("aim:shell-active", () => {
  if (shownHere()) markActive();
  WS.presence();
});
window.addEventListener("blur", () => WS.presence());

// ---------- 有没有人在动页面 ----------
// 超过 IDLE_MS 没点、没按键、没滚动，就当人不在了：报一次 presence，服务端照常推送；一动又报回来

const IDLE_MS = 2 * 60_000;
let lastInput = Date.now();
let idle = false;
let idleTimer = 0;
function markActive() {
  lastInput = Date.now();
  idle = false;
  armIdle();
}
function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idle = true;
    WS.presence();
  }, IDLE_MS);
}
function onInput() {
  const now = Date.now();
  // 滚动一秒几十次，重设计时器不用那么勤
  if (!idle && now - lastInput < 5000) return;
  lastInput = now;
  if (idle) {
    idle = false;
    WS.presence();
  }
  armIdle();
}
for (const ev of ["pointerdown", "keydown", "wheel", "touchstart", "scroll"]) window.addEventListener(ev, onInput, { capture: true, passive: true });
armIdle();

/** 打开 / 切回页面：清掉本应用已显示的通知、桌面图标角标和计数。 */
export function clearAppNotifications() {
  if (framed || document.visibilityState !== "visible") return;
  navigator.serviceWorker?.getRegistration("/").then(reg => {
    if (document.visibilityState === "visible") reg?.active?.postMessage({ type: "workbench-notices-read" });
  }).catch(() => {});
}

window.addEventListener("pageshow", () => {
  clearAppNotifications();
  void WS.refreshPushPresence();
});
// iOS PWA 切后台/锁屏时常先触发 pagehide 或 freeze，不等 visibilitychange 就冻结 JS；立即报离台避免 40 秒内漏推
window.addEventListener("pagehide", () => WS.presence(true));
document.addEventListener("freeze", () => WS.presence(true));

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") markActive();
  WS.presence();
  clearAppNotifications();
  if (document.visibilityState === "visible") void WS.refreshPushPresence();
  // 手机切回前台：连接多半已经被系统掐了，立刻重连而不是等退避；连接仍活着也对账一下流式消息，防止后台挂起漏帧
  if (document.visibilityState === "visible") {
    if (WS.sock?.readyState !== 1) {
      WS.backoff = 300;
      WS.connect();
    } else {
      scheduleReconcileStreaming(100);
    }
  }
});

/** 重连后：以服务器上的会话列表和待处理授权为准，清掉本地已失效的 */
async function resync() {
  try {
    const data = await api(`/api/bootstrap${bootstrapQuery()}`);
    if (WS.stopped) return;
    if (S.user?.id && data.user?.id && data.user.id !== S.user.id) {
      // 另一标签页已切换账号，不能把新账号的数据合并进旧工作台。
      location.reload();
      return;
    }
    if ("servers" in data) applyShellInfo(data.servers);
    applyBootstrap(data);
    S.remote = data.remote ?? null;
    const live = new Set(data.pending.map((i) => i.id));
    for (const ix of S.pending.values()) {
      // 快照生成之后才出现的授权，快照里当然没有，不能当成「已在别处处理」
      if (!ix.settled && !live.has(ix.id) && ix.createdAt <= data.serverTime) markGone(ix);
    }
    for (const ix of data.pending) upsertInteraction(ix);
    renderTopbar();
    renderSidebar();
  } catch {
    // 下次重连再说
  }
}

/** 本地以为还挂着、服务器上已经没了的授权：断线期间在别处处理掉了，或者服务重启过 */
function markGone(ix) {
  upsertInteraction({ ...ix, settled: { settlement: "gone", by: "已在别处处理或已失效", at: Date.now() } });
}

/** 补上首屏快照和 WebSocket 握手之间漏掉的变化，正常打开页面不用再拉一遍。 */
function approvalsChanged(ids) {
  if (!ids) return false;
  const live = new Set(ids);
  for (const ix of S.pending.values()) {
    if (ix.spec?.kind === "approval" && !ix.settled && !live.delete(ix.id)) return true;
  }
  return live.size > 0;
}

function onWsMessage(msg) {
  switch (msg.t) {
    case "hello": {
      if (checkServerVersion(msg.version)) return;
      const restarted = WS.epoch && WS.epoch !== msg.epoch;
      WS.epoch = msg.epoch;
      WS.hellos += 1;
      for (const [key, at] of WS.pendingReads) WS.raw({ t: "read-result", key, at });
      WS.presence();
      void WS.refreshPushPresence();
      if (restarted) {
        // 服务重启过：seq 从头计数了，旧游标全部作废，当前会话整页重拉
        S.seq.clear();
        if (S.current) void openConversation(S.current);
      } else if (S.current) {
        WS.subscribe(S.current, S.seq.get(S.current) ?? 0);
      }
      resubscribeActiveChannel();
      if (WS.hellos > 1 || restarted || approvalsChanged(msg.approvalIds)) void resync();
      return;
    }
    case "ack": {
      const w = WS.waiters.get(msg.rid);
      if (!w) return;
      WS.waiters.delete(msg.rid);
      if (msg.ok) w.resolve(msg);
      else w.reject(new Error(msg.error ?? "操作失败"));
      return;
    }
    case "ev":
      applyEvent(msg);
      return;
    case "rt":
      onRealtimeEvent(msg);
      return;
    case "replay":
      if (msg.key !== S.current) return;
      if (msg.reset) {
        void openConversation(msg.key);
        return;
      }
      for (const env of msg.events) applyEvent(env);
      {
        const live = new Set(msg.pending.map((i) => i.id));
        for (const ix of S.pending.values()) {
          if (ix.convKey === msg.key && !ix.settled && !live.has(ix.id)) markGone(ix);
        }
      }
      for (const ix of msg.pending) upsertInteraction(ix);
      setBusy(msg.busy);
      return;
    case "project-deleted":
      forgetProject(msg.path, msg.keys);
      return;
    case "result-read":
      S.resultReads.set(msg.key, Math.max(msg.at, S.resultReads.get(msg.key) ?? 0));
      if (msg.at >= WS.pendingReads.get(msg.key)) WS.pendingReads.delete(msg.key);
      scheduleSidebar();
      return;
    case "conv":
      if (S.convs.get(msg.info.key)?.busy && !msg.info.busy) scheduleQuota();
      S.convs.set(msg.info.key, msg.info);
      if (msg.info.key === S.current) {
        renderIdleNotice(msg.info);
        renderTopbar();
        setBusy(msg.info.busy);
        renderScheduled();
      }
      scheduleSidebar();
      return;
    case "ix":
      upsertInteraction(msg.interaction);
      return;
    case "tasks":
      if (msg.tz) S.taskTimeZone = msg.tz;
      // 自己的定时任务变了：定时任务页开着的话会去重新拉（views/tasks.js）
      document.dispatchEvent(new Event("aim:tasks"));
      return;
    case "remote":
      // 自己的终端开了 / 关了，或者远程控制的权限、设置变了：重新问一下（views/layout.js）
      document.dispatchEvent(new Event("aim:remote"));
      return;
    case "experts":
      void reloadExperts();
      return;
    case "bots":
      void reloadPersonalBots();
      return;
    case "channels":
    case "ch-msg":
    case "ch-delta":
    case "ch-step":
    case "ch-msg-del":
    case "ch-schedule":
    case "ch-task":
    case "ch-ix":
      onChannelWsEvent(msg);
      return;
    case "skills":
      // 技能变了：设置里的技能页开着就重新拉，@ 补全的缓存作废
      document.dispatchEvent(new Event("aim:skills"));
      return;
    case "notice":
      // 正看着这条会话或群组就不打扰；普通网页靠 Web Push，桌面端（含桌面端嵌入的远端 Guest）走系统通知
      if (!desktop && !framed) return;
      if (document.visibilityState === "visible" && document.hasFocus() && msg.key === activeViewingKey()) return;
      if (desktop) desktop.notify({ key: msg.key, title: msg.title, body: msg.body, tag: msg.tag });
      else forwardShellNotify({ key: msg.key, title: msg.title, body: msg.body, tag: msg.tag });
      return;
    case "notice-clear":
      if (desktop?.clearNotice) desktop.clearNotice({ tag: msg.tag });
      else if (framed) forwardShellNoticeClear({ tag: msg.tag });
      if (msg.tag && "serviceWorker" in navigator) {
        navigator.serviceWorker.getRegistration?.("/").then((reg) => {
          reg?.active?.postMessage({ type: "clear-notice-tag", tag: msg.tag });
        }).catch(() => {});
      }
      return;
  }
}

function setConnBanner(text, onclick) {
  ui.banner?.remove();
  ui.banner = null;
  if (!text || !ui.main) return;
  ui.banner = onclick ? h("button", { class: "conn-banner clickable", onclick }, text) : h("div", { class: "conn-banner" }, text);
  ui.main.append(ui.banner);
}

/** 页面加载时连上的服务端版本。服务端升级重启后版本变了，页面上跑的还是旧前端，得刷新 */
let loadedServerVersion = null;

/** 服务端换了版本：刷新页面换上新前端。返回 true 表示已经在刷新了，后面不用再处理 */
function checkServerVersion(version) {
  if (!version) return false;
  if (!loadedServerVersion) loadedServerVersion = version;
  if (version === loadedServerVersion) return false;
  // 输入框里有没发出去的字：别直接刷掉，提示一下让用户自己点
  if ((!S.view && (ui.input?.value.trim() || S.uploads.length)) || hasActiveChannelInput()) {
    setConnBanner(`服务端已升级到 ${version}，点这里刷新页面`, () => location.reload());
    return false;
  }
  location.reload();
  return true;
}
