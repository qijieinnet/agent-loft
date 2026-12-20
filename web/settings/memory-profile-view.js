// 综合记忆文档（MEMORY.md）可复用视图：
//   - 极简文档画布（与 Agent Loft 黑白极简设置风格一致）+ TreeWalker 安全注入可点击 [1] 来源角标；
//   - 跟随选区的悬浮划词胶囊（纠正 / 不再提及 / 来源）与就地悬浮纠偏卡；
//   - 可视化流程冷启动横幅（以图示代替长段说明文字）；
//   - 适用于设置页记忆库（宽屏）与群组右侧抽屉（紧凑模式）。
import { api } from "../lib/api.js";
import { fill, h, icon, isTouch, toast } from "../lib/dom.js";
import { renderMarkdown } from "../lib/markdown.js";
import { confirmDialog, showMenu } from "../lib/overlay.js";
import { relTime } from "../lib/time.js";
import { openEvidenceDrawer } from "./memory-evidence.js";

const ACTORS = { user: "你", agent: "AI", auto: "自动", system: "系统" };
const VIEW_PAD = 10;
const BAR_GAP = 8;

// ---------- 全局悬浮划词控制器（单例，弱引用文档节点，零监听器泄漏） ----------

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

/** 关闭所有悬浮划词工具条与就地纠偏卡 */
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

function nativeSwitch(checked, ariaLabel) {
  const input = h("input", { type: "checkbox", checked, "aria-label": ariaLabel });
  const wrap = h("label", { class: "switch" }, input, h("span", { class: "slider" }));
  return { input, wrap };
}

function openFloatingCorrectionCard(ctx, selection, mode) {
  clearFloatBar();
  clearFloatCard();
  activeDoc = ctx.docEl;

  const isForbid = mode === "forbid";
  const closeBtn = h(
    "button",
    { type: "button", class: "icon-btn", "aria-label": "关闭", onclick: () => clearFloatCard() },
    icon("x"),
  );

  const input = h("textarea", {
    class: "input mem-float-textarea",
    rows: isForbid ? 2 : 3,
    placeholder: isForbid ? "备注禁区范围（可选）" : "输入正确信息…",
  });
  const recompileSw = nativeSwitch(true, "重编译整篇文档");
  const cancelBtn = h("button", { type: "button", class: "btn small", onclick: () => clearFloatCard() }, "取消");
  const submitBtn = h(
    "button",
    { type: "button", class: isForbid ? "btn small danger" : "btn small primary" },
    isForbid ? "设为禁区" : "保存纠偏",
  );

  const submit = async () => {
    const val = input.value.trim();
    if (!isForbid && !val) {
      toast("请输入纠正后的内容");
      input.focus();
      return;
    }
    cardBusy = true;
    submitBtn.disabled = cancelBtn.disabled = closeBtn.disabled = input.readOnly = recompileSw.input.disabled = true;
    submitBtn.textContent = recompileSw.input.checked ? "重编译中…" : "保存中…";
    try {
      const res = await api(ctx.ep.correct(), {
        method: "POST",
        body: {
          mode,
          selectedText: selection.text,
          correction: val,
          citedItemIds: selection.citedIds,
          recompile: recompileSw.input.checked,
        },
      });
      toast(isForbid ? "已设为禁区" : res.recompiled ? "已纠偏并重编译画像" : "已更新画像");
      cardBusy = false;
      clearFloatCard();
      window.getSelection()?.removeAllRanges();
      await ctx.reload();
    } catch (err) {
      toast(err.message);
      cardBusy = false;
      submitBtn.disabled = cancelBtn.disabled = closeBtn.disabled = input.readOnly = recompileSw.input.disabled = false;
      submitBtn.textContent = isForbid ? "设为禁区" : "保存纠偏";
    }
  };
  submitBtn.onclick = submit;
  input.onkeydown = (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const excerpt = selection.text.length > 120 ? `${selection.text.slice(0, 120)}…` : selection.text;
  const citeTag = selection.citedIds.length
    ? h("span", { class: "mem-pill" }, `归档 ${selection.citedIds.length} 条旧事实`)
    : null;

  const card = h(
    "div",
    { class: "mem-float-card", role: "dialog", "aria-label": isForbid ? "不再提及" : "纠正记忆" },
    h(
      "header",
      { class: "mem-float-head" },
      icon(isForbid ? "shield" : "edit"),
      h("strong", { class: "grow" }, isForbid ? "不再提及" : "纠正此处"),
      citeTag,
      closeBtn,
    ),
    h("div", { class: "mem-float-excerpt" }, excerpt),
    input,
    h(
      "div",
      { class: "mem-float-foot" },
      h("div", { class: "mem-float-toggle" }, recompileSw.wrap, h("span", {}, "同步重编译")),
      h("div", { class: "mem-float-actions" }, cancelBtn, submitBtn),
    ),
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
      h("span", {}, "纠正"),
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
      h("span", { class: "mem-float-sep", "aria-hidden": "true" }),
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
        h("span", {}, "来源"),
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
          title: "查看来源对话",
          onclick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            clearFloatBar();
            openEvidenceDrawer(scope, id);
          },
        },
        `${num}`,
      );
      frag.append(btn);
      last = m.index + m[0].length;
    }
    if (last < raw.length) frag.append(document.createTextNode(raw.slice(last)));
    tn.parentNode?.replaceChild(frag, tn);
  }
  return [...indexMap.entries()];
}

