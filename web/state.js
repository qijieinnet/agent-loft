// ---------- 状态 ----------

export const S = {
  agents: [],
  bots: [],
  personalBots: [],
  botChannels: [],
  convs: new Map(),
  resultReads: new Map(),
  displayedResult: null,
  pending: new Map(),
  /** 侧栏菜单的显示和顺序，随账号保存；null 使用默认配置。 */
  sidebarNav: null,
  taskTimeZone: null,
  /** 设置 → 专家 → 内置 Agent「设置」里定的默认权限，按引擎：{ claude: "edit", codex: null } */
  defaultPermission: null,
  /** 新对话里打开的计划模式（和 draftPermission 一样，建好对话后带过去） */
  draftPlan: false,
  draftFastModel: null,
  current: null,
  /** 外壳正在展示远端舞台，后台本机会话不再改写顶层地址。 */
  shellRemote: false,
  /** 新对话的引擎（claude / codex），跟着选的专家走 */
  draftAgent: localStorage.getItem("aim.agent") || null,
  /** 新对话选的专家：内置的就是 claude / codex，自定义的是专家 id。记住上次的选择 */
  draftExpert: localStorage.getItem("aim.expert") || null,
  /** 自己的专家（bootstrap 里给，设置里改了重新拉） */
  experts: [],
  /** 内置、自建和共享专家的展示顺序，随账号保存。 */
  expertOrder: [],
  /** 草稿显式选择的目录；null 在创建时使用当前专家的同名目录。 */
  draftCwd: null,
  /** 新对话是否开启 Git Worktree 并发隔离（建好会话后自动重置） */
  draftWorktree: false,
  draftWorktreeBranch: "",
  draftWorktreeBase: "",
  items: [],
  turnAi: null,
  /** 当前活跃轮次的输入编号（跨授权/提问卡分段保留，供停止、打断并发送校验） */
  turnId: null,
  /** 当前活跃轮次允许补充时的目标编号（跨卡片分段保留） */
  steerId: null,
  seq: new Map(),
  uploads: [],
  busy: false,
  allowedAgents: [],
  search: "",
  loadToken: 0,
  /** 登录的用户 { id, name, role } */
  user: null,
  /** 远程控制能用什么：{ allowed, terminal: {…}, desktop: {…} }，见 /api/remote */
  remote: null,
  /** 远程控制在后台连着的：桌面连着没、开着几个终端（侧栏「远程控制」上的小绿点） */
  remoteLive: { desktop: false, terminals: 0 },
  /** 主区域在显示什么：null 是对话（或新对话），"tasks" 是定时任务页，"library" 是资料库，"remote" 是远程控制 */
  view: null,
};

export const isAdmin = () => S.user?.role === "admin";

/** 远程控制里能切到哪几页：桌面要这台机器有桌面才有；都没有就不显示入口 */
export function remoteTabs() {
  const r = S.remote;
  if (!r?.allowed) return [];
  return [r.desktop?.allowed && r.desktop.available ? "desktop" : null, r.terminal?.allowed ? "terminal" : null].filter(Boolean);
}

export const ui = {};

/** 设置页保留底下的会话或工具页，刷新和后台重连都用同一条返回地址。 */
export function contentHash() {
  return /^#(?:settings|assistants)(?:\/|$)/.test(location.hash) ? (history.state?.settingsReturnHash ?? "") : location.hash;
}

export function setContentHash(hash) {
  if (S.shellRemote) return;
  if (ui.settings) {
    history.replaceState({ ...history.state, settingsReturnHash: hash }, "", location.hash);
  } else {
    history.replaceState(history.state, "", hash || location.pathname + location.search);
  }
}

/**
 * 运行在 macOS 桌面端（agent-loft-desktop）里时，由它的 preload 注入。
 * 桌面端收不到 Web Push，系统通知、Dock 角标、菜单栏的待处理数都交给它。
 */
export const desktop = window.agentLoftDesktop ?? null;
/** 新版全窗口桌面端（v6+）：放开 Web 自身多服务器切换与「全部」融合模式 */
export const desktopWebServers = !!desktop?.webServers;
/** 无顶栏全窗口桌面端：Web 从 y=0 占满窗口，macOS 上自行避让红绿灯 */
export const desktopFrameless = !!desktop?.frameless;
export const desktopMac = desktop?.platform === "darwin";
/** 被别的 agent-loft 嵌在 iframe 里（多服务器，见 lib/shell.js）。只有服务端允许了的地址嵌得进来 */
export const framed = !desktop && window.parent !== window;
/** 旧版桌面端（无 Web 融合时）：额度由桌面端统一查好推过来；v6+ 全窗口桌面端由 Web 按当前舞台动态查 */
export const desktopQuota = typeof desktop?.onQuota === "function" && !desktopWebServers;
// 桌面端里：顶栏、侧栏顶部可以按住拖动窗口（样式见 css/topbar.css 的 .in-desktop）
if (desktop) {
  document.documentElement.classList.add("in-desktop");
  if (desktopFrameless) document.documentElement.classList.add("desktop-frameless");
  if (desktopMac) document.documentElement.classList.add("desktop-mac");
  if (desktop.fullscreen) document.documentElement.classList.add("desktop-fullscreen");
  desktop.onFullscreen?.((on) => {
    document.documentElement.classList.toggle("desktop-fullscreen", !!on);
    document.dispatchEvent(new CustomEvent("aim:desktop-fullscreen", { detail: !!on }));
  });
}
/**
 * 桌面端 0.1.18 及以前的顶栏能打开每台服务器的设置（「更多」或设置按钮的菜单里）：页面「更多」里的设置就不放了。
 * 更老的和 0.1.19 起的桌面端没有这个入口（不给 onOpenSettings），照旧放。
 */
export const desktopSettings = typeof desktop?.onOpenSettings === "function";
/**
 * 桌面端 0.1.9 ~ 0.1.17：页面右上角的「更多」整个交给桌面端顶栏的「更多」（排在最上面），页面上不显示这个按钮。
 * 0.1.18 起桌面端去掉了自己的「更多」，不再给 setMenu，页面照常显示
 */
export const desktopMenu = typeof desktop?.setMenu === "function";
