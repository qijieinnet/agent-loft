import { api } from "./api.js";
import { toast } from "./dom.js";
import { confirmDialog } from "./overlay.js";

// 微信页可选具体对话，Bot 抽屉默认使用该 Bot 的入口对话。
export async function changeWeixinBinding(current, target, refresh) {
  if (current.boundBotId && target && current.boundConvKey !== target.convKey) {
    const previous = current.bots?.find(b => b.convKey === current.boundConvKey);
    const ok = await confirmDialog({
      title: "切换微信消息去向？",
      message: `将从「${previous?.label || current.boundBotName || current.boundBotId}」切换到「${target.label}」，原对话会保留。`,
      confirmText: "切换绑定",
    });
    if (!ok) return false;
  }
  const body = target ? { botId: target.botId, convKey: target.convKey } : { botId: null };
  const res = await api("/api/account/weixin", { method: "PATCH", body });
  toast(res.message || (target ? "已绑定到微信 ClawBot" : "已解除微信绑定"));
  await refresh();
  return true;
}
