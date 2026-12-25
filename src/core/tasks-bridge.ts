import { memoToolCall } from "./memos-bridge.js";
import { MEMO_TOOLS } from "../mcp/memo-tools.js";
// 主进程这头的定时任务工具：mcp/tasks-server.ts 经 unix socket 把 agent 的调用转过来，这里核对身份、
// 弹授权卡、真正增删改。
//
// 几条规矩：
//   - 身份只认拉起时签过名的（用户 + 对话），而且这条对话现在还得是这个人的；只碰得到他自己的任务；
//   - 新建、修改、删除（暂停除外）一律弹授权卡让用户确认：定时任务等于「以后在没人看着的时候执行一段指令」，
//     agent 读到的网页里要是藏着「帮我建个每小时跑的任务」，不能就这么建了；卡上没有「总是允许」；
//   - 定时任务自己跑的那一轮里不能建、改、删任务，免得一个任务生出一串任务。
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { config } from "./config.js";
import { hub } from "./hub.js";
import { PERMISSION_LABEL, type PermissionLevel } from "./permission.js";
import { interactions } from "./interactions.js";
import { closeMcpHub, mcpHubToolCall } from "./mcp-hub.js";
import { memoryOwnerOf } from "./personal.js";
import { expertIdOf, getConversation } from "./store.js";
import { forgetTask } from "./task-runner.js";
import { describeSchedule, formatDateTime, nextRun, normalizeSchedule, parseLocalDateTime, serverTimeZone, taskTimeZone, type TaskSchedule } from "./task-schedule.js";
import { MCP_HUB_TOOL_NAMES, TASK_TOOL_TIMEOUT_SEC, tasksSocketPath, verifyTaskCaller } from "./tasks-mcp.js";
import { createTask, DEFAULT_PUSH, deleteTask, getTask, listTasks, PUSH_CHANNELS, taskPush, TASKS_PER_USER, updateTask, updateTaskGoal, type PushChannel, type Task, type TaskInput } from "./tasks.js";
import { getUser } from "./users.js";
import { SKILL_TOOL_NAMES, skillToolCall } from "./skills-bridge.js";
import { readNotebook, updateNotebook, getBot } from "./bots.js";
import {
  addChannelMemory,
  deleteChannelMemory,
  getBotChannel,
  getChannelMessage,
  listBotChannelsForUser,
  listChannelMemories,
  listChannelContext,
  channelContextVisible,
  readChannelNotebook,
  searchChannelMemories,
  updateChannelMemory,
  updateChannelNotebook,
} from "./bot-channels.js";
import { localDate, normalizeKind } from "./memory.js";
import { parseDay } from "./memory-dates.js";
import {
  executeChannelAssign,
  currentChannelRunOf,
  executeChannelReply,
  executeChannelTransfer,
  executeSendToChannel,
} from "./bot-channel-orchestrator.js";
import { executeBotDelegation, getDelegationGrant, listDelegatableBots, validateDelegation } from "./bot-delegation.js";
import { markTurnNoUpdate } from "./task-prompt.js";
import { closeBotRequestByAgent, listBotRequests, raiseBotRequest, type BotRequestKind } from "./bot-requests.js";
import { createTrigger } from "./bot-triggers.js";
import { recordBotActivity } from "./bot-activity.js";

type Reply = { text: string; isError?: boolean };
const fail = (text: string): Reply => ({ text, isError: true });

const STATUS: Record<string, string> = {
  running: "运行中",
  notified: "已提醒",
  silent: "无需提醒",
  error: "出错",
  skipped: "跳过",
  interrupted: "中断",
};

/** agent 给的频率：「一次」的时间是字符串或者「多少分钟后」，换成时间戳再校验 */
function scheduleArg(raw: unknown, now: number, tz: string): TaskSchedule {
  const r = { ...((raw ?? {}) as Record<string, unknown>) };
  if (r.kind === "once") {
    r.at = r.in_minutes !== undefined ? now + Number(r.in_minutes) * 60_000 : parseLocalDateTime(String(r.at ?? ""), tz);
  }
  return normalizeSchedule(r, now, tz);
}

function whereText(task: Task, convKey: string): string {
  if (task.target.kind === "dedicated") return "专用对话";
  if (task.target.key === convKey) return "这条对话";
  return `对话「${getConversation(task.target.key)?.title ?? "未命名"}」`;
}

const PUSH_NAME: Record<PushChannel, string> = { web: "Web", feishu: "飞书", weixin: "微信" };

function pushText(push: PushChannel[]): string {
  return push.length ? push.map((c) => PUSH_NAME[c]).join("、") : "（不推送，只留在对话里）";
}

/** agent 给的推送渠道：认识的留下 */
function pushArg(v: unknown): PushChannel[] | undefined {
  return Array.isArray(v) ? PUSH_CHANNELS.filter((c) => v.includes(c)) : undefined;
}

function describeTask(task: Task, convKey: string, tz: string): string {
  const last = task.runs[0];
  return [
    `- [${task.id}]「${task.title}」${describeSchedule(task.schedule, tz)}`,
    task.enabled && task.nextRunAt ? `下次 ${formatDateTime(task.nextRunAt, tz)}` : "已暂停",
    task.notify === "smart" ? "有需要才提醒" : "每次都提醒",
    `推送到${pushText(taskPush(task))}`,
    `结果发到${whereText(task, convKey)}`,
    ...(task.freshContext ? ["每次运行不带之前的上下文"] : []),
    ...(last ? [`最近一次 ${formatDateTime(last.at, tz)} ${STATUS[last.status] ?? last.status}${last.preview ? `：${last.preview}` : last.note ? `（${last.note}）` : ""}`] : []),
  ].join(" · ") + `\n  提示词：${task.prompt.replace(/\s+/g, " ").slice(0, 200)}`;
}

