import { fill, h, icon, ICON, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { conversationDraftKey } from "../lib/drafts.js";
import { contentHash, desktop, S, ui } from "../state.js";
import { baseName } from "./topbar.js";
import { newDraft, openConversation } from "./messages.js";
import { convExpert, expertIcon, setDraftExpert } from "./experts.js";
import { leaveRemote } from "./remote.js";
import { HOME, isAllMode, isStageOnly, reportShellState, reportShellSummary, requestHostSidebar, shownHere } from "../lib/shell.js";
import { WS } from "../lib/ws.js";
import { syncSidebarNav } from "./sidebar-nav.js";
import { botSessionTabs, renderBotSidebarSection } from "./bots.js";
import { channelSessionTabs, currentChannelTopicId, currentChannelSummary, openChannel, openCreateChannelModal, renderChannelFoldedStatus, renderChannelSidebarItems } from "./channels.js";
import { isFederatedDragging, renderFederatedSidebar } from "./sidebar-federated.js";
import { pickImEntryConv } from "../lib/shell-federation.js";
import { discardConversationDraft } from "./composer.js";
import { draftIndicator } from "./drafts.js";
import { closeSideBottomTip } from "./side-bottom-bar.js";

// ---------- 侧栏标题跑马灯：名字被省略时，hover 来回滚动显示全名 ----------

export const marquee = { el: null, raf: 0 };

export function startMarquee(el) {
  stopMarquee();
  const dist = el.scrollWidth - el.clientWidth;
  if (dist <= 2 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  marquee.el = el;
  el.classList.add("marquee");
  const speed = 45; // px/s
  const run = dist / speed * 1000;
  const pause = 700;
  const cycle = (pause + run) * 2;
  let t0 = null;
  const step = (now) => {
    if (marquee.el !== el) return;
    t0 ??= now;
    const t = (now - t0) % cycle;
    // 停 → 滚到末尾 → 停 → 滚回开头
    let x;
    if (t < pause) x = 0;
    else if (t < pause + run) x = ((t - pause) / run) * dist;
    else if (t < pause * 2 + run) x = dist;
    else x = dist - ((t - pause * 2 - run) / run) * dist;
    el.scrollLeft = x;
    marquee.raf = requestAnimationFrame(step);
  };
  marquee.raf = requestAnimationFrame(step);
}

export function stopMarquee() {
  cancelAnimationFrame(marquee.raf);
  if (marquee.el) {
    marquee.el.scrollLeft = 0;
    marquee.el.classList.remove("marquee");
  }
  marquee.el = null;
}

// ---------- 侧栏宽度（桌面端可拖动） ----------

const SIDE_MIN = 200;
const SIDE_MAX = 520;

export function setSideWidth(w) {
  if (w == null) {
    document.documentElement.style.removeProperty("--side-w");
    localStorage.removeItem("aim.sideW");
    return;
  }
  const px = Math.round(Math.max(SIDE_MIN, Math.min(SIDE_MAX, w, innerWidth - 360)));
  document.documentElement.style.setProperty("--side-w", `${px}px`);
  return px;
}

{
  const saved = Number(localStorage.getItem("aim.sideW"));
  if (saved) setSideWidth(saved);
}

export function startSideResize(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const handle = e.currentTarget;
  const left = ui.sidebar.getBoundingClientRect().left;
  let last = null;
  handle.setPointerCapture(e.pointerId);
  document.body.classList.add("side-resizing");
  const move = (ev) => (last = setSideWidth(ev.clientX - left));
  const up = () => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", up);
    handle.removeEventListener("pointercancel", up);
    document.body.classList.remove("side-resizing");
    if (last) localStorage.setItem("aim.sideW", String(last));
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", up);
  handle.addEventListener("pointercancel", up);
}

export function openSide() {
  if (isStageOnly()) return requestHostSidebar();
  ui.layout.classList.add("side-open");
  nudgeStatusBar();
}

export function closeSide() {
  closeSideBottomTip();
  if (!ui.layout?.classList.contains("side-open")) return;
  ui.layout.classList.remove("side-open");
  requestAnimationFrame(() => WS.presence());
  nudgeStatusBar();
}

/**
 * iOS 26 的 PWA 会按页面顶部的颜色给状态栏上色，而且元素变了不一定重算，
 * 侧栏遮罩关掉后状态栏还是暗的。重设一遍 theme-color 逼它刷新。
 */
function nudgeStatusBar() {
  requestAnimationFrame(() => {
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      const v = meta.getAttribute("content");
      meta.setAttribute("content", "");
      meta.setAttribute("content", v);
    }
  });
}

// ---------- 侧边栏 ----------

let sidebarScheduled = false;
let sidebarRaf = 0;
let sidebarTimer = 0;
function flushSidebar() {
  sidebarScheduled = false;
  if (sidebarRaf) {
    cancelAnimationFrame(sidebarRaf);
    sidebarRaf = 0;
  }
  if (sidebarTimer) {
    clearTimeout(sidebarTimer);
    sidebarTimer = 0;
  }
  renderSidebar();
  reportDesktop();
}
export function scheduleSidebar() {
  if (sidebarScheduled) return;
  sidebarScheduled = true;
  // 被嵌在隐藏 iframe（display:none / visibility:hidden）或后台标签页时，rAF 会被浏览器挂起，
  // 导致远端会话/群组结束后无法向外壳推送最新摘要；切后台或超时未触发 rAF 时由定时器兜底刷新并上报。
  if (document.hidden || !shownHere()) {
    sidebarTimer = setTimeout(flushSidebar, 50);
  } else {
    sidebarRaf = requestAnimationFrame(flushSidebar);
    sidebarTimer = setTimeout(() => {
      if (sidebarScheduled) flushSidebar();
    }, 250);
  }
}

/**
 * 把一组会话按分叉关系排成树：父对话也在这一组里的，挂到父对话下面；其余的是根。
 * 节点 { c, kids, at }，at 是整棵子树里最近的活跃时间。根和同级都按 at 从新到旧。
 */
function forkForest(convs) {
  const byKey = new Map(convs.map((c) => [c.key, c]));
  const nodes = new Map(convs.map((c) => [c.key, { c, kids: [], at: c.activeAt }]));
  // 父链里绕回自己（数据坏了）就当根处理，免得整串都不显示
  const parentOf = (c) => {
    if (!c.forkOf || !byKey.has(c.forkOf)) return null;
    for (let p = byKey.get(c.forkOf), n = 0; p && n < 50; p = byKey.get(p.forkOf), n++) {
      if (p.key === c.key) return null;
    }
    return c.forkOf;
  };
  const roots = [];
  for (const c of convs) {
    const parent = parentOf(c);
    (parent ? nodes.get(parent).kids : roots).push(nodes.get(c.key));
  }
  const settle = (node) => {
    for (const k of node.kids) node.at = Math.max(node.at, settle(k));
    node.kids.sort((a, b) => b.at - a.at);
    return node.at;
  };
  for (const r of roots) settle(r);
  return roots.sort((a, b) => b.at - a.at);
}

/** 整棵子树里所有分叉的 key（不含自己） */
function descendantKeys(node) {
  return node.kids.flatMap((k) => [k.c.key, ...descendantKeys(k)]);
}

/** 标题后面的小三角：朝下是展开，朝右是折叠。onToggle 给了就自己响应点击（不触发整行的点击） */
function caret(folded, onToggle) {
  return h("span", {
    class: `caret${folded ? " folded" : ""}`,
    html: ICON.caret,
    role: onToggle ? "button" : null,
    title: onToggle ? (folded ? "展开分叉" : "折叠分叉") : null,
    onclick: onToggle
      ? (e) => {
          e.stopPropagation();
          onToggle();
        }
      : null,
  });
}

/**
 * 画一棵分叉树：主对话一行（标题后面带三角），分叉缩进挂在下面，左边一条竖线，最后一条拐个圆角（样式见 .fork-node）。
 * 折叠了就只留一行「N 个嵌套会话」。row(c, orphan, fold)
 */
function renderForkNode(node, row) {
  const orphan = !!node.c.forkOf && !node.parentShown;
  if (node.kids.length === 0) return row(node.c, orphan);
  const key = node.c.key;
  const folded = sideState.forkFolded.includes(key);
  const nested = descendantKeys(node);
  const toggle = () => toggleSide("forkFolded", key);
  return h(
    "div",
    { class: "fork-group" },
    row(node.c, orphan, { folded, keys: [key, ...nested], toggle }),
    h(
      "div",
      { class: "fork-children" },
      folded
        ? h("div", { class: "fork-node" }, h("button", { class: "conv-item fork-more", onclick: toggle }, h("span", { class: "title" }, `${nested.length} 个嵌套会话`)))
        : node.kids.map((k) => h("div", { class: "fork-node" }, renderForkNode({ ...k, parentShown: true }, row))),
    ),
  );
}

/** 标题放不下的行加 .clip：尾巴淡出（代替省略号）。重绘、侧栏变宽窄时重新量 */
function markClipped() {
  for (const el of ui.convList.querySelectorAll(".conv-item .title")) {
    el.classList.toggle("clip", el.scrollWidth > el.clientWidth + 1);
  }
}
let clipObserver = null;

/** 分叉出来的对话：提示里写上从哪条来的 */
function forkNote(c) {
  if (!c.forkOf) return "";
  const parent = S.convs.get(c.forkOf);
  return `\n${c.handoff ? "交接自" : "分叉自"}「${parent ? convTitle(parent) : "已删除的对话"}」`;
}

export function projectDirOf(c) {
  return c?.worktree?.projectCwd ?? c?.cwd ?? "";
}

export function convTitle(c) {
  if (!c) return "新对话";
  if (c.title) return c.title;
  if (c.channel === "feishu") return `飞书会话 ${c.key.split(":")[2]?.slice(-6) ?? ""}`;
  if (c.channel === "weixin") return "微信";
  return "新对话";
}

export function agentLabel(id) {
  return S.agents.find((a) => a.id === id)?.label ?? id;
}

/** 会话名后面的专家图标，鼠标悬停在会话行上时显示 */
function convExpertMark(c) {
  if (!c) return null;
  const expert = convExpert(c);
  return h("span", { class: "expert-mark", title: `专家：${expert.name}` }, expertIcon(expert, "expert-mark-icon"));
}

function agentShort(id) {
  return id === "claude" ? "Claude" : id === "codex" ? "Codex" : id === "workbuddy" ? "WorkBuddy" : id === "pi" ? "Pi" : id === "omp" ? "OMP" : id === "trae" ? "TRAE 企业版" : id === "agy" ? "Antigravity" : id === "dsh" ? "dsh" : id;
}

/** 侧栏状态：order 混排目录路径和渠道分组，兼容原有的顺序。 */
export const sideState = { open: [], botOpen: [], weixinOpen: [], more: [], folded: [], forkFolded: [], order: [], ...JSON.parse(localStorage.getItem("aim.side") || "{}") };

/**
 * 项目和 IM 分组共用 sideState.order，新消息不会改变分组位置。
 * 顺序存在服务端、跟着账号走（换设备也一样）；新出现的分组接在最后，
 * 接上之后名次也就定了
 */
function orderSidebarGroups(ids, { defaults = ["bots", "recent", "projects"], anchorDirs = [] } = {}) {
  const rank = new Map(sideState.order.map((d, i) => [d, i]));
  const ranked = ids.filter((d) => rank.has(d)).sort((a, b) => rank.get(a) - rank.get(b));
  const fresh = ids.filter((d) => !rank.has(d));
  const top = defaults.filter((id) => fresh.includes(id));
  const tail = fresh.filter((id) => !top.includes(id));
  // 若已有旧顺序但首次出现 "projects"：插入到首个历史目录位置或 "recent" 之后，保留用户原有 Bot/最近/IM 相对顺序
  let merged = [...ranked];
  if (top.length) {
    const firstDirRank = anchorDirs.reduce((min, d) => (rank.has(d) ? Math.min(min, rank.get(d)) : min), Infinity);
    for (const id of [...top].reverse()) {
      if (id === "projects" && merged.length) {
        let insertAt = -1;
        if (firstDirRank < Infinity) {
          insertAt = merged.findIndex((x) => (rank.get(x) ?? Infinity) > firstDirRank);
          if (insertAt < 0) insertAt = merged.length;
        } else {
          const recentIdx = merged.indexOf("recent");
          const botsIdx = merged.indexOf("bots");
          insertAt = recentIdx >= 0 ? recentIdx + 1 : botsIdx >= 0 ? botsIdx + 1 : 0;
        }
        merged.splice(insertAt, 0, id);
      } else {
        merged.unshift(id);
      }
    }
  }
  merged = [...merged, ...tail];
  if (fresh.length && orderSynced) {
    // 保留 sideState.order 里其他层级的既有条目，仅把新增 ID 合入正确位置
    const nextOrder = [...sideState.order];
    for (const id of fresh) {
      if (nextOrder.includes(id)) continue;
      if (id === "projects") {
        const idxInMerged = merged.indexOf("projects");
        const prevTop = idxInMerged > 0 ? merged[idxInMerged - 1] : null;
        const prevPos = prevTop ? nextOrder.indexOf(prevTop) : -1;
        if (prevPos >= 0) nextOrder.splice(prevPos + 1, 0, id);
        else nextOrder.unshift(id);
      } else if (top.includes(id)) {
        nextOrder.unshift(id);
      } else {
        nextOrder.push(id);
      }
    }
    sideState.order = nextOrder;
    saveSideState();
    void putDirOrder({ order: nextOrder });
  }
  return merged;
}

/** 拿到服务端存的顺序之前不往上写，免得这台设备本地的旧顺序盖掉别处排好的 */
let orderSynced = false;

function saveSideState() {
  localStorage.setItem("aim.side", JSON.stringify(sideState));
}

async function putDirOrder(body) {
  try {
    const data = await api("/api/ui/dir-order", { method: "PUT", body });
    // 追加时以服务端的为准（别的设备可能刚排过）
    if (body.append && data?.order && data.order.join("\n") !== sideState.order.join("\n")) {
      sideState.order = data.order;
      saveSideState();
      scheduleSidebar();
    }
  } catch (err) {
    toast(`保存侧栏顺序失败：${err.message}`);
  }
}

/** 飞书的排序键与绝对目录路径分开，改机器人名称不会影响位置。 */
export const botGroupId = (id) => `feishu:${id}`;

/** 当前侧栏里显示的顶层分组顺序（拖拽 / 右键菜单用） */
export let sidebarGroups = [];
/** 当前「项目」分组内显示的目录顺序（拖拽 / 右键菜单用） */
export let projectDirs = [];
/** 当前「IM」分组内显示的条目顺序（拖拽 / 右键菜单用） */
export let imItems = [];
/** 顶层分组按最近活跃的顺序（「按最近活跃重排」用） */
let groupsByActivity = [];
/** 项目目录按最近活跃的顺序（「按最近活跃重排」用） */
let projectDirsByActivity = [];
/** IM 条目按最近活跃的顺序（「按最近活跃重排」用） */
let imItemsByActivity = [];

/** 移到另一个分组前 / 后；target 为 null 时置顶。隐藏的分组仍保留在已存顺序中。 */
function movedOrder(visible, saved, id, target, after) {
  if (id === target || !visible.includes(id)) return;
  const list = visible.filter((key) => key !== id);
  const idx = target === null ? 0 : list.indexOf(target);
  if (idx < 0) return;
  list.splice(idx + (after ? 1 : 0), 0, id);
  const displayed = new Set(visible);
  return [...list, ...saved.filter((key) => !displayed.has(key))];
}

export function moveSidebarGroup(dir, target, after = false) {
  const order = movedOrder(sidebarGroups, sideState.order, dir, target, after);
  if (order) setSidebarGroupOrder(order);
}

export function moveProjectDir(dir, target, after = false) {
  const order = movedOrder(projectDirs, sideState.order, dir, target, after);
  if (order) setSidebarGroupOrder(order);
}

export function moveImItem(id, target, after = false) {
  const order = movedOrder(imItems, sideState.order, id, target, after);
  if (order) setSidebarGroupOrder(order);
}

/** 按最近活跃重排一次，之后照样固定 */
export function resetSidebarGroupOrder(scope = "all") {
  if (scope === "projects") {
    const set = new Set(projectDirsByActivity);
    setSidebarGroupOrder([...sideState.order.filter((d) => !set.has(d)), ...projectDirsByActivity]);
    return;
  }
  if (scope === "im") {
    const set = new Set(imItemsByActivity);
    setSidebarGroupOrder([...sideState.order.filter((d) => !set.has(d)), ...imItemsByActivity]);
    return;
  }
  const combined = [...groupsByActivity, ...projectDirsByActivity, ...imItemsByActivity];
  const set = new Set(combined);
  setSidebarGroupOrder([...combined, ...sideState.order.filter((d) => !set.has(d))]);
}

function setSidebarGroupOrder(order) {
  sideState.order = order;
  saveSideState();
  if (orderSynced) void putDirOrder({ order });
  renderSidebar();
}

/** 拖动过程中暂停重绘，防止被拖的元素被替换；结束后补上更新。 */
let sidebarDrag = null;
let sidebarStale = false;

function groupDragAttrs(id) {
  return sidebarDragAttrs(id, "data-group", moveSidebarGroup);
}

function projectDragAttrs(dir) {
  return sidebarDragAttrs(dir, "data-proj-dir", moveProjectDir);
}

function imDragAttrs(id) {
  return sidebarDragAttrs(id, "data-im-item", moveImItem);
}

function sidebarDragAttrs(id, attribute, move) {
  const clearDrop = () => ui.convList.querySelectorAll(".drop-before, .drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));
  const isAfter = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2;
  };
  const endDrag = () => {
    sidebarDrag = null;
    clearDrop();
    if (sidebarStale) renderSidebar();
  };
  return {
    [attribute]: id,
    draggable: "true",
    ondragstart: (e) => {
      sidebarDrag = { id, attribute };
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", id);
      e.currentTarget.classList.add("dragging");
      stopMarquee();
    },
    ondragend: (e) => {
      e.currentTarget.classList.remove("dragging");
      endDrag();
    },
    ondragover: (e) => {
      if (sidebarDrag?.attribute !== attribute) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const after = isAfter(e);
      if (!e.currentTarget.classList.contains(after ? "drop-after" : "drop-before")) {
        clearDrop();
        if (sidebarDrag.id !== id) e.currentTarget.classList.add(after ? "drop-after" : "drop-before");
      }
    },
    ondragleave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove("drop-before", "drop-after");
    },
    ondrop: (e) => {
      if (sidebarDrag?.attribute !== attribute) return;
      e.preventDefault();
      const from = sidebarDrag.id;
      const after = isAfter(e);
      sidebarDrag = null;
      clearDrop();
      if (from !== id) move(from, id, after);
      else if (sidebarStale) renderSidebar();
    },
  };
}

