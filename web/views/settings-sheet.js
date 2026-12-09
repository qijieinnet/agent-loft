import { fill, h, icon, toast } from "../lib/dom.js";
import { confirmDialog } from "../lib/overlay.js";

export function sheetHeader(title, { back, backLabel = "返回设置", close, refresh }) {
  const action = (label, glyph, onclick) =>
    h("button", { class: "icon-btn", type: "button", "aria-label": label, title: label, onclick }, icon(glyph));
  const head = h("header", { class: "sheet-head" },
    h("div", {}, back ? action(backLabel, "back", back) : null),
    h("h3", { tabindex: "-1" }, title),
    h("div", {}, refresh ? action("刷新", "refresh", refresh) : null, action("关闭", "x", close)),
  );
  let start;
  head.addEventListener("touchstart", (e) => {
    start = e.touches.length === 1 && !e.target.closest("button") ? e.touches[0] : null;
  }, { passive: true });
  head.addEventListener("touchend", (e) => {
    const end = e.changedTouches[0];
    if (start && end.clientY - start.clientY > 50 && Math.abs(end.clientX - start.clientX) < 40) close();
    start = null;
  });
  return head;
}

export function sheetBackdrop(close) {
  return h("div", { class: "sheet-backdrop", "aria-hidden": "true", onclick: close });
}

export function sheetRow(label, glyph, detail, onclick, danger = false) {
  return h("button", { type: "button", class: "sheet-row" + (danger ? " danger" : ""), "data-label": label, onclick },
    icon(glyph), h("span", { class: "sheet-row-text" }, label, detail ? h("small", {}, detail) : null),
    danger ? null : h("span", { class: "sheet-chevron", "aria-hidden": "true" }),
  );
}

// Returning from a detail page brings its list row back into view for touch and keyboard users.
export function focusSheetPage(panel, returnLabel) {
  const row = returnLabel && [...panel.querySelectorAll(".sheet-row")].find((el) => el.dataset.label === returnLabel);
  (row || panel.querySelector(".sheet-head h3"))?.focus({ preventScroll: true });
  if (row) row.scrollIntoView({ block: "nearest" });
}

export function sheetGroup(title, ...rows) {
  return h("section", { class: "sheet-group" }, title ? h("h4", {}, title) : null,
    h("div", { class: "sheet-list" }, rows));
}

export function sheetField(label, control) {
  return h("label", { class: "field" }, h("span", {}, label), control);
}

// Creation has a single draft. Keep the original controls when navigating so uploads,
// directory pickers and values filled by a template survive the round trip.
export function openCreationSheet({ title, submitText, fields, groups, create, onCreated, opener = document.activeElement }) {
  const app = document.getElementById("app");
  const wasInert = app.inert;
  const header = h("div");
  const body = h("div", { class: "sheet-body" });
  const submit = h("button", { type: "submit", class: "btn primary" }, submitText);
  const footer = h("footer", { class: "sheet-create-foot" }, submit);
  const form = h("form", { class: "sheet-form sheet-create-form" }, body, footer);
  let current;
  const close = () => {
    layer.remove();
    app.inert = wasInert;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  };
  const dismiss = () => leaveSheet(panel, close);
  const back = () => show(null);
  const panel = h("aside", {
    class: "settings-sheet", role: "dialog", "aria-modal": "true", "aria-label": title,
    onkeydown: (e) => sheetKeydown(e, current && back, dismiss),
  }, header, form);
  const layer = h("div", { class: "sheet-create-layer" }, sheetBackdrop(dismiss), panel);
  function show(group) {
    const previous = current;
    current = group;
    fill(header, sheetHeader(group?.label ?? title, { back: group && back, backLabel: "返回新建", close: dismiss }));
    fill(body, h("div", { class: "sheet-form" }, group?.fields ?? fields),
      group ? null : sheetGroup("配置", groups.map((item) =>
        sheetRow(item.label, item.icon, item.summary(), () => show(item)))));
    footer.hidden = !!group;
    body.scrollTop = 0;
    focusSheetPage(panel, !group && previous?.label);
  }
  const markDirty = () => { form.dataset.dirty = ""; };
  form.addEventListener("input", markDirty);
  form.addEventListener("change", markDirty);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (current || form.inert) return;
    form.inert = true;
    try {
      const result = await create();
      close();
      await onCreated(result);
    } catch (err) {
      toast(err.message);
    } finally {
      form.inert = false;
    }
  };
  document.body.append(layer);
  app.inert = true;
  show(null);
}

export function sheetForm(fields, save) {
  const button = h("button", { class: "btn primary", type: "submit", hidden: true }, "保存更改");
  const form = h("form", { class: "sheet-form" }, fields, save ? button : null);
  const changed = (e) => {
    if (!save || e.target.type === "file") return;
    form.dataset.dirty = "";
    button.hidden = false;
  };
  form.addEventListener("input", changed);
  form.addEventListener("change", changed);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!save || button.hidden || button.disabled) return;
    button.disabled = true;
    form.inert = true;
    try {
      await save();
      delete form.dataset.dirty;
      button.hidden = true;
    } catch (err) {
      // Keep the draft and allow retry.
      toast(err.message);
    } finally {
      form.inert = false;
      button.disabled = false;
    }
  });
  return form;
}

export async function leaveSheet(panel, navigate) {
  if (panel?.querySelector(".sheet-form[inert]")) return;
  if (panel?.querySelector(".sheet-form[data-dirty]")) {
    const focused = document.activeElement;
    const discard = await confirmDialog({
      title: "有修改还没保存", message: "离开后将丢弃当前表单的修改。", confirmText: "不保存", danger: true,
    });
    if (!discard) {
      focused?.focus({ preventScroll: true });
      return;
    }
  }
  return navigate();
}

export function sheetKeydown(e, back, close) {
  if (e.defaultPrevented || e.isComposing || document.querySelector(".overlay, .menu")) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    (back || close)();
  }
  if (e.key === "Tab" && (e.currentTarget.getAttribute("aria-modal") === "true" || matchMedia("(max-width: 768px)").matches)) {
    const items = [...e.currentTarget.querySelectorAll("button, input, select, textarea, a[href], [tabindex='0']")]
      .filter((el) => !el.disabled && el.getClientRects().length);
    const first = items[0], last = items.at(-1);
    if (first && (e.shiftKey ? e.target === first || e.target.tagName === "H3" : e.target === last)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  }
}
