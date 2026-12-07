// Reusable UI for cross-device sync of built-in local memo vaults (used in both Memo view and Settings).
import { api } from "../lib/api.js";
import { fill, h, toast } from "../lib/dom.js";
import { confirmDialog } from "../lib/overlay.js";
import { createUnifiedDiff } from "../lib/text-diff.js";
import { relTime } from "../lib/time.js";
import { ui } from "../state.js";
import { renderDiff } from "./diff-view.js";

const BASE = "/api/account/memos/sync";
const post = (action, data = {}) => api(BASE + "/" + action, { method: "POST", body: data });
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

function btn(label, task, style = "") {
  const el = h("button", { type: "button", class: "btn " + style }, label);
  el.onclick = () => run(el, task);
  return el;
}

function goLinks(section = "") {
  if (ui.settings) {
    void ui.settings.selectTab(section ? `links/${section}` : "links");
  } else {
    document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: section ? `links/${section}` : "links" }));
  }
}

function conflictCard(conflict, refresh) {
  const diffWrap = h("div", { class: "memo-diff-box" });
  const draft = h("textarea", { class: "input memo-merge-text", rows: 6 });
  if (conflict.isText) {
    const unified = createUnifiedDiff(conflict.remoteText ?? "", conflict.localText ?? "", {
      oldLabel: "对端版本",
      newLabel: "本机版本",
    });
    if (unified) diffWrap.append(renderDiff(unified, { path: conflict.relPath, mode: "unified" }).el);
    else diffWrap.append(h("div", { class: "muted" }, "正文无差异"));
    draft.value = conflict.localText ?? "";
  }
  const resolve = (choice, text) => post("resolve", { id: conflict.id, choice, ...(text !== undefined ? { text } : {}) });
  return h(
    "div",
    { class: "sync-group memo-conflict-card" },
    h("h4", {}, `文件冲突：${conflict.vaultName} / ${conflict.relPath}`),
    hint(`发现于 ${relTime(conflict.createdAt)} · 两台设备离线修改了同一份文件`),
    conflict.isText ? diffWrap : hint("二进制文件（如图片）冲突，请选择保留哪一侧或另存副本。"),
    conflict.isText ? h("label", { class: "memo-fields" }, "手动合并正文（可选）", draft) : null,
    row(
      btn("保留本机版本", async () => { await resolve("local"); toast("已保留本机版本"); await refresh(); }, "small"),
      btn("采用对端版本", async () => { await resolve("remote"); toast("已采用对端版本"); await refresh(); }, "small"),
      btn("保留两者（另存副本）", async () => { await resolve("copy"); toast("已另存冲突副本并同步对端版本"); await refresh(); }, "small primary"),
      conflict.isText
        ? btn("保存合并正文", async () => { await resolve("merged", draft.value); toast("已保存合并结果"); await refresh(); }, "small")
        : null,
    ),
  );
}

export async function renderMemoSyncPanel(container, { onSynced } = {}) {
  const refresh = async () => {
    await renderMemoSyncPanel(container, { onSynced });
    onSynced?.();
  };
  try {
    const state = await api(BASE);
    const parts = [];
    const group = (...children) => parts.push(h("div", { class: "sync-group" }, ...children));

    const vaultSummary = state.localVaults?.length
      ? `本机内置本地库（${state.localVaults.length}）：${state.localVaults.map(v => v.name).join("、")}`
      : "本机还没有内置本地笔记库。在「备忘录」中新建「本地笔记库」即可自动纳入同步；若远端已有本地库，同步后会自动拉取到本机。";
    group(hint(vaultSummary));

    if (state.mode !== "off") {
      const isClient = state.mode === "client";
      group(
        h("h4", {}, isClient ? `已通过通道同步${state.linkName ? `（${state.linkName}）` : ""}` : "本实例作为备忘录同步中转"),
        isClient && state.url ? h("div", {}, state.url) : null,
        hint(
          `最近同步 ${state.lastSync ? relTime(state.lastSync) : "尚未完成"} · 待发送 ${state.pending} · 冲突 ${state.conflicts.length}` +
          (isClient ? "" : ` · 已接入实例 ${state.peers.length}`),
        ),
        state.error ? h("div", { class: "error-text", role: "alert" }, state.error) : null,
        row(
          btn("立即同步", async () => {
            try { await post("now"); toast("同步已完成"); } finally { await refresh(); }
          }, "primary"),
          btn(isClient ? "管理实例通道" : "管理配对码与接入实例", () => goLinks(isClient ? "outbound" : "inbound")),
          btn("重置同步模式", async () => {
            const sure = await confirmDialog({
              title: "重置备忘录同步模式？",
              message: "将停止备忘录跨设备同步并清除同步进度，本机本地笔记库的文件不会删除，「实例互联」里的通道也会保留。",
              confirmText: "重置",
              danger: true,
            });
            if (!sure) return;
            await post("reset");
            toast("已重置备忘录同步模式");
            await refresh();
          }, "danger"),
        ),
      );
      if (!isClient && state.peers.length) {
        group(
          h("h4", {}, "已授权备忘录同步的连入实例"),
          ...state.peers.map((peer) => h("div", { class: "list-item memory-item" },
            h("div", { class: "grow" },
              h("div", { class: "t" }, peer.name ? `${peer.name}（${peer.device.slice(0, 8)}）` : "实例 " + peer.device.slice(0, 8)),
              h("div", { class: "s" }, peer.last_sync ? relTime(peer.last_sync) : "等待首次同步")))),
        );
      }
    } else {
      const links = state.availableLinks || [];
      if (links.length) {
        const select = h(
          "select",
          { class: "input", "aria-label": "选择实例通道" },
          ...links.map((l) => h("option", { value: l.id }, `${l.name}（${l.url}）`)),
        );
        group(
          h("h4", {}, "通过实例通道同步"),
          hint("选择一条已在「实例互联」配对且授权「备忘录同步」的通道，自动同步所有内置本地笔记库。"),
          h("label", { class: "memo-fields" }, "中转通道", select),
          row(
            btn("开始同步", async () => {
              await post("connect", { linkId: select.value });
              toast("已启用备忘录跨设备同步");
              await refresh();
            }, "primary"),
            btn("管理实例通道", () => goLinks("outbound")),
          ),
        );
      } else {
        group(
          h("h4", {}, "通过实例通道同步"),
          hint("还没有配置支持「备忘录同步」的远端实例通道。先到「设置 → 连接 → 实例互联」配对中转实例（或给已有通道补充「备忘录同步」权限）。"),
          row(btn("前往配置实例通道", () => goLinks("outbound"), "primary")),
        );
      }

      group(
        h("h4", {}, "将本实例作为中转"),
        hint("若其他设备需要连到本机同步本地笔记库，先设为中转，再到「实例互联」生成配对码（勾选「备忘录同步」）。"),
        row(
          btn("设为备忘录中转", async () => {
            await post("relay");
            toast("已设为备忘录同步中转");
            await refresh();
          }),
          btn("前往生成配对码", () => goLinks("inbound")),
        ),
      );
    }

    for (const c of state.conflicts || []) {
      parts.push(conflictCard(c, refresh));
    }

    fill(container, ...parts);
  } catch (err) {
    fill(container, h("div", { class: "error-text", role: "alert" }, err.message));
  }
}