let botItemOrder = [];
let visibleBotItems = [];
let botOrderSave = Promise.resolve();
let pendingBotOrders = 0;

function moveBotItem(from, target, after) {
  const order = movedOrder(visibleBotItems, botItemOrder, from, target, after);
  if (!order) return;
  botItemOrder = order;
  pendingBotOrders++;
  // 连续拖动时按操作顺序写入，重连期间也保留尚未保存的顺序。
  botOrderSave = botOrderSave.then(async () => {
    try {
      await api("/api/ui/bot-item-order", { method: "PUT", body: { order } });
    } catch (err) {
      toast(`保存 Bot 和群组顺序失败：${err.message}`);
    } finally {
      pendingBotOrders--;
    }
  });
  renderSidebar();
}

export function sidebarMoveMenu(id, mode = false) {
  const isBotItem = mode === true || mode === "bot";
  const isProjectDir = mode === "project";
  const isImItem = mode === "im";
  const list = isBotItem ? visibleBotItems : isProjectDir ? projectDirs : isImItem ? imItems : sidebarGroups;
  const move = isBotItem ? moveBotItem : isProjectDir ? moveProjectDir : isImItem ? moveImItem : moveSidebarGroup;
  const index = list.indexOf(id);
  if (index < 0) return [];
  return [
    ...(index > 0 ? [{ label: "置顶", onclick: () => move(id, null) }, { label: "上移", onclick: () => move(id, list[index - 1]) }] : []),
    ...(index < list.length - 1 ? [{ label: "下移", onclick: () => move(id, list[index + 1], true) }] : []),
  ];
}

