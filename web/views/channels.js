import { collaborationBlock, collaborationEntry, syncChannelCollaboration, syncDelegationMonitors } from "./channel-collaboration.js";
import { closeSelectionActions, registerSelectionActions } from "./selection-actions.js";
import { appendQuestion, renderQuoteBar } from "./quote-bar.js";
import { earlierMessagesButton, watchEarlierMessages } from "./history-paging.js";
// Bot 群组前端视图：
//   - 侧栏「群组」固定分区 + 新建群组弹窗；
//   - 多 Bot 统一消息时间线（流式输出、思考过程折叠、附件上传预览、回复引用、审批/提问卡内嵌）；
//   - 输入框 @Bot 智能补全与目标 Bot 快捷切换；
//   - 右侧群组管理抽屉（设置/专属指令/共享目录/飞书绑定、Bot 成员与负责人、状态本与隔离记忆、定时任务与协作记录、多人共享成员）。
import { pickChannelEntryTopicId } from "../lib/shell-federation.js";
import { createSessionTabs } from "./session-tabs.js";
import { api } from "../lib/api.js";
import { channelDraftKey } from "../lib/drafts.js";
import { agentIcon, fill, h, icon, ICON, isTouch, starsLoader, toast } from "../lib/dom.js";
import { copyText, patchMarkdown, renderMarkdown } from "../lib/markdown.js";
import { unmountDiagrams } from "../lib/diagrams.js";
import { unmountOpenUI } from "../lib/openui.js";
import { closeMenu, confirmDialog, modal, placePopover, showMenu, showPopover } from "../lib/overlay.js";
import { relTime, setServerTime } from "../lib/time.js";
import { WS } from "../lib/ws.js";
import { desktop, S, setContentHash, ui } from "../state.js";
import { createAvatarControl, renderBotAvatar } from "./bots.js";
import {
  clampUserBubbles,
  placeChildren,
  renderAttachmentList,
  renderUploadChipNodes,
  syncStepsView,
  syncThinkingView,
} from "./chat-primitives.js";
import { bindScrollFollow, createDetailsScrollGuard } from "./scroll-follow.js";
import { changeCwd } from "./conv-actions.js";
import { linkReplyFiles } from "./file-preview.js";
import { newDraft } from "./messages.js";
import { createMessageNav, formatNavSnippet } from "./msg-nav.js";
import { renderReplyActions } from "./reply-actions.js";
import { groupPendingInteractions, renderBatchApproval, renderInteraction } from "./interaction.js";
import { agentLabel, closeSide, renderSidebar, scheduleSidebar, sidebarMoveMenu } from "./sidebar.js";
import { openChannelModelPicker } from "./composer-models.js";
import { agentCatalog, allAgentCatalogs, catalogDefaults, catalogLoaded, composerModelLabel, effortLabel, handleAvatarClick, modelName, openTopMore, renderTopbar, renderUsageBlock } from "./topbar.js";
import { cancelVoice, SpeechRec, toggleVoice } from "./voice.js";
import { draftIndicator, drafts, inputDraftState, replaceDraftUpload, restoreDraftInput, uploadDraftFiles } from "./drafts.js";

import { focusSheetPage, leaveSheet, openCreationSheet, sheetBackdrop, sheetField, sheetForm, sheetGroup, sheetHeader, sheetKeydown, sheetRow, syncAutoSizeTextareas } from "./settings-sheet.js";
import { matchScopedCommands, renderScopedCommandsPanel, scopedCommandEntries, summarizeScopedCommands } from "./scoped-commands.js";
import { openEvidenceDrawer } from "../settings/memory-evidence.js";
import { closeProfileSelection, renderColdStartBanner, renderProfileView } from "../settings/memory-profile-view.js";

let showArchived = false;

const C = {
  id: null,
  topicId: null,
  detail: null,
  messages: [],
  pending: [],
  hasMore: false,
  loading: false,
  token: 0,
  drawerOpen: false,
  drawerTab: "settings",
  drawerMemTab: null,
  replyTo: null,
  selectedBots: new Set(),
  uploads: [],
  mentionState: null, // { start, query, items, index }
  slashState: null, // { start, query, items, index, empty }
  el: null,
  timelineEl: null,
  timelineInnerEl: null,
  ixWrapEl: null,
  spacerEl: null,
  pinMessageId: null,
  pinNext: false,
  smoothUntil: 0,
  toBottomEl: null,
  composerHostEl: null,
  composerEl: null,
  targetBarEl: null,
  replyBarEl: null,
  chipsEl: null,
  fileInputEl: null,
  addBtnEl: null,
  modelSlotEl: null,
  micBtnEl: null,
  sendBtnEl: null,
  drawerHostEl: null,
  textareaEl: null,
  mentionPopEl: null,
  ro: null,
  nav: null,
  follow: true,
  pendingScrollBottom: false,
  msgViews: new Map(), // messageId -> { m, kind, root, v, bubble, ... }
  dirtyMsgs: new Set(),
  flushScheduled: false,
};

// ---------- 辅助渲染与通用表单控件 ----------

export function renderChannelBadge(ch, extraCls = "") {
  if (ch.avatar) {
    return h("span", { class: `ch-badge is-img ${extraCls}`.trim() }, h("img", { src: ch.avatar, alt: ch.name, draggable: "false" }));
  }
  return h("span", { class: `ch-badge ${extraCls}`.trim() }, ch.icon || "#");
}

/**
 * 工作目录选择控件：直接点击弹出目录选择弹窗（复用 conv-actions.js 的 changeCwd），支持清除还原默认。
 */
function createCwdPickerControl({ value = "", placeholder = "点击选择目录（留空使用工作区默认）", disabled = false } = {}) {
  let cwd = value || "";

  const labelEl = h("span", { class: "ch-cwd-text" });
  const pickBtn = h(
    "button",
    {
      type: "button",
      class: "btn ch-cwd-btn",
      disabled,
      onclick: () => {
        if (disabled) return;
        void changeCwd({
          current: cwd || "",
          onPick: (p) => {
            cwd = p || "";
            paint();
            pickBtn.dispatchEvent(new Event("change", { bubbles: true }));
          },
        });
      },
    },
    icon("folder"),
    labelEl,
  );

  const clearBtn = h(
    "button",
    {
      type: "button",
      class: "btn ghost small",
      title: "清除目录，改用默认",
      disabled,
      hidden: !cwd,
      onclick: () => {
        cwd = "";
        paint();
        clearBtn.dispatchEvent(new Event("change", { bubbles: true }));
      },
    },
    "清除",
  );

  const paint = () => {
    if (cwd) {
      labelEl.textContent = cwd;
      labelEl.classList.remove("is-placeholder");
      pickBtn.title = cwd;
    } else {
      labelEl.textContent = placeholder;
      labelEl.classList.add("is-placeholder");
      pickBtn.title = S.workspaceRoot ? `当前默认：${S.workspaceRoot}` : placeholder;
    }
    clearBtn.hidden = !cwd || disabled;
  };
  paint();

  return {
    el: h("div", { class: "ch-cwd-row" }, pickBtn, clearBtn),
    getValue: () => cwd,
    setValue: (next) => {
      cwd = next || "";
      paint();
    },
  };
}

function findBotInChannel(botId) {
  return C.detail?.channel?.bots?.find((b) => b.botId === botId);
}

const sendingChannels = new Set();

export function currentChannelTopicId() { return C.topicId; }
const currentDraftKey = () => channelDraftKey(C.id, C.topicId);
// A preference belongs to this account and topic, not to a single draft. Do not persist across sign-outs.
const channelRoutes = new Map();
const currentRouteKey = () => `${S.user?.id ?? ""}:${currentDraftKey()}`;
const topicQuery = () => "topicId=" + encodeURIComponent(C.topicId ?? "main");
const itemTopic = (item) => item.topicId ?? item.convKey?.split(":topic:")[1] ?? null;
const inCurrentTopic = (item) => itemTopic(item) === C.topicId;
const currentTopicState = (ch) => C.topicId ? ch?.topics?.find(t => t.id === C.topicId) : ch?.mainState;

export function saveChannelDraft() {
  if (!C.id || !C.textareaEl) return;
  drafts.save(currentDraftKey(), {
    ...inputDraftState(C.textareaEl),
    replyTo: C.replyTo,
    selectedBots: [...C.selectedBots],
  });
}

function discardChannelDraft(id, topicId = null) {
  drafts.clear(channelDraftKey(id, topicId));
  if (C.id === id && C.topicId === topicId && C.textareaEl) {
    cancelVoice();
    closeMentionMenu();
    restoreDraftInput(C.textareaEl, {});
    C.replyTo = null;
    C.selectedBots.clear();
    C.uploads = [];
    autosizeChannelInput();
    renderChannelComposer();
  }
  drafts.flush();
}

function discardAllChannelDrafts(id) {
  if (C.id === id) discardChannelDraft(id, C.topicId);
  drafts.clearChannel(id);
  drafts.flush();
}

function refreshChannelUploads(key) {
  if (!C.id || currentDraftKey() !== key) return;
  C.uploads = drafts.getUploads(key);
  syncChannelChips();
}

export function hasActiveChannelInput() {
  return S.view === "channel" && (hasChannelDraft() || !!C.replyTo || C.selectedBots.size > 0);
}

export function currentChannelSummary() {
  if (S.view !== "channel" || !C.id) return null;
  return C.detail?.channel ?? (S.botChannels ?? []).find((x) => x.id === C.id) ?? null;
}

// ---------- 侧栏刷新与分区渲染 ----------

let topicRefreshTimer;
function scheduleTopicRefresh() {
  // 后台消息只刷新摘要，保留前台的草稿、滚动位置和展开的消息。
  if (topicRefreshTimer) return;
  topicRefreshTimer = setTimeout(() => {
    topicRefreshTimer = null;
    void reloadBotChannels(undefined, true);
  }, 100);
}

let reloadTimer = 0;
export async function reloadBotChannels(changedChannelId, summaryOnly = false) {
  try {
    const data = await api(`/api/channels${showArchived ? "?archived=1" : ""}`);
    const previous = new Map((S.botChannels ?? []).map((channel) => [channel.id, channel]));
    S.botChannels = data.channels ?? [];
    for (const ch of S.botChannels) {
      const old = previous.get(ch.id);
      const reset = old?.resetSeq != null && ch.resetSeq != null && old.resetSeq !== ch.resetSeq;
      if (ch.archivedAt) discardAllChannelDrafts(ch.id);
      else if (reset && drafts.hasDraft(channelDraftKey(ch.id))) discardChannelDraft(ch.id);
      previous.delete(ch.id);
    }
    if (previous.has(changedChannelId)) discardAllChannelDrafts(changedChannelId);
    scheduleSidebar();
    if (!summaryOnly && S.view === "channel" && C.id && (!changedChannelId || changedChannelId === C.id)) {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => void refreshCurrentChannel(false), 250);
    }
  } catch {
    // 忽略瞬时网络错误
  }
}

export function renderChannelFoldedStatus() {
  const list = S.botChannels ?? [];
  if (list.some((c) => c.pendingCount > 0)) return h("span", { class: "dot ask", title: "群组中有待处理授权" });
  if (list.some((c) => c.busy)) return h("span", { class: "conv-spin", title: "群组成员运行中" });
  if (list.some((c) => c.unreadCount > 0)) return h("span", { class: "dot unread", title: "群组有未读消息" });
  return null;
}

/** 侧栏群组行 hover 时尾部横向叠加展示的成员 Bot 头像组 */
export function renderChannelBotStack(bots) {
  if (!bots?.length) return null;
  const MAX = 4;
  const shown = bots.slice(0, MAX);
  const rest = bots.length - shown.length;
  return h(
    "span",
    { class: "ch-bot-stack", title: `成员：${bots.map((b) => b.name).join("、")}` },
    ...shown.map((b) =>
      h(
        "span",
        { class: "ch-bot-stack-item" },
        renderBotAvatar({ name: b.name, avatar: b.avatar, expert: b.expert }),
      ),
    ),
    rest > 0 ? h("span", { class: "ch-bot-stack-item ch-bot-stack-more" }, `+${rest}`) : null,
  );
}

export function renderChannelSidebarItems() {
  const list = S.botChannels ?? [];
  const rows = new Map();

  for (const ch of list) {
    const active = S.view === "channel" && C.id === ch.id && !ui.settings;
    const tip = [
      `#${ch.name}${ch.archivedAt ? "（已归档）" : ""}`,
      ch.title || null,
      `${ch.botCount} 个 Bot${ch.isShared ? ` · 共享 ${ch.userCount} 人` : ""}`,
      ch.cwd ? `目录：${ch.cwd}` : null,
      "拖动可调整顺序，右键更多操作",
    ]
      .filter(Boolean)
      .join("\n");
    const draftKey = [null, ...(ch.topics ?? []).map(t => t.id)].map(id => channelDraftKey(ch.id, id))
      .find(key => (!active || key !== currentDraftKey()) && drafts.hasDraft(key));
    const draft = draftIndicator(draftKey, false, tip);

    rows.set(
      `channel:${ch.id}`,
      h(
        "button",
        {
          class: `conv-item sub ch-side-item${active ? " active" : ""}`,
          "data-channel-id": ch.id,
          title: draft.title,
          onclick: () => {
            const liveCh = (S.botChannels ?? []).find((x) => x.id === ch.id) ?? ch;
            const topicId = pickChannelEntryTopicId(liveCh, {
              currentChannelId: S.view === "channel" && !ui.settings ? C.id : null,
              currentTopicId: C.topicId,
            });
            void openChannel(ch.id, topicId);
          },
          oncontextmenu: (e) => {
            e.preventDefault();
            e.stopPropagation();
            const moves = sidebarMoveMenu(`channel:${ch.id}`, true);
            showMenu({ x: e.clientX, y: e.clientY }, [
              ...moves, ...(moves.length ? ["sep"] : []),
              {
                label: "打开群组",
                onclick: () => {
                  const liveCh = (S.botChannels ?? []).find((x) => x.id === ch.id) ?? ch;
                  const topicId = pickChannelEntryTopicId(liveCh, {
                    currentChannelId: S.view === "channel" && !ui.settings ? C.id : null,
                    currentTopicId: C.topicId,
                  });
                  void openChannel(ch.id, topicId);
                },
              },
              {
                label: "群组设置",
                onclick: async () => {
                  await openChannel(ch.id);
                  toggleChannelDrawer(true, "settings");
                },
              },
              {
                label: "开启新对话",
                onclick: async () => {
                  try {
                    await api(`/api/channels/${encodeURIComponent(ch.id)}/reset`, { method: "POST" });
                    toast("已在群组中开启新对话");
                    if (C.id === ch.id) await refreshCurrentChannel(true);
                  } catch (err) {
                    toast(err.message);
                  }
                },
              },
              ...(ch.isOwner
                ? [
                    "sep",
                    ch.archivedAt
                      ? {
                          label: "恢复群组",
                          onclick: async () => {
                            try {
                              await api(`/api/channels/${encodeURIComponent(ch.id)}/restore`, { method: "POST" });
                              await reloadBotChannels();
                              toast("已恢复群组");
                            } catch (err) {
                              toast(err.message);
                            }
                          },
                        }
                      : {
                          label: "归档群组",
                          onclick: async () => {
                            try {
                              await api(`/api/channels/${encodeURIComponent(ch.id)}/archive`, { method: "POST" });
                              discardChannelDraft(ch.id);
                              if (C.id === ch.id) leaveChannelView();
                              await reloadBotChannels();
                              toast("已归档群组");
                            } catch (err) {
                              toast(err.message);
                            }
                          },
                        },
                    {
                      label: "删除群组…",
                      danger: true,
                      onclick: async () => {
                        const ok = await confirmDialog({
                          title: "删除群组",
                          message: `确认彻底删除群组「#${ch.name}」及其所有消息记录？群组中的 Bot 本身不会被删除。`,
                          confirmText: "删除",
                          danger: true,
                        });
                        if (!ok) return;
                        try {
                          await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: "DELETE" });
                          discardAllChannelDrafts(ch.id);
                          if (C.id === ch.id) leaveChannelView();
                          await reloadBotChannels();
                          toast("已删除群组");
                        } catch (err) {
                          toast(err.message);
                        }
                      },
                    },
                  ]
                : []),
            ]);
          },
        },
        renderChannelBadge(ch),
        h("span", { class: "title" }, `${ch.name}${ch.archivedAt ? "（已归档）" : ""}`, ch.title ? h("span", { class: "bot-item-desc" }, ch.title) : null),
        renderChannelBotStack(ch.bots),
        draft.pill,
        ch.pendingCount > 0
          ? h("span", { class: "ch-side-meta" }, h("span", { class: "dot ask", title: `${ch.pendingCount} 项待处理授权` }))
          : ch.busy
            ? h("span", { class: "ch-side-meta" }, h("span", { class: "conv-spin", title: "成员运行中" }))
            : ch.unreadCount > 0 && !active
              ? h("span", { class: "ch-side-meta" }, h("span", { class: "ch-unread-pill" }, String(ch.unreadCount > 99 ? "99+" : ch.unreadCount)))
              : null,
      ),
    );
  }
  return rows;
}

// ---------- 进入与退出群组视图 ----------

let reconcileTimer = 0;
let reconciling = false;

function isTerminalStatus(status) {
  return status === "completed" || status === "cancelled" || status === "error";
}

function isNewerMessage(candidate, current) {
  if (!current) return true;
  if (isTerminalStatus(current.status) && !isTerminalStatus(candidate.status)) return false;
  if (isTerminalStatus(candidate.status) && !isTerminalStatus(current.status)) return true;
  return (candidate.updatedAt ?? 0) >= (current.updatedAt ?? 0);
}

/**
 * 原地对账过时的 streaming 消息：当 ch-schedule/ch-task/新回复表明某条流式消息在服务端已结束，
 * 但前端因漏帧或旧快照竞态仍停在 streaming 时，只增量拉取受影响区间并原地修补，不重绘整页。
 */
export function scheduleReconcileStreaming(delayMs = 300) {
  if (S.view !== "channel" || !C.id) return;
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => {
    reconcileTimer = 0;
    void reconcileStaleStreaming();
  }, delayMs);
}

