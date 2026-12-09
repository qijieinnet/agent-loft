import { api } from "../lib/api.js";
import { fill, h } from "../lib/dom.js";
import { confirmDialog } from "../lib/overlay.js";

export function enginePackagesSection(engine, afterInstall, cli = false) {
  const url = "/api/engine-packages/" + engine;
  const status = h("p", { class: "muted" });
  const error = h("p", { class: "error-text", role: "alert" });
  const controls = h("div", { class: "row" });
  const box = h("div", { class: "health-row engine-sdk" }, status, controls, error);
  let installing = false;
  function button(label, click) {
    return h("button", { type: "button", class: "btn small", onclick: click }, label);
  }
  async function request(action = "", version, checkOnOpen = false) {
    for (const btn of controls.querySelectorAll("button")) btn.disabled = true;
    fill(error);
    if (action === "check") fill(status, "正在检查可用版本…");
    try {
      const state = await api(url + (action ? "/" + action : ""), {
        method: action ? "POST" : "GET", body: version ? { version } : undefined,
      });
      if (action === "restart") { fill(status, "服务正在重启，请稍后刷新。"); return; }
      render(state);
      if (checkOnOpen && box.isConnected && !state.busy && !state.restart && (cli || state.current)
          && (!state.checkedAt || Date.now() - state.checkedAt > 30 * 60_000)) return request("check");
      if ((installing || action === "install") && !state.busy) afterInstall();
      installing = state.busy;
      if (state.busy) setTimeout(() => { if (box.isConnected) void request(); }, 2000);
      return true;
    } catch (err) {
      if (action === "check") fill(status, "版本检查未完成");
      fill(error, err.message);
      if (!controls.childElementCount) controls.append(button("重新读取", () => request("", undefined, true)));
      for (const btn of controls.querySelectorAll("button")) btn.disabled = false;
      return false;
    }
  }
  function render(state) {
    const current = cli ? (state.current ? "CLI 版本 " + state.current : "CLI 版本")
      : (state.current ? "SDK 版本 " + state.current : "SDK 尚未安装");
    fill(status, current);
    fill(controls);
    if (state.error) fill(error, state.error);
    if (state.busy) {
      status.append(" · 正在安装并验证 ", h("span", { class: "spinner", role: "progressbar", "aria-label": "正在安装并验证引擎" }));
      return;
    }
    if (state.restart) {
      status.append(cli ? " · 已升级，重启服务可让已运行的引擎进程使用新版" : " · 已准备 " + state.selected + "，重启服务后生效");
      controls.append(button("重启生效", async () => {
        if (await confirmDialog({ title: "重启服务以使用新版引擎？", message: "服务会短暂离线。有对话正在回复或通话时会暂停本次重启。", confirmText: "重启" })) await request("restart");
      }));
    } else {
      const target = state.latest || state.baseline;
      if (cli ? state.updateAvailable : !state.current || (state.latest && Number(target.split(".")[2]) > Number(state.current.split(".")[2]))) {
        status.append(" · 可更新至 " + target + (state.size ? "。" + state.size : ""));
        controls.append(button((state.current ? "更新到 " : "安装 ") + target, () => request("install", target)));
      } else if (state.latest) status.append(cli ? " · 无可用更新" : " · 已是当前驱动支持的最新版本");
      controls.append(button(cli ? "检查更新" : "检查兼容版本", () => request("check")));
    }
    if (state.previous) controls.append(button("回退到 " + state.previous, async () => {
      if (await confirmDialog({ title: "回退引擎安装包？", message: "将下一次启动使用的 SDK 切换到 " + state.previous + "。", confirmText: "回退" })) {
        await request("rollback");
      }
    }));
  }
  void request("", undefined, true);
  return { box, async prepareEnable() {
    const state = await api(url);
    if (state.current || state.busy) return true;
    const version = state.latest || state.baseline;
    if (!await confirmDialog({ title: "启用时安装 SDK？", message: "将安装 " + version + "。" + state.size, confirmText: "安装并启用" })) return false;
    if (!(await request("install", version))) throw new Error(error.textContent);
    return true;
  } };
}