function renderBotItems(items) {
  visibleBotItems = [...new Set([...botItemOrder, ...items.keys()])].filter((id) => items.has(id));
  return visibleBotItems.map((id) => h("div", sidebarDragAttrs(id, "data-bot-item", moveBotItem), items.get(id)));
}

function toggleSide(list, id) {
  const set = new Set(sideState[list]);
  set.has(id) ? set.delete(id) : set.add(id);
  sideState[list] = [...set];
  localStorage.setItem("aim.side", JSON.stringify(sideState));
  renderSidebar();
}

let autoOpenedFor = null;
const RECENT_LIMIT = 5;
const PROJECT_LIMIT = 5;
/** 「展开显示」一次多显示几条 */
const MORE_STEP = 10;

// ---------- 分页（服务端见 channels/web/conv-pages.ts） ----------
// 打开页面只拿「最近」的前 5 条会话、展开着的目录各自的前 5 棵分叉树，
// 正在跑的、等你处理的、每个飞书机器人最近的一条也都在；点「展开显示」多显示 10 条，本地不够再按页拉。
// 新出现的、变活跃的会话经 WebSocket 的 conv 消息补进 S.convs。
// next：下一页的游标；null = 没有更多了；undefined = 这个目录还没拉过。

/** full：老版本服务端一次给了全部，不用再拉 */
const pages = { recent: { show: RECENT_LIMIT, next: null, loading: false }, dirs: new Map(), bots: new Map(), weixin: new Map(), dirAt: new Map(), full: false, revision: 0 };

