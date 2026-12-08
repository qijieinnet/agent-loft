// Bot 频道前端视图：
//   - 侧栏「频道」固定分区 + 新建频道弹窗；
//   - 多 Bot 统一消息时间线（流式输出、思考过程折叠、附件上传预览、回复引用、审批/提问卡内嵌）；
//   - 输入框 @Bot 智能补全与目标 Bot 快捷切换；
//   - 右侧频道管理抽屉（设置/专属指令/共享目录/飞书绑定、Bot 成员与负责人、状态本与隔离记忆、定时任务与协作记录、多人共享成员）。
import { api } from "../lib/api.js";
import { fill, h, icon, ICON, isTouch, starsLoader, toast } from "../lib/dom.js";
import { copyText, patchMarkdown, renderMarkdown } from "../lib/markdown.js";
import { closeMenu, confirmDialog, modal, placePopover, showMenu, showPopover } from "../lib/overlay.js";
import { clockTime, relTime, setServerTime, tidyFooter } from "../lib/time.js";
import { WS } from "../lib/ws.js";
import { desktop, S, setContentHash, ui } from "../state.js";
import { fileToAvatarDataUrl, renderBotAvatar } from "./bots.js";
import {
  clampUserBubbles,
  placeChildren,
  renderAttachmentList,
  renderUploadChipNodes,
  syncStepsView,
  syncThinkingView,
} from "./chat-primitives.js";
import { changeCwd } from "./conv-actions.js";
import { linkReplyFiles } from "./file-preview.js";
import { renderInteraction } from "./interaction.js";
import { agentLabel, closeSide, renderSidebar, scheduleSidebar, sidebarMoveMenu } from "./sidebar.js";
import { renderTopbar, renderUsageBlock } from "./topbar.js";
import { cancelVoice, SpeechRec, toggleVoice } from "./voice.js";

let showArchived = false;

