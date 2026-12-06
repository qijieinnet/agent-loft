// Bot 频道前端视图：
//   - 侧栏「频道」固定分区 + 新建频道弹窗；
//   - 多 Bot 统一消息时间线（流式输出、思考过程折叠、附件上传预览、回复引用、审批/提问卡内嵌）；
//   - 输入框 @Bot 智能补全与目标 Bot 快捷切换；
//   - 右侧频道管理抽屉（设置/专属指令/共享目录/飞书绑定、Bot 成员与负责人、状态本与隔离记忆、定时任务与协作记录、多人共享成员）。
import { api } from "../lib/api.js";
import { fill, h, icon, ICON, starsLoader, toast } from "../lib/dom.js";
import { patchMarkdown, renderMarkdown } from "../lib/markdown.js";
import { confirmDialog, modal, showMenu } from "../lib/overlay.js";
import { relTime } from "../lib/time.js";
import { WS } from "../lib/ws.js";
import { S, setContentHash, ui } from "../state.js";
import { fileToAvatarDataUrl, renderBotAvatar } from "./bots.js";
import { changeCwd } from "./conv-actions.js";
import { renderInteraction } from "./interaction.js";
import { closeSide, renderSidebar, scheduleSidebar } from "./sidebar.js";
import { renderTopbar } from "./topbar.js";

let showArchived = false;

