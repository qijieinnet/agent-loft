// 综合记忆文档（MEMORY.md）可复用视图：
//   - Markdown 渲染 + TreeWalker 安全注入可点击 [1] 来源角标；
//   - 跟随选区的悬浮划词工具条（纠正此处 / 不再提及 / 查看来源）与就地悬浮纠偏卡（对齐 ChatGPT 交互体验）；
//   - 首次冷启动一键综合引导横幅；
//   - 适用于设置页记忆工作台（宽屏）与群组右侧抽屉（紧凑模式）。
import { api } from "../lib/api.js";
import { fill, h, icon, isTouch, toast } from "../lib/dom.js";
import { renderMarkdown } from "../lib/markdown.js";
import { confirmDialog, showMenu } from "../lib/overlay.js";
import { relTime } from "../lib/time.js";
import { openEvidenceDrawer } from "./memory-evidence.js";

const ACTORS = { user: "你", agent: "AI 助手", auto: "自动整理", system: "系统" };
const VIEW_PAD = 10;
const BAR_GAP = 8;

// ---------- 全局悬浮划词控制器（单例，弱引用各文档节点，零监听器泄漏） ----------

const docRegistry = new WeakMap();
const activeInputs = new Set();

let listenersReady = false;
let showTimer = 0;
let floatBar = null;
let floatCard = null;
let cardBusy = false;
let activeDoc = null;

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function clearFloatBar() {
  clearTimeout(showTimer);
  showTimer = 0;
  floatBar?.remove();
  floatBar = null;
}

function clearFloatCard() {
  if (cardBusy) return;
  floatCard?.remove();
  floatCard = null;
}

/** 关闭所有悬浮划词工具条与就地纠偏卡（切换标签、关闭抽屉或离开页面时调用） */
export function closeProfileSelection() {
  clearFloatBar();
  cardBusy = false;
  floatCard?.remove();
  floatCard = null;
  activeDoc = null;
}

function findRegisteredDoc(node) {
  let cur = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
  while (cur) {
    if (docRegistry.has(cur)) return cur;
    cur = cur.parentElement;
  }
  return null;
}

/** 收集选区内及所在段落/列表项引用的所有角标 ID */
function citedIdsInSelection(sel, root) {
  const ids = new Set();
  if (!sel || sel.rangeCount === 0) return [];
  const range = sel.getRangeAt(0);
  const frag = range.cloneContents();
  for (const b of frag.querySelectorAll("[data-cite-id]")) ids.add(b.getAttribute("data-cite-id"));
  const ancestor = range.commonAncestorContainer;
  const el = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement;
  const block = el?.closest?.("li, p, blockquote");
  if (block && root.contains(block)) {
    for (const b of block.querySelectorAll("[data-cite-id]")) ids.add(b.getAttribute("data-cite-id"));
  }
  return [...ids].filter(Boolean);
}

function selectionRects(range) {
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 || r.height > 0);
  if (rects.length) return { first: rects[0], last: rects[rects.length - 1] };
  const bound = range.getBoundingClientRect();
  if (!bound.width && !bound.height) return null;
  return { first: bound, last: bound };
}

function placeNearRect(el, anchor, preferBelow = false) {
  el.style.visibility = "hidden";
  document.body.append(el);
  const w = el.offsetWidth;
  const hgt = el.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const midX = (anchor.first.left + anchor.first.right) / 2;
  const left = clamp(Math.round(midX - w / 2), VIEW_PAD, Math.max(VIEW_PAD, vw - w - VIEW_PAD));

  const aboveTop = anchor.first.top - hgt - BAR_GAP;
  const belowTop = anchor.last.bottom + BAR_GAP;
  let top;
  if (preferBelow) {
    top = belowTop + hgt <= vh - VIEW_PAD ? belowTop : clamp(aboveTop, VIEW_PAD, Math.max(VIEW_PAD, vh - hgt - VIEW_PAD));
  } else {
    top = aboveTop >= VIEW_PAD ? aboveTop : clamp(belowTop, VIEW_PAD, Math.max(VIEW_PAD, vh - hgt - VIEW_PAD));
  }
  el.style.left = `${left}px`;
  el.style.top = `${Math.round(top)}px`;
  el.style.visibility = "";
}

