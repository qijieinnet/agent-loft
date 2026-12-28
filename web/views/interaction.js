import { h, icon, isTouch, toast } from "../lib/dom.js";
import { renderMarkdown } from "../lib/markdown.js";
import { desktop, isAdmin, S } from "../state.js";
import { WS } from "../lib/ws.js";
import { convTitle, scheduleSidebar } from "./sidebar.js";
import { addItem, updateItem } from "./messages.js";

// ---------- 交互（授权 / 提问） ----------

const expandedBatchIds = new Set();
const browserNoticeTimers = new Map();
const activeBrowserNotices = new Map();

/** 是否允许合并到「同会话批量授权卡」（高危、隔离设备、自定义标签、非阻塞卡一律独立展示） */
export function isBatchableApproval(ix) {
  const spec = ix?.spec;
  return !!(
    spec &&
    spec.kind === "approval" &&
    !ix.settled &&
    !spec.highRisk &&
    !spec.scopedToolTask &&
    !spec.allowLabel &&
    !spec.denyLabel &&
    !spec.detached
  );
}

/**
 * 将同会话待处理的常规授权按 convKey 合并（保留首次出现顺序）。
 * 每项返回 { kind: "batch", convKey, items } 或 { kind: "single", ix }。
 */
export function groupPendingInteractions(list) {
  const groups = new Map();
  const out = [];
  for (const ix of list) {
    if (isBatchableApproval(ix)) {
      let g = groups.get(ix.convKey);
      if (!g) {
        g = { kind: "batch", convKey: ix.convKey, items: [] };
        groups.set(ix.convKey, g);
        out.push(g);
      }
      g.items.push(ix);
    } else {
      out.push({ kind: "single", ix });
    }
  }
  return out.map((entry) => (entry.kind === "batch" && entry.items.length === 1 ? { kind: "single", ix: entry.items[0] } : entry));
}

export function upsertInteraction(ix) {
  // 只进不退：本地已经知道它处理完了，晚到的旧快照（还写着待处理）不能把它复活
  const known = S.pending.get(ix.id);
  if (known?.settled && !ix.settled) return;
  S.pending.set(ix.id, ix);
  if (ix.settled) {
    expandedBatchIds.delete(ix.id);
    clearBrowserNoticeIfEmpty(ix.convKey);
    setTimeout(() => S.pending.get(ix.id)?.settled && S.pending.delete(ix.id), 60000);
  }
  scheduleSidebar();
  if (ix.convKey !== S.current) {
    if (ix.spec.kind === "question" && !ix.settled && document.visibilityState === "visible") {
      const c = S.convs.get(ix.convKey);
      toast(`「${convTitle(c)}」在等你处理：${ix.spec.title}`, 4000);
    }
    return;
  }
  const existing = S.items.find((i) => i.type === "ix" && i.id === ix.id);
  if (existing) {
    existing.ix = ix;
    updateItem(existing);
    return;
  }
  if (ix.settled) return;
  insertCard(ix);
  notifyIfHidden(ix);
}

/** 把卡片放进对话：插在这一轮中间的话，之前的输出先封口，之后的输出接在卡片下面，顺序才对 */
export function insertCard(ix) {
  if (S.items.some((i) => i.type === "ix" && i.id === ix.id)) return;
  if (S.turnAi && !S.turnAi.done) {
    S.turnAi.done = true;
    S.turnAi.segment = true;
    updateItem(S.turnAi);
    S.turnAi = null;
  }
  addItem({ type: "ix", id: ix.id, ix });
}

/** 已处理：「已回答 · 已在 Web 处理」。从会话记录里还原的不知道是谁处理的，只写结果 */
const settledText = (s, spec) => {
  // 换过按钮文字的卡（批准方案）按按钮上的说法回显
  const custom = s.settlement === "allow-once" ? spec?.allowLabel : s.settlement === "deny" ? spec?.denyLabel : undefined;
  return [custom ? `已选「${custom}」` : (SETTLE_LABEL[s.settlement] ?? s.settlement), s.by].filter(Boolean).join(" · ");
};

