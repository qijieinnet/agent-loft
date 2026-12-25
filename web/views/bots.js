// 个人与共享常驻 Bot 的侧栏固定分区、创建弹窗、顶栏控件与右侧抽屉（概览/状态本、任务、事件监听、记忆/通知、成员共享）。
import { api } from "../lib/api.js";
import { checkList, machineTools } from "../lib/tool-picker.js";
import { changeWeixinBinding } from "../lib/weixin-binding.js";
import { conversationDraftKey } from "../lib/drafts.js";
import { fill, h, icon, ICON, toast } from "../lib/dom.js";
import { closeMenu, confirmDialog, modal, placePopover, showMenu, showPopover } from "../lib/overlay.js";
import { relTime } from "../lib/time.js";
import { S, ui } from "../state.js";
import { changeCwd } from "./conv-actions.js";
import { draftIndicator } from "./drafts.js";
import { expertIcon } from "./experts.js";
import { discardConversationDraft } from "./composer.js";
import { pickBotEntryConvKey } from "../lib/shell-federation.js";
import { createSessionTabs, sessionStatus } from "./session-tabs.js";
import { openConversation } from "./messages.js";
import { closeSide, scheduleSidebar } from "./sidebar.js";
import { editTaskById, openTaskForm, runTaskById } from "./tasks.js";
import { selectRightPanel } from "./workspace-entry.js";

import { autoSizeTextarea, focusSheetPage, leaveSheet, openCreationSheet, resizeTextarea, sheetBackdrop, sheetField, sheetForm, sheetGroup, sheetHeader, sheetKeydown, sheetRow, syncAutoSizeTextareas } from "./settings-sheet.js";

const D = {
  open: false,
  botId: null,
  tab: "overview",
  detail: null,
  loading: false,
  token: 0,
  activityKind: "",
};

const FOLD_KEY = "aim.botsFolded";
let sectionFolded = localStorage.getItem(FOLD_KEY) === "1";
const dismissedRollover = new Set();

function insertAboveComposer(el) {
  const anchor = ui.ctxBar?.isConnected ? ui.ctxBar : ui.composer;
  anchor?.before(el);
}

/** 在输入框上方显示「本会话已临时放行的同类操作」徽章条，支持一键收回 */
function syncSessionAllowsBar(conv) {
  const existing = document.querySelector(".session-allows-bar");
  const allows = !S.view && conv?.sessionAllows?.length ? conv.sessionAllows : null;
  if (!allows || !ui.composer) {
    existing?.remove();
    return;
  }
  const bar = h(
    "div",
    { class: "session-allows-bar", role: "status" },
    h("span", {}, "本会话已放行："),
    ...allows.map((a) =>
      h(
        "span",
        { class: "session-allow-chip", title: `由 ${a.by} 放行，点击 × 立即收回` },
        a.label || a.toolKey,
        h(
          "button",
          {
            type: "button",
            "aria-label": `收回 ${a.label || a.toolKey}`,
            onclick: async () => {
              try {
                await api(`/api/conversations/${encodeURIComponent(conv.key)}/session-allows?toolKey=${encodeURIComponent(a.toolKey)}`, { method: "DELETE" });
                toast(`已收回「${a.label || a.toolKey}」的本会话放行`);
              } catch (err) {
                toast(err.message);
              }
            },
          },
          "×",
        ),
      ),
    ),
    allows.length > 1
      ? h(
          "button",
          {
            type: "button",
            class: "btn ghost small",
            onclick: async () => {
              try {
                await api(`/api/conversations/${encodeURIComponent(conv.key)}/session-allows`, { method: "DELETE" });
                toast("已收回本会话全部临时放行");
              } catch (err) {
                toast(err.message);
              }
            },
          },
          "全部收回",
        )
      : null,
  );
  if (existing && existing.parentElement === ui.composer.parentElement) existing.replaceWith(bar);
  else {
    existing?.remove();
    insertAboveComposer(bar);
  }
}

const ROLLOVER_RING_R = 7;
const ROLLOVER_RING_LEN = 2 * Math.PI * ROLLOVER_RING_R;

function rolloverRingHtml(pct) {
  const clamped = Math.max(0, Math.min(100, pct));
  const dash = ((clamped / 100) * ROLLOVER_RING_LEN).toFixed(2);
  const len = ROLLOVER_RING_LEN.toFixed(2);
  return `<svg viewBox="0 0 18 18"><circle cx="9" cy="9" r="${ROLLOVER_RING_R}" class="track"/><circle cx="9" cy="9" r="${ROLLOVER_RING_R}" class="bar" stroke-dasharray="${dash} ${len}" transform="rotate(-90 9 9)"/></svg>`;
}

/** 上下文占用 >= 80% 时，在 Bot 对话输入框上方弹出不打扰的一键滚存提示 */
export function syncBotRolloverHint(conv) {
  syncSessionAllowsBar(conv);
  const existing = document.querySelector(".bot-rollover-banner");
  const eligible =
    conv &&
    !S.view &&
    conv.botId &&
    conv.botRole !== "analysis" &&
    conv.botRole !== "delegation" &&
    (conv.context?.percent ?? 0) >= 80;
  const tag = eligible ? `${conv.key}:${conv.sessionId ?? "live"}` : "";
  if (!eligible || dismissedRollover.has(tag) || !ui.composer) {
    existing?.remove();
    return;
  }
  const pct = Math.round(conv.context.percent);
  const danger = pct >= 90;
  if (existing && existing.dataset.tag === tag && existing.parentElement === ui.composer.parentElement) {
    existing.classList.toggle("is-danger", danger);
    const pctEl = existing.querySelector(".bot-rollover-pct");
    if (pctEl) pctEl.textContent = `上下文已用 ${pct}%`;
    const ringEl = existing.querySelector(".bot-rollover-ring");
    if (ringEl) ringEl.innerHTML = rolloverRingHtml(pct);
    return;
  }
  existing?.remove();
  const rollBtn = h("button", {
    type: "button",
    class: "btn primary small bot-rollover-cta",
    onclick: async () => {
      rollBtn.disabled = true;
      rollBtn.textContent = "开启中…";
      try {
        await api(`/api/bots/${encodeURIComponent(conv.botId)}/rollover`, { method: "POST", body: { convKey: conv.key } });
        dismissedRollover.add(tag);
        banner.remove();
        toast("已开启新话题，下一条消息将带着最新工作状态本轻装开始");
      } catch (err) {
        toast(err.message);
        rollBtn.disabled = false;
        rollBtn.textContent = "开启新话题";
      }
    },
  }, "开启新话题");
  const skipBtn = h("button", {
    type: "button",
    class: "btn ghost small bot-rollover-skip",
    onclick: () => {
      dismissedRollover.add(tag);
      banner.remove();
    },
  }, "稍后");
  const banner = h(
    "div",
    { class: `bot-rollover-banner${danger ? " is-danger" : ""}`, "data-tag": tag, role: "status" },
    h(
      "div",
      { class: "bot-rollover-main" },
      h("span", { class: "bot-rollover-ring", "aria-hidden": "true", html: rolloverRingHtml(pct) }),
      h(
        "span",
        { class: "bot-rollover-text" },
        h("strong", { class: "bot-rollover-pct" }, `上下文已用 ${pct}%`),
        h("span", { class: "bot-rollover-desc" }, "开启新话题可节省 Token，保留聊天记录和状态本"),
      ),
    ),
    h("div", { class: "bot-rollover-actions" }, rollBtn, skipBtn),
  );
  insertAboveComposer(banner);
}

/** 把用户选择的本地图片在前端居中裁剪缩放到 128×128 的 data URL（复用后端 avatar 校验） */
export function fileToAvatarDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith("image/")) return reject(new Error("请选择图片文件"));
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const size = 128;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        const side = Math.min(img.width, img.height);
        const sx = (img.width - side) / 2;
        const sy = (img.height - side) / 2;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
        let data = canvas.toDataURL("image/webp", 0.85);
        if (!data.startsWith("data:image/webp")) data = canvas.toDataURL("image/png");
        resolve(data);
      } catch (err) {
        reject(err);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("读取图片失败"));
    };
    img.src = url;
  });
}