// ---------- 可视化冷启动引导条（用流程节点直观表达 L1 → L2） ----------

export function renderColdStartBanner({ itemCount, synthesizeUrl, reload, onGenerated, compact = false }) {
  if (!itemCount || itemCount <= 0) return null;
  const btn = h("button", { type: "button", class: "btn small primary mem-coldstart-btn" }, icon("spark"), "生成画像");
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = "生成中…";
    try {
      const r = await api(synthesizeUrl, { method: "POST" });
      if (r.error) toast(`综合失败：${r.error}`);
      else if (r.skipped) toast(r.skipped);
      else {
        toast(`已生成综合画像 v${r.profile?.rev ?? 1}`);
        onGenerated?.(r.profile);
      }
      await reload();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
      fill(btn, icon("spark"), "生成画像");
    }
  };

  return h(
    "div",
    { class: `mem-flow-card${compact ? " is-compact" : ""}` },
    h(
      "div",
      { class: "mem-flow-steps" },
      h("span", { class: "mem-flow-node" }, h("b", {}, String(itemCount)), " 条事实"),
      h("span", { class: "mem-flow-arrow", "aria-hidden": "true" }, "→"),
      h("span", { class: "mem-flow-node accent" }, icon("spark"), "MEMORY.md"),
    ),
    btn,
  );
}

// ---------- 版本历史折叠区 ----------

