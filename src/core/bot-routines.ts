// Bot 统一「例行与监听（Routines）」视图与自然语言一句解析器：
//   - 后端仍沿用定时任务（tasks）、事件触发器（bot_triggers）与周期巡检（heartbeat）三套存储，
//     在这里投影为统一的 4 段式自然语言清单（What / Starts / Does / Until）与 5 级状态分带；
//   - 提供只读自然语言解析接口（parseRoutineSentence），绝不直接落库，先返回结构化草案供用户确认。
import type { Bot, BotMember } from "./bots.js";
import { tasksOfBotForUser } from "./bots.js";
import { listTriggers, redactTrigger, type BotTrigger } from "./bot-triggers.js";
import { Temporal } from "@js-temporal/polyfill";
import { describeSchedule, formatDateTime, nextRun, serverTimeZone, taskTimeZone, type TaskSchedule } from "./task-schedule.js";
import type { Task } from "./tasks.js";

export type RoutineItemKind = "schedule" | "goal" | "trigger" | "checkin";
export type RoutineStatus = "running" | "warning" | "active" | "paused" | "completed";

export type BotRoutineItem = {
  id: string;
  kind: RoutineItemKind;
  title: string;
  /** 1=运行中 2=异常警告 3=启用且有下次时间 4=启用事件驱动 5=已暂停或已完成 */
  band: 1 | 2 | 3 | 4 | 5;
  status: RoutineStatus;
  fact: string;
  parts: {
    what: string;
    starts: string;
    does: string;
    until: string;
  };
  nextAt?: number;
  taskId?: string;
  triggerId?: string;
  triggerKind?: BotTrigger["kind"];
  goalCondition?: string;
  goalProgress?: string;
  enabled: boolean;
};

function taskToRoutine(t: Task): BotRoutineItem {
  const tz = taskTimeZone(t.owner);
  const isGoal = !!t.goalCondition;
  const last = t.runs[0];
  const isRunning = last?.status === "running";
  const isWarn = last?.status === "error" || last?.status === "interrupted";
  const isCompleted = isGoal && t.goalStatus === "completed";

  let band: 1 | 2 | 3 | 4 | 5;
  let status: RoutineStatus;
  let fact: string;
  if (isRunning) {
    band = 1;
    status = "running";
    fact = "正在运行中…";
  } else if (isWarn && t.enabled) {
    band = 2;
    status = "warning";
    fact = last?.note ? `上次出错：${last.note}` : "上次运行异常";
  } else if (isCompleted) {
    band = 5;
    status = "completed";
    fact = t.goalProgress ? `目标已达成：${t.goalProgress}` : "目标已达成并自动停止";
  } else if (!t.enabled) {
    band = 5;
    status = "paused";
    fact = "已暂停";
  } else {
    band = 3;
    status = "active";
    fact = t.nextRunAt ? `下次：${formatDateTime(t.nextRunAt, tz)}（${tz}）` : describeSchedule(t.schedule, tz);
  }

  return {
    id: t.id,
    kind: isGoal ? "goal" : "schedule",
    title: t.title,
    band,
    status,
    fact,
    parts: {
      what: t.prompt.replace(/\s+/g, " ").slice(0, 120),
      starts: describeSchedule(t.schedule, tz),
      does: t.notify === "always" ? "每次运行并主动汇报" : "按需判断，有更新才提醒",
      until: isGoal ? `达成条件后自动停止：${t.goalCondition}` : "直到你手动暂停或删除",
    },
    ...(t.nextRunAt ? { nextAt: t.nextRunAt } : {}),
    taskId: t.id,
    ...(t.goalCondition ? { goalCondition: t.goalCondition } : {}),
    ...(t.goalProgress ? { goalProgress: t.goalProgress } : {}),
    enabled: t.enabled,
  };
}