function openFloatingCorrectionCard(ctx, selection, mode) {
  clearFloatBar();
  clearFloatCard();
  activeDoc = ctx.docEl;

  const isForbid = mode === "forbid";
  const closeBtn = h(
    "button",
    {
      type: "button",
      class: "icon-btn",
      "aria-label": "关闭",
      onclick: () => clearFloatCard(),
    },
    icon("x"),
  );

  const input = h("textarea", {
    class: "input mem-float-textarea",
    rows: isForbid ? 2 : 3,
    placeholder: isForbid
      ? "可选：补充说明不希望 AI 提及的范围或原因"
      : "告诉我正确的信息（将保存为受保护的核心事实并更新画像）",
  });
  const recompile = h("input", { type: "checkbox", checked: true });
  const cancelBtn = h(
    "button",
    {
      type: "button",
      class: "btn small",
      onclick: () => clearFloatCard(),
    },
    "取消",
  );
  const submitBtn = h(
    "button",
    {
      type: "button",
      class: isForbid ? "btn small danger" : "btn small primary",
    },
    isForbid ? "确认不再提及" : "保存纠偏",
  );

  const submit = async () => {
    const val = input.value.trim();
    if (!isForbid && !val) {
      toast("请填写纠正后的内容");
      input.focus();
      return;
    }
    cardBusy = true;
    submitBtn.disabled = cancelBtn.disabled = closeBtn.disabled = input.readOnly = true;
    submitBtn.textContent = recompile.checked ? "更新并重编译中…" : "保存中…";
    try {
      const res = await api(ctx.ep.correct(), {
        method: "POST",
        body: {
          mode,
          selectedText: selection.text,
          correction: val,
          citedItemIds: selection.citedIds,
          recompile: recompile.checked,
        },
      });
      toast(isForbid ? "已设为禁区并更新文档" : `已纠偏${res.recompiled ? "并重编译画像" : "并即时更新文档"}`);
      cardBusy = false;
      clearFloatCard();
      window.getSelection()?.removeAllRanges();
      await ctx.reload();
    } catch (err) {
      toast(err.message);
      cardBusy = false;
      submitBtn.disabled = cancelBtn.disabled = closeBtn.disabled = input.readOnly = false;
      submitBtn.textContent = isForbid ? "确认不再提及" : "保存纠偏";
    }
  };
  submitBtn.onclick = submit;
  input.onkeydown = (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const excerpt = selection.text.length > 140 ? `${selection.text.slice(0, 140)}…` : selection.text;
  const citeNote = selection.citedIds.length
    ? h("div", { class: "mem-float-meta" }, `关联 ${selection.citedIds.length} 条原事实，确认后将自动归档旧条目`)
    : null;

  const card = h(
    "div",
    { class: "mem-float-card", role: "dialog", "aria-label": isForbid ? "标记不再提及" : "纠正记忆内容" },
    h(
      "header",
      { class: "mem-float-head" },
      icon(isForbid ? "shield" : "edit"),
      h("strong", { class: "grow" }, isForbid ? "标记为不再提及" : "纠正此处记忆"),
      closeBtn,
    ),
    h("div", { class: "mem-float-excerpt" }, `「${excerpt}」`),
    citeNote,
    input,
    h(
      "label",
      { class: "check mem-float-check" },
      recompile,
      "同时由 AI 重编译整篇综合文档",
    ),
    h("div", { class: "mem-float-actions" }, cancelBtn, submitBtn),
  );

  floatCard = card;
  placeNearRect(card, selection.anchor, true);
  requestAnimationFrame(() => input.focus());
}

function evaluateSelection() {
  if (activeInputs.size > 0 || floatCard) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    clearFloatBar();
    return;
  }
  const range = sel.getRangeAt(0);
  const startDoc = findRegisteredDoc(range.startContainer);
  const endDoc = findRegisteredDoc(range.endContainer);
  if (!startDoc || startDoc !== endDoc || !startDoc.isConnected) {
    clearFloatBar();
    return;
  }
  const ctx = docRegistry.get(startDoc);
  if (!ctx) return;

  const text = sel.toString().replace(/\[\d+\]/g, "").trim();
  if (text.length < 2) {
    clearFloatBar();
    return;
  }
  const anchor = selectionRects(range);
  if (!anchor) {
    clearFloatBar();
    return;
  }
  const citedIds = citedIdsInSelection(sel, startDoc);
  const selection = { text, citedIds, anchor };
  activeDoc = startDoc;

  const keepSel = (e) => e.preventDefault();
  const buttons = [
    h(
      "button",
      {
        type: "button",
        class: "mem-float-btn primary",
        onmousedown: keepSel,
        onclick: () => openFloatingCorrectionCard(ctx, selection, "correct"),
      },
      icon("edit"),
      h("span", {}, "纠正此处"),
    ),
    h(
      "button",
      {
        type: "button",
        class: "mem-float-btn danger",
        onmousedown: keepSel,
        onclick: () => openFloatingCorrectionCard(ctx, selection, "forbid"),
      },
      icon("shield"),
      h("span", {}, "不再提及"),
    ),
  ];
  if (citedIds.length > 0) {
    buttons.push(
      h(
        "button",
        {
          type: "button",
          class: "mem-float-btn",
          onmousedown: keepSel,
          onclick: () => {
            clearFloatBar();
            openEvidenceDrawer(ctx.scope, citedIds[0]);
          },
        },
        icon("eye"),
        h("span", {}, "查看来源"),
      ),
    );
  }

  clearFloatBar();
  const bar = h("div", { class: "mem-float-bar", role: "toolbar", "aria-label": "划词操作" }, ...buttons);
  floatBar = bar;
  placeNearRect(bar, anchor, isTouch);
}

