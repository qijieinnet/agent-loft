import { h, toast } from "../lib/dom.js";

// 通道和记忆同步都使用原生表单校验。异步提交失败时保留输入，并在表单内提示。
export const row = (...children) => h("div", { class: "row" }, ...children);
export const hint = (text) => h("div", { class: "muted" }, text);

async function run(button, task, reportError = toast) {
  if (button.disabled) return;
  const form = button.type === "submit" ? button.form : null;
  button.disabled = true;
  if (form) {
    form.dataset.saving = "";
    form.inert = true;
  }
  try {
    await task();
  } catch (err) {
    reportError(err.message);
  } finally {
    if (form) {
      delete form.dataset.saving;
      form.inert = false;
    }
    button.disabled = false;
  }
}

export function button(label, task, style = "") {
  const el = h("button", { type: "button", class: "btn " + style }, label);
  el.onclick = () => run(el, task);
  return el;
}

export function form(title, fields, label, task, extraAction) {
  const submit = h("button", { type: "submit", class: "btn primary" }, label);
  const error = h("div", { class: "error-text", role: "alert", hidden: true });
  return h("form", {
    class: "account-edit", "data-form": "", method: "post", "aria-label": title,
    onsubmit: (event) => {
      event.preventDefault();
      error.hidden = true;
      void run(submit, task, (message) => {
        error.textContent = message;
        error.hidden = false;
      });
    },
  }, ...fields, error, row(submit, extraAction));
}
