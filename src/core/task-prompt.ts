// 定时任务每次运行时发给 agent 的话：用户写的提示词 + 一段 agent-loft 附上的说明（用户看不到）。
//
// 「只在需要时提醒」靠一个暗号：agent 判断这次没什么要说的，就在回复第一行只写 SILENT_MARK，
// hub 看到它就把这一轮标成 silent，推送和飞书都不发。没写暗号一律当成要提醒 —— 宁可多提醒一次，
// 也不能漏掉。
import { wrapContext } from "./expert-prompt.js";
import { formatDateTime, serverTimeZone, taskTimeZone } from "./task-schedule.js";

export const SILENT_MARK = "[[静默]]";

/**
 * 工具化静默信号：当模型在定时任务 / 事件分析 / 周期巡检中显式调用 `bot_no_update` 时，
 * 按 convKey 记下摘要；本轮结束时优先认这个结构化信号（比纯文本首行 `[[静默]]` 更稳，不因开场白失效）。
 */
const turnNoUpdates = new Map<string, { summary: string; at: number }>();

export function markTurnNoUpdate(convKey: string, summary = ""): void {
  turnNoUpdates.set(convKey, { summary: summary.trim().slice(0, 500), at: Date.now() });
}

export function consumeTurnNoUpdate(convKey: string): { summary: string; at: number } | undefined {
  const entry = turnNoUpdates.get(convKey);
  if (entry) turnNoUpdates.delete(convKey);
  return entry;
}

export function clearTurnNoUpdate(convKey: string): void {
  turnNoUpdates.delete(convKey);
}

export function isSilentReply(text: string): boolean {
  return text.trimStart().startsWith(SILENT_MARK);
}

/** 去掉暗号，剩下的是 agent 顺手记的检查结果 */
export function stripSilentMark(text: string): string {
  return isSilentReply(text) ? text.trimStart().slice(SILENT_MARK.length).trim() : text;
}

export function taskMessage(
  task: { owner?: string; id?: string; title: string; prompt: string; notify: "smart" | "always"; goalCondition?: string; goalProgress?: string },
  opts: { now?: number; manual?: boolean; version?: string; fresh?: boolean } = {},
): string {
  const now = opts.now ?? Date.now();
  const tz = task.owner ? taskTimeZone(task.owner) : serverTimeZone();
  const lines = [
    `这条消息是定时任务「${task.title}」${opts.manual ? "（用户刚才手动点了「立即运行」）" : "到点自动发来的"}，现在是 ${formatDateTime(now, tz)}（${tz}）。${opts.manual ? "" : "用户此刻多半不在屏幕前，不要向他提问等待即时回答；如确实需要他事后处理，可调用非阻塞工具 `bot_raise_request` 写入请求收件箱。"}`,
    ...(opts.version ? [`agent-loft 服务端当前版本：${opts.version}。`] : []),
    opts.fresh
      ? "按上面的要求做；这个任务设置了每次运行都不带之前的上下文，你看不到以前运行的结果，不要假设有过上一次。"
      : "按上面的要求做；这条对话里以前运行的结果可以拿来对比（比如「和上次比有没有变化」）。",
  ];
  if (task.goalCondition) {
    lines.push(
      "",
      `这是一个**目标型任务（Goal）**${task.id ? `（task_id: ${task.id}）` : ""}：`,
      `- **完成条件**：${task.goalCondition}`,
      ...(task.goalProgress ? [`- **上次记录进度**：${task.goalProgress}`] : []),
      `- 每次推进后可调用 \`bot_update_goal\` 更新进度；一旦确认完成条件已达成，请调用 \`bot_update_goal(task_id, completed=true, progress=...)\` 自动完结并停止后续调度。`,
    );
  }
  if (task.notify === "smart") {
    lines.push(
      "",
      `用户希望只在有需要时才被提醒：如果按上面的要求，这次没有需要告诉他的事（比如没有更新、没有变化、条件没满足），优先调用工具 \`bot_no_update\` 传入简短检查摘要即可静默结束（若当前引擎不可用工具，则在回复第一行只写 ${SILENT_MARK} 附一两句检查结果），用户就不会被打扰。`,
      `有需要告诉他的事时正常回复，开头直接说结论，不要调用 \`bot_no_update\` 或写 ${SILENT_MARK}。`,
    );
  }
  return `${task.prompt}\n\n${wrapContext(lines)}`;
}