function clearBrowserNoticeIfEmpty(convKey) {
  const hasMore = [...S.pending.values()].some((p) => !p.settled && p.convKey === convKey && p.spec?.kind === "approval");
  if (hasMore) return;
  const timer = browserNoticeTimers.get(convKey);
  if (timer) {
    clearTimeout(timer);
    browserNoticeTimers.delete(convKey);
  }
  const tag = `ix-approval:${convKey}`;
  const live = activeBrowserNotices.get(tag);
  if (live) {
    activeBrowserNotices.delete(tag);
    try { live.close(); } catch {}
  }
}

function notifyIfHidden(ix) {
  // 桌面端由服务端的 notice 统一弹，这里再弹就重复了
  if (desktop || document.visibilityState === "visible" || !("Notification" in window)) return;
  if (Notification.permission !== "granted") return;
  if (ix.spec.kind !== "approval") {
    try {
      new Notification("Agent Loft 需要你处理", { body: ix.spec.title, tag: ix.id });
    } catch {
      // 某些浏览器只允许在 SW 里发
    }
    return;
  }
  const convKey = ix.convKey;
  const prev = browserNoticeTimers.get(convKey);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    browserNoticeTimers.delete(convKey);
    if (document.visibilityState === "visible") return;
    const pending = [...S.pending.values()].filter((p) => !p.settled && p.convKey === convKey && p.spec?.kind === "approval");
    if (!pending.length) return;
    const tag = `ix-approval:${convKey}`;
    const title = pending.length > 1 ? `Agent Loft · ${pending.length} 项待授权` : "Agent Loft 需要你处理";
    const body = pending.length > 1 ? `${pending[0].spec.title} 等 ${pending.length} 项操作` : pending[0].spec.title;
    try {
      const note = new Notification(title, { body, tag });
      activeBrowserNotices.set(tag, note);
      note.onclose = () => activeBrowserNotices.get(tag) === note && activeBrowserNotices.delete(tag);
    } catch {
      // 某些浏览器只允许在 SW 里发
    }
  }, 300);
  browserNoticeTimers.set(convKey, timer);
}

async function ixOp(id, op, extra = {}) {
  try {
    await WS.request({ t: "ix", id, op, ...extra });
  } catch (err) {
    toast(err.message);
  }
}

export async function ixBatchOp(ids, decision) {
  try {
    await WS.request({ t: "ix", op: "decide-batch", ids, decision });
  } catch (err) {
    toast(err.message);
  }
}

const SETTLE_LABEL = {
  "allow-once": "已允许（本次）",
  "allow-always": "已允许（总是）",
  "allow-session": "已允许（本会话全部放行）",
  "allow-task": "已允许（本次任务）",
  "allow-actor-session": "已允许（仅本人本会话）",
  "allow-tool-session": "已允许（本会话此类操作）",
  deny: "已拒绝",
  timeout: "已超时，按拒绝处理",
  cancelled: "已取消",
  answered: "已回答",
  skipped: "已跳过",
  gone: "已处理",
};