const COLORS = ["#5b7cfa", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#06b6d4", "#f97316"];
const ICONS = ["#", "🛠️", "🚀", "📊", "🧠", "📝", "🔍", "⚙️", "💬", "📦"];

const C = {
  id: null,
  detail: null,
  messages: [],
  pending: [],
  hasMore: false,
  loading: false,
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
  composerHostEl: null,
  drawerHostEl: null,
  textareaEl: null,
  mentionPopEl: null,
  follow: true,
  msgEls: new Map(), // messageId -> { root, mdEl, stepsEl }
};

// ---------- 辅助渲染与通用表单控件 ----------

export function renderChannelBadge(ch, extraCls = "") {
  if (ch.avatar) {
    return h("span", { class: `ch-badge is-img ${extraCls}`.trim(), style: `background:${ch.color || "#5b7cfa"}` }, h("img", { src: ch.avatar, alt: ch.name }));
  }
  return h("span", { class: `ch-badge ${extraCls}`.trim(), style: `background:${ch.color || "#5b7cfa"}` }, ch.icon || "#");
}

/**
 * 频道图标 / 图片上传控件：
 * - 点击左侧圆角徽标或「上传图片」按钮上传本地图片（居中裁剪为 128×128 data URL）
 * - 支持输入任意 Emoji / 符号或点击预设图标快捷切换
 * - 支持跟随主题色实时预览
 */
function createChannelIconControl({ icon: initialIcon = "#", avatar: initialAvatar = "", color: initialColor = COLORS[0], disabled = false } = {}) {
  let iconVal = initialIcon || "#";
  let avatarVal = initialAvatar || "";
  let colorVal = initialColor || COLORS[0];
  let avatarDirty = false;

  const fileIn = h("input", {
    type: "file",
    accept: "image/png,image/jpeg,image/webp,image/gif",
    hidden: true,
    disabled,
  });

  const preview = h("button", {
    type: "button",
    class: "ch-icon-preview",
    title: disabled ? "频道图标" : "点击上传频道图标图片",
    "aria-label": disabled ? "频道图标" : "点击上传频道图标图片",
    disabled,
    onclick: () => fileIn.click(),
  });

  const emojiIn = h("input", {
    type: "text",
    class: "ch-emoji-input",
    maxlength: "4",
    disabled,
    placeholder: "图标/Emoji",
    value: iconVal,
    "aria-label": "自定义频道图标",
  });

  const uploadBtn = h(
    "button",
    {
      type: "button",
      class: "btn small",
      disabled,
      onclick: () => fileIn.click(),
    },
    "上传图片",
  );

  const clearImgBtn = h(
    "button",
    {
      type: "button",
      class: "btn ghost small",
      disabled,
      hidden: !avatarVal,
      onclick: () => {
        avatarVal = "";
        avatarDirty = true;
        paint();
      },
    },
    "移除图片",
  );

  const presetRow = h("div", { class: "ch-icon-presets" });

  const paint = () => {
    preview.style.background = colorVal;
    preview.classList.toggle("is-img", !!avatarVal);
    if (avatarVal) {
      fill(preview, h("img", { src: avatarVal, alt: "" }));
    } else {
      fill(preview, h("span", {}, iconVal || "#"));
    }
    clearImgBtn.hidden = !avatarVal || disabled;
    uploadBtn.textContent = avatarVal ? "更换图片" : "上传图片";
    fill(
      presetRow,
      ...ICONS.map((ic) =>
        h(
          "button",
          {
            type: "button",
            class: `ch-icon-chip${!avatarVal && iconVal === ic ? " active" : ""}`,
            disabled,
            onclick: () => {
              iconVal = ic;
              emojiIn.value = ic;
              if (avatarVal) {
                avatarVal = "";
                avatarDirty = true;
              }
              paint();
            },
          },
          ic,
        ),
      ),
    );
  };

  emojiIn.oninput = () => {
    iconVal = emojiIn.value.trim() || "#";
    if (avatarVal) {
      avatarVal = "";
      avatarDirty = true;
    }
    paint();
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
    el: h(
      "div",
      { class: "ch-icon-editor" },
      h("div", { class: "ch-icon-editor-top" }, preview, emojiIn, uploadBtn, clearImgBtn, fileIn),
      presetRow,
    ),
    setColor: (col) => {
      colorVal = col || COLORS[0];
      paint();
    },
    getIcon: () => iconVal || "#",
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

function fileUrl(p, download = false) {
  return `/api/file?path=${encodeURIComponent(p)}${download ? "&download=1" : ""}`;
}

export function currentChannelSummary() {
  if (S.view !== "channel" || !C.id) return null;
  return C.detail?.channel ?? (S.botChannels ?? []).find((x) => x.id === C.id) ?? null;
}

// ---------- 侧栏刷新与分区渲染 ----------

let reloadTimer = 0;
export async function reloadBotChannels() {
  try {
    const data = await api(`/api/channels${showArchived ? "?archived=1" : ""}`);
    S.botChannels = data.channels ?? [];
    scheduleSidebar();
    if (S.view === "channel" && C.id) {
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

export function renderChannelSidebarItems() {
  const list = S.botChannels ?? [];
  const rows = [];

  for (const ch of list) {
    const active = S.view === "channel" && C.id === ch.id && !ui.settings;
    const tip = [
      `#${ch.name}${ch.archivedAt ? "（已归档）" : ""}`,
      ch.title || null,
      `${ch.botCount} 个 Bot${ch.isShared ? ` · 共享 ${ch.userCount} 人` : ""}`,
      ch.cwd ? `目录：${ch.cwd}` : null,
      "右键更多操作",
    ]
      .filter(Boolean)
      .join("\n");

    rows.push(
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
            showMenu({ x: e.clientX, y: e.clientY }, [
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
        h(
          "span",
          { class: "ch-side-meta" },
          ch.pendingCount > 0
            ? h("span", { class: "dot ask", title: `${ch.pendingCount} 项待处理授权` })
            : ch.busy
              ? h("span", { class: "conv-spin", title: "成员运行中" })
              : ch.unreadCount > 0 && !active
                ? h("span", { class: "ch-unread-pill" }, String(ch.unreadCount > 99 ? "99+" : ch.unreadCount))
                : h("span", { class: "ch-count-pill", title: `${ch.botCount} 个成员 Bot` }, String(ch.botCount)),
        ),
      ),
    );
  }
  return rows;
}

// ---------- 进入与退出频道视图 ----------

function cleanupChannelDom() {
  if (C.id) WS.raw({ t: "ch-unsub", channelId: C.id });
  C.el?.remove();
  C.drawerHostEl?.remove();
  C.el = null;
  C.timelineEl = null;
  C.timelineInnerEl = null;
  C.ixWrapEl = null;
  C.composerHostEl = null;
  C.drawerHostEl = null;
  C.textareaEl = null;
  C.mentionPopEl = null;
  C.drawerOpen = false;
  C.msgEls.clear();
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
  C.uploads = [];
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
  C.msgEls.clear();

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

function mountChannelShell() {
  C.el?.remove();
  C.drawerHostEl?.remove();
  C.timelineInnerEl = h("div", { class: "ch-timeline-inner" }, h("div", { class: "empty" }, starsLoader("lg")));
  C.ixWrapEl = h("div", { class: "ch-ix-wrap" });
  C.timelineEl = h("div", { class: "ch-timeline" }, C.timelineInnerEl, C.ixWrapEl);
  C.timelineEl.addEventListener("scroll", () => {
    const el = C.timelineEl;
    C.follow = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
  });
  C.composerHostEl = h("div", { class: "ch-composer-wrap" });
  C.drawerHostEl = h("div", { style: "display:contents" });

  const stage = h("div", { class: "ch-stage" }, C.timelineEl, C.composerHostEl);
  C.el = h("div", { class: "ch-shell" }, stage);
  ui.main.append(C.el);
  // 抽屉挂到 ui.layout 下（与 bot-drawer 一致），避免桌面端被绝对定位的 topbar 遮挡
  (ui.layout ?? ui.main).append(C.drawerHostEl);
}

async function refreshCurrentChannel(scrollBottom = false) {
  if (S.view !== "channel" || !C.id) return;
  const my = ++C.token;
  C.loading = true;
  try {
    const data = await api(`/api/channels/${encodeURIComponent(C.id)}`);
    if (my !== C.token || S.view !== "channel") return;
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

    if (scrollBottom) scrollTimelineToBottom();
    // 标记已读
    if (data.channel.latestSeq > 0) {
      void api(`/api/channels/${encodeURIComponent(C.id)}/read`, {
        method: "POST",
        body: { seq: data.channel.latestSeq },
      }).then(() => {
        if (C.detail?.channel) C.detail.channel.unreadCount = 0;
        const item = (S.botChannels ?? []).find((c) => c.id === C.id);
        if (item) item.unreadCount = 0;
        scheduleSidebar();
      }).catch(() => {});
    }
  } catch (err) {
    if (my === C.token && C.timelineInnerEl) {
      fill(C.timelineInnerEl, h("div", { class: "empty" }, `加载频道失败：${err.message}`));
    }
  } finally {
    C.loading = false;
  }
}

function scrollTimelineToBottom() {
  requestAnimationFrame(() => {
    if (C.timelineEl) C.timelineEl.scrollTop = C.timelineEl.scrollHeight;
  });
}

// ---------- 顶栏扩展（由 topbar.js 在 S.view === "channel" 时调用） ----------

export function renderChannelTopbar() {
  const ch = currentChannelSummary();
  if (!ch) return h("span", { class: "conv-name" }, "频道");
  return h(
    "div",
    { class: "ch-top-title" },
    renderChannelBadge(ch),
    h(
      "div",
      { class: "ch-top-text" },
      h("span", { class: "ch-top-name" }, ch.name),
      ch.title || ch.cwd ? h("span", { class: "ch-top-sub" }, [ch.title, ch.cwd].filter(Boolean).join(" · ")) : null,
    ),
    h(
      "div",
      { class: "ch-top-bots" },
      ...(ch.bots ?? []).map((b) =>
        h(
          "button",
          {
            class: `ch-bot-chip${b.busy ? " busy" : ""}${C.selectedBots.has(b.botId) ? " selected" : ""}`,
            title: `${b.name}${b.isLead ? "（频道负责人）" : ""}\n点击切换点名该 Bot`,
            onclick: () => toggleTargetBot(b.botId),
          },
          b.isLead ? "★ " : "",
          b.name,
        ),
      ),
    ),
  );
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
    { class: "top-actions ch-top-actions", role: "group", "aria-label": "频道操作" },
    h(
      "button",
      {
        class: "btn ghost small ch-top-desktop-btn",
        title: "在频道中开启新对话（插入分隔线，保留配置与记忆）",
        onclick: doReset,
      },
      "新对话",
    ),
    h(
      "button",
      {
        class: "btn ghost small ch-top-desktop-btn",
        title: "压缩频道上下文为精简摘要，节省 token",
        onclick: doCompact,
      },
      "压缩",
    ),
    h(
      "button",
      {
        class: `btn small ch-top-desktop-btn${C.drawerOpen ? " primary" : " ghost"}`,
        onclick: () => toggleChannelDrawer(!C.drawerOpen),
      },
      C.drawerOpen ? "收起面板" : "频道设置",
    ),
    h(
      "button",
      {
        class: "icon-btn ch-top-mobile-btn",
        title: "频道设置",
        "aria-label": "频道设置",
        onclick: () => toggleChannelDrawer(!C.drawerOpen),
      },
      icon("gear"),
    ),
    h(
      "button",
      {
        class: "icon-btn top-more ch-top-mobile-btn",
        title: "更多频道操作",
        "aria-label": "更多频道操作",
        onclick: (e) => {
          showMenu(e.currentTarget, [
            { label: "开启新对话", onclick: () => void doReset() },
            { label: "压缩上下文", onclick: () => void doCompact() },
            { label: "频道设置", onclick: () => toggleChannelDrawer(true, "settings") },
            { label: "成员 Bot", onclick: () => toggleChannelDrawer(true, "bots") },
            { label: "状态本与记忆", onclick: () => toggleChannelDrawer(true, "memory") },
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
    { class: "ch-welcome" },
    h(
      "div",
      { class: "ch-welcome-head" },
      renderChannelBadge(ch, "lg"),
      h(
        "div",
        {},
        h("h3", {}, `#${ch.name}`),
        h("p", { class: "ch-welcome-sub" }, ch.title || "专属协作频道：多位 Bot 围绕同一事务共享上下文、目录与记忆。"),
      ),
    ),
    ch.instructions ? h("div", { class: "ch-welcome-inst" }, ch.instructions) : null,
    h(
      "div",
      { class: "ch-welcome-tags" },
      ch.cwd ? h("span", { class: "ch-tag" }, `📁 ${ch.cwd}`) : null,
      h("span", { class: "ch-tag" }, ch.isolated ? "🔒 频道记忆隔离" : "🔗 记忆共享"),
      h("span", { class: "ch-tag" }, ch.autoRoute ? "🧭 负责人智能路由" : "👤 默认由负责人回复"),
      ch.isShared ? h("span", { class: "ch-tag" }, `👥 多人共享（${ch.userCount} 人）`) : null,
      ch.feishuChatId ? h("span", { class: "ch-tag" }, "🪶 已绑定飞书群") : null,
    ),
  );
}

function buildStepsEl(steps, streaming) {
  if (!steps?.length) return null;
  return h(
    "details",
    { class: "ch-msg-steps", ...(streaming ? { open: true } : {}) },
    h("summary", {}, `${streaming ? "思考与执行中" : "执行过程"}（${steps.length} 步）`),
    h(
      "ul",
      {},
      ...steps.slice(-30).map((s) => h("li", {}, `[${s.kind}] ${s.text}`)),
    ),
  );
}

function buildMessageEl(m) {
  if (m.status === "divider") {
    return h("div", { class: "ch-divider", "data-msg-id": m.id }, h("span", {}, m.text));
  }
  if (m.authorKind === "system") {
    const el = h(
      "div",
      { class: `ch-sys-msg${m.status === "error" ? " error" : ""}`, "data-msg-id": m.id },
      renderMarkdown(m.text),
    );
    return el;
  }

  const isUser = m.authorKind === "user";
  const isBot = m.authorKind === "bot";
  const botInfo = isBot ? findBotInChannel(m.authorId) : null;
  const replyRef = m.replyToId ? C.messages.find((x) => x.id === m.replyToId) : null;

  const avatar = isBot && botInfo
    ? renderBotAvatar({ name: botInfo.name, avatar: botInfo.avatar, expert: botInfo.expert })
    : h("span", { class: "ch-msg-avatar" }, isUser ? (m.authorName || "我").slice(0, 1) : "⏰");

  const stepsHost = h("div", {});
  const stepsNode = buildStepsEl(m.steps, m.status === "streaming");
  if (stepsNode) stepsHost.append(stepsNode);

  const mdEl = h("div", { class: "md" });
  if (m.text) {
    patchMarkdown(mdEl, m.text, { live: m.status === "streaming" });
  } else if (m.status === "streaming") {
    mdEl.append(h("span", { class: "ch-muted-text" }, "正在思考…"));
  }

  const attachEl = m.attachments?.length
    ? h(
        "div",
        { class: "ch-msg-attachments" },
        ...m.attachments.map((a) =>
          h(
            "a",
            { class: "ch-attach-link", href: fileUrl(a.path, a.kind !== "image"), target: "_blank", rel: "noopener noreferrer" },
            a.kind === "image" ? "🖼️" : "📎",
            a.name,
          ),
        ),
      )
    : null;

  const changesTag = m.changes?.fileCount
    ? h("span", {}, `改动 ${m.changes.fileCount} 个文件 (+${m.changes.added}/-${m.changes.removed})`)
    : null;

  const root = h(
    "div",
    { class: `ch-msg ${m.authorKind}${m.status === "error" ? " error" : ""}`, "data-msg-id": m.id },
    avatar,
    h(
      "div",
      { class: "ch-msg-body" },
      h(
        "div",
        { class: "ch-msg-head" },
        h("span", { class: "ch-msg-author" }, m.authorName),
        botInfo?.isLead ? h("span", { class: "ch-lead-pill" }, "负责人") : null,
        m.status === "streaming" ? h("span", { class: "ch-tag" }, "回复中…") : null,
        h("span", {}, relTime(m.createdAt)),
      ),
      replyRef
        ? h("div", { class: "ch-reply-quote" }, `回复 ${replyRef.authorName}：${replyRef.text.replace(/\s+/g, " ").slice(0, 80)}`)
        : null,
      h("div", { class: "ch-bubble" }, stepsHost, mdEl, attachEl),
      h(
        "div",
        { class: "ch-msg-foot" },
        m.footer ? h("span", {}, m.footer) : null,
        changesTag,
        h(
          "span",
          { class: "ch-msg-actions" },
          h(
            "button",
            {
              type: "button",
              onclick: () => {
                C.replyTo = m;
                renderChannelComposer();
                C.textareaEl?.focus();
              },
            },
            "回复",
          ),
          m.text
            ? h(
                "button",
                {
                  type: "button",
                  onclick: async () => {
                    try {
                      await navigator.clipboard.writeText(m.text);
                      toast("已复制");
                    } catch {
                      toast("复制失败，请手动选中复制");
                    }
                  },
                },
                "复制",
              )
            : null,
          C.detail?.channel?.isOwner || (isUser && m.authorId === S.user?.id)
            ? h(
                "button",
                {
                  type: "button",
                  onclick: async () => {
                    try {
                      await api(`/api/channels/${encodeURIComponent(C.id)}/messages/${encodeURIComponent(m.id)}`, { method: "DELETE" });
                      C.messages = C.messages.filter((x) => x.id !== m.id);
                      C.msgEls.delete(m.id);
                      root.remove();
                    } catch (err) {
                      toast(err.message);
                    }
                  },
                },
                "删除",
              )
            : null,
        ),
      ),
    ),
  );

  C.msgEls.set(m.id, { root, mdEl, stepsHost });
  return root;
}

function renderTimeline() {
  if (!C.timelineInnerEl) return;
  C.msgEls.clear();
  const nodes = [];
  if (C.hasMore && C.messages.length) {
    nodes.push(
      h(
        "button",
        {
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
            } catch (err) {
              toast(err.message);
            }
          },
        },
        "加载更早消息",
      ),
    );
  }
  const welcome = renderWelcomeCard();
  if (welcome) nodes.push(welcome);
  for (const m of C.messages) nodes.push(buildMessageEl(m));
  fill(C.timelineInnerEl, ...nodes);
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

// ---------- 输入框与 @Bot 自动补全 ----------

function renderChannelComposer() {
  if (!C.composerHostEl) return;
  const ch = C.detail?.channel;
  const bots = ch?.bots ?? [];
  const prevVal = C.textareaEl?.value ?? "";

  const replyBar = C.replyTo
    ? h(
        "div",
        { class: "ch-reply-bar" },
        h("span", {}, `正在回复 ${C.replyTo.authorName}：${C.replyTo.text.replace(/\s+/g, " ").slice(0, 70)}`),
        h(
          "button",
          {
            class: "btn ghost small",
            onclick: () => {
              C.replyTo = null;
              renderChannelComposer();
            },
          },
          "取消",
        ),
      )
    : null;

  const uploadsBar = C.uploads.length
    ? h(
        "div",
        { class: "ch-uploads-bar" },
        ...C.uploads.map((u, idx) =>
          h(
            "span",
            { class: "ch-upload-chip" },
            u.kind === "image" ? "🖼️" : "📎",
            u.name,
            h(
              "button",
              {
                class: "btn ghost small",
                style: "padding:0 4px",
                onclick: () => {
                  C.uploads.splice(idx, 1);
                  renderChannelComposer();
                },
              },
              "×",
            ),
          ),
        ),
      )
    : null;

  const targetBar = bots.length > 1
    ? h(
        "div",
        { class: "ch-target-bar" },
        h("span", {}, "发送对象："),
        h(
          "button",
          {
            class: `ch-bot-chip${C.selectedBots.size === 0 ? " selected" : ""}`,
            onclick: () => {
              C.selectedBots.clear();
              renderChannelTopbarExtra();
              renderChannelComposer();
            },
          },
          ch.autoRoute ? "自动路由" : "负责人",
        ),
        ...bots.map((b) =>
          h(
            "button",
            {
              class: `ch-bot-chip${C.selectedBots.has(b.botId) ? " selected" : ""}`,
              onclick: () => toggleTargetBot(b.botId),
            },
            `@${b.name}`,
          ),
        ),
      )
    : null;

  const fileInput = h("input", {
    type: "file",
    multiple: true,
    hidden: true,
    onchange: async () => {
      for (const f of fileInput.files ?? []) await uploadChannelFile(f);
      fileInput.value = "";
    },
  });

  const ta = h("textarea", {
    class: "ch-textarea",
    rows: 1,
    placeholder: ch?.archivedAt
      ? "频道已归档，请先恢复后再发送消息"
      : bots.length > 1
        ? `向 #${ch?.name ?? "频道"} 发消息… 输入 @ 点名某位 Bot，Enter 发送`
        : `向 #${ch?.name ?? "频道"} 发消息… Enter 发送，Shift+Enter 换行`,
    disabled: !!ch?.archivedAt,
  });
  ta.value = prevVal;
  C.textareaEl = ta;

  const autoResize = () => {
    ta.style.height = "auto";
    ta.style.height = `${Math.min(180, Math.max(24, ta.scrollHeight))}px`;
  };
  ta.addEventListener("input", () => {
    autoResize();
    updateMentionMenu();
  });
  ta.addEventListener("keydown", (e) => {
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
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void sendCurrentChannelMessage();
    }
  });
  ta.addEventListener("paste", async (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    for (const f of files) await uploadChannelFile(f);
  });

  const isBusy = !!ch?.busy;
  const sendBtn = h(
    "button",
    {
      class: "btn primary small",
      disabled: !!ch?.archivedAt,
      onclick: () => void sendCurrentChannelMessage(),
    },
    "发送",
  );
  const stopBtn = isBusy
    ? h(
        "button",
        {
          class: "btn danger small",
          title: "停止当前频道中正在运行的 Bot",
          onclick: async () => {
            try {
              await api(`/api/channels/${encodeURIComponent(C.id)}/stop`, { method: "POST", body: {} });
              toast("已停止当前运行");
            } catch (err) {
              toast(err.message);
            }
          },
        },
        "停止",
      )
    : null;

  const composer = h(
    "div",
    { class: "ch-composer" },
    replyBar,
    uploadsBar,
    targetBar,
    h(
      "div",
      { class: "ch-input-box" },
      fileInput,
      h("button", { class: "icon-btn", title: "上传附件", disabled: !!ch?.archivedAt, onclick: () => fileInput.click() }, icon("plus")),
      ta,
      stopBtn,
      sendBtn,
    ),
  );
  fill(C.composerHostEl, composer);
  autoResize();
}

async function uploadChannelFile(file) {
  if (!C.id) return;
  try {
    const res = await fetch(`/api/channels/${encodeURIComponent(C.id)}/upload?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: file,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "上传失败");
    C.uploads.push(data);
    renderChannelComposer();
  } catch (err) {
    toast(`上传失败：${err.message}`);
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
  C.mentionPopEl?.remove();
  if (!C.mentionState || !C.composerHostEl) return;
  const host = C.composerHostEl.querySelector(".ch-composer");
  if (!host) return;
  C.mentionPopEl = h(
    "div",
    { class: "ch-mention-pop" },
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
  host.append(C.mentionPopEl);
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
  ta.focus();
}

function closeMentionMenu() {
  C.mentionState = null;
  C.mentionPopEl?.remove();
  C.mentionPopEl = null;
}

async function sendCurrentChannelMessage() {
  if (!C.id || !C.textareaEl) return;
  const text = C.textareaEl.value.trim();
  const uploadIds = C.uploads.map((u) => u.id);
  if (!text && !uploadIds.length) return;
  const targetBotIds = [...C.selectedBots];
  const replyToId = C.replyTo?.id;

  C.textareaEl.value = "";
  C.textareaEl.style.height = "24px";
  C.replyTo = null;
  C.uploads = [];
  closeMentionMenu();
  C.follow = true;
  renderChannelComposer();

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
    scrollTimelineToBottom();
  } catch (err) {
    toast(err.message);
    if (C.textareaEl && !C.textareaEl.value) C.textareaEl.value = text;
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
  let pickedColor = ch.color || "#5b7cfa";
  let folders = [...(ch.folders ?? [])];

  const nameIn = h("input", { type: "text", maxlength: "60", value: ch.name, disabled: readOnly });
  const titleIn = h("input", { type: "text", maxlength: "160", value: ch.title || "", placeholder: "一句话说明这个频道做什么", disabled: readOnly });
  const iconCtrl = createChannelIconControl({
    icon: ch.icon || "#",
    avatar: ch.avatar || "",
    color: pickedColor,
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

  const colorWrap = h("div", { class: "ch-colors" });
  const paintColors = () => {
    fill(
      colorWrap,
      ...COLORS.map((col) =>
        h("button", {
          type: "button",
          class: `ch-color-dot${pickedColor === col ? " active" : ""}`,
          style: `background:${col}`,
          disabled: readOnly,
          onclick: () => {
            pickedColor = col;
            iconCtrl.setColor(col);
            paintColors();
          },
        }),
      ),
    );
  };
  paintColors();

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
                  color: pickedColor,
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
    h("div", { class: "ch-field" }, h("label", {}, "图标（点击预览图上传图片，或选预设/输入 Emoji）"), iconCtrl.el),
    h("div", { class: "ch-field" }, h("label", {}, "主题色"), colorWrap),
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
  let pickedColor = COLORS[0];
  const selectedIds = new Set(availableBots.length ? [availableBots[0].id] : []);
  let leadId = availableBots[0]?.id ?? "";

  const nameIn = h("input", { type: "text", maxlength: "60", placeholder: "例如：Agent Loft 开发、财务月报、运维值守" });
  const titleIn = h("input", { type: "text", maxlength: "160", placeholder: "一句话说明这个频道专门做什么" });
  const instIn = h("textarea", {
    rows: 3,
    placeholder: "填写频道专属指令（例如：本频道专门负责某仓库开发与维护，默认工作目录为 …）",
  });
  const iconCtrl = createChannelIconControl({ icon: "#", avatar: "", color: pickedColor });
  const cwdCtrl = createCwdPickerControl({
    value: "",
    placeholder: "点击选择目录（留空使用工作区默认）",
  });
  const isoIn = h("input", { type: "checkbox", checked: true });
  const routeIn = h("input", { type: "checkbox", checked: true });

  const colorRow = h("div", { class: "ch-colors" });
  const paintColors = () => {
    fill(
      colorRow,
      ...COLORS.map((col) =>
        h("button", {
          type: "button",
          class: `ch-color-dot${pickedColor === col ? " active" : ""}`,
          style: `background:${col}`,
          "aria-label": `主题色 ${col}`,
          onclick: () => {
            pickedColor = col;
            iconCtrl.setColor(col);
            paintColors();
          },
        }),
      ),
    );
  };
  paintColors();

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
    h("div", { class: "field" }, h("span", {}, "图标（点击预览图上传图片，或选预设/输入 Emoji）"), iconCtrl.el),
    h("div", { class: "field" }, h("span", {}, "主题色"), colorRow),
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
          color: pickedColor,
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

export function onChannelWsEvent(msg) {
  if (msg.t === "channels") {
    void reloadBotChannels();
    return;
  }
  if (S.view !== "channel" || !C.id || msg.channelId !== C.id) return;

  if (msg.t === "ch-msg") {
    const incoming = msg.message;
    const idx = C.messages.findIndex((x) => x.id === incoming.id);
    if (idx >= 0) C.messages[idx] = incoming;
    else C.messages.push(incoming);

    const existing = C.msgEls.get(incoming.id);
    const nextEl = buildMessageEl(incoming);
    if (existing?.root?.isConnected) {
      existing.root.replaceWith(nextEl);
    } else if (C.timelineInnerEl) {
      C.timelineInnerEl.append(nextEl);
    }

    // 同步 Bot 忙碌状态
    if (C.detail?.channel) {
      const anyStreaming = C.messages.some((x) => x.status === "streaming");
      C.detail.channel.busy = anyStreaming;
      for (const b of C.detail.channel.bots ?? []) {
        b.busy = C.messages.some((x) => x.authorKind === "bot" && x.authorId === b.botId && x.status === "streaming");
      }
      renderChannelTopbarExtra();
      renderChannelComposer();
    }
    if (C.follow) scrollTimelineToBottom();
    void api(`/api/channels/${encodeURIComponent(C.id)}/read`, {
      method: "POST",
      body: { seq: incoming.seq },
    }).catch(() => {});
    return;
  }

  if (msg.t === "ch-delta") {
    const m = C.messages.find((x) => x.id === msg.messageId);
    const ref = C.msgEls.get(msg.messageId);
    if (!m || !ref) return;
    m.text = (m.text || "") + (msg.delta || "");
    patchMarkdown(ref.mdEl, m.text, { live: true });
    if (C.follow) scrollTimelineToBottom();
    return;
  }

  if (msg.t === "ch-step") {
    const m = C.messages.find((x) => x.id === msg.messageId);
    const ref = C.msgEls.get(msg.messageId);
    if (!m || !ref) return;
    m.steps = [...(m.steps ?? []), { kind: msg.kind, text: msg.text }];
    const node = buildStepsEl(m.steps, true);
    fill(ref.stepsHost, ...(node ? [node] : []));
    if (C.follow) scrollTimelineToBottom();
    return;
  }

  if (msg.t === "ch-msg-del") {
    C.messages = C.messages.filter((x) => x.id !== msg.messageId);
    const ref = C.msgEls.get(msg.messageId);
    ref?.root?.remove();
    C.msgEls.delete(msg.messageId);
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
