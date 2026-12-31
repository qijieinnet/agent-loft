import { h } from "../lib/dom.js";
import { S, ui } from "../state.js";
import { userScrolled } from "./messages.js";

// ---------- 消息区左边的快速定位（像网页版 ChatGPT） ----------
// 每条用户消息一道短横线，竖着排在聊天区左侧，正看到的那条高亮；平时淡淡的，滚动时清楚些。
// 鼠标移上去展开成列表，显示每条消息的开头，点一下跳过去。用户消息少于 3 条时不显示。
// 手机用短轨道定位：按住拖动预览问题，松手跳转；只在手动滚动和操作时显示。

const MIN_USERS = 3;
const HIDE_DELAY = 1600;
const compact = matchMedia("(max-width: 768px), (hover: none)");

let defaultNav = null;

export function formatNavSnippet(rawText, files) {
  const text = (rawText ?? "").replace(/\s+/g, " ").trim();
  if (text) return text.length > 60 ? `${text.slice(0, 60)}…` : text;
  const names = (files ?? []).map((f) => (typeof f === "string" ? f : f?.name)).filter(Boolean);
  return names.length ? `[附件] ${names.join("、")}` : "（空消息）";
}

/**
 * 创建可复用的左侧用户消息快速定位尺（普通会话与群组共用）。
 * - 桌面端：左侧刻度条 + 向右展开的问题列表，支持新对话轻分隔；
 * - 手机端：固定短轨道按住拖动预览，松手跳转，自动跟随回复时不误弹。
 */
