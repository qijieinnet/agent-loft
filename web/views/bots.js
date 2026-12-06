// 个人与共享常驻 Bot 的侧栏固定分区、创建弹窗、顶栏控件与右侧抽屉（概览/状态本、任务、事件监听、记忆/通知、成员共享）。
import { api } from "../lib/api.js";
import { fill, h, icon, ICON, toast } from "../lib/dom.js";
import { confirmDialog, modal } from "../lib/overlay.js";
import { relTime } from "../lib/time.js";
import { S, ui } from "../state.js";
import { expertChoices, expertIcon } from "./experts.js";
import { openConversation } from "./messages.js";
import { closeSide, scheduleSidebar } from "./sidebar.js";
import { editTaskById, openTaskForm, runTaskById } from "./tasks.js";
import { selectRightPanel } from "./workspace-entry.js";

const D = {
  open: false,
  botId: null,
  tab: "overview",
  detail: null,
  loading: false,
  token: 0,
};

const FOLD_KEY = "aim.botsFolded";
let sectionFolded = localStorage.getItem(FOLD_KEY) === "1";
const dismissedRollover = new Set();

/** 上下文占用 >= 80% 时，在 Bot 对话输入框上方弹出不打扰的一键滚存提示 */
export function syncBotRolloverHint(conv) {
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
  if (existing && existing.dataset.tag === tag) {
    const label = existing.querySelector(".bot-rollover-text");
    if (label) label.textContent = `当前上下文已占用 ${pct}%，建议开启新话题（保留聊天记录和工作状态本）以节省 Token。`;
    return;
  }
  existing?.remove();
  const rollBtn = h("button", {
    class: "btn primary small",
    onclick: async () => {
      rollBtn.disabled = true;
      try {
        await api(`/api/bots/${encodeURIComponent(conv.botId)}/rollover`, { method: "POST", body: { convKey: conv.key } });
        dismissedRollover.add(tag);
        banner.remove();
        toast("已完成上下文滚存，下一条消息将带着最新工作状态本轻装开始");
      } catch (err) {
        toast(err.message);
        rollBtn.disabled = false;
      }
    },
  }, "立即滚存");
  const skipBtn = h("button", {
    class: "btn ghost small",
    onclick: () => {
      dismissedRollover.add(tag);
      banner.remove();
    },
  }, "稍后");
  const banner = h(
    "div",
    { class: "bot-rollover-banner", "data-tag": tag, role: "status" },
    h("span", { class: "grow bot-rollover-text" }, `当前上下文已占用 ${pct}%，建议开启新话题（保留聊天记录和工作状态本）以节省 Token。`),
    rollBtn,
    skipBtn,
  );
  ui.composer.prepend(banner);
}

