// ---------- 设置 → 连接与同步 → 跨实例同步 → 备忘录同步 ----------
import { h } from "../lib/dom.js";
import { renderMemoSyncPanel } from "../views/memo-sync-ui.js";

export async function memoSyncTab(panel, section, preferredLink) {
  const body = h("div", { class: "memo-fields" }, h("span", { class: "spinner", role: "status", "aria-label": "正在读取同步状态" }));
  panel.replaceChildren(h("div", { class: "section" }, h("h4", {}, "本地笔记库跨设备同步"), body));
  await renderMemoSyncPanel(body, { preferredLink });
}