/** 弹授权卡，等用户点。返回 true 表示同意 */
async function confirm(convKey: string, title: string, detail: string): Promise<boolean> {
  const timeout = Math.min(config().approvalTimeoutMs, (TASK_TOOL_TIMEOUT_SEC - 60) * 1000);
  const outcome = await interactions.create(convKey, { kind: "approval", title, detail }, timeout, hub.liveSessionId(convKey));
  return outcome.settlement === "allow-once" || outcome.settlement === "allow-always" || outcome.settlement === "allow-session";
}

/** 这个任务跑起来是什么权限；完全允许要明说：改提示词、重新启用，等于让 agent 下次无人值守地做这些事 */
function permissionLine(level: PermissionLevel | undefined, follow: boolean): string {
  if (level === "full") return `⚠️ 这个任务${follow ? "跟随的对话现在是" : "以"}「完全允许」${follow ? "，到点运行时" : "运行，"}不会再询问任何操作`;
  return follow && level ? `跟随对话（现在是「${PERMISSION_LABEL[level]}」）` : level ? PERMISSION_LABEL[level] : "默认";
}

function taskPermissionLine(task: Task): string {
  if (task.target.kind === "dedicated") return permissionLine(task.permission, false);
  const conv = getConversation(task.target.key);
  return permissionLine(conv ? hub.permissionOf(conv) : undefined, true);
}

/** 改回携带时要说清楚：接不回以前的内容 */
const KEEP_CONTEXT_NOTE = "改回携带后，之前不携带时运行的内容不会恢复（对话里还看得到，agent 看不到）。";

function contextLine(task: { fresh: boolean; dedicated: boolean }): string {
  if (!task.fresh) return `携带（${task.dedicated ? "接着之前的运行" : "接着这条对话的聊天内容"}）`;
  return task.dedicated ? "不携带（每次都从头开始）" : "不携带（每次在独立的会话里运行，看不到聊天内容，结果仍显示在这条对话）";
}

function card(fields: { schedule?: TaskSchedule; notify?: string; push?: PushChannel[]; where?: string; expert?: string; permission?: string; context?: string; prompt?: string; enabled?: boolean }, now: number, tz: string): string {
  const lines: string[] = [];
  if (fields.schedule) {
    const next = nextRun(fields.schedule, now, tz);
    lines.push(`**频率**：${describeSchedule(fields.schedule, tz)}（${tz}）`);
    if (next) lines.push(`**下次运行**：${formatDateTime(next, tz)}`);
  }
  if (fields.notify) lines.push(`**提醒**：${fields.notify === "always" ? "每次都提醒" : "有需要才提醒（由 agent 判断）"}`);
  if (fields.push) lines.push(`**推送到**：${pushText(fields.push)}`);
  if (fields.where) lines.push(`**结果发到**：${fields.where}`);
  if (fields.expert) lines.push(`**专家**：${fields.expert}`);
  if (fields.permission) lines.push(`**权限**：${fields.permission}`);
  if (fields.context) lines.push(`**上下文**：${fields.context}`);
  if (fields.enabled !== undefined) lines.push(`**状态**：${fields.enabled ? "恢复运行" : "暂停"}`);
  if (fields.prompt) lines.push("", "**到点要做的事**：", "", ...fields.prompt.split("\n").map((l) => `> ${l}`));
  return lines.join("\n");
}