function scheduleEvaluate(delay = isTouch ? 240 : 60) {
  clearTimeout(showTimer);
  if (activeInputs.size > 0 || floatCard) return;
  showTimer = setTimeout(evaluateSelection, delay);
}

function ensureGlobalListeners() {
  if (listenersReady) return;
  listenersReady = true;

  const onDown = (kind, e) => {
    if (floatBar?.contains(e.target) || floatCard?.contains(e.target)) return;
    if (floatCard && !cardBusy) clearFloatCard();
    clearFloatBar();
    activeInputs.add(kind);
  };
  const onUp = (kind) => {
    if (!activeInputs.delete(kind)) return;
    if (activeInputs.size === 0) scheduleEvaluate(kind === "touch" ? 240 : 60);
  };

  document.addEventListener("mousedown", (e) => { if (e.button === 0) onDown("mouse", e); }, true);
  window.addEventListener("mouseup", () => onUp("mouse"), true);
  document.addEventListener("touchstart", (e) => onDown("touch", e), { capture: true, passive: true });
  window.addEventListener("touchend", () => onUp("touch"), { capture: true, passive: true });
  window.addEventListener("touchcancel", () => onUp("touch"), { capture: true, passive: true });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Shift") activeInputs.add("shift");
    if (e.key === "Escape") {
      if (floatCard && !cardBusy) {
        e.preventDefault();
        e.stopPropagation();
        clearFloatCard();
        return;
      }
      if (floatBar) {
        e.preventDefault();
        e.stopPropagation();
        clearFloatBar();
        window.getSelection()?.removeAllRanges();
      }
    }
  }, true);

  document.addEventListener("keyup", (e) => {
    if (e.key === "Shift") onUp("shift");
    else if (activeDoc?.isConnected && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
      scheduleEvaluate(60);
    }
  }, true);

  document.addEventListener("selectionchange", () => {
    if (floatCard) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      clearFloatBar();
      return;
    }
    if (findRegisteredDoc(sel.anchorNode)) scheduleEvaluate();
  });

  window.addEventListener("scroll", (e) => {
    if (floatCard?.contains(e.target)) return;
    if (floatBar) clearFloatBar();
    if (floatCard && (!activeDoc || !activeDoc.isConnected)) clearFloatCard();
  }, { capture: true, passive: true });

  window.addEventListener("resize", () => {
    if (floatBar) clearFloatBar();
  }, { passive: true });

  document.addEventListener("aim:leave-view", () => closeProfileSelection());
  document.addEventListener("aim:settings-change", () => closeProfileSelection());
}

