import { fill, h, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { currentPushSub, disableWorkbenchPush, enablePush, pushSupport } from "../lib/push.js";
import { refreshShellPush } from "../lib/shell.js";
import { WS } from "../lib/ws.js";
import { S, ui } from "../state.js";
import { loadError, settingsLink } from "./common.js";

// 通知策略仍由对应的 Bot 或任务编辑器保存，设置页只负责找到它。
function deliverySettings() {
  const bots = S.personalBots.filter(b => b.defaultConvKey);
  const picker = h("select", { "aria-label": "选择 Bot" },
    bots.map(b => h("option", { value: b.id }, b.name)));
  const editBot = async () => {
    const bot = bots.find(b => b.id === picker.value);
    if (!bot) return;
    const { openBotDrawer } = await import("../views/bots.js");
    const { openConversation } = await import("../views/messages.js");
    if (!picker.isConnected || !(await ui.settings.close())) return;
    if (S.current !== bot.defaultConvKey || S.view) await openConversation(bot.defaultConvKey);
    if (S.current === bot.defaultConvKey) openBotDrawer(bot.id, "memory");
  };
  const tasks = h("button", { class: "btn small", onclick: async () => {
    const { openTasks } = await import("../views/tasks.js");
    if (tasks.isConnected && await ui.settings.close()) await openTasks();
  } }, "管理定时任务");
  return [
    h("div", { class: "section", "data-section": "bots" },
      h("h4", {}, "Bot 通知与安静时段"),
      h("p", { class: "settings-note" }, "在 Bot 的「通知与记忆」里为自己选择渠道和安静时段。"),
      bots.length ? h("div", { class: "row" }, picker, h("button", { class: "btn small", onclick: editBot }, "打开 Bot 通知")) :
        h("small", {}, "你还没有可配置的 Bot。")),
    h("div", { class: "section", "data-section": "tasks" },
      h("h4", {}, "定时任务投递"),
      h("p", { class: "settings-note" }, "编辑具体任务，选择什么时候提醒、推送到哪里。"),
      h("div", { class: "row" }, tasks)),
    h("div", { class: "settings-related" }, settingsLink("weixin", "微信连接"), settingsLink("bindings", "飞书绑定")),
  ];
}

export async function notifyTab(panel) {
  const support = pushSupport();
  const box = h("div", { class: "section" }, h("h4", {}, "系统通知"), h("span", { class: "spinner" }));
  panel.append(box, ...deliverySettings());
  const render = async () => {
    let data;
    const blocked = support.ok && Notification.permission === "denied";
    try {
      data = await api("/api/push");
    } catch (err) {
      fill(box, h("h4", {}, "系统通知"), loadError(err, render));
      return;
    }
    const mine = data.subscriptions.length ? await currentPushSub() : null;
    const here = mine && data.subscriptions.some((d) => d.endpoint === mine.endpoint);
    const busy = (btn, fn) => async () => {
      btn.disabled = true;
      try {
        await fn();
      } catch (err) {
        toast(err.message);
      }
      btn.disabled = false;
      // 多服务器的外壳：开关通知后，转给各台的订阅跟着变
      void WS.refreshPushPresence();
      void refreshShellPush();
      await render();
    };
    const onBtn = h("button", { class: "btn primary" }, "在此设备开启通知");
    onBtn.onclick = busy(onBtn, async () => {
      await enablePush();
      toast("已开启，可以发一条测试通知看看");
    });
    const offBtn = h("button", { class: "btn" }, "关闭此设备的通知");
    offBtn.onclick = busy(offBtn, async () => {
      await disableWorkbenchPush(mine.endpoint, mine);
      toast("已关闭");
    });
    const testBtn = h("button", { class: "btn" }, "向已订阅设备发送测试");
    testBtn.onclick = busy(testBtn, async () => {
      const r = await api("/api/push/test", { method: "POST" });
      toast(`已发送到 ${r.sent} 台设备`);
    });
    fill(
      box,
      h("h4", {}, "系统通知"),
      h("div", { class: "muted" }, "Web 对话里 agent 回复完成、出错、需要授权或向你提问时，推送到开启了通知的设备。本设备的应用在前台时不推送，打开或切回应用会清除本应用的历史通知和角标。飞书对话由飞书自己提醒。"),
      support.ok
        ? h("div", { class: "row" }, here ? offBtn : blocked ? null : onBtn, data.subscriptions.length ? testBtn : null)
        : support.framed
          ? [h("div", { class: "muted" }, support.why), data.subscriptions.length ? h("div", { class: "row" }, testBtn) : null]
          : h("div", { class: "error-text" }, support.why),
      // 推送用不了（比如不是 HTTPS）：至少让页面开着、切到别的窗口时能弹提醒
      !support.ok && !support.framed && "Notification" in window && Notification.permission === "default"
        ? h(
            "div",
            { class: "row" },
            h(
              "button",
              { class: "btn", onclick: async () => (await Notification.requestPermission(), void render()) },
              "允许这个页面弹出提醒",
            ),
            h("span", { class: "muted" }, "页面开着、但你在看别的窗口时，需要授权会弹出浏览器提醒"),
          )
        : null,
      blocked
        ? h("div", { class: "error-text" }, "通知已被阻止。请在浏览器的网站权限或系统通知设置中允许 Agent Loft 发送通知，再重新打开此页。")
        : null,
      h("h4", {}, "已开启通知的设备"),
      data.subscriptions.length === 0
        ? h("div", { class: "muted" }, "还没有")
        : data.subscriptions.map((d) => {
            const rm = h("button", { class: "btn small" }, "移除");
            rm.onclick = busy(rm, async () => {
              await disableWorkbenchPush(d.endpoint, mine);
            });
            return h(
              "div",
              { class: "list-item" },
              h(
                "div",
                { class: "grow" },
                h("div", { class: "t" }, d.label, mine && mine.endpoint === d.endpoint ? "（本设备）" : ""),
                h("div", { class: "s" }, `开启于 ${relTime(d.createdAt)}${d.lastOkAt ? ` · 上次送达 ${relTime(d.lastOkAt)}` : ""}`),
              ),
              rm,
            );
          }),
    );
  };
  await render();
}
