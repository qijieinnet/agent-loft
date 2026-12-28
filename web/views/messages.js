import { fill, h, icon, isTouch, starsLoader, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { NEW_DRAFT, conversationDraftKey } from "../lib/drafts.js";
import { serverNow, setServerTime } from "../lib/time.js";
import { copyText, patchMarkdown, renderMarkdown } from "../lib/markdown.js";
import { unmountDiagrams } from "../lib/diagrams.js";
import { unmountOpenUI } from "../lib/openui.js";
import { S, setContentHash, ui } from "../state.js";
import { activeStageServer, isAllMode, isStageOnly, SH, switchNewChatServer } from "../lib/shell.js";
import { WS } from "../lib/ws.js";
import { agentLabel, convTitle, projectDirOf, renderSidebar } from "./sidebar.js";
import { baseName, composerModelLabel, currentCwd, modelName, renderContext, renderTopbar, updateCtxVisibility, usableAgents } from "./topbar.js";
import { insertCard, isBatchableApproval, renderBatchApproval, renderInteraction, upsertInteraction } from "./interaction.js";
import { parseQuote } from "../lib/quote.js";
import { quoteInComposer, replaceComposerUploads, sendTextMessage, setBusy, switchComposerDraft, updateSendBtn } from "./composer.js";
import { openQuickAsk } from "./quick-ask.js";
import { renderScheduled } from "./schedule.js";
import { changeCwd, doAction, forkConversation } from "./conv-actions.js";
import { earlierMessagesButton, watchEarlierMessages } from "./history-paging.js";
import { scheduleNav } from "./msg-nav.js";
import { linkReplyFiles } from "./file-preview.js";
import { setTodos } from "./todos.js";
import { expertIcon, findExpert, setDraftExpert } from "./experts.js";
import { preloadCommands } from "./slash.js";
import { renderReplyActions } from "./reply-actions.js";
import { confirmDialog } from "../lib/overlay.js";
import {
  clampUserBubbles,
  openLightbox,
  placeChildren,
  renderAttachmentList,
  syncStepsView,
  syncThinkingView,
} from "./chat-primitives.js";
import { bindScrollFollow, createDetailsScrollGuard } from "./scroll-follow.js";

export { openLightbox };

// ---------- 打开会话 ----------

let historyLoadedKey = null;

/** 闲置提示只属于当前页面，不写进 Agent 历史；其他页面续期或发消息时同步撤下。 */
export function renderIdleNotice(info = S.convs.get(S.current)) {
  if (!info || info.key !== S.current || historyLoadedKey !== S.current) return;
  const existing = ui.msgInner.querySelector(".idle-session-notice");
  if (!info.idleExpired) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const button = h("button", {
    type: "button",
    class: "idle-session-continue",
    onclick: async () => {
      button.disabled = true;
      try {
        const next = await api(`/api/conversations/${encodeURIComponent(info.key)}/continue`, {
          method: "POST", body: { agent: info.agent, sessionId: info.sessionId },
        });
        S.convs.set(info.key, next);
        renderIdleNotice(next);
        renderSidebar();
        toast("已继续当前会话");
      } catch (err) {
        toast(err.message);
      } finally {
        button.disabled = false;
      }
    },
  }, "继续当前会话");
  ui.msgInner.append(h("div", { class: "notice idle-session-notice" },
    "当前会话闲置太久，直接发送消息将开启新会话，也可以", button,
  ));
}

/** 从定时任务页、远程控制回到对话：把输入框放回来 */
function leaveTasksView() {
  if (!S.view) return;
  S.view = null;
  ui.main.classList.remove("tasks-view");
  // 远程控制页藏起来，连接留着（views/remote.js）
  document.dispatchEvent(new Event("aim:leave-view"));
}

/** 后台/内部派生的 Bot 会话角色（侧栏不可见，绝不作为默认打开的最后会话） */
const INTERNAL_BOT_ROLES = new Set(["delegation", "analysis", "channel"]);

function visibleBotConvKeys() {
  const keys = new Set();
  for (const pb of S.personalBots ?? []) {
    if (pb.archivedAt) continue;
    if (pb.mainConvKey) keys.add(pb.mainConvKey);
    if (pb.sharedConvKey) keys.add(pb.sharedConvKey);
    if (pb.dmConvKey) keys.add(pb.dmConvKey);
    for (const t of pb.threads ?? []) keys.add(t.key);
  }
  return keys;
}

/** 是否是用户侧栏可见的常规会话（含普通 Web/IM 会话和未归档 Bot 主聊/共享/私聊；排除协助、分析、群组底层及已归档 Bot） */
export function isUserFacingConversation(c, botKeys = visibleBotConvKeys()) {
  if (!c || c.hidden || c.botThreadArchivedAt) return false;
  if (c.botId) {
    if (INTERNAL_BOT_ROLES.has(c.botRole)) return false;
    return botKeys.has(c.key);
  }
  return true;
}

export function latestConversation(channel) {
  const botKeys = visibleBotConvKeys();
  return [...S.convs.values()]
    .filter((c) => isUserFacingConversation(c, botKeys) && (!channel || c.channel === channel))
    .sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0))[0];
}

/** 首页优先打开最近活跃的运行中会话或群组；都空闲时按最近活跃时间选。 */
export function latestLandingTarget() {
  let latest = null;
  let running = null;
  function consider(target, busy) {
    if (!latest || target.activeAt > latest.activeAt) latest = target;
    if (busy && (!running || target.activeAt > running.activeAt)) running = target;
  }
  const botKeys = visibleBotConvKeys();
  for (const conv of S.convs.values()) {
    if (isUserFacingConversation(conv, botKeys)) {
      consider({ kind: "conv", key: conv.key, activeAt: conv.activeAt ?? 0 }, conv.busy);
    }
  }
  for (const ch of S.botChannels ?? []) {
    if (ch.archivedAt) continue;
    const topics = Array.isArray(ch.topics) ? ch.topics.filter((t) => t && !t.archivedAt) : [];
    const mainMsgAt = Math.max(ch.mainState?.lastMessageAt ?? 0, ch.lastMessage?.createdAt ?? 0);
    const mainAt = topics.length
      ? (mainMsgAt || ch.createdAt || ch.updatedAt || 0)
      : Math.max(mainMsgAt, ch.updatedAt ?? 0, ch.createdAt ?? 0);
    const mainBusy = ch.mainState ? !!ch.mainState.busy : !!ch.busy;
    consider({ kind: "channel", id: ch.id, topicId: null, activeAt: mainAt }, mainBusy);
    for (const t of topics) {
      const tAt = Math.max(t.lastMessageAt ?? 0, t.updatedAt ?? 0, t.createdAt ?? 0);
      consider({ kind: "channel", id: ch.id, topicId: t.id, activeAt: tAt }, !!t.busy);
    }
  }
  return running ?? latest;
}

