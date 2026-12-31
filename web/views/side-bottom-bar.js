// 侧栏左下角统一圆环工具条：额度与设备资源圆环混排、靠左对齐、无分隔竖线、自由拖动排序（持久化到 localStorage）。
import { fill, h } from "../lib/dom.js";
import { S, ui } from "../state.js";

const state = {
  /** @type {Array<{ id: string, kind: "quota" | "metric", node: HTMLElement, ariaLabel: string, onClick: () => void, isFallback?: boolean }>} */
  quotaItems: [],
  /** @type {Array<{ id: string, kind: "quota" | "metric", node: HTMLElement, ariaLabel: string, onClick: () => void }>} */
  metricItems: [],
  /** @type {HTMLElement | null} */
  quotaTip: null,
  /** @type {HTMLElement | null} */
  metricTip: null,
  quotaLoading: false,
  /** @type {"quota" | "metric" | null} */
  activeTip: null,
  hideTimer: 0,
  showTimer: 0,
  draggingId: null,
  staleWhileDragging: false,
  suppressNextClick: false,
  /** @type {HTMLElement | null} */
  barEl: null,
  /** @type {HTMLElement | null} */
  tipHostEl: null,
};

function orderStorageKey() {
  return `loft.sideBottom.order.${S.user?.id ?? ""}`;
}

export function loadRingOrder() {
  try {
    const raw = JSON.parse(localStorage.getItem(orderStorageKey()) || "[]");
    return Array.isArray(raw) ? raw.filter((x) => typeof x === "string" && x) : [];
  } catch {
    return [];
  }
}

export function saveRingOrder(order) {
  try {
    localStorage.setItem(orderStorageKey(), JSON.stringify(order));
  } catch {
    // 忽略存储限制
  }
}

function orderedItems() {
  const all = [...state.quotaItems, ...state.metricItems];
  const byId = new Map(all.map((it) => [it.id, it]));
  const saved = loadRingOrder();
  const seen = new Set();
  const out = [];
  for (const id of saved) {
    if (byId.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(byId.get(id));
    }
  }
  for (const it of all) {
    if (!seen.has(it.id)) {
      seen.add(it.id);
      out.push(it);
    }
  }
  return out;
}

function moveRing(fromId, targetId, after) {
  const visible = orderedItems().map((it) => it.id);
  const full = [...new Set([...loadRingOrder(), ...visible])];
  const fromIdx = full.indexOf(fromId);
  if (fromIdx < 0 || fromId === targetId) return;
  full.splice(fromIdx, 1);
  let targetIdx = full.indexOf(targetId);
  if (targetIdx < 0) full.push(fromId);
  else full.splice(after ? targetIdx + 1 : targetIdx, 0, fromId);
  saveRingOrder(full);
  renderSideBottomBar();
}

function clearDropMarks() {
  if (!state.barEl) return;
  for (const el of state.barEl.querySelectorAll(".drop-before, .drop-after")) {
    el.classList.remove("drop-before", "drop-after");
  }
}

function setActiveTip(kind, instant = false) {
  clearTimeout(state.hideTimer);
  clearTimeout(state.showTimer);
  if (state.draggingId) {
    state.activeTip = null;
    syncTipVisibility();
    return;
  }
  if (!kind) {
    state.hideTimer = setTimeout(() => {
      state.activeTip = null;
      syncTipVisibility();
    }, 120);
    return;
  }
  if (instant || state.activeTip) {
    state.activeTip = kind;
    syncTipVisibility();
  } else {
    state.showTimer = setTimeout(() => {
      if (!state.draggingId) {
        state.activeTip = kind;
        syncTipVisibility();
      }
    }, 140);
  }
}

function syncTipVisibility() {
  if (!state.tipHostEl) return;
  const qTip = state.quotaTip;
  const mTip = state.metricTip;
  if (qTip) qTip.classList.toggle("is-open", state.activeTip === "quota" && !state.draggingId);
  if (mTip) mTip.classList.toggle("is-open", state.activeTip === "metric" && !state.draggingId);
}

function ensureContainers() {
  if (!ui.sideBottom) return false;
  if (!state.barEl || !state.barEl.isConnected) {
    state.barEl = h("div", {
      class: "usage-ring-bar quota-btn",
      role: "toolbar",
      "aria-label": "额度与设备资源（可拖动调整顺序）",
    });
    state.tipHostEl = h("div", {
      class: "usage-tip-host",
      onpointerenter: () => clearTimeout(state.hideTimer),
      onpointerleave: () => setActiveTip(null),
    });
    ui.sideBottom.append(state.barEl, state.tipHostEl);
  }
  return true;
}