async function reconcileStaleStreaming() {
  if (reconciling || S.view !== "channel" || !C.id) return;
  const id = C.id;
  const key = currentDraftKey();
  const streaming = C.messages.filter((m) => m.status === "streaming" || m.status === "waiting");
  if (!streaming.length) return;
  const minSeq = Math.min(...streaming.map((m) => m.seq ?? 0).filter((s) => s > 0));
  if (!Number.isFinite(minSeq)) return;
  reconciling = true;
  try {
    const data = await api(`/api/channels/${encodeURIComponent(id)}/messages?${topicQuery()}&afterSeq=${Math.max(0, minSeq - 1)}&limit=40`);
    if (S.view !== "channel" || currentDraftKey() !== key || !Array.isArray(data?.messages)) return;
    let changed = false;
    for (const incoming of data.messages) {
      const idx = C.messages.findIndex((x) => x.id === incoming.id);
      if (idx < 0) continue;
      const cur = C.messages[idx];
      if (!isNewerMessage(incoming, cur)) continue;
      if (cur.status === incoming.status && cur.text === incoming.text && (cur.steps?.length ?? 0) === (incoming.steps?.length ?? 0)) continue;
      C.messages[idx] = incoming;
      const entry = C.msgViews.get(incoming.id);
      if (entry?.root?.isConnected && entry.kind === "ai") {
        entry.m = incoming;
        patchChannelAi(entry);
        changed = true;
      } else if (entry?.root?.isConnected && entry.kind === "user") {
        entry.m = incoming;
        entry.root.querySelector(".ch-delivery")?.replaceWith(renderChannelQueueNote(incoming));
        entry.root.querySelector(".user-actions")?.replaceWith(renderChannelUserActions(incoming));
        changed = true;
      }
    }
    if (changed) {
      syncChannelTimeline();
      syncChannelBusy();
      afterChannelLayout();
    }
  } catch {
    // 静默容错，下次事件或重连再对齐
  } finally {
    reconciling = false;
  }
}

function hasOrphanStreaming() {
  const liveReplyIds = new Set((C.detail?.schedule ?? []).filter((t) => t.state !== "queued" && t.replyId).map((t) => t.replyId));
  return C.messages.some((m) => (m.status === "streaming" || m.status === "waiting") && !liveReplyIds.has(m.id));
}

function cleanupChannelDom() {
  clearTimeout(reconcileTimer);
  reconcileTimer = 0;
  closeSelectionActions();
  closeProfileSelection();
  saveChannelDraft();
  drafts.flush();
  cancelVoice();
  C.token++;
  C.loading = false;
  C.uploads = [];
  C.replyTo = null;
  C.selectedBots.clear();
  if (C.id) WS.raw({ t: "ch-unsub", channelId: C.id });
  C.ro?.disconnect();
  C.ro = null;
  C.nav?.destroy();
  C.nav = null;
  if (C.timelineInnerEl) {
    unmountOpenUI(C.timelineInnerEl);
    unmountDiagrams(C.timelineInnerEl);
  }
  C.el?.remove();
  C.drawerHostEl?.remove();
  C.el = null;
  C.timelineEl = null;
  C.timelineInnerEl = null;
  C.ixWrapEl = null;
  C.spacerEl = null;
  C.pinMessageId = null;
  C.pinNext = false;
  C.smoothUntil = 0;
  C.pendingScrollBottom = false;
  C.toBottomEl = null;
  C.composerHostEl = null;
  C.composerEl = null;
  C.targetBarEl = null;
  C.replyBarEl = null;
  C.chipsEl = null;
  C.fileInputEl = null;
  C.addBtnEl = null;
  C.modelSlotEl = null;
  C.micBtnEl = null;
  C.sendBtnEl = null;
  C.drawerHostEl = null;
  C.textareaEl = null;
  C.mentionPopEl = null;
  C.mentionState = null;
  C.slashState = null;
  C.drawerOpen = false;
  C.msgViews.clear();
  C.dirtyMsgs.clear();
  C.flushScheduled = false;
  ui.main?.classList.remove("channel-view");
}

export function leaveChannelView() {
  if (S.view === "channel") newDraft();
}

document.addEventListener("aim:leave-view", () => {
  if (C.el || C.id) {
    cleanupChannelDom();
    C.id = null;
    C.topicId = null;
    C.detail = null;
    C.messages = [];
    C.pending = [];
  }
});

// 触屏点群组消息才展开操作栏；点其它消息或空白处收起（与 messages.js 保持一致）。
document.addEventListener("click", (e) => {
  if (S.view !== "channel" || !C.timelineEl || !matchMedia("(hover: none)").matches) return;
  const message = C.timelineEl.contains(e.target) ? e.target.closest(".ch-msg-user, .ch-msg-ai") : null;
  if (
    message &&
    (e.target.closest("button, a, input, textarea, select, label, summary, [role='button'], [role='tab'], [role='switch'], [role='radio'], [contenteditable], .ai-actions, .user-actions") ||
      window.getSelection()?.isCollapsed === false)
  ) {
    return;
  }
  const wasOpen = message?.classList.contains("actions-open");
  for (const el of C.timelineEl.querySelectorAll(".actions-open")) el.classList.remove("actions-open");
  if (!wasOpen && message && !message.classList.contains("latest") && message.querySelector(".ai-actions, .user-actions:not([hidden])")) {
    message.classList.add("actions-open");
  }
});

export async function openChannel(channelId, topicId = null) {
  if (ui.settings && !(await ui.settings.close())) return;
  if (S.view === "channel" && C.id === channelId && C.topicId === topicId) {
    closeSide();
    C.follow = true;
    C.pinMessageId = null;
    C.smoothUntil = 0;
    C.pendingScrollBottom = true;
    return refreshCurrentChannel(true);
  }
  if (S.current) WS.raw({ t: "unsub", key: S.current });
  S.current = null;
  document.dispatchEvent(new Event("aim:leave-view"));

  S.view = "channel";
  S.items = [];
  S.turnAi = null;
  C.id = channelId;
  C.topicId = topicId;
  C.drawerMemTab = null;
  C.follow = true;
  C.pendingScrollBottom = true;
  C.pinMessageId = null;
  C.pinNext = false;
  C.smoothUntil = 0;
  C.msgViews.clear();
  C.dirtyMsgs.clear();

  setContentHash(`#channel/${encodeURIComponent(channelId)}` + (topicId ? "/" + encodeURIComponent(topicId) : ""));
  WS.presence();
  closeSide();

  ui.main.classList.remove("tasks-view");
  ui.main.classList.add("channel-view");

  mountChannelShell();
  autosizeChannelInput();
  WS.raw({ t: "ch-sub", channelId });
  renderTopbar();
  renderSidebar();

  await refreshCurrentChannel(true);
}

function nearChannelBottom(gap = 120) {
  const m = C.timelineEl;
  if (!m) return true;
  return m.scrollHeight - m.scrollTop - m.clientHeight < gap;
}

function updateChannelToBottomBtn() {
  if (C.toBottomEl) C.toBottomEl.hidden = nearChannelBottom(200);
}

function channelUserScrolled() {
  C.follow = false;
  C.smoothUntil = 0;
}

function fitChannelSpacer() {
  if (!C.spacerEl || !C.timelineEl) return;
  // 排队转执行、重连和群组刷新都会替换消息节点。定位跟随消息 ID，不持有旧节点。
  const entry = C.msgViews.get(C.pinMessageId);
  const pin = entry?.root;
  if (!pin?.isConnected || entry.m.seq <= C.detail?.channel.resetSeq) {
    C.pinMessageId = null;
    C.spacerEl.style.height = "0px";
    return;
  }
  const covered = Math.max(0, ui.topbar.getBoundingClientRect().bottom - C.timelineEl.getBoundingClientRect().top);
  const top = Math.max(0, pin.offsetTop - covered - 12);
  if (C.follow) {
    const contentH = (C.timelineInnerEl?.offsetHeight ?? 0) + (C.ixWrapEl?.offsetHeight ?? 0);
    const need = top + C.timelineEl.clientHeight - contentH;
    C.spacerEl.style.height = `${Math.max(0, Math.ceil(need))}px`;
  }
  return top;
}

const channelDetailsGuard = createDetailsScrollGuard({
  getScroller: () => C.timelineEl,
  getSpacer: () => C.spacerEl,
  isFollowing: () => !!C.follow,
  setFollowing: (v) => {
    C.follow = v;
    if (v) C.smoothUntil = 0;
  },
  stopFollowing: channelUserScrolled,
  fitSpacer: fitChannelSpacer,
  afterLayout: afterChannelLayout,
  updateToBottom: updateChannelToBottomBtn,
  isTailDetails: (details) => {
    if (!C.timelineInnerEl || !details) return false;
    const topMsg = details.closest(".ch-messages-inner > [data-msg-id]");
    if (!topMsg) return false;
    const topMsgs = [...C.timelineInnerEl.querySelectorAll(":scope > [data-msg-id]")];
    const idx = topMsgs.indexOf(topMsg);
    if (idx >= 0 && idx >= topMsgs.length - 2) return true;
    const entry = C.msgViews.get(topMsg.dataset.msgId);
    return !!entry && (entry.m?.status === "streaming" || entry.m?.status === "waiting");
  },
});

function afterChannelLayout() {
  if (!C.timelineEl) return;
  fitChannelSpacer();
  if (C.follow && performance.now() > C.smoothUntil) C.timelineEl.scrollTop = C.timelineEl.scrollHeight;
  updateChannelToBottomBtn();
}

/** 把刚发出的用户消息推到聊天窗口顶部，下面用留白撑住，回复增长时自然吃掉留白（与 messages.js 一致） */
function pinChannelToTop(messageId) {
  if (!C.timelineEl) return;
  C.pinMessageId = messageId;
  C.follow = true;
  fitChannelSpacer();
  C.smoothUntil = performance.now() + 450;
  C.timelineEl.scrollTo({ top: C.timelineEl.scrollHeight, behavior: "smooth" });
  setTimeout(afterChannelLayout, 460);
  updateChannelToBottomBtn();
}

function clampChannelUsers(entries) {
  const list = entries ?? [...C.msgViews.values()].filter((e) => e.kind === "user");
  clampUserBubbles(C.timelineInnerEl, list, { onToggle: channelUserScrolled });
}

function bindChannelFileDrop(el) {
  const accepts = (e) => e.dataTransfer?.types.includes("Files") && S.view === "channel" && C.composerEl?.isConnected && !C.detail?.channel?.archivedAt;
  const clear = () => C.composerEl?.classList.remove("drag");
  el.addEventListener("dragover", (e) => {
    if (!accepts(e)) return clear();
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    C.composerEl.classList.add("drag");
  });
  el.addEventListener("dragleave", (e) => {
    if (!el.contains(e.relatedTarget)) clear();
  });
  el.addEventListener("drop", (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    clear();
    void uploadChannelFiles([...e.dataTransfer.files]);
  });
}

function channelNavEntries() {
  if (S.view !== "channel" || !C.id) return [];
  let sawDivider = false;
  const list = [];
  for (const m of C.messages) {
    if (m.status === "divider") {
      if (list.length > 0) sawDivider = true;
      continue;
    }
    if (m.authorKind !== "user") continue;
    const entry = C.msgViews.get(m.id);
    if (!entry?.root?.isConnected) continue;
    list.push({
      el: entry.root,
      label: formatNavSnippet(m.text, m.attachments),
      dividerBefore: sawDivider,
    });
    sawDivider = false;
  }
  return list;
}

function mountChannelShell() {
  C.ro?.disconnect();
  C.nav?.destroy();
  C.nav = null;
  if (C.timelineInnerEl) {
    unmountOpenUI(C.timelineInnerEl);
    unmountDiagrams(C.timelineInnerEl);
  }
  C.el?.remove();
  C.drawerHostEl?.remove();
  C.timelineInnerEl = h("div", { class: "messages-inner ch-messages-inner" }, h("div", { class: "empty" }, starsLoader("lg")));
  C.timelineInnerEl.addEventListener("aloft:openui-action", (e) => {
    if (S.view !== "channel" || !C.id || !e.detail?.message) return;
    const msgEl = e.target instanceof Element ? e.target.closest("[data-msg-id]") : null;
    const replyToId = msgEl?.dataset?.msgId || undefined;
    const refMsg = replyToId ? C.msgViews.get(replyToId)?.m : null;
    // 明确绑定发起该 OpenUI 卡片的 Bot，避免表单内容里的 @ 提及劫持群组路由
    const targetBotIds = refMsg?.authorKind === "bot" && refMsg.authorId ? [refMsg.authorId] : undefined;
    e.preventDefault();
    e.detail.promise = sendChannelActionMessage(e.detail.message, replyToId, targetBotIds);
  });
  C.ixWrapEl = h("div", { class: "ch-ix-wrap" });
  C.spacerEl = h("div", { class: "messages-spacer", "aria-hidden": "true" });
  C.timelineEl = h("div", { class: "messages ch-messages ch-timeline" }, C.timelineInnerEl, C.ixWrapEl, C.spacerEl);
  registerSelectionActions(C.timelineEl, root => {
    const message = C.msgViews.get(root.dataset.msgId)?.m;
    if (!message) return;
    return {
      channelId: C.id, authorName: message.authorName,
      quote: (text, question) => quoteChannelMessage(message, text, question),
    };
  });
  bindScrollFollow(C.timelineEl, {
    isFollowing: () => !!C.follow,
    setFollowing: (v) => {
      C.follow = v;
      if (v) C.smoothUntil = 0;
    },
    stopFollowing: channelUserScrolled,
    onScroll: updateChannelToBottomBtn,
    isProgrammatic: () => performance.now() <= C.smoothUntil,
  });
  watchEarlierMessages(C.timelineEl, C.timelineInnerEl, () => C.follow);
  C.timelineInnerEl.addEventListener("load", () => {
    if (C.follow) afterChannelLayout();
  }, true);

  mountChannelComposer();
  C.drawerHostEl = h("div", { style: "display:contents" });
  C.nav = createMessageNav({
    scroller: C.timelineEl,
    getContextKey: () => (S.view === "channel" ? C.id : null),
    getEntries: channelNavEntries,
    isFollowing: () => C.follow,
    onUserJump: channelUserScrolled,
  });

  const stage = h("div", { class: "ch-stage" }, C.timelineEl, C.nav.el, C.composerHostEl);
  bindChannelFileDrop(stage);
  C.el = h("div", { class: "ch-shell" }, stage);
  ui.main.append(C.el);
  // 抽屉挂到 ui.layout 下（与 bot-drawer 一致），避免桌面端被绝对定位的 topbar 遮挡
  (ui.layout ?? ui.main).append(C.drawerHostEl);

  C.ro = new ResizeObserver(() => {
    clampChannelUsers();
    afterChannelLayout();
  });
  C.ro.observe(C.timelineEl);
  C.ro.observe(C.timelineInnerEl);
  C.ro.observe(C.ixWrapEl);
}

async function refreshCurrentChannel(scrollBottom = false) {
  if (S.view !== "channel" || !C.id) return;
  const id = C.id;
  const my = ++C.token;
  const pinAtRequest = C.pinMessageId;
  if (scrollBottom) C.pendingScrollBottom = true;
  C.loading = true;
  try {
    const data = await api(`/api/channels/${encodeURIComponent(id)}?${topicQuery()}`);
    if (my !== C.token || S.view !== "channel") return;
    if (C.topicId && !currentTopicState(data.channel) && !data.pending?.some(inCurrentTopic)) {
      return openChannel(id);
    }
    // 刷新途中刚收到本人新消息，旧快照不能覆盖它。仅在新定位晚于快照时重新读取。
    const pinned = C.msgViews.get(C.pinMessageId)?.m;
    if (pinAtRequest !== C.pinMessageId && pinned && pinned.seq > data.channel.latestSeq) {
      return refreshCurrentChannel(false);
    }
    const wantBottom = scrollBottom || C.pendingScrollBottom;
    C.pendingScrollBottom = false;
    if (Number.isFinite(data.serverTime)) setServerTime(data.serverTime);
    const prevChannelId = C.detail?.channel?.id;
    const prevResetSeq = C.detail?.channel?.resetSeq;
    const editing = C.detail?.channel.isOwner === data.channel.isOwner
      && C.drawerHostEl?.querySelector(".sheet-form:is([data-dirty], :focus-within)");
    const prevById = prevChannelId === id ? new Map(C.messages.map((m) => [m.id, m])) : null;
    C.detail = data;
    C.messages = (data.messages ?? []).filter(inCurrentTopic).map((incoming) => {
      const prev = prevById?.get(incoming.id);
      return prev && !isNewerMessage(incoming, prev) ? prev : incoming;
    });
    C.hasMore = !!data.hasMore;
    C.pending = data.pending ?? [];
    // 同步侧栏里的摘要
    const idx = (S.botChannels ?? []).findIndex((c) => c.id === data.channel.id);
    if (idx >= 0) S.botChannels[idx] = data.channel;
    else (S.botChannels ??= []).unshift(data.channel);

    if (data.channel.archivedAt) {
      discardChannelDraft(id, C.topicId);
    } else {
      const members = new Set((data.channel.bots ?? []).filter((bot) => !bot.unavailableReason).map((bot) => bot.botId));
      if (!members.has(channelRoutes.get(currentRouteKey()))) channelRoutes.delete(currentRouteKey());
      const selected = [...C.selectedBots].filter((botId) => members.has(botId));
      if (selected.length !== C.selectedBots.size) {
        C.selectedBots = new Set(selected);
        saveChannelDraft();
      }
    }
    if (wantBottom) {
      C.follow = true;
      C.smoothUntil = 0;
    }
    const anchor = !wantBottom && !C.follow ? captureChannelScrollAnchor() : null;
    const canPatchInPlace = !scrollBottom && prevChannelId === id && prevResetSeq === data.channel.resetSeq && C.msgViews.size > 0 && C.messages.length > 0;
    renderChannelTopbarExtra();
    if (canPatchInPlace) syncChannelMessagesInPlace();
    else renderTimeline();
    renderChannelInteractions();
    renderChannelComposer();
    autosizeChannelInput();
    if (!editing) renderChannelDrawer();
    scheduleSidebar();

    if (wantBottom) scrollTimelineToBottom(true);
    else if (C.follow) afterChannelLayout();
    else {
      if (anchor) restoreChannelScrollAnchor(anchor);
      updateChannelToBottomBtn();
    }
    const last = C.messages.at(-1);
    if (last) markCurrentRead(last.seq);
  } catch (err) {
    if (my === C.token && C.timelineInnerEl) {
      fill(C.timelineInnerEl, h("div", { class: "empty" }, `加载群组失败：${err.message}`));
    }
  } finally {
    if (my === C.token) C.loading = false;
  }
}

function markCurrentRead(seq) {
  const { id, topicId } = C;
  const sideCh = (S.botChannels ?? []).find((x) => x.id === id);
  let changed = false;
  for (const ch of new Set([C.detail?.channel, sideCh])) {
    const state = currentTopicState(ch);
    if (state?.unreadCount) {
      ch.unreadCount = Math.max(0, ch.unreadCount - state.unreadCount);
      state.unreadCount = 0;
      changed = true;
    }
  }
  if (changed) scheduleSidebar();
  void api(`/api/channels/${encodeURIComponent(id)}/read`, {
    method: "POST", body: { seq, topicId: topicId ?? "main" },
  }).catch(() => {});
}