const C = {
  id: null,
  detail: null,
  messages: [],
  pending: [],
  hasMore: false,
  loading: false,
  sending: false,
  token: 0,
  drawerOpen: false,
  drawerTab: "settings",
  replyTo: null,
  selectedBots: new Set(),
  uploads: [],
  mentionState: null, // { start, query, items, index }
  el: null,
  timelineEl: null,
  timelineInnerEl: null,
  ixWrapEl: null,
  spacerEl: null,
  pinEl: null,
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
  micBtnEl: null,
  sendBtnEl: null,
  drawerHostEl: null,
  textareaEl: null,
  mentionPopEl: null,
  ro: null,
  follow: true,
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
 * 频道图标上传控件（与专家设置一致：仅显示一个圆形按钮，未上传显示加号，上传后显示图片）
 */
function createChannelIconControl({ icon: initialIcon = "#", avatar: initialAvatar = "", disabled = false } = {}) {
  const iconVal = initialIcon || "#";
  let avatarVal = initialAvatar || "";
  let avatarDirty = false;

  const fileIn = h("input", {
    type: "file",
    accept: "image/*",
    hidden: true,
    disabled,
  });

  const preview = h("button", {
    type: "button",
    class: "avatar-preview",
    title: disabled ? "频道图标" : "上传图标",
    "aria-label": disabled ? "频道图标" : "上传图标",
    disabled,
    onclick: () => fileIn.click(),
  });

  const paint = () => {
    fill(preview, avatarVal ? h("img", { src: avatarVal, alt: "", draggable: "false" }) : icon("plus"));
  };

  fileIn.onchange = async () => {
    const f = fileIn.files?.[0];
    fileIn.value = "";
    if (!f) return;
    try {
      avatarVal = await fileToAvatarDataUrl(f);
      avatarDirty = true;
      paint();
    } catch (err) {
      toast(err.message);
    }
  };

  paint();

  return {
    el: h("div", { class: "avatar-field" }, preview, fileIn),
    getIcon: () => iconVal,
    getAvatar: () => avatarVal,
    isAvatarDirty: () => avatarDirty,
  };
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

function clearChannelUploads() {
  for (const u of C.uploads) if (u.url) URL.revokeObjectURL(u.url);
  C.uploads = [];
}

export function currentChannelSummary() {
  if (S.view !== "channel" || !C.id) return null;
  return C.detail?.channel ?? (S.botChannels ?? []).find((x) => x.id === C.id) ?? null;
}

// ---------- 侧栏刷新与分区渲染 ----------

let reloadTimer = 0;
export async function reloadBotChannels(changedChannelId) {
  try {
    const data = await api(`/api/channels${showArchived ? "?archived=1" : ""}`);
    S.botChannels = data.channels ?? [];
    scheduleSidebar();
    if (S.view === "channel" && C.id && (!changedChannelId || changedChannelId === C.id)) {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => void refreshCurrentChannel(false), 250);
    }
  } catch {
    // 忽略瞬时网络错误
  }
}

export function renderChannelFoldedStatus() {
  const list = S.botChannels ?? [];
  if (list.some((c) => c.pendingCount > 0)) return h("span", { class: "dot ask", title: "频道中有待处理授权" });
  if (list.some((c) => c.busy)) return h("span", { class: "conv-spin", title: "频道成员运行中" });
  if (list.some((c) => c.unreadCount > 0)) return h("span", { class: "dot unread", title: "频道有未读消息" });
  return null;
}

/** 侧栏频道行 hover 时尾部横向叠加展示的成员 Bot 头像组 */
function renderChannelBotStack(bots) {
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

    rows.set(
      `channel:${ch.id}`,
      h(
        "button",
        {
          class: `conv-item sub ch-side-item${active ? " active" : ""}`,
          "data-channel-id": ch.id,
          title: tip,
          onclick: () => void openChannel(ch.id),
          oncontextmenu: (e) => {
            e.preventDefault();
            e.stopPropagation();
            const moves = sidebarMoveMenu(`channel:${ch.id}`, true);
            showMenu({ x: e.clientX, y: e.clientY }, [
              ...moves, ...(moves.length ? ["sep"] : []),
              { label: "打开频道", onclick: () => void openChannel(ch.id) },
              {
                label: "频道设置",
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
                    toast("已在频道中开启新对话");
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
                          label: "恢复频道",
                          onclick: async () => {
                            try {
                              await api(`/api/channels/${encodeURIComponent(ch.id)}/restore`, { method: "POST" });
                              await reloadBotChannels();
                              toast("已恢复频道");
                            } catch (err) {
                              toast(err.message);
                            }
                          },
                        }
                      : {
                          label: "归档频道",
                          onclick: async () => {
                            try {
                              await api(`/api/channels/${encodeURIComponent(ch.id)}/archive`, { method: "POST" });
                              if (C.id === ch.id) leaveChannelView();
                              await reloadBotChannels();
                              toast("已归档频道");
                            } catch (err) {
                              toast(err.message);
                            }
                          },
                        },
                    {
                      label: "删除频道…",
                      danger: true,
                      onclick: async () => {
                        const ok = await confirmDialog({
                          title: "删除频道",
                          message: `确认彻底删除频道「#${ch.name}」及其所有消息记录？频道中的 Bot 本身不会被删除。`,
                          confirmText: "删除",
                          danger: true,
                        });
                        if (!ok) return;
                        try {
                          await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: "DELETE" });
                          if (C.id === ch.id) leaveChannelView();
                          await reloadBotChannels();
                          toast("已删除频道");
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

// ---------- 进入与退出频道视图 ----------

function cleanupChannelDom() {
  cancelVoice();
  clearChannelUploads();
  if (C.id) WS.raw({ t: "ch-unsub", channelId: C.id });
  C.ro?.disconnect();
  C.ro = null;
  C.el?.remove();
  C.drawerHostEl?.remove();
  C.el = null;
  C.timelineEl = null;
  C.timelineInnerEl = null;
  C.ixWrapEl = null;
  C.spacerEl = null;
  C.pinEl = null;
  C.pinNext = false;
  C.smoothUntil = 0;
  C.toBottomEl = null;
  C.composerHostEl = null;
  C.composerEl = null;
  C.targetBarEl = null;
  C.replyBarEl = null;
  C.chipsEl = null;
  C.fileInputEl = null;
  C.addBtnEl = null;
  C.micBtnEl = null;
  C.sendBtnEl = null;
  C.drawerHostEl = null;
  C.textareaEl = null;
  C.mentionPopEl = null;
  C.mentionState = null;
  C.drawerOpen = false;
  C.sending = false;
  C.msgViews.clear();
  C.dirtyMsgs.clear();
  C.flushScheduled = false;
  ui.main?.classList.remove("channel-view");
}

export function leaveChannelView() {
  if (S.view !== "channel") return;
  cleanupChannelDom();
  C.id = null;
  C.detail = null;
  C.messages = [];
  C.pending = [];
  C.replyTo = null;
  C.selectedBots.clear();
  S.view = null;
  renderTopbar();
  renderSidebar();
}

document.addEventListener("aim:leave-view", () => {
  if (C.el || C.id) {
    cleanupChannelDom();
    C.id = null;
    C.detail = null;
    C.messages = [];
    C.pending = [];
  }
});

// 触屏点频道消息才展开操作栏；点其它消息或空白处收起（与 messages.js 保持一致）。
document.addEventListener("click", (e) => {
  if (S.view !== "channel" || !C.timelineEl || !matchMedia("(hover: none)").matches) return;
  const message = C.timelineEl.contains(e.target) ? e.target.closest(".ch-msg-user, .ch-msg-ai") : null;
  if (
    message &&
    (e.target.closest("button, a, input, textarea, select, summary, [role='button'], [contenteditable], .ai-actions, .user-actions") ||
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

export async function openChannel(channelId) {
  if (ui.settings && !(await ui.settings.close())) return;
  if (S.current) WS.raw({ t: "unsub", key: S.current });
  S.current = null;
  document.dispatchEvent(new Event("aim:leave-view"));

  S.view = "channel";
  S.items = [];
  S.turnAi = null;
  C.id = channelId;
  C.replyTo = null;
  C.selectedBots.clear();
  C.uploads = [];
  C.follow = true;
  C.pinEl = null;
  C.pinNext = false;
  C.smoothUntil = 0;
  C.sending = false;
  C.msgViews.clear();
  C.dirtyMsgs.clear();

  setContentHash(`#channel/${encodeURIComponent(channelId)}`);
  WS.presence();
  closeSide();

  ui.main.classList.remove("tasks-view");
  ui.main.classList.add("channel-view");

  mountChannelShell();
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
  const pin = C.pinEl;
  if (!C.spacerEl || !C.timelineEl) return;
  if (!pin?.isConnected) {
    C.pinEl = null;
    C.spacerEl.style.height = "0px";
    return;
  }
  const covered = Math.max(0, ui.topbar.getBoundingClientRect().bottom - C.timelineEl.getBoundingClientRect().top);
  const top = Math.max(0, pin.offsetTop - covered - 12);
  const contentH = (C.timelineInnerEl?.offsetHeight ?? 0) + (C.ixWrapEl?.offsetHeight ?? 0);
  const need = top + C.timelineEl.clientHeight - contentH;
  C.spacerEl.style.height = `${Math.max(0, Math.ceil(need))}px`;
  return top;
}

function afterChannelLayout() {
  if (!C.timelineEl) return;
  fitChannelSpacer();
  if (C.follow && performance.now() > C.smoothUntil) C.timelineEl.scrollTop = C.timelineEl.scrollHeight;
  updateChannelToBottomBtn();
}

/** 把刚发出的用户消息推到聊天窗口顶部，下面用留白撑住，回复增长时自然吃掉留白（与 messages.js 一致） */
function pinChannelToTop(el) {
  if (!C.timelineEl || !el) return;
  C.pinEl = el;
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

function mountChannelShell() {
  C.ro?.disconnect();
  C.el?.remove();
  C.drawerHostEl?.remove();
  C.timelineInnerEl = h("div", { class: "messages-inner ch-messages-inner" }, h("div", { class: "empty" }, starsLoader("lg")));
  C.ixWrapEl = h("div", { class: "ch-ix-wrap" });
  C.spacerEl = h("div", { class: "messages-spacer", "aria-hidden": "true" });
  C.timelineEl = h("div", { class: "messages ch-messages" }, C.timelineInnerEl, C.ixWrapEl, C.spacerEl);
  C.timelineEl.addEventListener("wheel", channelUserScrolled, { passive: true });
  C.timelineEl.addEventListener("touchmove", channelUserScrolled, { passive: true });
  C.timelineEl.addEventListener("pointerdown", (e) => e.target === C.timelineEl && channelUserScrolled());
  C.timelineEl.addEventListener("keydown", (e) => {
    if (["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "].includes(e.key)) channelUserScrolled();
  });
  C.timelineEl.addEventListener("scroll", updateChannelToBottomBtn, { passive: true });

  mountChannelComposer();
  C.drawerHostEl = h("div", { style: "display:contents" });

  const stage = h("div", { class: "ch-stage" }, C.timelineEl, C.composerHostEl);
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
}

async function refreshCurrentChannel(scrollBottom = false) {
  if (S.view !== "channel" || !C.id) return;
  const my = ++C.token;
  C.loading = true;
  try {
    const data = await api(`/api/channels/${encodeURIComponent(C.id)}`);
    if (my !== C.token || S.view !== "channel") return;
    if (Number.isFinite(data.serverTime)) setServerTime(data.serverTime);
    C.detail = data;
    C.messages = data.messages ?? [];
    C.hasMore = !!data.hasMore;
    C.pending = data.pending ?? [];
    // 同步侧栏里的摘要
    const idx = (S.botChannels ?? []).findIndex((c) => c.id === data.channel.id);
    if (idx >= 0) S.botChannels[idx] = data.channel;
    else (S.botChannels ??= []).unshift(data.channel);

    renderChannelTopbarExtra();
    renderTimeline();
    renderChannelInteractions();
    renderChannelComposer();
    renderChannelDrawer();
    scheduleSidebar();

    if (scrollBottom) scrollTimelineToBottom(true);
    else updateChannelToBottomBtn();
    // 标记已读
    if (data.channel.latestSeq > 0) {
      void api(`/api/channels/${encodeURIComponent(C.id)}/read`, {
        method: "POST",
        body: { seq: data.channel.latestSeq },
      })
        .then(() => {
          if (C.detail?.channel) C.detail.channel.unreadCount = 0;
          const item = (S.botChannels ?? []).find((c) => c.id === C.id);
          if (item) item.unreadCount = 0;
          scheduleSidebar();
        })
        .catch(() => {});
    }
  } catch (err) {
    if (my === C.token && C.timelineInnerEl) {
      fill(C.timelineInnerEl, h("div", { class: "empty" }, `加载频道失败：${err.message}`));
    }
  } finally {
    C.loading = false;
  }
}

function scrollTimelineToBottom(forceFollow = false) {
  if (forceFollow) {
    C.follow = true;
    C.smoothUntil = 0;
  }
  requestAnimationFrame(() => {
    afterChannelLayout();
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
    ch.isShared ? `共享频道（${ch.userCount} 人）` : "频道",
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
      row("记忆", ch.isolated ? "频道隔离" : "与个人共享"),
      bots.length > 1 ? row("路由", ch.autoRoute ? "负责人智能路由" : "默认由负责人回复") : null,
    ),
    renderUsageBlock(ch.usage, { title: "本频道 Token", emptyText: "本频道还没有 token 用量记录" }),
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

function channelAvatarButton(ch) {
  const btn = h(
    "button",
    {
      type: "button",
      class: "conv-expert-icon",
      "aria-label": `频道：${ch.name}`,
      onclick: () => {
        clearTimeout(chHoverCard.timer);
        if (ui.menu?.dataset.for === "channel-info" && !chHoverCard.pinned) {
          chHoverCard.pinned = true;
          return;
        }
        if (ui.menu?.dataset.for === "channel-info") return closeMenu();
        openChannelInfoCard(btn, ch, true);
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

export function renderChannelTopbar() {
  const ch = currentChannelSummary();
  if (!ch) return h("span", { class: "conv-name" }, "频道");
  return h("span", { class: "conv-name", title: ch.name }, ch.name);
}

export function renderChannelTopActions() {
  const ch = currentChannelSummary();
  if (!ch) return null;
  const doReset = async () => {
    try {
      const data = await api(`/api/channels/${encodeURIComponent(ch.id)}/reset`, { method: "POST" });
      C.detail = data;
      C.messages = data.messages ?? [];
      renderTimeline();
      scrollTimelineToBottom();
      toast("已开启新对话");
    } catch (err) {
      toast(err.message);
    }
  };
  const doCompact = async () => {
    try {
      const data = await api(`/api/channels/${encodeURIComponent(ch.id)}/compact`, { method: "POST" });
      C.detail = data;
      C.messages = data.messages ?? [];
      renderTimeline();
      scrollTimelineToBottom();
      toast(`已压缩 ${data.compactedCount ?? 0} 条消息`);
    } catch (err) {
      toast(err.message);
    }
  };
  return h(
    "div",
    { class: "top-actions", role: "group", "aria-label": "频道操作" },
    channelAvatarButton(ch),
    h(
      "button",
      {
        type: "button",
        class: "icon-btn top-more",
        title: "更多",
        "aria-label": "更多",
        onclick: (e) => {
          showMenu(e.currentTarget, [
            { label: "开启新对话", onclick: () => void doReset() },
            { label: "压缩上下文", onclick: () => void doCompact() },
            "sep",
            { label: C.drawerOpen ? "收起频道设置" : "频道设置", onclick: () => toggleChannelDrawer(C.drawerOpen ? false : true, "settings") },
            { label: "成员 Bot", onclick: () => toggleChannelDrawer(true, "bots") },
            { label: "状态本与记忆", onclick: () => toggleChannelDrawer(true, "memory") },
            { label: "定时与任务", onclick: () => toggleChannelDrawer(true, "tasks") },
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
  C.drawerOpen = open !== undefined ? open : !C.drawerOpen;
  if (tab) C.drawerTab = tab;
  renderChannelDrawer();
  renderChannelTopbarExtra();
}

function toggleTargetBot(botId) {
  if (C.selectedBots.has(botId)) C.selectedBots.delete(botId);
  else C.selectedBots.add(botId);
  renderChannelTopbarExtra();
  renderChannelComposer();
  C.textareaEl?.focus();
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

function renderReplyQuote(replyToId, isUser = false) {
  if (!replyToId) return null;
  const ref = C.messages.find((x) => x.id === replyToId);
  if (!ref) return null;
  const snippet = (ref.text || "").replace(/\s+/g, " ").trim().slice(0, 80) || (ref.attachments?.length ? "[附件]" : "");
  return h("div", { class: `ch-reply-quote${isUser ? " is-user" : ""}` }, `回复 ${ref.authorName}：${snippet}`);
}

function markLatestChannelAi() {
  let latestId = null;
  for (let i = C.messages.length - 1; i >= 0; i--) {
    const m = C.messages[i];
    if (m.authorKind === "user") break;
    if ((m.authorKind === "bot" || m.authorKind === "task") && m.status !== "streaming") {
      latestId = m.id;
      break;
    }
  }
  for (const [id, entry] of C.msgViews) {
    if (entry.kind === "ai") entry.root.classList.toggle("latest", id === latestId);
  }
}

function renderChannelAiActions(m) {
  const working = m.status === "streaming";
  if (working) return null;
  const hasBody = !!m.text;
  const note = [m.createdAt ? clockTime(m.createdAt) : "", tidyFooter(m.footer)].filter(Boolean).join("　");
  if (!hasBody && !note) return null;
  return h(
    "div",
    { class: "ai-actions" },
    hasBody ? h("button", { type: "button", class: "icon-btn", title: "复制", onclick: () => copyText(m.text) }, icon("copy")) : null,
    note ? h("span", { class: "footer-note" }, note) : null,
  );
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

  v.replyQuote = renderReplyQuote(m.replyToId, false);

  syncStepsView(v, m.steps, {
    working,
    open: entry.stepsOpen ?? false,
    onToggle: (open) => (entry.stepsOpen = open),
  });

  const enhance = m.convKey ? (box, opts) => linkReplyFiles(box, { ...opts, convKey: m.convKey }) : undefined;
  if (m.text) {
    if (!v.body) v.body = h("div", { class: "md" });
    patchMarkdown(v.body, m.text, { live: working, enhance });
  } else {
    v.body = null;
  }

  const attKey = (m.attachments ?? []).map((a) => `${a.path}:${a.name}`).join("|");
  if (v.attKey !== attKey) {
    v.attKey = attKey;
    v.atts = renderAttachmentList(m.attachments, { align: "start" });
  }

  syncThinkingView(v, {
    working,
    hasContent: !!(m.text || m.steps?.length),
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

  const actionsKey = working ? "working" : `${m.status}|${m.text.length}|${m.footer ?? ""}`;
  if (v.actionsKey !== actionsKey) {
    v.actionsKey = actionsKey;
    v.actions = renderChannelAiActions(m);
  }

  placeChildren(entry.root, [v.head, v.replyQuote, v.steps, v.body, v.atts, v.thinking, v.error, v.cancelled, v.actions]);
}

async function jumpQueuedChannelMessage(msgId, btn) {
  if (!C.id || !msgId) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/channels/${encodeURIComponent(C.id)}/messages/${encodeURIComponent(msgId)}/jump`, {
      method: "POST",
      body: {},
    });
    if (res?.message) toast(res.message);
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(err.message);
  }
}

async function cancelQueuedChannelMsg(m, btn) {
  if (!C.id || !m?.id) return;
  const sure = await confirmDialog({
    title: "撤销排队并编辑这条消息？",
    message: "这条消息会从排队中移出，文字会放回输入框，方便修改后重新发送。",
    confirmText: "撤销并编辑",
  });
  if (!sure) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/channels/${encodeURIComponent(C.id)}/messages/${encodeURIComponent(m.id)}/cancel-queued`, {
      method: "POST",
      body: {},
    });
    const text = res?.draft?.text ?? m.text ?? "";
    if (C.textareaEl && text) {
      C.textareaEl.value = C.textareaEl.value.trim() ? `${C.textareaEl.value}\n${text}` : text;
      autosizeChannelInput();
      syncChannelSendBtn();
      C.textareaEl.focus();
    }
    toast("已撤销排队，内容已放回输入框");
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(err.message);
  }
}

function renderChannelQueueNote(m) {
  if (m.status === "cancelled") {
    return h("div", { class: "queue-note dropped" }, "没有发出");
  }
  if (m.status !== "queued") return null;
  const ch = C.detail?.channel;
  const canCancel = !!(S.user?.id && (m.authorId === S.user.id || ch?.owner === S.user.id));
  return h(
    "div",
    { class: "queue-note" },
    h("span", { class: "shimmer" }, "排队中，等上一条回复完"),
    h(
      "button",
      {
        type: "button",
        class: "queue-jump",
        title: "停掉正在进行的回复，马上处理这条",
        onclick: (e) => void jumpQueuedChannelMessage(m.id, e.currentTarget),
      },
      "打断并发送",
    ),
    canCancel
      ? h(
          "button",
          {
            type: "button",
            class: "icon-btn",
            title: "撤销并编辑",
            "aria-label": "撤销并编辑",
            onclick: (e) => void cancelQueuedChannelMsg(m, e.currentTarget),
          },
          icon("undo"),
        )
      : null,
  );
}

function buildMessageEntry(m) {
  if (m.status === "divider") {
    const root = h("div", { class: "ch-divider", "data-msg-id": m.id }, h("span", {}, m.text));
    const entry = { m, kind: "divider", root, v: {} };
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
    const actions = m.text
      ? h(
          "div",
          { class: "user-actions", hidden: queued },
          h("button", { type: "button", class: "icon-btn", title: "复制", onclick: () => copyText(m.text) }, icon("copy")),
        )
      : null;
    entry.root = h(
      "div",
      { class: "msg-user-group ch-msg-user", "data-msg-id": m.id },
      !m.text && origin ? h("span", { class: "origin" }, origin) : null,
      renderReplyQuote(m.replyToId, true),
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

function renderTimeline() {
  if (!C.timelineInnerEl) return;
  C.msgViews.clear();
  C.dirtyMsgs.clear();
  const nodes = [];
  if (C.hasMore && C.messages.length) {
    nodes.push(
      h(
        "button",
        {
          type: "button",
          class: "btn ghost small ch-load-more",
          onclick: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            try {
              const firstSeq = C.messages[0]?.seq;
              const data = await api(`/api/channels/${encodeURIComponent(C.id)}/messages?beforeSeq=${firstSeq}&limit=50`);
              C.messages = [...(data.messages ?? []), ...C.messages];
              C.hasMore = !!data.hasMore;
              const prevHeight = C.timelineEl.scrollHeight;
              renderTimeline();
              C.timelineEl.scrollTop = C.timelineEl.scrollHeight - prevHeight;
              updateChannelToBottomBtn();
            } catch (err) {
              toast(err.message);
            }
          },
        },
        "加载更早消息",
      ),
    );
  }
  if (!C.messages.length) {
    const welcome = renderWelcomeCard();
    if (welcome) nodes.push(welcome);
  }
  for (const m of C.messages) nodes.push(buildMessageEntry(m).root);
  fill(C.timelineInnerEl, ...nodes);
  clampChannelUsers();
  markLatestChannelAi();
}

function renderChannelInteractions() {
  if (!C.ixWrapEl) return;
  const open = (C.pending ?? []).filter((ix) => !ix.settled);
  if (!open.length) {
    fill(C.ixWrapEl);
    return;
  }
  fill(
    C.ixWrapEl,
    ...open.map((ix) => {
      const bot = (C.detail?.channel?.bots ?? []).find((b) => b.convKey === ix.convKey);
      return h(
        "div",
        {},
        bot ? h("div", { class: "ch-ix-owner" }, `来自频道成员「${bot.name}」的请求：`) : null,
        renderInteraction({ ix }),
      );
    }),
  );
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
  const archived = !!ch?.archivedAt;
  const isBusy = !!ch?.busy;
  const draft = hasChannelDraft();
  if (C.textareaEl) {
    C.textareaEl.disabled = archived;
    C.textareaEl.readOnly = C.sending;
    C.textareaEl.classList.toggle("sending", C.sending);
    const bots = ch?.bots ?? [];
    C.textareaEl.placeholder = archived
      ? "频道已归档，请先恢复后再发送消息"
      : bots.length > 1
        ? "输入 @ 点名成员，随心输入"
        : "随心输入";
  }
  if (C.addBtnEl) C.addBtnEl.disabled = archived || C.sending;
  if (C.micBtnEl) C.micBtnEl.disabled = archived || C.sending;
  if (!C.sendBtnEl) return;
  if (C.sending) {
    C.sendBtnEl.innerHTML = '<span class="send-spinner"></span>';
    C.sendBtnEl.title = "发送中…";
    C.sendBtnEl.disabled = true;
    return;
  }
  const stop = isBusy && !draft && !archived;
  C.sendBtnEl.innerHTML = stop ? ICON.stop : ICON.send;
  C.sendBtnEl.title = stop ? "停止当前频道中正在运行的 Bot" : "发送";
  C.sendBtnEl.disabled = archived || (!stop && !draft);
}

function syncChannelReplyBar() {
  if (!C.replyBarEl) return;
  if (!C.replyTo) {
    C.replyBarEl.hidden = true;
    fill(C.replyBarEl);
    return;
  }
  const snippet = (C.replyTo.text || "").replace(/\s+/g, " ").trim().slice(0, 70) || "[附件]";
  C.replyBarEl.hidden = false;
  fill(
    C.replyBarEl,
    h("span", { class: "ch-reply-bar-text" }, `正在回复 ${C.replyTo.authorName}：${snippet}`),
    h(
      "button",
      {
        type: "button",
        class: "icon-btn ch-reply-close",
        title: "取消回复",
        "aria-label": "取消回复",
        onclick: () => {
          C.replyTo = null;
          syncChannelReplyBar();
        },
      },
      icon("x"),
    ),
  );
}

function syncChannelChips() {
  if (!C.chipsEl) return;
  fill(
    C.chipsEl,
    ...renderUploadChipNodes(C.uploads, {
      onRemove: (u) => {
        C.uploads = C.uploads.filter((x) => x !== u);
        if (u.url) URL.revokeObjectURL(u.url);
        syncChannelChips();
      },
    }),
  );
  syncChannelSendBtn();
}

function syncChannelTargetBar() {
  if (!C.targetBarEl) return;
  const ch = C.detail?.channel;
  const bots = ch?.bots ?? [];
  if (bots.length <= 1) {
    C.targetBarEl.hidden = true;
    fill(C.targetBarEl);
    return;
  }
  C.targetBarEl.hidden = false;
  fill(
    C.targetBarEl,
    h("span", { class: "ch-target-label" }, "发送给"),
    h(
      "button",
      {
        type: "button",
        class: `ch-bot-chip${C.selectedBots.size === 0 ? " selected" : ""}`,
        onclick: () => {
          C.selectedBots.clear();
          renderChannelTopbarExtra();
          syncChannelTargetBar();
        },
      },
      ch.autoRoute ? "自动路由" : "负责人",
    ),
    ...bots.map((b) =>
      h(
        "button",
        {
          type: "button",
          class: `ch-bot-chip${b.busy ? " busy" : ""}${C.selectedBots.has(b.botId) ? " selected" : ""}`,
          onclick: () => toggleTargetBot(b.botId),
        },
        `@${b.name}`,
      ),
    ),
  );
}

/** 仅同步频道输入框各局部槽位，不销毁重建 textarea（避免打断输入与 IME 组词） */
function renderChannelComposer() {
  syncChannelTargetBar();
  syncChannelReplyBar();
  syncChannelChips();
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
      updateMentionMenu();
      syncChannelSendBtn();
    },
    onblur: () =>
      setTimeout(() => {
        if (document.activeElement === C.textareaEl) return;
        closeMentionMenu();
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
      const isBusy = !!C.detail?.channel?.busy;
      if (isBusy && !hasChannelDraft()) void stopCurrentChannelRuns();
      else void sendCurrentChannelMessage();
    },
  });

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
  syncChannelSendBtn();
}

async function stopCurrentChannelRuns() {
  if (!C.id) return;
  try {
    await api(`/api/channels/${encodeURIComponent(C.id)}/stop`, { method: "POST", body: {} });
    toast("已停止当前运行");
  } catch (err) {
    toast(err.message);
  }
}

async function uploadChannelFiles(files) {
  if (!C.id || !files.length) return;
  const chId = C.id;
  for (const file of files) {
    const u = {
      name: file.name || "粘贴的图片.png",
      kind: file.type?.startsWith("image/") ? "image" : "file",
      uploading: true,
    };
    if (u.kind === "image") u.url = URL.createObjectURL(file);
    C.uploads.push(u);
    syncChannelChips();
    try {
      const res = await api(`/api/channels/${encodeURIComponent(chId)}/upload?name=${encodeURIComponent(u.name)}`, {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
      });
      if (C.id !== chId) {
        if (u.url) URL.revokeObjectURL(u.url);
        return;
      }
      Object.assign(u, { id: res.id, kind: res.kind, name: res.name, path: res.path, size: res.size, uploading: false });
      if (u.kind !== "image" && u.url) {
        URL.revokeObjectURL(u.url);
        delete u.url;
      }
    } catch (err) {
      C.uploads = C.uploads.filter((x) => x !== u);
      if (u.url) URL.revokeObjectURL(u.url);
      toast(`${u.name} 上传失败：${err.message}`);
    }
    syncChannelChips();
  }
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
  C.mentionState = { start: pos - m[1].length - 1, query, items, index: 0 };
  renderMentionPopup();
}

function renderMentionPopup() {
  if (!C.mentionPopEl) return;
  if (!C.mentionState) {
    C.mentionPopEl.hidden = true;
    fill(C.mentionPopEl);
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
  syncChannelSendBtn();
  ta.focus();
}

function closeMentionMenu() {
  C.mentionState = null;
  if (C.mentionPopEl) {
    C.mentionPopEl.hidden = true;
    fill(C.mentionPopEl);
  }
}

async function sendCurrentChannelMessage() {
  if (!C.id || !C.textareaEl || C.sending) return;
  cancelVoice();
  const text = C.textareaEl.value.trim();
  if (!text && !C.uploads.length) return;
  if (C.uploads.some((u) => u.uploading)) {
    toast("附件还在上传，稍等");
    return;
  }
  const uploadIds = C.uploads.map((u) => u.id);
  const targetBotIds = [...C.selectedBots];
  const replyToId = C.replyTo?.id;

  closeMentionMenu();
  C.sending = true;
  C.pinNext = true;
  syncChannelSendBtn();

  try {
    await api(`/api/channels/${encodeURIComponent(C.id)}/messages`, {
      method: "POST",
      body: {
        text,
        uploads: uploadIds,
        ...(targetBotIds.length ? { targetBotIds } : {}),
        ...(replyToId ? { replyToId } : {}),
      },
    });
    C.textareaEl.value = "";
    autosizeChannelInput();
    C.replyTo = null;
    clearChannelUploads();
    syncChannelReplyBar();
    syncChannelChips();
    if (!C.pinEl && !C.pinNext) scrollTimelineToBottom(true);
    else afterChannelLayout();
  } catch (err) {
    C.pinNext = false;
    toast(err.message);
  } finally {
    C.sending = false;
    syncChannelSendBtn();
  }
}

// ---------- 右侧频道管理抽屉 ----------

function renderChannelDrawer() {
  if (!C.drawerHostEl) return;
  if (!C.drawerOpen || !C.detail) {
    fill(C.drawerHostEl);
    return;
  }
  const ch = C.detail.channel;
  const tabs = [
    ["settings", "设置"],
    ["bots", `成员(${ch.botCount})`],
    ["memory", "状态本与记忆"],
    ["tasks", "定时与任务"],
    ["members", `共享(${ch.userCount})`],
  ];

  const body =
    C.drawerTab === "settings"
      ? renderDrawerSettings()
      : C.drawerTab === "bots"
        ? renderDrawerBots()
        : C.drawerTab === "memory"
          ? renderDrawerMemory()
          : C.drawerTab === "tasks"
            ? renderDrawerTasks()
            : renderDrawerMembers();

  fill(
    C.drawerHostEl,
    h(
      "aside",
      { class: "ch-drawer" },
      h(
        "div",
        { class: "ch-drawer-head" },
        h("h3", {}, `频道管理 · #${ch.name}`),
        h("button", { class: "icon-btn", "aria-label": "关闭", onclick: () => toggleChannelDrawer(false) }, icon("x")),
      ),
      h(
        "div",
        { class: "ch-drawer-tabs" },
        ...tabs.map(([id, label]) =>
          h(
            "button",
            {
              class: `ch-drawer-tab${C.drawerTab === id ? " active" : ""}`,
              onclick: () => {
                C.drawerTab = id;
                renderChannelDrawer();
              },
            },
            label,
          ),
        ),
      ),
      h("div", { class: "ch-drawer-body" }, ...body),
    ),
  );
}

function renderDrawerSettings() {
  const ch = C.detail.channel;
  const readOnly = !ch.isOwner;
  let folders = [...(ch.folders ?? [])];

  const nameIn = h("input", { type: "text", maxlength: "60", value: ch.name, disabled: readOnly });
  const titleIn = h("input", { type: "text", maxlength: "160", value: ch.title || "", placeholder: "一句话说明这个频道做什么", disabled: readOnly });
  const iconCtrl = createChannelIconControl({
    icon: ch.icon || "#",
    avatar: ch.avatar || "",
    disabled: readOnly,
  });
  const instIn = h("textarea", { placeholder: "频道专属系统指令：约定项目仓库、规范、术语或协作规则…", disabled: readOnly }, ch.instructions || "");
  const cwdCtrl = createCwdPickerControl({
    value: ch.cwd || "",
    placeholder: "点击选择目录（留空使用工作区默认）",
    disabled: readOnly,
  });
  const isoIn = h("input", { type: "checkbox", checked: ch.isolated, disabled: readOnly });
  const routeIn = h("input", { type: "checkbox", checked: ch.autoRoute, disabled: readOnly });
  const feishuBotSel = h(
    "select",
    { disabled: readOnly },
    h("option", { value: "" }, "不绑定飞书机器人"),
    ...(C.detail.feishuBots ?? []).map((fb) => h("option", { value: fb.id, selected: ch.feishuBotId === fb.id }, fb.name)),
  );
  const feishuChatIn = h("input", { type: "text", value: ch.feishuChatId || "", placeholder: "飞书群 chat_id（oc_...）", disabled: readOnly });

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

  const saveBtn = !readOnly
    ? h(
        "button",
        {
          type: "button",
          class: "btn primary",
          onclick: async () => {
            const name = nameIn.value.trim();
            if (!name) return toast("频道名称不能为空");
            saveBtn.disabled = true;
            try {
              const data = await api(`/api/channels/${encodeURIComponent(ch.id)}`, {
                method: "PATCH",
                body: {
                  name,
                  title: titleIn.value.trim(),
                  icon: iconCtrl.getIcon(),
                  ...(iconCtrl.isAvatarDirty() ? { avatar: iconCtrl.getAvatar() || null } : {}),
                  instructions: instIn.value.trim(),
                  cwd: cwdCtrl.getValue() || null,
                  folders,
                  isolated: isoIn.checked,
                  autoRoute: routeIn.checked,
                  feishuBotId: feishuBotSel.value || null,
                  feishuChatId: feishuChatIn.value.trim() || null,
                },
              });
              C.detail = data;
              await reloadBotChannels();
              renderChannelDrawer();
              renderChannelTopbarExtra();
              renderTimeline();
              toast("频道设置已保存");
            } catch (err) {
              toast(err.message);
            } finally {
              saveBtn.disabled = false;
            }
          },
        },
        "保存设置",
      )
    : null;

  return [
    h("div", { class: "ch-field" }, h("label", {}, "频道名称"), nameIn),
    h("div", { class: "ch-field" }, h("label", {}, "频道简介 / 称号"), titleIn),
    h("div", { class: "ch-field" }, h("label", {}, "图标"), iconCtrl.el),
    h("div", { class: "ch-field" }, h("label", {}, "频道专属指令"), instIn),
    h("div", { class: "ch-field" }, h("label", {}, "默认工作目录（点击选择）"), cwdCtrl.el),
    h("div", { class: "ch-field" }, h("label", {}, "共享目录列表（最多 8 个）"), foldersWrap),
    h(
      "label",
      { class: "ch-check" },
      isoIn,
      h("span", {}, "开启频道记忆隔离", h("small", {}, "成员在此学到的记忆仅保存在本频道，不污染其他私聊上下文")),
    ),
    h(
      "label",
      { class: "ch-check" },
      routeIn,
      h("span", {}, "多 Bot 自动智能路由", h("small", {}, "未 @ 点名时由频道负责人自动判断直接处理或转交专业成员")),
    ),
    (C.detail.feishuBots ?? []).length > 0
      ? h(
          "div",
          { class: "ch-card" },
          h("strong", { style: "font-size:12.5px" }, "飞书群聊双向绑定"),
          h("div", { class: "ch-field" }, h("label", {}, "飞书机器人"), feishuBotSel),
          h("div", { class: "ch-field" }, h("label", {}, "飞书群 chat_id"), feishuChatIn),
        )
      : null,
    saveBtn,
    h(
      "div",
      { class: "ch-card" },
      h("strong", { style: "font-size:12.5px" }, "会话与历史维护"),
      h(
        "div",
        { class: "ch-actions-grid" },
        h(
          "button",
          {
            type: "button",
            class: "btn small",
            onclick: async () => {
              try {
                const data = await api(`/api/channels/${encodeURIComponent(ch.id)}/reset`, { method: "POST" });
                C.detail = data;
                C.messages = data.messages ?? [];
                renderTimeline();
                toast("已开启新对话");
              } catch (err) {
                toast(err.message);
              }
            },
          },
          "开启新对话",
        ),
        h(
          "button",
          {
            type: "button",
            class: "btn small",
            onclick: async () => {
              try {
                const data = await api(`/api/channels/${encodeURIComponent(ch.id)}/compact`, { method: "POST" });
                C.detail = data;
                C.messages = data.messages ?? [];
                renderTimeline();
                toast(`已压缩 ${data.compactedCount ?? 0} 条消息`);
              } catch (err) {
                toast(err.message);
              }
            },
          },
          "压缩上下文",
        ),
        ch.isOwner
          ? h(
              "button",
              {
                type: "button",
                class: "btn small",
                onclick: async () => {
                  const ok = await confirmDialog({
                    title: "清空频道历史",
                    message: "将删除本频道所有聊天记录和任务历史，频道配置、记忆、状态本与定时任务保持不变。",
                    confirmText: "清空",
                    danger: true,
                  });
                  if (!ok) return;
                  try {
                    const data = await api(`/api/channels/${encodeURIComponent(ch.id)}/clear-history`, { method: "POST" });
                    C.detail = data;
                    C.messages = data.messages ?? [];
                    renderTimeline();
                    toast("已清空历史");
                  } catch (err) {
                    toast(err.message);
                  }
                },
              },
              "清空历史",
            )
          : null,
        ch.isOwner
          ? h(
              "button",
              {
                type: "button",
                class: "btn danger small",
                onclick: async () => {
                  const ok = await confirmDialog({
                    title: "删除频道",
                    message: `确认彻底删除频道「#${ch.name}」？频道内的 Bot 不会被删除。`,
                    confirmText: "删除",
                    danger: true,
                  });
                  if (!ok) return;
                  try {
                    await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: "DELETE" });
                    leaveChannelView();
                    await reloadBotChannels();
                    toast("已删除频道");
                  } catch (err) {
                    toast(err.message);
                  }
                },
              },
              "删除频道",
            )
          : null,
      ),
    ),
  ].filter(Boolean);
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
      placeholder: "在本频道的职责分工备注（如：负责前端 UI）",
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
                            toast(`已将「${b.name}」设为频道负责人`);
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
    const noteIn = h("input", { type: "text", placeholder: "可选：该 Bot 在本频道的分工说明" });
    nodes.push(
      h(
        "div",
        { class: "ch-card" },
        h("strong", { style: "font-size:12.5px" }, "添加 Bot 到频道"),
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
                toast("已添加到频道");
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

function renderDrawerMemory() {
  const ch = C.detail.channel;
  const nb = C.detail.notebook ?? { content: "", rev: 1 };
  const memories = C.detail.memories ?? [];
  const nbIn = h("textarea", { style: "min-height:130px", placeholder: "记录项目约定、进展、接口地址或待办，频道内所有 Bot 实时可见…" }, nb.content);
  const memIn = h("input", { type: "text", placeholder: "添加一条频道专属记忆…" });

  return [
    h(
      "div",
      { class: "ch-card" },
      h("div", { class: "ch-card-row" }, h("strong", { style: "font-size:13px" }, "频道共享状态本（Notebook）"), h("span", { class: "ch-hint-text" }, `rev ${nb.rev}`)),
      h("div", { class: "ch-field" }, nbIn),
      h(
        "button",
        {
          type: "button",
          class: "btn primary small",
          onclick: async () => {
            try {
              const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/notebook`, {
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
        "保存状态本",
      ),
    ),
    h(
      "div",
      { class: "ch-card" },
      h(
        "div",
        { class: "ch-card-row" },
        h("strong", { style: "font-size:13px" }, `频道记忆（${memories.length}）`),
        h("span", { class: "ch-tag" }, ch.isolated ? "已隔离" : "共享"),
      ),
      h(
        "div",
        { class: "ch-inline-row" },
        memIn,
        h(
          "button",
          {
            type: "button",
            class: "btn small",
            onclick: async () => {
              const text = memIn.value.trim();
              if (!text) return;
              try {
                const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/memories`, {
                  method: "POST",
                  body: { text },
                });
                C.detail.memories = res.memories;
                renderChannelDrawer();
                toast("已添加频道记忆");
              } catch (err) {
                toast(err.message);
              }
            },
          },
          "添加",
        ),
      ),
      memories.length
        ? h(
            "div",
            { style: "display:flex;flex-direction:column;gap:6px" },
            ...memories.map((m) =>
              h(
                "div",
                { class: "ch-mem-row" },
                h("span", {}, m.text),
                h(
                  "button",
                  {
                    type: "button",
                    class: "btn ghost small",
                    onclick: async () => {
                      try {
                        const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/memories/${encodeURIComponent(m.id)}`, { method: "DELETE" });
                        C.detail.memories = res.memories;
                        renderChannelDrawer();
                      } catch (err) {
                        toast(err.message);
                      }
                    },
                  },
                  "删",
                ),
              ),
            ),
          )
        : h("div", { class: "ch-hint-text" }, "还没有频道记忆。Bot 也可以通过 channel_remember 自动保存。"),
    ),
  ];
}

function renderDrawerTasks() {
  const ch = C.detail.channel;
  const scheduled = C.detail.scheduledTasks ?? [];
  const tasks = C.detail.tasks ?? [];
  const bots = ch.bots ?? [];

  const titleIn = h("input", { type: "text", placeholder: "例如：每日代码与依赖健康巡检" });
  const promptIn = h("textarea", { style: "min-height:68px", placeholder: "到点时在频道内执行的指令…" });
  const timeIn = h("input", { type: "time", value: "09:00" });
  const botSel = h(
    "select",
    {},
    h("option", { value: "" }, "默认由频道负责人执行"),
    ...bots.map((b) => h("option", { value: b.botId }, b.name)),
  );

  return [
    h(
      "div",
      { class: "ch-card" },
      h("strong", { style: "font-size:13px" }, `频道定时任务（${scheduled.length}）`),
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
      h("div", { class: "ch-field" }, h("label", {}, "新建每日频道定时任务"), titleIn),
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
              toast("已创建频道定时任务");
            } catch (err) {
              toast(err.message);
            }
          },
        },
        "创建频道定时任务",
      ),
    ),
    h(
      "div",
      { class: "ch-card" },
      h("strong", { style: "font-size:13px" }, `近期频道协作任务（${tasks.length}）`),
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
      h("strong", { style: "font-size:13px" }, `频道成员（${members.length} 人）`),
      h("div", { class: "ch-hint-text" }, "多人共享频道会严格隔离所有成员的私人记忆，仅共享本频道指令、目录、状态本与频道记忆。"),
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
                        leaveChannelView();
                        await reloadBotChannels();
                        toast("已退出频道");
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
          h("strong", { style: "font-size:12.5px" }, "邀请站内成员共享此频道"),
          ch.sharingBlocked
            ? h("div", { style: "font-size:12px;color:var(--danger)" }, "频道中包含绑定个人专属账号引擎的 Bot，暂不可多人共享。")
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
                        toast("已邀请成员加入频道");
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

// ---------- 新建频道弹窗 ----------

export function openCreateChannelModal() {
  const bots = S.personalBots ?? [];
  const availableBots = bots.filter((b) => !b.unavailable);
  const selectedIds = new Set(availableBots.length ? [availableBots[0].id] : []);
  let leadId = availableBots[0]?.id ?? "";

  const nameIn = h("input", { type: "text", maxlength: "60", placeholder: "例如：Agent Loft 开发、财务月报、运维值守" });
  const titleIn = h("input", { type: "text", maxlength: "160", placeholder: "一句话说明这个频道专门做什么" });
  const instIn = h("textarea", {
    rows: 3,
    placeholder: "填写频道专属指令（例如：本频道专门负责某仓库开发与维护，默认工作目录为 …）",
  });
  const iconCtrl = createChannelIconControl({ icon: "#", avatar: "" });
  const cwdCtrl = createCwdPickerControl({
    value: "",
    placeholder: "点击选择目录（留空使用工作区默认）",
  });
  const isoIn = h("input", { type: "checkbox", checked: true });
  const routeIn = h("input", { type: "checkbox", checked: true });

  const leadSel = h("select", {});
  const leadField = h("label", { class: "field" }, h("span", {}, "频道负责人（未 @ 点名时默认路由）"), leadSel);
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
    : h("div", { class: "ch-hint-text" }, "还没有创建 Bot，可以先建空频道稍后再添加 Bot。");
  syncLeadSelect();

  const body = h(
    "div",
    { class: "modal-body" },
    h("label", { class: "field" }, h("span", {}, "频道名称"), nameIn),
    h("label", { class: "field" }, h("span", {}, "频道简介"), titleIn),
    h("div", { class: "field" }, h("span", {}, "图标"), iconCtrl.el),
    h("label", { class: "field" }, h("span", {}, "频道专属指令"), instIn),
    h("div", { class: "field" }, h("span", {}, "默认工作目录（可选）"), cwdCtrl.el),
    h("div", { class: "field" }, h("span", {}, "加入频道的 Bot（可多选）"), botChecks),
    leadField,
    h("label", { class: "ch-check" }, isoIn, h("span", {}, "隔离频道记忆", h("small", {}, "频道内学到的记忆仅留在本频道"))),
    h("label", { class: "ch-check" }, routeIn, h("span", {}, "启用多 Bot 智能路由", h("small", {}, "负责人可根据分工自动转交或拆分任务"))),
  );

  const submit = h("button", { type: "button", class: "btn primary" }, "创建频道");
  const cancel = h("button", { type: "button", class: "btn ghost" }, "取消");
  const close = modal({
    title: "新建 Bot 频道",
    className: "ch-modal",
    body,
    foot: h("div", { class: "modal-foot" }, cancel, submit),
  });

  cancel.onclick = () => close();
  submit.onclick = async () => {
    const name = nameIn.value.trim();
    if (!name) {
      nameIn.focus();
      return toast("请填写频道名称");
    }
    submit.disabled = true;
    try {
      const avatar = iconCtrl.getAvatar();
      const cwd = cwdCtrl.getValue();
      const res = await api("/api/channels", {
        method: "POST",
        body: {
          name,
          title: titleIn.value.trim(),
          instructions: instIn.value.trim(),
          icon: iconCtrl.getIcon(),
          ...(avatar ? { avatar } : {}),
          ...(cwd ? { cwd } : {}),
          botIds: [...selectedIds],
          ...(leadId ? { leadBotId: leadId } : {}),
          isolated: isoIn.checked,
          autoRoute: routeIn.checked,
        },
      });
      close();
      await reloadBotChannels();
      await openChannel(res.channel.id);
      toast(`已创建频道「#${res.channel.name}」`);
    } catch (err) {
      toast(err.message);
      submit.disabled = false;
    }
  };
  setTimeout(() => nameIn.focus(), 30);
}

// ---------- WebSocket 实时事件处理 ----------

/** 根据当前频道消息列表同步顶栏、输入槽与侧边栏的忙碌状态 */
function syncChannelBusy() {
  const anyStreaming = C.messages.some((x) => x.status === "streaming");
  const anyQueued = C.messages.some((x) => x.authorKind === "user" && x.status === "queued");
  const isBusy = anyStreaming || anyQueued;
  const busyBotIds = [
    ...new Set(
      C.messages
        .filter((x) => x.authorKind === "bot" && x.status === "streaming")
        .map((x) => x.authorId),
    ),
  ];
  const sideCh = (S.botChannels ?? []).find((x) => x.id === C.id);
  const prevSideBusy = !!sideCh?.busy;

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
    if (prevSideBusy !== isBusy) scheduleSidebar();
  }
}

export function onChannelWsEvent(msg) {
  if (msg.t === "channels") {
    void reloadBotChannels(msg.channelId);
    return;
  }
  if (S.view !== "channel" || !C.id || msg.channelId !== C.id) return;

  if (msg.t === "ch-msg") {
    const incoming = msg.message;
    const idx = C.messages.findIndex((x) => x.id === incoming.id);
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
    let pinnedEl = null;
    if (existing?.root?.isConnected && existing.kind === "ai" && expectKind === "ai") {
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
          pinnedEl = nextEntry.root;
        }
      }
    }
    markLatestChannelAi();

    // 同步 Bot 忙碌状态（同步顶栏、发送/目标槽位及侧边栏，不重建输入框）
    syncChannelBusy();
    if (pinnedEl) pinChannelToTop(pinnedEl);
    else afterChannelLayout();
    void api(`/api/channels/${encodeURIComponent(C.id)}/read`, {
      method: "POST",
      body: { seq: incoming.seq },
    }).catch(() => {});
    return;
  }

  if (msg.t === "ch-delta") {
    const m = C.messages.find((x) => x.id === msg.messageId);
    const entry = C.msgViews.get(msg.messageId);
    if (!m || !entry) return;
    m.text = (m.text || "") + (msg.delta || "");
    entry.m = m;
    scheduleChannelPatch(msg.messageId);
    return;
  }

  if (msg.t === "ch-step") {
    const m = C.messages.find((x) => x.id === msg.messageId);
    const entry = C.msgViews.get(msg.messageId);
    if (!m || !entry) return;
    m.steps = [...(m.steps ?? []), { kind: msg.kind, text: msg.text }];
    entry.m = m;
    scheduleChannelPatch(msg.messageId);
    return;
  }

  if (msg.t === "ch-msg-del") {
    C.messages = C.messages.filter((x) => x.id !== msg.messageId);
    const entry = C.msgViews.get(msg.messageId);
    entry?.root?.remove();
    C.msgViews.delete(msg.messageId);
    markLatestChannelAi();
    syncChannelBusy();
    updateChannelToBottomBtn();
    return;
  }

  if (msg.t === "ch-task") {
    if (C.detail) {
      const list = C.detail.tasks ?? [];
      const i = list.findIndex((x) => x.id === msg.task.id);
      if (i >= 0) list[i] = msg.task;
      else list.unshift(msg.task);
      C.detail.tasks = list;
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
  }
}

export function resubscribeActiveChannel() {
  if (S.view === "channel" && C.id) {
    WS.raw({ t: "ch-sub", channelId: C.id });
    void refreshCurrentChannel(false);
  }
}
