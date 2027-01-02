// 侧栏左下角统一圆环工具条：额度与设备资源圆环混排、靠左对齐、无分隔竖线、自由拖动排序（持久化到 localStorage）。
// 桌面端鼠标悬停展示详情浮窗；移动端/触控屏点击圆环展开或切换详情浮窗，点外部或再点一次收起。
import { fill, h } from "../lib/dom.js";
import { shouldToggleSideBottomTip } from "../lib/side-bottom-interaction.js";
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
  /** 触控/点击固定展开的浮窗类别，点外部或再次点击同类图标时收起 */
  /** @type {"quota" | "metric" | null} */
  pinnedTip: null,
  lastPointerType: "",
  lastPointerAt: 0,
  lastTouchAt: 0,
  hideTimer: 0,
  showTimer: 0,
  draggingId: null,
  staleWhileDragging: false,
  suppressNextClick: false,
  globalBound: false,
  /** @type {HTMLElement | null} */
  barEl: null,
  /** @type {HTMLElement | null} */
  tipHostEl: null,
};

function isNoHoverDevice() {
  return typeof window !== "undefined" && !!window.matchMedia?.("(hover: none)")?.matches;
}

function isCoarsePointer() {
  return typeof window !== "undefined" && !!window.matchMedia?.("(hover: none), (pointer: coarse)")?.matches;
}

function isNarrowViewport() {
  return typeof window !== "undefined" && !!window.matchMedia?.("(max-width: 768px)")?.matches;
}

function isTouchLikeInteraction(e) {
  const now = Date.now();
  return shouldToggleSideBottomTip({
    eventPointerType: e?.pointerType || "",
    lastPointerType: state.lastPointerType,
    lastPointerAgeMs: state.lastPointerAt ? now - state.lastPointerAt : Infinity,
    lastTouchAgeMs: state.lastTouchAt ? now - state.lastTouchAt : Infinity,
    noHover: isNoHoverDevice(),
    coarsePointer: isCoarsePointer(),
    narrowViewport: isNarrowViewport(),
  });
}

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

export function closeSideBottomTip() {
  clearTimeout(state.hideTimer);
  clearTimeout(state.showTimer);
  state.pinnedTip = null;
  state.activeTip = null;
  syncTipVisibility();
}

function setActiveTip(kind, instant = false) {
  clearTimeout(state.hideTimer);
  clearTimeout(state.showTimer);
  if (state.draggingId) {
    state.activeTip = null;
    state.pinnedTip = null;
    syncTipVisibility();
    return;
  }
  if (!kind) {
    if (state.pinnedTip) return;
    state.hideTimer = setTimeout(() => {
      if (!state.pinnedTip) {
        state.activeTip = null;
        syncTipVisibility();
      }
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

function togglePinnedTip(kind) {
  clearTimeout(state.hideTimer);
  clearTimeout(state.showTimer);
  if (state.pinnedTip === kind) {
    state.pinnedTip = null;
    state.activeTip = null;
  } else {
    state.pinnedTip = kind;
    state.activeTip = kind;
  }
  syncTipVisibility();
}

function syncTipVisibility() {
  if (!state.tipHostEl) return;
  const openKind = state.draggingId ? null : state.activeTip;
  const qTip = state.quotaTip;
  const mTip = state.metricTip;
  if (qTip) qTip.classList.toggle("is-open", openKind === "quota");
  if (mTip) mTip.classList.toggle("is-open", openKind === "metric");
  if (state.barEl) {
    for (const btn of state.barEl.querySelectorAll(".usage-ring-chip")) {
      const k = btn.dataset.kind;
      const expanded = openKind === k;
      btn.classList.toggle("is-active", state.pinnedTip === k && expanded);
      btn.setAttribute("aria-expanded", String(expanded));
    }
  }
}

function bindGlobalDismiss() {
  if (state.globalBound) return;
  state.globalBound = true;
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!state.pinnedTip && !state.activeTip) return;
      if (ui.sideBottom?.contains(e.target) || e.composedPath?.().includes(ui.sideBottom)) return;
      closeSideBottomTip();
    },
    true,
  );
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && (state.pinnedTip || state.activeTip)) {
      closeSideBottomTip();
    }
  });
}