function captureChannelScrollAnchor() {
  if (!C.timelineEl) return null;
  const viewTop = C.timelineEl.getBoundingClientRect().top;
  for (const m of C.messages) {
    const el = C.msgViews.get(m.id)?.root;
    if (!el?.isConnected) continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > viewTop + 12) return { id: m.id, offset: rect.top - viewTop };
  }
  return null;
}

function restoreChannelScrollAnchor(anchor) {
  if (!anchor || !C.timelineEl) return;
  const el = C.msgViews.get(anchor.id)?.root;
  if (!el?.isConnected) return;
  const viewTop = C.timelineEl.getBoundingClientRect().top;
  const delta = el.getBoundingClientRect().top - viewTop - anchor.offset;
  if (Math.abs(delta) > 1) C.timelineEl.scrollTop += delta;
}

function scrollTimelineToBottom(forceFollow = false) {
  if (forceFollow) {
    C.follow = true;
    C.smoothUntil = 0;
  }
  afterChannelLayout();
  requestAnimationFrame(() => {
    if (!C.follow) return;
    afterChannelLayout();
    requestAnimationFrame(() => {
      if (C.follow) afterChannelLayout();
    });
  });
}

// ---------- 顶栏（与 Bot / 普通聊天共用同一套 topbar.css / mobile.css 布局） ----------

const CH_CARD_OPEN_MS = 250;
const CH_CARD_CLOSE_MS = 200;
const chHoverCard = { timer: 0, pinned: false };

function scheduleChannelCardClose() {
  clearTimeout(chHoverCard.timer);
  chHoverCard.timer = setTimeout(() => {
    if (!chHoverCard.pinned && ui.menu?.dataset.for === "channel-info") closeMenu();
  }, CH_CARD_CLOSE_MS);
}

function renderChannelInfoCardBody(pop, ch) {
  const row = (label, ...value) => h("div", { class: "ec-row" }, h("span", { class: "ec-label" }, label), h("span", { class: "ec-value" }, ...value));
  const bots = ch.bots ?? [];
  const lead = bots.find((b) => b.isLead) ?? bots[0];
  const subText = [
    ch.isShared ? `共享群组（${ch.userCount} 人）` : "群组",
    bots.length ? `${bots.length} 个 Bot` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const cwd = ch.cwd || S.workspaceRoot || "";
  const modelText = lead?.model ? [lead.model, lead.effort ? ` · ${lead.effort}` : ""].join("") : null;
  fill(
    pop,
    h(
      "div",
      { class: "ec-head" },
      renderChannelBadge(ch, "ec-avatar"),
      h("div", { class: "ec-name" }, h("b", {}, ch.name), h("span", { class: "ec-sub" }, subText)),
    ),
    ch.title ? h("div", { class: "ec-desc" }, ch.title) : null,
    h(
      "div",
      { class: "ec-rows" },
      bots.length
        ? row("成员", bots.map((b) => (bots.length > 1 && b.isLead ? `${b.name}（负责人）` : b.name)).join("、"))
        : null,
      bots.length === 1 && lead?.agent ? row("引擎", agentLabel(lead.agent)) : null,
      bots.length === 1 && modelText ? row("模型", modelText) : null,
      cwd ? row("工作目录", h("span", { class: "ec-cwd", title: cwd }, cwd)) : null,
      row("记忆", ch.isolated ? "群组隔离" : "与个人共享"),
      bots.length > 1 ? row("路由", ch.autoRoute ? "负责人智能路由" : "默认由负责人回复") : null,
    ),
    renderUsageBlock(ch.usage, { title: "本群组 Token", emptyText: "本群组还没有 token 用量记录" }),
  );
}

function openChannelInfoCard(anchor, ch, pinned) {
  if (!ch || !anchor?.isConnected) return;
  const pop = showPopover(anchor, { place: "below", align: "left" });
  pop.dataset.for = "channel-info";
  pop.classList.add("expert-card");
  chHoverCard.pinned = pinned;
  pop.onpointerenter = () => clearTimeout(chHoverCard.timer);
  pop.onpointerleave = (e) => {
    if (e.pointerType === "mouse") scheduleChannelCardClose();
  };
  renderChannelInfoCardBody(pop, ch);
  placePopover(pop, anchor);
  // 异步拉取最新摘要（确保刚回复完后的 Token 用量实时准确）
  const chId = ch.id;
  void api(`/api/channels/${encodeURIComponent(chId)}`)
    .then((data) => {
      if (!data?.channel) return;
      if (C.id === chId && C.detail) C.detail.channel = data.channel;
      if (!pop.isConnected || ui.menu !== pop) return;
      renderChannelInfoCardBody(pop, data.channel);
      placePopover(pop, anchor);
    })
    .catch(() => {});
}

function channelAvatarButton(ch, reset) {
  const btn = h(
    "button",
    {
      type: "button",
      class: "conv-expert-icon",
      "aria-label": `群组：${ch.name}`,
      onclick: (e) => {
        clearTimeout(chHoverCard.timer);
        handleAvatarClick(e, `channel:${ch.id}`, (anchor) => {
          if (S.view !== "channel" || C.id !== ch.id) return;
          if (ui.menu?.dataset.for === "channel-info" && !chHoverCard.pinned) {
            chHoverCard.pinned = true;
            return;
          }
          if (ui.menu?.dataset.for === "channel-info") return closeMenu();
          openChannelInfoCard(anchor, ch, true);
        }, reset);
      },
      onpointerenter: (e) => {
        if (e.pointerType !== "mouse") return;
        clearTimeout(chHoverCard.timer);
        if (ui.menu?.dataset.for === "channel-info") return;
        chHoverCard.timer = setTimeout(() => openChannelInfoCard(btn, ch, false), CH_CARD_OPEN_MS);
      },
      onpointerleave: (e) => {
        if (e.pointerType === "mouse") scheduleChannelCardClose();
      },
    },
    renderChannelBadge(ch, "in-topbar"),
  );
  return btn;
}

let topicBar;
async function selectChannelTopic(channelId, topicId) {
  if (C.id !== channelId) return;
  await openChannel(channelId, topicId);
  if (C.id === channelId && C.topicId === topicId) C.textareaEl?.focus({ preventScroll: true });
}

async function changeChannelTopic(ch, method, id, body) {
  const path = `/api/channels/${encodeURIComponent(ch.id)}/topics`;
  const topics = ch.topics ?? [];
  const previous = C.topicId;
  try {
    const result = await api(path + (id ? "/" + encodeURIComponent(id) : ""), { method, body });
    const removed = method === "DELETE" || body?.archived;
    if (method === "DELETE") discardChannelDraft(ch.id, id);
    if (C.id !== ch.id || C.topicId !== previous) return;
    if (removed && previous === id) {
      const i = topics.findIndex(t => t.id === id);
      await selectChannelTopic(ch.id, topics[i + 1]?.id ?? topics[i - 1]?.id ?? null);
    } else if (method === "POST" || body?.archived === false) {
      await selectChannelTopic(ch.id, result.topic.id);
    } else await refreshCurrentChannel();
  } catch (err) { toast(err.message); }
}

export function channelSessionTabs() {
  if (!C.id || S.view !== "channel") return null;
  const ch = S.botChannels?.find(x => x.id === C.id) ?? C.detail?.channel;
  if (!ch) return null;
  topicBar ??= createSessionTabs();
  const path = `/api/channels/${encodeURIComponent(ch.id)}/topics`;
  const topics = ch.topics ?? [];
  const select = (id) => selectChannelTopic(ch.id, id);
  const change = (method, id, body) => changeChannelTopic(ch, method, id, body);
  const create = mode => change("POST", null, { mode });
  const remove = async topic => {
    if (!await confirmDialog({ title: "删除话题？", message: `「${topic.title}」中的任务会停止，聊天记录将永久删除。`, confirmText: "删除", danger: true })) return;
    await change("DELETE", topic.id);
  };
  const status = t => ({ busy: !!t?.busy, pending: !!t?.pendingCount, unread: !!t?.unreadCount });
  const tabs = [{ id: null, title: "主频道", fixed: true, ...status(ch.mainState) },
    ...topics.map(t => ({
      id: t.id, title: t.title, canDelete: t.canDelete, ...status(t),
      icon: { read: "eye", ask: "help" }[t.mode], hint: { read: "只读话题", ask: "独立问答" }[t.mode],
    }))];
  if (C.topicId && !tabs.some(t => t.id === C.topicId) && C.pending.some(inCurrentTopic)) {
    tabs.push({ id: C.topicId, title: "已归档话题", fixed: true, pending: true });
  }
  topicBar.update({
    tabs, activeId: C.topicId, noun: "话题", label: "群组话题", onSelect: select,
    onCreate: () => create("topic"),
    createOptions: ch.canReadOnlyTopic ? [
      { label: "新建并行话题", shortLabel: "并行话题", icon: "plus", onclick: () => create("topic") },
      { label: "新建只读话题", shortLabel: "只读话题", icon: "eye", onclick: () => create("read") },
      { label: "新建独立问答", shortLabel: "独立问答", icon: "help", onclick: () => create("ask") },
    ] : null,
    onRename: (id, title) => change("PATCH", id, { title }),
    onClose: id => change("PATCH", id, { archived: true }),
    onDelete: id => remove(topics.find(t => t.id === id)),
    hasHistory: !!ch.archivedTopicCount,
    loadHistory: ch.archivedTopicCount ? async () => {
      const data = await api(path + "?archived=1");
      return data.topics.sort((a, b) => b.archivedAt - a.archivedAt).map((t) => ({
        id: t.id, title: t.title, canDelete: t.canDelete,
        onRestore: () => void change("PATCH", t.id, { archived: false }),
        onDelete: t.canDelete ? () => void remove(t) : null,
      }));
    } : null,
  });
  return topicBar;
}

export function renderChannelTopbar() {
  const ch = currentChannelSummary();
  if (!ch) return h("span", { class: "conv-name" }, "群组");
  return h("span", { class: "conv-name", title: ch.name }, ch.name);
}

async function channelSessionAction(ch, action) {
  try {
    const data = await api(`/api/channels/${encodeURIComponent(ch.id)}/${action}`, { method: "POST" });
    if (action === "reset") discardChannelDraft(ch.id);
    if (C.id !== ch.id) return;
    await openChannel(ch.id);
    toast(action === "reset" ? "已开启新对话" : `已压缩 ${data.compactedCount ?? 0} 条消息`);
  } catch (err) {
    toast(err.message);
  }
}

export function renderChannelTopActions() {
  const ch = currentChannelSummary();
  if (!ch) return null;
  const reset = () => channelSessionAction(ch, "reset");
  return h(
    "div",
    { class: "top-actions", role: "group", "aria-label": "群组操作" },
    channelAvatarButton(ch, reset),
    h(
      "button",
      {
        type: "button",
        class: "icon-btn top-more",
        title: "更多",
        "aria-label": "更多",
        onclick: (e) => {
          const cur = currentChannelSummary() ?? ch;
          const moreBtn = e.currentTarget;
          openTopMore(moreBtn, [
            { label: "新建并行话题", icon: "plus", onclick: () => void changeChannelTopic(cur, "POST", null, { mode: "topic" }) },
            ...(cur.canReadOnlyTopic ? [
              { label: "新建只读话题", icon: "eye", onclick: () => void changeChannelTopic(cur, "POST", null, { mode: "read" }) },
              { label: "新建独立问答", icon: "help", onclick: () => void changeChannelTopic(cur, "POST", null, { mode: "ask" }) },
            ] : []),
            ...(cur.archivedTopicCount > 0 ? [{
              label: "已归档话题",
              icon: "clock",
              detail: h("span", { class: "top-menu-count" }, String(cur.archivedTopicCount)),
              onclick: () => void channelSessionTabs()?.openHistory(moreBtn),
            }] : []),
            "sep",
            { label: "开启新对话", icon: "chat", onclick: reset },
            { label: "压缩上下文", icon: "outline", onclick: () => void channelSessionAction(cur, "compact") },
            "sep",
            { label: C.drawerOpen ? "收起群组设置" : "群组设置", icon: "gear", onclick: () => toggleChannelDrawer(!C.drawerOpen, "settings") },
            { label: "成员 Bot", icon: "spark", onclick: () => toggleChannelDrawer(true, "bots") },
            { label: "状态本与记忆", icon: "notebook", onclick: () => toggleChannelDrawer(true, "memory") },
            { label: "定时与任务", icon: "clock", onclick: () => toggleChannelDrawer(true, "tasks") },
          ]);
        },
      },
      icon("more"),
    ),
  );
}

function renderChannelTopbarExtra() {
  if (S.view === "channel") renderTopbar();
}

export function toggleChannelDrawer(open, tab) {
  return leaveSheet(C.drawerHostEl, () => {
    closeProfileSelection();
    const previous = C.drawerOpen && C.drawerTab;
    C.drawerOpen = open ?? !C.drawerOpen;
    C.drawerTab = tab || "settings";
    renderChannelDrawer();
    renderChannelTopbarExtra();
    if (C.drawerOpen && C.drawerHostEl) focusSheetPage(C.drawerHostEl, C.drawerTab === "settings" && channelPages[previous]);
    else ui.topbar?.querySelector(".top-more")?.focus();
  });
}

function quoteChannelMessage(message, quoteText, question) {
  if (!C.textareaEl || sendingChannels.has(currentDraftKey()) || C.detail?.channel.archivedAt) return false;
  const { id, authorName, text } = message;
  C.replyTo = { id, authorName, text, quoteText };
  saveChannelDraft();
  syncChannelReplyBar();
  appendQuestion(C.textareaEl, question);
  return true;
}

// ---------- 时间线渲染 ----------

function renderWelcomeCard() {
  const ch = C.detail?.channel;
  if (!ch) return null;
  return h(
    "div",
    { class: "empty hero ch-empty" },
    renderChannelBadge(ch, "lg"),
    h("h2", {}, ch.name),
    ch.title ? h("div", { class: "hero-sub" }, ch.title) : null,
  );
}

function renderReplyQuote({ replyToId, quoteText }, isUser = false) {
  if (!replyToId) return null;
  const source = C.msgViews.get(replyToId);
  const ref = source?.m ?? C.messages.find(x => x.id === replyToId);
  if (!ref && !quoteText) return null;
  const snippet = (quoteText || ref?.text || "").replace(/\s+/g, " ").trim().slice(0, 160) || "[附件]";
  const label = ref ? `回复 ${ref.authorName}` : "引用";
  return h(ref ? "button" : "div", {
    class: `ch-reply-quote${isUser ? " is-user" : ""}`,
    title: ref ? "定位原消息" : "原消息尚未加载",
    onclick: ref ? () => {
      const target = C.msgViews.get(replyToId)?.root;
      if (!target) return;
      channelUserScrolled();
      for (let el = target.parentElement; el; el = el.parentElement) {
        if (el.matches("details.ch-collab")) el.open = true;
      }
      target.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
      target.classList.add("quote-highlight");
      clearTimeout(target.highlightTimer);
      target.highlightTimer = setTimeout(() => target.classList.remove("quote-highlight"), 1600);
    } : null,
  }, `${label}：${snippet}`);
}

function isChannelSupplement(m) {
  return m?.authorKind === "user" && Boolean(m.taskId && m.replyToId);
}

/**
 * 群组顶层时间线排序：
 * 中途补充（steer）在落库时比正在流式输出的 Bot 占位消息拿到更大的 seq；
 * 展示时将其归位到目标 Bot 回复紧上方，保持「原消息 → 补充 → Bot 最终回复」的因果顺序。
 */
function orderChannelTopEntries(messages, msgViews) {
  const topEntries = messages.map((m) => msgViews.get(m.id)).filter((e) => e && !e.nested);
  const topIds = new Set(topEntries.map((e) => e.m.id));
  const supplementsByTarget = new Map();
  for (const entry of topEntries) {
    if (!isChannelSupplement(entry.m)) continue;
    const targetId = entry.m.replyToId;
    if (!targetId || targetId === entry.m.id || !topIds.has(targetId)) continue;
    const list = supplementsByTarget.get(targetId) ?? [];
    list.push(entry);
    supplementsByTarget.set(targetId, list);
  }
  if (!supplementsByTarget.size) return topEntries;
  const relocated = new Set();
  for (const list of supplementsByTarget.values()) {
    for (const e of list) relocated.add(e.m.id);
  }
  const ordered = [];
  for (const entry of topEntries) {
    if (relocated.has(entry.m.id)) continue;
    const sups = supplementsByTarget.get(entry.m.id);
    if (sups) ordered.push(...sups);
    ordered.push(entry);
  }
  return ordered;
}

function syncChannelTimeline() {
  if (!C.timelineInnerEl) return;
  syncChannelCollaboration(C.messages, C.msgViews, C.timelineInnerEl, patchChannelAi);
  const orderedTop = orderChannelTopEntries(C.messages, C.msgViews);
  if (orderedTop.length) {
    const moreBtn = C.timelineInnerEl.querySelector(":scope > .history-more");
    placeChildren(C.timelineInnerEl, [moreBtn, ...orderedTop.map((e) => e.root)]);
  }
  refreshDelegationMonitors();
  let latestId = null;
  for (let i = orderedTop.length - 1; i >= 0; i--) {
    const m = orderedTop[i].m;
    if (m.authorKind === "user") break;
    if ((m.authorKind === "bot" || m.authorKind === "task") && m.status !== "streaming") {
      latestId = m.id;
      break;
    }
  }
  for (const [id, entry] of C.msgViews) {
    if (entry.kind === "ai") entry.root.classList.toggle("latest", id === latestId);
  }
  C.nav?.schedule();
}

function patchChannelAi(entry) {
  const m = entry.m;
  const v = entry.v;
  const working = m.status === "streaming";
  const isBot = m.authorKind === "bot";
  const botInfo = isBot ? findBotInChannel(m.authorId) : null;

  if (!v.head) {
    const avatar = isBot && botInfo
      ? renderBotAvatar({ name: botInfo.name, avatar: botInfo.avatar, expert: botInfo.expert })
      : h("span", { class: "ch-ai-avatar-fallback" }, isBot ? (m.authorName || "B").slice(0, 1) : "⏰");
    v.head = h(
      "div",
      { class: "ch-ai-head" },
      avatar,
      h("span", { class: "ch-ai-author" }, m.authorName),
      m.authorKind === "task" ? h("span", { class: "ch-task-pill" }, "定时任务") : null,
    );
  }

  v.replyQuote = entry.relation ? null : renderReplyQuote(m, false);
  if (entry.relation) {
    v.role ??= h("span", { class: "ch-collab-role" });
    v.role.textContent = entry.relation.collaboration.kind === "transfer" ? "接手处理" : `回复${entry.relation.authorName}`;
    if (!v.role.parentNode) v.head.append(v.role);
  } else {
    v.role?.remove();
  }
  const group = collaborationBlock(entry);
  const introLength = group ? m.introLength || 0 : 0;

  syncStepsView(v, m.steps, {
    working,
    open: entry.stepsOpen ?? false,
    onSummaryClick: (details, summary) => channelDetailsGuard.beforeToggle(details, summary),
    onToggle: (open, details, summary) => {
      entry.stepsOpen = open;
      channelDetailsGuard.onToggle(open, details, summary, { live: entry.m.status === "streaming" });
    },
  });

  const enhance = m.convKey ? (box, opts) => linkReplyFiles(box, { ...opts, convKey: m.convKey }) : undefined;
  if (introLength) {
    v.intro ??= h("div", { class: "md" });
    const intro = m.text.slice(0, introLength);
    if (v.introText !== intro) {
      v.introText = intro;
      patchMarkdown(v.intro, intro, { enhance, groupImages: !!enhance });
    }
  }
  const body = m.text?.slice(introLength);
  if (body) {
    if (!v.body) v.body = h("div", { class: "md" });
    patchMarkdown(v.body, body, { live: working, enhance, groupImages: !!enhance });
  } else {
    v.body = null;
  }

  const attKey = (m.attachments ?? []).map((a) => `${a.path}:${a.name}`).join("|");
  if (v.attKey !== attKey) {
    v.attKey = attKey;
    v.atts = renderAttachmentList(m.attachments, { align: "start" });
  }

  syncThinkingView(v, {
    working: working && !entry.transferred,
    hasContent: !!(m.text || m.steps?.length || group),
    startAt: m.createdAt,
  });

  if (m.status === "error") {
    const errText = m.text ? "本轮执行出错" : "执行失败，未能生成回复";
    if (!v.error || v.error.textContent !== errText) v.error = h("div", { class: "error-box" }, errText);
  } else {
    v.error = null;
  }

  if (m.status === "cancelled") {
    v.cancelled ??= h("div", { class: "footer-note" }, "已停止");
  } else {
    v.cancelled = null;
  }

  const modelLabel = isBot && (m.model || m.engine)
    ? composerModelLabel(m.engine || botInfo?.agent || "claude", modelName(m.engine || botInfo?.agent || "claude", m.model) || m.model || agentLabel(m.engine))
    : "";
  if (working || m.status === "waiting") {
    v.actions = null;
  } else if (!v.actions || v.actionsText !== m.text || v.actionsFooter !== m.footer || v.actionsAt !== m.createdAt || v.actionsModel !== modelLabel) {
    v.actionsText = m.text;
    v.actionsFooter = m.footer;
    v.actionsAt = m.createdAt;
    v.actionsModel = modelLabel;
    v.actions = renderReplyActions(m.text, m.createdAt, m.footer, { quote: () => quoteChannelMessage(m), model: modelLabel });
  }

  placeChildren(entry.root, [
    v.head, v.replyQuote, introLength && v.intro, group, group && v.resume,
    v.steps, v.body, v.atts, v.thinking, v.error, v.cancelled, v.actions,
  ]);
}

async function jumpQueuedChannelMessage(msgId, btn, taskId, blockerIds) {
  if (!C.id || !msgId) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/channels/${encodeURIComponent(C.id)}/messages/${encodeURIComponent(msgId)}/jump?taskId=${encodeURIComponent(taskId)}`, {
      method: "POST",
      body: { blockerIds },
    });
    if (res?.message) toast(res.message);
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(err.message);
  }
}

async function cancelQueuedChannelMsg(m, btn, taskId) {
  if (!C.id || !m?.id) return;
  const channelId = C.id;
  const sure = await confirmDialog({
    title: "撤销排队并编辑这条消息？",
    message: "只撤销这个 Bot 的排队项。文字将放回输入框，其他 Bot 继续处理。",
    confirmText: "撤销并编辑",
  });
  if (!sure || C.id !== channelId || !inCurrentTopic(m)) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(m.id)}/cancel-queued?taskId=${encodeURIComponent(taskId)}`, {
      method: "POST",
      body: {},
    });
    const text = res?.draft?.text ?? m.text ?? "";
    const restoredUploads = Array.isArray(res?.draft?.uploads) ? res.draft.uploads : [];
    if (C.id !== channelId || !inCurrentTopic(m)) return;
    if (C.textareaEl && (text || restoredUploads.length > 0)) {
      if (m.replyToId) {
        const ref = C.msgViews.get(m.replyToId)?.m;
        C.replyTo = { id: m.replyToId, text: ref?.text, authorName: ref?.authorName, quoteText: m.quoteText };
        syncChannelReplyBar();
      }
      C.selectedBots = new Set(res.draft.targetBotIds);
      syncChannelTargetBar();
      if (text) {
        C.textareaEl.value = C.textareaEl.value.trim() ? `${C.textareaEl.value}\n${text}` : text;
        autosizeChannelInput();
      }
      if (restoredUploads.length > 0) {
        const existing = new Set(C.uploads.map((u) => u.id));
        const next = [...C.uploads, ...restoredUploads.filter((u) => u?.id && !existing.has(u.id))];
        const key = currentDraftKey();
        drafts.setUploads(key, next);
        refreshChannelUploads(key);
      }
      saveChannelDraft();
      syncChannelSendBtn();
      C.textareaEl.focus();
    }
    toast(res?.draft?.missing > 0 ? "已撤销排队，部分附件已被清理请重新添加" : "已撤销排队，内容已放回输入框");
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(err.message);
  }
}