/** 项目删除后清掉分页目录、折叠和排序缓存，其他设备也通过 WebSocket 调用。 */
export function forgetProject(dir, keys) {
  const within = (value) => value === dir || value?.startsWith(`${dir}/`) || value?.startsWith(`${dir}\\`);
  const removed = new Set(keys);
  pages.revision++;
  for (const key of pages.dirAt.keys()) if (within(key)) pages.dirAt.delete(key);
  for (const key of pages.dirs.keys()) if (within(key)) pages.dirs.delete(key);
  for (const list of ["open", "more", "folded", "order"]) sideState[list] = sideState[list].filter((value) => !within(value));
  sideState.forkFolded = sideState.forkFolded.filter((key) => !removed.has(key));
  saveSideState();
  for (const key of removed) {
    discardConversationDraft(key);
    const c = S.convs.get(key);
    if (c) c.hidden = true;
  }
  const resetDraft = within(S.draftCwd);
  if (resetDraft) {
    S.draftCwd = null;
  }
  if (removed.has(S.current) || (!S.current && resetDraft)) {
    S.loadToken++;
    newDraft();
  } else renderSidebar();
  reportDesktop();
}

function dirState(dir) {
  let st = pages.dirs.get(dir);
  if (!st) pages.dirs.set(dir, (st = { show: PROJECT_LIMIT, next: pages.full ? null : undefined, loading: false }));
  return st;
}

function botState(id) {
  let st = pages.bots.get(id);
  if (!st) pages.bots.set(id, (st = { show: PROJECT_LIMIT, next: pages.full ? null : undefined, loading: false }));
  return st;
}

function weixinState(id) {
  let st = pages.weixin.get(id);
  if (!st) pages.weixin.set(id, (st = { show: PROJECT_LIMIT, next: pages.full ? null : undefined, loading: false }));
  return st;
}

/** /api/bootstrap 的参数：按现在显示了多少条要（重连后整份换掉时，已经展开的不会缩回去） */
export function bootstrapQuery() {
  const q = new URLSearchParams({ recent: String(pages.recent.show), open: JSON.stringify(sideState.open.map((d) => [d, dirState(d).show])) });
  // 正开着的会话；刚打开页面时是地址里带的那条（可能在后面几页）
  // 其他机台的通知只由目标机台解析，不能把它的会话 key 带到入口的请求里。
  const srv = new URLSearchParams(location.search).get("srv");
  const current = S.current ?? (srv && srv !== HOME ? "" : decodeURIComponent(contentHash().slice(1)));
  if (current) q.set("current", current);
  return `?${q}`;
}

