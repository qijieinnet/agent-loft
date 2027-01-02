import { $app, fill, h, icon, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { contentHash, desktop, desktopMenu, desktopQuota, desktopSettings, framed, remoteTabs, S, ui } from "../state.js";
import { clearAppNotifications, WS } from "../lib/ws.js";
import { showAuth } from "./auth.js";
import {
  agentLabel,
  applyBootstrap,
  bootstrapQuery,
  buildLocalSummary,
  closeSide,
  convTitle,
  imItems,
  marquee,
  openSide,
  projectDirs,
  sidebarMoveMenu,
  sidebarGroups,
  renderSidebar,
  reportDesktop,
  resetSidebarGroupOrder,
  scheduleSidebar,
  setSideWidth,
  startMarquee,
  startSideResize,
  stopMarquee,
} from "./sidebar.js";
import { collectFederatedApprovals } from "./sidebar-federated.js";
import { normalizeServerSummary, pickLatestFederatedTarget } from "../lib/shell-federation.js";
import { applyDesktopQuota, loadQuota, renderQuota } from "./quota.js";
import { renderSidebarMetrics, startSidebarMetrics, stopSidebarMetrics } from "./system-metrics.js";
import { openConvContextMenu, renderTopbar, runDesktopMenu, syncDesktopMenu } from "./topbar.js";
import { selectRightPanel } from "./workspace-entry.js";
import { syncDraftExpert } from "./experts.js";
import { confirmDialog, showMenu } from "../lib/overlay.js";
import { cachedOwner, LAST, readDirectory } from "../lib/shell-cache.js";
import {
  ALL,
  SH,
  activeStageServer,
  applyDesktopShellInfo,
  applyShellInfo,
  getFederationState,
  markHomeOffline,
  resetShell,
  handleAllowEmbed,
  HOME,
  isAllMode,
  mountSwitcher,
  routeToServer,
  routeToServerByUrl,
  settleRemoteInteraction,
  settleRemoteInteractionBatch,
  shellBooted,
  shellNavSeq,
  switchServer,
  switchStage,
  waitForFederationLanding,
  warmupFederation,
} from "../lib/shell.js";
import { bindScrollWatch, latestConversation, latestLandingTarget, newDraft, openConversation, scrollToBottom } from "./messages.js";
import { registerSelectionActions } from "./selection-actions.js";
import { quoteInComposer, bindFileDrop, renderComposer, saveComposerDraft } from "./composer.js";
import { currentChannelTopicId, currentChannelSummary, saveChannelDraft } from "./channels.js";
import { createApprovalTray } from "./approval-tray.js";
import { drafts, initDrafts } from "./drafts.js";
import { openSearch } from "./conv-search.js";
import { createNav } from "./msg-nav.js";
import { deleteProject, renameConv } from "./conv-actions.js";
import { clearCommandCache, preloadCommands } from "./slash.js";
import { releaseForeignPushSub } from "../lib/push.js";
import { createSidebarNav } from "./sidebar-nav.js";
import { bindSidebarGestures } from "./sidebar-gestures.js";
import { openSettings } from "../settings/index.js";
import "../lib/keyboard.js";

export { openSettings };

function flushDrafts() {
  saveComposerDraft();
  saveChannelDraft();
  drafts.flush();
}

window.addEventListener("beforeunload", flushDrafts);
window.addEventListener("pagehide", (event) => {
  flushDrafts();
  if (!event.persisted) drafts.releaseUploads();
});

// ---------- 主界面 ----------

async function navigate(action) {
  closeSide();
  if (ui.settings && !(await ui.settings.close())) return;
  return action();
}

/** 从通知 key / hash 中提取群组 id（兼容 channel/<id> 与旧通知的 ch:<id>:<botId>） */
function channelIdFromTarget(raw) {
  if (!raw || typeof raw !== "string") return null;
  if (raw.startsWith("channel/")) {
    const id = decodeURIComponent(raw.split("/")[1]).trim();
    return id || null;
  }
  const m = /^ch:(ch_[^:]+):/.exec(raw);
  return m ? m[1] : null;
}

function topicIdFromTarget(raw) {
  return (raw.startsWith("channel/") ? raw.split("/")[2] : raw.split(":topic:")[1]) || null;
}

function channelApprovalTitle(channel, channelId, key) {
  const id = topicIdFromTarget(key);
  const bot = channel?.bots?.find(b => b.convKey === key.split(":topic:")[0]);
  const title = id && (channel?.topics?.find(t => t.id === id)?.title ?? "已归档话题");
  return [`#${channel?.name ?? channelId}`, title, bot?.name].filter(Boolean).join(" · ");
}

export function showConversation(key) {
  if (!key) return;
  const chId = channelIdFromTarget(key);
  if (chId) {
    void navigate(() => openChannelView(chId, topicIdFromTarget(key)));
    return;
  }
  void navigate(() => {
    if (key !== S.current || S.view) return openConversation(key);
  });
}

function approvalTitle(conv, key, bots = S.personalBots) {
  const bot = bots?.find((b) => b.threads?.some((t) => t.key === key) || (conv?.botRole === "thread" && conv.botId === b.id));
  if (bot) return `${bot.name} · ${conv?.title ?? bot.threads?.find((t) => t.key === key)?.title ?? "并行窗口"}`;
  return conv ? convTitle(conv) : key;
}

/** 返回授权来源，正在看的对话或群组用原位卡片。 */
function approvalSource(key) {
  const channelId = channelIdFromTarget(key);
  if (channelId) {
    if (!ui.settings && currentChannelSummary()?.id === channelId && currentChannelTopicId() === topicIdFromTarget(key)) return null;
    const channel = S.botChannels.find((ch) => ch.id === channelId);
    return channelApprovalTitle(channel, channelId, key);
  }
  if (!ui.settings && !S.view && S.current === key) return null;
  return approvalTitle(S.convs.get(key), key);
}

/**
 * 远程控制（桌面 / 终端）：第一次用到时才加载（连 noVNC、xterm.js 一起）。
 * 加载过的模块记着：权限变了要告诉它们
 */
const loaded = {};
function lazy(name, load) {
  loaded[name] ??= load().catch((err) => {
    delete loaded[name];
    toast(`远程控制加载失败，刷新页面再试：${err.message}`);
    throw err;
  });
  return loaded[name];
}
/** 侧栏的「远程控制」；tab：desktop / terminal，不给就是上次看的 */
export function openRemoteView(tab) {
  if (remoteTabs().length) void lazy("remote", () => import("./remote.js")).then((m) => m.openRemote(tab));
}
/** Ctrl+`：对话下面的终端面板开 / 关 */
function toggleTerminalDock() {
  if (S.remote?.terminal?.allowed) void lazy("terminal", () => import("./terminal.js")).then((m) => m.toggleDock());
}

export async function openConversationTerminal(key, cwd) {
  const current = selectRightPanel();
  const terminal = await lazy("terminal", () => import("./terminal.js")).catch(() => null);
  if (terminal && current() && S.current === key && S.convs.get(key)?.cwd === cwd && S.remote?.terminal?.allowed) {
    await terminal.openConversationSide(key, cwd, current);
  }
}

// 终端开了 / 关了、权限或设置变了：更新入口，已经加载了的让它们对一下
document.addEventListener("aim:remote", async () => {
  try {
    S.remote = await api("/api/remote");
  } catch {
    return;
  }
  renderSidebar();
  syncDesktopMenu();
  void loaded.terminal?.then((m) => m.syncTerminals());
  void loaded.remote?.then((m) => m.syncRemote());
});

window.addEventListener("keydown", (e) => {
  if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && !ui.settings && e.code === "Backquote" && S.remote?.terminal?.allowed) {
    e.preventDefault();
    toggleTerminalDock();
  }
});