/** 把用户选择的本地图片在前端居中裁剪缩放到 128×128 的 data URL（复用后端 avatar 校验） */
function fileToAvatarDataUrl(file) {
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

function createAvatarControl(initialValue, disabled = false) {
  let value = initialValue ?? "";
  let dirty = false;
  const preview = h("span", { class: "bot-avatar bot-avatar-preview" });
  const emojiIn = h("input", {
    type: "text",
    maxlength: "16",
    style: "width:110px",
    disabled,
    placeholder: "Emoji 图标",
    value: value && !value.startsWith("data:image/") ? value : "",
  });
  const fileIn = h("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", hidden: true, disabled });
  const paint = () => {
    if (value?.startsWith("data:image/")) fill(preview, h("img", { src: value, alt: "" }));
    else preview.textContent = value || "🤖";
  };
  emojiIn.oninput = () => {
    value = emojiIn.value.trim();
    dirty = true;
    paint();
  };
  fileIn.onchange = async () => {
    const f = fileIn.files?.[0];
    fileIn.value = "";
    if (!f) return;
    try {
      value = await fileToAvatarDataUrl(f);
      emojiIn.value = "";
      dirty = true;
      paint();
    } catch (err) {
      toast(err.message);
    }
  };
  const uploadBtn = h("button", { type: "button", class: "btn small", disabled, onclick: () => fileIn.click() }, "上传图片");
  const clearBtn = h("button", {
    type: "button",
    class: "btn ghost small",
    disabled,
    onclick: () => {
      value = "";
      emojiIn.value = "";
      dirty = true;
      paint();
    },
  }, "清除");
  paint();
  return {
    el: h("div", { class: "bot-avatar-editor" }, preview, emojiIn, uploadBtn, clearBtn, fileIn),
    getValue: () => value,
    setEmoji: (em) => {
      value = em;
      emojiIn.value = em;
      dirty = true;
      paint();
    },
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
  return (S.personalBots ?? []).find((b) => b.mainConvKey === key || b.sharedConvKey === key || b.dmConvKey === key) ?? null;
}

export function isBotDrawerOpen() {
  return D.open && !!ui.botDrawer && !ui.botDrawer.hidden;
}

/** 从服务端刷新当前用户的个人与共享 Bot 列表 */
export async function reloadPersonalBots() {
  try {
    const data = await api("/api/bots");
    S.personalBots = data.bots ?? [];
    scheduleSidebar();
    if (D.open && D.botId) {
      if (findPersonalBot(D.botId)) void loadDetail(D.botId);
      else closeBotDrawer();
    }
    document.dispatchEvent(new Event("aim:bots"));
  } catch {
    // 断线时忽略，重连后 bootstrap 会同步
  }
}

function renderBotAvatar(bot, sizeClass = "") {
  if (bot.avatar?.startsWith("data:image/")) {
    return h("span", { class: `bot-avatar ${sizeClass}` }, h("img", { src: bot.avatar, alt: "" }));
  }
  if (bot.avatar) {
    return h("span", { class: `bot-avatar ${sizeClass}` }, bot.avatar);
  }
  return h("span", { class: `bot-avatar ${sizeClass}` }, expertIcon(bot.expert ?? { id: bot.expertId, engine: bot.agent ?? "claude", icon: "🤖", color: "#5b7cfa" }));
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

// ---------- 侧栏「Bot」固定分区 ----------

export function renderBotSidebarSection({ open, status }) {
  const list = S.personalBots ?? [];
  const head = h(
    "div",
    { class: "bot-section-head" },
    h(
      "button",
      {
        class: "bot-section-title",
        "aria-expanded": String(!sectionFolded),
        onclick: () => {
          sectionFolded = !sectionFolded;
          localStorage.setItem(FOLD_KEY, sectionFolded ? "1" : "0");
          scheduleSidebar();
        },
      },
      h("span", { class: `caret${sectionFolded ? " folded" : ""}`, html: ICON.caret }),
      h("span", {}, "Bot"),
      list.length ? h("span", { class: "bot-section-count" }, `(${list.length})`) : null,
    ),
    h(
      "button",
      {
        class: "bot-section-add",
        title: "新建个人 Bot",
        "aria-label": "新建个人 Bot",
        onclick: (e) => {
          e.stopPropagation();
          openCreateBotModal();
        },
      },
      icon("plus"),
      h("span", {}, "新建"),
    ),
  );

  if (sectionFolded) return h("section", { class: "bot-section", "aria-label": "Bot 固定分区" }, head);

  const items = [];
  const openBotConv = async (key) => {
    if (ui.settings && !(await ui.settings.close())) return;
    closeSide();
    if (key !== S.current || S.view) await openConversation(key);
  };
  if (!list.length) {
    items.push(
      h(
        "div",
        { class: "bot-empty" },
        h("span", {}, "还没有常驻 Bot，点右上角新建"),
      ),
    );
  } else {
    for (const bot of list) {
      const keys = [bot.mainConvKey, bot.sharedConvKey, bot.dmConvKey].filter(Boolean);
      const isCurrentBot = !S.view && !ui.settings && keys.includes(S.current);
      const activeConv = S.convs.get(bot.defaultConvKey);
      const row = h(
        "div",
        { class: "bot-contact-wrap", "data-personal-bot": bot.id },
        h(
          "div",
          { class: `bot-contact-row${isCurrentBot ? " active" : ""}` },
          h(
            "button",
            {
              class: `bot-contact-btn${isCurrentBot ? " active" : ""}`,
              title: `${bot.name}${bot.isShared ? ` · 共享（${bot.members.length} 人）` : ""}${bot.unavailable ? `\n⚠️ ${bot.unavailable}` : ""}`,
              onclick: () => void openBotConv(bot.defaultConvKey),
            },
            renderBotAvatar(bot),
            h("span", { class: "bot-contact-name" }, bot.name),
            bot.unavailable ? h("span", { class: "bot-tag warn", title: bot.unavailable }, "不可用") : null,
            !bot.unavailable && bot.isPrimary ? h("span", { class: "bot-tag primary" }, "主") : null,
            !bot.unavailable && bot.isShared ? h("span", { class: "bot-tag" }, `共享·${bot.members.length}`) : null,
            status ? status(keys, activeConv) : null,
          ),
          h(
            "button",
            {
              class: "bot-contact-gear",
              title: "打开 Bot 面板（状态本、任务、事件、成员）",
              "aria-label": `设置 ${bot.name}`,
              onclick: async (e) => {
                e.stopPropagation();
                await openBotConv(bot.defaultConvKey);
                openBotDrawer(bot.id, "overview");
              },
            },
            icon("gear"),
          ),
        ),
        bot.isShared
          ? h(
              "div",
              { class: "bot-sub-links" },
              bot.sharedConvKey
                ? h(
                    "button",
                    {
                      class: `bot-sub-pill${!S.view && S.current === bot.sharedConvKey ? " active" : ""}`,
                      onclick: () => void openBotConv(bot.sharedConvKey),
                    },
                    "共享对话",
                  )
                : null,
              h(
                "button",
                {
                  class: `bot-sub-pill${!S.view && (bot.isOwner ? S.current === bot.mainConvKey : S.current === bot.dmConvKey) ? " active" : ""}`,
                  onclick: () => {
                    if (bot.isOwner) return void openBotConv(bot.mainConvKey);
                    if (bot.dmConvKey) return void openBotConv(bot.dmConvKey);
                    return void openSharedBotDm(bot);
                  },
                },
                "我的私聊",
              ),
            )
          : null,
      );
      items.push(row);
    }
  }

  return h("section", { class: "bot-section", "aria-label": "Bot 固定分区" }, head, ...items);
}

// ---------- 顶栏 Bot 控件 ----------

export function botTopbarControls(conv) {
  if (!conv?.botId) return [];
  const bot = findPersonalBot(conv.botId);
  if (!bot) return [];
  const out = [];
  if (bot.isShared && bot.sharedConvKey) {
    const inShared = conv.key === bot.sharedConvKey;
    out.push(
      h(
        "div",
        { class: "top-bot-switch", role: "group", "aria-label": "切换共享与私聊" },
        h(
          "button",
          {
            class: inShared ? "active" : "",
            onclick: () => {
              if (!inShared) void openConversation(bot.sharedConvKey);
            },
          },
          "共享",
        ),
        h(
          "button",
          {
            class: !inShared ? "active" : "",
            onclick: () => {
              if (bot.isOwner) {
                if (conv.key !== bot.mainConvKey) void openConversation(bot.mainConvKey);
              } else if (bot.dmConvKey) {
                if (conv.key !== bot.dmConvKey) void openConversation(bot.dmConvKey);
              } else {
                void openSharedBotDm(bot);
              }
            },
          },
          "私聊",
        ),
      ),
    );
    if (inShared) {
      out.push(h("span", { class: "top-bot-privacy", title: "共享对话仅使用 Bot 共享记忆与状态本，绝不注入任何人的个人隐私记忆" }, "共享 · 无私密记忆"));
    }
  }
  out.push(
    h(
      "button",
      {
        class: `top-bot-btn${bot.unavailable ? " warn" : ""}${isBotDrawerOpen() && D.botId === bot.id ? " active" : ""}`,
        title: bot.unavailable ? `Bot 当前不可用：${bot.unavailable}` : "打开 Bot 面板（状态本、任务、事件监听、记忆、成员）",
        "aria-label": bot.unavailable ? `Bot 需修复：${bot.unavailable}` : "Bot 面板",
        onclick: () => toggleBotDrawer(bot.id),
      },
      icon("gear"),
      h("span", { class: "top-bot-btn-label" }, bot.unavailable ? "需修复" : "Bot 面板"),
    ),
  );
  return out;
}

// ---------- 新建 Bot 弹窗（含一键场景模板） ----------

const BOT_TEMPLATES = [
  {
    name: "运维管家",
    avatar: "🛡️",
    soul: "你是我的服务器与 NAS 运维管家。汇报故障或巡检结果时先给一句话结论，再分条列出已知事实、可能原因和建议动作；未获我明确授权前绝不修改生产配置。",
  },
  {
    name: "账本助手",
    avatar: "💰",
    soul: "你是我的个人/家庭账本与预算助手。记账和查账时按日期、分类、金额给出清晰表格和月度对比，发现异常大额支出时主动提醒。",
  },
  {
    name: "资讯追踪",
    avatar: "📰",
    soul: "你是我的每日信息与版本追踪助手。只汇报真正有价值的新变化并附来源链接；没有实质更新时保持简洁或静默，不堆砌废话。",
  },
  {
    name: "家庭管家",
    avatar: "🏠",
    soul: "你是热情细心的家庭生活管家，负责提醒日程、整理采购清单、解析学校/物业通知。语气自然亲切，多步骤事项用清单呈现。",
  },
  {
    name: "代码巡检员",
    avatar: "💻",
    soul: "你是严谨的工程代码巡检员，擅长代码审查、依赖更新检查与日报汇总。优先指出高风险缺陷和安全隐患，给改动建议时附带具体文件与行号。",
  },
];

export function openCreateBotModal() {
  const choices = expertChoices();
  if (!choices.length) return toast("当前没有可用的专家或引擎，请先在设置里启用引擎");

  const expertSel = h(
    "select",
    {},
    choices.map((e) => h("option", { value: e.id }, `${e.name}（${e.engine}）`)),
  );
  const nameInput = h("input", { type: "text", maxlength: "40", placeholder: "留空默认沿用所选专家名称" });
  const avatarCtrl = createAvatarControl("");
  const soulInput = h("textarea", { rows: 4, maxlength: "4000", placeholder: "补充这个人设的职责、沟通风格和主动提醒边界（可选）" });
  const primaryCheck = h("input", { type: "checkbox" });

  const presetChips = [];
  const presetBar = h(
    "div",
    { class: "bot-field" },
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
              avatarCtrl.setEmoji(tpl.avatar);
              soulInput.value = tpl.soul;
            },
          },
          `${tpl.avatar} ${tpl.name}`,
        );
        presetChips.push(chip);
        return chip;
      }),
    ),
  );

  const body = h(
    "div",
    { class: "modal-body" },
    presetBar,
    h("label", { class: "bot-field" }, h("span", {}, "绑定专家（决定引擎、权限上限与工具）"), expertSel),
    h("label", { class: "bot-field" }, h("span", {}, "Bot 名称"), nameInput),
    h("div", { class: "bot-field" }, h("span", {}, "头像（Emoji 或上传图片）"), avatarCtrl.el),
    h("label", { class: "bot-field" }, h("span", {}, "补充人设与职责（Soul）"), soulInput),
    h("label", { class: "bot-check" }, primaryCheck, h("span", {}, "设为主 Bot（便于统筹调度其他 Bot 协作）")),
  );

  const submit = h("button", { class: "btn primary" }, "创建 Bot");
  const close = modal({
    title: "新建 Bot",
    className: "bot-modal",
    body,
    foot: h("div", { class: "modal-foot" }, h("button", { class: "btn ghost", onclick: () => close() }, "取消"), submit),
  });

  submit.onclick = async () => {
    submit.disabled = true;
    try {
      const { bot } = await api("/api/bots", {
        method: "POST",
        body: {
          expertId: expertSel.value,
          name: nameInput.value.trim() || undefined,
          avatar: avatarCtrl.getValue() || undefined,
          soul: soulInput.value.trim(),
          isPrimary: primaryCheck.checked,
        },
      });
      close();
      await reloadPersonalBots();
      closeSide();
      await openConversation(bot.defaultConvKey);
      // 桌面端顺手打开右侧概览面板；移动端直接留在新对话方便立即开聊
      if (matchMedia("(min-width: 769px)").matches) openBotDrawer(bot.id, "overview");
      toast(`已创建 Bot「${bot.name}」`);
    } catch (err) {
      toast(`创建失败：${err.message}`);
      submit.disabled = false;
    }
  };
}

