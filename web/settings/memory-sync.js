import { fill, h, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { confirmDialog } from "../lib/overlay.js";
import { relTime } from "../lib/time.js";
import { ui } from "../state.js";
import { button, form, hint, row } from "./sync-controls.js";
import { field } from "./common.js";

const path = "/api/account/memory/sync";
const post = (action, data = {}) => api(path + "/" + action, { method: "POST", body: data });

function goLinks(section = "") {
  void ui.settings?.follow(section ? `links/${section}` : "links");
}

export async function showMemorySync(panel, section, preferredLink) {
  const body = h("div", { class: "section" });
  panel.replaceChildren(body, h("div", { class: "settings-related" },
    h("button", { class: "btn small", onclick: () => ui.settings.follow("memory") }, "管理个人记忆")));
  await renderSync(body, preferredLink);
}

async function renderSync(body, preferredLink) {
  const refresh = () => renderSync(body);
  try {
    const state = await api(path);
    const parts = [];
    const group = (...children) => parts.push(h("div", { class: "sync-group" }, ...children));

    if (state.mode !== "off") {
      const isClient = state.mode === "client";
      group(
        h("h4", {}, isClient ? `已通过通道同步${state.linkName ? `（${state.linkName}）` : ""}` : "本实例作为中转"),
        isClient && state.url ? h("div", {}, state.url) : null,
        hint(
          `最近同步 ${state.lastSync ? relTime(state.lastSync) : "尚未完成"} · 待发送 ${state.pending} · 冲突 ${state.conflicts.length}` +
          (isClient ? "" : ` · 已接入实例 ${state.peers.length}`),
        ),
        state.error ? h("div", { class: "error-text", role: "alert" }, state.error) : null,
        row(
          button("立即同步", async () => {
            try { await post("now"); } finally { await refresh(); }
          }),
          button(isClient ? "管理实例通道" : "管理配对码与接入实例", () => goLinks(isClient ? "outbound" : "inbound")),
          button("重置同步模式", async () => {
            const sure = await confirmDialog({
              title: "重置同步模式？",
              message: isClient
                ? "将停止记忆同步并清除本地同步进度，本机记忆和聊天记录不会删除，「实例通道」里的通道与服务令牌也会保留。"
                : "将退出记忆中转模式并清除同步进度，本机记忆和聊天记录不会删除，「实例通道」里已配对的实例通道会保留。",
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
      if (!isClient && state.peers.length) {
        group(
          h("h4", {}, "已授权记忆同步的连入实例"),
          ...state.peers.map((peer) => h("div", { class: "list-item memory-item" },
            h("div", { class: "grow" },
              h("div", { class: "t" }, peer.name ? `${peer.name}（${peer.device.slice(0, 8)}）` : "实例 " + peer.device.slice(0, 8)),
              h("div", { class: "s" }, peer.last_sync ? relTime(peer.last_sync) : "等待首次同步")))),
        );
      }
    } else {
      const links = state.availableLinks || [];
      const unauthorized = preferredLink && !links.some(l => l.id === preferredLink);
      if (unauthorized) group(h("p", { role: "alert", class: "error-text" },
        "新通道尚未授权记忆同步。请在中转端授权，再回本机测试连通。"));
      if (links.length) {
        const select = h(
          "select",
          { "aria-label": "选择实例通道", required: true },
          unauthorized ? h("option", { value: "", disabled: true, selected: true }, "请另选已授权的通道") : null,
          ...links.map((l) => h("option", { value: l.id, selected: preferredLink === l.id }, `${l.name}（${l.url}）`)),
        );
        group(
          h("h4", {}, "通过实例通道同步"),
          hint("选择一条通道作为记忆中转。开启后同步个人档案、记忆、摘要和聊天记录。"),
          form("选择记忆同步通道", [field("中转通道", select)], "开始同步", async () => {
            await post("connect", { linkId: select.value });
            toast("已开始跨实例同步");
            await refresh();
          }, button("管理实例通道", () => goLinks("outbound"))),
        );
      } else {
        group(
          h("h4", {}, "通过实例通道同步"),
          hint("暂无获准同步记忆的通道。已有通道可在中转端的「实例通道」授权记忆同步，再回本机测试连通。首次连接需先配对。"),
          row(button("前往配置实例通道", () => goLinks("outbound"), "primary")),
        );
      }

      group(
        h("h4", {}, "将本实例作为中转"),
        hint("如果其他实例要连到本机同步记忆，先启用中转模式，再到「实例通道」生成配对码给其他实例连接。"),
        row(
          button("设为记忆中转", async () => {
            await post("relay");
            toast("已设为记忆同步中转");
            await refresh();
          }),
          button("前往生成配对码", () => goLinks("inbound")),
        ),
      );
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
  } catch (err) {
    fill(body, h("div", { class: "error-text", role: "alert" }, err.message));
  }
}