export function setQuotaRingLoading(loading) {
  state.quotaLoading = !!loading;
  state.barEl?.classList.toggle("quota-loading", state.quotaLoading);
}

export function setQuotaBarData({ items, tip, keepTipOpen = false }) {
  state.quotaItems = items ?? [];
  state.quotaTip = tip ?? null;
  if (keepTipOpen && state.quotaTip) {
    state.activeTip = "quota";
  }
  if (ui.quota) ui.quota.hidden = state.quotaItems.length === 0;
  renderSideBottomBar();
}

export function setMetricBarData({ items, tip }) {
  state.metricItems = items ?? [];
  state.metricTip = tip ?? null;
  if (ui.sysMetrics) ui.sysMetrics.hidden = state.metricItems.length === 0;
  renderSideBottomBar();
}

export function renderSideBottomBar() {
  if (!ensureContainers()) return;
  if (state.draggingId) {
    state.staleWhileDragging = true;
    return;
  }
  state.staleWhileDragging = false;

  const items = orderedItems();
  ui.sideBottom.hidden = items.length === 0;
  if (items.length === 0) {
    fill(state.barEl);
    fill(state.tipHostEl);
    state.activeTip = null;
    return;
  }

  const buttons = items.map((item) => {
    const btn = h(
      "button",
      {
        type: "button",
        class: `usage-ring-chip${item.kind === "quota" ? " is-quota" : " is-metric"}${item.isFallback ? " is-fallback" : ""}`,
        draggable: "true",
        "data-ring-id": item.id,
        "data-kind": item.kind,
        ...(item.agent ? { "data-agent": item.agent } : {}),
        ...(item.group ? { "data-group": item.group } : {}),
        ...(item.metric ? { "data-metric": item.metric } : {}),
        "aria-label": item.ariaLabel,
        "aria-describedby": item.kind === "quota" ? "quota-detail" : "sys-metrics-detail",
        onclick: (e) => {
          if (state.suppressNextClick) {
            state.suppressNextClick = false;
            e.preventDefault();
            return;
          }
          e.currentTarget?.blur?.();
          item.onClick?.();
        },
        onpointerenter: () => setActiveTip(item.kind),
        onpointerleave: () => setActiveTip(null),
        onfocus: (e) => {
          if (e.currentTarget?.matches?.(":focus-visible")) setActiveTip(item.kind, true);
        },
        onblur: () => setActiveTip(null),
        ondragstart: (e) => {
          state.draggingId = item.id;
          state.activeTip = null;
          syncTipVisibility();
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", item.id);
          btn.classList.add("dragging");
        },
        ondragover: (e) => {
          if (!state.draggingId || state.draggingId === item.id) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          const rect = btn.getBoundingClientRect();
          const after = e.clientX > rect.left + rect.width / 2;
          const cls = after ? "drop-after" : "drop-before";
          if (!btn.classList.contains(cls)) {
            clearDropMarks();
            btn.classList.add(cls);
          }
        },
        ondragleave: (e) => {
          if (!btn.contains(e.relatedTarget)) {
            btn.classList.remove("drop-before", "drop-after");
          }
        },
        ondrop: (e) => {
          if (!state.draggingId) return;
          e.preventDefault();
          const fromId = state.draggingId;
          const rect = btn.getBoundingClientRect();
          const after = e.clientX > rect.left + rect.width / 2;
          state.draggingId = null;
          state.suppressNextClick = true;
          clearDropMarks();
          if (fromId !== item.id) {
            moveRing(fromId, item.id, after);
          } else if (state.staleWhileDragging) {
            renderSideBottomBar();
          }
          setTimeout(() => { state.suppressNextClick = false; }, 120);
        },
        ondragend: () => {
          btn.classList.remove("dragging");
          clearDropMarks();
          const hadStale = state.staleWhileDragging;
          state.draggingId = null;
          if (hadStale) renderSideBottomBar();
        },
      },
      item.node,
    );
    return btn;
  });

  state.barEl.classList.toggle("quota-loading", state.quotaLoading);
  fill(state.barEl, buttons);
  fill(state.tipHostEl, state.quotaTip, state.metricTip);
  syncTipVisibility();
}