// ---------- 右侧 Bot 抽屉 ----------

function ensureDrawer() {
  if (ui.botDrawer) return;
  ui.botDrawerHead = h("div", { class: "bot-drawer-head" });
  ui.botDrawerTabs = h("div", { class: "bot-drawer-tabs", role: "tablist" });
  ui.botDrawerBody = h("div", { class: "bot-drawer-body" });
  ui.botDrawer = h(
    "aside",
    { class: "bot-drawer", hidden: true, "aria-label": "Bot 面板" },
    ui.botDrawerHead,
    ui.botDrawerTabs,
    ui.botDrawerBody,
  );
  ui.layout?.append(ui.botDrawer);
}

export function closeBotDrawer() {
  D.open = false;
  if (ui.botDrawer) ui.botDrawer.hidden = true;
  document.querySelector(".top-bot-btn")?.classList.remove("active");
}

export function openBotDrawer(botId, tab) {
  ensureDrawer();
  // 与工作区/右侧终端面板互斥
  selectRightPanel();
  if (ui.wsPanel) ui.wsPanel.hidden = true;
  if (ui.termSide) ui.termSide.hidden = true;

  D.open = true;
  D.botId = botId;
  if (tab) D.tab = tab;
  ui.botDrawer.hidden = false;
  document.querySelector(".top-bot-btn")?.classList.add("active");
  renderDrawerShell();
  void loadDetail(botId);
}