export function applyBootstrap(data) {
  for (const [key, at] of Object.entries(data.resultReads ?? {})) {
    S.resultReads.set(key, Math.max(at, S.resultReads.get(key) ?? 0));
  }
  S.sidebarNav = data.sidebarNav ?? null;
  S.taskTimeZone = data.taskTimeZone ?? null;
  S.defaultPermission = data.defaultPermission ?? null;
  S.personalBots = data.personalBots ?? [];
  S.botChannels = data.botChannels ?? [];
  if (!pendingBotOrders) botItemOrder = data.botItemOrder ?? [];
  S.convs = new Map(data.conversations.map((c) => [c.key, c]));
  pages.full = !data.sidebar;
  // bootstrap 只带 IM 分组最近/当前的一条；展开的列表需要重新补齐。
  for (const st of [...pages.bots.values(), ...pages.weixin.values()]) {
    st.next = pages.full ? null : undefined;
    st.failed = false;
  }
  pages.recent.next = data.sidebar?.recent.next ?? null;
  pages.dirAt = new Map((data.sidebar?.dirs ?? []).map((d) => [d.dir, d.at]));
  const fetched = new Map((data.sidebar?.dirs ?? []).filter((d) => "next" in d).map((d) => [d.dir, d.next]));
  for (const [dir, st] of pages.dirs) {
    // 这次要了的（展开着的）目录用新游标；没要的下次展开时重新拉
    st.next = pages.full ? null : sideState.open.includes(dir) ? (fetched.get(dir) ?? null) : undefined;
  }
  for (const [dir, next] of fetched) dirState(dir).next = next;
  // 老版本服务端没有这个字段：顺序只存在本地
  if ("dirOrder" in data) {
    if (data.dirOrder) {
      sideState.order = data.dirOrder;
      saveSideState();
    } else if (sideState.order.length) {
      // 以前只存在这台设备上的顺序，第一次搬到服务端
      void putDirOrder({ order: sideState.order });
    }
    orderSynced = true;
  }
}

/** 拉下一页，合进 S.convs。失败了不自动重试（否则每次重绘都去拉），点「展开显示」再试 */
async function fetchPage(st, params) {
  if (st.loading) return;
  st.loading = true;
  st.failed = false;
  const revision = pages.revision;
  try {
    const q = new URLSearchParams(params);
    if (st.next) {
      q.set("at", String(st.next.at));
      q.set("key", st.next.key);
    }
    const data = await api(`/api/conversations/page?${q}`);
    if (revision !== pages.revision) return;
    for (const c of data.conversations) S.convs.set(c.key, c);
    st.next = data.next;
  } catch (err) {
    st.failed = true;
    toast(`会话列表加载失败：${err.message}`);
  } finally {
    st.loading = false;
    scheduleSidebar();
  }
}

/**
 * 只显示连续拉到的那一段：比下一页游标还旧的（正在跑的、地址里带的老会话先拉来了），
 * 中间还隔着没拉的，先不显示，免得顺序看着跳
 */
const loadedPrefix = (st, list) => (st.next ? list.filter((x) => x.at >= st.next.at) : list);

/** 「展开显示」「收起」：count 是能显示的条数，limit 是默认显示几条 */
function moreButton(st, count, limit, load) {
  if (st.loading) return h("button", { class: "conv-more", disabled: true }, "加载中…");
  if (count > st.show || st.next) {
    return h(
      "button",
      {
        class: "conv-more",
        onclick: () => {
          st.show += MORE_STEP;
          if (count < st.show && st.next) void load(Math.max(MORE_STEP, st.show - count));
          renderSidebar();
        },
      },
      "展开显示",
    );
  }
  if (st.show > limit) return h("button", { class: "conv-more", onclick: () => ((st.show = limit), renderSidebar()) }, "收起");
  return null;
}

/** 构造本机规范化摘要（供外壳「全部」融合模式与被嵌 Guest 实时上报复用） */
export function buildLocalSummary() {
  const dirAt = new Map(pages.dirAt);
  for (const c of S.convs.values()) {
    if (!c.hidden && c.channel === "web" && !c.botId) {
      const dir = projectDirOf(c);
      if (dir) dirAt.set(dir, Math.max(dirAt.get(dir) ?? 0, c.activeAt ?? 0));
    }
  }
  const dirs = [...dirAt.entries()].map(([dir, at]) => ({ dir, at }));
  const resultReads = {};
  for (const [k, v] of S.resultReads) resultReads[k] = v;
  let activeTarget = null;
  if (ui.settings) {
    activeTarget = { kind: "view", view: "settings" };
  } else if (S.view === "channel") {
    const ch = currentChannelSummary();
    if (ch?.id) activeTarget = { kind: "channel", channelId: ch.id, topicId: currentChannelTopicId() };
  } else if (S.view) {
    activeTarget = { kind: "view", view: S.view };
  } else if (S.current) {
    activeTarget = { kind: "conv", key: S.current };
  }
  return {
    user: S.user,
    workspaceRoot: S.workspaceRoot,
    agents: S.agents,
    experts: S.experts,
    conversations: [...S.convs.values()].filter((c) => !c.hidden),
    dirs,
    personalBots: S.personalBots ?? [],
    botChannels: S.botChannels ?? [],
    bots: S.bots ?? [],
    pending: [...S.pending.values()].filter((i) => !i.settled),
    resultReads,
    quotaEnabled: S.quotaEnabled,
    remote: S.remote ?? null,
    activeTarget,
  };
}

/** 待处理的授权 / 提问和正在跑的会话，报给桌面端显示在菜单栏里 */
export function reportDesktop() {
  const open = [...S.pending.values()].filter((i) => !i.settled);
  const convBusy = [...S.convs.values()].filter((c) => c.busy).length;
  const chBusy = (S.botChannels ?? []).filter((c) => c.busy).length;
  const busy = Math.max(convBusy, chBusy);
  // 多服务器：左上角切换列表里这台的角标 + Guest 实时同步摘要
  reportShellState(open.length, busy);
  reportShellSummary(buildLocalSummary());
  if (!desktop) return;
  const pending = open.map((i) => ({ id: i.id, key: i.convKey, title: i.spec.title, conv: convTitle(S.convs.get(i.convKey)) }));
  desktop.setState({ pending, busy });
}

