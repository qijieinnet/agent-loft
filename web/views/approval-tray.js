import { h, icon } from "../lib/dom.js";
import { S } from "../state.js";
import { isBatchableApproval, renderBatchApproval, renderInteraction } from "./interaction.js";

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

  let totalPendingCount = 0;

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
    const badge = String(totalPendingCount || entries.size);
    if (count.textContent !== badge) count.textContent = badge;
  }

  function buildCard(items, { onOp, onBatchOp } = {}) {
    if (items.length > 1) {
      return renderBatchApproval(items, {
        ...(onOp ? { onOp } : {}),
        ...(onBatchOp ? { onBatchOp } : {}),
      });
    }
    return renderInteraction({ ix: items[0] }, onOp ? { onOp } : {});
  }

  function summaryText(items) {
    return items.length > 1 ? `${items.length} 项待授权` : items[0].spec.title;
  }

  function createEntry(uid, items, { server, onOpen, onOp, onBatchOp } = {}) {
    const srvTag = server
      ? h("span", { class: "approval-srv-tag", title: server.name }, server.icon ? `${server.icon} ${server.name}` : server.name)
      : null;
    const title = h("span", { class: "approval-name" });
    const source = h("button", { class: "approval-source", onclick: () => (onOpen ? onOpen() : open(items[0].convKey)) }, icon("chat"), srvTag, title, icon("back"));
    const summary = h("span", { class: "approval-summary" }, summaryText(items));
    const fold = h("button", {
      class: "approval-fold",
      onclick() {
        if (!folded.delete(uid)) folded.add(uid);
        update();
        if (list.hidden) toggle.focus({ preventScroll: true });
      },
    }, summary, icon("down"));
    const card = buildCard(items, { onOp, onBatchOp });
    const row = h("article", { class: "approval-item" }, h("div", { class: "approval-head" }, source, fold), card);
    // 正在操作时保持原按钮位置，避免新请求挤到指针下面。
    if (list.matches(":hover, :focus-within")) list.append(row);
    else list.prepend(row);
    return {
      row,
      card,
      title,
      source,
      fold,
      summary,
      sig: items.map((x) => x.id).join(","),
      onOp,
      onBatchOp,
    };
  }

  function sync() {
    const visible = new Set();
    const activeIds = new Set();
    let changed = false;
    totalPendingCount = 0;

    // 将同服务器、同会话的常规待授权合并为同一条托盘入口；高危/隔离工具仍保持独立入口
    const grouped = new Map();
    const order = [];
    const addCandidate = (groupKey, item) => {
      let g = grouped.get(groupKey);
      if (!g) {
        g = { uid: groupKey, name: item.name, server: item.server, onOpen: item.onOpen, onOp: item.onOp, onBatchOp: item.onBatchOp, items: [] };
        grouped.set(groupKey, g);
        order.push(g);
      }
      g.items.push(item.ix);
    };

    if (federated?.active()) {
      for (const item of federated.list()) {
        const { uid, server, ix } = item;
        const groupKey = isBatchableApproval(ix) ? `batch:${server.id}:${ix.convKey}` : uid;
        activeIds.add(groupKey);
        const name = federated.sourceOf(item);
        if (name === null) {
          folded.add(groupKey);
          continue;
        }
        addCandidate(groupKey, {
          ix,
          name,
          server,
          onOpen: () => federated.open(server, ix.convKey),
          onOp: federated.onOp ? (id, op, extra) => federated.onOp(server, id, op, extra) : undefined,
          onBatchOp: federated.onBatchOp ? (ids, decision) => federated.onBatchOp(server, ids, decision) : undefined,
        });
      }
    } else {
      for (const ix of S.pending.values()) {
        if (ix.settled || ix.spec?.kind !== "approval") continue;
        const groupKey = isBatchableApproval(ix) ? `batch:self:${ix.convKey}` : ix.id;
        activeIds.add(groupKey);
        const name = sourceOf(ix.convKey);
        if (name === null) {
          // 已经在原会话看过，切走时若还没处理，只恢复折叠入口。
          folded.add(groupKey);
          continue;
        }
        addCandidate(groupKey, { ix, name });
      }
    }

    for (const g of order) {
      totalPendingCount += g.items.length;
      visible.add(g.uid);
      const sig = g.items.map((x) => x.id).join(",");
      if (!entries.has(g.uid)) {
        entries.set(g.uid, createEntry(g.uid, g.items, g));
        changed = true;
      } else {
        const entry = entries.get(g.uid);
        if (entry.sig !== sig) {
          const nextCard = buildCard(g.items, g);
          nextCard.hidden = folded.has(g.uid);
          entry.card.replaceWith(nextCard);
          entry.card = nextCard;
          entry.sig = sig;
          entry.summary.textContent = summaryText(g.items);
          changed = true;
        }
      }
      const entry = entries.get(g.uid);
      if (entry.title.textContent !== g.name) {
        entry.title.textContent = g.name;
        entry.source.title = g.server ? `打开「${g.server.name} · ${g.name}」` : `打开「${g.name}」`;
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