function ensureContainers() {
  if (!ui.sideBottom) return false;
  bindGlobalDismiss();
  if (!state.barEl || !state.barEl.isConnected) {
    state.barEl = h("div", {
      class: "usage-ring-bar quota-btn",
      role: "toolbar",
      "aria-label": "额度与设备资源（可拖动调整顺序）",
    });
    state.barEl.addEventListener(
      "touchstart",
      () => {
        state.lastTouchAt = Date.now();
      },
      { passive: true },
    );
    state.barEl.addEventListener(
      "pointerdown",
      (e) => {
        const now = Date.now();
        state.lastPointerType = e.pointerType || "";
        state.lastPointerAt = now;
        if (e.pointerType === "mouse" && now - state.lastTouchAt > 500) {
          state.lastTouchAt = 0;
        }
      },
      { passive: true },
    );
    state.tipHostEl = h("div", {
      class: "usage-tip-host",
      onpointerenter: (e) => {
        if (e.pointerType === "mouse" && !isNoHoverDevice()) clearTimeout(state.hideTimer);
      },
      onpointerleave: (e) => {
        if (e.pointerType === "mouse" && !isNoHoverDevice() && !state.pinnedTip) setActiveTip(null);
      },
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
  if (!state.quotaTip) {
    if (state.activeTip === "quota") state.activeTip = null;
    if (state.pinnedTip === "quota") state.pinnedTip = null;
  } else if (keepTipOpen) {
    state.activeTip = "quota";
  }
  if (ui.quota) ui.quota.hidden = state.quotaItems.length === 0;
  renderSideBottomBar();
}

export function setMetricBarData({ items, tip }) {
  state.metricItems = items ?? [];
  state.metricTip = tip ?? null;
  if (!state.metricTip) {
    if (state.activeTip === "metric") state.activeTip = null;
    if (state.pinnedTip === "metric") state.pinnedTip = null;
  }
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
    state.pinnedTip = null;
    return;
  }

  const allowDrag = !(isCoarsePointer() || isNarrowViewport());
  const buttons = items.map((item) => {
    const btn = h(
      "button",
      {
        type: "button",
        class: `usage-ring-chip${item.kind === "quota" ? " is-quota" : " is-metric"}${item.isFallback ? " is-fallback" : ""}`,
        ...(allowDrag ? { draggable: "true" } : {}),
        "data-ring-id": item.id,
        "data-kind": item.kind,
        ...(item.agent ? { "data-agent": item.agent } : {}),
        ...(item.group ? { "data-group": item.group } : {}),
        ...(item.metric ? { "data-metric": item.metric } : {}),
        "aria-label": item.ariaLabel,
        "aria-describedby": item.kind === "quota" ? "quota-detail" : "sys-metrics-detail",
        "aria-expanded": "false",
        onclick: (e) => {
          if (state.suppressNextClick) {
            state.suppressNextClick = false;
            e.preventDefault();
            return;
          }
          if (isTouchLikeInteraction(e)) {
            e.preventDefault();
            e.stopPropagation();
            togglePinnedTip(item.kind);
            return;
          }
          e.currentTarget?.blur?.();
          item.onClick?.();
        },
        onpointerenter: (e) => {
          if (e.pointerType !== "mouse" || isNoHoverDevice() || state.pinnedTip) return;
          setActiveTip(item.kind);
        },
        onpointerleave: (e) => {
          if (e.pointerType !== "mouse" || isNoHoverDevice() || state.pinnedTip) return;
          setActiveTip(null);
        },
        onfocus: (e) => {
          if (e.currentTarget?.matches?.(":focus-visible")) setActiveTip(item.kind, true);
        },
        onblur: () => {
          if (!state.pinnedTip) setActiveTip(null);
        },
        ondragstart: (e) => {
          if (!allowDrag) {
            e.preventDefault();
            return;
          }
          state.draggingId = item.id;
          state.activeTip = null;
          state.pinnedTip = null;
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