export function toggleBotDrawer(botId) {
  if (isBotDrawerOpen() && D.botId === botId) closeBotDrawer();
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

async function loadDetail(botId) {
  const tk = ++D.token;
  D.loading = true;
  if (!D.detail || D.detail.bot?.id !== botId) renderDrawerBody();
  try {
    const data = await api(`/api/bots/${encodeURIComponent(botId)}`);
    if (tk !== D.token) return;
    D.detail = data;
    D.loading = false;
    renderDrawerShell();
    renderDrawerBody();
  } catch (err) {
    if (tk !== D.token) return;
    D.loading = false;
    fill(ui.botDrawerBody, h("div", { class: "bot-alert" }, `加载失败：${err.message}`));
  }
}

const TABS = [
  ["overview", "概览"],
  ["tasks", "任务"],
  ["triggers", "监听"],
  ["memory", "通知与记忆"],
  ["members", "成员"],
];

function renderDrawerShell() {
  if (!ui.botDrawer) return;
  const bot = D.detail?.bot?.id === D.botId ? D.detail.bot : findPersonalBot(D.botId);
  fill(
    ui.botDrawerHead,
    bot ? renderBotAvatar(bot) : null,
    h("span", { class: "bot-drawer-title" }, bot?.name ?? "Bot 面板"),
    h("button", { class: "icon-btn", title: "刷新", onclick: () => D.botId && void loadDetail(D.botId) }, icon("refresh")),
    h("button", { class: "icon-btn", title: "关闭", onclick: closeBotDrawer }, icon("x")),
  );
  fill(
    ui.botDrawerTabs,
    TABS.map(([id, label]) =>
      h(
        "button",
        {
          class: `bot-drawer-tab${D.tab === id ? " active" : ""}`,
          role: "tab",
          "aria-selected": String(D.tab === id),
          onclick: () => {
            D.tab = id;
            renderDrawerShell();
            renderDrawerBody();
          },
        },
        label,
      ),
    ),
  );
}

function renderDrawerBody() {
  if (!ui.botDrawerBody) return;
  if (!D.detail || D.detail.bot?.id !== D.botId) {
    fill(ui.botDrawerBody, h("p", { class: "bot-muted", style: { margin: "4px 2px" } }, D.loading ? "加载中…" : "暂无数据"));
    return;
  }
  if (D.tab === "overview") return renderOverviewTab(D.detail);
  if (D.tab === "tasks") return renderTasksTab(D.detail);
  if (D.tab === "triggers") return renderTriggersTab(D.detail);
  if (D.tab === "memory") return renderMemoryTab(D.detail);
  if (D.tab === "members") return renderMembersTab(D.detail);
}

// ---------- Tab 1: 概览、Notebook、滚存、Heartbeat 与基本配置 ----------

function renderOverviewTab({ bot, boundFeishuBots, weixinBinding }) {
  const parts = [];
  if (bot.unavailable) {
    parts.push(h("div", { class: "bot-alert" }, `⚠️ ${bot.unavailable}`));
  }

  parts.push(
    h(
      "div",
      { class: "bot-stats-bar" },
      h("span", { class: "bot-stats-pill" }, bot.isShared ? `多人共享 · ${bot.members.length} 人` : "个人私有"),
      h("span", { class: "bot-stats-pill" }, `定时任务 ${bot.taskCount}`),
      h("span", { class: "bot-stats-pill" }, `事件监听 ${bot.triggerCount}`),
      (boundFeishuBots ?? []).length
        ? h("span", { class: "bot-stats-pill accent" }, `飞书专属：${boundFeishuBots.map((b) => b.name).join("、")}`)
        : null,
      weixinBinding?.bound
        ? h("span", { class: "bot-stats-pill accent" }, "微信 ClawBot 已绑定")
        : null,
    ),
  );

  // 工作状态本（Notebook）—— 所有成员可查看和协同编辑
  const nbArea = h("textarea", { rows: 5, maxlength: "4000", placeholder: "记录进行中的待办、巡检结论和需要长期跟踪的上下文（Bot 和你都能直接读写）…" });
  nbArea.value = bot.notebook?.content ?? "";
  const nbSave = h("button", { class: "btn primary small" }, "保存状态本");
  nbSave.onclick = async () => {
    nbSave.disabled = true;
    try {
      const { notebook } = await api(`/api/bots/${encodeURIComponent(bot.id)}/notebook`, {
        method: "PUT",
        body: { content: nbArea.value, rev: bot.notebook?.rev },
      });
      D.detail.bot.notebook = notebook;
      toast(`工作状态本已保存（rev ${notebook.rev}）`);
      renderDrawerBody();
    } catch (err) {
      toast(err.message);
    } finally {
      nbSave.disabled = false;
    }
  };
  const rolloverBtn = h("button", { class: "btn small", title: "保留聊天记录与状态本，开启全新上下文窗口以节省 Token" }, "开启新话题");
  rolloverBtn.onclick = async () => {
    const ok = await confirmDialog({
      title: "开启新话题（无感滚存上下文）？",
      message: "聊天记录和工作状态本都会保留，仅将底层引擎上下文切换到全新会话，避免长对话窗口膨胀。",
      confirmText: "滚存上下文",
    });
    if (!ok) return;
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}/rollover`, {
        method: "POST",
        body: { convKey: S.current },
      });
      toast("已滚存上下文，下一条消息将带着最新状态本轻装开始");
    } catch (err) {
      toast(err.message);
    }
  };

  parts.push(
    h(
      "section",
      { class: "bot-card" },
      h(
        "div",
        { class: "bot-card-head" },
        h("span", { class: "bot-card-title" }, "工作状态本（Notebook）"),
        h("small", {}, bot.notebook?.updatedAt ? `rev ${bot.notebook.rev} · ${relTime(bot.notebook.updatedAt)}` : "空白"),
      ),
      h("label", { class: "bot-field" }, nbArea),
      h("div", { class: "bot-row" }, nbSave, rolloverBtn),
    ),
  );

  // 基础身份配置（Owner 可编辑，Member 只读）
  const choices = expertChoices();
  const nameIn = h("input", { type: "text", value: bot.name, maxlength: "40", disabled: !bot.isOwner });
  const editAvatar = createAvatarControl(bot.avatar ?? "", !bot.isOwner);
  const expertSel = h(
    "select",
    { disabled: !bot.isOwner },
    choices.map((e) => h("option", { value: e.id, selected: e.id === bot.expertId }, `${e.name}（${e.engine}）`)),
  );
  const soulArea = h("textarea", { rows: 4, maxlength: "4000", disabled: !bot.isOwner, placeholder: "补充职责边界、回复语气、主动汇报格式…" });
  soulArea.value = bot.soul ?? "";
  const primaryCb = h("input", { type: "checkbox", checked: !!bot.isPrimary, disabled: !bot.isOwner });

  const saveIdentity = h("button", { class: "btn primary small" }, "保存身份设置");
  saveIdentity.onclick = async () => {
    saveIdentity.disabled = true;
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        body: {
          name: nameIn.value.trim(),
          ...(editAvatar.isDirty() ? { avatar: editAvatar.getValue() || null } : {}),
          expertId: expertSel.value,
          soul: soulArea.value,
          isPrimary: primaryCb.checked,
        },
      });
      toast("身份设置已保存");
      await reloadPersonalBots();
      await loadDetail(bot.id);
    } catch (err) {
      toast(err.message);
    } finally {
      saveIdentity.disabled = false;
    }
  };

  parts.push(
    h(
      "section",
      { class: "bot-card" },
      h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, "身份与人设")),
      h("label", { class: "bot-field" }, h("span", {}, "名称"), nameIn),
      h("div", { class: "bot-field" }, h("span", {}, "头像（Emoji 或图片）"), editAvatar.el),
      h("label", { class: "bot-field" }, h("span", {}, "绑定专家"), expertSel),
      h("label", { class: "bot-field" }, h("span", {}, "补充人设（Soul）"), soulArea),
      h("label", { class: "bot-check" }, primaryCb, h("span", {}, "设为主 Bot（支持统筹委托其他 Bot 协作）")),
      bot.isOwner ? h("div", { class: "bot-row" }, saveIdentity) : h("small", {}, "仅 Bot 所有者可修改身份与人设"),
    ),
  );

  // 后台巡检与低成本 Scout 模型（Owner 可编辑，Heartbeat 勾选时才展开详细项）
  const enabledAgents = S.agents.filter((a) => a.enabled);
  const scoutAgentSel = h(
    "select",
    { disabled: !bot.isOwner },
    h("option", { value: "", selected: !bot.scoutAgent }, "跟随主专家引擎"),
    enabledAgents.map((a) => h("option", { value: a.id, selected: a.id === bot.scoutAgent }, a.label)),
  );
  const scoutListId = `scout-models-${bot.id}`;
  const scoutDatalist = h("datalist", { id: scoutListId });
  const syncScoutHints = () => {
    const ag = S.agents.find((a) => a.id === (scoutAgentSel.value || bot.agent));
    const defaults = ["claude-haiku-4-5", "gpt-5.4-mini", "deepseek-chat"];
    const opts = [...new Set([...(ag?.models ?? []), ...defaults])];
    fill(scoutDatalist, opts.map((m) => h("option", { value: m })));
  };
  scoutAgentSel.onchange = syncScoutHints;
  syncScoutHints();
  const scoutModelIn = h("input", { type: "text", list: scoutListId, value: bot.scoutModel ?? "", disabled: !bot.isOwner, placeholder: "可选低成本模型名，点选或手动输入" });

  const hbEnabled = h("input", { type: "checkbox", checked: !!bot.heartbeat?.enabled, disabled: !bot.isOwner });
  const hbInterval = h("input", { type: "number", min: "15", max: "1440", value: String(bot.heartbeat?.intervalMin ?? 60), disabled: !bot.isOwner });
  const hbPrompt = h("textarea", { rows: 2, maxlength: "1000", disabled: !bot.isOwner, placeholder: "可选巡检重点，如：检查是否有逾期未闭环的事项" });
  hbPrompt.value = bot.heartbeat?.prompt ?? "";
  const hbExtra = h(
    "div",
    { class: "bot-stack", hidden: !hbEnabled.checked },
    h("label", { class: "bot-field" }, h("span", {}, "巡检间隔（分钟，15–1440）"), hbInterval),
    h("label", { class: "bot-field" }, h("span", {}, "巡检附加要求"), hbPrompt),
  );
  hbEnabled.onchange = () => { hbExtra.hidden = !hbEnabled.checked; };

  const saveRunner = h("button", { class: "btn primary small" }, "保存巡检设置");
  saveRunner.onclick = async () => {
    saveRunner.disabled = true;
    try {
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
      await loadDetail(bot.id);
    } catch (err) {
      toast(err.message);
    } finally {
      saveRunner.disabled = false;
    }
  };

  parts.push(
    h(
      "section",
      { class: "bot-card" },
      h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, "后台巡检与低成本模型")),
      h("small", {}, "用于事件分析与周期自主巡检（无新事项时 0 Token 自动跳过）。"),
      h("label", { class: "bot-field" }, h("span", {}, "Scout 引擎"), scoutAgentSel),
      h("label", { class: "bot-field" }, h("span", {}, "Scout 模型（可选）"), scoutModelIn, scoutDatalist),
      h("div", { class: "bot-divider" }),
      h("label", { class: "bot-check" }, hbEnabled, h("span", {}, "启用周期自主巡检（Heartbeat）")),
      hbExtra,
      bot.isOwner ? h("div", { class: "bot-row" }, saveRunner) : h("small", {}, "仅 Bot 所有者可修改巡检配置"),
    ),
  );

  if (bot.isOwner) {
    const delBtn = h("button", { class: "btn danger small" }, "删除 Bot");
    delBtn.onclick = async () => {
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
    };
    parts.push(
      h(
        "section",
        { class: "bot-card danger-zone" },
        h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, "危险操作")),
        h("small", {}, "删除后无法恢复该 Bot 的监听密钥和共享关系，但历史对话与任务记录会保留。"),
        h("div", { class: "bot-row" }, delBtn),
      ),
    );
  }

  fill(ui.botDrawerBody, ...parts);
}

// ---------- Tab 2: 例行定时任务（Routines） ----------

const TASK_STATUS_LABEL = {
  notified: "已通知",
  silent: "静默完成",
  error: "执行出错",
  running: "运行中",
  interrupted: "已中断",
};

function renderTasksTab({ bot, tasks }) {
  const newBtn = h("button", { class: "btn primary small", disabled: !!bot.unavailable }, "新建任务");
  newBtn.onclick = () => {
    const targetKey = bot.sharedConvKey && bot.isOwner ? bot.sharedConvKey : bot.defaultConvKey;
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

  const rows = (tasks ?? []).map((t) => {
    const last = t.runs?.[0];
    const st = last?.status;
    return h(
      "div",
      { class: "bot-list-item" },
      h(
        "div",
        { class: "bot-row" },
        h("strong", { class: "grow", style: { fontSize: "13px" } }, t.title),
        h("span", { class: `bot-status-pill${st === "notified" ? " ok" : st === "error" ? " bad" : st === "running" ? " run" : ""}` }, t.enabled ? (TASK_STATUS_LABEL[st] ?? "等待运行") : "已暂停"),
      ),
      h("small", { class: "bot-muted" }, t.enabled && t.nextRunAt ? `下次：${new Date(t.nextRunAt).toLocaleString()}` : "已暂停"),
      last?.preview ? h("small", { class: "bot-text" }, last.preview) : null,
      h(
        "div",
        { class: "bot-row" },
        h("button", { class: "btn small", onclick: () => void runTaskById(t.id) }, "立即运行"),
        h("button", { class: "btn small", onclick: () => void editTaskById(t.id) }, "编辑"),
      ),
    );
  });

  fill(
    ui.botDrawerBody,
    h(
      "section",
      { class: "bot-card" },
      h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, `归口任务（${rows.length}）`), newBtn),
      rows.length ? h("div", { class: "bot-stack" }, ...rows) : h("small", {}, "还没有交给这个 Bot 的定时任务。也可以直接在对话里对它说「每天早上 9 点帮我检查……」。"),
    ),
  );
}

// ---------- Tab 3: 通用事件监听（Triggers & 收件箱） ----------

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
      h("p", { class: "bot-text", style: { margin: "0" } }, "服务端只保存密钥哈希，关闭后无法再次查看明文（可随时轮换新密钥）。"),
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
    h("option", { value: "analyze_and_notify" }, "AI 分析后推送（派生隔离会话，权限封顶 ask）"),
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
  const headersIn = h("textarea", { rows: 2, placeholder: "可选自定义请求头，每行一条，如：\nAuthorization: Bearer xxx" });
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
  const matchValField = h("label", { class: "bot-field" }, h("span", {}, "匹配值"), matchValIn);
  const syncMatchVal = () => {
    matchValField.hidden = matchOpSel.value !== "equals" && matchOpSel.value !== "not_equals";
  };
  matchOpSel.onchange = syncMatchVal;
  syncMatchVal();

  const cooldownIn = h("input", { type: "number", min: "0", max: "86400", value: "60" });
  const onlyFailCb = h("input", { type: "checkbox", checked: true });
  const analysisIn = h("textarea", { rows: 2, placeholder: "可选：AI 分析时的关注重点和输出格式" });
  const analysisField = h("label", { class: "bot-field" }, h("span", {}, "AI 分析补充说明（可选）"), analysisIn);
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
        h("label", { class: "bot-field" }, h("span", {}, "Zero-LLM 匹配规则（默认读取 JSON 的 status / eventId / message）"), matchOpSel),
        matchValField,
        h("label", { class: "bot-field" }, h("span", {}, "冷却时间（秒，防重复告警风暴）"), cooldownIn),
      );
    } else if (kindSel.value === "http_poll") {
      fill(
        extraBox,
        h("label", { class: "bot-field" }, h("span", {}, "轮询 URL"), urlIn),
        h("label", { class: "bot-field" }, h("span", {}, "轮询间隔（分钟，最小 5）"), intervalIn),
        h("label", { class: "bot-field" }, h("span", {}, "JSON 游标路径（可选，空则对比正文 Hash / ETag）"), cursorIn),
        h("label", { class: "bot-field" }, h("span", {}, "自定义请求头（可选，敏感头保存后自动脱敏）"), headersIn),
        isAdminUser ? h("label", { class: "bot-check" }, allowPrivateCb, h("span", {}, "允许轮询局域网/内网地址（管理员）")) : null,
      );
    } else {
      fill(extraBox, h("label", { class: "bot-check" }, onlyFailCb, h("span", {}, "仅在数据库备份失败时触发")));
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
        },
      },
      label,
    );
    presetChips.push(chip);
    return chip;
  };
  const triggerPresets = h(
    "div",
    { class: "bot-field" },
    h("span", {}, "常见监听预设"),
    h(
      "div",
      { class: "bot-presets" },
      makePreset("💾 备份失败告警", () => {
        nameIn.value = "外部备份失败告警";
        kindSel.value = "webhook";
        modeSel.value = "analyze_and_notify";
        sevSel.value = "urgent";
        matchOpSel.value = "equals";
        matchValIn.value = "failed";
        cooldownIn.value = "300";
      }),
      makePreset("🚀 GitHub Release", () => {
        nameIn.value = "GitHub 新版本追踪";
        kindSel.value = "http_poll";
        modeSel.value = "analyze_and_notify";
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
      h("label", { class: "bot-field" }, h("span", {}, "名称"), nameIn),
      h("label", { class: "bot-field" }, h("span", {}, "事件来源"), kindSel),
      h("label", { class: "bot-field" }, h("span", {}, "响应方式"), modeSel),
      h("label", { class: "bot-field" }, h("span", {}, "提醒级别"), sevSel),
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

function renderTriggersTab({ bot, triggers, events, isAdmin: isAdminUser }) {
  const addBtn = bot.isOwner
    ? h("button", { class: "btn primary small", onclick: () => openCreateTriggerModal(bot, isAdminUser) }, "添加监听")
    : null;

  const KIND_LABEL = { webhook: "Webhook", http_poll: "HTTP 轮询", internal: "内部事件", heartbeat: "巡检" };
  const MODE_LABEL = { record_only: "仅记录", notify_direct: "0-Token 直推", analyze_and_notify: "AI 分析推送" };

  const trgRows = (triggers ?? []).map((t) =>
    h(
      "div",
      { class: "bot-list-item" },
      h(
        "div",
        { class: "bot-row" },
        h("strong", { class: "grow", style: { fontSize: "13px" } }, t.name),
        h("span", { class: `bot-status-pill${t.enabled ? " ok" : ""}` }, t.enabled ? "启用" : "停用"),
      ),
      h("small", { class: "bot-muted" }, `${KIND_LABEL[t.kind] ?? t.kind} · ${MODE_LABEL[t.mode] ?? t.mode}${t.severity === "urgent" ? " · 紧急" : ""}`),
      t.kind === "http_poll" && t.config?.url ? h("small", { class: "bot-muted", style: { wordBreak: "break-all" } }, `${t.config.url}${t.config.headers && Object.keys(t.config.headers).length ? ` · 请求头：${Object.keys(t.config.headers).join(", ")}` : ""}`) : null,
      t.lastSeenAt ? h("small", { class: "bot-muted" }, `最近检查/上报：${relTime(t.lastSeenAt)}${t.cursorState?.lastError ? ` · ⚠️ ${t.cursorState.lastError}` : ""}`) : null,
      bot.isOwner
        ? h(
            "div",
            { class: "bot-row" },
            h("button", {
              class: "btn small",
              onclick: async () => {
                await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers/${encodeURIComponent(t.id)}`, { method: "PATCH", body: { enabled: !t.enabled } });
                void loadDetail(bot.id);
              },
            }, t.enabled ? "暂停" : "启用"),
            h("button", {
              class: "btn small",
              onclick: async () => {
                try {
                  const r = await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers/${encodeURIComponent(t.id)}/test`, { method: "POST" });
                  toast(r.accepted || r.changed ? "已触发测试事件" : `未触发（${r.reason || r.error || "无变化"}）`);
                  void loadDetail(bot.id);
                } catch (err) { toast(err.message); }
              },
            }, "试运行"),
            t.kind === "webhook"
              ? h("button", {
                  class: "btn small",
                  onclick: async () => {
                    const r = await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers/${encodeURIComponent(t.id)}/rotate`, { method: "POST" });
                    showWebhookSecretModal(r.trigger, r.secret);
                  },
                }, "轮换密钥")
              : null,
            h("button", {
              class: "btn danger small",
              onclick: async () => {
                if (!await confirmDialog({ title: `删除监听「${t.name}」？`, message: "会同时吊销密钥并清除该监听的事件记录。", confirmText: "删除", danger: true })) return;
                await api(`/api/bots/${encodeURIComponent(bot.id)}/triggers/${encodeURIComponent(t.id)}`, { method: "DELETE" });
                void loadDetail(bot.id);
              },
            }, "删除"),
          )
        : null,
    ),
  );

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
        { class: "bot-row" },
        h("span", { class: "grow bot-text", style: { fontWeight: "500" } }, e.summary),
        h("span", { class: `bot-status-pill${e.status === "notified" ? " ok" : e.status === "failed" ? " bad" : e.status === "analyzing" ? " run" : ""}` }, EVENT_STATUS_LABEL[e.status] ?? e.status),
      ),
      h("small", { class: "bot-muted" }, `${relTime(e.createdAt)} · ${e.dedupKey}${e.deliveryState?.error ? ` · ${e.deliveryState.error}` : ""}`),
      e.analysisConvKey || e.status === "failed" || e.status === "cancelled"
        ? h(
            "div",
            { class: "bot-row" },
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
      { class: "bot-card" },
      h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, `事件监听（${trgRows.length}）`), addBtn),
      trgRows.length ? h("div", { class: "bot-stack" }, ...trgRows) : h("small", {}, "添加 Webhook、HTTP 轮询或内部备份监听，先经 Zero-LLM 预检去重，仅必要时唤醒 AI。"),
    ),
    h(
      "section",
      { class: "bot-card" },
      h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, `事件收件箱（最近 ${evtRows.length} 条）`)),
      evtRows.length ? h("div", { class: "bot-stack" }, ...evtRows) : h("small", {}, "暂无捕获到的事件。"),
    ),
  );
}