// ---------- TreeWalker 安全替换角标 [^m_xxx] / [^cmem_xxx] ----------

export function decorateCitations(container, scope) {
  const indexMap = new Map();
  const citeRe = /\[\^((?:m|cmem)_[a-f0-9]+)\]/g;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  let node;
  while ((node = walker.nextNode())) {
    if (citeRe.test(node.nodeValue || "")) textNodes.push(node);
    citeRe.lastIndex = 0;
  }
  for (const tn of textNodes) {
    const raw = tn.nodeValue || "";
    const frag = document.createDocumentFragment();
    let last = 0;
    citeRe.lastIndex = 0;
    let m;
    while ((m = citeRe.exec(raw))) {
      if (m.index > last) frag.append(document.createTextNode(raw.slice(last, m.index)));
      const id = m[1];
      if (!indexMap.has(id)) indexMap.set(id, indexMap.size + 1);
      const num = indexMap.get(id);
      const btn = h(
        "button",
        {
          type: "button",
          class: "mem-cite",
          "data-cite-id": id,
          title: `查看来源事实 ${id}`,
          onclick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            clearFloatBar();
            openEvidenceDrawer(scope, id);
          },
        },
        `[${num}]`,
      );
      frag.append(btn);
      last = m.index + m[0].length;
    }
    if (last < raw.length) frag.append(document.createTextNode(raw.slice(last)));
    tn.parentNode?.replaceChild(frag, tn);
  }
  return [...indexMap.entries()];
}

// ---------- 首次冷启动一键综合引导横幅 ----------

export function renderColdStartBanner({ scope, itemCount, synthesizeUrl, reload, onGenerated, compact = false }) {
  if (!itemCount || itemCount <= 0) return null;
  const btn = h("button", { type: "button", class: "btn small primary mem-coldstart-btn" }, "立即生成");
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = "生成中…";
    try {
      const r = await api(synthesizeUrl, { method: "POST" });
      if (r.error) toast(`综合失败：${r.error}`);
      else if (r.skipped) toast(r.skipped);
      else {
        toast(`已生成综合记忆文档（v${r.profile?.rev ?? 1}）`);
        onGenerated?.(r.profile);
      }
      await reload();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "立即生成";
    }
  };
  const label = scope.type === "channel" ? `#${scope.name} 综合记忆文档` : "长期综合画像（MEMORY.md）";
  return h(
    "div",
    { class: `mem-coldstart-banner${compact ? " is-compact" : ""}` },
    h("span", { class: "mem-coldstart-icon" }, icon("spark")),
    h(
      "div",
      { class: "mem-coldstart-body" },
      h("div", { class: "mem-coldstart-title" }, `已有 ${itemCount} 条记忆，可一键合成「${label}」`),
      h("div", { class: "mem-coldstart-desc" }, "将零散条目融合为一份可读 Markdown 文档，支持点击角标追溯原对话、选中文本悬浮纠偏或设为不再提及。"),
    ),
    btn,
  );
}