// 多服务器（lib/shell.js）：外壳让打开某条对话/目标视图、点了「管理服务器…」、切到别的服务器、融合数据更新
document.addEventListener("aim:shell-open", (e) => {
  showConversation(e.detail);
});
document.addEventListener("aim:shell-open-target", (e) => {
  const target = e.detail;
  if (!target || typeof target !== "object") return;
  switch (target.kind) {
    case "open":
      if (target.key) showConversation(target.key);
      return;
    case "channel":
      if (target.channelId) void navigate(() => openChannelView(target.channelId, target.topicId));
      return;
    case "new":
      void navigate(() => {
        newDraft(target.cwd ? { cwd: target.cwd } : { inheritLatest: true });
        closeSide();
      });
      return;
    case "tasks":
      void navigate(openTasksView);
      return;
    case "library":
      void navigate(openLibraryView);
      return;
    case "memos":
      void navigate(() => openMemosView());
      return;
    case "remote":
      void navigate(() => openRemoteView());
      return;
    case "settings":
      void openSettings(target.tab);
      return;
  }
});
document.addEventListener("aim:open-settings", (e) => {
  if (isAllMode() && activeStageServer() !== HOME) switchStage(HOME);
  void openSettings(e.detail);
});
document.addEventListener("aim:open-side", () => openSide());
document.addEventListener("aim:federation", () => {
  scheduleSidebar();
  ui.approvalTray?.sync();
});
document.addEventListener("aim:server-leave", () => closeSide());