// ---------- Tab 4: Bot 专属记忆与个人通知策略 ----------

function renderMemoryTab({ bot, memories, pushOptions: opts, boundFeishuBots, weixinBinding, isAdmin: isAdminUser }) {
  // 通知策略（共享 Bot 下每个成员单独保存自己的偏好）
  const policy = bot.notifyPolicy ?? { channels: ["web"], quietHours: { enabled: false, start: "23:00", end: "08:00" }, fallback: true };
  const selected = new Set(policy.channels ?? ["web"]);
  const chWeb = h("input", { type: "checkbox", checked: selected.has("web") });
  const chFeishu = h("input", { type: "checkbox", checked: selected.has("feishu"), disabled: !(opts?.feishu?.length) });
  const chWeixin = h("input", { type: "checkbox", checked: selected.has("weixin"), disabled: !opts?.weixin });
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
    { class: "bot-row", hidden: !qEnabled.checked },
    h("label", { class: "bot-field grow" }, h("span", {}, "开始"), qStart),
    h("label", { class: "bot-field grow" }, h("span", {}, "结束"), qEnd),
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

  // Bot 专属/共享记忆管理
  const memInput = h("input", { type: "text", maxlength: "200", placeholder: bot.isShared ? "添加共享记忆（回车直接保存，勿写个人隐私）…" : "添加仅属于此 Bot 的记忆（回车直接保存）…" });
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
        { class: "bot-row" },
        h("span", { class: "grow bot-text" }, m.text),
        !bot.isShared || bot.isOwner
          ? h("button", {
              class: "btn ghost small",
              onclick: async () => {
                await api(`/api/bots/${encodeURIComponent(bot.id)}/memories/${encodeURIComponent(m.id)}`, { method: "DELETE" });
                void loadDetail(bot.id);
              },
            }, "删除")
          : null,
      ),
    ),
  );

  const wx = weixinBinding ?? { linked: false, bound: false };
  let wxDesc;
  let wxBtn;
  if (!wx.linked) {
    wxDesc = "先连接你的微信 ClawBot，即可将其绑定到此 Bot 对话（或在微信里发送 /bot 随时切换）。";
    wxBtn = h("button", { class: "btn small", onclick: () => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "weixin" })) }, "前往设置 → 扫码连接微信");
  } else if (wx.bound) {
    wxDesc = "你的微信 ClawBot 已绑定到此 Bot，发消息即可直接对话；发 /bot 可切换其他 Bot，发 /detach 可退回普通微信对话。";
    wxBtn = h("button", { class: "btn small" }, "解除微信绑定");
    wxBtn.onclick = async () => {
      wxBtn.disabled = true;
      try {
        const res = await api("/api/account/weixin", { method: "PATCH", body: { botId: null } });
        toast(res.message || "已解除微信绑定");
        await loadDetail(bot.id);
      } catch (err) {
        toast(err.message);
        wxBtn.disabled = false;
      }
    };
  } else {
    wxDesc = wx.boundBotId
      ? `你的微信 ClawBot 当前绑定在「${wx.boundBotName ?? wx.boundBotId}」。可一键切换到此 Bot，或在微信发 /bot 切换。`
      : "你的微信 ClawBot 当前使用普通微信对话。可一键绑定到此 Bot，或在微信发 /bot 切换。";
    wxBtn = h("button", { class: "btn primary small", disabled: !!bot.unavailable }, "绑定到我的微信 ClawBot");
    wxBtn.onclick = async () => {
      wxBtn.disabled = true;
      try {
        const res = await api("/api/account/weixin", { method: "PATCH", body: { botId: bot.id, convKey: bot.defaultConvKey } });
        toast(res.message || "已绑定到微信 ClawBot");
        await loadDetail(bot.id);
      } catch (err) {
        toast(err.message);
        wxBtn.disabled = !!bot.unavailable;
      }
    };
  }

  fill(
    ui.botDrawerBody,
    h(
      "section",
      { class: "bot-card" },
      h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, "我的通知与安静时段")),
      h("div", { class: "bot-row" },
        h("label", { class: "bot-check" }, chWeb, h("span", {}, "Web / 桌面")),
        h("label", { class: "bot-check" }, chFeishu, h("span", {}, "飞书")),
        h("label", { class: "bot-check" }, chWeixin, h("span", {}, "微信")),
      ),
      opts?.feishu?.length > 1 ? h("label", { class: "bot-field" }, h("span", {}, "飞书机器人"), feishuSel) : null,
      h("label", { class: "bot-check" }, qEnabled, h("span", {}, "开启安静时段（仅紧急事件穿透）")),
      quietRow,
      h("label", { class: "bot-check" }, fallbackCb, h("span", {}, "渠道失败自动降级（如微信 24h 过期时改推 Web / 飞书）")),
      h("div", { class: "bot-row" }, saveNotify),
      !(opts?.feishu?.length) || !opts?.weixin
        ? h(
            "div",
            { class: "bot-row" },
            h("small", { class: "grow" }, "飞书或微信未绑定前无法勾选。"),
            !(opts?.feishu?.length)
              ? h("button", { class: "btn ghost small", onclick: () => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "bindings" })) }, "绑定飞书")
              : null,
            !opts?.weixin
              ? h("button", { class: "btn ghost small", onclick: () => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "weixin" })) }, "绑定微信")
              : null,
          )
        : null,
    ),
    h(
      "section",
      { class: "bot-card" },
      h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, "聊天渠道接入")),
      h("div", { class: "bot-stack" },
        h("strong", { style: { fontSize: "12.5px" } }, "飞书 1:1 专属接入"),
        (boundFeishuBots ?? []).length
          ? h("small", {}, `已绑定专属飞书机器人：${boundFeishuBots.map((b) => `${b.name}${b.enabled ? "" : "（已停用）"}`).join("、")}。打开对应飞书机器人私聊即可直接对话。`)
          : h("small", {}, "在已绑定账号的飞书私聊发送 /bot 可随时切换到此 Bot；也可由管理员配置 1:1 专属飞书机器人。"),
        isAdminUser
          ? h("div", { class: "bot-row" }, h("button", { class: "btn small", onclick: () => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "feishu" })) }, "前往设置 → 飞书配置"))
          : null,
      ),
      h("div", { class: "bot-divider" }),
      h("div", { class: "bot-stack" },
        h(
          "div",
          { class: "bot-row" },
          h("strong", { class: "grow", style: { fontSize: "12.5px" } }, "微信 ClawBot 接入"),
          wx.bound ? h("span", { class: "bot-status-pill ok" }, "已绑定") : null,
        ),
        h("small", {}, wxDesc),
        h("div", { class: "bot-row" }, wxBtn),
      ),
    ),
    h(
      "section",
      { class: "bot-card" },
      h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, `${bot.isShared ? "Bot 共享记忆" : "Bot 专属记忆"}（${memRows.length}）`)),
      h("small", {}, bot.isShared ? "共享对话只加载这里的共享记忆，绝不会泄露任何成员的个人隐私记忆。" : "与普通项目会话隔离，只在本 Bot 聊天时注入和检索。"),
      h("div", { class: "bot-row" }, h("div", { class: "bot-field grow" }, memInput), memAdd),
      memRows.length ? h("div", { class: "bot-stack" }, ...memRows) : h("small", {}, "暂无条目。"),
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
        { class: "bot-row" },
        h("strong", { class: "grow", style: { fontSize: "13px" } }, m.name),
        h("span", { class: `bot-status-pill${m.role === "owner" ? " run" : ""}` }, m.role === "owner" ? "所有者" : "共享成员"),
        bot.isOwner && m.role !== "owner"
          ? h("button", {
              class: "btn danger small",
              onclick: async () => {
                if (!await confirmDialog({ title: `移除成员「${m.name}」？`, message: "对方将立即失去该 Bot 共享对话与状态本的访问权限。", confirmText: "移除", danger: true })) return;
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
                if (!await confirmDialog({ title: `退出共享 Bot「${bot.name}」？`, message: "退出后不再看到该 Bot 的共享对话与事件通知。", confirmText: "退出", danger: true })) return;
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
  if (bot.isOwner) {
    if ((shareableUsers ?? []).length) {
      const sel = h("select", {}, shareableUsers.map((u) => h("option", { value: u.id }, `${u.name}（${u.role === "admin" ? "管理员" : "成员"}）`)));
      const add = h("button", { class: "btn primary small" }, "邀请共享");
      add.onclick = async () => {
        add.disabled = true;
        try {
          await api(`/api/bots/${encodeURIComponent(bot.id)}/members`, { method: "POST", body: { userId: sel.value } });
          toast("已添加到共享 Bot，共享对话已就绪");
          await reloadPersonalBots();
          await loadDetail(bot.id);
        } catch (err) {
          toast(err.message);
          add.disabled = false;
        }
      };
      inviteBox = h("div", { class: "bot-row" }, h("div", { class: "bot-field grow" }, sel), add);
    } else {
      inviteBox = h("small", {}, "站内暂无其他可邀请的活跃账号（可在「设置 → 用户」中新增账号）。");
    }
  }

  fill(
    ui.botDrawerBody,
    h(
      "section",
      { class: "bot-card" },
      h("div", { class: "bot-card-head" }, h("span", { class: "bot-card-title" }, `共享成员（${memberRows.length}）`)),
      h("small", {}, "邀请成员后会自动开启 1 条大家共见的「共享对话」（仅用 Bot 人设、状态本与共享记忆，绝不泄露个人隐私），同时每位成员可单独开启自己的「私聊」并配置独立通知。"),
      inviteBox,
      h("div", { class: "bot-stack" }, ...memberRows),
    ),
  );
}

// 定时任务变动时若 Bot 抽屉正开在任务 Tab，自动刷新
document.addEventListener("aim:tasks", () => {
  if (D.open && D.botId && D.tab === "tasks") void loadDetail(D.botId);
});
