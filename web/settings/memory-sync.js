import { fill, h, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { confirmDialog } from "../lib/overlay.js";
import { relTime } from "../lib/time.js";
import { field } from "./common.js";

const path = "/api/account/memory/sync";
const post = (action, data = {}) => api(path + "/" + action, { method: "POST", body: data });
const row = (...children) => h("div", { class: "row" }, ...children);
const hint = (text) => h("div", { class: "muted" }, text);

async function run(button, task, reportError = toast) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    await task();
  } catch (err) {
    reportError(err.message);
  } finally {
    button.disabled = false;
  }
}

function button(label, task, style = "") {
  const el = h("button", { type: "button", class: "btn " + style }, label);
  el.onclick = () => run(el, task);
  return el;
}

function form(title, fields, label, task, extraAction) {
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

function accessFields(required) {
  const attrs = { required, autocomplete: "off", spellcheck: "false", maxlength: 1024 };
  const id = h("input", { ...attrs, type: "text", autocapitalize: "none" });
  const secret = h("input", { ...attrs, type: "password" });
  if (!required) {
    const checkPair = () => { id.required = secret.required = !!(id.value || secret.value); };
    id.oninput = secret.oninput = checkPair;
  }
  return {
    fields: [
      hint("中转域名开启 Cloudflare Access 时，给统一服务路径 /api/services/* 配置 Service Auth 策略，并选择对应的服务令牌。"),
      field("Client ID", id), field("Client Secret", secret),
    ],
    value: () => id.value || secret.value ? { clientId: id.value.trim(), clientSecret: secret.value.trim() } : undefined,
  };
}

export async function showMemorySync(body, inviteCode = "") {
  const refresh = () => showMemorySync(body);
  try {
    const state = await api(path);
    const parts = [];
    const group = (...children) => parts.push(h("div", { class: "sync-group" }, ...children));
    if (state.mode !== "off") {
      group(
        h("h4", {}, state.url ? "已连接中转" : "本实例作为中转"),
        state.url ? h("div", {}, state.url) : null,
        hint(`最近同步 ${state.lastSync ? relTime(state.lastSync) : "尚未完成"} · 待发送 ${state.pending} · 冲突 ${state.conflicts.length}`),
        state.error ? h("div", { class: "error-text", role: "alert" }, state.error) : null,
        row(
          button("立即同步", async () => {
            try { await post("now"); } finally { await refresh(); }
          }),
          button("重置同步模式", async () => {
            const sure = await confirmDialog({
              title: "重置同步模式？",
              message: state.mode === "client"
                ? "将断开与当前中转的连接，清除同步进度和已保存的服务令牌，本机已有的记忆和聊天记录不会删除。重置后可重新选择作为中转或连接其他中转。"
                : "将退出中转模式，当前配对码和所有已配对实例的凭据都会失效，本机已有的记忆和聊天记录不会删除。重置后可重新作为中转或连接到其他中转。",
              confirmText: "重置",
              danger: true,
            });
            if (!sure) return;
            await post("reset");
            toast("已重置同步模式");
            await refresh();
          }, "danger"),
        ),
      );
    }
    if (state.mode !== "client") {
      const code = h("input", { readonly: true, value: inviteCode });
      group(
        h("h4", {}, "邀请其他实例"),
        hint("在另一台自己的实例上输入本机的 HTTPS 地址和配对码。配对后会交换双方已有和新增的个人档案、记忆、摘要及问答正文。"),
        inviteCode ? field("一次性配对码", code) : null,
        row(button("生成配对码", async () => {
          const invite = await post("invite");
          await showMemorySync(body, invite.code);
        }), hint("配对码 10 分钟内有效")),
      );
    }
    if (state.mode === "off" || (state.mode === "client" && state.error)) {
      const title = state.mode === "client" ? "重新配对" : "连接到中转实例";
      const url = h("input", { type: "url", required: true, readonly: state.mode === "client", placeholder: "https://loft.example.com", value: state.url ?? "" });
      const code = h("input", { required: true, autocomplete: "off", spellcheck: "false", autocapitalize: "none" });
      const access = state.mode === "off" ? accessFields(false) : null;
      group(h("h4", {}, title), form(title, [
        field("中转地址", url),
        field("中转实例配对码", code),
        access && h("details", { class: "sync-access" }, h("summary", {}, "Cloudflare Access 服务令牌（可选）"), ...access.fields),
      ], "连接中转", async () => {
        await post("join", { url: url.value, code: code.value, access: access?.value() });
        await refresh();
      }));
    }
    if (state.mode === "client") {
      const access = accessFields(true);
      const title = "Cloudflare Access 服务令牌";
      const save = async (value) => {
        await post("access", { access: value });
        toast(value ? "服务令牌已保存" : "服务令牌已移除");
        await refresh();
      };
      group(h("details", { class: "sync-access" },
        h("summary", {}, title + (state.accessConfigured ? "（已配置）" : "（未配置）")),
        form(title, access.fields, "保存服务令牌", () => save(access.value()),
          state.accessConfigured ? button("移除服务令牌", () => save(null)) : null),
      ));
    }
    if (state.peers.length) {
      group(h("h4", {}, "已配对实例"), ...state.peers.map((peer) => h("div", { class: "list-item memory-item" },
        h("div", { class: "grow" }, h("div", { class: "t" }, "实例 " + peer.device.slice(0, 8)),
          h("div", { class: "s" }, peer.last_sync ? relTime(peer.last_sync) : "等待首次同步")),
        button("撤销凭据", async () => { await post("revoke", { device: peer.device }); await refresh(); }, "small danger"),
      )));
    }
    for (const conflict of state.conflicts) {
      const title = conflict.kind === "about" ? "「关于我」有并发修改" : "记忆有并发修改";
      const draft = h("textarea", { rows: 3 });
      draft.value = conflict.text;
      group(h("h4", {}, title), form(title, [
        ...conflict.choices.map((choice) => h("div", { class: "list-item memory-item" },
          h("div", { class: "grow memory-text" }, choice), button("选用", () => { draft.value = choice; draft.dispatchEvent(new Event("input", { bubbles: true })); }, "small"))),
        field("合并后的正文", draft),
      ], "保存合并结果", async () => {
        await post("resolve", { gid: conflict.gid, choices: conflict.choices, text: draft.value });
        await refresh();
      }));
    }
    fill(body, ...parts);
    if (inviteCode) body.querySelector("input[readonly]")?.select();
  } catch (err) {
    fill(body, h("div", { class: "error-text", role: "alert" }, err.message));
  }
}