/**
 * 通知点开的地址：别的服务器的带着 srv=那台的 id（服务端 push.ts 的 relay），交给外壳切过去。
 * 返回 true 表示已经交出去了
 */
function routeNotice(url) {
  const srv = url.searchParams.get("srv");
  if (!srv || srv === HOME) return false;
  return routeToServer(srv, decodeURIComponent(url.hash.slice(1)));
}

/** 定时任务页：第一次打开时才加载 */
export function openTasksView() {
  import("./tasks.js").then(
    (m) => m.openTasks(),
    (err) => toast(`定时任务页加载失败，刷新页面再试：${err.message}`),
  );
}

/** 资料库页：第一次打开时才加载 */
export function openLibraryView() {
  import("./library.js").then(
    (m) => m.openLibrary(),
    (err) => toast(`资料库加载失败，刷新页面再试：${err.message}`),
  );
}

export function openMemosView(target) {
  return import("./memos.js").then(m => m.openMemos(target), err => toast(`备忘录加载失败：${err.message}`));
}

export function openChannelView(channelId, topicId) {
  return import("./channels.js").then((m) => m.openChannel(channelId, topicId), (err) => toast(`群组加载失败：${err.message}`));
}

// 服务端响应前也要能处理通知。未知机台的会话 ID 不能在本机打开。
let pendingNotice = null;
let homeReady = false;
let deferHomeView = false;

// 只在第一次切回入口时加载它的默认对话。直接点击本机通知时由通知接管。
document.addEventListener("aim:shell-active", () => {
  scheduleSidebar();
  ui.approvalTray?.sync();
  if (ui.topbar && S.view) renderTopbar();
  if (!deferHomeView || activeStageServer() !== HOME) return;
  deferHomeView = false;
  if (!WS.stopped) void openInitialView().then(preloadCommands).catch(err => toast(err.message));
});
document.addEventListener("aim:servers", () => {
  if (ui.topbar && S.view) renderTopbar();
});
let retryHome = null;
function openNotice(url) {
  const srv = url.searchParams.get("srv");
  if (srv && srv !== HOME) {
    if (!routeNotice(url) && !homeReady) pendingNotice = url;
    return;
  }
  if (url.hash) deferHomeView = false;
  if (isAllMode()) switchStage(HOME);
  else switchServer(HOME);
  if (homeReady && !WS.stopped) showConversation(decodeURIComponent(url.hash.slice(1)));
  else pendingNotice = url;
}

if (!framed && !desktop && navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener("message", e => {
    if (e.data?.type !== "open") return;
    const url = new URL(e.data.url, location.origin);
    if (url.origin !== location.origin || url.pathname !== "/") return;
    pendingNotice = null;
    openNotice(url);
  });
  window.addEventListener("online", () => retryHome?.());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) retryHome?.();
  });
}

function homeStatus(failed) {
  const home = SH.servers[0];
  if (!failed) {
    const pill = mountSwitcher("boot", h("div", { class: "srv-pill shell-boot-pill" }));
    fill($app, h("div", { class: "shell-connecting", role: "status", "aria-label": `正在连接 ${home.name}…` }, pill));
    return;
  }
  const card = h("div", { class: "auth-card", role: "status" },
    h("h1", {}, `暂时连不上 ${home.name}`),
    h("p", {}, "可从本地保存的列表打开其他服务器。"),
    ...SH.servers.slice(1).map(server => h("button", {
      class: "btn", onclick: () => switchServer(server.id),
    }, server.name)),
    h("button", { class: "btn primary", onclick: () => retryHome?.() }, "重新连接"),
  );
  fill($app, h("div", { class: "auth shell-status" }, card));
}