function taskLabel(task) {
  const bot = findBotInChannel(task.botId)?.name ?? "Bot";
  const prompt = C.msgViews.get(task.messageId)?.m.text ?? "";
  return bot + " · " + (prompt.slice(0, 16) || task.taskId.slice(-5));
}

async function stopOneTask(task) {
  try {
    await api(`/api/channels/${encodeURIComponent(C.id)}/tasks/${encodeURIComponent(task.taskId)}/stop`, {
      method: "POST", body: {},
    });
  } catch (err) { toast(err.message); }
}

async function inspectDelegationTask(d, btn) {
  const channelId = C.id;
  if (!channelId || !d?.taskId) return;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "巡检中…";
  }
  try {
    const res = await api(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(d.taskId)}/inspect`, {
      method: "POST",
      body: {},
    });
    const v = res?.result;
    if (v?.summary) {
      const prefix = v.verdict === "ok" ? "巡检正常" : v.verdict === "steer" ? "已发出纠偏" : "已叫停任务";
      toast(`${v.byBotName}${prefix}：${v.summary}`, 5000);
    }
  } catch (err) {
    toast(err.message);
  } finally {
    if (btn?.isConnected) {
      btn.disabled = false;
      btn.textContent = "让主 Bot 检查";
    }
  }
}

function steerDelegationTask(d) {
  const channelId = C.id;
  if (!channelId || !d?.taskId) return;
  const botName = findBotInChannel(d.botId)?.name ?? "子 Bot";
  const ta = h("textarea", {
    class: "input",
    rows: 3,
    placeholder: `输入发给 ${botName} 的纠偏或补充指令（不打断当前上下文）…`,
  });
  let close;
  const sendBtn = h(
    "button",
    {
      type: "button",
      class: "btn primary",
      onclick: async () => {
        const text = ta.value.trim();
        if (!text) return toast("请输入补充指令");
        sendBtn.disabled = true;
        try {
          await api(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(d.taskId)}/steer`, {
            method: "POST",
            body: { text },
          });
          toast(`已向 ${botName} 注入纠偏指令`);
          close?.();
        } catch (err) {
          sendBtn.disabled = false;
          toast(err.message);
        }
      },
    },
    "发送纠偏",
  );
  ta.onkeydown = (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      sendBtn.click();
    }
  };
  close = modal({
    title: `向 ${botName} 补充纠偏`,
    body: h("div", { class: "stack" }, ta),
    foot: [h("button", { type: "button", class: "btn ghost", onclick: () => close?.() }, "取消"), sendBtn],
  });
  setTimeout(() => ta.focus(), 30);
}

function refreshDelegationMonitors() {
  syncDelegationMonitors(C.msgViews, C.detail?.delegations ?? [], {
    currentUserId: S.user?.id,
    onInspect: inspectDelegationTask,
    onSteer: steerDelegationTask,
    onStop: async (d, btn) => {
      if (btn) btn.disabled = true;
      await stopOneTask(d);
    },
  });
}

async function steerQueuedChannelMsg(m, queuedTask, runningTask, btn) {
  const channelId = C.id;
  if (!channelId || !m?.id || !queuedTask?.taskId || !runningTask?.taskId) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(m.id)}/cancel-queued?taskId=${encodeURIComponent(queuedTask.taskId)}`, {
      method: "POST",
      body: {},
    });
    const text = (res?.draft?.text ?? m.text ?? "").trim();
    if (!text) return;
    try {
      await api(`/api/channels/${encodeURIComponent(channelId)}/tasks/${encodeURIComponent(runningTask.taskId)}/steer`, {
        method: "POST",
        body: { text },
      });
      toast("已补充到当前回复");
    } catch (err) {
      if (C.id === channelId && inCurrentTopic(m) && C.textareaEl) {
        C.textareaEl.value = C.textareaEl.value.trim() ? `${C.textareaEl.value}\n${text}` : text;
        autosizeChannelInput();
        saveChannelDraft();
        syncChannelSendBtn();
      }
      toast(err.message);
    }
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(err.message);
  }
}

async function requeueChannelMsgWithMode(m, queuedTask, mode, btn) {
  const channelId = C.id;
  if (!channelId || !m?.id || !queuedTask?.taskId) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(m.id)}/cancel-queued?taskId=${encodeURIComponent(queuedTask.taskId)}`, {
      method: "POST",
      body: {},
    });
    const text = (res?.draft?.text ?? m.text ?? "").trim();
    if (!text) return;
    try {
      const sent = await api(`/api/channels/${encodeURIComponent(channelId)}/messages`, {
        method: "POST",
        body: { text, mode, targetBotIds: [queuedTask.botId] },
      });
      if (C.id === channelId && inCurrentTopic(m) && sent.userMessage.topicId) {
        await openChannel(channelId, sent.userMessage.topicId);
      }
    } catch (err) {
      if (C.id === channelId && inCurrentTopic(m) && C.textareaEl) {
        C.textareaEl.value = C.textareaEl.value.trim() ? `${C.textareaEl.value}\n${text}` : text;
        autosizeChannelInput();
        saveChannelDraft();
        syncChannelSendBtn();
      }
      toast(err.message);
    }
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(err.message);
  }
}

function renderChannelUserActions(m) {
  const schedule = C.detail?.schedule ?? [];
  const active = schedule.filter((t) => t.messageId === m.id);
  const hasQueued = m.status === "queued" || active.some((t) => t.state === "queued");
  const myRunning = m.authorId === S.user?.id ? active.filter((t) => t.state !== "queued" && !t.stopping) : [];
  return h(
    "div",
    { class: "user-actions", hidden: hasQueued },
    ...myRunning.map((task) => {
      const name = findBotInChannel(task.botId)?.name ?? "Bot";
      const label = `停止 ${name}`;
      return h(
        "button",
        {
          type: "button",
          class: "icon-btn",
          "data-tip": label,
          "aria-label": label,
          onclick: () => void stopOneTask(task),
        },
        icon("stopCircle"),
      );
    }),
    h("button", { type: "button", class: "icon-btn", "data-tip": "引用回复", "aria-label": "引用回复", onclick: () => quoteChannelMessage(m) }, icon("reply")),
    m.text ? h("button", { type: "button", class: "icon-btn", "data-tip": "复制", "aria-label": "复制", onclick: () => copyText(m.text) }, icon("copy")) : null,
  );
}

function renderChannelQueueNote(m) {
  const controls = [];
  if (m.taskId) {
    const targetName =
      findBotInChannel(m.targetBotIds?.[0])?.name
      ?? (m.replyToId ? (C.msgViews.get(m.replyToId)?.m?.authorName ?? C.messages.find((x) => x.id === m.replyToId)?.authorName) : null);
    controls.push(h("span", { class: "ch-delivery-meta" }, targetName ? `补充给 ${targetName}` : "已补充"));
  }
  const schedule = C.detail?.schedule ?? [];
  const active = schedule.filter((t) => t.messageId === m.id);
  const mine = m.authorId === S.user?.id;
  const plain = !m.attachments?.length && !m.replyToId && !!m.text?.trim();
  for (const task of active) {
    const busy = task.state !== "queued";
    // 运行中的操作收在 hover .user-actions 里，气泡下方不常驻冗余状态
    if (busy && !task.stopping) continue;
    const name = findBotInChannel(task.botId)?.name ?? "Bot";
    if (task.stopping) {
      controls.push(h("div", { class: "queue-note" }, h("span", {}, `${name} · 正在停止…`)));
      continue;
    }
    const runningPeer = mine && plain
      ? schedule.find((t) => inCurrentTopic(t) && t.botId === task.botId && t.state === "running" && !t.stopping && t.canSteer && t.actorId === S.user?.id)
      : null;
    const canAsk = mine && plain && !m.topicId && ["claude", "codex"].includes(findBotInChannel(task.botId)?.agent);
    const canReadOnly = canAsk && task.reason?.startsWith("等待共享目录");
    const actions = mine
      ? h(
          "span",
          { class: "queue-actions" },
          runningPeer
            ? h("button", { type: "button", class: "icon-btn", "data-tip": "补充到当前", "aria-label": "补充到当前", onclick: (e) => void steerQueuedChannelMsg(m, task, runningPeer, e.currentTarget) }, icon("steer"))
            : null,
          task.mayJump
            ? h("button", { type: "button", class: "icon-btn", "data-tip": "打断并发送", "aria-label": "打断并发送", onclick: (e) => void jumpQueuedChannelMessage(m.id, e.currentTarget, task.taskId, task.blockerIds) }, icon("bolt"))
            : null,
          canReadOnly
            ? h("button", { type: "button", class: "icon-btn", "data-tip": "只读运行", "aria-label": "只读运行", onclick: (e) => void requeueChannelMsgWithMode(m, task, "read", e.currentTarget) }, icon("eye"))
            : null,
          canAsk
            ? h("button", { type: "button", class: "icon-btn", "data-tip": "独立问答", "aria-label": "独立问答", onclick: (e) => void requeueChannelMsgWithMode(m, task, "ask", e.currentTarget) }, icon("spark"))
            : null,
          h("button", { type: "button", class: "icon-btn", "data-tip": "撤销并编辑", "aria-label": "撤销并编辑", onclick: (e) => void cancelQueuedChannelMsg(m, e.currentTarget, task.taskId) }, icon("undo")),
        )
      : null;
    controls.push(
      h(
        "div",
        { class: "queue-note" },
        h("span", { class: "shimmer" }, `${name} · ${task.reason ?? "排队中"}`),
        actions,
      ),
    );
  }
  for (const task of C.detail?.tasks ?? []) {
    if (task.requestMsgId !== m.id || task.parentTaskId || active.some((t) => t.taskId === task.id)) continue;
    const label =
      task.state === "cancelled"
        ? "已取消"
        : task.state === "failed"
          ? "执行失败"
          : task.state === "completed" && active.length
            ? "已完成"
            : "";
    if (label && m.status !== "cancelled") {
      const name = findBotInChannel(task.ownerBotId)?.name ?? "Bot";
      controls.push(h("span", { class: "queue-note" }, `${name} · ${label}`));
    }
  }
  if (m.status === "cancelled") controls.push(h("span", { class: "queue-note dropped" }, "没有发出"));
  if (!active.length && m.status === "queued") controls.push(h("span", { class: "queue-note" }, "排队中"));
  return h("div", { class: "ch-delivery", hidden: !controls.length }, controls);
}

function buildMessageEntry(m) {
  if (m.status === "divider") {
    const root = h("div", { class: "ch-divider", "data-msg-id": m.id }, h("span", {}, m.text));
    const entry = { m, kind: "divider", root, v: {} };
    C.msgViews.set(m.id, entry);
    return entry;
  }
  if (m.authorKind === "system" && m.collaboration) {
    const entry = collaborationEntry(m, {
      onSummaryClick: (details, summary) => channelDetailsGuard.beforeToggle(details, summary),
      onToggle: (open, details, summary, notice) => {
        const live = notice.state === "streaming" || notice.state === "waiting" || notice.state === "queued";
        channelDetailsGuard.onToggle(open, details, summary, { live });
      },
    });
    C.msgViews.set(m.id, entry);
    return entry;
  }
  if (m.authorKind === "system") {
    const root = h(
      "div",
      { class: `${m.status === "error" ? "error-box" : "notice"} ch-sys-notice`, "data-msg-id": m.id },
      m.status === "error" ? m.text : renderMarkdown(m.text),
    );
    const entry = { m, kind: "system", root, v: {} };
    C.msgViews.set(m.id, entry);
    return entry;
  }

  if (m.authorKind === "user") {
    const ch = C.detail?.channel;
    const showOrigin = !!(ch?.isShared || (m.authorId && S.user?.id && m.authorId !== S.user.id));
    const origin = showOrigin ? m.authorName : "";
    const queued = m.status === "queued";
    const entry = { m, kind: "user", root: null, v: {}, bubble: null, clampWidth: 0, clampExpanded: false, clampButton: null };
    const bubble = m.text
      ? (entry.bubble = h("div", { class: "msg-user" }, origin ? h("span", { class: "origin" }, origin) : null, m.text))
      : null;
    const queueNoteEl = renderChannelQueueNote(m);
    const actions = renderChannelUserActions(m);
    entry.root = h(
      "div",
      { class: "msg-user-group ch-msg-user", "data-msg-id": m.id },
      !m.text && origin ? h("span", { class: "origin" }, origin) : null,
      isChannelSupplement(m) ? null : renderReplyQuote(m, true),
      renderAttachmentList(m.attachments, { align: "end" }),
      bubble,
      queueNoteEl,
      actions,
    );
    C.msgViews.set(m.id, entry);
    return entry;
  }

  const root = h("div", { class: `msg-ai ch-msg-ai${m.authorKind === "task" ? " is-task" : ""}`, "data-msg-id": m.id });
  const entry = { m, kind: "ai", root, v: {}, stepsOpen: false };
  patchChannelAi(entry);
  C.msgViews.set(m.id, entry);
  return entry;
}

