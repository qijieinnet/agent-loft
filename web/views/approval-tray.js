import { h, icon } from "../lib/dom.js";
import { S } from "../state.js";
import { renderInteraction } from "./interaction.js";

/** 只在本页记住收起状态。请求内容、是否已处理始终以 S.pending（或融合审批源）为准。 */
export function createApprovalTray(sourceOf, open, { federated } = {}) {
  const entries = new Map();
  const folded = new Set();
  const list = h("div", { class: "approval-list", id: "approval-list" });
  const count = h("span", { class: "approval-count", "aria-live": "polite" });
  const action = h("span", { class: "approval-action" });
  const toggle = h("button", {
    class: "approval-toggle", "aria-controls": list.id,
    onclick() {
      for (const id of entries.keys()) {
        if (list.hidden) folded.delete(id);
        else folded.add(id);
      }
      update();
      list.scrollTop = 0;
    },
  }, icon("shield"), "待授权", count, action, icon("down"));
  const el = h("section", { class: "approval-tray", "aria-label": "其他会话的授权", hidden: true }, toggle, list);

  function update() {
    el.hidden = !entries.size;
    if (el.hidden) return;
    let expanded = false;
    for (const [id, entry] of entries) {
      const collapsed = folded.has(id);
      if (!collapsed) expanded = true;
      entry.card.hidden = collapsed;
      entry.fold.setAttribute("aria-expanded", String(!collapsed));
      entry.fold.title = collapsed ? "展开此授权" : "收起此授权";
    }
    list.hidden = !expanded;
    toggle.setAttribute("aria-expanded", String(expanded));
    const verb = entries.size > 1 ? "全部收起" : "收起";
    action.textContent = expanded ? verb : "";
    toggle.title = expanded ? verb : "展开待授权请求";
    if (count.textContent !== String(entries.size)) count.textContent = String(entries.size);
  }

  function createEntry(uid, ix, { server, onOpen, onOp } = {}) {
    const srvTag = server
      ? h("span", { class: "approval-srv-tag", title: server.name }, server.icon ? `${server.icon} ${server.name}` : server.name)
      : null;
    const title = h("span", { class: "approval-name" });
    const source = h("button", { class: "approval-source", onclick: () => (onOpen ? onOpen() : open(ix.convKey)) }, icon("chat"), srvTag, title, icon("back"));
    const fold = h("button", {
      class: "approval-fold",
      onclick() {
        if (!folded.delete(uid)) folded.add(uid);
        update();
        if (list.hidden) toggle.focus({ preventScroll: true });
      },
    }, h("span", { class: "approval-summary" }, ix.spec.title), icon("down"));
    const card = renderInteraction({ ix }, onOp ? { onOp } : {});
    const row = h("article", { class: "approval-item" }, h("div", { class: "approval-head" }, source, fold), card);
    // 正在操作时保持原按钮位置，避免新请求挤到指针下面。
    if (list.matches(":hover, :focus-within")) list.append(row);
    else list.prepend(row);
    return { row, card, title, source, fold };
  }

  function sync() {
    const visible = new Set();
    const activeIds = new Set();
    let changed = false;

    if (federated?.active()) {
      for (const item of federated.list()) {
        const { uid, server, ix } = item;
        activeIds.add(uid);
        const name = federated.sourceOf(item);
        if (name === null) {
          folded.add(uid);
          continue;
        }
        visible.add(uid);
        if (!entries.has(uid)) {
          entries.set(uid, createEntry(uid, ix, {
            server,
            onOpen: () => federated.open(server, ix.convKey),
            onOp: federated.onOp ? (id, op, extra) => federated.onOp(server, id, op, extra) : undefined,
          }));
          changed = true;
        }
        const entry = entries.get(uid);
        if (entry.title.textContent !== name) {
          entry.title.textContent = name;
          entry.source.title = `打开「${server.name} · ${name}」`;
        }
      }
    } else {
      // 按请求 ID 复用节点，同一会话可以同时有多张卡。保留详情滚动、焦点和提交中的按钮。
      for (const ix of S.pending.values()) {
        if (ix.settled || ix.spec?.kind !== "approval") continue;
        activeIds.add(ix.id);
        const name = sourceOf(ix.convKey);
        if (name === null) {
          // 已经在原会话看过，切走时若还没处理，只恢复折叠入口。
          folded.add(ix.id);
          continue;
        }
        visible.add(ix.id);
        if (!entries.has(ix.id)) {
          entries.set(ix.id, createEntry(ix.id, ix));
          changed = true;
        }
        const entry = entries.get(ix.id);
        if (entry.title.textContent !== name) {
          entry.title.textContent = name;
          entry.source.title = `打开「${name}」`;
        }
      }
    }

    for (const [id, entry] of entries) {
      if (visible.has(id)) continue;
      entry.row.remove();
      entries.delete(id);
      changed = true;
    }
    for (const id of folded) {
      if (!activeIds.has(id)) folded.delete(id);
    }
    if (changed) update();
  }

  return { el, sync };
}