export function renderBatchApproval(items, { ownerLabel, onOp, onBatchOp } = {}) {
  const runOp = onOp ?? ixOp;
  const runBatchOp =
    onBatchOp ??
    (onOp
      ? async (ids, decision) => {
          for (const id of ids) await onOp(id, "decide", { decision });
        }
      : ixBatchOp);
  const ids = items.map((ix) => ix.id);
  const canSession = items.every((ix) => ix.spec.allowSession);
  const canTask = items.every((ix) => ix.spec.allowTask);
  const canActorSession = items.every((ix) => ix.spec.allowActorSession);
  const firstToolKey = items[0]?.spec.toolKey;
  const sameToolKey = !!firstToolKey && items.every((ix) => ix.spec.allowToolSession && ix.spec.toolKey === firstToolKey);

  let card;
  async function decideBatch(decision) {
    const buttons = card.querySelectorAll("button");
    for (const b of buttons) b.disabled = true;
    try {
      await runBatchOp(ids, decision);
    } finally {
      for (const b of buttons) b.disabled = false;
    }
  }
  async function decideOne(ix, decision, rowEl) {
    const buttons = rowEl.querySelectorAll(".ix-batch-item-ops button");
    for (const b of buttons) b.disabled = true;
    try {
      await runOp(ix.id, "decide", { decision });
    } finally {
      for (const b of buttons) b.disabled = false;
    }
  }

  const rows = items.map((ix) => {
    const cleanTitle = (ix.spec.title || "").replace(/^需要授权：/, "");
    const open = expandedBatchIds.has(ix.id);
    const detailEl = h("div", { class: "ix-detail ix-batch-detail", hidden: !open }, open ? renderMarkdown(ix.spec.detail) : null);
    let renderedDetail = open;
    const toggleBtn = h(
      "button",
      {
        type: "button",
        class: "ix-batch-toggle",
        "aria-expanded": String(open),
        onclick() {
          const next = !expandedBatchIds.has(ix.id);
          if (next) {
            expandedBatchIds.add(ix.id);
            if (!renderedDetail) {
              renderedDetail = true;
              detailEl.append(renderMarkdown(ix.spec.detail));
            }
          } else {
            expandedBatchIds.delete(ix.id);
          }
          detailEl.hidden = !next;
          toggleBtn.setAttribute("aria-expanded", String(next));
          rowEl.classList.toggle("is-open", next);
        },
      },
      h("span", { class: "ix-batch-chev", "aria-hidden": "true" }, "›"),
      h("span", { class: "ix-batch-item-title", title: cleanTitle }, cleanTitle),
    );
    const rowEl = h(
      "div",
      { class: `ix-batch-item${open ? " is-open" : ""}`, "data-ix-id": ix.id },
      h(
        "div",
        { class: "ix-batch-row" },
        toggleBtn,
        h(
          "div",
          { class: "ix-batch-item-ops" },
          h(
            "button",
            {
              type: "button",
              class: "ix-batch-mini allow",
              title: "仅允许此项一次",
              "aria-label": `仅允许「${cleanTitle}」一次`,
              onclick: () => decideOne(ix, "allow-once", rowEl),
            },
            icon("check"),
          ),
          h(
            "button",
            {
              type: "button",
              class: "ix-batch-mini deny",
              title: "仅拒绝此项",
              "aria-label": `仅拒绝「${cleanTitle}」`,
              onclick: () => decideOne(ix, "deny", rowEl),
            },
            icon("x"),
          ),
        ),
      ),
      detailEl,
    );
    return rowEl;
  });

  const headText = ownerLabel ? `${ownerLabel} · ${items.length} 项待授权` : `${items.length} 项待授权`;
  card = h(
    "div",
    { class: "ix-card ix-batch", "data-batch-count": String(items.length) },
    h(
      "div",
      { class: "ix-title ix-batch-head" },
      h("span", { class: "ix-title-icon" }, "⚠️"),
      h("span", { class: "ix-title-text" }, headText),
    ),
    h("div", { class: "ix-batch-list" }, ...rows),
    h(
      "div",
      { class: "ix-buttons" },
      canSession
        ? h("button", { type: "button", class: "btn primary", onclick: () => decideBatch("allow-session") }, "本会话全部允许")
        : null,
      sameToolKey
        ? h(
            "button",
            {
              type: "button",
              class: "btn",
              title: `仅本会话放行「${items[0].spec.toolLabel ?? firstToolKey}」同类操作`,
              onclick: () => decideBatch("allow-tool-session"),
            },
            "本会话允许此类",
          )
        : null,
      h(
        "button",
        {
          type: "button",
          class: canSession ? "btn" : "btn primary",
          onclick: () => decideBatch("allow-once"),
        },
        `全部允许一次 (${items.length})`,
      ),
      canTask
        ? h(
            "button",
            {
              type: "button",
              class: "btn",
              title: "仅放行当前任务的常规操作，任务结束即失效",
              onclick: () => decideBatch("allow-task"),
            },
            "本次任务全部允许",
          )
        : null,
      canActorSession
        ? h(
            "button",
            {
              type: "button",
              class: "btn",
              title: "仅放行你在此 Bot 当前会话中发起的常规操作",
              onclick: () => decideBatch("allow-actor-session"),
            },
            "我的本会话全部允许",
          )
        : null,
      h("button", { type: "button", class: "btn danger", onclick: () => decideBatch("deny") }, "全部拒绝"),
    ),
  );
  return card;
}