function buildRevisionDetails(ep, profile, reload, lazySection, scope, compact) {
  const loadRevs = async (body) => {
    fill(body, h("span", { class: "spinner" }));
    try {
      const data = await api(ep.profile());
      const revs = data.revisions ?? [];
      if (!revs.length) {
        fill(body, h("div", { class: "mem-empty-inline" }, "暂无历史版本"));
        return;
      }
      fill(
        body,
        h(
          "div",
          { class: "mem-list" },
          ...revs.map((r) => {
            const btn = h("button", { type: "button", class: "btn small" }, "恢复");
            btn.onclick = async () => {
              btn.disabled = true;
              try {
                await api(ep.restoreRev(r.id), { method: "POST" });
                toast(`已恢复至 v${r.rev}`);
                await reload();
              } catch (err) {
                toast(err.message);
                btn.disabled = false;
              }
            };
            return h(
              "div",
              { class: "mem-row mem-rev-row" },
              h(
                "div",
                { class: "mem-row-main" },
                h("div", { class: "mem-rev-head" }, h("span", { class: "mem-pill" }, `v${r.rev}`), r.note ? h("span", { class: "mem-rev-note" }, r.note) : null),
                h("div", { class: "mem-row-meta" }, `${ACTORS[r.actor] ?? r.actor} · ${relTime(r.at)} · ${r.content.length} 字`),
              ),
              r.rev === profile.rev ? h("span", { class: "status-tag ok" }, "当前") : btn,
            );
          }),
        ),
      );
    } catch (err) {
      fill(body, h("div", { class: "error-text" }, err.message));
    }
  };

  if (lazySection) {
    return lazySection(`${scope.type}:${scope.id}:revisions`, "版本历史", loadRevs);
  }
  const body = h("div", { class: "memory-more-body" });
  const details = h(
    "details",
    { class: "mem-rev-details" },
    h("summary", { class: "mem-disclosure-sum" }, h("span", {}, "版本历史"), icon("down")),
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

// ---------- 主视图：综合记忆文档 ----------

export function renderProfileView({ scope, profile: rawProfile, unsynthesizedCount = 0, itemCount = 0, ep, reload, compact = false, lazySection }) {
  ensureGlobalListeners();
  const profile = rawProfile ?? { content: "", rev: 0, updatedAt: 0, sourceItemIds: [] };

  const runSynth = async (btn, idleNodes) => {
    btn.disabled = true;
    btn.textContent = "综合中…";
    try {
      const r = await api(ep.synthesize(), { method: "POST" });
      if (r.error) toast(`综合失败：${r.error}`);
      else if (r.skipped) toast(r.skipped);
      else toast(`已更新至 v${r.profile?.rev ?? "?"}`);
      await reload();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
      fill(btn, ...idleNodes);
    }
  };

  // 空状态：以可视化节点流程代替长篇介绍
  if (!profile.content) {
    const genBtn = h("button", { type: "button", class: "btn small primary" }, icon("spark"), "生成综合画像");
    genBtn.onclick = () => void runSynth(genBtn, [icon("spark"), "生成综合画像"]);
    return h(
      "div",
      { class: compact ? "mem-profile-compact" : "section mem-doc-shell" },
      h(
        "div",
        { class: "mem-empty-stage" },
        h(
          "div",
          { class: "mem-stage-visual" },
          h("span", { class: "mem-flow-node" }, h("b", {}, String(itemCount)), " 条事实"),
          h("span", { class: "mem-flow-arrow", "aria-hidden": "true" }, "→"),
          h("span", { class: "mem-flow-node accent" }, icon("spark"), "MEMORY.md"),
          h("span", { class: "mem-flow-arrow", "aria-hidden": "true" }, "→"),
          h("span", { class: "mem-flow-node" }, icon("edit"), "划词纠偏"),
        ),
        genBtn,
      ),
    );
  }

  const synthIdle = [icon("refresh"), compact ? "更新" : "重新综合"];
  const synthBtn = h(
    "button",
    {
      type: "button",
      class: `btn small ${unsynthesizedCount > 0 ? "primary" : ""}`,
      title: unsynthesizedCount > 0 ? `合入 ${unsynthesizedCount} 条新增事实` : "重新综合全部事实",
    },
    ...synthIdle,
  );
  synthBtn.onclick = () => void runSynth(synthBtn, synthIdle);

  const moreBtn = h(
    "button",
    {
      type: "button",
      class: "icon-btn",
      "aria-label": "更多操作",
      onclick: () =>
        showMenu(moreBtn, [
          { label: "重新综合画像", onclick: () => synthBtn.click() },
          "sep",
          {
            label: "清空综合文档",
            danger: true,
            onclick: async () => {
              const sure = await confirmDialog({
                title: "清空综合文档？",
                message: "仅清空综合文档，底层记忆条目全部保留。",
                confirmText: "清空",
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

  const statusPill = unsynthesizedCount > 0
    ? h("button", { type: "button", class: "mem-status-pill pending", title: "点击合入最新变动", onclick: () => synthBtn.click() },
        h("i", { class: "mem-dot pending" }), `+${unsynthesizedCount} 待合入`)
    : h("span", { class: "mem-status-pill synced" }, h("i", { class: "mem-dot ok" }), "已同步");

  const head = h(
    "div",
    { class: "mem-doc-bar" },
    h(
      "div",
      { class: "mem-doc-meta" },
      h("span", { class: "mem-doc-name" }, "MEMORY.md"),
      h("span", { class: "mem-pill" }, `v${profile.rev}`),
      statusPill,
      profile.updatedAt ? h("span", { class: "mem-doc-time" }, relTime(profile.updatedAt)) : null,
    ),
    h("div", { class: "mem-doc-actions" }, synthBtn, moreBtn),
  );

  const foot = h(
    "div",
    { class: "mem-doc-foot" },
    citations.length
      ? h(
          "div",
          { class: "mem-cite-strip" },
          h("span", { class: "mem-foot-label" }, icon("eye"), `${citations.length} 处来源`),
          ...citations.map(([id, num]) =>
            h(
              "button",
              { type: "button", class: "mem-cite-chip", title: "追溯原对话", onclick: () => openEvidenceDrawer(scope, id) },
              `${num}`,
            ),
          ),
        )
      : h("span"),
    h("span", { class: "mem-foot-cue" }, icon("edit"), "划词纠偏 / 设禁区"),
  );

  const revNode = buildRevisionDetails(ep, profile, reload, lazySection, scope, compact);

  if (compact) {
    return h(
      "div",
      { class: "mem-profile-compact" },
      head,
      docBox,
      foot,
      revNode,
    );
  }

  return h(
    "div",
    { class: "mem-profile-wrap" },
    h("div", { class: "section mem-doc-shell" }, head, docBox, foot),
    revNode,
  );
}