function scheduleChannelPatch(msgId) {
  C.dirtyMsgs.add(msgId);
  if (C.flushScheduled) return;
  C.flushScheduled = true;
  requestAnimationFrame(() => {
    C.flushScheduled = false;
    for (const id of C.dirtyMsgs) {
      const entry = C.msgViews.get(id);
      if (entry?.kind === "ai" && entry.root.isConnected) patchChannelAi(entry);
    }
    C.dirtyMsgs.clear();
    afterChannelLayout();
  });
}

function createChannelHistoryButton() {
  return earlierMessagesButton(C.timelineEl, {
    stopFollowing: channelUserScrolled,
    read: () => api(`/api/channels/${encodeURIComponent(C.id)}/messages?${topicQuery()}&beforeSeq=${C.messages[0].seq}&limit=50`),
    insert(page, btn) {
      const older = page.messages.filter(m => !C.msgViews.has(m.id));
      C.messages.unshift(...older);
      const entries = older.map(buildMessageEntry);
      const ids = new Set(older.map(m => m.id));
      for (const entry of C.msgViews.values()) {
        if (ids.has(entry.m.id) || !ids.has(entry.m.replyToId)) continue;
        if (entry.kind === "ai") patchChannelAi(entry);
        else if (entry.kind === "user" && !isChannelSupplement(entry.m)) {
          entry.root.querySelector(".ch-reply-quote")?.remove();
          entry.root.prepend(renderReplyQuote(entry.m, true));
        }
      }
      btn.after(...entries.map(e => e.root));
      clampChannelUsers(entries);
      syncChannelTimeline();
      C.hasMore = !!page.hasMore;
      return C.hasMore;
    },
  });
}

function channelMessageKind(m) {
  if (m.status === "divider") return "divider";
  if (m.authorKind === "system" && m.collaboration) return "collaboration";
  if (m.authorKind === "system") return "system";
  if (m.authorKind === "user") return "user";
  return "ai";
}

function channelAiChanged(prev, next) {
  return prev.status !== next.status
    || prev.updatedAt !== next.updatedAt
    || prev.text !== next.text
    || (prev.steps?.length ?? 0) !== (next.steps?.length ?? 0)
    || prev.footer !== next.footer
    || prev.engine !== next.engine
    || prev.model !== next.model
    || prev.introLength !== next.introLength
    || prev.topicId !== next.topicId
    || (prev.attachments?.length ?? 0) !== (next.attachments?.length ?? 0);
}

/** 后台刷新同一群组时原地增量同步消息 DOM，保留过程/委托展开状态与已渲染视图，避免滚动条突跳。 */
function syncChannelMessagesInPlace() {
  if (!C.timelineInnerEl) return;
  const keepIds = new Set(C.messages.map((m) => m.id));
  for (const [id, entry] of [...C.msgViews.entries()]) {
    if (!keepIds.has(id)) {
      if (entry.root) {
        unmountOpenUI(entry.root);
        unmountDiagrams(entry.root);
        entry.root.remove();
      }
      C.msgViews.delete(id);
      C.dirtyMsgs.delete(id);
    }
  }
  const newUsers = [];
  for (const m of C.messages) {
    const existing = C.msgViews.get(m.id);
    const expectKind = channelMessageKind(m);
    if (existing && existing.kind === expectKind && existing.root?.isConnected) {
      const prev = existing.m;
      existing.m = m;
      if (expectKind === "ai") {
        if (channelAiChanged(prev, m)) patchChannelAi(existing);
      } else if (expectKind === "user") {
        existing.root.querySelector(".ch-delivery")?.replaceWith(renderChannelQueueNote(m));
        existing.root.querySelector(".user-actions")?.replaceWith(renderChannelUserActions(m));
      }
    } else {
      if (existing?.root) {
        unmountOpenUI(existing.root);
        unmountDiagrams(existing.root);
        existing.root.remove();
      }
      const next = buildMessageEntry(m);
      if (next.kind === "user") newUsers.push(next);
    }
  }
  let moreBtn = C.timelineInnerEl.querySelector(":scope > .history-more");
  if (C.hasMore && C.messages.length) {
    if (!moreBtn) moreBtn = createChannelHistoryButton();
  } else if (moreBtn) {
    moreBtn.remove();
    moreBtn = null;
  }
  C.timelineInnerEl.querySelector(".ch-empty")?.remove();
  syncChannelTimeline();
  const topNodes = orderChannelTopEntries(C.messages, C.msgViews).map((e) => e.root);
  if (!topNodes.length) {
    const welcome = renderWelcomeCard();
    placeChildren(C.timelineInnerEl, [welcome]);
  } else {
    placeChildren(C.timelineInnerEl, [moreBtn, ...topNodes]);
  }
  if (newUsers.length) clampChannelUsers(newUsers);
  afterChannelLayout();
}

function renderTimeline() {
  if (!C.timelineInnerEl) return;
  unmountOpenUI(C.timelineInnerEl);
  unmountDiagrams(C.timelineInnerEl);
  C.msgViews.clear();
  C.dirtyMsgs.clear();
  const nodes = [];
  if (C.hasMore && C.messages.length) {
    nodes.push(createChannelHistoryButton());
  }
  if (!C.messages.length) {
    const welcome = renderWelcomeCard();
    if (welcome) nodes.push(welcome);
  }
  for (const m of C.messages) nodes.push(buildMessageEntry(m).root);
  fill(C.timelineInnerEl, ...nodes);
  clampChannelUsers();
  syncChannelTimeline();
  afterChannelLayout();
}

function renderChannelInteractions() {
  if (!C.ixWrapEl) return;
  const pending = (C.pending ?? []).filter(ix => !ix.settled);
  const open = pending.filter(inCurrentTopic);
  for (const ch of new Set([C.detail?.channel, S.botChannels?.find(x => x.id === C.id)])) {
    if (!ch) continue;
    ch.pendingCount = pending.length;
    if (ch.mainState) ch.mainState.pendingCount = pending.filter(ix => !itemTopic(ix)).length;
    for (const t of ch.topics ?? []) t.pendingCount = pending.filter(ix => itemTopic(ix) === t.id).length;
  }
  scheduleSidebar();
  if (!open.length) {
    fill(C.ixWrapEl);
    afterChannelLayout();
    return;
  }
  fill(
    C.ixWrapEl,
    ...groupPendingInteractions(open).map((entry) => {
      const sample = entry.kind === "batch" ? entry.items[0] : entry.ix;
      const bot = (C.detail?.channel?.bots ?? []).find((b) => b.convKey === sample.convKey || sample.convKey.startsWith(b.convKey + ":topic:"));
      if (entry.kind === "batch") {
        return h("div", {}, renderBatchApproval(entry.items, { ownerLabel: bot?.name }));
      }
      return h(
        "div",
        {},
        bot ? h("div", { class: "ch-ix-owner" }, `来自群组成员「${bot.name}」的请求：`) : null,
        renderInteraction({ ix: entry.ix }),
      );
    }),
  );
  afterChannelLayout();
  if (C.follow) scrollTimelineToBottom();
}

// ---------- 输入框（持久挂载 + 局部同步，复用 composer 样式与能力） ----------

function autosizeChannelInput() {
  const ta = C.textareaEl;
  if (!ta) return;
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, innerHeight * 0.4)}px`;
}

function hasChannelDraft() {
  return !!C.textareaEl?.value.trim() || C.uploads.length > 0;
}

function syncChannelSendBtn() {
  const ch = C.detail?.channel;
  const archivedTopic = !!(ch && C.topicId && !currentTopicState(ch));
  const archived = !!ch?.archivedAt || archivedTopic;
  const isBusy = !!(currentTopicState(ch)?.busy ?? ch?.busy);
  const draft = hasChannelDraft();
  const sending = sendingChannels.has(currentDraftKey());
  if (C.textareaEl) {
    C.textareaEl.disabled = archived;
    C.textareaEl.readOnly = sending;
    C.textareaEl.classList.toggle("sending", sending);
    const bots = ch?.bots ?? [];
    C.textareaEl.placeholder = archived
      ? (archivedTopic ? "话题已归档，可从历史恢复" : "群组已归档，请先恢复后再发送消息")
      : bots.length > 1
        ? "输入 @ 点名成员，随心输入"
        : "随心输入";
  }
  if (C.addBtnEl) C.addBtnEl.disabled = archived || sending;
  if (C.micBtnEl) C.micBtnEl.disabled = archived || sending;
  if (!C.sendBtnEl) return;
  if (sending) {
    C.sendBtnEl.innerHTML = '<span class="send-spinner"></span>';
    C.sendBtnEl.title = "发送中…";
    C.sendBtnEl.disabled = true;
    return;
  }
  const stop = isBusy && !draft && !archived;
  const { mine, hasOther } = stoppableChannelTasks();
  const singleDirectStop = mine.length === 1 && !(ch?.isOwner && hasOther);
  C.sendBtnEl.innerHTML = stop ? ICON.stop : ICON.send;
  C.sendBtnEl.title = stop ? (singleDirectStop ? "停止当前运行" : "选择要停止的任务") : "发送";
  C.sendBtnEl.disabled = !ch || archived || (!stop && !draft);
}

function syncChannelReplyBar() {
  syncChannelTargetBar();
  if (!C.replyBarEl) return;
  renderQuoteBar(C.replyBarEl, C.replyTo, () => {
    if (sendingChannels.has(currentDraftKey())) return;
    C.replyTo = null;
    saveChannelDraft();
    syncChannelReplyBar();
    C.textareaEl.focus();
  });
}

function syncChannelChips() {
  if (!C.chipsEl) return;
  fill(
    C.chipsEl,
    ...renderUploadChipNodes(C.uploads, {
      onRemove: (u) => {
        if (sendingChannels.has(currentDraftKey())) return;
        const key = currentDraftKey();
        replaceDraftUpload(key, u);
        refreshChannelUploads(key);
      },
    }),
  );
  syncChannelSendBtn();
}

function syncChannelTargetBar() {
  if (!C.targetBarEl) return;
  // Only show a recipient override while quoting or editing an explicitly addressed item.
  const bots = C.detail?.channel?.bots ?? [];
  C.targetBarEl.hidden = !(C.selectedBots.size || (C.replyTo && bots.length > 1));
  fill(C.targetBarEl);
  if (C.targetBarEl.hidden) return;
  fill(C.targetBarEl, h("span", { class: "ch-target-label" }, "回复给"),
    bots.map(bot => h("button", { type: "button", class: "ch-recipient",
      "aria-pressed": String(C.selectedBots.has(bot.botId)), disabled: !!bot.unavailableReason,
      onclick: () => {
        if (sendingChannels.has(currentDraftKey())) return;
        if (C.selectedBots.has(bot.botId)) C.selectedBots.delete(bot.botId);
        else C.selectedBots.add(bot.botId);
        syncChannelTargetBar();
        syncChannelModelButton();
        saveChannelDraft();
      },
    }, "@" + bot.name)));
}

// Match parseChannelMentions on the server. Never send a pinned ID over an explicit @ mention.
function channelRoute(text = C.textareaEl?.value ?? "") {
  const pool = (C.detail?.channel?.bots ?? []).filter(b => !b.unavailableReason);
  const pinned = channelRoutes.get(currentRouteKey());
  const lead = pool.find(b => b.isLead) ?? pool[0];
  const explicit = pool.filter(b => C.selectedBots.has(b.botId));
  if (explicit.length) return { bot: explicit[0], ids: explicit.map(b => b.botId) };
  if (text.includes("@")) {
    if (/(?:^|[\s(（])@(?:all|全体|所有人)(?=$|[\s,，.。:：;；)）!！?？])/iu.test(text)) return { bot: lead, ids: [] };
    const lower = text.toLowerCase();
    const mentions = pool.filter(b => [b.name, b.botId].some(value => {
      if (!value) return false;
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|[\\s(（])@${escaped}(?=$|[\\s,，.。:：;；)）!！?？])`, "iu").test(text) || lower.includes(`@${value.toLowerCase()} `);
    }));
    if (mentions.length) return { bot: mentions.length === 1 ? mentions[0] : lead, ids: [] };
  }
  const member = pool.find(b => b.botId === pinned);
  if (member) return { bot: member, ids: [member.botId] };
  const replied = C.replyTo?.authorKind === "bot" && pool.find(b => b.botId === C.replyTo.authorId);
  return { bot: replied || lead, ids: [] };
}

function syncChannelModelButton(reopen = false) {
  if (!C.modelSlotEl) return;
  const ch = C.detail?.channel;
  const { bot } = channelRoute();
  if (!ch || ch.archivedAt || !bot) {
    fill(C.modelSlotEl);
    return;
  }
  const topicCfg = C.topicId ? bot.topicEngines?.[C.topicId] : null;
  const engine = topicCfg?.agent || bot.agent || "claude";
  const rawModel = topicCfg ? topicCfg.model : bot.model;
  const effort = topicCfg ? topicCfg.effort : bot.effort;
  if (!catalogLoaded.has(engine)) {
    void agentCatalog(engine).then(() => { if (S.view === "channel" && C.id === ch.id) syncChannelModelButton(); }).catch(() => {});
  }
  void allAgentCatalogs().catch(() => {});
  const displayModel = modelName(engine, rawModel) ?? (catalogLoaded.has(engine) ? agentLabel(engine) : (rawModel || agentLabel(engine)));
  const curTopic = C.topicId ? ch.topics?.find((t) => t.id === C.topicId) : null;
  const readOnly = curTopic?.mode === "read" || curTopic?.mode === "ask";
  const channelId = ch.id;
  const topicId = C.topicId;
  const botId = bot.botId;
  const routeKey = currentRouteKey();
  const pinned = channelRoutes.get(routeKey);

  const picker = ui.menu?.dataset.for === "ch-model" ? ui.menu : null;
  if (picker && !picker.matchesContext()) closeMenu();

  // 群聊输入框叠层图标：顶层展示 Bot 头像，底层右侧仅探出一点点引擎图标
  const hasCustomAvatar = !!(bot.avatar || (bot.expert && !bot.expert.builtin));
  const botAvatarNode = hasCustomAvatar
    ? renderBotAvatar({ name: bot.name, avatar: bot.avatar, expert: bot.expert })
    : h("span", { class: "ch-pill-bot-initial" }, (bot.name || "B").slice(0, 1));
  const stackedIcon = h(
    "span",
    { class: "ch-pill-avatar-stack", "aria-hidden": "true" },
    h("span", { class: "ch-pill-engine-under" }, agentIcon(engine, "pill-agent-icon")),
    h("span", { class: "ch-pill-bot-over" }, botAvatarNode),
  );

  const openPicker = () => openChannelModelPicker({
    routing: {
      members: ch.bots.filter(b => !b.unavailableReason),
      selected: pinned,
      select(id) {
        if (routeKey !== currentRouteKey()) return;
        if (id) channelRoutes.set(routeKey, id);
        else channelRoutes.delete(routeKey);
        closeMenu();
        syncChannelModelButton(true);
      },
    },
    anchor: C.modelSlotEl,
    channelId,
    bot,
    topicId,
    readOnlyTopic: readOnly,
    matchesContext: () => S.view === "channel" && C.id === channelId && C.topicId === topicId && channelRoute().bot?.botId === botId,
    onOptimistic: (next) => {
      if (C.id !== channelId || C.topicId !== topicId) return;
      const target = C.detail?.channel?.bots?.find((b) => b.botId === botId);
      if (!target) return;
      if (topicId) {
        target.topicEngines = {
          ...(target.topicEngines ?? {}),
          [topicId]: {
            agent: next.agent,
            ...(next.model ? { model: next.model } : {}),
            ...(next.effort ? { effort: next.effort } : {}),
            ...(next.fastModel ? { fastModel: next.fastModel } : {}),
          },
        };
      } else {
        target.agent = next.agent;
        target.model = next.model;
        target.effort = next.effort;
        target.fastModel = next.fastModel;
      }
      syncChannelModelButton();
    },
    onUpdated: (res) => {
      if (res?.channel && C.id === channelId && C.topicId === topicId) {
        C.detail = { ...C.detail, ...res };
        renderChannelComposer();
      }
    },
  });
  fill(
    C.modelSlotEl,
    h(
      "button",
      {
        type: "button",
        class: "model-pill ch-model-pill",
        title: `${bot.name} · ${agentLabel(engine)} · ${composerModelLabel(engine, displayModel)}`,
        "aria-label": `切换 ${bot.name} 的引擎与模型`,
        "aria-haspopup": "dialog",
        "aria-expanded": String(ui.menu?.dataset.for === "ch-model"),
        onclick: openPicker,
      },
      stackedIcon,
      pinned === botId ? h("span", { class: "route-name" }, "@" + bot.name) : null,
      h("span", { class: "model-name" }, composerModelLabel(engine, displayModel)),
      effort ? h("span", { class: "sub", title: effort }, effortLabel(effort)) : null,
      h("span", { class: "picker-prompt" }, "选择推理强度"),
    ),
  );
  if (reopen === true) void openPicker();
}

/** 仅同步群组输入框各局部槽位，不销毁重建 textarea（避免打断输入与 IME 组词） */
function renderChannelComposer() {
  syncChannelTargetBar();
  syncChannelReplyBar();
  syncChannelChips();
  syncChannelModelButton();
  syncChannelSendBtn();
}

