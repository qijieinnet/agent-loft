import { draftGitButton } from "./draft-git.js";
import { openModelPicker } from "./composer-models.js";
import { agentIcon, fill, h, icon, ICON, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { desktop, desktopMenu, isAdmin, S, ui } from "../state.js";
import { renderStageServerButton, renderStageServerTabs } from "../lib/shell.js";
import { agentLabel, convTitle, openSide } from "./sidebar.js";
import { convExpert, expertChoices, expertIcon, findExpert } from "./experts.js";
import { closeMenu, modal, placePopover, showMenu, showPopover, submenuButton } from "../lib/overlay.js";
import { openConversation } from "./messages.js";
import { openSchedule } from "./schedule.js";
import { changeCwd, setDraftDirectory, deleteConv, doAction, forkConversation, handoffConversation, newConversationFrom, openPermissionPicker, renameConv, switchAgent } from "./conv-actions.js";
import { capOfAccess, defaultPermissionFor, minPermission, permissionsUpTo, PERMISSIONS } from "../lib/permission.js";
import { canSeeChanges, syncWorkspace, toggleWorkspace, workspaceButtons, workspaceStats } from "./workspace-entry.js";
import { syncCall } from "./voice-call.js";
import { openConversationTerminal } from "./layout.js";
import { botSessionTabs, botMenuItems, findPersonalBot, renderBotAvatar, rolloverBotConv, syncBotDrawer, syncBotRolloverHint } from "./bots.js";
import { channelSessionTabs, renderChannelTopActions, renderChannelTopbar } from "./channels.js";

// ---------- 顶栏 ----------

export function renderTopbar() {
  const c = S.current ? S.convs.get(S.current) : null;
  const viewTitle = { tasks: "定时任务", remote: "远程控制", library: "资料库", memos: "备忘录" }[S.view];
  const isChannel = S.view === "channel";
  ui.topbar.classList.toggle("memo-topbar", S.view === "memos");
  const showExpert = c && !viewTitle && !isChannel;
  // 老版本桌面端把菜单放在窗口顶栏；菜单没有内容时也不放。
  const showMore = !isChannel && !desktopMenu && topMenuItems().length > 0;
  const stageSrvBtn = viewTitle && S.view !== "memos" ? renderStageServerButton(S.view) : null;
  const stageSrvTabs = viewTitle && S.view !== "memos" ? renderStageServerTabs(S.view) : null;
  const sessionBar = isChannel ? channelSessionTabs() : botSessionTabs();
  const channelActions = isChannel ? renderChannelTopActions() : null;
  fill(ui.topbar,
    h("button", { class: "icon-btn menu-btn", onclick: openSide, title: "会话列表" }, icon("menu")),
    h(
      "div",
      { class: "top-title" },
      S.view === "memos" ? ui.memoTopTitle : isChannel
        ? renderChannelTopbar()
        : viewTitle
          ? h("span", { class: "conv-name" }, viewTitle)
          : c
            ? h("span", { class: "conv-name", title: convTitle(c) }, c.botRole === "thread" ? findPersonalBot(c.botId)?.name ?? convTitle(c) : convTitle(c))
            : null,
      sessionBar?.mobileTrigger ?? null,
    ),
    S.view === "memos" ? ui.memoTopActions : null,
    stageSrvTabs,
    isChannel
      ? channelActions
      : showExpert || showMore || stageSrvBtn
        ? h("div", { class: `top-actions${!showExpert && !showMore && stageSrvBtn ? " mobile-only-actions" : ""}`, role: "group", "aria-label": viewTitle ? `${viewTitle}操作` : "会话操作" },
            stageSrvBtn,
            showExpert ? expertAvatarButton(c) : null,
            showExpert && (!c.botId || c.botRole === "thread") ? workspaceButtons() : null,
            showMore ? h("button", { class: "icon-btn top-more", title: "更多", onclick: (e) => openTopMore(e.currentTarget) }, icon("more")) : null,
          )
        : null,
    sessionBar?.el ?? null,
  );
  renderContext();
  syncDesktopMenu();
  syncWorkspace();
  syncBotDrawer();
  document.dispatchEvent(new Event("aim:conversation-view"));
}

// ---------- 顶栏的专家头像和信息卡 ----------

const ACCESS_LABEL = { web: "只能联网", read: "能读文件", edit: "能改文件", exec: "能跑命令" };
const ENGINE_LABEL = { claude: "Claude", codex: "Codex", workbuddy: "WorkBuddy", pi: "Pi", omp: "OMP", agy: "Antigravity", trae: "TRAE 企业版", dsh: "dsh" };
/** 鼠标停多久才弹、离开多久才收（从头像挪到卡片上的那一下不能收） */
const HOVER_OPEN_MS = 250;
const HOVER_CLOSE_MS = 200;
const hoverCard = { timer: 0, pinned: false };
const DOUBLE_TAP_MS = 320;
const mobileTopbar = matchMedia("(max-width: 768px)");
let avatarTap = null;

function cancelAvatarTap() {
  clearTimeout(avatarTap?.timer);
  avatarTap = null;
}

document.addEventListener("pointerdown", (e) => {
  if (avatarTap && !e.target.closest?.(".topbar .conv-expert-icon")) cancelAvatarTap();
}, true);

export function handleAvatarClick(e, key, toggleCard, doubleAction) {
  const doubleTap = avatarTap?.key === key;
  cancelAvatarTap();
  if (!doubleAction || (e.detail === 0 && e.pointerType !== "touch")) {
    return toggleCard(e.currentTarget, e.detail === 0);
  }
  if (doubleTap || e.detail === 2) {
    closeMenu();
    return doubleAction();
  }
  // 顶栏可能在两次点击之间重绘，按会话识别双击，单击时取最新的头像。
  avatarTap = { key, timer: setTimeout(() => {
    avatarTap = null;
    toggleCard(ui.topbar.querySelector(".conv-expert-icon"), false);
  }, DOUBLE_TAP_MS) };
}

function toggleExpertCard(anchor, key, keyboard) {
  if (!anchor?.isConnected || S.current !== key || S.view) return;
  // 已经是悬停弹出来的：点一下就钉住，不随鼠标离开收起
  if (ui.menu?.dataset.for === "expert-info" && !hoverCard.pinned) {
    hoverCard.pinned = true;
    return;
  }
  if (ui.menu?.dataset.for === "expert-info") return closeMenu();
  openExpertCard(anchor, key, true, keyboard);
}

function expertAvatarButton(c) {
  const bot = c?.botId ? findPersonalBot(c.botId) : null;
  const btn = h(
    "button",
    {
      class: "conv-expert-icon",
      "aria-label": bot ? `Bot：${bot.name}` : `专家：${c.expert?.name ?? agentLabel(c.agent)}`,
      onclick: (e) => {
        clearTimeout(hoverCard.timer);
        const canRollover = !!(c.botId && bot && c.botRole !== "analysis" && c.botRole !== "delegation");
        const doubleAction = c.botId
          ? (canRollover ? () => void rolloverBotConv(bot, c.key, { confirm: false }) : undefined)
          : mobileTopbar.matches && !desktop && (() => newConversationFrom(c.key));
        handleAvatarClick(e, c.key, (anchor, keyboard) => toggleExpertCard(anchor, c.key, keyboard), doubleAction);
      },
      onpointerenter: (e) => {
        if (e.pointerType !== "mouse") return;
        clearTimeout(hoverCard.timer);
        if (ui.menu?.dataset.for === "expert-info") return;
        hoverCard.timer = setTimeout(() => openExpertCard(btn, c.key, false), HOVER_OPEN_MS);
      },
      onpointerleave: (e) => {
        if (e.pointerType === "mouse") scheduleCardClose();
      },
    },
    bot ? renderBotAvatar(bot, "in-topbar") : expertIcon(convExpert(c)),
  );
  return btn;
}

function scheduleCardClose() {
  clearTimeout(hoverCard.timer);
  hoverCard.timer = setTimeout(() => {
    if (!hoverCard.pinned && ui.menu?.dataset.for === "expert-info") closeMenu();
  }, HOVER_CLOSE_MS);
}

/** 专家信息卡：头像、名字、说明，引擎、模型、权限、工作目录，以及本会话 Token 用量。 */
function openExpertCard(anchor, key, pinned, keyboard = false) {
  const c = S.convs.get(key);
  if (!c || !anchor.isConnected) return;
  const pop = showPopover(anchor, { place: "below", align: "left" });
  pop.dataset.for = "expert-info";
  pop.classList.add("expert-card");
  hoverCard.pinned = pinned;
  pop.onpointerenter = () => clearTimeout(hoverCard.timer);
  pop.onpointerleave = (e) => {
    if (e.pointerType === "mouse") scheduleCardClose();
  };
  const bot = c.botId ? findPersonalBot(c.botId) : null;
  const badge = convExpert(c);
  // 自己的专家：说明、联网这些在 S.experts 里（别人的专家只有徽章上那点）
  const mine = badge.builtin ? null : S.experts.find((e) => e.id === badge.id);
  const access = badge.builtin ? null : (mine?.access ?? badge.access);
  const abilities = badge.builtin
    ? "原装的样子：所有工具"
    : [
        mine?.webSearch !== false ? "联网搜索" : null,
        mine?.webFetch !== false && c.agent === "claude" ? "读网页" : null,
        access && access !== "web" ? ACCESS_LABEL[access]?.replace(/^能/, "") : null,
      ]
        .filter(Boolean)
        .join("、") || "只能聊天";
  const model = modelName(c.agent, c.runtimeModel || c.model);
  const effort = c.runtimeEffort || c.effort;
  const row = (label, ...value) => h("div", { class: "ec-row" }, h("span", { class: "ec-label" }, label), h("span", { class: "ec-value" }, ...value));
  const newChat = !bot && mobileTopbar.matches && !desktop
    ? h("button", { class: "pop-item", type: "button", onclick: () => void newConversationFrom(key) }, icon("plus"), "沿用配置新建会话")
    : null;
  const subText = bot
    ? `${bot.isShared ? `共享 Bot（${bot.members.length} 人）` : "个人 Bot"} · ${badge.name}`
    : badge.builtin
      ? "内置专家"
      : badge.missing
        ? "这个专家已经删除了"
        : `自定义专家 · ${ENGINE_LABEL[c.agent] ?? c.agent}`;
  const descText = bot?.description?.trim() || bot?.soul?.trim() || mine?.description || "";
  fill(
    pop,
    h(
      "div",
      { class: "ec-head" },
      bot ? renderBotAvatar(bot, "ec-avatar") : expertIcon(badge, "ec-avatar"),
      h(
        "div",
        { class: "ec-name" },
        h("b", {}, bot ? bot.name : badge.name),
        h("span", { class: "ec-sub" }, subText),
      ),
    ),
    descText ? h("div", { class: "ec-desc" }, descText) : null,
    h(
      "div",
      { class: "ec-rows" },
      row("引擎", agentLabel(c.agent)),
      row("模型", [model ?? "默认", effort ? ` · ${effort}` : ""].join("")),
      row("能力", abilities),
      access === "web" ? null : row("工作目录", h("span", { class: "ec-cwd", title: c.worktree?.projectCwd ?? c.cwd }, c.worktree?.projectCwd ?? c.cwd)),
      c.worktree ? row("隔离工作树", h("span", { class: "ec-cwd", title: c.worktree.root }, `${c.worktree.branch}${c.worktree.baseBranch ? ` ← ${c.worktree.baseBranch}` : ""}`)) : null,
    ),
    renderUsage(),
    newChat,
  );
  placePopover(pop, anchor);
  if (newChat) {
    pop.onMenuClose = () => {
      if (pop.contains(document.activeElement)) anchor.focus({ preventScroll: true });
    };
    if (keyboard) newChat.focus({ preventScroll: true });
  }
}

function imHistoryMenuItem(c) {
  if (c?.channel !== "feishu" && c?.channel !== "weixin") return null;
  const { channel, channelId } = c;
  const pageLimit = 20;
  let nextCursor = undefined;
  let loadingMore = false;

  const listConvs = () =>
    [...S.convs.values()]
      .filter((item) => !item.hidden && item.channel === channel && item.channelId === channelId)
      .sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));

  const statusMark = (item) => {
    const asking = [...S.pending.values()].some((p) => !p.settled && p.convKey === item.key);
    if (asking) return h("span", { class: "dot ask", title: "等你处理" });
    if (item.busy) return h("span", { class: "conv-spin", title: "进行中" });
    if ((item.resultAt ?? 0) > (S.resultReads.get(item.key) ?? 0)) return h("span", { class: "dot unread", title: "有未读回复" });
    return null;
  };

  const buildRows = (update, { loading = false, failed = false } = {}) => {
    const convs = listConvs();
    const rows = convs.map((item) => ({
      label: convTitle(item),
      title: `${convTitle(item)}${item.activeAt ? `\n${relTime(item.activeAt)}` : ""}`,
      leading: statusMark(item),
      sub: item.activeAt ? relTime(item.activeAt) : "",
      checked: item.key === S.current,
      class: "im-history-item",
      onclick: () => {
        if (item.key !== S.current) void openConversation(item.key);
      },
    }));
    if (loading) {
      rows.push({ label: "加载中…", disabled: true, class: "im-history-hint" });
    } else if (failed) {
      rows.push({
        label: "加载失败，点击重试",
        keepOpen: true,
        class: "im-history-more",
        onclick: () => void fetchHistory(update, false),
      });
    } else if (nextCursor) {
      rows.push({
        label: loadingMore ? "加载中…" : "加载更多…",
        disabled: loadingMore,
        keepOpen: true,
        class: "im-history-more",
        onclick: () => void fetchHistory(update, true),
      });
    } else if (!rows.length) {
      rows.push({ label: "还没有历史会话", disabled: true, class: "im-history-hint" });
    }
    return rows;
  };

  const fetchHistory = async (update, append) => {
    if (loadingMore) return;
    loadingMore = true;
    update(buildRows(update, { loading: !append && !listConvs().length }));
    try {
      const q = channel === "feishu"
        ? new URLSearchParams({ scope: "bot", bot: channelId, limit: String(pageLimit) })
        : new URLSearchParams({ scope: "weixin", user: channelId, limit: String(pageLimit) });
      if (append && nextCursor) {
        q.set("at", String(nextCursor.at));
        q.set("key", nextCursor.key);
      }
      const data = await api(`/api/conversations/page?${q}`);
      for (const item of data.conversations ?? []) S.convs.set(item.key, item);
      nextCursor = data.next ?? null;
      loadingMore = false;
      update(buildRows(update));
    } catch {
      loadingMore = false;
      update(buildRows(update, { failed: true }));
    }
  };

  return {
    id: "im-history",
    label: "历史会话",
    icon: "chat",
    submenuClass: "im-history-submenu",
    children: () => buildRows(() => {}, { loading: nextCursor === undefined }),
    loadChildren: (update) => {
      if (nextCursor !== undefined) {
        update(buildRows(update));
        return;
      }
      void fetchHistory(update, false);
    },
  };
}