export function newDraft({ inheritLatest = false, cwd = null } = {}) {
  historyLoadedKey = null;
  S.displayedResult = null;
  S.draftFastModel = null;
  S.draftCwd = cwd;
  S.draftWorktree = false;
  S.draftWorktreeBranch = "";
  S.draftWorktreeBase = "";
  if (inheritLatest) {
    const latest = latestConversation();
    if (latest) {
      S.draftCwd = projectDirOf(latest) || null;
      setDraftExpert(latest.expert?.id ?? latest.agent);
    }
  }
  leaveTasksView();
  if (S.current) WS.raw({ t: "unsub", key: S.current });
  S.current = null;
  S.items = [];
  clearTurnState();
  S.pinNext = false;
  ui.pinEl = null;
  ui.follow = true;
  setTodos(null);
  setBusy(false);
  renderScheduled();
  setContentHash("#new");
  WS.presence();
  renderTopbar();
  renderEmpty();
  switchComposerDraft(NEW_DRAFT);
  renderSidebar();
  scheduleNav();
  if (!isTouch) ui.input?.focus();
  preloadCommands();
}

export function renderEmpty() {
  const enabled = usableAgents();
  const cwd = currentCwd();
  const expert = findExpert(S.draftExpert);
  // 自定义专家：有欢迎语就用它；只能联网的专家不碰目录，不问「在哪个目录里」
  const custom = expert && !expert.builtin;
  const dirTitle = h(
    "h2",
    {},
    "你想让我们在 ",
    h("button", { class: "hero-dir", title: `${cwd}\n点击切换工作目录`, onclick: () => changeCwd() }, baseName(cwd) || "工作区"),
    " 中构建什么？",
  );
  const fillPrompt = (text) => {
    if (!ui.input) return;
    ui.input.value = text;
    ui.input.focus();
    // 填空题（___）：把光标放到空上
    const blank = text.indexOf("___");
    if (blank >= 0) ui.input.setSelectionRange(blank, blank + 3);
    ui.input.dispatchEvent(new Event("input"));
  };
  unmountOpenUI(ui.msgInner);
  unmountDiagrams(ui.msgInner);
  const activeSrvId = isStageOnly() ? SH.self : activeStageServer();
  const serverPicker = (isAllMode() || isStageOnly()) && SH.servers.length >= 2
    ? h(
        "div",
        { class: "hero-server-picker", role: "radiogroup", "aria-label": "选择目标服务器" },
        SH.servers.map((s) =>
          h(
            "button",
            {
              type: "button",
              class: `hero-srv-chip${s.id === activeSrvId ? " on" : ""}`,
              role: "radio",
              "aria-checked": String(s.id === activeSrvId),
              onclick: () => s.id !== activeSrvId && switchNewChatServer(s.id),
            },
            s.icon ? `${s.icon} ${s.name}` : s.name,
          ),
        ),
      )
    : null;
  fill(ui.msgInner,
    h(
      "div",
      { class: "empty hero" },
      expertIcon(expert ?? { id: S.draftAgent }, "hero-logo"),
      !enabled.length
        ? [h("h2", {}, "有什么可以帮你？"), serverPicker, h("div", {}, "还没有启用任何 agent，先去设置里启用。")]
        : custom
          ? [
              expert.welcome ? h("h2", {}, expert.welcome) : expert.access === "web" ? h("h2", {}, `我是${expert.name}，有什么可以帮你？`) : dirTitle,
              serverPicker,
              expert.welcome && expert.access !== "web" ? h("div", { class: "hero-sub" }, "工作目录：", h("button", { class: "hero-dir", title: `${cwd}\n点击切换工作目录`, onclick: () => changeCwd() }, baseName(cwd) || "工作区")) : null,
              expert.quickPrompts?.length
                ? h(
                    "div",
                    { class: "hero-prompts" },
                    expert.quickPrompts.map((q) => h("button", { class: "hero-prompt", title: q.prompt, onclick: () => fillPrompt(q.prompt) }, q.title)),
                  )
                : null,
            ]
          : [dirTitle, serverPicker],
    ),
  );
  renderContext();
}

// 设置里改了专家或切换多服务器模式：新对话页上的专家、欢迎语和目标服务器选择器跟着变
document.addEventListener("aim:experts", () => {
  if (S.current || S.view) return;
  renderTopbar();
  renderEmpty();
});
for (const ev of ["aim:shell-active", "aim:servers"]) {
  document.addEventListener(ev, () => {
    if (!ui.msgInner || S.current || S.view) return;
    renderEmpty();
  });
}