function triggerToRoutine(t: BotTrigger): BotRoutineItem {
  const hasErr = !!t.cursorState.lastError;
  let band: 1 | 2 | 3 | 4 | 5;
  let status: RoutineStatus;
  let fact: string;
  if (!t.enabled) {
    band = 5;
    status = "paused";
    fact = "已停用";
  } else if (hasErr) {
    band = 2;
    status = "warning";
    fact = `最近检查异常：${t.cursorState.lastError}`;
  } else if (t.kind === "http_poll") {
    band = 3;
    status = "active";
    fact = `每 ${t.config.intervalMin ?? 30} 分钟零成本轮询`;
  } else {
    band = 4;
    status = "active";
    fact = t.kind === "webhook" ? "等待外部 Webhook 推送" : "监听本机内部备份事件";
  }

  const starts =
    t.kind === "http_poll"
      ? `每 ${t.config.intervalMin ?? 30} 分钟轮询 ${t.config.url ?? ""}`
      : t.kind === "webhook"
        ? `收到 Webhook（${t.config.matchOp ?? "any"}${t.config.matchValue ? `=${t.config.matchValue}` : ""}）`
        : "本机数据库备份结束时";
  const does =
    t.mode === "notify_direct"
      ? "0-Token 规则直推"
      : t.mode === "analyze_and_notify"
        ? "派生隔离会话 AI 分析并提醒"
        : "仅记录到事件收件箱";

  return {
    id: t.id,
    kind: "trigger",
    title: t.name,
    band,
    status,
    fact,
    parts: {
      what: t.config.analysisPrompt || t.name,
      starts,
      does,
      until: "持续监听直到你停用",
    },
    triggerId: t.id,
    triggerKind: t.kind,
    enabled: t.enabled,
  };
}

export function listBotRoutines(userId: string, bot: Bot, membership: BotMember): BotRoutineItem[] {
  const items: BotRoutineItem[] = [];
  for (const t of tasksOfBotForUser(bot, membership, userId)) {
    items.push(taskToRoutine(t));
  }
  for (const trg of listTriggers(bot.id).map(redactTrigger)) {
    items.push(triggerToRoutine(trg));
  }
  if (bot.heartbeat.enabled || bot.heartbeat.prompt.trim()) {
    const enabled = bot.heartbeat.enabled;
    items.push({
      id: `heartbeat:${bot.id}`,
      kind: "checkin",
      title: "周期自主巡检（Heartbeat）",
      band: enabled ? 3 : 5,
      status: enabled ? "active" : "paused",
      fact: enabled ? `每 ${bot.heartbeat.intervalMin} 分钟预检，无事静默` : "已关闭",
      parts: {
        what: bot.heartbeat.prompt.trim() || "检查工作状态本与近期事件中的到期/未闭环事项",
        starts: `每 ${bot.heartbeat.intervalMin} 分钟`,
        does: "零成本预检，有需要才主动提醒",
        until: "持续巡检直到关闭",
      },
      enabled,
    });
  }

  return items.sort((a, b) => {
    if (a.band !== b.band) return a.band - b.band;
    if (a.band === 3 && a.nextAt && b.nextAt && a.nextAt !== b.nextAt) return a.nextAt - b.nextAt;
    return 0;
  });
}

// ---------- 自然语言一句解析（只读，不落库） ----------

export type ParsedRoutineDraft =
  | {
      draftKind: "task";
      title: string;
      prompt: string;
      schedule?: TaskSchedule;
      scheduleText?: string;
      notify: "smart" | "always";
      goalCondition?: string;
    }
  | {
      draftKind: "trigger";
      name: string;
      triggerKind: "webhook" | "http_poll";
      mode: "notify_direct" | "analyze_and_notify" | "record_only";
      severity: "normal" | "urgent";
      url?: string;
      intervalMin?: number;
      matchOp?: "any" | "equals" | "not_equals" | "status_changed";
      matchValue?: string;
      analysisPrompt?: string;
    };

export type RoutineParseResult =
  | { outcome: "ready"; draft: ParsedRoutineDraft; summary: string }
  | { outcome: "needsMore"; missing: "schedule" | "url" | "prompt"; detail: string; draft: ParsedRoutineDraft }
  | { outcome: "refused"; detail: string };

const CN_WEEKDAY: Record<string, number> = {
  日: 0,
  天: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
};