/** 右上角「更多」只放当前对话的操作；设置从侧边栏进入。 */
function topMenuItems() {
  const items = [];
  if (!S.view) {
    const c = S.convs.get(S.current);
    const botActions = c?.botId ? botMenuItems(c, { inTopbar: true }) : [];
    if (botActions.length) items.push(...botActions, "sep");
    const imHistory = imHistoryMenuItem(c);
    if (imHistory) items.push(imHistory, "sep");
    if ((!c?.botId || c.botRole === "thread") && S.convs.has(S.current) && canSeeChanges()) items.push({ id: "files", label: "文件", icon: "panel", detail: workspaceStats, onclick: () => void toggleWorkspace() });
    if (c?.cwd && !c.hidden && S.remote?.terminal?.allowed) {
      items.push({ id: "terminal", label: "打开终端", icon: "terminal", onclick: () => void openConversationTerminal(c.key, c.cwd) });
    }
    items.push({ id: "schedule", label: "定时发送", icon: "clock", onclick: () => openSchedule() });
    const actions = convMenuItems(S.current);
    if (actions.length) items.push("sep", ...actions);
  }
  return items;
}

/** 顶栏右上角「更多」：当前会话的操作菜单。 */
export function openTopMore(anchor, items = topMenuItems()) {
  if (ui.menu?.anchor === anchor) return closeMenu();
  const pop = showPopover(anchor, { place: "below", align: "right" });
  pop.classList.add("top-menu");
  fill(
    pop,
    items.map((it) =>
      it === "sep"
        ? h("div", { class: "sep" })
        : it.children
          ? submenuButton(it, { class: "pop-item" }, icon(it.icon), h("span", { class: "grow" }, it.label))
          : h(
              "button",
              { class: `pop-item${it.checked ? " on" : ""}${it.danger ? " danger" : ""}`, "aria-label": it.detail ? it.label : null, onclick: () => (closeMenu(), it.onclick()) },
              icon(it.icon),
              h("span", { class: "grow" }, it.label),
              it.detail ?? null,
              it.checked ? h("span", { class: "check" }, "✓") : null,
            ),
    ),
  );
  placePopover(pop, anchor);
}