export async function openConversation(key) {
  historyLoadedKey = null;
  S.displayedResult = null;
  leaveTasksView();
  const token = ++S.loadToken;
  if (S.current && S.current !== key) WS.raw({ t: "unsub", key: S.current });
  S.current = key;
  if (S.convs.has(key)) preloadCommands();
  S.items = [];
  clearTurnState();
  S.pinNext = false;
  ui.pinEl = null;
  ui.follow = true;
  setTodos(null);
  switchComposerDraft(conversationDraftKey(key));
  renderScheduled();
  setContentHash(`#${encodeURIComponent(key)}`);
  WS.presence();
  renderTopbar();
  renderSidebar();
  unmountOpenUI(ui.msgInner);
  unmountDiagrams(ui.msgInner);
  fill(ui.msgInner, h("div", { class: "empty" }, starsLoader("lg")));
  const historyUrl = `/api/conversations/${encodeURIComponent(key)}/history?limit=40`;
  let data;
  for (let attempt = 0; ; attempt++) {
    try {
      data = await api(historyUrl);
      break;
    } catch (err) {
      if (token !== S.loadToken || S.current !== key || S.view) return;
      // 503 = 会话正忙着变化，服务端拿不到一致的快照：等一下再拉
      if (err.status === 503 && attempt < 10) {
        await new Promise((r) => setTimeout(r, 500 + attempt * 300));
        if (token !== S.loadToken || S.current !== key || S.view) return;
        continue;
      }
      fill(ui.msgInner, h("div", { class: "empty" }, err.message));
      return;
    }
  }
  if (token !== S.loadToken || S.current !== key || S.view) return; // 期间又切到别的会话了
  // 侧栏分页：打开的可能是还没拉到的那条（通知、地址里带的），拿到了就补进侧栏
  const known = S.convs.has(key);
  S.convs.set(key, data.info);
  preloadCommands();
  if (!known) renderSidebar();
  S.allowedAgents = data.allowedAgents;
  if (Number.isFinite(data.serverTime)) setServerTime(data.serverTime);
  // 等历史的时候 WS 刚连上（刚打开页面），订阅回放的进行中这一轮可能已经先画进来了：
  // 下面整页重画、live 会再重放一遍，这里得一起清掉，不然 S.turnAi 还指着被清掉的那个占位，
  // 回复全写进一个不在页面上的元素里
  S.items = [];
  clearTurnState();
  ui.pinEl = null;
  fill(ui.msgInner);
  // 历史按页批量渲染，实时事件仍按原顺序重放。
  bulk = true;
  try {
    let todos = null;
    for (const m of data.messages) {
      // 面板只属于最后一轮；提问卡切开的多段回复仍算同一轮。
      if (m.role === "user") todos = null;
      else if (m.todos) todos = m.todos;
      const item = historyItem(key, m);
      item.el = renderItem(item);
      ui.msgInner.append(item.el);
      S.items.push(item);
    }
    // 进行中这一轮的清单由下面重放 todos 事件恢复。
    setTodos("todos" in data ? data.todos : todos);
    if (data.before) {
      let before = data.before;
      const button = earlierMessagesButton(ui.messages, {
        isCurrent: () => S.current === key && token === S.loadToken && !S.view,
        stopFollowing: userScrolled,
        read: () => api(historyUrl + "&before=" + encodeURIComponent(before)),
        reload: () => openConversation(key),
        insert(page, btn) {
          const items = page.messages.map(m => historyItem(key, m));
          for (const item of items) item.el = renderItem(item);
          S.items.unshift(...items);
          btn.after(...items.map(it => it.el));
          clampLongUsers(items);
          markLatestAi();
          scheduleNav();
          before = page.before;
          return !!before;
        },
      });
      ui.msgInner.prepend(button);
    }
    S.seq.set(key, 0);
    // 进行中这一轮弹过的卡（含已处理的）：重放到 ix 事件时放回原位
    replayCards = new Map((data.interactions ?? []).map((ix) => [ix.id, ix]));
    for (const env of data.live) applyEvent(env);
    replayCards = new Map();
    S.seq.set(key, Math.max(S.seq.get(key) ?? 0, data.seq));
    for (const ix of data.pending) upsertInteraction(ix);
    if (data.info.busy) {
      if (data.turnId) S.turnId = data.turnId;
      if (data.steerId) S.steerId = data.steerId;
      const ai = currentAi(data.serverTime);
      if (S.turnId && !ai.turnId) ai.turnId = S.turnId;
      if (S.steerId && !ai.steerId) ai.steerId = S.steerId;
    }
  } finally {
    bulk = false;
  }
  clampLongUsers(S.items);
  syncApprovalBatches();
  markLatestAi();
  updateCtxVisibility();
  scheduleNav();
  if (S.items.length === 0) {
    ui.msgInner.append(
      h(
        "div",
        { class: "empty" },
        h("h2", {}, convTitle(data.info)),
        h("div", {}, data.info.sessionId ? "这条会话暂时读不到历史记录，直接接着说就行。" : `${agentLabel(data.info.agent)} · ${data.info.cwd}`),
      ),
    );
  }
  setBusy(data.info.busy);
  historyLoadedKey = key;
  renderIdleNotice(data.info);
  renderTopbar();
  WS.subscribe(key, S.seq.get(key));
  renderScheduled();
  scrollToBottom();
  if (data.info.resultAt && S.items.some((item) => item.type === "ai" && item.done)) {
    S.displayedResult = { key, at: data.info.resultAt };
    requestAnimationFrame(() => WS.presence());
  }
}

/** 打开会话、重放进行中这一轮时，ix 事件对应的卡片内容（见 openConversation） */
let replayCards = new Map();

function historyItem(key, m) {
  if (m.role === "user") return { type: "user", text: m.text, files: m.attachments ?? [], origin: null, anchor: m.anchor, agent: m.agent };
  if (m.role === "question") return { type: "ix", id: m.question.id, ix: historyQuestion(key, m) };
  return { type: "ai", steps: m.steps ?? [], committed: m.text, partial: "", done: true, footer: m.footer, changes: m.changes, at: m.ts, anchor: m.anchor, segment: m.segment, agent: m.agent, model: m.model };
}

/** 会话记录里还原出来的提问（问了什么、你怎么答的）→ 画成一张已处理的提问卡 */
function historyQuestion(key, m) {
  const q = m.question;
  return {
    id: q.id,
    convKey: key,
    spec: { kind: "question", title: q.title, questions: q.questions },
    selections: q.selections,
    freeText: q.freeText,
    settled: { settlement: q.skipped ? "skipped" : "answered", by: "", at: m.ts ?? 0 },
  };
}

// ---------- 消息渲染 ----------