function isAvatarImage(val) {
  return typeof val === "string" && (val.startsWith("data:image/") || val.startsWith("/") || /^https?:\/\//i.test(val));
}

export function createAvatarControl(initialValue, disabled = false, fallback = null, label = "头像") {
  let value = isAvatarImage(initialValue) ? initialValue : "";
  let dirty = false;
  const fileIn = h("input", { type: "file", accept: "image/*", hidden: true, disabled });
  const preview = h("button", {
    type: "button",
    class: "avatar-preview",
    title: disabled ? label : `更换${label}`,
    "aria-label": disabled ? label : `更换${label}`,
    disabled,
    onclick: () => fileIn.click(),
  });
  const paint = () => {
    fill(preview, value ? h("img", { src: value, alt: "", draggable: "false" }) : fallback ?? icon("plus"));
  };
  let pending;
  fileIn.onchange = async () => {
    const f = fileIn.files?.[0];
    fileIn.value = "";
    if (!f) return;
    const upload = fileToAvatarDataUrl(f);
    pending = upload;
    try {
      const image = await upload;
      if (pending !== upload) return;
      value = image;
      dirty = true;
      paint();
      preview.dispatchEvent(new Event("change", { bubbles: true }));
    } catch (err) {
      toast(err.message);
    } finally {
      if (pending === upload) pending = null;
    }
  };
  paint();
  return {
    el: h("div", { class: "avatar-field" }, preview, fileIn,
      fallback && !disabled ? h("span", { class: "sheet-avatar-pencil", "aria-hidden": "true" }, icon("edit")) : null),
    getValue: () => value,
    readValue: async () => pending ?? value,
    isDirty: () => dirty,
  };
}

/** 工作目录选择控件：复用 conv-actions.js 的 changeCwd 目录选择器，支持恢复默认 */
function createBotCwdControl({ value = "", placeholder = "点击选择工作目录（留空使用默认目录）", disabled = false } = {}) {
  let cwd = value || "";
  let dirty = false;

  const labelEl = h("span", { class: "bot-cwd-text" });
  const pickBtn = h(
    "button",
    {
      type: "button",
      class: "btn bot-cwd-btn",
      disabled,
      onclick: () => {
        if (disabled) return;
        void changeCwd({
          current: cwd || "",
          onPick: (p) => {
            const next = p || "";
            if (next !== cwd) {
              cwd = next;
              dirty = true;
              paint();
              pickBtn.dispatchEvent(new Event("change", { bubbles: true }));
            }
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
      class: "bot-cwd-clear",
      "aria-label": "清除工作目录",
      title: "清除后使用默认工作目录",
      disabled,
      hidden: !cwd,
      onclick: () => {
        if (cwd) {
          cwd = "";
          dirty = true;
          paint();
          pickBtn.focus({ preventScroll: true });
          clearBtn.dispatchEvent(new Event("change", { bubbles: true }));
        }
      },
    },
    icon("x"),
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
    el: h("div", { class: "bot-cwd-row" }, pickBtn, clearBtn),
    getValue: () => cwd,
    isDirty: () => dirty,
  };
}

function parseHeaderLines(raw) {
  const out = {};
  for (const line of String(raw ?? "").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const idx = t.indexOf(":");
    if (idx <= 0) continue;
    const k = t.slice(0, idx).trim();
    const v = t.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function findPersonalBot(id) {
  return (S.personalBots ?? []).find((b) => b.id === id) ?? null;
}

export function findPersonalBotByConv(key) {
  if (!key) return null;
  const c = S.convs.get(key);
  if (c?.botId) return findPersonalBot(c.botId);
  return (S.personalBots ?? []).find((b) => botKeys(b).includes(key)) ?? null;
}

function botKeys(bot) {
  return [bot.mainConvKey, bot.dmConvKey, bot.sharedConvKey, ...(bot.threads ?? []).map((t) => t.key)].filter(Boolean);
}

// 本地操作和其他设备的 WS 刷新走同一条路径，优先切到右邻，其次左邻。
function applyBots(bots) {
  const current = !S.view && S.convs.get(S.current);
  const previous = current?.botRole === "thread" && findPersonalBot(current.botId);
  S.personalBots = bots;
  if (previous) {
    const next = findPersonalBot(previous.id);
    const index = previous.threads?.findIndex((t) => t.key === current.key) ?? -1;
    if (index >= 0 && next && !next.threads?.some((t) => t.key === current.key)) {
      const adjacent = next.threads?.[index] ?? next.threads?.[index - 1];
      void openConversation(adjacent?.key ?? next.defaultConvKey);
    }
  }
  scheduleSidebar();
  document.dispatchEvent(new Event("aim:bots"));
}

const threadsPath = (bot) => `/api/bots/${encodeURIComponent(bot.id)}/threads`;
let botsRequest = 0;
let probe;
let sessionBar;

async function changeThread(bot, method, key, body) {
  const path = threadsPath(bot) + (key ? "/" + encodeURIComponent(key) : "");
  const origin = S.current;
  try {
    const data = await api(path, { method, body });
    if (!findPersonalBot(bot.id)) return;
    if (data.info) S.convs.set(data.key, data.info);
    applyBots(S.personalBots.map((b) => b.id === bot.id ? data.bot : b));
    if (method === "DELETE") {
      S.convs.delete(key);
      S.resultReads.delete(key);
      discardConversationDraft(key);
    }
    if ((method === "POST" || body?.archived === false) && !S.view && S.current === origin) {
      const opened = openConversation(data.key);
      ui.input?.focus({ preventScroll: true });
      await opened;
    }
  } catch (err) {
    toast(err.message);
  }
}

async function removeThread(bot, thread) {
  const confirmed = await confirmDialog({
    title: "删除窗口？", sub: thread.title,
    message: thread.worktree ? "将删除对话、附件和隔离工作树。未合并的分支会保留。" : "将删除对话和附件，无法从历史恢复。",
    confirmText: "删除", danger: true,
  });
  if (confirmed) await changeThread(bot, "DELETE", thread.key);
}

async function showThreadHistory(bot, anchor) {
  if (ui.menu?.anchor === anchor) return closeMenu();
  const pop = showPopover(anchor, { place: "below" });
  pop.classList.add("session-history-pop");
  fill(pop, h("div", { class: "pop-head" }, "正在加载…"));
  placePopover(pop, anchor);
  try {
    const { threads } = await api(threadsPath(bot) + "?archived=1");
    if (!pop.isConnected) return;
    fill(pop, h("div", { class: "pop-head" }, threads.length ? "已归档" : "暂无历史窗口"),
      threads.reverse().map((t) => h("div", { class: "session-history-row" },
        h("button", { title: `恢复 ${t.title}`, onclick: () => {
          closeMenu();
          void changeThread(bot, "PATCH", t.key, { archived: false });
        } }, sessionStatus(t), h("span", { class: "session-label" }, t.title), t.worktree && icon("fork")),
        h("button", { title: "删除窗口", "aria-label": `删除 ${t.title}`, onclick: () => {
          closeMenu();
          void removeThread(bot, t);
        } }, icon("trash")),
      )));
    placePopover(pop, anchor);
  } catch (err) {
    if (pop.isConnected) { closeMenu(); toast(err.message); }
  }
}

/** 顶栏与侧栏共用实时会话/审批快照，后台窗口不必重新请求 Bot 详情。 */
export function botSessionTabs() {
  const c = !S.view && S.convs.get(S.current);
  if (!c?.botId || ["analysis", "delegation", "channel"].includes(c.botRole)) return null;
  const bot = findPersonalBot(c.botId);
  if (!bot) return null;
  sessionBar ??= createSessionTabs();
  // 标签和状态直接来自 bootstrap。Git 探测异步进行，不阻塞普通窗口的创建。
  if (S.user?.files && bot.cwd && (probe?.cwd !== bot.cwd || probe.expires < Date.now())) {
    const entry = { cwd: bot.cwd, expires: Date.now() + 60000 };
    probe = entry;
    api(`/api/dirs/git?path=${encodeURIComponent(bot.cwd)}`).then((result) => {
      entry.eligible = result.eligible;
      if (entry === probe) botSessionTabs();
    }).catch(() => {});
  }
  const pending = new Set([...S.pending.values()].filter((i) => !i.settled).map((i) => i.convKey));
  const tab = (id, title, summary) => {
    const info = S.convs.get(id);
    return {
      id, title: title ?? info?.title ?? summary?.title, fixed: !summary,
      busy: info?.busy ?? summary?.busy, pending: pending.has(id) || (!info && !!summary?.pending),
      unread: info ? (info.resultAt ?? 0) > (S.resultReads.get(id) ?? 0) : summary?.unread,
      branch: (info ?? summary)?.worktree?.branch,
    };
  };
  const fixed = bot.sharedConvKey
    ? [tab(bot.mainConvKey || bot.dmConvKey || "dm", "私聊"), tab(bot.sharedConvKey, "共享")]
    : [tab(bot.mainConvKey || bot.dmConvKey || bot.defaultConvKey, "主会话")];
  const threads = (bot.threads ?? []).map((t) => tab(t.key, null, t));
  const create = (worktree = false) => changeThread(bot, "POST", null, { worktree });
  sessionBar.update({
    tabs: [...fixed, ...threads], activeId: c.key,
    onSelect: (key) => key === "dm" ? openSharedBotDm(bot) : openConversation(key),
    onCreate: create,
    createOptions: S.user?.files && probe?.cwd === bot.cwd && probe?.eligible ? [
      { label: "新建并行窗口", shortLabel: "并行窗口", icon: "plus", onclick: () => create() },
      { label: "新建隔离分支窗口（Worktree）", shortLabel: "隔离分支", icon: "fork", onclick: () => create(true) },
    ] : null,
    onClose: (key) => changeThread(bot, "PATCH", key, { archived: true }),
    onRename: (key, title) => changeThread(bot, "PATCH", key, { title }),
    onDelete: (key) => removeThread(bot, S.convs.get(key) ?? bot.threads.find((t) => t.key === key)),
    hasHistory: !!bot.archivedThreadCount,
    onHistory: bot.archivedThreadCount ? (anchor) => showThreadHistory(bot, anchor) : null,
    loadHistory: bot.archivedThreadCount ? async () => {
      const { threads: archived } = await api(threadsPath(bot) + "?archived=1");
      return archived.reverse().map((t) => ({
        id: t.key, title: t.title, busy: t.busy, pending: t.pending, unread: t.unread,
        branch: t.worktree?.branch,
        onRestore: () => void changeThread(bot, "PATCH", t.key, { archived: false }),
        onDelete: () => void removeThread(bot, t),
      }));
    } : null,
  });
  return sessionBar;
}

export function isBotDrawerOpen() {
  return D.open && !!ui.botDrawer && !ui.botDrawer.hidden;
}

/** 从服务端刷新当前用户的个人与共享 Bot 列表 */
export async function reloadPersonalBots() {
  try {
    const request = ++botsRequest;
    const data = await api("/api/bots");
    if (request !== botsRequest) return;
    applyBots(data.bots ?? []);
    if (D.open && D.botId) {
      if (findPersonalBot(D.botId)) void loadDetail(D.botId, true);
      else closeBotDrawer();
    }
  } catch {
    // 断线时忽略，重连后 bootstrap 会同步
  }
}

export function renderBotAvatar(bot, sizeClass = "") {
  const extra = sizeClass ? ` ${sizeClass}` : "";
  if (bot.avatar?.startsWith("data:image/")) {
    return h("span", { class: `bot-avatar is-img${extra}` }, h("img", { src: bot.avatar, alt: "", draggable: "false" }));
  }
  if (bot.avatar) {
    return h("span", { class: `bot-avatar is-emoji${extra}` }, bot.avatar);
  }
  return h("span", { class: `bot-avatar${extra}` }, expertIcon(bot.expert ?? { id: bot.expertId, engine: bot.agent ?? "claude", icon: "🤖", color: "#5b7cfa" }));
}

async function openSharedBotDm(bot) {
  try {
    const { key } = await api(`/api/bots/${encodeURIComponent(bot.id)}/dm`, { method: "POST" });
    await reloadPersonalBots();
    closeSide();
    await openConversation(key);
  } catch (err) {
    toast(`打开私聊失败：${err.message}`);
  }
}

const rollingOverConvs = new Set();

export async function rolloverBotConv(bot, convKey, { confirm = true } = {}) {
  if (rollingOverConvs.has(convKey)) return;
  if (confirm) {
    const ok = await confirmDialog({
      title: "开启新话题（无感滚存上下文）？",
      message: "聊天记录和工作状态本都会保留，仅将底层引擎上下文切换到全新会话，避免长对话窗口膨胀。",
      confirmText: "滚存上下文",
    });
    if (!ok) return;
  }
  rollingOverConvs.add(convKey);
  try {
    await api(`/api/bots/${encodeURIComponent(bot.id)}/rollover`, {
      method: "POST",
      body: { convKey },
    });
    toast("已滚存上下文，下一条消息将带着最新状态本轻装开始");
  } catch (err) {
    toast(err.message);
  } finally {
    rollingOverConvs.delete(convKey);
  }
}

// ---------- 侧栏「Bot」分类（与「最近」/「项目」共用同款标题、折叠图标、+ 新建按钮和会话行） ----------

export function renderBotSidebarSection({ status, groupAttrs, renderItems, channelItems, channelStatus, onCreateChannel }) {
  const list = S.personalBots ?? [];
  const allKeys = list.flatMap(botKeys);
  const foldedDot = sectionFolded ? ((status && status(allKeys, null, true)) || channelStatus) : null;
  const addBtn = h(
    "button",
    {
      class: "proj-new",
      title: "新建 Bot 或群组",
      "aria-label": "新建 Bot 或群组",
      "aria-haspopup": "menu",
      onclick: (e) => {
        e.stopPropagation();
        if (ui.menu?.anchor === addBtn) return closeMenu();
        showMenu(addBtn, [
          { label: "新建 Bot", onclick: () => openCreateBotModal(addBtn) },
          ...(onCreateChannel ? [{ label: "新建群组", onclick: () => onCreateChannel(addBtn) }] : []),
        ]);
        if (ui.menu) ui.menu.anchor = addBtn;
      },
    },
    icon("plus"),
  );
  const head = h(
    "div",
    { class: "proj-row bot-group-row", ...groupAttrs },
    h(
      "button",
      {
        class: "conv-item proj",
        title: "Bot 与群组\n拖动可调整顺序，右键更多操作",
        "aria-expanded": String(!sectionFolded),
        onclick: () => {
          sectionFolded = !sectionFolded;
          localStorage.setItem(FOLD_KEY, sectionFolded ? "1" : "0");
          scheduleSidebar();
        },
      },
      h("span", { class: "title" }, "Bot"),
      h("span", { class: `caret${sectionFolded ? " folded" : ""}`, html: ICON.caret }),
      foldedDot,
    ),
    addBtn,
  );

  if (sectionFolded) return [head];

  const items = new Map();
  const openBotConv = async (key) => {
    if (ui.settings && !(await ui.settings.close())) return;
    closeSide();
    if (key !== S.current || S.view) await openConversation(key);
  };

  for (const bot of list) {
    const rows = [];
    items.set(`bot:${bot.id}`, rows);
    const keys = botKeys(bot);
    const isPrimaryActive = !S.view && !ui.settings && S.current === bot.defaultConvKey;
    const isAnyActive = !S.view && !ui.settings && keys.includes(S.current);
    const active = bot.sharedConvKey ? isPrimaryActive || (isAnyActive && S.convs.get(S.current)?.botRole === "thread") : isAnyActive;
    const activeConv = S.convs.get(bot.defaultConvKey);
    const tip = [
      bot.name,
      bot.description || null,
      bot.isShared ? `共享 · ${bot.members.length} 人` : null,
      bot.unavailable ? `⚠️ ${bot.unavailable}` : null,
      "拖动可调整顺序，右键更多操作",
    ]
      .filter(Boolean)
      .join("\n");
    const draft = draftIndicator(bot.defaultConvKey && conversationDraftKey(bot.defaultConvKey), active, tip);

    const expertInfo = bot.expert ?? {
      id: bot.expertId || bot.agent || "claude",
      engine: bot.agent ?? "claude",
      name: bot.agent || bot.expertId || "智能体",
    };
    rows.push(
      h(
        "button",
        {
          class: `conv-item sub bot-conv-item${active ? " active" : ""}`,
          "data-key": bot.defaultConvKey,
          "data-personal-bot": bot.id,
          title: draft.title,
          onclick: () => {
            const liveBot = (S.personalBots ?? []).find((b) => b.id === bot.id) ?? bot;
            const askKeys = new Set([...S.pending.values()].filter((i) => !i.settled).map((i) => i.convKey));
            const targetKey = pickBotEntryConvKey(liveBot, {
              convs: S.convs,
              askKeys,
              currentKey: !S.view && !ui.settings ? S.current : null,
            });
            if (targetKey) void openBotConv(targetKey);
          },
        },
        renderBotAvatar(bot),
        h("span", { class: "title" }, bot.name, bot.description ? h("span", { class: "bot-item-desc" }, bot.description) : null),
        draft.pill,
        h("span", { class: "expert-mark", title: `智能体：${expertInfo.name || bot.agent || ""}` }, expertIcon(expertInfo, "expert-mark-icon")),
        bot.openRequestCount > 0 ? h("span", { class: "bot-badge-count", title: `${bot.openRequestCount} 条待处理请求` }, String(bot.openRequestCount)) : null,
        bot.unavailable ? h("span", { class: "badge warn", title: bot.unavailable }, "不可用") : null,
        status ? status(keys, activeConv, true) : null,
      ),
    );

    if (bot.sharedConvKey && bot.sharedConvKey !== bot.defaultConvKey) {
      const subKey = bot.sharedConvKey;
      const subLabel = "共享对话";
      const subActive = !S.view && !ui.settings && S.current === subKey;
      const subDraft = draftIndicator(conversationDraftKey(subKey), subActive, subLabel);
      rows.push(
        h(
          "button",
          {
            class: `conv-item sub bot-sub-row${subActive ? " active" : ""}`,
            "data-key": subKey,
            title: subDraft.title,
            onclick: () => void openBotConv(subKey),
          },
          h("span", { class: "title" }, subLabel),
          subDraft.pill,
          status ? status([subKey], S.convs.get(subKey)) : null,
        ),
      );
    }
  }

  for (const [id, row] of channelItems()) items.set(id, [row]);
  return [head, ...(items.size ? renderItems(items) : [h("div", { class: "conv-empty sub" }, "还没有 Bot 或群组")])];
}

// ---------- 顶栏「更多」与侧栏右键菜单里的 Bot 操作 ----------

export function botMenuItems(conv, { inTopbar = true } = {}) {
  if (!conv?.botId) return [];
  const bot = findPersonalBot(conv.botId);
  if (!bot) return [];
  const items = [
    {
      id: "bot-settings",
      label: bot.unavailable ? "Bot 设置（需修复）" : "Bot 设置",
      icon: "gear",
      ...(inTopbar && isBotDrawerOpen() && D.botId === bot.id ? { checked: true } : {}),
      onclick: async () => {
        if (ui.settings && !(await ui.settings.close())) return;
        if (conv.key !== S.current || S.view) await openConversation(conv.key);
        if (inTopbar) toggleBotDrawer(bot.id);
        else openBotDrawer(bot.id, "overview");
      },
    },
  ];
  if (bot.isShared && bot.sharedConvKey) {
    const inShared = conv.key === bot.sharedConvKey;
    items.push({
      id: "bot-switch-room",
      label: inShared ? "切换到我的私聊" : "切换到共享对话",
      icon: "chat",
      onclick: () => {
        if (!inShared) return void openConversation(bot.sharedConvKey);
        if (bot.isOwner) return void openConversation(bot.mainConvKey);
        if (bot.dmConvKey) return void openConversation(bot.dmConvKey);
        return void openSharedBotDm(bot);
      },
    });
  }
  if (conv.botRole !== "analysis" && conv.botRole !== "delegation") {
    if (S.user?.files && probe?.cwd === bot.cwd && probe?.eligible) {
      items.push({
        id: "bot-new-worktree",
        label: "新建隔离分支窗口",
        icon: "fork",
        onclick: () => void changeThread(bot, "POST", null, { worktree: true }),
      });
    }
    items.push({
      id: "bot-rollover",
      label: "开启新话题",
      icon: "refresh",
      onclick: () => void rolloverBotConv(bot, conv.key),
    });
  }
  return items;
}

// ---------- 新建 Bot 弹窗（含一键场景模板） ----------

const BOT_TEMPLATES = [
  {
    name: "运维管家",
    description: "服务器与 NAS 巡检排障",
    avatar: "🛡️",
    soul: "你是我的服务器与 NAS 运维管家。汇报故障或巡检结果时先给一句话结论，再分条列出已知事实、可能原因和建议动作；未获我明确授权前绝不修改生产配置。",
  },
  {
    name: "账本助手",
    description: "个人与家庭记账预算分析",
    avatar: "💰",
    soul: "你是我的个人/家庭账本与预算助手。记账和查账时按日期、分类、金额给出清晰表格和月度对比，发现异常大额支出时主动提醒。",
  },
  {
    name: "资讯追踪",
    description: "每日动态与版本更新速览",
    avatar: "📰",
    soul: "你是我的每日信息与版本追踪助手。只汇报真正有价值的新变化并附来源链接；没有实质更新时保持简洁或静默，不堆砌废话。",
  },
  {
    name: "家庭管家",
    description: "日程提醒与生活清单整理",
    avatar: "🏠",
    soul: "你是热情细心的家庭生活管家，负责提醒日程、整理采购清单、解析学校/物业通知。语气自然亲切，多步骤事项用清单呈现。",
  },
  {
    name: "代码巡检员",
    description: "代码审查、依赖与日报汇总",
    avatar: "💻",
    soul: "你是严谨的工程代码巡检员，擅长代码审查、依赖更新检查与日报汇总。优先指出高风险缺陷和安全隐患，给改动建议时附带具体文件与行号。",
  },
];

function botEngines() {
  return S.agents.filter(a => a.enabled && a.allowed !== false)
    .map(a => ({ id: a.id, engine: a.id, name: a.label || a.id, builtin: true }));
}

function botToolsControl(engine, initial, showSource = false, { isMember = false, fallbackTools = null } = {}) {
  const mode = h("select", { "aria-label": isMember ? "我的工具加载方式" : "工具加载方式" },
    h("option", { value: "default", selected: !initial }, isMember ? "跟随 Bot 共享工具（仅生效我可用的）" : "跟随账号的引擎设置"),
    h("option", { value: "custom", selected: !!initial }, isMember ? "为我的私聊单独指定" : "为这个 Bot 指定"));
  const body = h("div", { class: "bot-tool-groups" });
  const seed = initial ?? fallbackTools;
  const selected = { skills: new Set(seed?.skills), mcp: new Set(seed?.mcp) };
  let catalog, loading;
  function checklist(label, items, ids) {
    const list = checkList(items, [], "暂无可选项", { selection: ids, keepMissing: true });
    return h("section", { class: "sheet-group", role: "group", "aria-label": label },
      h("h4", {}, label), list.el);
  }
  async function render() {
    if (mode.value !== "custom") {
      if (isMember) {
        const sCount = fallbackTools?.skills?.length ?? 0;
        const mCount = fallbackTools?.mcp?.length ?? 0;
        fill(body, h("small", { class: "muted" },
          fallbackTools
            ? `当前已继承 ${sCount} 个技能、${mCount} 个 MCP（均使用你自己的变量与密钥）。`
            : "当前跟随你账号下该引擎的默认工具设置。"));
        return;
      }
      const source = showSource && engine.value && !engine.selectedOptions[0]?.disabled;
      fill(body, source ? h("button", { class: "btn small", type: "button",
        onclick: () => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "defaults/" + engine.value })) },
        "查看来源 · " + engine.selectedOptions[0].textContent + " 我的默认") : null);
      return;
    }
    if (!catalog) {
      fill(body, h("span", { class: "spinner", "aria-label": "加载可用工具" }));
      try {
        loading ??= api("/api/agents/defaults");
        catalog = await loading;
      } catch (err) {
        loading = null;
        if (mode.value === "custom") fill(body, h("span", { class: "error-text" }, err.message),
          h("button", { type: "button", class: "btn small", onclick: render }, "重试"));
        return;
      }
    }
    if (mode.value !== "custom") return;
    const machine = machineTools(catalog, engine.value);
    fill(body, checklist("技能", catalog.skills ?? [], selected.skills),
      engine.value === "trae" ? h("small", { class: "muted" }, "TRAE 使用原生工具，不加载 Loft MCP。")
        : checklist("MCP 服务", [...(catalog.mcp ?? []), ...machine], selected.mcp),
      h("small", { class: "muted" }, isMember ? "仅作用于你的私聊对话，使用你自己的变量与密钥，不影响其他成员。" : "只加载勾选的技能和 MCP，可全部取消。系统工具仍按现有权限提供。"));
  }
  engine.addEventListener("change", render);
  mode.addEventListener("change", render);
  void render();
  return { el: h("div", {}, sheetField(isMember ? "我的工具加载方式" : "工具加载方式", mode), body), summary: () => mode.value === "custom" ? "指定加载" : (isMember ? "跟随默认" : "跟随引擎设置"), value() {
    if (mode.value === "default") return null;
    if (!catalog) throw new Error("请先加载可用工具");
    return { skills: [...selected.skills], mcp: engine.value === "trae" ? [] : [...selected.mcp] };
  } };
}

export function openCreateBotModal(opener) {
  const choices = botEngines();
  if (!choices.length) return toast("当前没有可用的引擎，请先在设置里启用引擎");

  const engineSel = h(
    "select",
    {},
    choices.map((e) => h("option", { value: e.id }, e.name)),
  );
  const engineAvatar = h("span", { class: "sheet-avatar" });
  const enginePolicyNote = h("div", { class: "muted", hidden: true });
  const syncEnginePolicyNote = () => {
    const picked = choices.find((e) => e.id === engineSel.value);
    fill(engineAvatar, expertIcon(picked));
    if (picked?.engine === "agy") {
      enginePolicyNote.textContent = "提示：Antigravity（agy）仅限本人私有使用，不支持多人共享，也不支持直接开启周期巡检或事件 AI 自动分析（创建后可另配其他 Scout 引擎）。";
      enginePolicyNote.hidden = false;
    } else if (picked?.engine === "trae") {
      enginePolicyNote.textContent = "提示：TRAE 仅限个人绑定账号使用，不支持多人共享。";
      enginePolicyNote.hidden = false;
    } else {
      enginePolicyNote.hidden = true;
    }
  };
  engineSel.onchange = syncEnginePolicyNote;
  syncEnginePolicyNote();
  const nameInput = h("input", { type: "text", maxlength: "40", placeholder: "留空默认沿用所选引擎名称" });
  const descInput = h("textarea", { rows: 2, maxlength: "120", placeholder: "一句话说明这个 Bot 做什么（可选）" });
  const avatarCtrl = createAvatarControl("", false, engineAvatar);
  const cwdCtrl = createBotCwdControl({ value: "", placeholder: "点击选择工作目录（留空使用默认目录）" });
  const soulInput = h("textarea", { rows: 4, maxlength: "4000", placeholder: "补充这个人设的职责、沟通风格和主动提醒边界（可选）" });
  const primaryCheck = h("input", { type: "checkbox" });

  const tools = botToolsControl(engineSel, null);
  const presetChips = [];
  const presetBar = h(
    "div",
    { class: "field" },
    h("span", {}, "快速套用场景模板（可选，填充后可自由修改）"),
    h(
      "div",
      { class: "bot-presets" },
      BOT_TEMPLATES.map((tpl) => {
        const chip = h(
          "button",
          {
            type: "button",
            class: "bot-preset-chip",
            onclick: () => {
              for (const el of presetChips) el.classList.toggle("active", el === chip);
              nameInput.value = tpl.name;
              descInput.value = tpl.description;
              soulInput.value = tpl.soul;
              resizeTextarea(descInput);
              resizeTextarea(soulInput);
              chip.dispatchEvent(new Event("change", { bubbles: true }));
            },
          },
          `${tpl.avatar} ${tpl.name}`,
        );
        presetChips.push(chip);
        return chip;
      }),
    ),
  );

  openCreationSheet({
    opener,
    title: "新建 Bot",
    submitText: "创建 Bot",
    fields: [avatarCtrl.el, sheetField("Bot 名称", nameInput), sheetField("简介", descInput)],
    groups: [
      { label: "引擎与人设", icon: "spark", summary: () => engineSel.selectedOptions[0]?.textContent, fields: [
        presetBar, sheetField("绑定引擎", engineSel), enginePolicyNote, sheetField("补充人设与职责", soulInput),
        h("label", { class: "check" }, primaryCheck, h("span", {}, "设为主 Bot（统筹其他 Bot 协作）")),
      ] },
      { label: "加载工具", icon: "plug", summary: tools.summary, fields: [tools.el] },
      { label: "工作目录", icon: "folder", summary: () => cwdCtrl.getValue() || "使用默认目录", fields: [
        h("div", { class: "field" }, h("span", {}, "工作目录"), cwdCtrl.el),
      ] },
    ],
    create: async () => api("/api/bots", {
      method: "POST",
      body: {
        engine: engineSel.value,
        tools: tools.value(),
        name: nameInput.value.trim() || undefined,
        description: descInput.value.trim(),
        avatar: await avatarCtrl.readValue() || undefined,
        cwd: cwdCtrl.getValue() || undefined,
        soul: soulInput.value.trim(),
        isPrimary: primaryCheck.checked,
      },
    }),
    onCreated: async ({ bot }) => {
      await reloadPersonalBots();
      closeSide();
      await openConversation(bot.defaultConvKey);
      toast(`已创建 Bot「${bot.name}」`);
    },
  });
}

// ---------- 右侧 Bot 设置抽屉 ----------

function ensureDrawer() {
  if (ui.botDrawer) return;
  ui.botDrawerHead = h("div");
  ui.botDrawerBody = h("div", { class: "bot-drawer-body sheet-body" });
  ui.botDrawer = h("aside", {
    class: "bot-drawer settings-sheet", hidden: true, "aria-label": "Bot 设置",
    onkeydown: (e) => sheetKeydown(e, D.tab === "overview" ? null : () => goBotPage("overview"), dismissBotSheet),
  }, ui.botDrawerHead, ui.botDrawerBody);
  ui.layout?.append(sheetBackdrop(dismissBotSheet), ui.botDrawer);
}

function dismissBotSheet() {
  return leaveSheet(ui.botDrawer, () => {
    closeBotDrawer();
    ui.topbar?.querySelector(".top-more")?.focus();
  });
}

export function closeBotDrawer() {
  D.open = false;
  if (ui.botDrawer) ui.botDrawer.hidden = true;
  document.dispatchEvent(new Event("aim:bots"));
}

export function openBotDrawer(botId, tab) {
  ensureDrawer();
  // 与工作区/右侧终端面板互斥
  selectRightPanel();
  if (ui.wsPanel) ui.wsPanel.hidden = true;
  if (ui.termSide) ui.termSide.hidden = true;

  D.open = true;
  D.botId = botId;
  D.tab = tab === "tasks" || tab === "triggers" ? "routines" : tab || "overview";
  ui.botDrawerBody.scrollTop = 0;
  ui.botDrawer.hidden = false;
  renderDrawerShell();
  if (D.detail?.bot.id === botId) renderDrawerBody();
  focusSheetPage(ui.botDrawer);
  void loadDetail(botId, true);
  document.dispatchEvent(new Event("aim:bots"));
}

export function toggleBotDrawer(botId) {
  if (isBotDrawerOpen() && D.botId === botId) void dismissBotSheet();
  else openBotDrawer(botId);
}

export function syncBotDrawer() {
  if (!D.open) return;
  const bot = S.current && !S.view ? findPersonalBotByConv(S.current) : null;
  if (!bot) {
    closeBotDrawer();
    return;
  }
  if (bot.id !== D.botId) {
    D.botId = bot.id;
    renderDrawerShell();
    void loadDetail(bot.id);
  }
}

async function loadDetail(botId, background = false) {
  const tk = ++D.token;
  D.loading = true;
  if (!D.detail || D.detail.bot?.id !== botId) renderDrawerBody();
  try {
    const data = await api(`/api/bots/${encodeURIComponent(botId)}`);
    if (tk !== D.token) return;
    const keepForm = background && D.detail?.bot?.id === botId && D.detail.bot.isOwner === data.bot.isOwner
      && ui.botDrawerBody.querySelector(".sheet-form:is([data-dirty], :focus-within)");
    D.detail = data;
    D.loading = false;
    if (keepForm) return;
    renderDrawerBody();
  } catch (err) {
    if (tk !== D.token) return;
    D.loading = false;
    if (background && D.detail?.bot?.id === botId) return;
    fill(ui.botDrawerBody, h("div", { class: "bot-alert" }, `加载失败：${err.message}`));
  }
}

const botPageNames = {
  overview: "Bot 信息", identity: "引擎与工具", runner: "后台巡检", ops: "自动化与滚存",
  notebook: "工作状态本", routines: "例行与监听", requests: "请求", activity: "活动",
  memory: "通知与记忆", members: "共享成员",
};

function goBotPage(page) {
  return leaveSheet(ui.botDrawer, () => {
    const previous = D.tab;
    D.tab = page;
    renderDrawerShell();
    renderDrawerBody();
    ui.botDrawerBody.scrollTop = 0;
    focusSheetPage(ui.botDrawer, page === "overview" && botPageNames[previous]);
  });
}

function renderDrawerShell() {
  if (!ui.botDrawer) return;
  fill(ui.botDrawerHead, sheetHeader(botPageNames[D.tab], {
    back: D.tab === "overview" ? null : () => goBotPage("overview"),
    close: dismissBotSheet,
  }));
}

function renderDrawerBody() {
  if (!ui.botDrawerBody) return;
  if (!D.detail || D.detail.bot?.id !== D.botId) {
    fill(ui.botDrawerBody, h("p", { class: "muted", style: { margin: "4px 2px" } }, D.loading ? "加载中…" : "暂无数据"));
    return;
  }
  if (D.tab === "overview") renderBotInfo(D.detail);
  else if (D.tab === "identity") renderBotIdentity(D.detail.bot);
  else if (D.tab === "notebook") renderBotNotebook(D.detail.bot);
  else if (D.tab === "runner") renderBotRunner(D.detail.bot);
  else if (D.tab === "ops") renderBotAutomation(D.detail.bot);
  else if (D.tab === "routines") renderRoutinesTab(D.detail);
  else if (D.tab === "requests") renderRequestsTab(D.detail);
  else if (D.tab === "activity") renderActivityTab(D.detail);
  else if (D.tab === "memory") renderMemoryTab(D.detail);
  else if (D.tab === "members") renderMembersTab(D.detail);
  syncAutoSizeTextareas(ui.botDrawerBody);
}

// ---------- Tab 1: 概览、Notebook、滚存、Heartbeat 与基本配置 ----------

function renderBotInfo({ bot, requests, boundFeishuBots, weixinBinding }) {
  const readOnly = !bot.isOwner;
  const avatar = createAvatarControl(bot.avatar, readOnly, renderBotAvatar(bot, "sheet-avatar"));
  const name = h("input", { value: bot.name, maxlength: 40, required: true, disabled: readOnly });
  const desc = h("textarea", { rows: 2, maxlength: 120, placeholder: "一句话介绍这个 Bot", disabled: readOnly }, bot.description);
  const profile = sheetForm([avatar.el, sheetField("名称", name), sheetField("简介", desc)], readOnly ? null : async () => {
    if (!name.value.trim()) throw new Error("Bot 名称不能为空");
    await api(`/api/bots/${encodeURIComponent(bot.id)}`, { method: "PATCH", body: {
      name: name.value.trim(), description: desc.value.trim(), ...(avatar.isDirty() ? { avatar: avatar.getValue() } : {}),
    } });
    toast("Bot 资料已保存");
    await reloadPersonalBots();
  });
  const row = (page, glyph, detail) => sheetRow(botPageNames[page], glyph, detail, () => goBotPage(page));
  const bindings = [...(boundFeishuBots ?? []).map((fb) => fb.name), ...(weixinBinding?.bound ? ["微信 ClawBot"] : [])];
  fill(ui.botDrawerBody, bot.unavailable ? h("div", { class: "bot-alert" }, bot.unavailable) : null,
    profile,
    sheetGroup("运行设置", row("identity", "spark", [bot.expert?.name || bot.expertId, bot.cwd].filter(Boolean).join(" · ")),
      row("runner", "gauge", bot.heartbeat?.enabled ? `每 ${bot.heartbeat.intervalMin} 分钟` : "未启用"),
      row("ops", "terminal", bot.autoRollover?.enabled ? "已开启自动滚存" : "手动滚存")),
    sheetGroup("工作与记录", row("notebook", "notebook", bot.notebook?.updatedAt && relTime(bot.notebook.updatedAt)),
      row("routines", "clock", `${bot.taskCount ?? 0} 个定时任务 · ${bot.triggerCount ?? 0} 个事件监听`),
      row("requests", "inbox", `${bot.openRequestCount ?? (requests ?? []).filter((r) => r.state === "open").length} 个待处理`),
      row("activity", "outline")),
    sheetGroup("共享与通知", row("members", "chat", bot.isShared ? `${bot.members.length} 位成员` : "个人私有"),
      row("memory", "bookmark", bindings.join("、"))),
    bot.isOwner ? sheetGroup(null, sheetRow("删除 Bot", "trash", null, () => deleteBot(bot), true)) : null);
}

function renderBotNotebook(bot) {
  // 工作状态本（Notebook）—— 所有成员可查看和协同编辑
  const nbArea = h("textarea", { rows: 5, maxlength: "4000", placeholder: "记录进行中的待办、巡检结论和需要长期跟踪的上下文（Bot 和你都能直接读写）…" });
  nbArea.value = bot.notebook?.content ?? "";
  const revision = bot.notebook?.updatedAt ? `rev ${bot.notebook.rev} · ${relTime(bot.notebook.updatedAt)}` : "空白";
  const form = sheetForm([sheetField("工作状态本", nbArea), h("small", { class: "muted" }, revision)], async () => {
    const { notebook } = await api(`/api/bots/${encodeURIComponent(bot.id)}/notebook`, {
      method: "PUT", body: { content: nbArea.value, rev: bot.notebook?.rev },
    });
    bot.notebook = notebook;
    if (D.detail?.bot?.id === bot.id) D.detail.bot.notebook = notebook;
    toast(`工作状态本已保存（rev ${notebook.rev}）`);
    if (form.isConnected) renderDrawerBody();
  });
  fill(ui.botDrawerBody, form, sheetGroup(null, sheetRow("开启新话题", "chat", "保留聊天记录和状态本", () => leaveSheet(ui.botDrawer, () => rolloverBotConv(bot, S.current)))));
}

function renderBotIdentity(bot) {
  const choices = botEngines();
  const legacy = !bot.engine && bot.expertId && bot.expertId !== bot.agent;
  const current = legacy ? "" : bot.engine || bot.agent || bot.expertId;
  const engineSel = h("select", { disabled: !bot.isOwner },
    legacy ? h("option", { value: "", selected: true }, "沿用旧专家：" + (bot.expert?.name || bot.expertId)) : null,
    current && !choices.some(e => e.id === current) ? h("option", { value: current, selected: true, disabled: true }, current) : null,
    choices.map(e => h("option", { value: e.id, selected: e.id === current,
      disabled: bot.isShared && ["agy", "trae"].includes(e.id) && current !== e.id }, e.name)));
  const tools = bot.isOwner
    ? botToolsControl(engineSel, bot.tools, true)
    : (!legacy ? botToolsControl(engineSel, bot.memberToolsCustom ? bot.tools : null, false, { isMember: true, fallbackTools: bot.tools }) : null);
  const syncTools = () => { if (tools) tools.el.hidden = !engineSel.value; };
  engineSel.addEventListener("change", syncTools);
  syncTools();
  const cwdCtrl = createBotCwdControl({
    value: bot.cwd ?? "",
    placeholder: "点击选择工作目录（留空使用默认目录）",
    disabled: !bot.isOwner,
  });
  const soulArea = h("textarea", { rows: 4, maxlength: "4000", disabled: !bot.isOwner, placeholder: "补充职责边界、回复语气、主动汇报格式…" });
  soulArea.value = bot.soul ?? "";
  const primaryCb = h("input", { type: "checkbox", checked: !!bot.isPrimary, disabled: !bot.isOwner });

  const save = async () => {
    if (!bot.isOwner) {
      if (!tools) return;
      await api(`/api/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        body: { tools: tools.value() },
      });
      toast("我的工具配置已保存");
      await reloadPersonalBots();
      await loadDetail(bot.id);
      return;
    }
    const cwdChanged = cwdCtrl.isDirty();
    const res = await api(`/api/bots/${encodeURIComponent(bot.id)}`, {
      method: "PATCH",
      body: {
        ...(engineSel.value ? { engine: engineSel.value, tools: tools.value() } : {}),
        ...(cwdChanged ? { cwd: cwdCtrl.getValue() || null } : {}),
        soul: soulArea.value,
        isPrimary: primaryCb.checked,
      },
    });
    if (cwdChanged && res?.bot?.cwd) {
      for (const k of [res.bot.mainConvKey, res.bot.sharedConvKey, res.bot.dmConvKey]) {
        const cv = k ? S.convs.get(k) : null;
        if (cv) cv.cwd = res.bot.cwd;
      }
    }
    toast(cwdChanged ? "身份与工作目录已保存（下条消息将开启新会话）" : "Bot 运行设置已保存");
    await reloadPersonalBots();
  };
  fill(ui.botDrawerBody, sheetForm([
    h("label", { class: "field" }, h("span", {}, "绑定引擎"), engineSel),
    legacy ? h("small", { class: "muted" }, "选择引擎并保存后，此 Bot 将使用自己的工具和人设。原专家的提示词和权限限制将停止应用。") : null,
    tools?.el,
    h("div", { class: "field" }, h("span", {}, "工作目录（切换后下条消息开启新会话）"), cwdCtrl.el),
    h("label", { class: "field" }, h("span", {}, "补充人设（Soul）"), soulArea),
    h("label", { class: "check" }, primaryCb, h("span", {}, "设为主 Bot（支持统筹委托其他 Bot 协作）")),
  ], bot.isOwner || tools ? save : null));
}

function renderBotRunner(bot) {
  // 后台巡检与低成本 Scout 模型（Owner 可编辑，Heartbeat 勾选时才展开详细项）
  const enabledAgents = S.agents.filter((a) => a.enabled && a.id !== "agy" && !(bot.isShared && a.id === "trae"));
  const scoutAgentSel = h(
    "select",
    { disabled: !bot.isOwner },
    h("option", { value: "", selected: !bot.scoutAgent }, bot.agent === "agy" ? "不单独指定（AGY 不支持后台巡检/事件分析）" : "跟随 Bot 主引擎"),
    enabledAgents.map((a) => h("option", { value: a.id, selected: a.id === bot.scoutAgent }, a.label)),
  );
  const scoutListId = `scout-models-${bot.id}`;
  const scoutDatalist = h("datalist", { id: scoutListId });
  const scoutModelIn = h("input", { type: "text", list: scoutListId, value: bot.scoutModel ?? "", disabled: !bot.isOwner, placeholder: "可选低成本模型名，点选或手动输入" });

  const hbEnabled = h("input", { type: "checkbox", checked: !!bot.heartbeat?.enabled, disabled: !bot.isOwner });
  const hbInterval = h("input", { type: "number", min: "15", max: "1440", value: String(bot.heartbeat?.intervalMin ?? 60), disabled: !bot.isOwner });
  const hbPrompt = h("textarea", { rows: 2, maxlength: "1000", disabled: !bot.isOwner, placeholder: "可选巡检重点，如：检查是否有逾期未闭环的事项" });
  hbPrompt.value = bot.heartbeat?.prompt ?? "";
  const hbNotice = h("div", { class: "muted", hidden: true });
  const hbExtra = h(
    "div",
    { class: "bot-stack", hidden: !hbEnabled.checked },
    h("label", { class: "field" }, h("span", {}, "巡检间隔（分钟，15–1440）"), hbInterval),
    h("label", { class: "field" }, h("span", {}, "巡检附加要求"), hbPrompt),
  );
  const syncScoutHints = () => {
    const effectiveAnalysis = scoutAgentSel.value || bot.agent;
    const ag = S.agents.find((a) => a.id === effectiveAnalysis);
    const defaults = ["claude-haiku-4-5", "gpt-5.4-mini", "deepseek-chat"];
    const opts = [...new Set([...(ag?.models ?? []), ...defaults])];
    fill(scoutDatalist, opts.map((m) => h("option", { value: m })));
    const agyBlocked = effectiveAnalysis === "agy";
    if (agyBlocked) {
      hbEnabled.checked = false;
      hbEnabled.disabled = true;
      hbExtra.hidden = true;
      hbNotice.textContent = "Antigravity（agy）不支持周期自主巡检（Heartbeat）与事件 AI 自动分析；如需使用请先在上方选择其他 Scout 引擎。";
      hbNotice.hidden = false;
    } else {
      hbEnabled.disabled = !bot.isOwner;
      hbExtra.hidden = !hbEnabled.checked;
      hbNotice.hidden = true;
    }
  };
  scoutAgentSel.onchange = syncScoutHints;
  hbEnabled.onchange = () => { hbExtra.hidden = !hbEnabled.checked; };
  syncScoutHints();

  const save = async () => {
    await api(`/api/bots/${encodeURIComponent(bot.id)}`, {
      method: "PATCH",
      body: {
        scoutAgent: scoutAgentSel.value || null,
        scoutModel: scoutModelIn.value.trim() || null,
        heartbeat: {
          enabled: hbEnabled.checked,
          intervalMin: Number(hbInterval.value) || 60,
          prompt: hbPrompt.value,
        },
      },
    });
    toast("后台巡检设置已保存");
    await reloadPersonalBots();
  };
  fill(ui.botDrawerBody, sheetForm([
    h("div", { class: "muted" }, "用于事件分析与周期自主巡检（无新事项时 0 Token 自动跳过）。"),
    h("label", { class: "field" }, h("span", {}, "Scout 引擎"), scoutAgentSel),
    h("label", { class: "field" }, h("span", {}, "Scout 模型（可选）"), scoutModelIn, scoutDatalist),
    h("div", { class: "bot-divider" }),
    h("label", { class: "check" }, hbEnabled, h("span", {}, "启用周期自主巡检（Heartbeat）")),
    hbNotice,
    hbExtra,
  ], bot.isOwner ? save : null));
}

function renderBotAutomation(bot) {
  // 自动上下文滚存 & 本机脚本自动化（Owner 可编辑）
  const arEnabled = h("input", { type: "checkbox", checked: !!bot.autoRollover?.enabled, disabled: !bot.isOwner });
  const arThreshold = h("input", { type: "number", min: "50", max: "95", value: String(bot.autoRollover?.thresholdPct ?? 85), disabled: !bot.isOwner });
  const arSummarize = h("input", { type: "checkbox", checked: bot.autoRollover?.summarize !== false, disabled: !bot.isOwner });
  const arExtra = h(
    "div",
    { class: "bot-stack", hidden: !arEnabled.checked },
    h("label", { class: "field" }, h("span", {}, "触发阈值（%，50–95）"), arThreshold),
    h("label", { class: "check" }, arSummarize, h("span", {}, "滚存前自动摘录近期交接要点到工作状态本")),
  );
  arEnabled.onchange = () => { arExtra.hidden = !arEnabled.checked; };

  const autoEnabled = h("input", { type: "checkbox", checked: !!bot.automation?.enabled, disabled: !bot.isOwner });
  const autoRate = h("input", { type: "number", min: "1", max: "300", value: String(bot.automation?.runsPerHour ?? 30), disabled: !bot.isOwner });
  const cliSample = `agent-loft bot run "${bot.name}" "检查最新构建结果" --wait`;
  const autoExtra = h(
    "div",
    { class: "bot-stack", hidden: !autoEnabled.checked },
    h("label", { class: "field" }, h("span", {}, "每小时最大脚本触发次数（1–300）"), autoRate),
    h("div", { class: "bot-secret-box" }, cliSample),
    h(
      "div",
      { class: "row" },
      h("button", {
        type: "button",
        class: "btn small",
        onclick: async () => {
          await navigator.clipboard.writeText(cliSample);
          toast("已复制 CLI 调用命令");
        },
      }, "复制命令"),
    ),
  );
  autoEnabled.onchange = () => { autoExtra.hidden = !autoEnabled.checked; };

  const save = async () => {
    await api(`/api/bots/${encodeURIComponent(bot.id)}`, {
      method: "PATCH",
      body: {
        autoRollover: {
          enabled: arEnabled.checked,
          thresholdPct: Number(arThreshold.value) || 85,
          summarize: arSummarize.checked,
        },
        automation: {
          enabled: autoEnabled.checked,
          runsPerHour: Number(autoRate.value) || 30,
        },
      },
    });
    toast("自动化与滚存设置已保存");
    await reloadPersonalBots();
  };
  fill(ui.botDrawerBody, sheetForm([
    h("label", { class: "check" }, arEnabled, h("span", {}, "上下文超阈值时自动滚存（空闲时静默执行）")),
    arExtra,
    h("div", { class: "bot-divider" }),
    h("label", { class: "check" }, autoEnabled, h("span", {}, "允许本机脚本 / CLI 调用（仅回环 127.0.0.1）")),
    h("div", { class: "muted" }, "开启后可用 `agent-loft bot run` 从终端、CI 或本地脚本向该 Bot 派活并等待结果；Agent 无法自行开关此项。"),
    autoExtra,
  ], bot.isOwner ? save : null));
}

async function deleteBot(bot) {
  const ok = await confirmDialog({
    title: `删除 Bot「${bot.name}」？`,
    message: "将吊销所有事件监听凭据、清理事件记录并解除共享成员关系；已有聊天记录和定时任务仍会保留。",
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/bots/${encodeURIComponent(bot.id)}`, { method: "DELETE" });
    closeBotDrawer();
    await reloadPersonalBots();
    toast("已删除 Bot");
  } catch (err) {
    toast(err.message);
  }
}

// ---------- Tab 2: 统一例行与监听（Routines + 一句话创建 + 事件收件箱） ----------

function renderRoutinesTab({ bot, tasks, triggers, events, routines, isAdmin: isAdminUser }) {
  const targetKey = bot.defaultConvKey;
  const newTaskBtn = h("button", { class: "btn small", disabled: !!bot.unavailable }, "新建定时/目标任务");
  newTaskBtn.onclick = () => {
    openTaskForm(null, {
      botId: bot.id,
      expert: bot.expertId,
      cwd: bot.cwd,
      target: { kind: "conv", key: targetKey },
      convKey: targetKey,
      convTitle: bot.name,
      convExpert: bot.expert,
      convCwd: bot.cwd,
    });
  };
  const newTriggerBtn = bot.isOwner
    ? h("button", { class: "btn small", onclick: () => openCreateTriggerModal(bot, isAdminUser) }, "添加事件监听")
    : null;

  // 自然语言一句新建框（先只读解析，确认后再落盘）
  const nlInput = h("textarea", {
    rows: 2,
    maxlength: "2000",
    placeholder: "一句话创建定时任务、目标或监听，例如：\n「每天早上 9 点检查待办并汇总，直到 v1.2 发布完成」或「每 30 分钟监控 https://api.github.com/repos/owner/repo/releases/latest」",
  });
  const nlPreviewBox = h("div");
  const parseBtn = h("button", { type: "button", class: "btn primary small", disabled: !!bot.unavailable }, "解析预览");

  const runParse = async () => {
    const sentence = nlInput.value.trim();
    if (!sentence) return toast("请先输入一句话描述");
    parseBtn.disabled = true;
    try {
      const res = await api(`/api/bots/${encodeURIComponent(bot.id)}/routines/parse`, {
        method: "POST",
        body: { sentence },
      });
      if (res.outcome === "refused") {
        fill(nlPreviewBox, h("div", { class: "bot-alert" }, res.detail));
        return;
      }
      if (res.outcome === "needsMore") {
        fill(nlPreviewBox, h("div", { class: "bot-nl-preview" }, h("strong", {}, "还需要补充信息"), h("div", { class: "muted" }, res.detail)));
        return;
      }
      const d = res.draft;
      const confirmBtn = h("button", { type: "button", class: "btn primary small" }, "确认创建");
      confirmBtn.onclick = async () => {
        confirmBtn.disabled = true;
        try {
          if (d.draftKind === "task") {
            await api("/api/tasks", {
              method: "POST",
              body: {
                title: d.title,
                prompt: d.prompt,
                schedule: d.schedule,
                notify: d.notify,
                target: { kind: "conv", key: targetKey },
                botId: bot.id,
                ...(d.goalCondition ? { goalCondition: d.goalCondition } : {}),
              },
            });
            toast(`已创建${d.goalCondition ? "目标任务" : "定时任务"}「${d.title}」`);
          } else {
            if (!bot.isOwner) throw new Error("只有 Bot 所有者可以创建事件监听");
            const created = await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers`, {
              method: "POST",
              body: {
                name: d.name,
                kind: d.triggerKind,
                mode: bot.analysisBlocked && d.mode === "analyze_and_notify" ? "notify_direct" : d.mode,
                severity: d.severity,
                config:
                  d.triggerKind === "http_poll"
                    ? { url: d.url, intervalMin: d.intervalMin ?? 30, analysisPrompt: d.analysisPrompt ?? "" }
                    : { matchOp: d.matchOp ?? "any", matchValue: d.matchValue ?? "", analysisPrompt: d.analysisPrompt ?? "" },
              },
            });
            if (created.secret) showWebhookSecretModal(created.trigger, created.secret);
            else toast(`已创建监听「${d.name}」`);
          }
          nlInput.value = "";
          fill(nlPreviewBox);
          await loadDetail(bot.id);
        } catch (err) {
          toast(err.message);
          confirmBtn.disabled = false;
        }
      };
      fill(
        nlPreviewBox,
        h(
          "div",
          { class: "bot-nl-preview" },
          h("strong", {}, res.summary),
          d.draftKind === "task" && d.goalCondition
            ? h("div", { class: "muted" }, `🎯 目标达成条件：${d.goalCondition}`)
            : null,
          h("div", { class: "row" }, confirmBtn, h("button", { type: "button", class: "btn ghost small", onclick: () => fill(nlPreviewBox) }, "取消")),
        ),
      );
    } catch (err) {
      toast(err.message);
    } finally {
      parseBtn.disabled = !!bot.unavailable;
    }
  };
  parseBtn.onclick = () => void runParse();

  const KIND_ICON = { schedule: "⏰", goal: "🎯", trigger: "⚡", checkin: "👁️" };
  const STATUS_TEXT = { running: "运行中", warning: "需关注", active: "启用中", paused: "已暂停", completed: "已完成" };
  const triggerById = new Map((triggers ?? []).map((t) => [t.id, t]));
  const taskById = new Map((tasks ?? []).map((t) => [t.id, t]));

  const routineRows = (routines ?? []).map((item) => {
    const actions = [];
    if (item.taskId) {
      const t = taskById.get(item.taskId);
      actions.push(
        h("button", { class: "btn small", onclick: () => void runTaskById(item.taskId) }, "立即运行"),
        h("button", { class: "btn small", onclick: () => void editTaskById(item.taskId) }, "编辑"),
      );
      if (t && item.kind === "goal" && t.goalStatus !== "completed") {
        actions.push(
          h("button", {
            class: "btn small",
            onclick: async () => {
              await api(`/api/tasks/${encodeURIComponent(item.taskId)}`, { method: "PATCH", body: { enabled: !t.enabled } });
              void loadDetail(bot.id);
            },
          }, t.enabled ? "暂停" : "恢复"),
        );
      }
    } else if (item.triggerId && bot.isOwner) {
      const trg = triggerById.get(item.triggerId);
      if (trg) {
        actions.push(
          h("button", {
            class: "btn small",
            onclick: async () => {
              await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers/${encodeURIComponent(trg.id)}`, { method: "PATCH", body: { enabled: !trg.enabled } });
              void loadDetail(bot.id);
            },
          }, trg.enabled ? "暂停" : "启用"),
          h("button", {
            class: "btn small",
            onclick: async () => {
              try {
                const r = await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers/${encodeURIComponent(trg.id)}/test`, { method: "POST" });
                toast(r.accepted || r.changed ? "已触发测试事件" : `未触发（${r.reason || r.error || "无变化"}）`);
                void loadDetail(bot.id);
              } catch (err) {
                toast(err.message);
              }
            },
          }, "试运行"),
        );
        if (trg.kind === "webhook") {
          actions.push(
            h("button", {
              class: "btn small",
              onclick: async () => {
                const r = await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers/${encodeURIComponent(trg.id)}/rotate`, { method: "POST" });
                showWebhookSecretModal(r.trigger, r.secret);
              },
            }, "轮换密钥"),
          );
        }
        actions.push(
          h("button", {
            class: "btn danger small",
            onclick: async () => {
              if (!await confirmDialog({ title: `删除监听「${trg.name}」？`, message: "会同时吊销密钥并清除该监听的事件记录。", confirmText: "删除", danger: true })) return;
              await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers/${encodeURIComponent(trg.id)}`, { method: "DELETE" });
              void loadDetail(bot.id);
            },
          }, "删除"),
        );
      }
    } else if (item.kind === "checkin") {
      actions.push(
        h("button", {
          class: "btn small",
          onclick: () => goBotPage("runner"),
        }, "配置后台巡检"),
      );
    }

    return h(
      "div",
      { class: "bot-list-item" },
      h(
        "div",
        { class: "row" },
        h("span", { class: "t grow" }, `${KIND_ICON[item.kind] ?? "•"} ${item.title}`),
        h(
          "span",
          { class: `status-tag${item.status === "active" || item.status === "running" ? " ok" : item.status === "warning" ? " bad" : ""}` },
          STATUS_TEXT[item.status] ?? item.status,
        ),
      ),
      h("div", { class: "s" }, item.fact),
      h(
        "div",
        { class: "bot-routine-parts" },
        h("span", { class: "k" }, "做什么"),
        h("span", {}, item.parts.what),
        h("span", { class: "k" }, "触发"),
        h("span", {}, item.parts.starts),
        h("span", { class: "k" }, "行为"),
        h("span", {}, item.parts.does),
        h("span", { class: "k" }, "直到"),
        h("span", {}, item.parts.until),
      ),
      item.goalProgress ? h("div", { class: "s", style: { color: "var(--fg-soft)" } }, `进展：${item.goalProgress}`) : null,
      actions.length ? h("div", { class: "row" }, ...actions) : null,
    );
  });

  const EVENT_STATUS_LABEL = {
    pending: "待处理",
    analyzing: "AI 分析中",
    notified: "已推送",
    silent: "静默记录",
    archived: "仅留档",
    failed: "投递失败",
    cancelled: "已取消",
  };

  const evtRows = (events ?? []).map((e) =>
    h(
      "div",
      { class: "bot-list-item" },
      h(
        "div",
        { class: "row" },
        h("span", { class: "t grow" }, e.summary),
        h("span", { class: `status-tag${e.status === "notified" ? " ok" : e.status === "failed" ? " bad" : ""}` }, EVENT_STATUS_LABEL[e.status] ?? e.status),
      ),
      h("div", { class: "s" }, `${relTime(e.createdAt)} · ${e.dedupKey}${e.deliveryState?.error ? ` · ${e.deliveryState.error}` : ""}`),
      e.analysisConvKey || e.status === "failed" || e.status === "cancelled"
        ? h(
            "div",
            { class: "row" },
            e.analysisConvKey
              ? h("button", {
                  class: "btn small",
                  onclick: () => {
                    if (matchMedia("(max-width: 768px)").matches) closeBotDrawer();
                    void openConversation(e.analysisConvKey);
                  },
                }, "查看分析会话")
              : null,
            e.status === "failed" || e.status === "cancelled"
              ? h("button", {
                  class: "btn small",
                  onclick: async () => {
                    await api(`/api/bots/${encodeURIComponent(bot.id)}/events/${e.id}/retry`, { method: "POST" });
                    toast("已重新排队投递");
                    void loadDetail(bot.id);
                  },
                }, "重试投递")
              : null,
          )
        : null,
    ),
  );

  fill(
    ui.botDrawerBody,
    h(
      "section",
      { class: "section" },
      h("h4", {}, "一句话快速新建"),
      h("div", { class: "bot-nl-box" }, h("label", { class: "field" }, nlInput), h("div", { class: "row" }, parseBtn, newTaskBtn, newTriggerBtn), nlPreviewBox),
    ),
    h(
      "section",
      { class: "section" },
      h("h4", {}, `全部例行与监听（${routineRows.length}）`),
      bot.analysisBlocked
        ? h("div", { class: "muted" }, "Antigravity（agy）不支持高频监控分析：事件监听仅限「规则直推」与「仅记录」；如需「AI 分析推送」，请在「概览」中配置其他 Scout 引擎。")
        : null,
      routineRows.length
        ? h("div", { class: "bot-stack" }, ...routineRows)
        : h("div", { class: "muted" }, "还没有定时任务、目标或事件监听。在上方输入一句话，或点击按钮添加。"),
    ),
    h(
      "section",
      { class: "section" },
      h("h4", {}, `事件收件箱（最近 ${evtRows.length} 条）`),
      evtRows.length ? h("div", { class: "bot-stack" }, ...evtRows) : h("div", { class: "muted" }, "暂无捕获到的事件。"),
    ),
  );
}

// ---------- Tab 3: 非阻塞请求收件箱（Requests Inbox） ----------

function renderRequestsTab({ bot, requests }) {
  const KIND_LABEL = { question: "❓ 提问", step: "🔗 外部步骤", notice: "📢 须知", access: "🔑 凭据/权限" };
  const STATE_LABEL = { open: "待处理", answered: "已回复", done: "已完成", dismissed: "已忽略", withdrawn: "已撤回", expired: "已过期" };
  const list = requests ?? [];
  const openList = list.filter((r) => r.state === "open");
  const closedList = list.filter((r) => r.state !== "open");

  const renderOpenCard = (req) => {
    const picked = new Set();
    const ansInput = h("input", {
      type: "text",
      placeholder: req.kind === "access" ? "填写完成备注（切勿粘贴明文密钥）" : "输入回复内容…",
    });
    const optBtns = (req.options ?? []).map((opt) => {
      const btn = h("button", {
        type: "button",
        class: "bot-preset-chip",
        onclick: () => {
          if (req.multiSelect) {
            if (picked.has(opt)) picked.delete(opt);
            else picked.add(opt);
            btn.classList.toggle("active", picked.has(opt));
            ansInput.value = [...picked].join("；");
          } else {
            picked.clear();
            picked.add(opt);
            for (const b of optBtns) b.classList.toggle("active", b === btn);
            ansInput.value = opt;
          }
        },
      }, opt);
      return btn;
    });

    const sendAction = async (action, answer) => {
      try {
        const res = await api(`/api/bots/${encodeURIComponent(bot.id)}/requests/${encodeURIComponent(req.id)}/respond`, {
          method: "POST",
          body: { action, ...(answer !== undefined ? { answer } : {}) },
        });
        toast(
          action === "dismiss"
            ? "已忽略该请求（24 小时内可在下方重新打开）"
            : res.deliveredConvKey
              ? "已处理并回传给 Bot 继续推进"
              : res.deliveryError
                ? `已记录，但回传失败：${res.deliveryError}`
                : "已处理",
        );
        await reloadPersonalBots();
        await loadDetail(bot.id);
      } catch (err) {
        toast(err.message);
      }
    };

    return h(
      "div",
      { class: "bot-list-item" },
      h(
        "div",
        { class: "row" },
        h("span", { class: "t grow" }, `${KIND_LABEL[req.kind] ?? req.kind} · ${req.title}`),
        h("span", { class: "status-tag ok" }, "待处理"),
      ),
      req.body ? h("div", { class: "s", style: { color: "var(--fg-soft)" } }, req.body) : null,
      req.linkUrl
        ? h(
            "div",
            { class: "row" },
            h("a", { class: "btn small", href: req.linkUrl, target: "_blank", rel: "noopener noreferrer" }, "打开外部链接 ↗"),
          )
        : null,
      optBtns.length ? h("div", { class: "bot-req-opts" }, ...optBtns) : null,
      req.kind === "question" ? h("label", { class: "field" }, ansInput) : null,
      h("div", { class: "s" }, `发起于 ${relTime(req.createdAt)} · 7 天内有效`),
      h(
        "div",
        { class: "row" },
        req.kind === "question"
          ? h("button", { class: "btn primary small", onclick: () => void sendAction("answer", ansInput.value.trim()) }, "提交回复")
          : h("button", { class: "btn primary small", onclick: () => void sendAction("done") }, req.kind === "notice" ? "知道了" : "我已完成"),
        h("button", { class: "btn ghost small", onclick: () => void sendAction("dismiss") }, "忽略"),
      ),
    );
  };

  const renderClosedCard = (req) => {
    const canReopen = req.state === "dismissed" && (!req.closedAt || Date.now() - req.closedAt < 24 * 3600_000);
    return h(
      "div",
      { class: "bot-list-item" },
      h(
        "div",
        { class: "row" },
        h("span", { class: "t grow" }, `${KIND_LABEL[req.kind] ?? req.kind} · ${req.title}`),
        h("span", { class: "status-tag" }, STATE_LABEL[req.state] ?? req.state),
      ),
      req.answerText ? h("div", { class: "s", style: { color: "var(--fg-soft)" } }, `处理记录：${req.answerText}`) : null,
      h("div", { class: "s" }, `更新于 ${relTime(req.updatedAt)}`),
      canReopen
        ? h(
            "div",
            { class: "row" },
            h("button", {
              class: "btn small",
              onclick: async () => {
                try {
                  await api(`/api/bots/${encodeURIComponent(bot.id)}/requests/${encodeURIComponent(req.id)}/respond`, {
                    method: "POST",
                    body: { action: "reopen" },
                  });
                  toast("已重新打开请求");
                  await reloadPersonalBots();
                  await loadDetail(bot.id);
                } catch (err) {
                  toast(err.message);
                }
              },
            }, "重新打开"),
          )
        : null,
    );
  };

  fill(
    ui.botDrawerBody,
    h(
      "section",
      { class: "section" },
      h("h4", {}, `待处理请求（${openList.length}）`),
      h("div", { class: "muted" }, "Bot 在后台巡检或执行任务时发起的非阻塞请求会持久化在这里；你的回复会自动送回对话让 Bot 续跑。"),
      openList.length ? h("div", { class: "bot-stack" }, ...openList.map(renderOpenCard)) : h("div", { class: "muted" }, "当前没有待处理请求。"),
    ),
    closedList.length
      ? h("section", { class: "section" }, h("h4", {}, `最近已处理（${closedList.length}）`), h("div", { class: "bot-stack" }, ...closedList.map(renderClosedCard)))
      : null,
  );
}

// ---------- Tab 4: 活动审计账本（Activity Ledger） ----------

function renderActivityTab({ activities }) {
  const FILTERS = [
    ["", "全部"],
    ["approval", "审批"],
    ["delegation", "委托"],
    ["trigger", "监听"],
    ["routine", "例行"],
    ["request", "请求"],
    ["rollover", "滚存"],
    ["automation", "脚本"],
    ["notebook", "状态本"],
  ];
  const OUTCOME_LABEL = { ok: "正常", allowed: "已放行", denied: "已拒绝", silent: "静默", failed: "失败", pending: "进行中" };
  const list = (activities ?? []).filter((a) => !D.activityKind || a.kind === D.activityKind);

  const filterBar = h(
    "div",
    { class: "bot-filter-bar" },
    ...FILTERS.map(([k, label]) =>
      h(
        "button",
        {
          type: "button",
          class: `bot-preset-chip${D.activityKind === k ? " active" : ""}`,
          onclick: () => {
            D.activityKind = k;
            renderDrawerBody();
          },
        },
        label,
      ),
    ),
  );

  const rows = list.map((a) =>
    h(
      "div",
      { class: "bot-list-item" },
      h(
        "div",
        { class: "row" },
        h("span", { class: "t grow" }, a.summary),
        h(
          "span",
          { class: `status-tag${a.outcome === "ok" || a.outcome === "allowed" ? " ok" : a.outcome === "failed" || a.outcome === "denied" ? " bad" : ""}` },
          OUTCOME_LABEL[a.outcome] ?? a.outcome,
        ),
      ),
      a.detail ? h("div", { class: "s", style: { color: "var(--fg-soft)" } }, a.detail.slice(0, 220)) : null,
      h("div", { class: "s" }, `${relTime(a.createdAt)} · ${a.actor}`),
    ),
  );

  fill(
    ui.botDrawerBody,
    h(
      "section",
      { class: "section" },
      h("h4", {}, `活动审计记录（${rows.length}）`),
      h("div", { class: "muted" }, "按时间线只读记录 Bot 的审批、委托、监听、例行任务、请求处理与滚存轨迹。"),
      filterBar,
      rows.length ? h("div", { class: "bot-stack" }, ...rows) : h("div", { class: "muted" }, "当前筛选下暂无活动记录。"),
    ),
  );
}

// ---------- Webhook 密钥弹窗与新建监听弹窗 ----------

function showWebhookSecretModal(trigger, secret) {
  const hookUrl = `${location.origin}/api/bot-hooks/${encodeURIComponent(trigger.id)}`;
  const sample = `curl -X POST "${hookUrl}" \\\n  -H "Authorization: Bearer ${secret}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"eventId":"run-001","status":"failed","message":"备份校验失败"}'`;
  const copyBtn = h("button", {
    class: "btn primary",
    onclick: async () => {
      await navigator.clipboard.writeText(sample);
      toast("已复制接入命令");
    },
  }, "复制 curl 示例");
  const close = modal({
    title: "Webhook 凭据（仅展示这一次）",
    className: "bot-modal",
    body: h(
      "div",
      { class: "modal-body" },
      h("div", { class: "muted" }, "服务端只保存密钥哈希，关闭后无法再次查看明文（可随时轮换新密钥）。"),
      h("div", { class: "bot-secret-box" }, sample),
    ),
    foot: h("div", { class: "modal-foot" }, copyBtn, h("button", { class: "btn ghost", onclick: () => close() }, "我已保存")),
  });
}

function openCreateTriggerModal(bot, isAdminUser) {
  const nameIn = h("input", { type: "text", maxlength: "60", placeholder: "如：NAS 备份状态 / GitHub Release 监控" });
  const kindSel = h(
    "select",
    {},
    h("option", { value: "webhook" }, "Webhook（外部系统推送，独立 Bearer 令牌）"),
    h("option", { value: "http_poll" }, "HTTP 轮询（Zero-LLM 游标/哈希预检）"),
    ...(isAdminUser ? [h("option", { value: "internal" }, "内部事件（本机数据库备份结果，仅管理员）")] : []),
  );
  const modeSel = h(
    "select",
    {},
    h("option", { value: "notify_direct" }, "规则直推（0 Token，命中立即推送）"),
    h(
      "option",
      { value: "analyze_and_notify", disabled: !!bot.analysisBlocked },
      bot.analysisBlocked ? "AI 分析后推送（AGY 需先在概览配置其他 Scout 引擎）" : "AI 分析后推送（派生隔离会话，权限封顶 ask）",
    ),
    h("option", { value: "record_only" }, "仅记录到收件箱"),
  );
  const sevSel = h(
    "select",
    {},
    h("option", { value: "normal" }, "普通（遵循安静时段）"),
    h("option", { value: "urgent" }, "紧急（穿透安静时段）"),
  );
  const extraBox = h("div", { class: "bot-stack" });
  const urlIn = h("input", { type: "url", placeholder: "https://api.github.com/repos/owner/repo/releases/latest" });
  const intervalIn = h("input", { type: "number", min: "5", max: "1440", value: "30" });
  const cursorIn = h("input", { type: "text", placeholder: "可选 JSON 路径，如 tag_name 或 0.id" });
  const headersIn = autoSizeTextarea(h("textarea", { rows: 2, placeholder: "可选自定义请求头，每行一条，如：\nAuthorization: Bearer xxx" }));
  const allowPrivateCb = h("input", { type: "checkbox" });
  const matchOpSel = h(
    "select",
    {},
    h("option", { value: "any" }, "全部放行（仅去重）"),
    h("option", { value: "equals" }, "状态字段等于指定值"),
    h("option", { value: "not_equals" }, "状态字段不等于指定值"),
    h("option", { value: "status_changed" }, "状态字段发生变化时"),
  );
  const matchValIn = h("input", { type: "text", placeholder: "如 failed / error" });
  const matchValField = h("label", { class: "field" }, h("span", {}, "匹配值"), matchValIn);
  const syncMatchVal = () => {
    matchValField.hidden = matchOpSel.value !== "equals" && matchOpSel.value !== "not_equals";
  };
  matchOpSel.onchange = syncMatchVal;
  syncMatchVal();

  const cooldownIn = h("input", { type: "number", min: "0", max: "86400", value: "60" });
  const onlyFailCb = h("input", { type: "checkbox", checked: true });
  const analysisIn = autoSizeTextarea(h("textarea", { rows: 2, placeholder: "可选：AI 分析时的关注重点和输出格式" }));
  const analysisField = h("label", { class: "field" }, h("span", {}, "AI 分析补充说明（可选）"), analysisIn);
  const syncAnalysisField = () => {
    analysisField.hidden = modeSel.value !== "analyze_and_notify";
  };
  modeSel.onchange = syncAnalysisField;
  syncAnalysisField();

  const renderExtra = () => {
    if (kindSel.value === "webhook") {
      syncMatchVal();
      fill(
        extraBox,
        h("label", { class: "field" }, h("span", {}, "Zero-LLM 匹配规则（默认读取 JSON 的 status / eventId / message）"), matchOpSel),
        matchValField,
        h("label", { class: "field" }, h("span", {}, "冷却时间（秒，防重复告警风暴）"), cooldownIn),
      );
    } else if (kindSel.value === "http_poll") {
      fill(
        extraBox,
        h("label", { class: "field" }, h("span", {}, "轮询 URL"), urlIn),
        h("label", { class: "field" }, h("span", {}, "轮询间隔（分钟，最小 5）"), intervalIn),
        h("label", { class: "field" }, h("span", {}, "JSON 游标路径（可选，空则对比正文 Hash / ETag）"), cursorIn),
        h("label", { class: "field" }, h("span", {}, "自定义请求头（可选，敏感头保存后自动脱敏）"), headersIn),
        isAdminUser ? h("label", { class: "check" }, allowPrivateCb, h("span", {}, "允许轮询局域网/内网地址（管理员）")) : null,
      );
    } else {
      fill(extraBox, h("label", { class: "check" }, onlyFailCb, h("span", {}, "仅在数据库备份失败时触发")));
    }
  };
  kindSel.onchange = renderExtra;
  renderExtra();

  const presetChips = [];
  const makePreset = (label, apply) => {
    const chip = h(
      "button",
      {
        type: "button",
        class: "bot-preset-chip",
        onclick: () => {
          for (const el of presetChips) el.classList.toggle("active", el === chip);
          apply();
          renderExtra();
          syncAnalysisField();
          resizeTextarea(headersIn);
          resizeTextarea(analysisIn);
        },
      },
      label,
    );
    presetChips.push(chip);
    return chip;
  };
  const triggerPresets = h(
    "div",
    { class: "field" },
    h("span", {}, "常见监听预设"),
    h(
      "div",
      { class: "bot-presets" },
      makePreset("💾 备份失败告警", () => {
        nameIn.value = "外部备份失败告警";
        kindSel.value = "webhook";
        modeSel.value = bot.analysisBlocked ? "notify_direct" : "analyze_and_notify";
        sevSel.value = "urgent";
        matchOpSel.value = "equals";
        matchValIn.value = "failed";
        cooldownIn.value = "300";
      }),
      makePreset("🚀 GitHub Release", () => {
        nameIn.value = "GitHub 新版本追踪";
        kindSel.value = "http_poll";
        modeSel.value = bot.analysisBlocked ? "notify_direct" : "analyze_and_notify";
        sevSel.value = "normal";
        urlIn.value = "https://api.github.com/repos/owner/repo/releases/latest";
        intervalIn.value = "60";
        cursorIn.value = "tag_name";
      }),
      makePreset("📡 状态变化直推", () => {
        nameIn.value = "服务状态变化告警";
        kindSel.value = "webhook";
        modeSel.value = "notify_direct";
        sevSel.value = "urgent";
        matchOpSel.value = "status_changed";
        matchValIn.value = "";
        cooldownIn.value = "60";
      }),
    ),
  );

  const submit = h("button", { class: "btn primary" }, "创建监听");
  const close = modal({
    title: "新建事件监听",
    className: "bot-modal",
    body: h(
      "div",
      { class: "modal-body" },
      triggerPresets,
      h("label", { class: "field" }, h("span", {}, "名称"), nameIn),
      h("label", { class: "field" }, h("span", {}, "事件来源"), kindSel),
      h("label", { class: "field" }, h("span", {}, "响应方式"), modeSel),
      bot.analysisBlocked
        ? h("div", { class: "muted" }, "当前后台引擎为 Antigravity（agy），不允许高频事件 AI 自动分析；可使用 0-Token 规则直推/仅记录，或在「概览」中先配置其他 Scout 引擎。")
        : null,
      h("label", { class: "field" }, h("span", {}, "提醒级别"), sevSel),
      extraBox,
      analysisField,
    ),
    foot: h("div", { class: "modal-foot" }, h("button", { class: "btn ghost", onclick: () => close() }, "取消"), submit),
  });

  submit.onclick = async () => {
    if (!nameIn.value.trim()) return toast("请填写监听名称");
    submit.disabled = true;
    const config =
      kindSel.value === "webhook"
        ? { matchOp: matchOpSel.value, matchValue: matchValIn.value.trim(), cooldownSec: Number(cooldownIn.value) || 0, analysisPrompt: analysisIn.value.trim() }
        : kindSel.value === "http_poll"
          ? { url: urlIn.value.trim(), intervalMin: Number(intervalIn.value) || 30, cursorPath: cursorIn.value.trim(), headers: parseHeaderLines(headersIn.value), allowPrivate: allowPrivateCb.checked, analysisPrompt: analysisIn.value.trim() }
          : { eventType: "backup", onlyOnFailure: onlyFailCb.checked, analysisPrompt: analysisIn.value.trim() };
    try {
      const created = await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers`, {
        method: "POST",
        body: { name: nameIn.value.trim(), kind: kindSel.value, mode: modeSel.value, severity: sevSel.value, config },
      });
      close();
      await loadDetail(bot.id);
      if (created.secret) showWebhookSecretModal(created.trigger, created.secret);
      else toast("事件监听已创建");
    } catch (err) {
      toast(err.message);
      submit.disabled = false;
    }
  };
}

// ---------- Tab 5: Bot 专属记忆与个人通知策略 ----------

// 两个入口切换绑定后只更新相关控件，保留未保存的通知偏好和正在输入的记忆。
async function refreshBotBinding() {
  if (!D.open || !D.botId) return;
  if (D.tab !== "memory") return loadDetail(D.botId, true);
  const card = ui.botDrawerBody.querySelector("[data-weixin-binding]");
  if (!card) return;
  const data = await api(`/api/bots/${encodeURIComponent(D.botId)}`);
  if (!card.isConnected || !D.open || D.botId !== data.bot.id) return;
  D.detail = data;
  card.replaceWith(weixinBindingCard(data.bot, data.weixinBinding));
  const checkbox = ui.botDrawerBody.querySelector("[data-notify-weixin]");
  checkbox.disabled = !data.pushOptions?.weixin;
  const link = ui.botDrawerBody.querySelector("[data-bind-weixin]");
  link.hidden = !checkbox.disabled;
  link.parentElement.hidden = !checkbox.disabled && !!data.pushOptions?.feishu?.length;
}
document.addEventListener("aim:weixin-binding", () => void refreshBotBinding().catch(err => toast(err.message)));

function weixinBindingCard(bot, weixinBinding) {
  const wx = weixinBinding ?? { linked: false, bound: false };
  let wxDesc;
  let wxBtn;
  if (!wx.linked) {
    wxDesc = "先连接你的微信 ClawBot，即可将其绑定到此 Bot 对话（或在微信里发送 /bot 随时切换）。";
    wxBtn = h("button", { class: "btn small", onclick: () => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "weixin" })) }, "前往微信扫码连接");
  } else if (wx.bound) {
    wxDesc = "你的微信 ClawBot 已绑定到此 Bot，发消息即可直接对话；发 /bot 可切换其他 Bot，发 /detach 可退回普通微信对话。";
    wxBtn = h("button", { class: "btn small" }, "解除微信绑定");
  } else {
    wxDesc = wx.boundBotId
      ? `你的微信 ClawBot 当前绑定在「${wx.boundBotName ?? wx.boundBotId}」。可一键切换到此 Bot，或在微信发 /bot 切换。`
      : "你的微信 ClawBot 当前使用普通微信对话。可一键绑定到此 Bot，或在微信发 /bot 切换。";
    wxBtn = h("button", { class: "btn primary small", disabled: !!bot.unavailable }, "绑定到我的微信 ClawBot");
  }
  if (wx.linked) {
    wxBtn.onclick = async () => {
      wxBtn.disabled = true;
      const target = wx.bound ? null : { botId: bot.id, convKey: bot.defaultConvKey, label: bot.name };
      try {
        await changeWeixinBinding(wx, target, refreshBotBinding);
      } catch (err) {
        toast(err.message);
      } finally {
        wxBtn.disabled = !wx.bound && !!bot.unavailable;
      }
    };
  }

  return h("div", { class: "bot-stack", "data-weixin-binding": "" },
    h(
      "div",
      { class: "row" },
      h("strong", { class: "grow", style: { fontSize: "13.5px" } }, "微信 ClawBot 接入"),
      wx.bound ? h("span", { class: "status-tag ok" }, "已绑定") : null,
    ),
    h("div", { class: "muted" }, wxDesc),
    h("div", { class: "row" }, wxBtn),
  );
}

function renderMemoryTab({ bot, memories, pushOptions: opts, boundFeishuBots, weixinBinding, isAdmin: isAdminUser }) {
  // 通知策略（共享 Bot 下每个成员单独保存自己的偏好）
  const policy = bot.notifyPolicy ?? { channels: ["web"], quietHours: { enabled: false, start: "23:00", end: "08:00" }, fallback: true };
  const selected = new Set(policy.channels ?? ["web"]);
  const chWeb = h("input", { type: "checkbox", checked: selected.has("web") });
  const chFeishu = h("input", { type: "checkbox", checked: selected.has("feishu"), disabled: !(opts?.feishu?.length) });
  const chWeixin = h("input", { type: "checkbox", "data-notify-weixin": "", checked: selected.has("weixin"), disabled: !opts?.weixin });
  const feishuSel = h(
    "select",
    { disabled: !(opts?.feishu?.length) },
    h("option", { value: "", selected: !policy.feishuBot }, "自动（第一个在线）"),
    ...(opts?.feishu ?? []).map((b) => h("option", { value: b.id, selected: b.id === policy.feishuBot }, b.name)),
  );
  const qEnabled = h("input", { type: "checkbox", checked: !!policy.quietHours?.enabled });
  const qStart = h("input", { type: "time", value: policy.quietHours?.start ?? "23:00" });
  const qEnd = h("input", { type: "time", value: policy.quietHours?.end ?? "08:00" });
  const quietRow = h(
    "div",
    { class: "row", hidden: !qEnabled.checked },
    h("label", { class: "field grow" }, h("span", {}, "开始"), qStart),
    h("label", { class: "field grow" }, h("span", {}, "结束"), qEnd),
  );
  qEnabled.onchange = () => { quietRow.hidden = !qEnabled.checked; };
  const fallbackCb = h("input", { type: "checkbox", checked: policy.fallback !== false });

  const saveNotify = h("button", { class: "btn primary small" }, "保存通知设置");
  saveNotify.onclick = async () => {
    const channels = [...(chWeb.checked ? ["web"] : []), ...(chFeishu.checked ? ["feishu"] : []), ...(chWeixin.checked ? ["weixin"] : [])];
    saveNotify.disabled = true;
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        body: {
          notifyPolicy: {
            channels,
            feishuBot: feishuSel.value || undefined,
            quietHours: { enabled: qEnabled.checked, start: qStart.value, end: qEnd.value },
            fallback: fallbackCb.checked,
          },
        },
      });
      toast("通知偏好已保存");
      await loadDetail(bot.id);
    } catch (err) {
      toast(err.message);
    } finally {
      saveNotify.disabled = false;
    }
  };

  // Bot 专属记忆管理（按成员独立隔离，每人可完整维护自己在该 Bot 下的专属记忆）
  const memInput = h("input", { type: "text", maxlength: "200", placeholder: "添加仅属于你与本 Bot 的记忆（回车直接保存）…" });
  const memAdd = h("button", { class: "btn small" }, "记住");
  const submitMemory = async () => {
    if (!memInput.value.trim() || memAdd.disabled) return;
    memAdd.disabled = true;
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}/memories`, { method: "POST", body: { text: memInput.value.trim() } });
      memInput.value = "";
      await loadDetail(bot.id);
    } catch (err) {
      toast(err.message);
    } finally {
      memAdd.disabled = false;
    }
  };
  memAdd.onclick = () => void submitMemory();
  memInput.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      void submitMemory();
    }
  };
  const memRows = (memories ?? []).map((m) =>
    h(
      "div",
      { class: "bot-list-item" },
      h(
        "div",
        { class: "row" },
        h("span", { class: "t grow", style: { fontWeight: "400" } }, m.text),
        h("button", {
          class: "btn ghost small",
          onclick: async () => {
            await api(`/api/bots/${encodeURIComponent(bot.id)}/memories/${encodeURIComponent(m.id)}`, { method: "DELETE" });
            void loadDetail(bot.id);
          },
        }, "删除"),
      ),
    ),
  );

  fill(
    ui.botDrawerBody,
    h(
      "section",
      { class: "section" },
      h("h4", {}, "我的通知与安静时段"),
      h("div", { class: "row" },
        h("label", { class: "check" }, chWeb, h("span", {}, "Web / 桌面")),
        h("label", { class: "check" }, chFeishu, h("span", {}, "飞书")),
        h("label", { class: "check" }, chWeixin, h("span", {}, "微信")),
      ),
      opts?.feishu?.length > 1 ? h("label", { class: "field" }, h("span", {}, "飞书机器人"), feishuSel) : null,
      h("label", { class: "check" }, qEnabled, h("span", {}, "开启安静时段（仅紧急事件穿透）")),
      quietRow,
      h("label", { class: "check" }, fallbackCb, h("span", {}, "渠道失败自动降级（如微信 24h 过期时改推 Web / 飞书）")),
      h("div", { class: "row" }, saveNotify),
      h("div", { class: "row", hidden: !!opts?.feishu?.length && !!opts?.weixin },
        h("span", { class: "muted grow" }, "飞书或微信未绑定前无法勾选。"),
        !opts?.feishu?.length
          ? h("button", { class: "btn ghost small", onclick: () => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "bindings" })) }, "绑定飞书")
          : null,
        h("button", { class: "btn ghost small", "data-bind-weixin": "", hidden: !!opts?.weixin,
          onclick: () => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "weixin" })) }, "绑定微信"),
      ),
    ),
    h(
      "section",
      { class: "section" },
      h("h4", {}, "聊天渠道接入"),
      h("div", { class: "bot-stack" },
        h("strong", { style: { fontSize: "13.5px" } }, "飞书 1:1 专属接入"),
        (boundFeishuBots ?? []).length
          ? h("div", { class: "muted" }, `已绑定专属飞书机器人：${boundFeishuBots.map((b) => `${b.name}${b.enabled ? "" : "（已停用）"}`).join("、")}。打开对应飞书机器人私聊即可直接对话。`)
          : h("div", { class: "muted" }, "在已绑定账号的飞书私聊发送 /bot 可随时切换到此 Bot；也可由管理员配置 1:1 专属飞书机器人。"),
        isAdminUser
          ? h("div", { class: "row" }, h("button", { class: "btn small", onclick: () => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "feishu" })) }, "前往飞书机器人管理"))
          : null,
      ),
      h("div", { class: "bot-divider" }),
      weixinBindingCard(bot, weixinBinding),
    ),
    h(
      "section",
      { class: "section" },
      h("h4", {}, `Bot 专属记忆（${memRows.length}）`),
      h("div", { class: "muted" }, "仅归你本人可见，只在你与本 Bot 聊天时注入和检索，不会与其他成员共享。"),
      h("div", { class: "row" }, h("div", { class: "field grow" }, memInput), memAdd),
      memRows.length ? h("div", { class: "bot-stack" }, ...memRows) : h("div", { class: "muted" }, "暂无条目。"),
    ),
  );
}