function applyLanding(info, cached, coldLanding = false) {
  const url = new URL(location.href);
  const srv = url.searchParams.get("srv");
  const keepAll = srv && localStorage.getItem(LAST) === ALL;
  const hasHash = url.hash.length > 1;
  const want = keepAll ? ALL : (srv || history.state?.loftServer || (hasHash ? HOME : undefined));
  const wantStage = srv ? srv : (history.state?.loftServer === ALL
    ? history.state.loftStage : (!history.state?.loftServer && hasHash ? HOME : undefined));
  applyShellInfo(info, want, cached, wantStage, { immediateFederation: coldLanding });
  if (srv && (!cached || srv === HOME || SH.servers.some(s => s.id === srv))) {
    if (srv !== HOME) routeNotice(url);
    // 即使初始化时已经直达本机，也要记住通知选中的舞台。
    else if (isAllMode()) switchStage(HOME);
    url.searchParams.delete("srv");
    history.replaceState(history.state, "", url.pathname + url.search + (srv === HOME ? url.hash : ""));
  }
  const queuedServer = pendingNotice?.searchParams.get("srv");
  if (queuedServer && queuedServer !== HOME && (routeNotice(pendingNotice) || !cached)) pendingNotice = null;
}

/** 构造用于跨服冷启动定位的实时摘要列表（仅采信本次已实时响应的服务器，排除过期缓存与离线/未登录服） */
function collectLiveLandingEntries(localRaw) {
  const out = [];
  for (const server of SH.servers) {
    if (server.id === HOME) {
      out.push({ server, summary: normalizeServerSummary(localRaw), fresh: true });
    } else {
      const st = getFederationState(server.id);
      if (st.status === "ready" && !st.stale && st.summary?.ok) {
        out.push({ server, summary: st.summary, fresh: true });
      }
    }
  }
  return out;
}

function checkShellOwner(user) {
  if (framed || desktop) return;
  const owner = cachedOwner();
  if (!owner || owner === user?.id) return;
  pendingNotice = null;
  void resetShell();
}

async function getHome() {
  const controller = new AbortController();
  const timeout = SH.cached ? setTimeout(() => controller.abort(), 12000) : null;
  const opts = { signal: controller.signal, silentAuth: true };
  try {
    // 直接请求 /api/bootstrap（服务端已校验登录态，未登录直接回 401），省去首屏多余的一次 /api/me 跨网 RTT
    let data;
    try {
      data = await api(`/api/bootstrap${bootstrapQuery()}`, opts);
    } catch (err) {
      if (err.status === 401) return null;
      throw err;
    }
    if (!data || !Array.isArray(data.pending)) throw new Error("无法获取工作台配置");
    if (data.user) checkShellOwner(data.user);
    // 只初始化一次。后端也检查是否已设置，防止同时登录的设备覆盖彼此。
    if (data.taskTimeZone === null) {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) {
        const saved = await api("/api/tasks/timezone", { ...opts, method: "PUT", body: { tz, initialize: true } }).catch(() => null);
        data.taskTimeZone = saved?.tz ?? null;
        if (!data.taskTimeZone) toast("未能保存定时任务时区，暂用服务器时区。请在「账号与设备」中设置。", 6000);
      }
    }
    return { me: { authed: true, user: data.user }, data };
  } finally {
    clearTimeout(timeout);
  }
}