// 滚动规则（和 ChatGPT 一样）：
//   - 自己发出一条消息后，把它顶到视口最上面，下面留白；回复往下长，长到屏幕底部之后才跟着往下滚。
//     留白靠消息列表后面的 ui.spacer 撑出来：高度 = 刚好够那条消息滚到顶，回复越长它越矮，到 0 为止。
//   - 回复过程中只要用户自己滚了（滚轮、触摸、拖滚动条、键盘翻页），就不再自动滚，直到下一次发消息。
//     ui.follow 记着现在要不要自动滚。
//   - 排队消息不改变当前定位，也不计入自动跟随的底部；轮到它时再切换定位。

function nearBottom(gap = 120) {
  const m = ui.messages;
  return m.scrollHeight - m.scrollTop - m.clientHeight < gap;
}

/** 内容变了之后：重算留白，要跟随的话贴到底（有留白时「底」正好就是被顶上去的那条消息） */
function afterLayout() {
  if (!ui.messages) return;
  const pinTop = fitSpacer();
  if (ui.follow && performance.now() > (ui.smoothUntil ?? 0)) ui.messages.scrollTop = followScrollTop(pinTop);
  updateToBottomBtn();
}

/** 排队消息在当前回复后面：自动滚动只跟随回复，队列再长也不把当前这一轮挤出视口。 */
function followScrollTop(pinTop) {
  if (pinTop === undefined || !S.items.at(-1)?.queued) return ui.messages.scrollHeight;
  const last = S.items.findLast((it) => !it.queued);
  if (!last?.el?.isConnected) return ui.messages.scrollHeight;
  const bottom = last.el.offsetTop + last.el.offsetHeight + parseFloat(getComputedStyle(ui.msgInner).paddingBottom);
  return Math.max(pinTop, bottom - ui.messages.clientHeight);
}

function fitSpacer() {
  const pin = ui.pinEl;
  if (!pin?.isConnected) {
    ui.pinEl = null;
    ui.spacer.style.height = "0px";
    return;
  }
  // 顶栏是叠在消息区上面的：让出它的高度，再留一点空
  const covered = Math.max(0, ui.topbar.getBoundingClientRect().bottom - ui.messages.getBoundingClientRect().top);
  const top = Math.max(0, pin.offsetTop - covered - 12);
  // 仅在跟随态动态调整留白；用户手动浏览并展开/折叠过程时不突然改写留白高度导致滚动条跳动
  if (ui.follow) {
    const need = top + ui.messages.clientHeight - ui.msgInner.offsetHeight;
    ui.spacer.style.height = `${Math.max(0, Math.ceil(need))}px`;
  }
  return top;
}

const msgDetailsGuard = createDetailsScrollGuard({
  getScroller: () => ui.messages,
  getSpacer: () => ui.spacer,
  isFollowing: () => !!ui.follow,
  setFollowing: (v) => {
    ui.follow = v;
    if (v) ui.smoothUntil = 0;
  },
  stopFollowing: userScrolled,
  fitSpacer,
  afterLayout,
  updateToBottom: updateToBottomBtn,
  isTailDetails: (details) => {
    const msgEl = details?.closest?.(".msg-ai");
    if (!msgEl) return false;
    const last = S.items.findLast((it) => !it.queued);
    if (last?.el === msgEl) return true;
    const lastAi = S.items.findLast((it) => it.type === "ai");
    return !!lastAi && lastAi.el === msgEl && !lastAi.done;
  },
});

/** 回到跟随模式并贴到底：打开会话、点「回到底部」时用 */
export function scrollToBottom() {
  ui.follow = true;
  ui.smoothUntil = 0;
  afterLayout();
  requestAnimationFrame(() => {
    if (!ui.follow) return;
    afterLayout();
    requestAnimationFrame(() => {
      if (ui.follow) afterLayout();
    });
  });
}

/** 把刚发出的这条消息顶到最上面 */
function pinToTop(el) {
  ui.pinEl = el;
  ui.follow = true;
  const pinTop = fitSpacer();
  ui.smoothUntil = performance.now() + 450;
  ui.messages.scrollTo({ top: followScrollTop(pinTop), behavior: "smooth" });
  // 平滑滚动期间留白可能又变了（比如输入框清空变矮），滚完再对齐一次
  setTimeout(afterLayout, 460);
  updateToBottomBtn();
}

/** 用户自己动了滚动（或者点了快速定位、展开了长消息）：停止自动滚动 */
export function userScrolled() {
  ui.follow = false;
  ui.smoothUntil = 0;
}

function updateToBottomBtn() {
  if (ui.toBottom) ui.toBottom.hidden = nearBottom(200);
}

export function bindScrollWatch() {
  const m = ui.messages;
  bindScrollFollow(m, {
    isFollowing: () => !!ui.follow,
    setFollowing: (v) => {
      ui.follow = v;
      if (v) ui.smoothUntil = 0;
    },
    stopFollowing: userScrolled,
    onScroll: updateToBottomBtn,
    isProgrammatic: () => performance.now() <= (ui.smoothUntil ?? 0),
  });
  watchEarlierMessages(m, ui.msgInner, () => ui.follow || !!S.view);
  ui.msgInner.addEventListener("load", () => {
    if (ui.follow) afterLayout();
  }, true);
  // OpenUI @ToAssistant / 表单提交回传到当前对话
  ui.msgInner.addEventListener("aloft:openui-action", (e) => {
    if (S.view || !e.detail?.message) return;
    e.preventDefault();
    e.detail.promise = sendTextMessage(e.detail.message);
  });
  // 触屏点消息才展开操作栏；点其它消息或空白处收起，链接、按钮和选中文字保持原来的行为。
  document.addEventListener("click", (e) => {
    if (!matchMedia("(hover: none)").matches) return;
    const message = m.contains(e.target) ? e.target.closest(".msg-user-group, .msg-ai") : null;
    if (message && (e.target.closest("button, a, input, textarea, select, label, summary, [role='button'], [role='tab'], [role='switch'], [role='radio'], [contenteditable], .ai-actions, .user-actions") || window.getSelection()?.isCollapsed === false)) return;
    const wasOpen = message?.classList.contains("actions-open");
    for (const el of m.querySelectorAll(".actions-open")) el.classList.remove("actions-open");
    if (!wasOpen && message && !message.classList.contains("latest") && message.querySelector(".ai-actions, .user-actions:not([hidden])")) {
      message.classList.add("actions-open");
    }
  });
  // 消息区变高（发送后输入框清空变矮）、内容变高都要重算留白；窗口 resize 管不到元素自己变尺寸
  const ro = new ResizeObserver(() => {
    clampLongUsers(S.items);
    afterLayout();
  });
  ro.observe(m);
  ro.observe(ui.msgInner);
}