export function createMessageNav({
  scroller,
  getContextKey,
  getEntries,
  isFollowing = () => true,
  onUserJump,
  exposeUi = false,
}) {
  let entries = [];
  let activeIdx = -1;
  let buildRaf = 0;
  let scrollRaf = 0;
  let scrollingTimer = 0;
  let builtFor = null;
  let scrubbing = null;
  let destroyed = false;

  const navTicks = h("div", { class: "msg-nav-ticks" });
  const navPanel = h("div", { class: "msg-nav-panel" });
  const navTrack = h("div", { class: "msg-nav-track", "aria-hidden": "true" });
  const navRail = h(
    "div",
    {
      class: "msg-nav-rail",
      role: "slider",
      tabindex: "0",
      "aria-label": "拖动定位用户消息",
      "aria-orientation": "vertical",
      "aria-valuemin": "1",
      onpointerdown: startScrubbing,
      onpointermove: moveScrubbing,
      onpointerup: finishScrubbing,
      onpointercancel: cancelPointer,
      onlostpointercapture: cancelPointer,
      onkeydown: onRailKey,
      onfocus: markScrolling,
      onblur: markScrolling,
    },
    navTrack,
  );
  const navCount = h("span", { class: "msg-nav-count" });
  const navSnippet = h("span", { class: "msg-nav-snippet" });
  const preview = h("div", { class: "msg-nav-preview", "aria-hidden": "true" }, navCount, navSnippet);
  const nav = h(
    "nav",
    {
      class: "msg-nav",
      hidden: true,
      "aria-label": "消息快速定位",
      onpointerenter: revealActiveRow,
      onpointerdown: markScrolling,
    },
    navTicks,
    navPanel,
    navRail,
    preview,
  );

  if (exposeUi) {
    ui.navTicks = navTicks;
    ui.navPanel = navPanel;
    ui.navTrack = navTrack;
    ui.navRail = navRail;
    ui.navCount = navCount;
    ui.navSnippet = navSnippet;
    ui.nav = nav;
  }

  const onCompactChange = () => {
    resetScrolling();
    updateActive();
  };
  compact.addEventListener("change", onCompactChange);
  navTicks.addEventListener("scroll", () => {
    if (nav.classList.contains("scrolling")) markScrolling();
  }, { passive: true });
  scroller.addEventListener("scroll", onScroll, { passive: true });

  function schedule() {
    if (destroyed || buildRaf) return;
    buildRaf = requestAnimationFrame(() => {
      buildRaf = 0;
      if (!destroyed) build();
    });
  }

  function build() {
    if (destroyed || !nav) return;
    const ctxKey = getContextKey();
    const items = getEntries() ?? [];
    if (builtFor !== ctxKey || items.length < MIN_USERS) resetScrolling();
    else if (scrubbing) {
      cancelScrubbing();
      markScrolling();
    }
    builtFor = ctxKey;
    nav.hidden = items.length < MIN_USERS;
    activeIdx = -1;
    if (nav.hidden) {
      entries = [];
      navTicks.replaceChildren();
      navPanel.replaceChildren();
      navTrack.replaceChildren();
      return;
    }
    entries = items.map((item, i) => {
      const label = item.label;
      const dividerBefore = i > 0 && !!item.dividerBefore;
      return {
        item,
        label,
        dividerBefore,
        tick: h(
          "button",
          {
            type: "button",
            class: dividerBefore ? "msg-nav-tick has-sep" : "msg-nav-tick",
            "aria-label": `第 ${i + 1} 条：${label}`,
            onclick: () => jump(item),
          },
          h("i"),
        ),
        row: h("button", { type: "button", class: "msg-nav-row", onclick: () => jump(item) }, label),
      };
    });
    navTicks.replaceChildren(...entries.map((e) => e.tick));
    const panelNodes = [];
    for (const e of entries) {
      if (e.dividerBefore) {
        panelNodes.push(h("div", { class: "msg-nav-sep", role: "separator", "aria-label": "新对话" }, h("span", {}, "新对话")));
      }
      panelNodes.push(e.row);
    }
    navPanel.replaceChildren(...panelNodes);
    const marks = Math.min(entries.length, 9);
    navRail.style.setProperty("--nav-rail-height", `${Math.min(156, 56 + (marks - 1) * 16)}px`);
    navTrack.replaceChildren(
      ...Array.from({ length: marks }, (_, i) =>
        h("i", { class: `msg-nav-mark${i % 2 === 0 ? " major" : ""}`, style: { top: `${(i / (marks - 1)) * 100}%` } }),
      ),
      h("span", { class: "msg-nav-thumb" }),
    );
    navRail.setAttribute("aria-valuemax", String(entries.length));
    updateActive();
  }

  /** 顶栏叠在消息区上面：跳过去时让出它的高度 */
  function covered() {
    if (!ui.topbar) return 0;
    return Math.max(0, ui.topbar.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top);
  }

  function jump(item) {
    if (!item?.el?.isConnected) return;
    onUserJump?.();
    scroller.scrollTo({ top: Math.max(0, item.el.offsetTop - covered() - 12), behavior: "smooth" });
  }

  function resetScrolling() {
    cancelScrubbing();
    clearTimeout(scrollingTimer);
    cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
    nav.classList.remove("scrolling");
  }

  function markScrolling() {
    if (!entries.length) return;
    nav.classList.add("scrolling");
    clearTimeout(scrollingTimer);
    if (scrubbing) return;
    scrollingTimer = setTimeout(() => {
      if (compact.matches && document.activeElement === navRail) return;
      nav.classList.remove("scrolling");
    }, HIDE_DELAY);
  }

  function onScroll() {
    if (!entries.length) return;
    // 自动跟随模型回复时不打扰阅读；手动滚动才唤出手机上的轨道。
    if (!compact.matches || !isFollowing()) markScrolling();
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (!destroyed) updateActive();
    });
  }

  /** 正看到的：顶部往下三分之一处以上、最后一条用户消息；已经滚到底就是最后一条 */
  function updateActive() {
    if (!entries.length || scrubbing) return;
    const line = scroller.scrollTop + covered() + scroller.clientHeight * 0.3;
    let idx = 0;
    if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 4) idx = entries.length - 1;
    else {
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].item.el.offsetTop <= line) idx = i;
        else break;
      }
    }
    selectEntry(idx);
  }

  function selectEntry(idx) {
    const entry = entries[idx];
    if (!entry) return;
    nav.style.setProperty("--nav-progress", String(idx / (entries.length - 1)));
    navRail.setAttribute("aria-valuenow", String(idx + 1));
    navRail.setAttribute("aria-valuetext", `第 ${idx + 1} 条，共 ${entries.length} 条：${entry.label}`);
    navCount.textContent = `${idx + 1} / ${entries.length}`;
    navSnippet.textContent = entry.label;
    if (idx === activeIdx) return;
    entries[activeIdx]?.tick.classList.remove("on");
    entries[activeIdx]?.row.classList.remove("on");
    activeIdx = idx;
    entries[idx].tick.classList.add("on");
    entries[idx].row.classList.add("on");
    if (!compact.matches) keepVisible(navTicks, entries[idx].tick);
  }

  function scrubTo(clientY) {
    const rect = navTrack.getBoundingClientRect();
    if (!rect.height) return;
    const fraction = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    scrubbing.index = Math.round(fraction * (entries.length - 1));
    selectEntry(scrubbing.index);
  }

  function startScrubbing(e) {
    if (!compact.matches || !entries.length || e.button !== 0 || scrubbing) return;
    e.preventDefault();
    scrubbing = { pointerId: e.pointerId, index: activeIdx, key: getContextKey() };
    navRail.setPointerCapture(e.pointerId);
    nav.classList.add("scrubbing");
    markScrolling();
    scrubTo(e.clientY);
  }

  function moveScrubbing(e) {
    if (scrubbing?.pointerId !== e.pointerId) return;
    scrubTo(e.clientY);
  }

  function finishScrubbing(e) {
    if (scrubbing?.pointerId !== e.pointerId) return;
    scrubTo(e.clientY);
    const target = scrubbing;
    cancelScrubbing();
    if (target.key === getContextKey()) jump(entries[target.index]?.item);
    markScrolling();
  }

  function cancelScrubbing() {
    const pointerId = scrubbing?.pointerId;
    scrubbing = null;
    nav.classList.remove("scrubbing");
    if (pointerId !== undefined && navRail.hasPointerCapture(pointerId)) navRail.releasePointerCapture(pointerId);
    updateActive();
  }

  function cancelPointer(e) {
    if (scrubbing?.pointerId !== e.pointerId) return;
    cancelScrubbing();
    markScrolling();
  }

  function onRailKey(e) {
    const delta = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1, PageUp: -5, PageDown: 5 }[e.key];
    if (!entries.length || (delta === undefined && e.key !== "Home" && e.key !== "End")) return;
    e.preventDefault();
    const idx = e.key === "Home" ? 0 : e.key === "End" ? entries.length - 1 : Math.max(0, Math.min(entries.length - 1, activeIdx + delta));
    selectEntry(idx);
    jump(entries[idx].item);
    markScrolling();
  }

  /** 展开列表时：列表滚到正看到的那条 */
  function revealActiveRow() {
    if (compact.matches) return;
    const row = entries[activeIdx]?.row;
    if (row) navPanel.scrollTop = Math.max(0, row.offsetTop - navPanel.clientHeight / 2);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    resetScrolling();
    cancelAnimationFrame(buildRaf);
    buildRaf = 0;
    compact.removeEventListener("change", onCompactChange);
    scroller.removeEventListener("scroll", onScroll);
    nav.remove();
  }

  return { el: nav, schedule, destroy };
}

export function createNav() {
  defaultNav?.destroy();
  defaultNav = createMessageNav({
    scroller: ui.messages,
    getContextKey: () => S.current,
    getEntries: () =>
      S.view
        ? []
        : S.items
            .filter((it) => it.type === "user" && it.el?.isConnected)
            .map((it) => ({ el: it.el, label: formatNavSnippet(it.text, it.files) })),
    isFollowing: () => ui.follow !== false,
    onUserJump: userScrolled,
    exposeUi: true,
  });
  return defaultNav.el;
}

/** 用户消息变了（发了一条、打开别的会话）：下一帧重建 */
export function scheduleNav() {
  defaultNav?.schedule();
}

/** 横线太多、竖条装不下时它自己能滚：让高亮的那道留在看得见的地方（不用 scrollIntoView，免得把外层也带着滚） */
function keepVisible(box, el) {
  const top = el.offsetTop - box.offsetTop;
  if (top < box.scrollTop) box.scrollTop = top;
  else if (top + el.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + el.offsetHeight - box.clientHeight;
}