export async function boot() {
  stopSidebarMetrics(true);
  WS.stopped = true;
  retryHome = null;
  // 必须在首次 applyLanding 写入 history.state 之前判定，区分真正的无目标冷启动（如 iPhone 桌面图标）与同标签页刷新
  const coldLanding = !framed
    && location.hash.length <= 1
    && !new URLSearchParams(location.search).has("srv")
    && !history.state?.loftServer;
  if (!desktop && !framed && !SH.cached && cachedOwner()) {
    // IndexedDB 被其他标签页阻塞时，仍能回到正常在线启动。
    const cached = await Promise.race([readDirectory(), new Promise(resolve => setTimeout(resolve, 500, null))]);
    if (cached) applyLanding(cached, true, coldLanding);
  }
  const navSeqAtBoot = shellNavSeq();
  if (SH.cached) homeStatus(false);
  let result;
  try {
    result = await getHome();
  } catch (err) {
    if (err.status === 401) return; // api 已切回登录页
    if (!SH.cached) throw err;
    markHomeOffline();
    retryHome = () => void boot().catch(err => toast(err.message));
    homeStatus(true);
    return;
  }
  if (!result) {
    pendingNotice = null;
    return showAuth();
  }
  const { me, data } = result;
  if (!framed && !desktop && navigator.serviceWorker) {
    void navigator.serviceWorker.register("/sw.js").then(() => clearAppNotifications()).catch(() => {});
  }
  clearCommandCache();
  WS.stopped = false;
  WS.epoch = null;
  WS.hellos = 0;
  WS.pendingReads.clear();
  S.resultReads.clear();
  S.displayedResult = null;
  S.user = data.user ?? me.user ?? null;
  initDrafts(S.user?.id);
  S.agents = data.agents;
  S.bots = data.bots;
  S.workspaceRoot = data.workspaceRoot;
  S.quotaRefreshMin = data.quotaRefreshMin ?? 10;
  S.quotaEnabled = data.quotaEnabled !== false;
  S.remote = data.remote ?? null;
  applyLanding(data.servers, false, coldLanding);
  applyBootstrap(data);
  S.pending = new Map(data.pending.map((i) => [i.id, i]));
  S.experts = data.experts ?? [];
  S.expertOrder = data.expertOrder ?? [];
  syncDraftExpert();

  // 「全部」融合模式无明确目标冷启动：在开屏动画期间短等远端轻量摘要（最多 1.2s），按跨服最新活跃时间直达目标会话
  let coldTarget = null;
  if (coldLanding && isAllMode() && !pendingNotice && shellNavSeq() === navSeqAtBoot) {
    const preferServerId = activeStageServer();
    await waitForFederationLanding(1200);
    if (isAllMode() && !pendingNotice && shellNavSeq() === navSeqAtBoot) {
      const winner = pickLatestFederatedTarget(collectLiveLandingEntries(buildLocalSummary()), { preferServerId });
      if (winner) {
        if (winner.server.id !== HOME) {
          switchStage(winner.server.id, winner.target);
        } else {
          if (activeStageServer() !== HOME) switchStage(HOME);
          coldTarget = winner.target;
        }
      }
    }
  }

  renderLayout();
  reportDesktop();
  WS.connect();

  // 移动端首屏侧栏默认收起：先让当前对话历史抢占带宽并完成渲染，随后再错峰启动额度、资源监控、命令预加载与远端刷新；
  // 若用户提前点开侧栏抽屉，则立刻触发。
  let backgroundStarted = false;
  const startBackground = () => {
    if (backgroundStarted) return;
    backgroundStarted = true;
    if (desktopQuota) desktop.onQuota(applyDesktopQuota);
    else void loadQuota();
    startSidebarMetrics((serverId) => {
      closeSide();
      if (isAllMode() && serverId && serverId !== HOME) {
        switchStage(serverId, { kind: "settings", tab: "service" });
      } else {
        void openSettings("service");
      }
    });
    warmupFederation();
    if (!deferHomeView) preloadCommands();
  };
  const isNarrowMobile = innerWidth <= 768;
  if (!isNarrowMobile) startBackground();
  else {
    document.addEventListener("aim:open-side", startBackground, { once: true });
    ui.sidebar?.addEventListener("transitionstart", startBackground, { once: true });
  }

  homeReady = true;
  // 嵌入页在请求登录和配置时就可能收到目标会话。先消费通知，避免等待默认会话的历史。
  const homeNotice = pendingNotice;
  pendingNotice = null;
  if (homeNotice) openNotice(homeNotice);
  deferHomeView = SH.role === "host" && activeStageServer() !== HOME && !location.hash;
  if (!shellBooted() && !deferHomeView && !homeNotice?.hash) await openInitialView(coldTarget);
  if (isNarrowMobile) setTimeout(startBackground, 120);
  requestAnimationFrame(() => {
    ui.convList?.querySelector(".conv-item.active")?.scrollIntoView({ block: "nearest" });
  });
  // 方案 A+：接收桌面端从中心目录源同步并本地置换后的服务器列表（本机直连 127.0.0.1，其余 N-1 台作为远端注入）
  desktop?.onServers?.((payload) => {
    applyDesktopShellInfo(payload?.mode === "synced" ? payload.servers : null);
  });
  // 点了桌面端的系统通知 / 菜单栏里的待处理项：跳到对应服务器和会话
  desktop?.onOpen((payload, extra) => {
    const key = typeof payload === "object" && payload ? payload.key : payload;
    const srv = typeof payload === "object" && payload ? payload.server : (typeof extra === "string" ? extra : extra?.server);
    const url = typeof payload === "object" && payload ? payload.url : (typeof extra === "object" && extra ? extra.url : null);
    if (srv && srv !== HOME && routeToServer(srv, key)) return;
    if (url && routeToServerByUrl(url, key)) return;
    if (isAllMode()) switchStage(HOME);
    if (key) showConversation(key);
  });
  // 页面的「更多」菜单在桌面端顶栏的「更多」里：点了哪项
  if (desktopMenu) desktop.onMenu(runDesktopMenu);
  if (desktopSettings) desktop.onOpenSettings(() => void openSettings());
  // 多服务器的外层已在 refreshShellPush 中检查订阅，避免重复领取密钥。
  if (navigator.serviceWorker && !framed && !desktop) {
    if (SH.role !== "host") void releaseForeignPushSub().catch(() => {});
    void WS.refreshPushPresence();
  }
  void handleAllowEmbed(confirmDialog, toast);
}