/** 最后一条完整回复之后没有用户消息时才默认显示操作栏，其余在桌面 hover、触屏点击时显示 */
function markLatestAi() {
  let latest = null;
  for (let i = S.items.length - 1; i >= 0; i--) {
    const it = S.items[i];
    if (it.type === "user") break;
    if (it.type === "ai" && it.done && !it.segment) {
      latest = it;
      break;
    }
  }
  for (const it of S.items) if (it.type === "ai") it.el?.classList.toggle("latest", it === latest);
}

/** 正在批量加历史：addItem 先不排版，加完由 openConversation 统一做 */
let bulk = false;

function firstQueuedIndex() {
  const activeUser = S.items.findLastIndex((it) => it.type === "user" && !it.queued);
  return S.items.findIndex((it, i) => i > activeUser && it.type === "user" && it.queued);
}

/** 将当前会话内多条并行待处理的常规授权收束为一张批量卡，避免竖向堆叠多张卡片 */
function syncApprovalBatches() {
  if (!ui.msgInner) return;
  const pendingItems = S.items.filter((it) => it.type === "ix" && it.el?.isConnected && isBatchableApproval(it.ix));
  const existingMount = ui.msgInner.querySelector(":scope > .ix-batch-mount");
  if (pendingItems.length < 2) {
    existingMount?.remove();
    for (const it of S.items) {
      if (it.type === "ix") it.el?.classList.remove("ix-batched-hidden");
    }
    return;
  }
  const batchedSet = new Set(pendingItems);
  for (const it of S.items) {
    if (it.type === "ix") it.el?.classList.toggle("ix-batched-hidden", batchedSet.has(it));
  }
  const mount = h("div", { class: "ix-batch-mount" }, renderBatchApproval(pendingItems.map((it) => it.ix)));
  if (existingMount) existingMount.replaceWith(mount);
  else pendingItems[0].el.before(mount);
}

export function addItem(item) {
  ui.msgInner.querySelector(".empty")?.remove();
  item.el = renderItem(item);
  // 当前回复拆成多段或恢复排队消息时，回复和交互卡仍在后续排队输入之前。
  const queued = item.type === "ai" || item.type === "ix" || (item.type === "user" && !item.queued)
    ? firstQueuedIndex()
    : -1;
  if (queued >= 0) {
    S.items[queued].el.before(item.el);
    S.items.splice(queued, 0, item);
  } else {
    ui.msgInner.append(item.el);
    S.items.push(item);
  }
  if (bulk) return item;
  if (item.type === "user") {
    clampLongUsers([item]);
    scheduleNav();
  }
  if (item.type === "ix") syncApprovalBatches();
  markLatestAi();
  updateCtxVisibility();
  afterLayout();
  return item;
}

const dirty = new Set();
let flushScheduled = false;
export function updateItem(item) {
  dirty.add(item);
  if (flushScheduled) return;
  flushScheduled = true;
  requestAnimationFrame(() => {
    flushScheduled = false;
    let touchedIx = false;
    for (const it of dirty) {
      if (!it.el?.isConnected) continue;
      // 回复原地更新；其它（交互卡片等）不常变，整个重建
      if (it.type === "ai") {
        patchAi(it);
        continue;
      }
      if (it.type === "ix") touchedIx = true;
      const next = renderItem(it);
      it.el.replaceWith(next);
      it.el = next;
    }
    dirty.clear();
    if (touchedIx) syncApprovalBatches();
    markLatestAi();
    afterLayout();
  });
}

function clampLongUsers(items) {
  clampUserBubbles(
    ui.msgInner,
    items.filter((it) => it.type === "user"),
    { onToggle: userScrolled },
  );
}

async function editUserMessage(item, queued, button) {
  const key = S.current;
  if (!key || S.editingMessage || S.sending) return;
  const sessionId = S.convs.get(key)?.sessionId;
  S.editingMessage = key;
  button.disabled = true;
  updateSendBtn();
  try {
    const sure = await confirmDialog(queued ? {
      title: "撤销这条排队消息？",
      message: "这条消息会从队列移除，内容和附件会放回输入框供你编辑。当前回复和其他排队消息会继续。",
      confirmText: "撤销并编辑",
    } : {
      title: "回退到这条消息之前？",
      message: "这条消息及后续对话会被移除，正在进行的回复会停止，消息内容和附件会放回输入框供你编辑。已经执行的文件修改不会恢复。",
      confirmText: "确认回退",
      danger: true,
    });
    if (!sure || S.view || S.current !== key) return;
    const result = await api(`/api/conversations/${encodeURIComponent(key)}/${queued ? "cancel-queued" : "rewind"}`, {
      method: "POST",
      body: { id: item.id, anchor: item.anchor, sessionId },
    });
    if (S.view || S.current !== key) return;
    if (!queued && !result.queued) await openConversation(key);
    if (S.view || S.current !== key) return;
    replaceComposerUploads(result.draft.uploads);
    const restored = parseQuote(result.draft.text);
    ui.input.value = restored.text;
    quoteInComposer(restored.quote);
    ui.input.dispatchEvent(new Event("input", { bubbles: true }));
    ui.input.focus();
    if (result.draft.missing) toast("部分附件已被清理，请重新添加");
  } catch (err) {
    toast(err.message);
  } finally {
    S.editingMessage = null;
    button.disabled = false;
    updateSendBtn();
  }
}

