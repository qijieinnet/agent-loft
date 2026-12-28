import { h, icon, ICON } from "../lib/dom.js";
import { copyText } from "../lib/markdown.js";
import { closeMenu, showMenu } from "../lib/overlay.js";
import { clockTime, tidyFooter } from "../lib/time.js";
import { ui } from "../state.js";
import { saveMessageToMemo } from "./memo-chat-bridge.js";

export function renderReplyActions(text, at, footer, { fork, quote, model } = {}) {
  const note = [at ? clockTime(at) : "", tidyFooter(footer)].filter(Boolean).join("　");
  const modelLabel = typeof model === "string" ? model.trim() : "";
  const hasMenu = !!(text || fork || quote);
  if (!hasMenu && !note && !modelLabel) return null;

  const openMore = (e) => {
    const button = e.currentTarget;
    if (ui.menu?.anchor === button) return closeMenu();
    const label = (name, title) => [h("span", { class: "brand-icon", "aria-hidden": "true", html: ICON[name] }), title];
    const actions = [];
    if (quote) actions.push({ label: label("reply", "引用回复"), onclick: quote });
    if (text) actions.push({ label: label("notebook", "保存到备忘录"), onclick: () => saveMessageToMemo(text) });
    if (fork) actions.push({ label: label("fork", "从这里分叉成新对话"), onclick: fork });
    showMenu(button, actions);
    const menu = ui.menu;
    menu.anchor = button;
    button.setAttribute("aria-expanded", "true");
    menu.onMenuClose = () => {
      button.setAttribute("aria-expanded", "false");
      if (menu.contains(document.activeElement)) button.focus({ preventScroll: true });
    };
    if (e.detail === 0) menu.querySelector("button").focus();
  };
  return h("div", { class: "ai-actions" },
    text ? h("button", { type: "button", class: "icon-btn", title: "复制", onclick: () => copyText(text) }, icon("copy")) : null,
    hasMenu ? h("button", { type: "button", class: "icon-btn", title: "更多", "aria-expanded": "false", onclick: openMore }, icon("more")) : null,
    note ? h("span", { class: "footer-note" }, note) : null,
    modelLabel ? h("span", { class: "footer-note footer-model", title: modelLabel }, modelLabel) : null);
}
