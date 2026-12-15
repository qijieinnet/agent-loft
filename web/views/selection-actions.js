import { h, icon, isTouch, toast } from "../lib/dom.js";
import { copyText } from "../lib/markdown.js";
import { openQuickAsk } from "./quick-ask.js";

const sources = new WeakMap();
const activeInputs = new Set();
const controls = "button, input, textarea, select, [contenteditable], [role=button], .origin, .ai-actions, .user-actions, .ix-card, .steps, .code-head, [hidden]";
let bar, card, timer;

export function registerSelectionActions(container, sourceForMessage) {
  sources.set(container, sourceForMessage);
  container.dataset.selectionActions = "";
  container.addEventListener("scroll", hideBar, { capture: true, passive: true });
}

function hideBar() {
  clearTimeout(timer);
  bar?.remove();
  bar = null;
}

export function closeSelectionActions() {
  hideBar();
  card?.close();
}

function clean(fragment) {
  fragment.querySelectorAll(controls).forEach(node => node.remove());
  // 克隆出来的片段没有布局，textContent 会把相邻段落和软换行拼到一起。
  fragment.querySelectorAll("br").forEach(node => node.replaceWith("\n"));
  fragment.querySelectorAll("p, pre, li, tr, h1, h2, h3, h4, blockquote").forEach(node => {
    if (node.nextSibling && !node.nextSibling.textContent.startsWith("\n")) node.after("\n");
  });
  return fragment.textContent;
}

function element(node) {
  return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
}

function capture() {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed || card) return;
  const range = selection.getRangeAt(0);
  const clipped = range.cloneRange();
  let body = element(range.commonAncestorContainer)?.closest(".msg-ai > .md, .msg-user");
  if (!body) {
    // 拖选到回复末尾空白处时，终点可能落到消息外壳上。
    const ancestor = element(range.commonAncestorContainer);
    body = element(range.startContainer)?.closest(".msg-ai > .md, .msg-user");
    if (!body) return;
    clipped.setEnd(body, body.childNodes.length);
    // Chrome 三击末段可能把终点放到下一块区域。超出消息时，只接受多选了空白的情况。
    if (ancestor !== body.closest(".msg-ai, .msg-user-group") &&
        selection.toString().trimEnd() !== clipped.toString().trimEnd()) return;
  }
  const container = body?.closest("[data-selection-actions]");
  if (!container || !sources.has(container) || body.closest(controls)) return;
  // 端点在代码头部时也要排除头部本身，克隆选区不会带上它的父元素。
  for (const side of ["start", "end"]) {
    const edge = element(clipped[side + "Container"])?.closest(controls);
    if (!edge) continue;
    const head = edge.closest(".code-head");
    if (!head || head.contains(clipped.commonAncestorContainer)) return;
    if (side === "start") clipped.setStartAfter(head);
    else clipped.setEndBefore(head);
  }
  const fragment = clipped.cloneContents();
  const code = !!(element(clipped.startContainer)?.closest("pre, code") || fragment.querySelector("pre, code"));
  const selectedText = clean(fragment);
  if (!selectedText.trim()) return;
  const root = body.closest(".msg-ai, .msg-user-group");
  const source = root && sources.get(container)(root);
  if (!source) return;
  const rects = [...clipped.getClientRects()].filter(rect => rect.width && rect.height);
  if (!rects.length) return;
  return {
    ...source, messageId: root.dataset.msgId, code, selectedText,
    surroundingText: clean(body.cloneNode(true)), first: rects[0], last: rects.at(-1),
  };
}

function showBar() {
  const source = capture();
  if (!source) return;
  const { first, last, selectedText } = source;
  const top = (document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0) + 8;
  const transfer = question => {
    if (source.quote(selectedText, question)) return true;
    toast("当前无法引用，请检查会话状态");
    return false;
  };
  const action = (name, label, run) => h("button", {
    type: "button", onmousedown: e => e.preventDefault(),
    onclick: () => {
      hideBar();
      window.getSelection()?.removeAllRanges();
      run();
    },
  }, icon(name), label);
  bar = h("div", { class: "selection-actions", role: "group", "aria-label": "划词操作" },
    action("copy", "复制", () => copyText(selectedText)),
    action("reply", "引用", () => transfer()),
    action("spark", "快速提问", () => {
      card = openQuickAsk(source, transfer, () => { card = null; });
    }),
  );
  document.body.append(bar);
  const above = first.top - bar.offsetHeight - 8;
  const below = last.bottom + 8;
  const max = innerHeight - bar.offsetHeight - 8;
  const flip = isTouch ? below <= max || above < top : above < top;
  const anchor = flip ? last : first;
  bar.style.left = Math.max(8, Math.min(anchor.left + anchor.width / 2 - bar.offsetWidth / 2, innerWidth - bar.offsetWidth - 8)) + "px";
  bar.style.top = Math.max(top, Math.min(flip ? below : above, max)) + "px";
}

function updateBar() {
  hideBar();
  if (activeInputs.size || card || window.getSelection()?.isCollapsed !== false) return;
  // 移动端拖动系统选区手柄时可能只有 selectionchange，等选区稳定再显示。
  timer = setTimeout(showBar, isTouch ? 250 : 60);
}

function beginSelection(input) {
  activeInputs.add(input);
  hideBar();
}

function endSelection(input) {
  if (activeInputs.delete(input) && !activeInputs.size) updateBar();
}

// 鼠标会同时派发 pointer 和 mouse 事件。触摸另跟踪 touch 序列，
// 因为系统接管手势后可能先派发 pointercancel，手指仍未离开屏幕。
function pointerKey(event) {
  return event.pointerType === "mouse" ? "mouse" : event.pointerId ?? "mouse";
}

for (const type of ["pointerdown", "mousedown"]) {
  document.addEventListener(type, event => {
    if (bar?.contains(event.target)) return;
    if (event.button > 0) return hideBar();
    beginSelection(pointerKey(event));
  }, true);
}
for (const type of ["pointerup", "pointercancel", "mouseup"]) {
  window.addEventListener(type, event => endSelection(pointerKey(event)), true);
}
window.addEventListener("contextmenu", () => {
  activeInputs.delete("mouse");
  hideBar();
}, true);
document.addEventListener("touchstart", event => {
  if (!bar?.contains(event.target)) beginSelection("touch");
}, { capture: true, passive: true });
for (const type of ["touchend", "touchcancel"]) {
  window.addEventListener(type, event => {
    if (!event.touches.length) endSelection("touch");
  }, { capture: true, passive: true });
}
window.addEventListener("keyup", event => {
  if (event.key === "Shift") endSelection(event.code || event.key);
}, true);
window.addEventListener("blur", () => {
  activeInputs.clear();
  hideBar();
});
document.addEventListener("selectionchange", updateBar);
window.addEventListener("resize", hideBar);
document.addEventListener("aim:leave-view", closeSelectionActions);
document.addEventListener("keydown", event => {
  if (event.key === "Shift") beginSelection(event.code || event.key);
  if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
  const menus = document.querySelectorAll(".menu, .overlay, .slash-menu, .ch-mention-pop, .settings-sheet, dialog[open]");
  if ([...menus].some(el => el.getClientRects().length)) return;
  if (bar || card) closeSelectionActions();
  else {
    const clear = [...document.querySelectorAll(".ch-reply-close")].find(el => el.getClientRects().length);
    if (!clear) return;
    clear.click();
  }
  event.preventDefault();
  event.stopPropagation();
}, true);