export function renderInteraction(item, { onOp } = {}) {
  const runOp = onOp ?? ixOp;
  const ix = item.ix;
  const spec = ix.spec;
  const settled = ix.settled;
  if (spec.kind === "approval") {
    // 等结算广播期间只锁住这一张卡，发送失败后仍可重试。
    async function decide(decision) {
      const buttons = card.querySelectorAll(".ix-buttons button");
      for (const button of buttons) button.disabled = true;
      await runOp(ix.id, "decide", { decision });
      for (const button of buttons) button.disabled = false;
    }
    const scoped = spec.scopedToolTask && (spec.allowTask || (spec.allowToolSession && spec.toolKey));
    const once = h("button", {
      class: spec.allowSession || scoped ? "btn" : "btn primary",
      onclick: () => decide("allow-once"),
    }, spec.allowLabel ?? "允许一次");
    const card = h(
      "div",
      { class: `ix-card${settled ? " settled" : ""}${spec.highRisk ? " high-risk" : ""}` },
      h(
        "div",
        { class: "ix-title" },
        settled ? null : h("span", { class: "ix-title-icon" }, spec.allowLabel ? "📋" : "⚠️"),
        h(
          "span",
          { class: "ix-title-text" },
          spec.title,
          spec.highRisk && spec.riskLabel ? h("span", { class: "ix-risk-tag" }, spec.riskLabel) : null,
        ),
      ),
      h("div", { class: "ix-detail" }, renderMarkdown(spec.detail)),
      settled
        ? h("div", { class: "ix-meta" }, settledText(settled, spec))
        : h(
            "div",
            { class: scoped ? "ix-buttons device-approval" : "ix-buttons" },
            spec.allowSession
              ? h("button", { class: "btn primary", onclick: () => decide("allow-session") }, "本会话全部允许")
              : null,
            spec.allowToolSession && spec.toolKey
              ? h(
                  "button",
                  {
                    class: scoped ? "btn primary ix-scoped" : "btn",
                    title: `仅本会话放行「${spec.toolLabel ?? spec.toolKey}」同类操作，可随时在输入框上方收回`,
                    onclick: () => decide("allow-tool-session"),
                  },
                  spec.scopedToolTask ? `本会话允许「${spec.toolLabel ?? spec.toolKey}」` : "本会话允许此类",
                )
              : null,
            scoped ? null : once,
            spec.allowTask
              ? h(
                  "button",
                  {
                    class: scoped ? "btn primary ix-scoped" : "btn",
                    title: spec.scopedToolTask && (spec.toolLabel ?? spec.toolKey)
                      ? `仅放行当前任务的「${spec.toolLabel ?? spec.toolKey}」操作，任务结束即失效`
                      : "仅放行当前任务的常规操作，任务结束即失效",
                    onclick: () => decide("allow-task"),
                  },
                  spec.scopedToolTask && (spec.toolLabel ?? spec.toolKey) ? `本次任务允许「${spec.toolLabel ?? spec.toolKey}」` : "本次任务全部允许",
                )
              : null,
            scoped ? once : null,
            spec.allowActorSession
              ? h("button", { class: "btn", title: "仅放行你在此 Bot 当前会话中发起的常规操作", onclick: () => decide("allow-actor-session") }, "我的本会话全部允许")
              : null,
            // 会落盘、对所有人生效的「总是允许」只给管理员
            spec.alwaysLabel && (!spec.alwaysGlobal || isAdmin())
              ? h("button", { class: "btn", onclick: () => decide("allow-always") }, spec.alwaysLabel)
              : null,
            h("button", { class: `btn${spec.denyLabel ? "" : " danger"}`, onclick: () => decide("deny") }, spec.denyLabel ?? "拒绝"),
          ),
    );
    return card;
  }
  // 提问：选项是一排按钮，第一个（Claude 会把推荐的放第一个）是黑色主按钮，⌘↵ 直接选它
  const needsSubmit = spec.questions.some((q) => q.multiSelect);
  const shortcut = settled ? null : primaryAction(ix);
  return h(
    "div",
    { class: `ix-card ask${settled ? " settled" : ""}` },
    settled
      ? null
      : h("button", { class: "icon-btn ix-close", title: "跳过，让 Claude 按它的判断继续", onclick: () => runOp(ix.id, "skip") }, icon("x")),
    spec.questions.map((q, qi) => {
      const picked = ix.selections[qi] ?? [];
      const free = ix.freeText?.[qi];
      // 单选还没答：第一个是主按钮；答过了就只有选中的那个是黑的
      const lead = !settled && !q.multiSelect && picked.length === 0 && !free ? 0 : -1;
      return h(
        "div",
        { class: "ix-q" },
        q.header ? h("div", { class: "q-header" }, q.header) : null,
        h("div", { class: "q-text" }, q.question, q.multiSelect ? h("span", { class: "q-hint" }, "（可多选）") : null),
        h(
          "div",
          // 带说明的选项竖着排，一行一个，说明才放得下
          { class: `q-opts${q.options.some((o) => o.description) ? " stack" : ""}` },
          q.options.map((opt, oi) => {
            const on = picked.includes(oi);
            return h(
              "button",
              {
                class: `opt${on ? " on" : oi === lead ? " primary" : ""}`,
                disabled: !!settled,
                onclick: () => runOp(ix.id, "select", { q: qi, o: oi, v: q.multiSelect ? !on : true }),
              },
              h("span", { class: "opt-label" }, q.multiSelect && on ? "✓ " : "", opt.label, shortcut?.q === qi && shortcut.o === oi ? kbdHint() : null),
              opt.description ? h("small", {}, opt.description) : null,
            );
          }),
        ),
        free ? h("div", { class: "ix-meta" }, `→ ${free}`) : null,
      );
    }),
    settled
      ? h("div", { class: "ix-meta" }, settledText(settled))
      : h(
          "div",
          { class: "ix-buttons" },
          needsSubmit ? h("button", { class: "opt primary", onclick: () => runOp(ix.id, "submit") }, h("span", { class: "opt-label" }, "提交", shortcut?.submit ? kbdHint() : null)) : null,
          h("span", { class: "ix-meta" }, "都不合适？直接在下面输入框里回答"),
        ),
  );
}