function mountChannelComposer() {
  C.toBottomEl = h(
    "button",
    {
      type: "button",
      class: "to-bottom",
      hidden: true,
      title: "回到底部",
      onclick: () => scrollTimelineToBottom(true),
    },
    icon("down"),
  );
  C.targetBarEl = h("div", { class: "ctx-bar ch-target-bar", hidden: true });
  C.replyBarEl = h("div", { class: "ch-reply-bar", hidden: true });
  C.chipsEl = h("div", { class: "chips" });
  C.mentionPopEl = h("div", { class: "slash-menu ch-mention-pop", hidden: true });
  C.fileInputEl = h("input", {
    type: "file",
    multiple: true,
    style: { display: "none" },
    onchange: () => {
      void uploadChannelFiles([...(C.fileInputEl.files ?? [])]);
      C.fileInputEl.value = "";
    },
  });

  const ta = h("textarea", {
    rows: 1,
    placeholder: "随心输入",
    oninput: () => {
      cancelVoice();
      autosizeChannelInput();
      saveChannelDraft();
      updateMentionMenu();
      updateChannelSlashMenu();
      syncChannelModelButton();
      syncChannelSendBtn();
    },
    onselect: saveChannelDraft,
    onselectionchange: saveChannelDraft,
    onblur: () =>
      setTimeout(() => {
        if (document.activeElement === C.textareaEl) return;
        closeMentionMenu();
        closeChannelSlashMenu();
      }, 150),
    onkeydown: (e) => {
      if (C.mentionState) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          C.mentionState.index = (C.mentionState.index + 1) % C.mentionState.items.length;
          renderMentionPopup();
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          C.mentionState.index = (C.mentionState.index - 1 + C.mentionState.items.length) % C.mentionState.items.length;
          renderMentionPopup();
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          applyMentionChoice(C.mentionState.items[C.mentionState.index]);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          closeMentionMenu();
          return;
        }
      }
      if (C.slashState) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeChannelSlashMenu();
          return;
        }
        if (C.slashState.items.length && !e.isComposing) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            C.slashState.index = (C.slashState.index + 1) % C.slashState.items.length;
            renderChannelSlashPopup();
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            C.slashState.index = (C.slashState.index - 1 + C.slashState.items.length) % C.slashState.items.length;
            renderChannelSlashPopup();
            return;
          }
          if (e.key === "Tab") {
            e.preventDefault();
            void applyChannelSlashChoice(C.slashState.items[C.slashState.index], true);
            return;
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void applyChannelSlashChoice(C.slashState.items[C.slashState.index], false);
            return;
          }
        }
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isTouch) {
        e.preventDefault();
        void sendCurrentChannelMessage();
      }
    },
    onpaste: (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      void uploadChannelFiles(files);
    },
  });
  C.textareaEl = ta;
  const draft = drafts.get(currentDraftKey());
  restoreDraftInput(ta, draft);
  C.replyTo = draft.replyTo ?? null;
  C.selectedBots = new Set(draft.selectedBots ?? []);
  C.uploads = draft.uploads;

  C.addBtnEl = h(
    "button",
    { type: "button", class: "icon-btn add-btn", title: "上传文件", onclick: () => C.fileInputEl?.click() },
    icon("plus"),
  );
  C.micBtnEl =
    SpeechRec && !desktop
      ? h(
          "button",
          {
            type: "button",
            class: "icon-btn mic-btn",
            title: "语音输入",
            onclick: () =>
              toggleVoice({
                input: C.textareaEl,
                btn: C.micBtnEl,
                onChange: () => {
                  autosizeChannelInput();
                  saveChannelDraft();
                  syncChannelSendBtn();
                },
              }),
          },
          icon("mic"),
        )
      : null;
  C.sendBtnEl = h("button", {
    type: "button",
    class: "send-btn",
    title: "发送",
    onclick: () => {
      const isBusy = !!(currentTopicState(C.detail?.channel)?.busy ?? C.detail?.channel?.busy);
      if (isBusy && !hasChannelDraft()) void stopCurrentChannelRuns();
      else void sendCurrentChannelMessage();
    },
  });

  C.modelSlotEl = h("span", { class: "model-slot ch-model-slot" });
  C.composerEl = h(
    "div",
    { class: "composer ch-composer" },
    C.mentionPopEl,
    C.replyBarEl,
    C.chipsEl,
    ta,
    h(
      "div",
      { class: "composer-row" },
      C.addBtnEl,
      C.fileInputEl,
      h("span", { class: "spacer" }),
      C.modelSlotEl,
      C.micBtnEl,
      C.sendBtnEl,
    ),
  );
  C.composerHostEl = h(
    "div",
    { class: "composer-wrap ch-composer-wrap" },
    C.toBottomEl,
    h("div", { class: "composer-box" }, C.targetBarEl, C.composerEl),
  );
  renderChannelComposer();
}

function stoppableChannelTasks() {
  const schedule = (C.detail?.schedule ?? []).filter(inCurrentTopic);
  const mine = schedule.filter((t) => t.state !== "queued" && !t.stopping && t.actorId === S.user?.id);
  const hasOther = schedule.some((t) => !t.stopping && (t.actorId !== S.user?.id || t.state === "queued"));
  return { mine, hasOther };
}

function stopCurrentChannelRuns() {
  const id = C.id;
  const { mine, hasOther } = stoppableChannelTasks();
  // 只有自己一个任务在跑（且没有其他待处理的排队/他人任务）时，直接停止，不再多弹一层菜单
  if (mine.length === 1 && !(C.detail?.channel.isOwner && hasOther)) {
    void stopOneTask(mine[0]);
    return;
  }
  const items = mine.map((t) => ({
    label: "停止 " + taskLabel(t),
    onclick: () => {
      if (id === C.id) void stopOneTask(t);
    },
  }));
  if (C.detail?.channel.isOwner) {
    if (items.length) items.push("sep");
    items.push({
      label: "停止本群组的所有任务…",
      danger: true,
      onclick: async () => {
        if (!await confirmDialog({ title: "停止本群组的所有任务？", message: "所有成员正在执行和等待中的任务都会取消。", confirmText: "停止全部" })) return;
        try {
          await api(`/api/channels/${encodeURIComponent(id)}/stop`, { method: "POST", body: { all: true, confirm: id } });
          toast("已请求停止本群组的所有任务");
        } catch (err) { toast(err.message); }
      },
    });
  }
  if (items.length) showMenu(C.sendBtnEl, items);
  else toast("没有你可以停止的运行任务。可在原消息下撤销排队。");
}

async function uploadChannelFiles(files) {
  if (!C.id || !files.length || sendingChannels.has(currentDraftKey()) || C.detail?.channel.archivedAt) return;
  const chId = C.id;
  await uploadDraftFiles(currentDraftKey(), files, (file, name) =>
    api(`/api/channels/${encodeURIComponent(chId)}/upload?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: file,
    }), refreshChannelUploads);
}

function updateMentionMenu() {
  const ta = C.textareaEl;
  const bots = C.detail?.channel?.bots ?? [];
  if (!ta || !bots.length) return closeMentionMenu();
  const pos = ta.selectionStart ?? 0;
  const before = ta.value.slice(0, pos);
  const m = /(?:^|[\s(（])@([^\s@]{0,30})$/.exec(before);
  if (!m) return closeMentionMenu();
  const query = m[1].toLowerCase();
  const items = [
    ...(bots.length > 1 ? [{ id: "__all__", name: "全体", sub: "全部成员 Bot", insert: "@全体 " }] : []),
    ...bots.map((b) => ({ id: b.botId, name: b.name, sub: b.isLead ? "负责人" : (b.roleNote || ""), insert: `@${b.name} ` })),
  ].filter((x) => !query || x.name.toLowerCase().includes(query));
  if (!items.length) return closeMentionMenu();
  C.slashState = null;
  C.mentionState = { start: pos - m[1].length - 1, query, items, index: 0 };
  renderMentionPopup();
}

function renderMentionPopup() {
  if (!C.mentionPopEl) return;
  if (!C.mentionState) {
    if (!C.slashState) {
      C.mentionPopEl.hidden = true;
      fill(C.mentionPopEl);
    }
    return;
  }
  C.mentionPopEl.hidden = false;
  fill(
    C.mentionPopEl,
    ...C.mentionState.items.map((item, idx) =>
      h(
        "button",
        {
          type: "button",
          class: `ch-mention-item${idx === C.mentionState.index ? " active" : ""}`,
          onmousedown: (e) => {
            e.preventDefault();
            applyMentionChoice(item);
          },
        },
        h("span", {}, `@${item.name}`),
        item.sub ? h("span", { class: "ch-mention-sub" }, item.sub) : null,
      ),
    ),
  );
}

function applyMentionChoice(item) {
  if (!item || !C.textareaEl || !C.mentionState) return;
  const ta = C.textareaEl;
  const before = ta.value.slice(0, C.mentionState.start);
  const after = ta.value.slice(ta.selectionStart ?? ta.value.length);
  ta.value = `${before}${item.insert}${after}`;
  const nextPos = before.length + item.insert.length;
  ta.setSelectionRange(nextPos, nextPos);
  closeMentionMenu();
  autosizeChannelInput();
  saveChannelDraft();
  syncChannelSendBtn();
  ta.focus();
}

function closeMentionMenu() {
  C.mentionState = null;
  if (C.mentionPopEl && !C.slashState) {
    C.mentionPopEl.hidden = true;
    fill(C.mentionPopEl);
  }
}

function updateChannelSlashMenu() {
  const ta = C.textareaEl;
  const ch = C.detail?.channel;
  if (!ta || !ch || C.mentionState || ta.value.includes("\n")) return closeChannelSlashMenu();
  const pos = ta.selectionStart ?? ta.value.length;
  const before = ta.value.slice(0, pos);
  const after = ta.value.slice(pos);
  if (after.trim()) return closeChannelSlashMenu();
  const m = /^((?:@[^\s@]+\s+)*)[/／]([^\s]*)$/.exec(before);
  if (!m) return closeChannelSlashMenu();
  const start = m[1].length;
  const query = m[2].toLowerCase();
  const all = scopedCommandEntries(ch.commands);
  if (!all.length) {
    if (query !== "") return closeChannelSlashMenu();
    C.slashState = { start, query, items: [], index: 0, empty: true };
    renderChannelSlashPopup();
    return;
  }
  const items = matchScopedCommands(all, query);
  if (!items.length) return closeChannelSlashMenu();
  C.slashState = { start, query, items, index: Math.min(C.slashState?.index ?? 0, items.length - 1), empty: false };
  renderChannelSlashPopup();
}

function renderChannelSlashPopup() {
  if (!C.mentionPopEl) return;
  if (!C.slashState) {
    if (!C.mentionState) {
      C.mentionPopEl.hidden = true;
      fill(C.mentionPopEl);
    }
    return;
  }
  C.mentionPopEl.hidden = false;
  if (C.slashState.empty) {
    const ch = C.detail?.channel;
    if (!ch?.isOwner) {
      fill(C.mentionPopEl, h("div", { class: "slash-empty" }, "本群尚未配置快捷指令"));
      return;
    }
    fill(
      C.mentionPopEl,
      h(
        "button",
        {
          type: "button",
          class: "slash-empty-btn",
          onmousedown: (e) => {
            e.preventDefault();
            closeChannelSlashMenu();
            toggleChannelDrawer(true, "commands");
          },
        },
        h("span", {}, "暂无快捷指令"),
        h("span", { class: "slash-empty-act" }, "去群设置添加 →"),
      ),
    );
    return;
  }
  fill(
    C.mentionPopEl,
    ...C.slashState.items.map((c, idx) =>
      h(
        "button",
        {
          type: "button",
          class: `slash-item${idx === C.slashState.index ? " on" : ""}`,
          onmousedown: (e) => {
            e.preventDefault();
            void applyChannelSlashChoice(c, false);
          },
          onmousemove: () => {
            if (C.slashState && C.slashState.index !== idx) {
              C.slashState.index = idx;
              C.mentionPopEl.querySelectorAll(".slash-item").forEach((el, i) => el.classList.toggle("on", i === idx));
            }
          },
        },
        h(
          "div",
          { class: "slash-head" },
          h("span", { class: "slash-name" }, `/${c.name}`),
          c.args ? h("span", { class: "slash-args" }, c.args) : null,
        ),
        h("div", { class: "slash-desc" }, c.description || "（无说明）"),
      ),
    ),
  );
  C.mentionPopEl.querySelector(".slash-item.on")?.scrollIntoView({ block: "nearest" });
}

async function applyChannelSlashChoice(c, fillOnly) {
  if (!c || !C.textareaEl || !C.slashState) return;
  const ta = C.textareaEl;
  const prefix = ta.value.slice(0, C.slashState.start);
  const needsArgs = !c.runnable;
  ta.value = `${prefix}/${c.name}${fillOnly || needsArgs ? (c.args ? " " : "") : ""}`;
  closeChannelSlashMenu();
  autosizeChannelInput();
  saveChannelDraft();
  syncChannelSendBtn();
  if (fillOnly || needsArgs) {
    const pos = ta.value.length;
    ta.setSelectionRange(pos, pos);
    ta.focus();
    return;
  }
  await sendCurrentChannelMessage();
}

function closeChannelSlashMenu() {
  C.slashState = null;
  if (C.mentionPopEl && !C.mentionState) {
    C.mentionPopEl.hidden = true;
    fill(C.mentionPopEl);
  }
}

async function sendCurrentChannelMessage() {
  const { id, topicId } = C;
  const key = currentDraftKey();
  const channel = C.detail?.channel;
  if (!id || !channel || !C.textareaEl || sendingChannels.has(key) || channel.archivedAt) return;
  cancelVoice();
  const text = C.textareaEl.value.trim();
  if (!text && !C.uploads.length) return;
  if (C.uploads.some((u) => u.uploading)) {
    toast("附件还在上传，稍等");
    return;
  }
  const uploadIds = C.uploads.map((u) => u.id);
  const { ids: targetBotIds } = channelRoute(text);
  const replyToId = C.replyTo?.id;

  closeMentionMenu();
  sendingChannels.add(key);
  C.pinNext = true;
  syncChannelSendBtn();

  try {
    await api(`/api/channels/${encodeURIComponent(id)}/messages`, {
      method: "POST",
      body: {
        topicId: topicId ?? undefined,
        text,
        uploads: uploadIds,
        ...(targetBotIds.length ? { targetBotIds } : {}),
        ...(replyToId ? { replyToId, quoteText: C.replyTo.quoteText } : {}),
      },
    });
    discardChannelDraft(id, topicId);
    if (currentDraftKey() === key) {
      if (!C.pinMessageId && !C.pinNext) scrollTimelineToBottom(true);
      else afterChannelLayout();
    }
  } catch (err) {
    if (currentDraftKey() === key) C.pinNext = false;
    toast(err.message);
  } finally {
    sendingChannels.delete(key);
    if (currentDraftKey() === key) syncChannelSendBtn();
  }
}

/** 供群组内 OpenUI 交互按钮 / 表单回传使用：直接发送至当前群组，不改动草稿 */
async function sendChannelActionMessage(text, replyToId, targetBotIds) {
  const { id, topicId } = C;
  const key = currentDraftKey();
  const channel = C.detail?.channel;
  const body = String(text ?? "").trim();
  if (!id || !channel || !body) return;
  if (channel.archivedAt) throw new Error("群组已归档，请先恢复后再操作");
  if (sendingChannels.has(key)) throw new Error("上一条消息正在发送中，请稍候");
  sendingChannels.add(key);
  C.pinNext = true;
  syncChannelSendBtn();
  try {
    await api(`/api/channels/${encodeURIComponent(id)}/messages`, {
      method: "POST",
      body: {
        topicId: topicId ?? undefined,
        text: body,
        uploads: [],
        ...(targetBotIds?.length ? { targetBotIds } : {}),
        ...(replyToId ? { replyToId } : {}),
      },
    });
    if (currentDraftKey() === key) {
      if (!C.pinMessageId && !C.pinNext) scrollTimelineToBottom(true);
      else afterChannelLayout();
    }
  } catch (err) {
    if (currentDraftKey() === key) C.pinNext = false;
    throw err;
  } finally {
    sendingChannels.delete(key);
    if (currentDraftKey() === key) syncChannelSendBtn();
  }
}

// ---------- 右侧群组管理抽屉 ----------

const channelPages = {
  settings: "群组信息", bots: "成员 Bot", members: "共享成员", memory: "状态本与记忆", tasks: "定时与任务",
  commands: "快捷指令", rules: "协作规则", folders: "工作目录", feishu: "飞书群聊绑定", history: "会话与历史",
};

function renderChannelDrawer() {
  if (!C.drawerHostEl) return;
  if (!C.drawerOpen || !C.detail) {
    fill(C.drawerHostEl);
    return;
  }
  const pages = {
    settings: renderDrawerSettings, bots: renderDrawerBots, members: renderDrawerMembers,
    memory: renderDrawerMemory, tasks: renderDrawerTasks, commands: channelCommands,
    folders: channelFolders, rules: channelRules, feishu: channelFeishu, history: channelHistory,
  };
  const close = () => toggleChannelDrawer(false);
  const back = C.drawerTab === "settings" ? null : () => toggleChannelDrawer(true, "settings");
  fill(C.drawerHostEl, sheetBackdrop(close),
    h("aside", { class: "ch-drawer settings-sheet", "aria-label": "群组设置", onkeydown: (e) => sheetKeydown(e, back, close) },
      sheetHeader(channelPages[C.drawerTab], { back, close }),
      h("div", { class: "ch-drawer-body sheet-body" }, pages[C.drawerTab]()),
    ));
  syncAutoSizeTextareas(C.drawerHostEl);
}

function channelForm(ch, fields, values) {
  return sheetForm(fields, ch.isOwner ? async () => {
    const data = await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: "PATCH", body: values() });
    if (C.id === ch.id) {
      C.detail.channel = data.channel;
      renderChannelTopbarExtra();
      renderTimeline();
    }
    toast("群组设置已保存");
    await reloadBotChannels(ch.id);
  } : null);
}

function renderDrawerSettings() {
  const ch = C.detail.channel;
  const disabled = !ch.isOwner;
  const name = h("input", { value: ch.name, maxlength: 60, required: true, disabled });
  const title = h("textarea", { rows: 2, maxlength: 160, placeholder: "一句话介绍这个群组", disabled }, ch.title);
  const avatar = createAvatarControl(ch.avatar, disabled, renderChannelBadge(ch, "sheet-avatar"), "群组图标");
  const profile = channelForm(ch, [avatar.el, sheetField("群组名称", name), sheetField("群组简介", title)], () => {
    if (!name.value.trim()) throw new Error("群组名称不能为空");
    return { name: name.value.trim(), title: title.value.trim(), ...(avatar.isDirty() ? { avatar: avatar.getValue() } : {}) };
  });
  const row = (page, glyph, detail) => sheetRow(channelPages[page], glyph, detail, () => toggleChannelDrawer(true, page));
  return [
    profile,
    sheetGroup("协作", row("bots", "spark", `${ch.botCount} 个 Bot`), row("members", "chat", `${ch.userCount} 位成员`),
      row("tasks", "clock"), row("memory", "notebook")),
    sheetGroup("规则", row("commands", "bolt", summarizeScopedCommands(ch.commands)),
      row("rules", "shield", ch.autoRoute ? "自动路由已开启" : "自动路由已关闭"),
      row("folders", "folder", ch.cwd || "工作区默认目录"),
      C.detail.feishuBots?.length ? row("feishu", "plug", ch.feishuChatId ? "已绑定群聊" : "未绑定") : null),
    sheetGroup(null, row("history", "outline")),
    ch.isOwner ? sheetGroup(null, sheetRow("删除群组", "trash", null, () => deleteChannel(ch), true)) : null,
  ];
}

function channelCommands() {
  const ch = C.detail.channel;
  return renderScopedCommandsPanel({
    commands: ch.commands,
    readOnly: !ch.isOwner,
    scopeLabel: "群组",
    onSave: async (next) => {
      const res = await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: "PATCH", body: { commands: next } });
      const saved = res?.channel?.commands ?? next;
      if (C.id === ch.id && C.detail?.channel) C.detail.channel.commands = saved;
      await reloadBotChannels(ch.id);
      return saved;
    },
  });
}

function channelRules() {
  const ch = C.detail.channel;
  const disabled = !ch.isOwner;
  const instructions = h("textarea", { rows: 4, disabled, placeholder: "约定项目规范、术语或协作方式…" }, ch.instructions);
  const iso = h("input", { type: "checkbox", checked: ch.isolated, disabled });
  const route = h("input", { type: "checkbox", checked: ch.autoRoute, disabled });
  return channelForm(ch, [sheetField("群组专属指令", instructions),
    h("label", { class: "ch-check" }, iso, h("span", {}, "群组记忆隔离", h("small", {}, "成员在这里学到的记忆仅保存在本群组。"))),
    h("label", { class: "ch-check" }, route, h("span", {}, "多 Bot 自动路由", h("small", {}, "未 @ 点名时，由负责人决定直接处理或转交其他成员。"))),
  ], () => ({ instructions: instructions.value.trim(), isolated: iso.checked, autoRoute: route.checked }));
}

function channelFeishu() {
  const ch = C.detail.channel;
  const disabled = !ch.isOwner;
  const bot = h("select", { disabled }, h("option", { value: "" }, "不绑定飞书机器人"),
    C.detail.feishuBots.map((fb) => h("option", { value: fb.id, selected: ch.feishuBotId === fb.id }, fb.name)));
  const chat = h("input", { value: ch.feishuChatId || "", placeholder: "oc_…", disabled });
  return channelForm(ch, [sheetField("飞书机器人", bot), sheetField("飞书群 chat_id", chat)],
    () => ({ feishuBotId: bot.value || null, feishuChatId: chat.value.trim() || null }));
}

function channelFolders() {
  const ch = C.detail.channel;
  const readOnly = !ch.isOwner;
  const folders = [...(ch.folders ?? [])];
  const cwdCtrl = createCwdPickerControl({ value: ch.cwd, disabled: readOnly });
  const foldersWrap = h("div", { class: "ch-folders-wrap" });
  const paintFolders = () => {
    fill(
      foldersWrap,
      ...folders.map((dir, i) =>
        h(
          "div",
          { class: "ch-folder-row" },
          h("span", { class: "ch-folder-path", title: dir }, dir),
          !readOnly
            ? h(
                "button",
                {
                  type: "button",
                  class: "btn ghost small",
                  onclick: () => {
                    folders.splice(i, 1);
                    paintFolders();
                    foldersWrap.dispatchEvent(new Event("change", { bubbles: true }));
                  },
                },
                "移除",
              )
            : null,
        ),
      ),
      !readOnly && folders.length < 8
        ? h(
            "button",
            {
              type: "button",
              class: "btn small ch-add-folder-btn",
              onclick: () => {
                void changeCwd({
                  current: "",
                  onPick: (p) => {
                    if (!p) return;
                    if (folders.includes(p)) {
                      toast("该目录已在共享列表中");
                      return;
                    }
                    if (folders.length >= 8) {
                      toast("最多添加 8 个共享目录");
                      return;
                    }
                    folders.push(p);
                    paintFolders();
                    foldersWrap.dispatchEvent(new Event("change", { bubbles: true }));
                  },
                });
              },
            },
            icon("folderPlus"),
            "选择添加共享目录",
          )
        : !folders.length
          ? h("div", { class: "ch-hint-text" }, "暂无额外共享目录")
          : null,
    );
  };
  paintFolders();

  return channelForm(ch, [
    h("div", { class: "field" }, h("span", {}, "默认工作目录"), cwdCtrl.el),
    h("div", { class: "field" }, h("span", {}, "共享目录（最多 8 个）"), foldersWrap),
  ], () => ({ cwd: cwdCtrl.getValue() || null, folders }));
}

async function deleteChannel(ch) {
  const ok = await confirmDialog({
    title: "删除群组",
    message: `确认彻底删除群组「#${ch.name}」？群组内的 Bot 不会被删除。`,
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: "DELETE" });
    discardAllChannelDrafts(ch.id);
    if (C.id === ch.id) leaveChannelView();
    await reloadBotChannels();
    toast("已删除群组");
  } catch (err) {
    toast(err.message);
  }
}