// ---------- 主视图：综合记忆文档渲染器 ----------

function buildRevisionDetails(ep, profile, reload, lazySection, scope, compact) {
  const loadRevs = async (body) => {
    fill(body, h("span", { class: "spinner" }));
    try {
      const data = await api(ep.profile());
      const revs = data.revisions ?? [];
      if (!revs.length) {
        fill(body, h("div", { class: "muted" }, "暂无历史版本。"));
        return;
      }
      fill(
        body,
        ...revs.map((r) => {
          const btn = h("button", { type: "button", class: "btn small" }, "恢复");
          btn.onclick = async () => {
            btn.disabled = true;
            try {
              await api(ep.restoreRev(r.id), { method: "POST" });
              toast(`已恢复到 v${r.rev}`);
              await reload();
            } catch (err) {
              toast(err.message);
              btn.disabled = false;
            }
          };
          return h(
            "div",
            { class: compact ? "ch-mem-row" : "list-item memory-item" },
            h(
              "div",
              { class: "grow", style: { minWidth: "0" } },
              h("div", { class: compact ? "mem-rev-title" : "t" }, `v${r.rev}${r.note ? ` · ${r.note}` : ""}`),
              h("div", { class: compact ? "ch-hint-text" : "s" }, `${ACTORS[r.actor] ?? r.actor} · ${relTime(r.at)} · ${r.content.length} 字`),
            ),
            r.rev === profile.rev ? h("span", { class: "status-tag ok" }, "当前") : btn,
          );
        }),
      );
    } catch (err) {
      fill(body, h("div", { class: "error-text" }, err.message));
    }
  };

  if (lazySection) {
    return lazySection(`${scope.type}:${scope.id}:revisions`, "画像版本历史与回滚", loadRevs);
  }
  const body = h("div", { class: "memory-more-body" });
  const details = h(
    "details",
    { class: "mem-rev-details" },
    h("summary", { class: "memory-more" }, "版本历史与回滚"),
    body,
  );
  let loaded = false;
  details.ontoggle = () => {
    if (!details.open || loaded) return;
    loaded = true;
    void loadRevs(body);
  };
  return details;
}

/**
 * 渲染 ChatGPT 风格的综合记忆文档视图（支持设置页宽屏模式与群组抽屉紧凑模式）。
 */
