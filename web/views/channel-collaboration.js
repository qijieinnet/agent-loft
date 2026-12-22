import { h, icon } from "../lib/dom.js";
import { placeChildren } from "./chat-primitives.js";

const labels = { assign: "委托", reply: "核对", transfer: "整单转交" };
const states = { queued: "排队中", waiting: "等待协作", streaming: "处理中", completed: "已完成", error: "执行失败", cancelled: "已停止" };

export function collaborationEntry(m, { onSummaryClick, onToggle } = {}) {
  const { kind, subject, targetName } = m.collaboration;
  const status = h("span", { class: "ch-collab-state" });
  let entry;
  const summary = h("summary", {
    onclick: () => {
      if (entry) entry.pendingUserToggle = true;
      onSummaryClick?.(root, summary);
    },
  },
    h("span", { class: "ch-collab-route" }, m.authorName, " → ", targetName),
    h("span", { class: "ch-collab-kind" }, labels[kind]),
    h("span", { class: "ch-collab-title" }, subject), status, icon("down"));
  const description = h("div", { class: "ch-collab-subject" }, subject);
  const root = h("details", {
    class: "ch-collab",
    "data-msg-id": m.id,
    "data-kind": kind,
    ontoggle: () => {
      const fromUser = !!entry?.pendingUserToggle;
      if (entry) entry.pendingUserToggle = false;
      if (fromUser) {
        entry.userToggled = true;
        onToggle?.(root.open, root, summary, entry);
      }
    },
  }, summary, description);
  entry = { m, kind: "collaboration", root, summary, status, description, monitor: null, userToggled: false, pendingUserToggle: false };
  return entry;
}

