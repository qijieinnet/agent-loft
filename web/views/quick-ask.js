import { fill, h, icon, starsLoader } from "../lib/dom.js";
import { copyText, patchMarkdown } from "../lib/markdown.js";
import { streamQuickAsk } from "../lib/quick-ask.js";
import { saveMessageToMemo } from "./memo-chat-bridge.js";

function positionCard(card, header, anchor, signal) {
  const sheet = matchMedia("(max-width: 699px)");
  const viewport = window.visualViewport;
  let x = anchor.left + anchor.width / 2 - card.offsetWidth / 2;
  let y = anchor.bottom + 8;
  if (y + card.offsetHeight > innerHeight - 8) y = anchor.top - card.offsetHeight - 8;
  function place() {
    const height = viewport?.height ?? innerHeight;
    card.style.setProperty("--ask-height", height + "px");
    if (sheet.matches) {
      card.style.removeProperty("left");
      card.style.removeProperty("top");
      return;
    }
    card.style.left = Math.max(8, Math.min(x, innerWidth - card.offsetWidth - 8)) + "px";
    card.style.top = Math.max(8, Math.min(y, height - card.offsetHeight - 8)) + "px";
  }
  let drag;
  header.addEventListener("pointerdown", e => {
    if (sheet.matches || e.button !== 0 || e.target.closest("button")) return;
    drag = { x: e.clientX - card.offsetLeft, y: e.clientY - card.offsetTop };
    header.setPointerCapture(e.pointerId);
  });
  header.addEventListener("pointermove", e => {
    if (!drag || !header.hasPointerCapture(e.pointerId)) return;
    x = e.clientX - drag.x;
    y = e.clientY - drag.y;
    place();
  });
  header.addEventListener("lostpointercapture", () => { drag = null; });
  window.addEventListener("resize", place, { signal });
  viewport?.addEventListener("resize", place, { signal });
  const observer = new ResizeObserver(place);
  observer.observe(card);
  signal.addEventListener("abort", () => observer.disconnect());
  place();
}

export function openQuickAsk(source, transfer, onClose) {
  const { selectedText, surroundingText, convKey, channelId, code } = source;
  const life = new AbortController();
  const history = [];
  let active;
  function close() {
    active?.abort();
    life.abort();
    for (const answer of card.querySelectorAll(".quick-thread > .md")) patchMarkdown(answer, "");
    card.remove();
    onClose();
  }

  const by = h("span", { class: "quick-by" });
  const header = h("header", {}, icon("spark"), "快速提问", by,
    h("button", { class: "icon-btn", "aria-label": "关闭快速提问", title: "关闭 (Esc)", onclick: close }, icon("x")));
  const excerpt = h("button", { class: "quick-excerpt", "aria-expanded": "false", onclick: () => {
    excerpt.setAttribute("aria-expanded", String(excerpt.getAttribute("aria-expanded") !== "true"));
  } }, h("span", {}, selectedText), icon("down"));
  const prompts = code ? ["解释这段代码", "有什么潜在问题", "优化建议"]
    : ["解释一下", /[\u3400-\u9fff]/u.test(selectedText) ? "翻译成英文" : "翻译成中文", "举个例子"];
  const chips = h("div", { class: "quick-chips" }, prompts.map(question =>
    h("button", { onclick: () => ask(question) }, question)));
  const thread = h("div", { class: "quick-thread" }, excerpt,
    selectedText.length > 4000 ? h("small", { class: "quick-error" }, "快速提问仅读取选段的前 4000 字") : null, chips);
  const input = h("textarea", {
    rows: 1, maxlength: 4000, placeholder: "输入问题…", "aria-label": "快速提问内容",
    oninput: syncInput,
    onkeydown: e => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (!active) void ask(input.value);
      }
    },
  });
  const submit = h("button", { class: "send-btn", onclick: () => active ? active.abort() : ask(input.value) });
  const card = h("section", { class: "quick-ask", role: "dialog", "aria-label": "快速提问" },
    header, thread, h("div", { class: "quick-input" }, input, submit));
  document.body.append(card);
  document.addEventListener("pointerdown", e => {
    if (!active && chips.isConnected && !input.value && !card.contains(e.target)) close();
  }, { signal: life.signal });
  syncInput();
  positionCard(card, header, source.last, life.signal);
  input.focus({ preventScroll: true });
  if (source.initialQuestion) void ask(source.initialQuestion);

  function syncInput() {
    submit.disabled = !active && !input.value.trim();
    submit.title = active ? "停止" : "发送";
    submit.setAttribute("aria-label", submit.title);
    fill(submit, icon(active ? "stop" : "send"));
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
  }

  async function ask(raw) {
    const question = raw.trim();
    if (!question || active) return;
    active = new AbortController();
    const { signal } = active;
    chips.remove();
    if (raw === input.value) input.value = "";
    input.placeholder = "继续追问…";
    syncInput();
    const qNode = h("div", { class: "quick-question" }, question);
    const answer = h("div", { class: "md" });
    const loading = starsLoader();
    thread.append(qNode, answer, loading);
    thread.scrollTop = thread.scrollHeight;
    let text = "";
    let frame;
    const paint = live => {
      frame = null;
      const follow = thread.scrollHeight - thread.clientHeight - thread.scrollTop < 48;
      patchMarkdown(answer, text, { live });
      if (follow) thread.scrollTop = thread.scrollHeight;
    };
    try {
      const start = Math.max(0, surroundingText.indexOf(selectedText) - Math.max(0, (4000 - selectedText.length) / 2));
      const result = await streamQuickAsk({
        convKey, channelId, messageId: channelId ? source.messageId : undefined,
        selectedText: selectedText.slice(0, 4000), surroundingText: surroundingText.slice(start, start + 4000),
        question, history: history.map(m => ({ ...m, text: m.text.slice(0, 4000) })),
      }, delta => {
        text += delta;
        if (!frame) frame = requestAnimationFrame(() => paint(true));
      }, signal);
      signal.throwIfAborted();
      text = result.text;
      by.textContent = result.by;
      history.push({ role: "user", text: question }, { role: "assistant", text });
      if (history.length > 6) history.splice(0, 2);
      const action = (glyph, label, onclick) => h("button", { onclick }, icon(glyph), label);
      thread.append(h("div", { class: "quick-actions" },
        action("copy", "复制", () => copyText(text)),
        action("notebook", "保存到备忘录", () => saveMessageToMemo(text)),
        action("reply", "转入当前对话", () => { if (transfer(question)) close(); })));
    } catch (err) {
      if (life.signal.aborted) return;
      const errBox = h("div", { class: "quick-error" }, signal.aborted ? "已停止" : err.message,
        h("button", { onclick: () => {
          errBox.remove();
          qNode.remove();
          patchMarkdown(answer, "");
          answer.remove();
          void ask(question);
        } }, "重试"));
      thread.append(errBox);
    } finally {
      cancelAnimationFrame(frame);
      loading.remove();
      if (!life.signal.aborted) {
        paint(false);
        active = null;
        syncInput();
      }
    }
  }
  return { close };
}
