// ---------- 设置 → 个人 → 备忘录同步 ----------
import { h } from "../lib/dom.js";
import { renderMemoSyncPanel } from "../views/memo-sync-ui.js";

export async function memoSyncTab(panel) {
  const wrap = h("div", { class: "section" },
    h("h4", {}, "本地笔记库跨设备同步"),
    h("div", { class: "muted" }, "正在读取同步状态…"),
  );
  panel.replaceChildren(wrap);
  const body = h("div", { class: "memo-fields" });
  wrap.replaceChildren(h("h4", {}, "本地笔记库跨设备同步"), body);
  await renderMemoSyncPanel(body);
}