function fmtRelativeIdle(ts) {
  if (!ts) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 45) return "刚刚活跃";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前活跃`;
  return `${Math.floor(min / 60)} 小时前活跃`;
}

function renderDelegationMonitor(d, { canControl, onInspect, onSteer, onStop }) {
  const verdictIcon = d.lastCheckin?.verdict === "ok" ? "✓" : d.lastCheckin?.verdict === "steer" ? "↪" : "🛑";
  const verdictTone = d.lastCheckin?.verdict === "ok" ? "ok" : d.lastCheckin?.verdict === "steer" ? "warn" : "danger";
  const metaText = [
    d.totalSteps > 0 ? `已执行 ${d.totalSteps} 步` : "刚启动",
    fmtRelativeIdle(d.lastActivityAt),
  ].filter(Boolean).join(" · ");

  const actions = canControl && !d.stopping
    ? h(
        "div",
        { class: "ch-collab-actions" },
        d.canInspect
          ? h(
              "button",
              {
                type: "button",
                class: "btn small",
                disabled: d.checkinInFlight,
                onclick: (e) => {
                  e.stopPropagation();
                  void onInspect?.(d, e.currentTarget);
                },
              },
              d.checkinInFlight ? "巡检中…" : "让主 Bot 检查",
            )
          : null,
        d.canSteer
          ? h(
              "button",
              {
                type: "button",
                class: "btn small",
                onclick: (e) => {
                  e.stopPropagation();
                  void onSteer?.(d);
                },
              },
              "补充纠偏",
            )
          : null,
        h(
          "button",
          {
            type: "button",
            class: "btn small danger",
            onclick: (e) => {
              e.stopPropagation();
              void onStop?.(d, e.currentTarget);
            },
          },
          "停止",
        ),
      )
    : d.stopping
      ? h("span", { class: "ch-collab-meta" }, "正在停止…")
      : null;

  return h(
    "div",
    { class: `ch-collab-monitor${d.alert ? ` has-alert is-${d.alert.kind}` : ""}` },
    h(
      "div",
      { class: "ch-collab-monitor-top" },
      h("span", { class: "ch-collab-meta" }, metaText),
      actions,
    ),
    d.alert ? h("div", { class: `ch-collab-alert is-${d.alert.kind}`, role: "status" }, `⚠ ${d.alert.message}`) : null,
    d.lastCheckin
      ? h(
          "div",
          { class: `ch-collab-checkin is-${verdictTone}` },
          `${verdictIcon} ${d.lastCheckin.byBotName}巡检：${d.lastCheckin.summary}`,
        )
      : null,
  );
}

/** 同步所有进行中委托卡片的实时遥测、L1 预警、L2 巡检结论与一键介入操作条 */
export function syncDelegationMonitors(views, delegations = [], opts = {}) {
  const byNotice = new Map();
  const byTask = new Map();
  for (const d of delegations ?? []) {
    if (d.noticeMessageId) byNotice.set(d.noticeMessageId, d);
    if (d.taskId) byTask.set(d.taskId, d);
  }
  for (const entry of views.values()) {
    if (entry.kind !== "collaboration") continue;
    const d = byNotice.get(entry.m.id) ?? (entry.m.taskId ? byTask.get(entry.m.taskId) : null) ?? null;
    if (!d) {
      if (entry.monitor) {
        entry.monitor.remove();
        entry.monitor = null;
      }
      entry.root.classList.remove("has-watchdog-alert");
      continue;
    }
    const canControl = !d.actorId || d.actorId === opts.currentUserId;
    const nextEl = renderDelegationMonitor(d, { ...opts, canControl });
    if (entry.monitor) entry.monitor.replaceWith(nextEl);
    else entry.description.after(nextEl);
    entry.monitor = nextEl;
    entry.root.classList.toggle("has-watchdog-alert", !!d.alert);
    // 命中卡死/打转预警时自动展开，让用户直接看到预警与操作按钮
    if (d.alert && !entry.userToggled) entry.root.open = true;
  }
}

// 仅使用服务端标记建立关系。普通 @多人、用户引用、缺少关联信息的旧消息仍按时间顺序显示。
// 翻页或删除消息后重新关联同一批节点，保留流式 Markdown、引用锚点及手动展开状态。
export function syncChannelCollaboration(messages, views, container, patchAi) {
  const notices = [];
  const participants = new Set();
  const nested = new Set();
  for (const m of messages) {
    const entry = views.get(m.id);
    if (entry?.kind === "collaboration") {
      entry.child = null;
      notices.push(entry);
    } else if (entry?.branches || entry?.relation || entry?.transferred) {
      entry.branches = entry.relation = entry.transferred = null;
      participants.add(entry);
    }
  }
  if (!notices.length && !participants.size) return;
  for (const m of messages) {
    const notice = views.get(m.replyToId);
    if (m.authorKind !== "bot" || notice?.kind !== "collaboration" || notice.m.targetBotIds?.[0] !== m.authorId) continue;
    const child = views.get(m.id);
    notice.child = child;
    child.relation = notice.m;
    participants.add(child);
  }

  const byTask = new Map(notices.filter(n => n.m.taskId).map(n => [n.m.taskId, n]));
  for (const notice of notices) {
    const { m, root, child } = notice;
    const { kind, parentMessageId } = m.collaboration;
    const source = views.get(parentMessageId);
    const parent = source?.kind === "ai" && source.m.authorId === m.authorId ? source : null;
    const transfer = kind === "transfer";
    const state = child?.m.status ?? (m.status === "completed" ? "dispatched" : m.status);
    const dependencies = state === "queued" && m.collaboration.dependsOn?.map(id => byTask.get(id))
      .filter(n => n && n.child?.m.status !== "completed").map(n => n.m.collaboration.targetName);
    if (dependencies?.length) notice.status.textContent = "等待" + dependencies.join("、") + "完成";
    else notice.status.textContent = states[state] ?? "已派发";
    if (state !== notice.state) {
      notice.state = state;
      root.dataset.state = state;
    }
    const failed = state === "error" || state === "cancelled";

    // 转交时收起原成员的交接说明，接手者独立作答。委托及互问把答复收进通知。
    if (parent) {
      participants.add(parent);
      if (transfer) {
        // 转交未能启动时保留原答复。子任务内再次转交也不能把原答复从上级分支搬走。
        if ((child || !failed) && (!parent.relation || parent.relation.collaboration.kind === "transfer")) {
          parent.transferred = notice;
          nested.add(parent);
        }
      } else {
        (parent.branches ??= []).push(notice);
        nested.add(notice);
      }
    }
    if (!transfer && child) nested.add(child);
    const content = transfer ? (parent?.transferred === notice ? parent : null) : child;
    placeChildren(root, [notice.summary, notice.description, notice.monitor, content?.root]);
    const autoOpen = !transfer && (failed || !parent || state === "streaming" || parent.m.status !== "completed");
    if (!notice.userToggled && notice.autoOpen !== autoOpen) {
      root.open = autoOpen;
      notice.autoOpen = autoOpen;
    }
  }

  for (const entry of participants) {
    entry.nested = nested.has(entry);
    // 普通新消息到达时，避免重新解析整个群组历史中的 Markdown。
    const layout = [entry.relation?.id, entry.transferred?.m.id,
      ...(entry.branches ?? []).map(b => b.m.id + ":" + b.state)].join("|");
    if (entry.collaborationLayout !== layout) {
      entry.collaborationLayout = layout;
      patchAi(entry);
    }
  }
  const top = messages.map(m => views.get(m.id)).filter(e => e && !nested.has(e));
  placeChildren(container, [container.querySelector(":scope > .history-more"), ...top.map(e => e.root)]);
}

export function collaborationBlock(entry) {
  const { branches, v, m } = entry;
  if (!branches?.length) return null;
  v.group ??= h("div", { class: "ch-collab-group" });
  v.count ??= h("div", { class: "ch-collab-count" });
  const completed = branches.filter(b => b.state === "completed").length;
  v.count.textContent = `协作任务 · ${completed}/${branches.length} 已完成`;
  placeChildren(v.group, [branches.length > 1 && v.count, ...branches.map(b => b.root)]);
  const waiting = branches.filter(b => b.m.collaboration.wait && ["queued", "streaming", "waiting"].includes(b.state));
  v.resume ??= h("div", { class: "ch-collab-resume" });
  const label = ["waiting", "streaming"].includes(m.status) && waiting.length ? `等待${waiting.map(b => b.m.collaboration.targetName).join("、")}回复`
    : m.status === "waiting" ? "等待汇总"
    : m.status === "streaming" && branches.some(b => b.m.collaboration.wait && b.m.collaboration.kind === "assign") ? "正在汇总"
    : m.status === "streaming" ? "继续处理" : m.status === "completed" ? "汇总答复" : "";
  v.resume.textContent = label ? `${m.authorName} · ${label}` : m.authorName;
  return v.group;
}