// ---------- ⌘↵ / Ctrl+↵：选主按钮 ----------

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

function kbdHint() {
  if (isTouch) return null;
  return h("span", { class: "kbd-hint" }, h("kbd", {}, isMac ? "⌘" : "Ctrl"), h("kbd", {}, "↵"));
}

/** 这张卡按 ⌘↵ 做什么：有多选就是提交，否则选第一个还没答的问题的第一个选项 */
function primaryAction(ix) {
  const qs = ix.spec.questions;
  if (qs.some((q) => q.multiSelect)) return { submit: true };
  const qi = qs.findIndex((_, i) => !(ix.selections[i]?.length) && !ix.freeText?.[i]);
  return qi < 0 ? null : { q: qi, o: 0 };
}

document.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.isComposing) return;
    // 正在输入框里打字：那是要发消息（直接在输入框里回答也算作答），不抢
    const el = document.activeElement;
    if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable) && el.value?.trim()) return;
    // 当前对话里最新的一张没处理的提问卡
    const item = S.items.findLast((i) => i.type === "ix" && i.ix.spec.kind === "question" && !i.ix.settled);
    const act = item && primaryAction(item.ix);
    if (!act) return;
    e.preventDefault();
    e.stopPropagation();
    if (act.submit) void ixOp(item.ix.id, "submit");
    else void ixOp(item.ix.id, "select", { q: act.q, o: act.o, v: true });
  },
  true,
);