function parseTimeHHMM(text: string): string | undefined {
  // 匹配 09:30 / 9:05 / 晚上9点 / 上午9点半 / 下午3点15分
  const colon = /(上午|早上|凌晨|中午|下午|晚上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(text);
  if (colon) {
    let h = Number(colon[2]);
    const m = Number(colon[3]);
    const period = colon[1] ?? "";
    if ((period === "下午" || period === "晚上") && h >= 1 && h < 12) h += 12;
    if (period === "中午" && h >= 1 && h <= 6) h += 12;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  }
  const cn = /(上午|早上|凌晨|中午|下午|晚上)?\s*(\d{1,2})\s*[点时](半|(\d{1,2})\s*分?)?/.exec(text);
  if (cn) {
    let h = Number(cn[2]);
    const m = cn[3] === "半" ? 30 : cn[4] ? Number(cn[4]) : 0;
    const period = cn[1] ?? "";
    if ((period === "下午" || period === "晚上") && h >= 1 && h < 12) h += 12;
    if (period === "中午" && h >= 1 && h <= 6) h += 12;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  }
  if (/早[上晨]|明早|上午/.test(text)) return "09:00";
  if (/中午/.test(text)) return "12:00";
  if (/下午/.test(text)) return "15:00";
  if (/晚上|晚间/.test(text)) return "20:00";
  return undefined;
}

function parseScheduleFromSentence(text: string, now: number, tz: string): TaskSchedule | undefined {
  const time = parseTimeHHMM(text) ?? "09:00";
  const hasExplicitTime = parseTimeHHMM(text) !== undefined;

  // 相对一次性：30分钟后 / 2小时后
  const relMin = /(\d{1,4})\s*(?:分钟|分|min|mins|minutes?)\s*(?:后|之后|later)/i.exec(text);
  if (relMin) {
    const mins = Math.max(1, Number(relMin[1]));
    return { kind: "once", at: now + mins * 60_000 };
  }
  const relHour = /(\d{1,3})\s*(?:小时|钟头|hours?|hrs?)\s*(?:后|之后|later)/i.exec(text);
  if (relHour) {
    const hrs = Math.max(1, Number(relHour[1]));
    return { kind: "once", at: now + hrs * 3600_000 };
  }

  // 明天 / 明早
  if (/明天|明早|tomorrow/i.test(text)) {
    const tomorrow = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(tz).toPlainDate().add({ days: 1 });
    const local = tomorrow.toPlainDateTime(time);
    const at = local.toZonedDateTime(tz);
    if (!at.toPlainDateTime().equals(local)) return undefined;
    return { kind: "once", at: at.epochMilliseconds };
  }

  // 每 N 小时
  const hourly = /每\s*(\d{1,2})?\s*(?:个?小时|钟头)|every\s+(\d{1,2})?\s*hours?/i.exec(text);
  if (hourly) {
    const every = Math.max(1, Math.min(23, Number(hourly[1] || hourly[2] || 1)));
    return { kind: "hourly", every, minute: 0 };
  }

  // 每月 N 号
  const monthly = /每月\s*(\d{1,2})\s*[号日]?|monthly\s+on\s+(\d{1,2})/i.exec(text);
  if (monthly) {
    const day = Math.max(1, Math.min(31, Number(monthly[1] || monthly[2])));
    return { kind: "monthly", day, time };
  }

  // 工作日
  if (/工作日|周一到周五|周一至周五|weekdays?/i.test(text)) {
    return { kind: "weekdays", time };
  }

  // 每周 X（支持多选，如 每周一、三、五）
  const weekly = /每(?:周|星期)([一二三四五六日天、,，和\s]+)/.exec(text);
  if (weekly) {
    const days = [...new Set([...weekly[1]!].map((ch) => CN_WEEKDAY[ch]).filter((n): n is number => n !== undefined))].sort();
    if (days.length) return { kind: "weekly", days, time };
  }

  // 每天 / 每日
  if (/每天|每日|天天|every\s*day|daily/i.test(text)) {
    return { kind: "daily", time };
  }

  // 仅写了具体时间（如 "9:30 帮我检查..."）→ 默认按每天建议
  if (hasExplicitTime && /(提醒|检查|汇总|发送|汇报|巡检|整理|监控|查看)/.test(text)) {
    return { kind: "daily", time };
  }

  return undefined;
}

function extractGoalCondition(text: string): string | undefined {
  const patterns = [
    /(?:直到|直至)([^，。；\n]{2,120})/,
    /达成([^，。；\n]{2,120})后(?:自动)?停止/,
    /(?:目标|完成条件)[：:]\s*([^\n。；]{2,120})/,
    /\buntil\s+([^,.;\n]{2,120})/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return undefined;
}

/** 只读自然语言解析：把一句话解析为定时任务 / 目标型任务 / 监听触发器草案 */
export function parseRoutineSentence(rawSentence: string, now = Date.now(), tz = serverTimeZone()): RoutineParseResult {
  const sentence = rawSentence.trim().replace(/\s+/g, " ");
  if (!sentence) return { outcome: "refused", detail: "请先输入一句话描述你想让 Bot 定期或监听做什么。" };
  if (sentence.length > 2000) return { outcome: "refused", detail: "输入内容过长（最多 2000 字）。" };

  const urgent = /紧急|立即告警|穿透安静|urgent/i.test(sentence);
  const urlMatch = /https?:\/\/[^\s，。；)）>]+/i.exec(sentence);

  // 1. Webhook 监听识别
  if (/\bwebhook\b|外部回调|告警回调/i.test(sentence) && !urlMatch) {
    const eq = /(?:等于|为|status\s*=\s*)([a-zA-Z0-9_-]+)/i.exec(sentence);
    const matchOp = eq ? "equals" : /变化|变更|changed/i.test(sentence) ? "status_changed" : "any";
    const mode = /仅记录|只记录/.test(sentence) ? "record_only" : /分析|排查|研判/.test(sentence) ? "analyze_and_notify" : "notify_direct";
    const name = sentence.slice(0, 40);
    const draft: ParsedRoutineDraft = {
      draftKind: "trigger",
      name,
      triggerKind: "webhook",
      mode,
      severity: urgent ? "urgent" : "normal",
      matchOp,
      ...(eq?.[1] ? { matchValue: eq[1] } : {}),
      ...(mode === "analyze_and_notify" ? { analysisPrompt: sentence } : {}),
    };
    return {
      outcome: "ready",
      draft,
      summary: `Webhook 监听「${name}」· ${mode === "notify_direct" ? "0-Token 直推" : mode === "analyze_and_notify" ? "AI 分析推送" : "仅记录"}`,
    };
  }

  // 2. HTTP 轮询监听识别（含 URL 且有监听/轮询/追踪意图）
  if (urlMatch && /(监听|监控|轮询|追踪|变化|watch|poll|monitor|release)/i.test(sentence)) {
    const minMatch = /每\s*(\d{1,4})\s*分钟/.exec(sentence);
    const hrMatch = /每\s*(\d{1,2})\s*小时/.exec(sentence);
    const intervalMin = minMatch
      ? Math.max(5, Math.min(1440, Number(minMatch[1])))
      : hrMatch
        ? Math.max(5, Math.min(1440, Number(hrMatch[1]) * 60))
        : 30;
    const mode = /仅记录|只记录/.test(sentence) ? "record_only" : /直推|直接通知|不分析/.test(sentence) ? "notify_direct" : "analyze_and_notify";
    const name = sentence.replace(urlMatch[0], "").replace(/\s+/g, " ").trim().slice(0, 40) || "HTTP 轮询监控";
    const draft: ParsedRoutineDraft = {
      draftKind: "trigger",
      name,
      triggerKind: "http_poll",
      mode,
      severity: urgent ? "urgent" : "normal",
      url: urlMatch[0],
      intervalMin,
      ...(mode === "analyze_and_notify" ? { analysisPrompt: sentence } : {}),
    };
    return {
      outcome: "ready",
      draft,
      summary: `HTTP 轮询「${name}」· 每 ${intervalMin} 分钟检查 ${urlMatch[0]}`,
    };
  }

  // 3. 定时任务 / 目标型任务（Goal）
  const schedule = parseScheduleFromSentence(sentence, now, tz);
  const goalCondition = extractGoalCondition(sentence);
  const notify: "smart" | "always" = /每次都提醒|每次提醒|每次汇报|总是提醒|always/i.test(sentence) ? "always" : "smart";
  const title = sentence.slice(0, 40);

  if (!schedule) {
    return {
      outcome: "needsMore",
      missing: "schedule",
      detail: "还没识别出运行时间或频率，请补充如「每天早上 9 点」「工作日 18:00」或「每 2 小时」。",
      draft: {
        draftKind: "task",
        title,
        prompt: sentence,
        notify,
        ...(goalCondition ? { goalCondition } : {}),
      },
    };
  }

  const next = nextRun(schedule, now, tz);
  if (next === undefined) {
    return {
      outcome: "needsMore",
      missing: "schedule",
      detail: "识别出的时间已过，请调整为未来的时间或周期频率。",
      draft: {
        draftKind: "task",
        title,
        prompt: sentence,
        schedule,
        scheduleText: describeSchedule(schedule, tz),
        notify,
        ...(goalCondition ? { goalCondition } : {}),
      },
    };
  }

  const scheduleText = describeSchedule(schedule, tz);
  return {
    outcome: "ready",
    draft: {
      draftKind: "task",
      title,
      prompt: sentence,
      schedule,
      scheduleText,
      notify,
      ...(goalCondition ? { goalCondition } : {}),
    },
    summary: `${goalCondition ? "目标任务" : "定时任务"}「${title}」· ${scheduleText}${goalCondition ? ` · 直到：${goalCondition}` : ""}`,
  };
}