async function call(userId: string, convKey: string, tool: string, args: Record<string, unknown>): Promise<Reply> {
  if (MCP_HUB_TOOL_NAMES.includes(tool)) return mcpHubToolCall(userId, convKey, tool, args);
  if (MEMO_TOOLS.some(t => t.name === tool)) {
    try { return { text: JSON.stringify(await memoToolCall(userId, convKey, tool, args)) }; }
    catch (err) { return fail(err instanceof Error ? err.message : "备忘录操作失败"); }
  }
  const user = getUser(userId);
  if (!user || user.disabled) return fail("账号已停用。");
  const conv = getConversation(convKey);
  if (!conv || memoryOwnerOf(conv) !== user.id) return fail("这条对话不属于当前用户，不能管理定时任务。");
  // 技能工具走的也是这条通道（见 tasks-mcp.ts 的 skillsMcpSpawn）
  if (SKILL_TOOL_NAMES.includes(tool)) return skillToolCall(user.id, convKey, tool, args);
  const now = Date.now();
  const inTaskTurn = !!hub.currentTaskTurn(convKey);
  const inEventTurn = conv.botRole === "analysis";
  const inDelegationTurn = conv.botRole === "delegation";

  // ---------- 工具化静默信号（定时任务 / 事件分析 / 周期巡检） ----------
  if (tool === "bot_no_update") {
    if (!inTaskTurn && !inEventTurn) {
      return fail("当前是普通用户对话，无需静默；请直接回复用户。");
    }
    const summary = typeof args.summary === "string" ? args.summary.trim() : "";
    markTurnNoUpdate(convKey, summary);
    if (conv.botId) {
      recordBotActivity({
        botId: conv.botId,
        convKey,
        actor: "bot",
        kind: "routine",
        summary: summary ? `静默结束：${summary}` : "静默结束（无异常/更新）",
        outcome: "silent",
      });
    }
    return { text: JSON.stringify({ silent: true, summary: summary || "本次无需要打扰用户的事项" }) };
  }

  // ---------- 非阻塞请求收件箱（Requests Inbox） ----------
  if (tool === "bot_raise_request") {
    if (!conv.botId) return fail("当前对话不是 Bot 对话。");
    try {
      const req = raiseBotRequest({
        botId: conv.botId,
        convKey,
        owner: user.id,
        kind: String(args.kind ?? "") as BotRequestKind,
        title: String(args.title ?? ""),
        body: typeof args.body === "string" ? args.body : undefined,
        linkUrl: typeof args.link === "string" ? args.link : undefined,
        options: Array.isArray(args.options) ? args.options.map(String) : undefined,
        multiSelect: args.multi_select === true,
      });
      return { text: JSON.stringify({ requestId: req.id, state: req.state, expiresAt: new Date(req.expiresAt).toISOString() }) };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }
  if (tool === "bot_complete_request" || tool === "bot_withdraw_request") {
    if (!conv.botId) return fail("当前对话不是 Bot 对话。");
    const requestId = String(args.request_id ?? "").trim();
    if (!requestId) return fail("请提供 request_id。");
    try {
      const next = closeBotRequestByAgent(
        conv.botId,
        requestId,
        tool === "bot_complete_request" ? "done" : "withdrawn",
        typeof (args.note ?? args.reason) === "string" ? String(args.note ?? args.reason) : undefined,
      );
      return { text: JSON.stringify({ requestId: next.id, state: next.state }) };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }
  if (tool === "bot_list_requests") {
    if (!conv.botId) return fail("当前对话不是 Bot 对话。");
    const open = listBotRequests(conv.botId, { onlyOpen: true, limit: 30 });
    return {
      text: JSON.stringify(
        open.map((r) => ({
          requestId: r.id,
          kind: r.kind,
          title: r.title,
          body: r.body,
          ...(r.linkUrl ? { link: r.linkUrl } : {}),
          createdAt: new Date(r.createdAt).toISOString(),
        })),
      ),
    };
  }

  // ---------- 目标型任务（Goal）进度更新与自动完结 ----------
  if (tool === "bot_update_goal") {
    if (!conv.botId) return fail("当前对话不是 Bot 对话。");
    const taskId = String(args.task_id ?? "").trim();
    if (!taskId) return fail("请提供 task_id。");
    try {
      const updated = updateTaskGoal(user.id, taskId, {
        ...(typeof args.progress === "string" ? { progress: args.progress } : {}),
        ...(args.completed === true ? { completed: true } : {}),
      });
      recordBotActivity({
        botId: conv.botId,
        convKey,
        actor: "bot",
        kind: "routine",
        summary: updated.goalStatus === "completed" ? `目标已达成并自动停止：「${updated.title}」` : `更新目标进度：「${updated.title}」`,
        detail: updated.goalProgress,
        outcome: "ok",
      });
      return {
        text: JSON.stringify({
          taskId: updated.id,
          title: updated.title,
          goalStatus: updated.goalStatus,
          enabled: updated.enabled,
          progress: updated.goalProgress ?? "",
        }),
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  // ---------- Bot Notebook 与跨 Bot 双向委托工具 ----------
  if (tool === "bot_read_notebook") {
    if (!conv.botId) return fail("当前对话不是 Bot 对话。");
    const nb = readNotebook(conv.botId, conv.owner);
    return { text: nb.content ? `工作状态本（rev ${nb.rev}）：\n\n${nb.content}` : `工作状态本目前为空（rev ${nb.rev}）。` };
  }
  if (tool === "bot_update_notebook") {
    if (!conv.botId) return fail("当前对话不是 Bot 对话。");
    const content = String(args.content ?? "");
    if (inEventTurn || inDelegationTurn) {
      const ok = await confirm(convKey, "更新 Bot 工作状态本", `后台分析/协助轮次请求更新工作状态本：\n\n${content.slice(0, 800)}`);
      if (!ok) return fail("用户没有同意更新工作状态本。");
    }
    try {
      const nb = updateNotebook(conv.botId, content, "bot", undefined, conv.owner);
      recordBotActivity({
        botId: conv.botId,
        convKey,
        actor: "bot",
        kind: "notebook",
        summary: `更新工作状态本（rev ${nb.rev}，${nb.content.length} 字）`,
        outcome: "ok",
      });
      return { text: `已更新工作状态本（rev ${nb.rev}，共 ${nb.content.length} 字）。` };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }
  if (tool === "bot_verify_delegation") {
    if (!conv.botId) return fail("当前对话不是 Bot 对话。");
    const grant = getDelegationGrant(convKey);
    if (!grant || !grant.approvedViaCard || grant.targetBotId !== conv.botId) {
      return {
        text: JSON.stringify({
          verified: false,
          reason: "当前会话不存在经平台跨 Bot 授权卡批准的有效委托凭据。",
        }),
      };
    }
    const now = Date.now();
    const localNow = formatDateTime(now);
    return {
      text: JSON.stringify({
        verified: true,
        grant_id: grant.grantId,
        approved_via_card: true,
        approved_at: new Date(grant.approvedAt).toISOString(),
        current_date: localNow.slice(0, 10),
        current_time: `${localNow}（${serverTimeZone()}）`,
        mode: grant.mode,
        source_bot: { id: grant.fromBotId, name: grant.fromBotName },
        target_bot: { id: grant.targetBotId, name: grant.targetBotName },
        requester: {
          id: grant.requesterId,
          name: grant.requesterName,
          is_bot_owner: grant.requesterIsOwner,
          role: grant.requesterIsOwner ? "owner" : "shared_member",
        },
        approved_instruction: grant.instruction,
      }),
    };
  }
  if (tool === "bot_delegate") {
    if (!conv.botId) return fail("当前对话不是 Bot 对话。");
    if (inTaskTurn || inEventTurn) return fail("后台定时任务或事件分析轮次不能发起跨 Bot 委托。");
    const targetId = typeof args.target_bot_id === "string" ? args.target_bot_id.trim() : "";
    const instruction = typeof args.instruction === "string" ? args.instruction.trim() : "";
    if (!targetId) {
      const others = listDelegatableBots(user.id, conv.botId);
      if (!others.length) return { text: "当前没有其他可委托的可用 Bot。" };
      return {
        text: `可委托的 Bot（共 ${others.length} 个）：\n${others
          .map((b) => {
            const memos = [
              ...(b.writableMemos.length ? [`可读写笔记库：${b.writableMemos.join("、")}`] : []),
              ...(b.readableMemos.length ? [`可读笔记库：${b.readableMemos.join("、")}`] : []),
            ].join("；");
            return `- [${b.id}] **${b.name}**（专家：${b.expertName} · 权限：${b.accessLabel}${b.isShared ? " · 共享" : ""}${memos ? ` · ${memos}` : ""}）${b.soul ? `\n  职责：${b.soul.slice(0, 100)}` : ""}`;
          })
          .join("\n")}`,
      };
    }
    if (!instruction) return fail("请提供要委托的查询或任务说明（instruction）。");
    const wait = args.wait !== false;
    const mode = args.mode === "main" ? "main" : "isolated";
    let checked;
    try {
      checked = validateDelegation({ userId: user.id, fromConvKey: convKey, fromBotId: conv.botId, targetBotId: targetId });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    const { targetInfo } = checked;
    const memoLine = [
      ...(targetInfo.writableMemos.length ? [`可读写：${targetInfo.writableMemos.join("、")}`] : []),
      ...(targetInfo.readableMemos.length ? [`只读：${targetInfo.readableMemos.join("、")}`] : []),
    ].join("；");
    const detail = [
      `**目标 Bot**：${targetInfo.name}（专家：${targetInfo.expertName} · 权限：${targetInfo.accessLabel}）`,
      ...(memoLine ? [`**目标可用笔记/资料库**：${memoLine}`] : []),
      `**执行方式**：${mode === "isolated" ? "独立隔离会话（不打断对方主聊）" : "发往目标 Bot 主对话"} · ${wait ? "同步等待结果回传" : "异步派发（不等待回传）"}`,
      "**隐私边界**：只转发下方任务文字，不转发当前对话的私人记忆；目标 Bot 遇到高危操作仍会按其自身权限弹授权卡。",
      "",
      "**委托内容**：",
      ...instruction.split("\n").map((l) => `> ${l}`),
    ].join("\n");
    const ok = await confirm(convKey, `跨 Bot 协助：请求「${targetInfo.name}」`, detail);
    if (!ok) return fail("用户没有同意本次跨 Bot 委托。");

    try {
      const res = await executeBotDelegation({
        userId: user.id,
        fromConvKey: convKey,
        fromBotId: conv.botId,
        targetBotId: targetId,
        instruction,
        wait,
        mode,
        approvedViaCard: true,
      });
      if (!res.waited) {
        return { text: `已将任务异步派发给 Bot「${res.targetBotName}」（会话 ${res.targetConvKey}），对方正在处理。` };
      }
      if (!res.ok) {
        return fail(`Bot「${res.targetBotName}」未能完成协助：${res.error ?? "未知错误"}（会话 ${res.targetConvKey}）`);
      }
      return {
        text: `【来自 Bot「${res.targetBotName}」的回复（会话 ${res.targetConvKey}）】\n\n${res.reply}`,
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  // ---------- 群组发现与跨群组投递（所有 Bot 对话可用） ----------
  if (tool === "list_channels") {
    const list = listBotChannelsForUser(user.id);
    if (!list.length) return { text: "当前用户还没有创建或加入任何 Bot 群组。" };
    const lines = list.map(({ channel, bots }) => {
      const botNames = bots
        .map((cb) => {
          const b = getBot(cb.botId);
          return b ? `${b.name}${channel.leadBotId === b.id ? "(负责人)" : ""}[${b.id}]` : cb.botId;
        })
        .join("、");
      return `- [${channel.id}] **#${channel.name}**${channel.title ? `（${channel.title}）` : ""}${channel.cwd ? ` · 目录：\`${channel.cwd}\`` : ""}\n  成员：${botNames || "（暂无成员）"}${channel.instructions ? `\n  指令：${channel.instructions.slice(0, 140)}` : ""}`;
    });
    return { text: `可用 Bot 群组（共 ${list.length} 个）：\n${lines.join("\n")}` };
  }
  if (tool === "send_to_channel") {
    if (inTaskTurn || inEventTurn) return fail("后台定时任务或事件分析轮次不能主动跨群组投递任务。");
    const targetChId = typeof args.channel_id === "string" ? args.channel_id.trim() : "";
    const brief = typeof args.text === "string" ? args.text.trim() : "";
    if (!targetChId || !brief) return fail("请提供目标群组 channel_id 和完整任务说明 text。");
    const targetBotIds = Array.isArray(args.target_bot_ids)
      ? args.target_bot_ids.map((s) => String(s).trim()).filter(Boolean)
      : undefined;
    const wait = args.wait === true;
    const fromBot = conv.botId ? getBot(conv.botId) : undefined;
    try {
      const res = await executeSendToChannel({
        userId: user.id,
        ...(fromBot ? { fromBotName: fromBot.name } : {}),
        channelId: targetChId,
        text: brief,
        ...(targetBotIds?.length ? { targetBotIds } : {}),
        wait,
      });
      if (wait && res.results?.length) {
        return {
          text: `已投递到群组「#${res.channelName}」并收到回复：\n\n${res.results
            .map((r) => `【${r.botName}（${r.ok ? "完成" : "出错"}）】\n${r.text}`)
            .join("\n\n---\n\n")}`,
        };
      }
      return { text: `已将任务简报投递到群组「#${res.channelName}」（消息 ${res.messageId}），已分派给 ${res.botIds.length} 位成员处理。` };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  // ---------- 群组内专属协作、记忆与状态本工具 ----------
  if (tool.startsWith("channel_")) {
    if (conv.botRole !== "channel" || !conv.botChannelId || !conv.botId) {
      return fail("该工具仅可在 Bot 群组会话中使用。");
    }
    const chId = conv.botChannelId;
    const ch = getBotChannel(chId);
    if (!ch || ch.archivedAt) return fail("当前群组不存在或已归档。");

    if (tool === "channel_history") {
      const topicId = conv.key.split(":topic:")[1];
      const msgId = typeof args.message_id === "string" ? args.message_id.trim() : "";
      if (msgId) {
        const m = getChannelMessage(msgId);
        if (!m || m.channelId !== chId || !channelContextVisible(m, topicId)) return fail("找不到指定的群组消息。");
        return { text: `[#${m.seq} | ${m.id} | ${m.authorName} (${m.authorKind})]\n${m.text}` };
      }
      const beforeSeq = typeof args.before_seq === "number" && Number.isFinite(args.before_seq) ? Math.floor(args.before_seq) : undefined;
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 20;
      const msgs = listChannelContext(chId, { topicId, beforeSeq, limit });
      if (!msgs.length) return { text: "没有更早的群组消息了。" };
      return {
        text: msgs
          .map((m) => `[#${m.seq} | ${m.id} | ${m.authorName} (${m.authorKind})]\n${m.text.slice(0, 2000)}`)
          .join("\n\n---\n\n"),
      };
    }

    if (tool === "channel_memories") {
      const list = listChannelMemories(chId);
      if (!list.length) return { text: `群组「#${ch.name}」目前没有保存专属记忆。` };
      return {
        text: list
          .map((m) => {
            const tags = [m.tier === "core" ? "核心" : "活跃", m.kind === "constraint" ? "禁区" : m.kind === "preference" ? "偏好" : ""].filter(Boolean).join("·");
            return `- [${m.id}]（${tags}）${m.text}`;
          })
          .join("\n"),
      };
    }

    if (tool === "channel_remember") {
      const content = typeof args.text === "string" ? args.text.trim() : "";
      if (!content) return fail("请提供要记住的内容（text）。");
      try {
        const validUntil = parseDay(args.valid_until);
        const kind = args.kind !== undefined ? normalizeKind(args.kind) : undefined;
        const saved = addChannelMemory(chId, content, "agent", conv.botId, {
          ...(args.core === true ? { tier: "core" as const } : {}),
          ...(kind ? { kind } : {}),
          ...(validUntil ? { validUntil } : {}),
          conv: convKey,
          evidence: [{ convKey, at: Date.now() }],
        });
        return { text: `已保存群组专属记忆 [${saved.id}]：${saved.text}` };
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    }

    if (tool === "channel_update_memory") {
      const memId = typeof args.memory_id === "string" ? args.memory_id.trim() : "";
      const content = typeof args.text === "string" ? args.text.trim() : "";
      if (!memId || !content) return fail("请提供 memory_id 和更新后的 text。");
      try {
        const validUntil = parseDay(args.valid_until);
        const kind = args.kind !== undefined ? normalizeKind(args.kind) : undefined;
        const updated = updateChannelMemory(
          chId,
          memId,
          {
            text: content,
            ...(typeof args.core === "boolean" ? { tier: args.core ? "core" : "active" } : {}),
            ...(kind ? { kind } : {}),
            ...(validUntil ? { validUntil } : {}),
            evidence: [{ convKey, at: Date.now() }],
          },
          "agent",
        );
        return { text: `已更新群组记忆 [${updated.id}]：${updated.text}` };
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    }

    if (tool === "channel_search_memory") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return fail("请提供搜索关键词（query）。");
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.max(1, Math.min(30, Math.floor(args.limit))) : 10;
      const hits = searchChannelMemories(chId, query, { limit });
      if (!hits.length) return { text: `群组「#${ch.name}」的记忆里没有找到与「${query}」相关的内容。` };
      const tierName = { core: "核心", active: "活跃", archive: "归档" } as const;
      return {
        text: hits
          .map((h) =>
            h.item
              ? `- [${h.item.id}]（${tierName[h.item.tier]}）${localDate(h.item.observedAt ?? h.item.createdAt)}：${h.item.text}`
              : `- [${h.itemId}] 的旧内容（${localDate(h.changedAt ?? 0)} 改写前）：${h.oldText}`,
          )
          .join("\n"),
      };
    }

    if (tool === "channel_forget_memory") {
      const memId = typeof args.memory_id === "string" ? args.memory_id.trim() : "";
      if (!memId) return fail("请提供要删除的群组记忆 ID（memory_id）。");
      const removed = deleteChannelMemory(chId, memId, "agent");
      return removed ? { text: `已删除群组记忆 ${memId}（已移入回收站）。` } : fail("找不到指定的群组记忆。");
    }

    if (tool === "channel_read_notebook") {
      const nb = readChannelNotebook(chId);
      return { text: nb.content ? `群组状态本（rev ${nb.rev}）：\n\n${nb.content}` : "群组工作状态本当前为空。" };
    }

    if (tool === "channel_update_notebook") {
      const content = typeof args.content === "string" ? args.content : "";
      const nb = updateChannelNotebook(chId, content, `bot:${conv.botId}`);
      return { text: `已更新群组工作状态本（rev ${nb.rev}，共 ${nb.content.length} 字）。` };
    }

    if (tool === "channel_assign") {
      const targetBotId = typeof args.target_bot_id === "string" ? args.target_bot_id.trim() : "";
      const task = typeof args.task === "string" ? args.task.trim() : "";
      const expectedResult = typeof args.expected_result === "string" ? args.expected_result.trim() : undefined;
      const resources = Array.isArray(args.resources) ? args.resources.map((r) => String(r)).filter(Boolean) : undefined;
      const wait = args.wait !== false;
      if (!targetBotId || !task) return fail("请提供 target_bot_id 和 task。");
      try {
        if (!currentChannelRunOf(convKey)?.taskId) return fail("当前没有可派单的群组任务。");
        const deps = args.depends_on ?? [];
        if (!Array.isArray(deps) || deps.some(id => typeof id !== "string" || !id.trim())) return fail("depends_on 应为前置任务 ID 数组。");
        const res = await executeChannelAssign({
          dependsOn: deps,
          channelId: chId,
          fromBotId: conv.botId,
          fromConvKey: convKey,
          targetBotId,
          task,
          ...(expectedResult ? { expectedResult } : {}),
          ...(resources ? { resources } : {}),
          wait,
        });
        if (!res.waited) return { text: res.text };
        if (!res.ok) return fail(`成员执行子任务（${res.taskId}）失败：${res.error || res.text}`);
        return { text: `【群组子任务 ${res.taskId} 结果（消息 ${res.messageId}）】\n\n${res.text}` };
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    }

    if (tool === "channel_transfer") {
      const targetBotId = typeof args.target_bot_id === "string" ? args.target_bot_id.trim() : "";
      const task = typeof args.task === "string" ? args.task.trim() : "";
      const expectedResult = typeof args.expected_result === "string" ? args.expected_result.trim() : undefined;
      const resources = Array.isArray(args.resources) ? args.resources.map((r) => String(r)).filter(Boolean) : undefined;
      if (!targetBotId || !task) return fail("请提供 target_bot_id 和 task。");
      try {
        const res = await executeChannelTransfer({
          channelId: chId,
          fromBotId: conv.botId,
          fromConvKey: convKey,
          targetBotId,
          task,
          ...(expectedResult ? { expectedResult } : {}),
          ...(resources ? { resources } : {}),
        });
        return { text: `已将任务整单转交给成员 ${targetBotId}（任务 ${res.taskId}，消息 ${res.messageId}）。你现在可以简短告知已转交并结束本轮回复。` };
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    }

    if (tool === "channel_reply") {
      const targetBotId = typeof args.target_bot_id === "string" ? args.target_bot_id.trim() : "";
      const text = typeof args.text === "string" ? args.text.trim() : "";
      const messageId = typeof args.message_id === "string" ? args.message_id.trim() : undefined;
      if (!targetBotId || !text) return fail("请提供 target_bot_id 和追问内容 text。");
      try {
        const res = await executeChannelReply({
          channelId: chId,
          fromBotId: conv.botId,
          fromConvKey: convKey,
          targetBotId,
          ...(messageId ? { messageId } : {}),
          text,
        });
        if (!res.ok) return fail(`成员未能回答追问：${res.error || res.answer}`);
        return { text: `【成员回复（消息 ${res.messageId}）】\n\n${res.answer}` };
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    }
  }

  const tz = taskTimeZone(user.id);
  if (tool === "list_tasks") {
    const tasks = listTasks(user.id);
    const head = `现在是 ${formatDateTime(now, tz)}（${tz}）。`;
    if (tasks.length === 0) return { text: `${head}用户还没有定时任务。` };
    return { text: `${head}用户有 ${tasks.length} 个定时任务（最多 ${TASKS_PER_USER} 个）：\n\n${tasks.map((t) => describeTask(t, convKey, tz)).join("\n")}` };
  }

  if (inTaskTurn || inEventTurn || inDelegationTurn) return fail("这一轮是后台自动任务、事件分析或跨 Bot 协助在运行，不能新建、修改或删除定时任务或事件监听。需要的话告诉用户，让他来操作。");

  if (tool === "bot_create_webhook_trigger") {
    if (!conv.botId) return fail("当前对话不是 Bot 对话。");
    const name = String(args.name ?? "").trim();
    if (!name) return fail("请填写监听名称（name）。");
    const mode = args.mode === "analyze_and_notify" || args.mode === "record_only" ? args.mode : "notify_direct";
    const severity = args.severity === "urgent" ? "urgent" : "normal";
    const matchOp =
      args.match_op === "equals" || args.match_op === "not_equals" || args.match_op === "status_changed" ? args.match_op : "any";
    const matchPath = typeof args.match_path === "string" && args.match_path.trim() ? args.match_path.trim() : "status";
    const matchValue = typeof args.match_value === "string" ? args.match_value.trim() : "";
    const cooldownSec = typeof args.cooldown_sec === "number" && Number.isFinite(args.cooldown_sec) ? Math.max(0, Math.round(args.cooldown_sec)) : 60;
    const analysisPrompt = typeof args.analysis_prompt === "string" ? args.analysis_prompt.trim() : "";

    const detail = [
      `**监听名称**：${name}`,
      `**响应方式**：${mode === "notify_direct" ? "0-Token 规则直推" : mode === "analyze_and_notify" ? "AI 分析后推送" : "仅记录"}`,
      `**提醒级别**：${severity === "urgent" ? "紧急（穿透安静时段）" : "普通"}`,
      `**匹配规则**：字段 \`${matchPath}\` · ${matchOp}${matchValue ? ` = \`${matchValue}\`` : ""} · 冷却 ${cooldownSec}s`,
      "**安全说明**：Webhook 密钥绝不会向模型暴露；创建后请在 Bot 抽屉「例行与监听」中点击「轮换密钥」查看并复制一次。",
    ].join("\n");
    const ok = await confirm(convKey, `创建 Webhook 监听「${name}」`, detail);
    if (!ok) return fail("用户没有同意创建 Webhook 监听。");
    try {
      const { trigger } = createTrigger(user.id, conv.botId, {
        name,
        kind: "webhook",
        mode,
        severity,
        config: {
          statusPath: matchPath,
          matchOp,
          matchValue,
          cooldownSec,
          ...(analysisPrompt ? { analysisPrompt } : {}),
        },
        enabled: true,
      });
      recordBotActivity({
        botId: conv.botId,
        convKey,
        actor: `user:${user.id}`,
        kind: "trigger",
        summary: `通过对话创建 Webhook 监听「${trigger.name}」`,
        outcome: "ok",
      });
      // 严禁把 secret 返回给模型
      return {
        text: JSON.stringify({
          triggerId: trigger.id,
          name: trigger.name,
          webhookPath: `/api/bot-hooks/${trigger.id}`,
          secretExposedToModel: false,
          nextStepForUser: "请用户在右侧 Bot 抽屉「例行与监听」找到该监听，点击「轮换密钥」生成并复制 Bearer Token。",
        }),
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  if (tool === "create_task") {
    if (listTasks(user.id).length >= TASKS_PER_USER) return fail(`用户已经有 ${TASKS_PER_USER} 个定时任务了，到上限了，请他先删掉几个。`);
    let schedule: TaskSchedule;
    try {
      schedule = scheduleArg(args.schedule, now, tz);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) return fail("prompt 不能为空。");
    const dedicated = args.reply_to === "dedicated";
    // 专用对话也用这条对话的专家
    const expertName = hub.expertBadge(conv).name;
    const input: TaskInput = {
      title: args.title,
      prompt,
      schedule,
      notify: args.notify === "always" ? "always" : "smart",
      ...(pushArg(args.push) ? { push: pushArg(args.push) } : {}),
      target: dedicated ? { kind: "dedicated" } : { kind: "conv", key: convKey },
      expert: expertIdOf(conv),
      cwd: conv.cwd,
      ...(conv.botId ? { botId: conv.botId } : {}),
      ...(args.fresh_context === true ? { freshContext: true } : {}),
      ...(typeof args.goal_condition === "string" && args.goal_condition.trim() ? { goalCondition: args.goal_condition.trim() } : {}),
    };
    const title = String(args.title ?? "").trim() || prompt.replace(/\s+/g, " ").slice(0, 60);
    const ok = await confirm(
      convKey,
      `新建定时任务「${title}」`,
      card(
        {
          schedule,
          notify: String(input.notify),
          push: (input.push as PushChannel[] | undefined) ?? DEFAULT_PUSH,
          where: dedicated ? "单独开一条对话" : "这条对话",
          ...(dedicated ? { expert: expertName } : {}),
          // agent 建的专用对话任务一律从默认开始，要放宽只能用户到页面上改
          permission: dedicated ? "默认（要放宽到定时任务页面上改）" : permissionLine(hub.permissionOf(conv), true),
          context: contextLine({ fresh: args.fresh_context === true, dedicated }),
          prompt,
        },
        now,
        tz,
      ),
    );
    if (!ok) return fail("用户没有同意，任务没有建。");
    if (taskTimeZone(user.id) !== tz) return fail("确认期间任务时区已改变，请按新时区重新确认。");
    try {
      const task = createTask(user.id, input, "agent");
      return {
        text: `已建好 [${task.id}]「${task.title}」：${describeSchedule(task.schedule, tz)}，${task.nextRunAt ? `下次 ${formatDateTime(task.nextRunAt, tz)}` : "没有下次"}。用户可以在网页侧栏「定时任务」里查看和修改。`,
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  const id = String(args.id ?? "").trim();
  const task = getTask(user.id, id);
  if (!task) return fail(`没有 id 为 ${id} 的定时任务。先用 list_tasks 看看。`);

  if (tool === "delete_task") {
    // 删了就找不回来：也要用户点一下（只是暂停的话不用问，见下面）
    const ok = await confirm(
      convKey,
      `删除定时任务「${task.title}」`,
      `${card({ schedule: task.schedule, prompt: task.prompt }, now, tz)}\n\n删除后不会再运行，之前运行的结果还留在对话里。`,
    );
    if (!ok) return fail("用户没有同意，任务没有删。");
    // 等用户点卡片的时候，任务可能已经在网页上删掉了
    if (!deleteTask(user.id, task.id)) return fail("这个任务已经不在了。");
    forgetTask(task);
    return { text: `已删掉「${task.title}」。` };
  }

  if (tool === "update_task") {
    const patch: TaskInput = {};
    try {
      if (args.schedule !== undefined) patch.schedule = scheduleArg(args.schedule, now, tz);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    if (args.title !== undefined) patch.title = args.title;
    if (args.prompt !== undefined) patch.prompt = args.prompt;
    if (args.notify !== undefined) patch.notify = args.notify;
    if (pushArg(args.push)) patch.push = pushArg(args.push);
    if (args.enabled !== undefined) patch.enabled = args.enabled === true;
    if (args.fresh_context !== undefined) patch.freshContext = args.fresh_context === true;
    if (args.goal_condition !== undefined) patch.goalCondition = args.goal_condition;
    if (Object.keys(patch).length === 0) return fail("没有要改的字段。");
    // 只是暂停：不会让它多跑什么，不用问
    const pauseOnly = Object.keys(patch).length === 1 && patch.enabled === false;
    const restoring = !!task.freshContext && patch.freshContext === false;
    if (!pauseOnly) {
      const ok = await confirm(
        convKey,
        `修改定时任务「${task.title}」`,
        card(
          {
            ...(patch.schedule ? { schedule: patch.schedule as TaskSchedule } : {}),
            ...(patch.notify !== undefined ? { notify: String(patch.notify) } : {}),
            ...(patch.push !== undefined ? { push: patch.push as PushChannel[] } : {}),
            permission: taskPermissionLine(task),
            ...(patch.freshContext !== undefined ? { context: contextLine({ fresh: patch.freshContext === true, dedicated: task.target.kind === "dedicated" }) } : {}),
            ...(patch.enabled !== undefined ? { enabled: patch.enabled === true } : {}),
            ...(patch.prompt !== undefined ? { prompt: String(patch.prompt) } : {}),
          },
          now,
          tz,
        ) + (patch.title !== undefined ? `\n\n**新名称**：${String(patch.title)}` : "") + (restoring ? `\n\n${KEEP_CONTEXT_NOTE}` : ""),
      );
      if (!ok) return fail("用户没有同意，任务没有改。");
      if (patch.schedule && taskTimeZone(user.id) !== tz) return fail("确认期间任务时区已改变，请按新时区重新确认。");
    }
    try {
      const updated = updateTask(user.id, task.id, patch);
      return {
        text: `已改好「${updated.title}」：${describeSchedule(updated.schedule, tz)}，${updated.enabled && updated.nextRunAt ? `下次 ${formatDateTime(updated.nextRunAt, tz)}` : "已暂停"}。${restoring ? `告诉用户：${KEEP_CONTEXT_NOTE}` : ""}`,
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }
  return fail(`没有工具 ${tool}`);
}

let server: net.Server | null = null;

export function startTasksBridge(): void {
  if (server) return;
  if (process.platform !== "win32") {
    fs.mkdirSync(path.dirname(tasksSocketPath), { recursive: true, mode: 0o700 });
    fs.rmSync(tasksSocketPath, { force: true });
  }
  server = net.createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const n = buf.indexOf("\n");
      if (n < 0) {
        // 技能工具会带着整份 SKILL.md 和附带文件过来，放宽到 8MB
        if (buf.length > 8 * 1024 * 1024) sock.destroy();
        return;
      }
      const line = buf.slice(0, n);
      buf = "";
      void (async () => {
        let reply: Reply;
        try {
          const req = JSON.parse(line) as { user?: string; conv?: string; sig?: string; tool?: string; args?: Record<string, unknown> };
          const userId = String(req.user ?? "");
          const convKey = String(req.conv ?? "");
          if (!verifyTaskCaller(userId, convKey, String(req.sig ?? ""))) {
            reply = fail("身份校验没通过（agent-loft 可能重启过），开个新会话再试。");
          } else {
            reply = await call(userId, convKey, String(req.tool ?? ""), req.args && typeof req.args === "object" ? req.args : {});
          }
        } catch (err) {
          console.error("[定时任务] 处理工具调用出错:", err);
          reply = fail(err instanceof Error ? err.message : String(err));
        }
        if (!sock.destroyed) sock.end(`${JSON.stringify(reply)}\n`);
      })();
    });
  });
  server.on("error", (err) => console.error(`[定时任务] 工具通道出错（agent 暂时用不了定时任务工具）：${err.message}`));
  server.listen(tasksSocketPath, () => {
    if (process.platform === "win32") return;
    try {
      fs.chmodSync(tasksSocketPath, 0o600);
    } catch {
      // 改不了权限也不影响：调用都要带签名
    }
  });
}

export function stopTasksBridge(): Promise<void> {
  server?.close();
  server = null;
  if (process.platform !== "win32") fs.rmSync(tasksSocketPath, { force: true });
  return closeMcpHub();
}