function channelHistory() {
  const ch = C.detail.channel;
  return [
    sheetGroup("会话", sheetRow("开启新对话", "chat", null, () => channelSessionAction(ch, "reset")),
      sheetRow("压缩上下文", "outline", null, () => channelSessionAction(ch, "compact"))),
    ch.isOwner ? sheetGroup(null, sheetRow("清空历史", "trash", null, async () => {
      const ok = await confirmDialog({
        title: "清空群组历史",
        message: "将删除本群组所有聊天记录和任务历史，群组配置、记忆、状态本与定时任务保持不变。",
        confirmText: "清空",
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/clear-history`, { method: "POST" });
        discardAllChannelDrafts(ch.id);
        if (C.id !== ch.id) return;
        await openChannel(ch.id);
        toast("已清空历史");
      } catch (err) {
        toast(err.message);
      }
    }, true)) : null,
  ];
}

function renderDrawerBots() {
  const ch = C.detail.channel;
  const bots = ch.bots ?? [];
  const available = C.detail.availableBots ?? [];
  const nodes = [];

  for (const b of bots) {
    const roleIn = h("input", {
      type: "text",
      value: b.roleNote || "",
      placeholder: "在本群组的职责分工备注（如：负责前端 UI）",
      disabled: !ch.isOwner,
    });
    nodes.push(
      h(
        "div",
        { class: "ch-card" },
        h(
          "div",
          { class: "ch-card-row" },
          h(
            "div",
            { style: "display:flex;align-items:center;gap:8px;min-width:0" },
            renderBotAvatar({ name: b.name, avatar: b.avatar, expert: b.expert }),
            h(
              "div",
              { style: "min-width:0" },
              h("div", { style: "font-weight:600;font-size:13.5px" }, b.name, b.isLead ? h("span", { class: "ch-lead-pill", style: "margin-left:6px" }, "负责人") : null),
              h("div", { class: "ch-hint-text" }, b.unavailableReason ? `⚠️ ${b.unavailableReason}` : `已同步至 #${b.throughSeq}`),
            ),
          ),
          ch.isOwner
            ? h(
                "div",
                { style: "display:flex;gap:4px;flex-shrink:0" },
                !b.isLead
                  ? h(
                      "button",
                      {
                        type: "button",
                        class: "btn ghost small",
                        onclick: async () => {
                          try {
                            C.detail = await api(`/api/channels/${encodeURIComponent(ch.id)}/bots/${encodeURIComponent(b.botId)}`, {
                              method: "PATCH",
                              body: { isLead: true },
                            });
                            renderChannelDrawer();
                            renderChannelTopbarExtra();
                            toast(`已将「${b.name}」设为群组负责人`);
                          } catch (err) {
                            toast(err.message);
                          }
                        },
                      },
                      "设为负责人",
                    )
                  : null,
                h(
                  "button",
                  {
                    type: "button",
                    class: "btn ghost small",
                    onclick: async () => {
                      try {
                        C.detail = await api(`/api/channels/${encodeURIComponent(ch.id)}/bots/${encodeURIComponent(b.botId)}`, {
                          method: "DELETE",
                        });
                        renderChannelDrawer();
                        renderChannelTopbarExtra();
                        renderTimeline();
                        renderChannelComposer();
                        await reloadBotChannels();
                        toast(`已移出「${b.name}」`);
                      } catch (err) {
                        toast(err.message);
                      }
                    },
                  },
                  "移出",
                ),
              )
            : null,
        ),
        ch.isOwner
          ? h(
              "div",
              { class: "ch-inline-row" },
              roleIn,
              h(
                "button",
                {
                  type: "button",
                  class: "btn small",
                  onclick: async () => {
                    try {
                      C.detail = await api(`/api/channels/${encodeURIComponent(ch.id)}/bots/${encodeURIComponent(b.botId)}`, {
                        method: "PATCH",
                        body: { roleNote: roleIn.value },
                      });
                      toast("已更新职责备注");
                    } catch (err) {
                      toast(err.message);
                    }
                  },
                },
                "保存",
              ),
            )
          : b.roleNote
            ? h("div", { class: "ch-hint-text" }, b.roleNote)
            : null,
      ),
    );
  }

  if (ch.isOwner) {
    const sel = h(
      "select",
      {},
      h("option", { value: "" }, available.length ? "选择要加入的 Bot…" : "没有更多可添加的 Bot"),
      ...available.map((b) => h("option", { value: b.id }, b.name)),
    );
    const noteIn = h("input", { type: "text", placeholder: "可选：该 Bot 在本群组的分工说明" });
    nodes.push(
      h(
        "div",
        { class: "ch-card" },
        h("strong", { style: "font-size:12.5px" }, "添加 Bot 到群组"),
        h("div", { class: "ch-field" }, sel),
        h("div", { class: "ch-field" }, noteIn),
        h(
          "button",
          {
            class: "btn primary small",
            disabled: !available.length,
            onclick: async () => {
              if (!sel.value) return;
              try {
                C.detail = await api(`/api/channels/${encodeURIComponent(ch.id)}/bots`, {
                  method: "POST",
                  body: { botId: sel.value, roleNote: noteIn.value },
                });
                renderChannelDrawer();
                renderChannelTopbarExtra();
                renderTimeline();
                renderChannelComposer();
                await reloadBotChannels();
                toast("已添加到群组");
              } catch (err) {
                toast(err.message);
              }
            },
          },
          "添加成员",
        ),
      ),
    );
  }
  return nodes;
}

const CH_MEM_KIND_LABELS = { fact: "事实", preference: "偏好", constraint: "禁区" };

function renderDrawerMemory() {
  const ch = C.detail.channel;
  const nb = C.detail.notebook ?? { content: "", rev: 1 };
  const memories = C.detail.memories ?? [];
  const profile = C.detail.memoryProfile;
  const unsynthesizedCount = C.detail.memoryUnsynthesizedCount ?? 0;
  const scope = { type: "channel", id: ch.id, name: ch.name, isOwner: ch.isOwner };
  const base = `/api/channels/${encodeURIComponent(ch.id)}`;
  const ep = {
    profile: () => `${base}/memory-profile`,
    synthesize: () => `${base}/memory-profile/synthesize`,
    correct: () => `${base}/memory-profile/correct`,
    restoreRev: (revId) => `${base}/memory-profile/revisions/${revId}/restore`,
    clearProfile: () => `${base}/memory-profile`,
  };

  const reloadChannelMemory = async () => {
    const res = await api(`${base}/memories?view=live`);
    if (C.id !== ch.id || !C.detail) return;
    C.detail.memories = res.memories ?? [];
    C.detail.memoryCounts = res.counts ?? C.detail.memoryCounts;
    C.detail.memoryProfile = res.profile;
    C.detail.memoryUnsynthesizedCount = res.unsynthesizedCount ?? 0;
    renderChannelDrawer();
  };

  const activeTab = C.drawerMemTab ?? (profile?.content ? "profile" : "items");
  const nbIn = h("textarea", { style: "min-height:104px", placeholder: "项目约定、进展与待办…" }, nb.content);

  const memTabs = h(
    "div",
    { class: "segmented-control ch-mem-seg", role: "tablist" },
    h(
      "button",
      {
        type: "button",
        role: "tab",
        "aria-selected": String(activeTab === "profile"),
        class: activeTab === "profile" ? "active" : "",
        onclick: () => {
          closeProfileSelection();
          C.drawerMemTab = "profile";
          renderChannelDrawer();
        },
      },
      "综合画像",
      unsynthesizedCount > 0
        ? h("i", { class: "mem-dot pending" })
        : profile?.rev
          ? h("span", { class: "mem-seg-num" }, `v${profile.rev}`)
          : null,
    ),
    h(
      "button",
      {
        type: "button",
        role: "tab",
        "aria-selected": String(activeTab === "items"),
        class: activeTab === "items" ? "active" : "",
        onclick: () => {
          closeProfileSelection();
          C.drawerMemTab = "items";
          renderChannelDrawer();
        },
      },
      "条目",
      h("span", { class: "mem-seg-num" }, String(memories.length)),
    ),
  );

  let memBody;
  if (activeTab === "profile") {
    memBody = renderProfileView({
      scope,
      profile,
      unsynthesizedCount,
      itemCount: memories.length,
      ep,
      reload: reloadChannelMemory,
      compact: true,
    });
  } else {
    let addKind = "fact";
    const memIn = h("input", { type: "text", class: "mem-composer-input", placeholder: "添加群组记忆，回车保存…" });
    const addBtn = h("button", { type: "button", class: "btn small primary", disabled: true }, "添加");
    memIn.oninput = () => {
      addBtn.disabled = !memIn.value.trim();
    };
    const kindSeg = h("div", { class: "segmented-control mem-kind-seg", role: "radiogroup", "aria-label": "类型" });
    const paintKind = () => {
      fill(
        kindSeg,
        ...["fact", "preference", "constraint"].map((k) =>
          h(
            "button",
            {
              type: "button",
              role: "radio",
              "aria-checked": String(addKind === k),
              class: `${addKind === k ? "active" : ""}${k === "constraint" ? " is-constraint" : ""}`,
              onclick: () => {
                addKind = k;
                paintKind();
                memIn.focus();
              },
            },
            CH_MEM_KIND_LABELS[k],
          ),
        ),
      );
    };
    paintKind();

    const submitAdd = async () => {
      const text = memIn.value.trim();
      if (!text) return;
      addBtn.disabled = true;
      try {
        await api(`${base}/memories`, {
          method: "POST",
          body: { text, kind: addKind },
        });
        memIn.value = "";
        addKind = "fact";
        paintKind();
        await reloadChannelMemory();
        toast("已添加");
      } catch (err) {
        toast(err.message);
      } finally {
        addBtn.disabled = !memIn.value.trim();
      }
    };
    addBtn.onclick = submitAdd;
    memIn.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing) void submitAdd();
    };

    const coldStart =
      !profile?.content && memories.length > 0
        ? renderColdStartBanner({
            scope,
            itemCount: memories.length,
            synthesizeUrl: ep.synthesize(),
            reload: reloadChannelMemory,
            onGenerated: () => {
              C.drawerMemTab = "profile";
            },
            compact: true,
          })
        : null;

    memBody = h(
      "div",
      { class: "ch-mem-items-wrap" },
      coldStart,
      h("div", { class: "mem-composer is-compact" }, memIn, h("div", { class: "mem-composer-right" }, kindSeg, addBtn)),
      memories.length
        ? h(
            "div",
            { class: "mem-list" },
            ...memories.map((m) => {
              const kind = m.kind ?? "fact";
              const kindTag = kind !== "fact" ? h("span", { class: `mem-kind-tag kind-${kind}` }, CH_MEM_KIND_LABELS[kind] ?? kind) : null;
              const evCount = m.evidence?.length || (m.sourceConv ? 1 : 0);
              return h(
                "div",
                { class: "mem-row" },
                h("div", { class: "mem-row-main" }, h("div", { class: "mem-row-text-static" }, kindTag, m.text)),
                h(
                  "div",
                  { class: "mem-row-actions" },
                  h(
                    "button",
                    {
                      type: "button",
                      class: `icon-btn mem-row-icon mem-ev-icon${evCount ? " has-ev" : ""}`,
                      title: "来源追溯",
                      "aria-label": "来源追溯",
                      onclick: () => openEvidenceDrawer(scope, m.id),
                    },
                    icon("eye"),
                    evCount ? h("span", { class: "mem-ev-num" }, String(evCount)) : null,
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      class: "icon-btn mem-row-icon danger",
                      title: "删除",
                      "aria-label": "删除",
                      onclick: async () => {
                        try {
                          await api(`${base}/memories/${encodeURIComponent(m.id)}`, { method: "DELETE" });
                          await reloadChannelMemory();
                        } catch (err) {
                          toast(err.message);
                        }
                      },
                    },
                    icon("trash"),
                  ),
                ),
              );
            }),
          )
        : h("div", { class: "mem-empty-inline" }, "暂无群组记忆"),
    );
  }

  return [
    h(
      "div",
      { class: "ch-card" },
      h("div", { class: "ch-card-row" }, h("strong", { style: "font-size:13px" }, "共享状态本"), h("span", { class: "mem-pill" }, `rev ${nb.rev}`)),
      h("div", { class: "ch-field" }, nbIn),
      h(
        "button",
        {
          type: "button",
          class: "btn primary small",
          style: "align-self:flex-end",
          onclick: async () => {
            try {
              const res = await api(`${base}/notebook`, {
                method: "PUT",
                body: { content: nbIn.value },
              });
              C.detail.notebook = res.notebook;
              renderChannelDrawer();
              toast("状态本已保存");
            } catch (err) {
              toast(err.message);
            }
          },
        },
        "保存",
      ),
    ),
    h(
      "div",
      { class: "ch-card" },
      h(
        "div",
        { class: "ch-card-row" },
        h("strong", { style: "font-size:13px" }, "群组记忆"),
        h("span", { class: "mem-pill" }, ch.isolated ? "已隔离" : "共享"),
      ),
      memTabs,
      memBody,
    ),
  ];
}