// ---------- 当前会话的 token 用量（专家信息卡底部） ----------

/** 分布的各项，顺序和颜色固定（颜色见 css/topbar.css 的 --usage-*） */
const USAGE_PARTS = [
  { key: "input", label: "输入", cls: "u-input" },
  { key: "cacheWrite", label: "缓存写入", cls: "u-cwrite" },
  { key: "cacheRead", label: "缓存读取", cls: "u-cread" },
  { key: "output", label: "输出", cls: "u-output" },
];

/** 1234 → 1.2k，1234567 → 1.23M */
function fmtCount(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
  return String(n);
}

const pctText = (n, total) => {
  const p = (n / total) * 100;
  return p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`;
};

/** 对话页才有：{ total, parts（为 0 的不列）, usage }；还没有记录时 total 为 0。新对话、任务页返回 null */
function usageSummary() {
  if (S.view || !S.current) return null;
  const u = S.convs.get(S.current)?.usage;
  const parts = USAGE_PARTS.map((p) => ({ ...p, n: u?.[p.key] ?? 0 })).filter((p) => p.n > 0);
  return { total: parts.reduce((sum, p) => sum + p.n, 0), parts, usage: u };
}

/** 渲染 Token 用量分布块（普通会话与 Bot 群组信息卡共用） */
export function renderUsageBlock(usage, { title = "本会话 Token", emptyText = "本会话还没有 token 用量记录" } = {}) {
  const parts = USAGE_PARTS.map((p) => ({ ...p, n: usage?.[p.key] ?? 0 })).filter((p) => p.n > 0);
  const total = parts.reduce((sum, p) => sum + p.n, 0);
  if (!total) return h("div", { class: "usage" }, h("div", { class: "usage-empty" }, emptyText));
  const exact = (n) => n.toLocaleString();
  return h(
    "div",
    { class: "usage", role: "group", "aria-label": `${title}用量` },
    h("div", { class: "usage-head" }, h("span", {}, title), h("b", { title: `${exact(total)} tokens` }, fmtCount(total))),
    h(
      "div",
      { class: "usage-bar", "aria-hidden": "true" },
      parts.map((p) => h("i", { class: p.cls, style: { flexGrow: String(p.n) }, title: `${p.label} ${exact(p.n)}（${pctText(p.n, total)}）` })),
    ),
    parts.map((p) =>
      h(
        "div",
        { class: "usage-row", title: `${exact(p.n)} tokens` },
        h("span", { class: `usage-dot ${p.cls}` }),
        h("span", { class: "usage-name" }, p.label, p.key === "output" && usage.reasoning ? h("small", {}, `含推理 ${fmtCount(usage.reasoning)}`) : null),
        h("span", { class: "usage-num" }, fmtCount(p.n)),
        h("span", { class: "usage-pct" }, pctText(p.n, total)),
      ),
    ),
    usage.costUsd ? h("div", { class: "usage-foot" }, `按 API 价格约 $${usage.costUsd.toFixed(2)}`) : null,
  );
}

function renderUsage() {
  const sum = usageSummary();
  if (!sum) return null;
  return renderUsageBlock(sum.usage);
}

// ---------- 桌面端：菜单交给它的顶栏「更多」 ----------

let desktopActions = new Map();
let desktopMenuSig = "";

/** 会话操作菜单变了就报给桌面端。 */
export function syncDesktopMenu() {
  if (!desktopMenu) return;
  const items = ui.settings ? [] : topMenuItems();
  desktopActions = new Map(items.filter((it) => it !== "sep").map((it) => [it.id, it.onclick]));
  const menu = {
    items: items.map((it) => (it === "sep" ? { type: "separator" } : { id: it.id, label: it.detail && !it.detail.hidden ? `${it.label}  ${it.detail.textContent}` : it.label, ...(it.checked !== undefined ? { checked: it.checked } : {}) })),
    usage: [],
  };
  const sig = JSON.stringify(menu);
  if (sig === desktopMenuSig) return;
  desktopMenuSig = sig;
  desktop.setMenu(menu);
}

/** 桌面端「更多」里点了页面的菜单项 */
export function runDesktopMenu(id) {
  desktopActions.get(id)?.();
}

document.addEventListener("aim:git", syncDesktopMenu);
document.addEventListener("aim:bots", () => {
  const c = S.current ? S.convs.get(S.current) : null;
  if (c?.botId && !S.view) renderTopbar();
  else syncDesktopMenu();
});

export function baseName(p) {
  return (p ?? "").split(/[\\/]/).filter(Boolean).pop() || p || "";
}

export function currentCwd() {
  const c = S.current ? S.convs.get(S.current) : null;
  return c ? c.cwd : (S.draftCwd ?? findExpert(S.draftExpert)?.autoCwd ?? S.workspaceRoot ?? "");
}

/**
 * 新对话能选的 agent：启用了、并且服务端查过是装好登录了的（available 为 false 的不出现）。
 * 一个能用的都没有时退回到全部启用的，至少能看到报错，而不是什么都选不了。
 */
export function usableAgents() {
  const enabled = S.agents.filter((a) => a.enabled);
  const usable = enabled.filter((a) => a.available !== false);
  return usable.length ? usable : enabled;
}

/** 新对话里选专家：统一列表，简介在悬停时显示（新建、管理在「设置 → 专家」里） */
function pickExpertMenu(anchor) {
  if (ui.menu?.dataset.for === "expert") return closeMenu();
  const pop = showPopover(anchor, { align: "left" });
  pop.dataset.for = "expert";
  pop.classList.add("expert-pop");
  const choices = expertChoices();
  const item = (e) =>
    h(
      "button",
      { class: `pop-item${e.id === S.draftExpert ? " on" : ""}`, title: e.description || "", onclick: () => (closeMenu(), switchAgent(e.id)) },
      expertIcon(e),
      h("span", { class: "grow" }, h("span", { class: "t" }, e.name)),
      e.id === S.draftExpert ? h("span", { class: "check" }, "✓") : null,
    );
  fill(pop, choices.map(item));
  placePopover(pop, anchor);
}

/** 新对话里选的模型 / 思考程度，按 agent 分开记，创建会话时带过去 */
S.draftPick = JSON.parse(localStorage.getItem("aim.draftPick") || "{}");
/** 新对话里选的模型 / 思考程度，按专家分开记（内置专家就是 claude / codex，和以前按 agent 记的对得上） */
export function draftPick(expert = S.draftExpert ?? S.draftAgent) {
  return (S.draftPick[expert] ??= {});
}
export function saveDraftPick() {
  localStorage.setItem("aim.draftPick", JSON.stringify(S.draftPick));
}

/** 各 agent 的模型列表（新对话用 + 把模型 id 翻成显示名），按 agent 缓存 */
export const catalogCache = new Map();
/** 已经拿到的：agent → 模型列表 / 没显式选时实际用的 { model, effort } */
export const catalogLoaded = new Map();
export const catalogDefaults = new Map();
export function agentCatalog(agent) {
  if (!catalogCache.has(agent)) {
    const p = api(`/api/agents/${agent}/models`).then((d) => {
      catalogLoaded.set(agent, d.models ?? []);
      catalogDefaults.set(agent, d.defaults ?? {});
      return d.models ?? [];
    });
    p.catch(() => catalogCache.delete(agent));
    catalogCache.set(agent, p);
  }
  return catalogCache.get(agent);
}
/** 全量可用引擎与模型目录（/api/agents/catalog），统一供应商选择器秒开用 */
let allCatalogsPromise = null;
let allCatalogsData = null;
let allCatalogsAt = 0;
export function allAgentCatalogs(force = false) {
  const fresh = allCatalogsData && Date.now() - allCatalogsAt < 60_000;
  if (!force && fresh) return Promise.resolve(allCatalogsData);
  if (!force && allCatalogsPromise) return allCatalogsPromise;
  allCatalogsPromise = api("/api/agents/catalog")
    .then((d) => {
      const list = Array.isArray(d?.agents) ? d.agents : [];
      allCatalogsData = list;
      allCatalogsAt = Date.now();
      for (const item of list) {
        if (item.models) catalogLoaded.set(item.id, item.models);
        if (item.defaults) catalogDefaults.set(item.id, item.defaults);
      }
      return list;
    })
    .finally(() => {
      allCatalogsPromise = null;
    });
  return allCatalogsPromise;
}
export function cachedAgentCatalogs() {
  return allCatalogsData;
}
export function invalidateAgentCatalogs() {
  allCatalogsData = null;
  allCatalogsAt = 0;
}

/** 列表还没拿到就去拿，拿到后重画输入框的模型按钮 */
function ensureCatalog(agent) {
  if (!agent || catalogLoaded.has(agent) || catalogCache.has(agent)) return;
  void agentCatalog(agent).then(() => renderContext()).catch(() => {});
}

/** 设置里勾选的、输入框模型列表要显示的模型；没设置过（空）就全部显示 */
export function visibleModels(agent, models) {
  const allow = S.agents.find((a) => a.id === agent)?.models ?? [];
  if (!allow.length) return models;
  const shown = models.filter((m) => allow.includes(m.id));
  return shown.length ? shown : models;
}

// Claude 的 id 有几种写法：别名（opus）、完整名（claude-opus-5-5、带日期的、带 [1m] 的）
const bareModelId = (id) => String(id).replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
/** 「Default (recommended)」那一项实际是哪个模型：Claude 写在说明的开头（「Opus 5.5 · …」） */
export function defaultEntryName(m) {
  const head = m.description?.split(" · ")[0]?.trim();
  return head && head.length <= 24 && head !== m.description ? head : null;
}
/**
 * 模型 id → 给人看的名字（Opus 5.5、GPT-6.1-Sol），和选择列表里的写法一致。
 * id 为空 = 没显式选，按 agent 的默认模型算。都对不上时尽量从 id 拼出来，实在不行才显示 id。
 */
export function modelName(agent, id) {
  const models = catalogLoaded.get(agent) ?? [];
  if (!id) id = catalogDefaults.get(agent)?.model;
  if (!id || id === "default") {
    const def = models.find((m) => m.id === "default") ?? models.find((m) => m.isDefault);
    if (!def) return null;
    return def.id === "default" ? (defaultEntryName(def) ?? def.label) : def.label || def.id;
  }
  const exact = models.find((m) => m.id === id) ?? models.find((m) => bareModelId(m.id) === bareModelId(id));
  if (exact) return exact.id === "default" ? (defaultEntryName(exact) ?? exact.label) : exact.label || exact.id;
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/.exec(bareModelId(id));
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  if (/^gpt-/i.test(id)) return id.replace(/^gpt-/i, "GPT-");
  return id;
}

const effortLabels = new Map(Object.entries({
  off: "关闭", none: "无", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最大", ultra: "极高",
}));
export const effortLabel = (value) => effortLabels.get(value) ?? value;

export const composerModelLabel = (agent, name) => agent === "codex"
  ? name.replace(/^(gpt-[\d.]+)-(sol|astra|terra|luna)$/i, "$1 $2") : name;

// 名称负责切换目录，清除按钮与文件夹图标共用同一个位置。
function directoryControl(cwd, draft) {
  const selected = draft && !!S.draftCwd;
  const choose = h("button", {
    type: "button", class: "ctx-item ctx-dir",
    title: `${draft && !selected ? "自动使用专家目录" : "工作目录"}：${cwd}\n更改此聊天的项目`,
    onclick: () => changeCwd(),
  }, icon("folder"), h("span", { class: "label" }, baseName(cwd) || "选择目录"));
  if (!selected) return choose;

  const label = "不在项目中工作";
  const hint = h("span", { class: "ctx-dir-tip", "aria-hidden": "true" }, label);
  const clear = h("button", {
    type: "button", class: "ctx-dir-clear", "aria-label": label,
    onclick: () => {
      setDraftDirectory(null);
      ui.ctxBar.querySelector(".ctx-dir")?.focus();
    },
    onpointerenter: () => { hint.hidden = false; },
    onfocus: () => { hint.hidden = false; },
  }, icon("x"));
  return h("span", { class: "ctx-project" }, choose, clear, hint);
}

document.addEventListener("keydown", e => {
  if (e.key === "Escape") {
    const hint = ui.ctxBar?.querySelector(".ctx-dir-tip");
    if (hint) hint.hidden = true;
  }
});

/** 输入框上方的上下文条（目录 / agent）和输入框里的模型按钮 */
export function renderContext() {
  if (!ui.ctxBar) return;
  const c = S.current ? S.convs.get(S.current) : null;
  const cwd = currentCwd();
  // 对话从头到尾一个专家：进了对话只显示；新对话里可以选
  const expert = c ? convExpert(c) : findExpert(S.draftExpert);
  const agentEl = c
    ? h("span", { class: "ctx-item static", title: `专家：${expert.name}${expert.missing ? "（已删除）" : ""}` }, expertIcon(expert), h("span", { class: "label" }, expert.name))
    : h(
        "button",
        { class: "ctx-item", title: "选择专家", onclick: (e) => pickExpertMenu(e.currentTarget) },
        expert ? expertIcon(expert) : null,
        h("span", { class: "label" }, expert?.name ?? "无可用 agent"),
        h("span", { class: "chev", html: ICON.down }),
      );
  fill(
    ui.ctxBar,
    // 只能联网的专家不碰文件，不显示工作目录
    expert?.access === "web" ? null : directoryControl(cwd, !c),
    agentEl,
    draftGitButton(!S.current && !S.view && S.user?.files && S.draftAgent && expert?.access !== "web" ? cwd : null),
  );
  updateCtxVisibility();
  syncCall();

  // 直接显示实际的模型名和思考程度（和选择列表里一样的写法），不显示「默认模型」
  let model;
  let effort;
  let fastOn = false;
  const modelAgent = c ? c.agent : S.draftAgent;
  if (modelAgent) {
    ensureCatalog(modelAgent);
    const defaults = catalogDefaults.get(modelAgent) ?? {};
    const pick = c ? null : draftPick();
    // 新对话：没选过就是专家配的默认模型
    const draft = c ? null : findExpert(S.draftExpert);
    const id = c ? (c.runtimeModel ?? c.model) : (pick.model ?? (draft?.model || undefined));
    const effectiveId = id || defaults.model || catalogLoaded.get(modelAgent)?.find((m) => m.isDefault)?.id;
    const fastModel = c ? c.fastModel : S.draftFastModel;
    fastOn = !!fastModel && fastModel === effectiveId;
    model = modelName(modelAgent, id) ?? (catalogLoaded.has(modelAgent) ? "选择模型" : "…");
    const selected = catalogLoaded.get(modelAgent)?.find((m) => m.id === effectiveId);
    effort = (c ? (c.runtimeEffort ?? c.effort) : (pick.effort ?? (draft?.effort || undefined))) ?? defaults.effort ?? selected?.defaultEffort;
    if (selected && !selected.efforts?.includes(effort)) effort = undefined;
  }
  const picker = ui.menu?.dataset.for === "model" ? ui.menu : null;
  if (picker && !picker.matchesContext()) closeMenu();
  renderCtxRing();
  renderPermission(c, expert);
  fill(
    ui.modelSlot,
    model
      ? h(
          "button",
          {
            class: "model-pill", title: "切换引擎、模型和思考程度", "aria-haspopup": "dialog",
            "aria-expanded": String(ui.menu?.dataset.for === "model"), onclick: () => void openModelPicker(),
          },
          modelAgent ? agentIcon(modelAgent, "pill-agent-icon") : null,
          fastOn ? h("span", { class: "fast-mark", role: "img", "aria-label": "快速模式已开启" }, icon("bolt")) : null,
          h("span", { class: "model-name" }, composerModelLabel(modelAgent, model)),
          effort ? h("span", { class: "sub", title: effort }, effortLabel(effort)) : null,
          h("span", { class: "picker-prompt" }, "选择推理强度"),
        )
      : null,
  );
}

/** 输入框里的权限按钮（级别 + 计划模式）。只有一级可选（只能联网、只能读文件的专家）时不显示 */
function renderPermission(c, expert) {
  if (!ui.permSlot) return;
  const agent = c ? c.agent : S.draftAgent;
  const max = c ? c.permissionMax : minPermission(isAdmin() ? "full" : "edit", capOfAccess(expert?.access));
  // 新对话选好后换了个权限低的专家、或换到了没有这一级的引擎：选的不再算数
  if (!c && S.draftPermission && !permissionsUpTo(max, agent).includes(S.draftPermission)) S.draftPermission = null;
  // 没选过就按设置里的默认权限（已有对话由服务端算好）
  const current = c ? c.permission : (S.draftPermission ?? defaultPermissionFor(agent, max, S.defaultPermission));
  const plan = c ? !!c.plan : !!S.draftPlan;
  if (max === "ask" && (!current || current === "ask") && !plan) return fill(ui.permSlot);
  const locked = !!c?.taskId;
  const label = `权限：${PERMISSIONS[current]?.label ?? "默认"}${plan ? "，计划模式已开启" : ""}`;
  const focused = ui.permSlot.contains(document.activeElement);
  const button = h(
    "button",
    {
      type: "button",
      class: `icon-btn perm-pill${plan ? " plan" : ""}`,
      "data-permission": current,
      "aria-label": label,
      "aria-expanded": locked ? null : String(ui.menu?.dataset.for === "permission"),
      title: locked ? `${label}。定时任务的权限在任务设置里改` : label,
      onclick: () => (locked ? toast("这是定时任务的专用对话，权限在任务设置里改") : openPermissionPicker(ui.permSlot, { current, max, agent, plan })),
    },
    h("span", { class: "perm-mark", "aria-hidden": "true" },
      icon("shield"),
      plan ? h("span", { class: "perm-plan-mark" }, icon("clipboard")) : null,
    ),
  );
  fill(ui.permSlot, button);
  if (focused) button.focus({ preventScroll: true });
}

/** 84321 → 84k，1234567 → 1.2M */
function fmtTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

/** 输入框里的上下文窗口小圆环，hover 显示详情 */
function renderCtxRing() {
  if (!ui.ctxRing) return;
  const c = S.current ? S.convs.get(S.current) : null;
  syncBotRolloverHint(c);
  const ctx = c?.context;
  if (!ctx) return fill(ui.ctxRing);
  const pct = Math.max(0, Math.min(100, ctx.percent));
  const level = pct >= 90 ? "danger" : pct >= 75 ? "warn" : "";
  const r = 7;
  const len = 2 * Math.PI * r;
  fill(
    ui.ctxRing,
    h(
      "span",
      { class: `ctx-ring ${level}`, tabindex: "0", "aria-label": `上下文已用 ${Math.round(ctx.percent)}%` },
      h("span", {
        class: "ring",
        html: `<svg viewBox="0 0 18 18"><circle cx="9" cy="9" r="${r}" class="track"/><circle cx="9" cy="9" r="${r}" class="bar" stroke-dasharray="${((pct / 100) * len).toFixed(2)} ${len.toFixed(2)}" transform="rotate(-90 9 9)"/></svg>`,
      }),
      h(
        "span",
        { class: "tip" },
        h("span", { class: "tip-title" }, "上下文窗口："),
        h("span", {}, `${Math.round(ctx.percent)}% 已用（剩余 ${Math.max(0, 100 - Math.round(ctx.percent))}%）`),
        h("span", {}, `已用 ${fmtTokens(ctx.used)} tokens，共 ${fmtTokens(ctx.window)}`),
      ),
    ),
  );
}

/** 发出第一条消息、或会话里已经有内容后，就不再显示上下文条 */
export const sentKeys = new Set();
export function updateCtxVisibility() {
  if (ui.ctxBar) ui.ctxBar.hidden = !!S.current && (S.items.length > 0 || sentKeys.has(S.current));
}

/** 定时任务页是按需加载的（见 layout.js 的 openTasksView） */
function withTasks(fn) {
  return import("./tasks.js").then(fn, (err) => toast(`定时任务页加载失败，刷新页面再试：${err.message}`));
}

/** 「交接给」：列出除当前之外能用的智能体和专家；开通工作区时还支持交接到隔离工作树（允许同专家并发）。 */
function handoffItem(c) {
  const current = convExpert(c).id;
  const allTargets = expertChoices();
  const targets = allTargets.filter((e) => e.id !== current);
  const items = [];
  if (targets.length) {
    items.push({
      id: "handoff",
      label: "交接给",
      icon: "handoff",
      disabled: !c.canHandoff,
      disabledReason: "这条对话还没有可以交接的内容",
      children: targets.map((e) => ({
        label: e.name,
        leading: expertIcon(e),
        onclick: async () => {
          if (ui.settings && !(await ui.settings.close())) return;
          await handoffConversation(e, c.key);
        },
      })),
    });
  }
  if (canSeeChanges() && allTargets.length && c.channel === "web") {
    items.push({
      id: "handoff-worktree",
      label: "交接到隔离工作树",
      icon: "fork",
      disabled: !c.canHandoff,
      disabledReason: "这条对话还没有可以交接的内容",
      children: allTargets.map((e) => ({
        label: e.name,
        leading: expertIcon(e),
        onclick: async () => {
          if (ui.settings && !(await ui.settings.close())) return;
          await handoffConversation(e, c.key, { worktree: true });
        },
      })),
    });
  }
  return items;
}

/** 顶栏和侧栏共用的会话操作，显示条件和行为保持一致。 */
function convMenuItems(key, { fromContext = false } = {}) {
  const c = S.convs.get(key);
  if (!c) return [];
  if (c.botId) {
    return [
      ...(fromContext ? botMenuItems(c, { inTopbar: false }) : []),
      ...(c.channel === "web" && S.bots.length > 0 ? [{ id: "feishu", label: "在飞书继续", icon: "feishu", onclick: () => continueInFeishu(key) }] : []),
    ];
  }
  const tasks = c.tasks ?? [];
  return [
    ...(tasks.length === 1
      ? [
          { id: "task-edit", label: "编辑定时任务", icon: "edit", onclick: () => withTasks((m) => m.editTaskById(tasks[0].id)) },
          { id: "task-run", label: "立即运行", icon: "play", onclick: () => withTasks((m) => m.runTaskById(tasks[0].id)) },
        ]
      : tasks.length > 1
        ? [{ id: "task-list", label: `定时任务（${tasks.length} 个）`, icon: "clock", onclick: () => withTasks((m) => m.openConvTasks(tasks)) }]
        : []),
    {
      id: "fork",
      label: "分叉",
      icon: "fork",
      onclick: async () => {
        if (ui.settings && !(await ui.settings.close())) return;
        if (c.canFork) return forkConversation(undefined, key);
        // 不支持另开一条的：只能在原对话里分叉，先切过去
        if (key !== S.current) await openConversation(key);
        await doAction("fork");
      },
    },
    ...handoffItem(c),
    { id: "rename", label: "重命名", icon: "edit", onclick: () => renameConv(key) },
    ...(c.channel === "web" && S.bots.length > 0 ? [{ id: "feishu", label: "在飞书继续", icon: "feishu", onclick: () => continueInFeishu(key) }] : []),
    ...(c.channel === "web" ? [{ id: "delete", label: "删除", icon: "trash", danger: true, onclick: () => deleteConv(key) }] : []),
  ];
}

/** 侧栏会话的右键菜单 */
export function openConvContextMenu(key, at, moves = []) {
  const items = convMenuItems(key, { fromContext: true });
  if (moves.length) items.push(...(items.length ? ["sep"] : []), ...moves);
  if (items.length) showMenu(at, items);
}

/**
 * 在飞书继续：选一个机器人聊过的飞书聊天，把它接到这条 Web 会话上。
 * 之后在那个聊天里说话就进这条会话，回复、授权、提问也发过去；飞书里发 /detach 退回来。
 * 只有一个聊天可选时直接接上，不弹窗。
 */
async function continueInFeishu(key) {
  let data;
  try {
    data = await api("/api/feishu/targets");
  } catch (err) {
    return toast(err.message);
  }
  const targets = data.bots.flatMap((b) => b.chats.map((c) => ({ bot: b, chat: c })));
  if (data.bots.length === 0) return toast("没有运行中的飞书机器人");
  if (targets.length === 0) return toast("机器人还没有聊天：先在飞书里给它发一条消息，再回来推过去");
  const go = async (t, close) => {
    try {
      const r = await api(`/api/conversations/${encodeURIComponent(key)}/feishu`, {
        method: "POST",
        body: { botId: t.bot.id, chatId: t.chat.chatId },
      });
      close?.();
      toast(r.text);
    } catch (err) {
      toast(err.message);
    }
  };
  if (targets.length === 1) return go(targets[0]);
  const multiBot = data.bots.filter((b) => b.chats.length > 0).length > 1;
  const body = h("div", { class: "modal-body" });
  const close = modal({ title: "在飞书继续", body });
  fill(
    body,
    h("div", { class: "muted" }, "选一个飞书聊天，之后在那里说话就会发进这条会话，回复和授权也会发过去。在飞书里发 /detach 回到那个聊天自己的会话。"),
    ...targets.map((t) => {
      const here = t.chat.attached === key;
      const other = t.chat.attached && !here ? S.convs.get(t.chat.attached) : null;
      const note = here ? "已接着这条" : other ? `正接着「${convTitle(other)}」，选它会换过来` : "";
      return h(
        "button",
        { class: `list-item${here ? " on" : ""}`, onclick: () => go(t, close) },
        h("span", { class: "brand-icon", html: ICON.feishu }),
        h(
          "div",
          { class: "grow" },
          h("div", { class: "t" }, multiBot ? `${t.bot.name} · ${t.chat.label}` : t.chat.label),
          h("div", { class: "s" }, [`${relTime(t.chat.activeAt)}活跃`, t.bot.state !== "connected" ? "机器人未连上" : "", note].filter(Boolean).join(" · ")),
        ),
      );
    }),
  );
}
