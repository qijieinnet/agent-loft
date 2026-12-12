import { fill, h, icon } from "../lib/dom.js";

export function renderQuoteBar(bar, quote, clear) {
  bar.hidden = !quote;
  if (!quote) return fill(bar);
  const reply = quote.id && !quote.quoteText;
  const label = reply ? "取消回复" : "取消引用";
  fill(bar,
    h("div", { class: "ch-reply-bar-text" },
      h("span", { class: "quote-source" }, reply ? "正在回复" : "引用", quote.authorName ? " " + quote.authorName : "", "："),
      quote.quoteText || quote.text || "[附件]"),
    h("button", { type: "button", class: "icon-btn ch-reply-close", title: label, "aria-label": label, onclick: clear }, icon("x")),
  );
}

export function appendQuestion(input, question) {
  if (question) {
    input.value += (input.value && !input.value.endsWith("\n") ? "\n" : "") + question;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  input.focus();
}