function renderDrawerTasks() {
  const ch = C.detail.channel;
  const scheduled = C.detail.scheduledTasks ?? [];
  const tasks = C.detail.tasks ?? [];
  const bots = ch.bots ?? [];

  const titleIn = h("input", { type: "text", placeholder: "例如：每日代码与依赖健康巡检" });
  const promptIn = h("textarea", { style: "min-height:68px", placeholder: "到点时在群组内执行的指令…" });
  const timeIn = h("input", { type: "time", value: "09:00" });
  const botSel = h(
    "select",
    {},
    h("option", { value: "" }, "默认由群组负责人执行"),
    ...bots.map((b) => h("option", { value: b.botId }, b.name)),
  );

  return [
    h(
      "div",
      { class: "ch-card" },
      h("strong", { style: "font-size:13px" }, `群组定时任务（${scheduled.length}）`),
      ...scheduled.map((t) =>
        h(
          "div",
          { class: "ch-mem-row" },
          h(
            "div",
            {},
            h("div", { style: "font-weight:600" }, t.title),
            h("div", { class: "ch-hint-text" }, t.enabled ? "已启用" : "已暂停"),
          ),
          h(
            "button",
            {
              type: "button",
              class: "btn ghost small",
              onclick: async () => {
                try {
                  await api(`/api/tasks/${encodeURIComponent(t.id)}/run`, { method: "POST" });
                  toast("已触发运行");
                } catch (err) {
                  toast(err.message);
                }
              },
            },
            "立即运行",
          ),
        ),
      ),
      h("div", { class: "ch-field" }, h("label", {}, "新建每日群组定时任务"), titleIn),
      h("div", { class: "ch-field" }, promptIn),
      h(
        "div",
        { style: "display:grid;grid-template-columns:110px 1fr;gap:8px" },
        h("div", { class: "ch-field" }, h("label", {}, "每天时间"), timeIn),
        h("div", { class: "ch-field" }, h("label", {}, "执行 Bot"), botSel),
      ),
      h(
        "button",
        {
          type: "button",
          class: "btn primary small",
          onclick: async () => {
            try {
              const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/tasks`, {
                method: "POST",
                body: {
                  title: titleIn.value,
                  prompt: promptIn.value,
                  schedule: { kind: "daily", time: timeIn.value.trim() || "09:00" },
                  notify: "smart",
                  botId: botSel.value || undefined,
                },
              });
              C.detail.scheduledTasks = res.scheduledTasks;
              renderChannelDrawer();
              toast("已创建群组定时任务");
            } catch (err) {
              toast(err.message);
            }
          },
        },
        "创建群组定时任务",
      ),
    ),
    h(
      "div",
      { class: "ch-card" },
      h("strong", { style: "font-size:13px" }, `近期群组协作任务（${tasks.length}）`),
      tasks.length
        ? h(
            "div",
            { style: "display:flex;flex-direction:column;gap:6px" },
            ...tasks.slice(0, 15).map((t) => {
              const owner = findBotInChannel(t.ownerBotId);
              return h(
                "div",
                { class: "ch-mem-row", style: "flex-direction:column;align-items:stretch" },
                h(
                  "div",
                  { class: "ch-card-row" },
                  h("span", { style: "font-weight:600" }, owner?.name ?? t.ownerBotId ?? "未分配"),
                  h("span", { class: "ch-tag" }, t.state),
                ),
                h("div", { class: "ch-hint-text" }, t.instruction.slice(0, 120)),
              );
            }),
          )
        : h("div", { class: "ch-hint-text" }, "暂无协作任务记录"),
    ),
  ];
}

function renderDrawerMembers() {
  const ch = C.detail.channel;
  const members = C.detail.members ?? [];
  const shareable = C.detail.shareableUsers ?? [];
  const sel = h(
    "select",
    {},
    h("option", { value: "" }, shareable.length ? "选择站内用户邀请加入…" : "没有可邀请的其他用户"),
    ...shareable.map((u) => h("option", { value: u.id }, `${u.name} (${u.role})`)),
  );

  return [
    h(
      "div",
      { class: "ch-card" },
      h("strong", { style: "font-size:13px" }, `群组成员（${members.length} 人）`),
      h("div", { class: "ch-hint-text" }, "多人共享群组会严格隔离所有成员的私人记忆，仅共享本群组指令、目录、状态本与群组记忆。"),
      ...members.map((m) =>
        h(
          "div",
          { class: "ch-mem-row" },
          h("span", {}, `${m.name}${m.role === "owner" ? "（创建者）" : ""}`),
          m.role !== "owner" && (ch.isOwner || m.userId === S.user?.id)
            ? h(
                "button",
                {
                  type: "button",
                  class: "btn ghost small",
                  onclick: async () => {
                    try {
                      const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/members/${encodeURIComponent(m.userId)}`, { method: "DELETE" });
                      if (res.left) {
                        discardChannelDraft(ch.id);
                        if (C.id === ch.id) leaveChannelView();
                        await reloadBotChannels();
                        toast("已退出群组");
                      } else {
                        C.detail = res;
                        renderChannelDrawer();
                        await reloadBotChannels();
                      }
                    } catch (err) {
                      toast(err.message);
                    }
                  },
                },
                m.userId === S.user?.id ? "退出" : "移除",
              )
            : null,
        ),
      ),
    ),
    ch.isOwner
      ? h(
          "div",
          { class: "ch-card" },
          h("strong", { style: "font-size:12.5px" }, "邀请站内成员共享此群组"),
          ch.sharingBlocked
            ? h("div", { style: "font-size:12px;color:var(--danger)" }, "群组中包含绑定个人专属账号引擎的 Bot，暂不可多人共享。")
            : h(
                "div",
                { class: "ch-inline-row" },
                sel,
                h(
                  "button",
                  {
                    type: "button",
                    class: "btn primary small",
                    disabled: !shareable.length,
                    onclick: async () => {
                      if (!sel.value) return;
                      try {
                        C.detail = await api(`/api/channels/${encodeURIComponent(ch.id)}/members`, {
                          method: "POST",
                          body: { userId: sel.value },
                        });
                        renderChannelDrawer();
                        await reloadBotChannels();
                        toast("已邀请成员加入群组");
                      } catch (err) {
                        toast(err.message);
                      }
                    },
                  },
                  "邀请",
                ),
              ),
        )
      : null,
  ].filter(Boolean);
}

// ---------- 新建群组弹窗 ----------

export function openCreateChannelModal(opener) {
  const bots = S.personalBots ?? [];
  const availableBots = bots.filter((b) => !b.unavailable);
  const selectedIds = new Set(availableBots.length ? [availableBots[0].id] : []);
  let leadId = availableBots[0]?.id ?? "";

  const nameIn = h("input", { type: "text", maxlength: "60", required: true, pattern: ".*\\S.*", title: "请填写群组名称", placeholder: "例如：Agent Loft 开发、财务月报、运维值守" });
  const titleIn = h("textarea", { rows: 2, maxlength: "160", placeholder: "一句话说明这个群组专门做什么" });
  const instIn = h("textarea", {
    rows: 3,
    placeholder: "填写群组专属指令（例如：本群组专门负责某仓库开发与维护，默认工作目录为 …）",
  });
  const iconCtrl = createAvatarControl("", false, renderChannelBadge({ icon: "#" }, "sheet-avatar"), "群组图标");
  const cwdCtrl = createCwdPickerControl({
    value: "",
    placeholder: "点击选择目录（留空使用工作区默认）",
  });
  const isoIn = h("input", { type: "checkbox", checked: true });
  const routeIn = h("input", { type: "checkbox", checked: true });

  const leadSel = h("select", {});
  const leadField = h("label", { class: "field" }, h("span", {}, "群组负责人（未 @ 点名时默认路由）"), leadSel);
  const syncLeadSelect = () => {
    const chosen = availableBots.filter((b) => selectedIds.has(b.id));
    if (!chosen.some((b) => b.id === leadId)) leadId = chosen[0]?.id ?? "";
    leadField.hidden = chosen.length === 0;
    fill(
      leadSel,
      ...chosen.map((b) => h("option", { value: b.id, selected: b.id === leadId }, `${b.name}（负责人）`)),
    );
  };
  leadSel.onchange = () => {
    leadId = leadSel.value;
  };

  const botChecks = bots.length
    ? h(
        "div",
        { class: "ch-bot-pick-list" },
        ...bots.map((b) => {
          const disabled = !!b.unavailable;
          const cb = h("input", {
            type: "checkbox",
            checked: !disabled && selectedIds.has(b.id),
            disabled,
            onchange: () => {
              if (cb.checked) selectedIds.add(b.id);
              else selectedIds.delete(b.id);
              syncLeadSelect();
            },
          });
          return h(
            "label",
            { class: `ch-bot-pick-item${disabled ? " is-disabled" : ""}` },
            cb,
            renderBotAvatar(b),
            h(
              "span",
              { class: "ch-bot-pick-info" },
              h("span", { class: "ch-bot-pick-name" }, b.name),
              disabled
                ? h("small", { class: "ch-bot-pick-sub" }, b.unavailable)
                : b.description
                  ? h("small", { class: "ch-bot-pick-sub" }, b.description)
                  : null,
            ),
          );
        }),
      )
    : h("div", { class: "ch-hint-text" }, "还没有创建 Bot，可以先建空群组稍后再添加 Bot。");
  syncLeadSelect();

  openCreationSheet({
    opener,
    title: "新建群组",
    submitText: "创建群组",
    fields: [iconCtrl.el, sheetField("群组名称", nameIn), sheetField("群组简介", titleIn)],
    groups: [
      { label: "成员 Bot", icon: "spark", summary: () => `${selectedIds.size} 个 Bot`, fields: [
        h("div", { class: "field" }, h("span", {}, "加入群组的 Bot（可多选）"), botChecks), leadField,
      ] },
      { label: "协作规则", icon: "shield", summary: () => routeIn.checked ? "自动路由已开启" : "自动路由已关闭", fields: [
        sheetField("群组专属指令", instIn),
        h("label", { class: "ch-check" }, isoIn, h("span", {}, "隔离群组记忆", h("small", {}, "群组内学到的记忆仅留在本群组"))),
        h("label", { class: "ch-check" }, routeIn, h("span", {}, "启用多 Bot 智能路由", h("small", {}, "负责人可根据分工自动转交或拆分任务"))),
      ] },
      { label: "工作目录", icon: "folder", summary: () => cwdCtrl.getValue() || "工作区默认目录", fields: [
        h("div", { class: "field" }, h("span", {}, "默认工作目录"), cwdCtrl.el),
      ] },
    ],
    create: async () => {
      const avatar = await iconCtrl.readValue();
      const cwd = cwdCtrl.getValue();
      return api("/api/channels", {
        method: "POST",
        body: {
          name: nameIn.value.trim(), title: titleIn.value.trim(), instructions: instIn.value.trim(), icon: "#",
          ...(avatar ? { avatar } : {}), ...(cwd ? { cwd } : {}),
          botIds: [...selectedIds], ...(leadId ? { leadBotId: leadId } : {}),
          isolated: isoIn.checked, autoRoute: routeIn.checked,
        },
      });
    },
    onCreated: async ({ channel }) => {
      await reloadBotChannels();
      await openChannel(channel.id);
      toast(`已创建群组「#${channel.name}」`);
    },
  });
}

// ---------- WebSocket 实时事件处理 ----------

/** 根据当前群组消息列表同步顶栏、输入槽与侧边栏的忙碌状态 */
function syncChannelBusy() {
  const anyStreaming = C.messages.some((x) => x.status === "streaming");
  const anyQueued = C.messages.some((x) => x.status === "queued");
  const schedule = C.detail?.schedule ?? [];
  const isBusy = anyStreaming || anyQueued || schedule.length > 0;
  const busyBotIds = [
    ...new Set(
      C.messages
        .filter((x) => x.authorKind === "bot" && x.status === "streaming")
        .map((x) => x.authorId),
    ),
  ];
  const sideCh = (S.botChannels ?? []).find((x) => x.id === C.id);
  for (const t of schedule) if (!busyBotIds.includes(t.botId)) busyBotIds.push(t.botId);
  const running = new Set(schedule.map(itemTopic));
  if (anyStreaming || anyQueued) running.add(C.topicId);
  for (const ch of new Set([C.detail?.channel, sideCh])) {
    if (ch?.mainState) ch.mainState.busy = running.has(null);
    for (const t of ch?.topics ?? []) t.busy = running.has(t.id);
  }

  if (C.detail?.channel) {
    C.detail.channel.busy = isBusy;
    C.detail.channel.busyBotIds = busyBotIds;
    for (const b of C.detail.channel.bots ?? []) {
      b.busy = busyBotIds.includes(b.botId);
    }
    renderChannelTopbarExtra();
    syncChannelTargetBar();
    syncChannelSendBtn();
  }

  if (sideCh) {
    sideCh.busy = isBusy;
    sideCh.busyBotIds = busyBotIds;
    for (const b of sideCh.bots ?? []) {
      b.busy = busyBotIds.includes(b.botId);
    }
    scheduleSidebar();
  }
}

export function onChannelWsEvent(msg) {
  if (msg.t === "channels") {
    void reloadBotChannels(msg.channelId);
    return;
  }
  if (S.view !== "channel" || !C.id || msg.channelId !== C.id) return;

  if (msg.t === "ch-schedule" && C.detail) {
    const affected = new Set([...(C.detail.schedule ?? []), ...msg.schedule].map(t => t.messageId));
    C.detail.schedule = msg.schedule;
    if (Array.isArray(msg.delegations)) C.detail.delegations = msg.delegations;
    for (const id of affected) {
      const entry = C.msgViews.get(id);
      if (entry?.kind === "user") {
        entry.root.querySelector(".ch-delivery")?.replaceWith(renderChannelQueueNote(entry.m));
        entry.root.querySelector(".user-actions")?.replaceWith(renderChannelUserActions(entry.m));
      }
    }
    refreshDelegationMonitors();
    syncChannelBusy();
    afterChannelLayout();
    if (hasOrphanStreaming()) scheduleReconcileStreaming(350);
    return;
  }

  if (msg.t === "ch-msg") {
    const incoming = msg.message;
    if (!inCurrentTopic(incoming)) {
      scheduleTopicRefresh();
      return;
    }
    if (C.topicId && incoming.authorKind === "user" && currentTopicState(C.detail?.channel)?.titleAuto) scheduleTopicRefresh();
    if (incoming.status === "divider") C.pinMessageId = null;
    const idx = C.messages.findIndex((x) => x.id === incoming.id);
    if (idx >= 0 && !isNewerMessage(incoming, C.messages[idx])) return;
    if (idx >= 0) C.messages[idx] = incoming;
    else C.messages.push(incoming);

    const existing = C.msgViews.get(incoming.id);
    const expectKind =
      incoming.status === "divider"
        ? "divider"
        : incoming.authorKind === "system"
          ? "system"
          : incoming.authorKind === "user"
            ? "user"
            : "ai";
    let pinIncoming = false;
    if (existing?.kind === "collaboration" && incoming.collaboration) {
      existing.m = incoming;
    } else if (existing?.root?.isConnected && existing.kind === "ai" && expectKind === "ai") {
      existing.m = incoming;
      patchChannelAi(existing);
    } else {
      const nextEntry = buildMessageEntry(incoming);
      if (existing?.root?.isConnected) {
        existing.root.replaceWith(nextEntry.root);
      } else if (C.timelineInnerEl) {
        C.timelineInnerEl.querySelector(".ch-empty")?.remove();
        C.timelineInnerEl.append(nextEntry.root);
      }
      if (nextEntry.kind === "user") {
        clampChannelUsers([nextEntry]);
        if (!existing && C.pinNext && (!S.user?.id || incoming.authorId === S.user.id)) {
          C.pinNext = false;
          pinIncoming = true;
        }
      }
    }
    syncChannelTimeline();

    // 同步 Bot 忙碌状态（同步顶栏、发送/目标槽位及侧边栏，不重建输入框）
    syncChannelBusy();
    if (incoming.authorKind === "bot") {
      const staleSameBot = C.messages.some(
        (m) => m.id !== incoming.id && m.status === "streaming" && m.authorId === incoming.authorId && (m.topicId ?? "") === (incoming.topicId ?? "") && m.seq < incoming.seq,
      );
      if (staleSameBot) scheduleReconcileStreaming(200);
    }
    if (pinIncoming) pinChannelToTop(incoming.id);
    else afterChannelLayout();
    markCurrentRead(incoming.seq);
    return;
  }

  if (msg.t === "ch-delta") {
    const m = C.messages.find((x) => x.id === msg.messageId);
    const entry = C.msgViews.get(msg.messageId);
    if (!m || !entry) return;
    m.text = (m.text || "") + (msg.delta || "");
    entry.m = m;
    const deleg = C.detail?.delegations?.find((d) => d.replyId === msg.messageId);
    if (deleg) {
      const hadStall = deleg.alert?.kind === "stall";
      deleg.lastActivityAt = Date.now();
      if (hadStall) {
        delete deleg.alert;
        refreshDelegationMonitors();
      }
    }
    scheduleChannelPatch(msg.messageId);
    return;
  }

  if (msg.t === "ch-step") {
    const m = C.messages.find((x) => x.id === msg.messageId);
    const entry = C.msgViews.get(msg.messageId);
    if (!m || !entry) return;
    m.steps = [...(m.steps ?? []), { kind: msg.kind, text: msg.text }];
    entry.m = m;
    const deleg = C.detail?.delegations?.find((d) => d.replyId === msg.messageId);
    if (deleg) {
      deleg.totalSteps = (deleg.totalSteps || 0) + 1;
      deleg.lastActivityAt = Date.now();
      if (deleg.alert?.kind === "stall") delete deleg.alert;
      refreshDelegationMonitors();
    }
    scheduleChannelPatch(msg.messageId);
    return;
  }

  if (msg.t === "ch-msg-del") {
    if (!C.msgViews.has(msg.messageId)) return scheduleTopicRefresh();
    C.messages = C.messages.filter((x) => x.id !== msg.messageId);
    const entry = C.msgViews.get(msg.messageId);
    entry?.root?.remove();
    C.msgViews.delete(msg.messageId);
    syncChannelTimeline();
    syncChannelBusy();
    afterChannelLayout();
    return;
  }

  if (msg.t === "ch-task") {
    if (C.detail) {
      const list = C.detail.tasks ?? [];
      const i = list.findIndex((x) => x.id === msg.task.id);
      if (i >= 0) list[i] = msg.task;
      else list.unshift(msg.task);
      C.detail.tasks = list;
      const entry = C.msgViews.get(msg.task.requestMsgId);
      if (entry) {
        entry.root.querySelector(".ch-delivery")?.replaceWith(renderChannelQueueNote(entry.m));
        afterChannelLayout();
      }
      if (["completed", "failed", "cancelled"].includes(msg.task.state)) {
        const stuck = C.messages.some((m) => m.taskId === msg.task.id && (m.status === "streaming" || m.status === "waiting"));
        if (stuck) scheduleReconcileStreaming(250);
      }
      if (C.drawerOpen && C.drawerTab === "tasks") renderChannelDrawer();
    }
    return;
  }

  if (msg.t === "ch-ix") {
    const ix = msg.interaction;
    const i = C.pending.findIndex((x) => x.id === ix.id);
    if (i >= 0) C.pending[i] = ix;
    else C.pending.push(ix);
    renderChannelInteractions();
    if (ix.settled && C.topicId && !currentTopicState(C.detail?.channel) && !C.pending.some(x => inCurrentTopic(x) && !x.settled)) {
      void openChannel(C.id);
    }
  }
}

export function resubscribeActiveChannel() {
  if (S.view === "channel" && C.id) {
    WS.raw({ t: "ch-sub", channelId: C.id });
    void refreshCurrentChannel(false);
  }
}