async function openInitialView(preferredTarget = null) {
  const restoreSettings = /^#(settings|assistants)(?:\/(.*))?$/.exec(location.hash);
  const fromHash = decodeURIComponent(contentHash().slice(1));
  // 地址里指定的会话或视图优先；首页优先打开正在运行的对话。
  const landingTarget = preferredTarget
    ? (preferredTarget.kind === "channel"
        ? { kind: "channel", id: preferredTarget.channelId, topicId: preferredTarget.topicId ?? null }
        : { kind: "conv", key: preferredTarget.key })
    : latestLandingTarget();
  const fallbackConv = latestConversation();
  const fromHashChannel = channelIdFromTarget(fromHash);
  if (restoreSettings) void openSettings(restoreSettings[2], restoreSettings[1]);
  if (fromHash === "tasks") openTasksView();
  else if (fromHash === "memos" || fromHash.startsWith("memos/")) await openMemosView(fromHash);
  else if (fromHash === "library") openLibraryView();
  else if (fromHashChannel) await openChannelView(fromHashChannel, topicIdFromTarget(fromHash));
  else if (fromHash === "new") newDraft({ inheritLatest: true });
  else if (fromHash.startsWith("remote") && remoteTabs().length) {
    // 刷新前在远程控制里：底下先放上最近的对话，切回对话时就是它
    if (fallbackConv) await openConversation(fallbackConv.key);
    else newDraft();
    openRemoteView(fromHash.split("/")[1]);
  }
  else if (fromHash && S.convs.has(fromHash) && S.convs.get(fromHash)?.botRole !== "delegation" && S.convs.get(fromHash)?.botRole !== "channel") {
    await openConversation(fromHash);
  }
  else if (landingTarget?.kind === "channel") await openChannelView(landingTarget.id, landingTarget.topicId);
  else if (landingTarget?.kind === "conv") await openConversation(landingTarget.key);
  else newDraft();
  // 以前的技能页地址：技能现在在设置里
  if (fromHash === "skills") openSettings("技能");
}