export function renderSidebar() {
  if (!ui.convList) return;
  // 会话切换、重连快照和实时授权都在这里汇合，拖动侧栏时也要及时撤掉已处理的卡片。
  ui.approvalTray?.sync();
  if (ui.topbar?.querySelector(".session-tabs")) {
    if (S.view === "channel") channelSessionTabs();
    else botSessionTabs();
  }
  if (sidebarDrag || isFederatedDragging()) {
    sidebarStale = true;
    return;
  }
  sidebarStale = false;
  syncSidebarNav();
  reportShellSummary(buildLocalSummary());
  if (isAllMode()) {
    const { nodes, totalPending } = renderFederatedSidebar({
      localSummary: buildLocalSummary(),
      closeSide,
      openLocalConv: async (key) => {
        if (ui.settings && !(await ui.settings.close())) return;
        if (key !== S.current || S.view) void openConversation(key);
        else if (S.view === "remote") leaveRemote();
      },
      openLocalChannel: async (channelId, topicId = null) => {
        if (ui.settings && !(await ui.settings.close())) return;
        void openChannel(channelId, topicId);
      },
      newLocalDraft: async (dir) => {
        if (ui.settings && !(await ui.settings.close())) return;
        const latest = [...S.convs.values()]
          .filter((c) => !c.hidden && c.channel === "web" && !c.botId && projectDirOf(c) === dir)
          .sort((a, b) => b.activeAt - a.activeAt)[0];
        if (latest) setDraftExpert(latest.expert?.id ?? latest.agent);
        newDraft({ cwd: dir });
      },
      loadLocalDir: (dir, limit) => {
        const st = dirState(dir);
        if (st.next !== null && !st.loading) return fetchPage(st, { scope: "dir", dir, limit: String(limit) });
      },
      loadLocalIm: async (channel, id, limit) => {
        const st = channel === "feishu" ? botState(id) : weixinState(id);
        if (st.next !== null && !st.loading) {
          const params = channel === "feishu" ? { scope: "bot", bot: id, limit: String(limit) } : { scope: "weixin", user: id, limit: String(limit) };
          await fetchPage(st, params);
        }
        return [...S.convs.values()]
          .filter((c) => !c.hidden && c.channel === channel && c.channelId === id)
          .sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));
      },
      rerender: () => renderSidebar(),
    });
    paintList(nodes, totalPending);
    return;
  }
  const askKeys = new Set([...S.pending.values()].filter((i) => !i.settled).map((i) => i.convKey));
  const visible = [...S.convs.values()].filter((c) => !c.hidden).sort((a, b) => b.activeAt - a.activeAt);
  const cur = S.current ? S.convs.get(S.current) : null;
  const status = (keys, conversation, aggregateUnread = false) => {
    if (keys.some((k) => askKeys.has(k))) return h("span", { class: "dot ask", title: "等你处理" });
    if (keys.some((k) => S.convs.get(k)?.busy)) return h("span", { class: "conv-spin", title: "进行中" });
    const unread = (k) => S.convs.get(k)?.resultAt > (S.resultReads.get(k) ?? 0);
    if (aggregateUnread ? keys.some(unread) : conversation && unread(conversation.key)) {
      return h("span", { class: "dot unread", role: "img", "aria-label": "有未读回复", title: "有未读回复" });
    }
    return null;
  };
  const open = async (key) => {
    if (ui.settings && !(await ui.settings.close())) return;
    closeSide();
    if (key !== S.current) void openConversation(key);
    // 在远程控制页上点进来之前那条对话：对话没动过，退出远程控制就露出来了
    else if (S.view === "remote") leaveRemote();
  };
  // 一行会话。orphan：是分叉出来的、但父对话不在这一组里（删了 / 在别的目录），没有连线可画，用图标标一下。
  // fold：有分叉的主对话，标题后面挂三角；折叠着时分叉的状态也显示在这一行
  const convRow = (c, cls, detail, orphan, fold) => {
    const active = c.key === S.current && !S.view && !ui.settings;
    const title = `${convTitle(c)}${forkNote(c)}${c.worktree ? `\n隔离工作树：${c.worktree.branch}` : ""}\n${detail}\n双击重命名，右键更多操作`;
    const draft = draftIndicator(conversationDraftKey(c.key), active, title);
    return h(
      "button",
      {
        class: `conv-item${cls}${active ? " active" : ""}`,
        "data-key": c.key,
        title: draft.title,
        onclick: () => open(c.key),
      },
      orphan ? h("span", { class: "brand-icon lead fork-mark", html: ICON.fork }) : null,
      c.worktree && !orphan ? h("span", { class: "brand-icon lead wt-mark", title: `隔离工作树：${c.worktree.branch}`, html: ICON.fork }) : null,
      h("span", { class: "title" }, convTitle(c)),
      fold ? caret(fold.folded, fold.toggle) : null,
      draft.pill,
      convExpertMark(c),
      c.taskId || c.tasks?.length ? h("span", { class: "brand-icon task-mark", title: "定时任务的对话", html: ICON.clock }) : null,
      status(fold?.folded ? fold.keys : [c.key], c),
    );
  };

  // 切到 IM 会话时若 IM 分组处于收起态，自动展开一次（之后仍可手动收起）。
  if ((cur?.channel === "feishu" || cur?.channel === "weixin") && cur.key !== autoOpenedFor) {
    autoOpenedFor = cur.key;
    const idx = sideState.folded.indexOf("im");
    if (idx >= 0) {
      sideState.folded.splice(idx, 1);
      saveSideState();
    }
  }
  const openImEntry = async (channel, channelId, name, convs) => {
    const picked = pickImEntryConv(convs, { askKeys, currentKey: S.current });
    if (picked) {
      await open(picked.key);
      return;
    }
    try {
      const q = channel === "feishu"
        ? new URLSearchParams({ scope: "bot", bot: channelId, limit: "1" })
        : new URLSearchParams({ scope: "weixin", user: channelId, limit: "1" });
      const data = await api(`/api/conversations/page?${q}`);
      for (const c of data.conversations ?? []) S.convs.set(c.key, c);
      const fetched = pickImEntryConv(data.conversations ?? [], { askKeys, currentKey: S.current });
      if (fetched) {
        await open(fetched.key);
      } else {
        toast(`「${name}」还没有会话`);
      }
    } catch (err) {
      toast(`加载会话失败：${err.message}`);
    }
  };
  const imEntryRow = ({ id, channel, channelId, name, convs, attrs = {} }) => {
    const label = channel === "feishu" ? "飞书" : "微信";
    const active = !S.view && !ui.settings && cur?.channel === channel && cur?.channelId === channelId;
    const entry = pickImEntryConv(convs, { askKeys, currentKey: S.current });
    const rowStatus = status(convs.map((c) => c.key), entry, true);
    return h(
      "div",
      { class: "proj-row bot-row", ...attrs, ...imDragAttrs(id) },
      h(
        "button",
        {
          class: `conv-item sub im-item${active ? " active" : ""}`,
          "data-key": entry?.key ?? null,
          title: `${label} · ${name}\n点击直接打开会话，拖动可调整顺序，右键更多操作`,
          onclick: () => void openImEntry(channel, channelId, name, convs),
        },
        h("span", { class: "title" }, name),
        rowStatus,
      ),
      h(
        "span",
        {
          class: "bot-channel",
          title: label,
          "aria-hidden": "true",
        },
        h("span", { class: `brand-icon channel-mark ${channel}-mark`, html: ICON[channel] }),
      ),
    );
  };
  const imEntries = [];
  for (const bot of S.bots) {
    const convs = visible.filter((c) => c.channel === "feishu" && c.channelId === bot.id);
    if (bot.enabled === false && convs.length === 0) continue;
    imEntries.push({
      id: botGroupId(bot.id),
      channel: "feishu",
      channelId: bot.id,
      name: bot.name,
      convs,
      at: convs[0]?.activeAt ?? 0,
      attrs: { "data-bot": bot.id },
    });
  }
  const weixinGroups = new Map();
  for (const c of visible.filter((c) => c.channel === "weixin")) {
    if (!weixinGroups.has(c.channelId)) weixinGroups.set(c.channelId, []);
    weixinGroups.get(c.channelId).push(c);
  }
  for (const [user, convs] of weixinGroups) {
    imEntries.push({
      id: `weixin:weixin:${user}`,
      channel: "weixin",
      channelId: user,
      name: "微信",
      convs,
      at: convs[0].activeAt,
    });
  }

  // 「最近」逐条按活跃时间排序，分叉也独立占一条；项目中仍按分叉树展示。Bot 会话归入「Bot」分组。
  const webConvs = visible.filter((c) => c.channel === "web" && !c.botId).sort((a, b) => b.activeAt - a.activeAt || (a.key < b.key ? 1 : -1));
  const recentExpanded = !sideState.folded.includes("recent");
  const recentRows = [h("div", { class: "proj-row recent-row", ...groupDragAttrs("recent") },
    h("button", {
      class: "conv-item proj", title: "最近\n拖动可调整顺序，右键更多操作",
      "aria-expanded": String(recentExpanded), onclick: () => toggleSide("folded", "recent"),
    }, h("span", { class: "title" }, "最近"), caret(!recentExpanded), recentExpanded ? null : status(webConvs.map((c) => c.key))),
  )];
  if (recentExpanded) {
    const st = pages.recent;
    const list = st.next ? webConvs.filter((c) => c.activeAt > st.next.at || (c.activeAt === st.next.at && c.key >= st.next.key)) : webConvs;
    const load = (limit) => fetchPage(st, { scope: "recent", limit: String(limit) });
    for (const c of list.slice(0, st.show)) recentRows.push(convRow(c, " sub recent", `${agentLabel(c.agent)} · ${c.cwd}`, !!c.forkOf));
    if (!list.length && !st.loading) recentRows.push(h("div", { class: "conv-empty sub" }, "还没有会话"));
    const btn = moreButton(st, list.length, RECENT_LIMIT, load);
    if (btn) recentRows.push(h("div", { class: "sub-more recent-more" }, btn));
  }

  // ---- Web 会话按所属项目目录分组（隔离工作树归入原项目目录），目录按用户排的顺序（见 orderSidebarGroups） ----
  const byDir = new Map();
  for (const c of webConvs) {
    const dir = projectDirOf(c);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(c);
  }
  // 切到某个会话时，把它所在的目录展开一次（之后用户可以自己收起）
  if (cur?.channel === "web" && cur.key !== autoOpenedFor) {
    autoOpenedFor = cur.key;
    const curDir = projectDirOf(cur);
    if (!sideState.open.includes(curDir)) {
      sideState.open.push(curDir);
      localStorage.setItem("aim.side", JSON.stringify(sideState));
    }
  }
  // 目录行要全部显示：服务端给了每个目录最近的活跃时间，加上本地已有的（刚建的、刚变活跃的）
  const dirAt = new Map(pages.dirAt);
  for (const [dir, convs] of byDir) dirAt.set(dir, Math.max(dirAt.get(dir) ?? 0, convs[0].activeAt));
  const dirsByActivity = [...dirAt.keys()].sort((a, b) => dirAt.get(b) - dirAt.get(a));
  projectDirsByActivity = dirsByActivity;
  projectDirs = dirsByActivity.length ? orderSidebarGroups(dirsByActivity, { defaults: [] }) : [];

  const imById = new Map(imEntries.map((item) => [item.id, item]));
  const imSortedIds = [...imEntries].sort((a, b) => b.at - a.at).map((item) => item.id);
  imItemsByActivity = imSortedIds;
  imItems = imSortedIds.length ? orderSidebarGroups(imSortedIds, { defaults: [] }) : [];

  const groupRows = new Map();
  groupRows.set("recent", recentRows);
  if (imItems.length) {
    const imExpanded = !sideState.folded.includes("im");
    const allImKeys = imEntries.flatMap((item) => item.convs.map((c) => c.key));
    const imSectionRows = [
      h(
        "div",
        { class: "proj-row im-group-row", ...groupDragAttrs("im") },
        h(
          "button",
          {
            class: "conv-item proj",
            title: "IM\n拖动可调整顺序，右键更多操作",
            "aria-expanded": String(imExpanded),
            onclick: () => toggleSide("folded", "im"),
          },
          h("span", { class: "title" }, "IM"),
          caret(!imExpanded),
          imExpanded ? null : status(allImKeys, null, true),
        ),
      ),
    ];
    if (imExpanded) {
      for (const id of imItems) {
        const item = imById.get(id);
        if (item) imSectionRows.push(imEntryRow(item));
      }
    }
    groupRows.set("im", imSectionRows);
  }
  groupsByActivity = ["bots", "recent", ...(dirsByActivity.length ? ["projects"] : []), ...(imItems.length ? ["im"] : [])];
  sidebarGroups = orderSidebarGroups(groupsByActivity, { anchorDirs: dirsByActivity });
  if (projectDirs.length) {
    const projectsExpanded = !sideState.folded.includes("projects");
    const projectSectionRows = [
      h(
        "div",
        { class: "proj-row projects-row", ...groupDragAttrs("projects") },
        h(
          "button",
          {
            class: "conv-item proj",
            title: "项目\n拖动可调整顺序，右键更多操作",
            "aria-expanded": String(projectsExpanded),
            onclick: () => toggleSide("folded", "projects"),
          },
          h("span", { class: "title" }, "项目"),
          caret(!projectsExpanded),
          projectsExpanded ? null : status(webConvs.map((c) => c.key)),
        ),
      ),
    ];
    if (projectsExpanded) {
      for (const dir of projectDirs) {
        const convs = byDir.get(dir) ?? [];
        const expanded = sideState.open.includes(dir);
        const rows = [];
        rows.push(
          h(
            "div",
            { class: "proj-row", "data-dir": dir, ...projectDragAttrs(dir) },
            h(
              "button",
              { class: "conv-item proj", title: `${dir}\n拖动可调整顺序，右键更多操作`, "aria-expanded": String(expanded), onclick: () => toggleSide("open", dir) },
              h("span", { class: "brand-icon proj-folder", "aria-hidden": "true", html: expanded ? ICON.folderOpen : ICON.folder }),
              h("span", { class: "title" }, baseName(dir)),
              expanded ? null : status(convs.map((c) => c.key)),
            ),
            h(
              "button",
              {
                class: "proj-new",
                title: `在 ${baseName(dir)} 中开新对话`,
                onclick: async (e) => {
                  const button = e.currentTarget;
                  if (ui.settings && !(await ui.settings.close())) return;
                  button.disabled = true;
                  try {
                    let latest = convs[0];
                    // 收起的项目可能只加载了旧会话，先补齐最近一棵树，再按会话活跃时间选。
                    if (!pages.full && (!latest || latest.activeAt < (pages.dirAt.get(dir) ?? 0))) {
                      const q = new URLSearchParams({ scope: "dir", dir, limit: "1" });
                      const data = await api(`/api/conversations/page?${q}`);
                      for (const c of data.conversations) S.convs.set(c.key, c);
                      latest = [...S.convs.values()]
                        .filter((c) => !c.hidden && c.channel === "web" && !c.botId && projectDirOf(c) === dir)
                        .sort((a, b) => b.activeAt - a.activeAt)[0];
                    }
                    if (latest) setDraftExpert(latest.expert?.id ?? latest.agent);
                    newDraft({ cwd: dir });
                    closeSide();
                  } catch (err) {
                    toast(`新对话创建失败：${err.message}`);
                  } finally {
                    button.disabled = false;
                  }
                },
              },
              icon("plus"),
            ),
          ),
        );
        if (expanded) {
          // 刚展开、还没拉过这个目录：去拉第一页（本地可能已经有几条正在跑的，先显示着）
          const st = dirState(dir);
          const load = (limit) => fetchPage(st, { scope: "dir", dir, limit: String(limit) });
          if (st.next === undefined && !st.loading && !st.failed) void load(st.show);
          // 「展开显示」按主对话算条数，分叉跟着主对话一起出现
          const forest = loadedPrefix(st, forkForest(convs));
          for (const node of forest.slice(0, st.show)) {
            rows.push(renderForkNode(node, (c, orphan, fold) => convRow(c, " sub", agentLabel(c.agent), orphan, fold)));
          }
          const btn = moreButton(st, forest.length, PROJECT_LIMIT, load);
          if (btn) rows.push(h("div", { class: "sub-more" }, btn));
          for (const child of rows.slice(1)) child.classList.add("proj-child");
        }
        projectSectionRows.push(...rows);
      }
    }
    groupRows.set("projects", projectSectionRows);
  }
  groupRows.set("bots", renderBotSidebarSection({
    groupAttrs: groupDragAttrs("bots"),
    renderItems: renderBotItems,
    status,
    channelItems: renderChannelSidebarItems,
    channelStatus: renderChannelFoldedStatus(),
    onCreateChannel: openCreateChannelModal,
  }));
  const nodes = sidebarGroups.flatMap((id) => groupRows.get(id) ?? []);
  paintList(nodes, askKeys.size);
}

/** 把一组节点画进会话列表 */
function paintList(nodes, asks) {
  // 重绘会换掉 DOM：如果鼠标正停在某个标题上，重绘后接着滚
  const hovered = marquee.el ? marquee.el.textContent : null;
  stopMarquee();
  fill(ui.convList, ...nodes);
  markClipped();
  if (!clipObserver) {
    clipObserver = new ResizeObserver(() => markClipped());
  }
  clipObserver.disconnect();
  clipObserver.observe(ui.convList);
  // hover 显示专家图标时，标题的可用宽度也会变化
  for (const el of ui.convList.querySelectorAll(".conv-item .title")) clipObserver.observe(el);
  if (hovered) {
    requestAnimationFrame(() => {
      const el = ui.convList.querySelector(".conv-item:hover .title");
      if (el?.textContent === hovered) startMarquee(el);
    });
  }
  document.title = asks ? `(${asks}) 待处理 · Agent Loft` : "Agent Loft";
}