function editButton(item, queued = false) {
  const label = queued ? "撤销并编辑" : "回退到此处";
  return h("button", {
    type: "button",
    class: "icon-btn",
    "data-tip": label,
    "aria-label": label,
    onclick: (e) => void editUserMessage(item, queued, e.currentTarget),
  }, icon("undo"));
}

async function steerQueuedMessage(item, btn) {
  const key = S.current;
  const steerId = S.turnAi?.steerId;
  if (!key || !item.id || !steerId || S.turnAi?.done) return toast("原任务已结束");
  if (btn) btn.disabled = true;
  try {
    const result = await api(`/api/conversations/${encodeURIComponent(key)}/cancel-queued`, {
      method: "POST",
      body: { id: item.id },
    });
    const text = result?.draft?.text || item.text || "";
    try {
      await WS.request({ t: "send", key, text, uploads: [], mode: "steer", steerId }, 45000);
      toast("已补充到当前回复");
    } catch (err) {
      if (S.current === key && ui.input && text) {
        ui.input.value = ui.input.value.trim() ? `${ui.input.value}\n${text}` : text;
        ui.input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      toast(err.message);
    }
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(err.message);
  }
}

async function askQueuedMessage(item, btn) {
  const key = S.current;
  const anchor = item.el?.getBoundingClientRect() ?? ui.input.getBoundingClientRect();
  if (!key || !item.id) return;
  if (btn) btn.disabled = true;
  try {
    const result = await api(`/api/conversations/${encodeURIComponent(key)}/cancel-queued`, {
      method: "POST",
      body: { id: item.id },
    });
    const text = result?.draft?.text || item.text || "";
    if (S.current !== key || !text) return;
    openQuickAsk(
      { initialQuestion: text, selectedText: "独立问答", surroundingText: "", convKey: key, last: anchor },
      (question) => S.current === key && quoteInComposer(null, question),
      () => {},
    );
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(err.message);
  }
}

function refreshQueuedNotes() {
  for (const it of S.items) {
    if (it.type === "user" && it.queued && it.el) setQueueState(it, "queued");
  }
}

/** 排队中的消息可补充到当前、打断并发送、独立问答或撤销编辑；停止后没发出去的显示「没有发出」 */
function queueNote(item, state) {
  if (state === "dropped") return h("div", { class: "queue-note dropped" }, "没有发出");
  const curConv = S.convs.get(S.current);
  const plain = !item.files?.length && !!item.text?.trim();
  const canSteer = plain && !!S.turnAi?.steerId && !S.turnAi.done && curConv?.botRole !== "shared";
  const canAsk = plain && item.text.length <= 4000;
  return h(
    "div",
    { class: "queue-note" },
    h("span", { class: "shimmer" }, "排队中，等上一条回复完"),
    h(
      "span",
      { class: "queue-actions" },
      canSteer
        ? h("button", { type: "button", class: "icon-btn", "data-tip": "补充到当前", "aria-label": "补充到当前", onclick: (e) => void steerQueuedMessage(item, e.currentTarget) }, icon("steer"))
        : null,
      h("button", { type: "button", class: "icon-btn", "data-tip": "打断并发送", "aria-label": "打断并发送", onclick: () => void doAction("jump", item.id) }, icon("bolt")),
      canAsk
        ? h("button", { type: "button", class: "icon-btn", "data-tip": "独立问答", "aria-label": "独立问答", onclick: (e) => void askQueuedMessage(item, e.currentTarget) }, icon("spark"))
        : null,
      editButton(item, true),
    ),
  );
}

/** state：queued / dropped / null（轮到它了，去掉标记） */
function setQueueState(item, state) {
  item.queued = state === "queued";
  const actions = item.el.querySelector(".user-actions");
  if (actions) actions.hidden = item.queued;
  const next = state ? queueNote(item, state) : null;
  if (item.queueEl && next) item.queueEl.replaceWith(next);
  else if (item.queueEl) item.queueEl.remove();
  else if (next) item.el.insertBefore(next, item.el.querySelector(".user-actions"));
  item.queueEl = next;
}

function renderItem(item) {
  switch (item.type) {
    case "user": {
      const curConv = S.convs.get(S.current);
      const isSharedBot = curConv?.botRole === "shared";
      let displayText = item.text ?? "";
      let speaker = "";
      if (isSharedBot) {
        const m = /^【([^】]{1,40})】([\s\S]*)$/.exec(displayText);
        if (m) {
          speaker = m[1];
          displayText = m[2];
        } else if (item.origin?.name && item.origin.name !== "Web") {
          speaker = item.origin.name;
        }
      }
      const origin = speaker
        ? `${speaker}${item.origin && item.origin.channel !== "web" && item.origin.channel !== "voice" ? ` · ${item.origin.channel === "feishu" ? "飞书" : item.origin.channel}` : ""}`
        : item.origin && item.origin.channel !== "web" && item.origin.channel !== "voice"
          ? `来自${item.origin.name ?? item.origin.channel}`
          : "";
      const { text: body, quote } = parseQuote(displayText);
      const canRewind = !!(curConv?.canRewind && (item.anchor || item.id));
      const hasActions = !!(displayText || canRewind);
      return h(
        "div",
        { class: "msg-user-group", "data-msg-id": item.id ?? item.anchor, "data-author": speaker || S.user?.name || "我" },
        quote ? h("div", { class: "msg-quote ch-reply-quote is-user", title: quote.text },
          `引用${quote.authorName ? " " + quote.authorName : ""}：${quote.text}`) : null,
        // 只发了附件、没有文字：「来自飞书 / 成员名」挂在附件上面
        !body && origin ? h("span", { class: "origin" }, origin) : null,
        renderAttachmentList(item.files),
        body ? (item.bubble = h("div", { class: "msg-user" }, origin ? h("span", { class: "origin" }, origin) : null, body)) : null,
        (item.queueEl = item.queued ? queueNote(item, "queued") : null),
        hasActions
          ? h("div", { class: "user-actions", hidden: item.queued },
              displayText ? h("button", { type: "button", class: "icon-btn", "data-tip": "复制", "aria-label": "复制", onclick: () => copyText(displayText) }, icon("copy")) : null,
              canRewind ? editButton(item) : null,
            )
          : null,
      );
    }
    case "ai":
      return renderAi(item);
    case "notice":
      return h("div", { class: "notice" }, renderMarkdown(item.text));
    case "error":
      return h("div", { class: "error-box" }, item.text);
    case "ix":
      return renderInteraction(item);
  }
  return h("div");
}

/** 定时任务的 agent 判断这次不用提醒时，回复第一行写的暗号（见 core/task-prompt.ts） */
const SILENT_MARK = "[[静默]]";

/**
 * 回复流式输出时每帧都会更新：不整条重建，只改变了的部分（item.v 记着各部分的元素）。
 * 前面已经输出完的 markdown 块、步骤列表、星星动画都原地不动，选中的文字和滚动位置也就不会丢。
 */
function renderAi(item) {
  item.v = {};
  item.el = h("div", { class: "msg-ai", "data-msg-id": item.id ?? item.anchor });
  patchAi(item);
  return item.el;
}

function patchAi(item) {
  const v = item.v;
  const raw = item.committed + (item.partial ? (item.committed ? "\n\n" : "") + item.partial : "");
  const silent = raw.trimStart().startsWith(SILENT_MARK);
  const body = silent ? raw.trimStart().slice(SILENT_MARK.length).trim() : raw;
  const working = !item.done;

  syncStepsView(v, item.steps, {
    working,
    segment: item.segment,
    open: item.stepsOpen ?? false,
    onSummaryClick: (details, summary) => msgDetailsGuard.beforeToggle(details, summary),
    onToggle: (open, details, summary) => {
      item.stepsOpen = open;
      msgDetailsGuard.onToggle(open, details, summary, { live: !item.done });
    },
  });

  // 定时任务这次没什么要说的：折叠成一行，展开能看到它顺手记的检查结果
  const bodyKey = silent ? `silent\n${body}` : body ? "md" : "";
  if (v.bodyKey !== bodyKey) {
    v.bodyKey = bodyKey;
    v.body = silent
      ? body
        ? h("details", { class: "silent-run" }, h("summary", {}, "🔕 定时任务：这次无需提醒"), renderMarkdown(body, { enhance: linkReplyFiles, groupImages: true }))
        : h("div", { class: "silent-run" }, "🔕 定时任务：这次无需提醒")
      : body
        ? h("div", { class: "md" })
        : null;
  }
  if (bodyKey === "md") patchMarkdown(v.body, body, { live: working, enhance: linkReplyFiles, groupImages: true });

  // 还在回复：末尾挂上星星动画和实时用时；什么都还没出来时旁边带一句「思考中…」
  syncThinkingView(v, { working, hasContent: !!(body || item.steps.length > 0), startAt: item.startAt, hint: item.status });

  if (!item.error) v.error = null;
  else if (v.error?.textContent !== item.error) v.error = h("div", { class: "error-box" }, item.error);

  if (item.interrupted && !v.interrupted) v.interrupted = h("div", { class: "footer-note" }, item.interrupted);
  placeChildren(item.el, [v.steps, v.body, v.thinking, v.error, v.interrupted, renderAiActions(item, body)]);
}

function renderAiActions(item, body) {
  if (!item.done || item.segment || !(body || item.footer)) return null;
  const key = S.current;
  const fork = item.anchor && S.convs.get(key)?.canFork ? () => forkConversation(item.anchor, key) : null;
  const modelAgent = item.agent || S.convs.get(key)?.agent;
  const model = item.model || item.agent
    ? composerModelLabel(modelAgent, modelName(modelAgent, item.model) || item.model || agentLabel(modelAgent))
    : "";
  return renderReplyActions(body, item.at, item.footer, { fork, model });
}

/**
 * 这一轮的开始时间（服务端时钟）：从用户发出那条消息算起。中途插了授权 / 提问卡片、
 * 回复拆成好几段时，后面的段接着这个时间算，显示的是整轮的总用时。
 * 没有用户消息就开始的一轮（比如后台任务跑完 agent 自己接着干），从第一个事件算起。
 */
let turnStartAt = null;

function clearTurnState() {
  S.turnAi = null;
  S.turnId = null;
  S.steerId = null;
  turnStartAt = null;
}

document.addEventListener("aim:leave-view", clearTurnState);

function currentAi(ts) {
  if (!S.turnAi || S.turnAi.done) {
    turnStartAt ??= ts ?? serverNow();
    S.turnAi = addItem({
      type: "ai",
      steps: [],
      committed: "",
      partial: "",
      done: false,
      startAt: turnStartAt,
      ...(S.turnId ? { turnId: S.turnId } : {}),
      ...(S.steerId ? { steerId: S.steerId } : {}),
    });
  }
  return S.turnAi;
}

export function applyEvent(env) {
  if (env.key !== S.current) return;
  const last = S.seq.get(env.key) ?? 0;
  if (env.seq <= last) return;
  S.seq.set(env.key, env.seq);
  const ev = env.ev;
  switch (ev.type) {
    case "user_anchor": {
      const item = S.items.find((it) => it.type === "user" && it.id === ev.id);
      if (item) item.anchor = ev.anchor;
      return;
    }
    case "history_reset": {
      if (S.editingMessage === env.key) return;
      // 重载原会话会保留输入框及附件，历史请求完成时无需再写回旧的附件数组。
      void openConversation(env.key);
      return;
    }
    case "user": {
      // 排队的消息：正在进行的那一轮照常在上面接着输出，这条等轮到它（queue 事件）再挂占位
      ui.msgInner.querySelector(".idle-session-notice")?.remove();
      const queued = !!ev.queued;
      if (!ev.supplement && !queued && S.turnAi && !S.turnAi.done && S.turnAi.steps.length === 0 && !S.turnAi.committed) {
        // 上一个占位还空着（比如消息被当成了作答），不再多留一个
        S.turnAi.el.remove();
        S.items = S.items.filter((i) => i !== S.turnAi);
        S.turnAi = null;
      }
      if (!queued && (!S.turnAi || S.turnAi.done)) {
        setTodos(null);
        turnStartAt = env.ts;
      }
      const it = addItem({ type: "user", text: ev.text, files: ev.files ?? ev.attachments, origin: ev.origin, id: ev.id, queued });
      // 这个页面刚发的：普通消息顶到最上面，排队消息等轮到它时再定位。
      if (S.pinNext && ev.origin?.channel === "web") {
        S.pinNext = false;
        if (queued) it.pinOnStart = true;
        else pinToTop(it.el);
      }
      if (!queued && !ev.supplement) {
        S.turnId = ev.id ?? null;
        S.steerId = null;
        currentAi(env.ts).turnId = ev.id;
      }
      return;
    }
    case "ix": {
      // 这里弹过一张卡：实时的由 WS 的 ix 消息放（upsertInteraction），这里只管重放时把它放回原位
      const ix = S.pending.get(ev.id) ?? replayCards.get(ev.id);
      if (ix) insertCard(ix);
      return;
    }
    case "queue": {
      const it = S.items.find((i) => i.type === "user" && i.id === ev.id);
      if (it && ev.state === "removed") {
        it.el.remove();
        S.items = S.items.filter((item) => item !== it);
        if (ui.pinEl === it.el) ui.pinEl = null;
        markLatestAi();
        scheduleNav();
        afterLayout();
        return;
      }
      if (it?.queued && ev.state === "started") {
        const first = firstQueuedIndex();
        const index = S.items.indexOf(it);
        if (first >= 0 && first < index) {
          const before = S.items[first].el;
          if (ui.msgInner.moveBefore) ui.msgInner.moveBefore(it.el, before);
          else ui.msgInner.insertBefore(it.el, before);
          S.items.splice(index, 1);
          S.items.splice(first, 0, it);
          scheduleNav();
        }
      }
      if (it) setQueueState(it, ev.state === "dropped" ? "dropped" : null);
      if (it?.pinOnStart && ev.state === "started") {
        it.pinOnStart = false;
        if (ui.follow) pinToTop(it.el);
      }
      // 轮到它了（上一轮刚出结果）：挂上「思考中」占位，用时从现在算。被当成提问的回答时那一轮还在跑，不用挂
      if (ev.state === "started" && (!S.turnAi || S.turnAi.done)) {
        setTodos(null);
        turnStartAt = env.ts;
        S.turnId = ev.id ?? null;
        S.steerId = null;
        currentAi(env.ts).turnId = ev.id;
      }
      return;
    }
    case "status": {
      const ai = currentAi(env.ts);
      ai.status = ev.text;
      updateItem(ai);
      return;
    }
    case "turn_start": {
      // 包括没有新用户消息、由后台任务触发的轮次。
      setTodos(null);
      S.turnId = ev.turnId ?? S.turnId;
      S.steerId = ev.steerId ?? null;
      const ai = currentAi(env.ts);
      ai.turnId = S.turnId ?? ai.turnId;
      ai.steerId = S.steerId ?? undefined;
      refreshQueuedNotes();
      updateSendBtn();
      if (ai.status) {
        ai.status = "";
        updateItem(ai);
      }
      return;
    }
    case "step": {
      const ai = currentAi(env.ts);
      ai.steps.push(ev.text);
      updateItem(ai);
      return;
    }
    case "todos":
      setTodos(ev.todos);
      return;
    case "delta": {
      const ai = currentAi(env.ts);
      ai.partial += ev.text;
      updateItem(ai);
      return;
    }
    case "text": {
      const ai = currentAi(env.ts);
      ai.committed += (ai.committed ? "\n\n" : "") + ev.text;
      ai.partial = "";
      updateItem(ai);
      return;
    }
    case "result": {
      const ai = currentAi(env.ts);
      if (!ai.committed && ev.text) ai.committed = ev.text;
      ai.partial = "";
      ai.done = true;
      ai.footer = ev.footer;
      ai.at = ev.at;
      ai.anchor = ev.anchor;
      if (ev.agent) ai.agent = ev.agent;
      if (ev.model) ai.model = ev.model;
      updateItem(ai);
      if (!ev.silent) {
        S.displayedResult = { key: env.key, at: ev.at };
        if (!bulk) WS.presence();
      }
      clearTurnState();
      // 这一轮可能改了文件：工作区面板和分支标记刷新一下
      document.dispatchEvent(new Event("aim:turn-done"));
      return;
    }
    case "turn_changes": {
      // 比 result 晚到，下一轮可能已经开始了：按时间找到它是哪一轮的。
      // 对不上（出错结束的没有时间；从历史记录画的用的是记录里的时间）就算在最后一条结束了的回复上，不能算到正在进行的那轮
      const item = (ev.at ? S.items.find((it) => it.type === "ai" && it.at === ev.at) : null) ?? S.items.findLast((it) => it.type === "ai" && it.done);
      if (item) {
        item.changes = ev.changes;
      }
      return;
    }
    case "error": {
      if (S.turnAi && !S.turnAi.done) {
        S.turnAi.done = true;
        S.turnAi.error = ev.message;
        updateItem(S.turnAi);
      } else addItem({ type: "error", text: ev.message });
      clearTurnState();
      return;
    }
    case "notice":
      if (ev.interrupted) {
        const ai = currentAi(env.ts);
        ai.interrupted = ev.text;
        ai.done = true;
        updateItem(ai);
        clearTurnState();
        return;
      }
      addItem({ type: "notice", text: ev.text });
      return;
    case "state":
      setBusy(ev.busy);
      if (ev.busy && (!S.items.length || ui.msgInner.querySelector(".empty"))) currentAi(env.ts);
      if (!ev.busy && S.turnAi && !S.turnAi.done) {
        S.turnAi.done = true;
        updateItem(S.turnAi);
      }
      if (!ev.busy) clearTurnState();
      return;
    case "meta":
      return;
  }
}