// ---------- Tab 5: 多人共享成员 ----------

function renderMembersTab({ bot, shareableUsers }) {
  const memberRows = (bot.members ?? []).map((m) =>
    h(
      "div",
      { class: "bot-list-item" },
      h(
        "div",
        { class: "row" },
        h("span", { class: "t grow" }, m.name),
        h("span", { class: "status-tag" }, m.role === "owner" ? "所有者" : "共享成员"),
        bot.isOwner && m.role !== "owner"
          ? h("button", {
              class: "btn danger small",
              onclick: async () => {
                if (!await confirmDialog({ title: `移除成员「${m.name}」？`, message: "对方将立即失去该 Bot 的访问权限，其在该 Bot 下的状态本也会被清理。", confirmText: "移除", danger: true })) return;
                await api(`/api/bots/${encodeURIComponent(bot.id)}/members/${encodeURIComponent(m.userId)}`, { method: "DELETE" });
                await reloadPersonalBots();
                await loadDetail(bot.id);
              },
            }, "移除")
          : null,
        !bot.isOwner && m.userId === S.user?.id
          ? h("button", {
              class: "btn danger small",
              onclick: async () => {
                if (!await confirmDialog({ title: `退出共享 Bot「${bot.name}」？`, message: "退出后不再看到该 Bot 与事件通知。", confirmText: "退出", danger: true })) return;
                await api(`/api/bots/${encodeURIComponent(bot.id)}/members/${encodeURIComponent(m.userId)}`, { method: "DELETE" });
                closeBotDrawer();
                await reloadPersonalBots();
              },
            }, "退出共享")
          : null,
      ),
    ),
  );

  let inviteBox = null;
  if (bot.sharingBlocked) {
    inviteBox = h("div", { class: "muted" }, "当前 Bot 使用个人账号专属引擎（如 Antigravity），按平台政策仅限本人私有使用，不允许添加共享成员。");
  } else if (bot.isOwner) {
    if ((shareableUsers ?? []).length) {
      const sel = h("select", {}, shareableUsers.map((u) => h("option", { value: u.id }, `${u.name}（${u.role === "admin" ? "管理员" : "成员"}）`)));
      const add = h("button", { class: "btn primary small" }, "邀请共享");
      add.onclick = async () => {
        add.disabled = true;
        try {
          await api(`/api/bots/${encodeURIComponent(bot.id)}/members`, { method: "POST", body: { userId: sel.value } });
          toast("已添加到共享 Bot，对方已获得专属私聊");
          await reloadPersonalBots();
          await loadDetail(bot.id);
        } catch (err) {
          toast(err.message);
          add.disabled = false;
        }
      };
      inviteBox = h("div", { class: "row" }, h("div", { class: "field grow" }, sel), add);
    } else {
      inviteBox = h("div", { class: "muted" }, "站内暂无其他可邀请的活跃账号（可在「设置 → 实例管理 → 成员与权限」中新增账号）。");
    }
  }

  fill(
    ui.botDrawerBody,
    h(
      "section",
      { class: "section" },
      h("h4", {}, `共享成员（${memberRows.length}）`),
      h("div", { class: "muted" }, "邀请后每位成员各自拥有独立私聊、个人记忆、工作状态本与工具配置，互不串台。多人共聊请使用「群组」。"),
      inviteBox,
      h("div", { class: "bot-stack" }, ...memberRows),
    ),
  );
}

// 定时任务变动时若 Bot 抽屉正开在例行与监听 Tab，自动刷新
document.addEventListener("aim:tasks", () => {
  if (D.open && D.botId && D.tab === "routines") void loadDetail(D.botId);
});