function renderLayout() {
  ui.settings = null;
  ui.convList = h("div", { class: "conv-list" });
  // 双击重命名。第一下单击会打开会话、侧栏整体重绘，元素已经换了，浏览器自己的 dblclick
  // 不一定触发；所以按 data-key 自己判断「同一条、两次按下间隔很短」。
  // 侧栏 Bot 列表中的条目（主对话及共享/私聊子行）不允许双击打开「重命名会话」。
  let lastDown = { key: null, at: 0 };
  ui.convList.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const item = e.target.closest?.("[data-key]");
    const key = item?.dataset.key;
    if (!key || item.closest("[data-personal-bot], .bot-conv-item, .bot-sub-row, [data-bot-item]") || S.convs.get(key)?.botId) {
      lastDown = { key: null, at: 0 };
      return;
    }
    const now = Date.now();
    if (key === lastDown.key && now - lastDown.at < 400) {
      lastDown = { key: null, at: 0 };
      e.preventDefault();
      renameConv(key);
      return;
    }
    lastDown = { key, at: now };
  });
  ui.convList.addEventListener("contextmenu", (e) => {
    // 顶层分组、项目目录与 IM 条目支持右键调整顺序；触屏也可以通过长按触发。
    const projDir = e.target.closest?.("[data-proj-dir]")?.dataset.projDir;
    const imItem = e.target.closest?.("[data-im-item]")?.dataset.imItem;
    const dir = projDir ?? e.target.closest?.("[data-dir]")?.dataset.dir;
    const group = e.target.closest?.("[data-group]")?.dataset.group;
    if (projDir) {
      const moves = sidebarMoveMenu(projDir, "project");
      const reset = projectDirs.length > 1 ? [{ label: "按最近活跃重排", onclick: () => resetSidebarGroupOrder("projects") }] : [];
      const items = moves.length && reset.length ? [...moves, "sep", ...reset] : [...moves, ...reset];
      if (projDir !== S.workspaceRoot) items.push(...(items.length ? ["sep"] : []), { label: "删除项目…", danger: true, onclick: () => deleteProject(projDir) });
      if (!items.length) return;
      e.preventDefault();
      showMenu({ x: e.clientX, y: e.clientY }, items);
      return;
    }
    if (imItem) {
      const moves = sidebarMoveMenu(imItem, "im");
      const reset = imItems.length > 1 ? [{ label: "按最近活跃重排", onclick: () => resetSidebarGroupOrder("im") }] : [];
      const items = moves.length && reset.length ? [...moves, "sep", ...reset] : [...moves, ...reset];
      if (!items.length) return;
      e.preventDefault();
      showMenu({ x: e.clientX, y: e.clientY }, items);
      return;
    }
    if (group) {
      const moves = sidebarMoveMenu(group);
      const reset = sidebarGroups.length > 1 ? [{ label: "按最近活跃重排", onclick: () => resetSidebarGroupOrder("all") }] : [];
      const items = moves.length && reset.length ? [...moves, "sep", ...reset] : [...moves, ...reset];
      if (dir && dir !== S.workspaceRoot) items.push(...(items.length ? ["sep"] : []), { label: "删除项目…", danger: true, onclick: () => deleteProject(dir) });
      if (!items.length) return;
      e.preventDefault();
      showMenu({ x: e.clientX, y: e.clientY }, items);
      return;
    }
    const key = e.target.closest?.("[data-key]")?.dataset.key;
    const bot = e.target.closest?.("[data-personal-bot]")?.dataset.personalBot;
    const moves = bot ? sidebarMoveMenu(`bot:${bot}`, true) : [];
    if (!S.convs.has(key) && !moves.length) return;
    e.preventDefault();
    openConvContextMenu(key, { x: e.clientX, y: e.clientY }, moves);
  });
  ui.convList.addEventListener("pointerover", (e) => {
    const title = e.target.closest?.(".conv-item")?.querySelector(".title");
    if (title && title !== marquee.el) startMarquee(title);
  });
  ui.convList.addEventListener("pointerout", (e) => {
    const item = e.target.closest?.(".conv-item");
    if (item && !item.contains(e.relatedTarget)) stopMarquee();
  });
  const routeStageAction = (kind, localAction) => {
    if (isAllMode() && activeStageServer() !== HOME) {
      closeSide();
      switchStage(activeStageServer(), { kind });
      return;
    }
    return navigate(localAction);
  };
  ui.sidebar = h(
    "aside",
    { class: "sidebar" },
    // 左上角切换服务器（lib/shell.js），没有别的服务器时藏着
    mountSwitcher("sidebar", h("div", { class: "side-switch", hidden: true })),
    createSidebarNav({
      new: () => routeStageAction("new", () => newDraft({ inheritLatest: true })),
      search: () => navigate(openSearch),
      tasks: () => routeStageAction("tasks", openTasksView),
      library: () => routeStageAction("library", openLibraryView),
      memos: () => routeStageAction("memos", openMemosView),
      remote: () => {
        if (isAllMode() && activeStageServer() === HOME && !remoteTabs().length) {
          const target = SH.servers.find((s) => {
            if (s.id === HOME) return false;
            const rem = getFederationState(s.id).summary?.remote;
            return !!(rem?.desktop?.allowed || rem?.terminal?.allowed);
          });
          if (target) {
            closeSide();
            switchStage(target.id, { kind: "remote" });
            return;
          }
        }
        return routeStageAction("remote", openRemoteView);
      },
      settings: () => {
        if (isAllMode() && activeStageServer() !== HOME) {
          closeSide();
          switchStage(activeStageServer(), { kind: "settings" });
        } else void openSettings();
      },
    }),
    ui.convList,
    // 底部放额度和管理员设备资源：都没有可显示内容时整块藏起来，连分隔线一起
    (ui.sideBottom = h(
      "div",
      { class: "side-bottom", hidden: true },
      (ui.quota = h("div", { class: "quota", hidden: true, onpointerenter: () => renderQuota() })),
      (ui.sysMetrics = h("div", { class: "quota sys-metrics", hidden: true, onpointerenter: () => renderSidebarMetrics() })),
    )),
    h("div", { class: "side-resizer", title: "拖动调整宽度，双击恢复默认", onpointerdown: startSideResize, ondblclick: () => setSideWidth(null) }),
  );
  ui.topbar = h("div", { class: "topbar" });
  ui.msgInner = h("div", { class: "messages-inner" });
  ui.spacer = h("div", { class: "messages-spacer", "aria-hidden": "true" });
  ui.messages = h("div", { class: "messages", tabindex: "-1" }, ui.msgInner, ui.spacer);
  ui.toBottom = h("button", { class: "to-bottom", title: "回到底部", hidden: true, onclick: () => scrollToBottom() }, icon("down"));
  ui.follow = true;
  registerSelectionActions(ui.messages, root => {
    const conv = S.convs.get(S.current);
    const bot = conv?.botId && S.personalBots?.find(b => b.id === conv.botId);
    const authorName = root.dataset.author || bot?.name || (conv && agentLabel(conv.agent)) || "AI";
    return {
      convKey: S.current, authorName,
      quote: (text, question) => quoteInComposer({ text, authorName }, question),
    };
  });
  bindScrollWatch();
  ui.composerWrap = h("div", { class: "composer-wrap" });
  ui.main = h("main", { class: "main" }, ui.topbar, ui.messages, createNav(), ui.composerWrap);
  bindFileDrop(ui.main);
  ui.layout = h("div", { class: "layout" }, ui.sidebar, h("div", { class: "scrim", onclick: closeSide }), ui.main);
  bindSidebarGestures(ui.layout, ui.sidebar);
  fill($app, ui.layout, h("div", { class: "edge-strip", "aria-hidden": "true" }));
  renderComposer();
  renderSidebar();
  // 等首页选好会话再同步，避免把当前会话的授权也弹出来。
  ui.approvalTray = createApprovalTray(approvalSource, showConversation, {
    federated: {
      active: () => isAllMode(),
      list: () => collectFederatedApprovals(buildLocalSummary()),
      sourceOf: ({ server, ix, conv, channelById }) => {
        if (server.id === HOME) {
          // 只有右侧正在看本机舞台时，才隐藏本机当前正在看的原位卡片
          if (activeStageServer() === HOME) return approvalSource(ix.convKey);
          const chId = channelIdFromTarget(ix.convKey);
          if (chId) {
            const ch = S.botChannels.find((c) => c.id === chId);
            return channelApprovalTitle(ch, chId, ix.convKey);
          }
          return approvalTitle(S.convs.get(ix.convKey), ix.convKey);
        }
        const st = getFederationState(server.id);
        const active = activeStageServer() === server.id ? st.summary?.activeTarget : null;
        const chId = channelIdFromTarget(ix.convKey);
        if (chId) {
          if (active?.kind === "channel" && active.channelId === chId && (active.topicId ?? null) === topicIdFromTarget(ix.convKey)) return null;
          const ch = channelById?.get(chId);
          return channelApprovalTitle(ch, chId, ix.convKey);
        }
        if (active?.kind === "conv" && active.key === ix.convKey) return null;
        return approvalTitle(conv, ix.convKey, st.summary?.personalBots ?? []);
      },
      open: (server, key) => {
        if (server.id === HOME) {
          switchStage(HOME);
          showConversation(key);
        } else {
          const chId = channelIdFromTarget(key);
          switchStage(server.id, chId ? { kind: "channel", channelId: chId, topicId: topicIdFromTarget(key) } : { kind: "open", key });
        }
      },
      onOp: async (server, id, op, extra) => {
        if (server.id === HOME) {
          try {
            await WS.request({ t: "ix", id, op, ...extra });
          } catch (err) {
            toast(err.message);
          }
          return;
        }
        const res = await settleRemoteInteraction(server.id, id, { op, ...extra });
        if (!res.ok) toast(res.error || "远程处理失败");
      },
      onBatchOp: async (server, ids, decision) => {
        if (server.id === HOME) {
          try {
            await WS.request({ t: "ix", op: "decide-batch", ids, decision });
          } catch (err) {
            toast(err.message);
          }
          return;
        }
        const res = await settleRemoteInteractionBatch(server.id, ids, decision);
        if (!res.ok) toast(res.error || "远程批量处理失败");
      },
    },
  });
  ui.layout.append(ui.approvalTray.el);
}