export function renderProfileView({ scope, profile: rawProfile, unsynthesizedCount = 0, itemCount = 0, ep, reload, compact = false, lazySection }) {
  ensureGlobalListeners();
  const profile = rawProfile ?? { content: "", rev: 0, updatedAt: 0, sourceItemIds: [] };
  const titleText = scope.type === "channel" ? (compact ? "群组综合记忆文档" : `#${scope.name} 综合记忆文档`) : "长期综合画像（MEMORY.md）";

  const synthBtn = h(
    "button",
    { type: "button", class: `btn small ${profile.content ? "" : "primary"}` },
    profile.content ? "重新综合" : "立即生成",
  );
  synthBtn.onclick = async () => {
    synthBtn.disabled = true;
    synthBtn.textContent = "综合中…";
    try {
      const r = await api(ep.synthesize(), { method: "POST" });
      if (r.error) toast(`综合失败：${r.error}`);
      else if (r.skipped) toast(r.skipped);
      else toast(`已更新综合文档（v${r.profile?.rev ?? "?"}）${r.note ? `：${r.note}` : ""}`);
      await reload();
    } catch (err) {
      toast(err.message);
    } finally {
      synthBtn.disabled = false;
      synthBtn.textContent = profile.content ? "重新综合" : "立即生成";
    }
  };

  if (!profile.content) {
    return h(
      "div",
      { class: compact ? "mem-profile-compact" : "section mem-profile-section" },
      h(
        "div",
        { class: "mem-profile-head" },
        h("div", { class: "mem-profile-title-row" }, h(compact ? "strong" : "h4", {}, titleText)),
        synthBtn,
      ),
      h(
        "div",
        { class: "mem-profile-empty" },
        h("p", {}, itemCount > 0
          ? `当前已有 ${itemCount} 条底层记忆。点击「立即生成」，AI 会将它们自动整合成一份按主题组织的 Markdown 综合文档，消除过时矛盾并保留可点击的来源角标。`
          : "综合画像会把零散的记忆条目按主题融合成一份结构化 Markdown 文档，自动消除时间矛盾并附带可点击的来源角标。"),
        h("p", { class: "muted" }, "生成后可直接在文档中选中任意文字，呼出悬浮栏一键「纠正」或设为「不再提及」。"),
      ),
    );
  }

  const moreBtn = h(
    "button",
    {
      type: "button",
      class: "icon-btn",
      "aria-label": "更多画像操作",
      onclick: () =>
        showMenu(moreBtn, [
          { label: "重新综合画像", onclick: () => synthBtn.click() },
          "sep",
          {
            label: "清空综合文档",
            danger: true,
            onclick: async () => {
              const sure = await confirmDialog({
                title: "清空综合记忆文档？",
                message: "只清空 AI 生成的综合文档，底层记住的事全部保留，对话会自动回退为按条目注入模式。",
                confirmText: "清空文档",
                danger: true,
              });
              if (!sure) return;
              try {
                await api(ep.clearProfile(), { method: "DELETE" });
                closeProfileSelection();
                toast("已清空综合文档");
                await reload();
              } catch (err) {
                toast(err.message);
              }
            },
          },
        ]),
    },
    icon("more"),
  );

  const docBox = renderMarkdown(profile.content);
  docBox.classList.add("mem-profile-doc");
  if (compact) docBox.classList.add("is-compact");
  const citations = decorateCitations(docBox, scope);
  docRegistry.set(docBox, { scope, ep, reload, docEl: docBox });

  const metaLine = [
    `v${profile.rev}`,
    profile.updatedAt ? `更新于 ${relTime(profile.updatedAt)}` : "",
    unsynthesizedCount > 0 ? `${unsynthesizedCount} 条新事实待合入` : "已同步最新事实",
  ]
    .filter(Boolean)
    .join(" · ");

  const citeStrip = citations.length
    ? h(
        "div",
        { class: "mem-cite-strip" },
        h("span", { class: "muted" }, `引用了 ${citations.length} 条事实，点角标可溯源：`),
        ...citations.map(([id, num]) =>
          h(
            "button",
            { type: "button", class: "mem-cite-chip", onclick: () => openEvidenceDrawer(scope, id) },
            `[${num}]`,
          ),
        ),
      )
    : null;

  const revNode = buildRevisionDetails(ep, profile, reload, lazySection, scope, compact);

  const head = h(
    "div",
    { class: "mem-profile-head" },
    h(
      "div",
      { class: "mem-profile-title-row" },
      h(compact ? "strong" : "h4", {}, titleText),
      h("span", { class: "mem-tab-pill" }, `v${profile.rev}`),
      unsynthesizedCount > 0 ? h("span", { class: "mem-badge kind-preference" }, `+${unsynthesizedCount} 待合入`) : null,
    ),
    h("div", { class: "mem-profile-actions" }, synthBtn, moreBtn),
  );

  const hint = h(
    "div",
    { class: "mem-profile-meta" },
    h("span", {}, metaLine),
    h("span", { class: "mem-profile-tip" }, "选中文档文字可悬浮纠偏或设为不再提及"),
  );

  if (compact) {
    return h(
      "div",
      { class: "mem-profile-compact" },
      head,
      hint,
      docBox,
      citeStrip,
      revNode,
    );
  }

  return h(
    "div",
    { class: "mem-profile-wrap" },
    h("div", { class: "section mem-profile-section" }, head, hint, docBox, citeStrip),
    revNode,
  );
}
