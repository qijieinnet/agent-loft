// 定时任务的「什么时候跑」：几种常用的结构化写法 + 自定义 cron，按任务主人的时区解释。
//
// 存结构化的而不是一律存 cron：界面上的「每天 / 工作日 / 每周…」能原样回填，描述也好写；
// 除「一次」以外都先换成 cron 再算下次时间，只有一条计算路径。

import { Temporal } from "@js-temporal/polyfill";
import { storedTaskTimeZone } from "./ui-prefs.js";

export type TaskSchedule =
  | { kind: "once"; at: number }
  | { kind: "daily"; time: string; times?: string[] }
  | { kind: "weekdays"; time: string; times?: string[] }
  /** days：0 = 周日 … 6 = 周六 */
  | { kind: "weekly"; days: number[]; time: string; times?: string[] }
  | { kind: "monthly"; day: number; time: string; times?: string[] }
  /** 每 every 小时一次，在第 minute 分（从 0 点起算：every=6 就是 0、6、12、18 点） */
  | { kind: "hourly"; every: number; minute: number }
  | { kind: "cron"; expr: string };

/** 两次运行至少隔这么久：太密了会把额度跑光 */
export const MIN_GAP_MS = 15 * 60_000;
/** 单个定时任务每天最多配置多少个执行时间 */
export const MAX_TIMES_PER_DAY = 24;
/** 「一次」最多排到多久以后 */
export const ONCE_MAX_MS = 366 * 86400_000;

export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function taskTimeZone(owner: string): string {
  return storedTaskTimeZone(owner) ?? serverTimeZone();
}

// ---------- cron ----------

type CronSpec = { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean };

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(raw: string, [min, max]: [number, number], name: string): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`cron 的${name}字段写得不对：${raw}`);
    const step = m[4] ? Number(m[4]) : 1;
    let lo = min;
    let hi = max;
    if (m[1] !== "*") {
      lo = Number(m[2]);
      // 「5/15」= 从 5 起每 15
      hi = m[3] !== undefined ? Number(m[3]) : m[4] ? max : lo;
    }
    if (step < 1 || lo < min || hi > max || lo > hi) throw new Error(`cron 的${name}字段超出范围：${raw}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("cron 要写 5 段：分 时 日 月 周，比如「0 2 * * *」是每天 2 点");
  const names = ["分钟", "小时", "日期", "月份", "星期"];
  const [minute, hour, dom, month, dowRaw] = fields.map((f, i) => parseField(f, RANGES[i]!, names[i]!));
  const dow = new Set([...dowRaw!].map((d) => d % 7));
  return { minute: minute!, hour: hour!, dom: dom!, month: month!, dow, domAny: fields[2] === "*", dowAny: fields[4] === "*" };
}

function dayMatches(spec: CronSpec, d: Temporal.PlainDate): boolean {
  const dom = spec.dom.has(d.day);
  const dow = spec.dow.has(d.dayOfWeek % 7);
  // 和标准 cron 一样：日期、星期都限定了的时候，满足其一就算
  if (spec.domAny && spec.dowAny) return true;
  if (spec.domAny) return dow;
  if (spec.dowAny) return dom;
  return dom || dow;
}

/** from 之后（不含）最近一次匹配的时刻；一年内都没有就是 undefined */
export function cronNext(spec: CronSpec, from: number, tz = serverTimeZone()): number | undefined {
  const start = Temporal.Instant.fromEpochMilliseconds(from).toZonedDateTimeISO(tz);
  const hours = [...spec.hour].sort((a, b) => a - b);
  const minutes = [...spec.minute].sort((a, b) => a - b);
  const limit = from + 400 * 86400_000;
  let date = start.toPlainDate();
  // 先在当地日历上匹配，再转成绝对时间。夏令时跳过不存在的时刻，回拨时只取第一次。
  for (let day = 0; day <= 400; day++, date = date.add({ days: 1 })) {
    if (!spec.month.has(date.month) || !dayMatches(spec, date)) continue;
    for (const hour of hours) {
      if (day === 0 && hour < start.hour) continue;
      for (const minute of minutes) {
        if (day === 0 && hour === start.hour && minute <= start.minute) continue;
        const local = date.toPlainDateTime({ hour, minute });
        const match = local.toZonedDateTime(tz);
        if (!match.toPlainDateTime().equals(local) || match.epochMilliseconds <= from) continue;
        return match.epochMilliseconds <= limit ? match.epochMilliseconds : undefined;
      }
    }
  }
  return undefined;
}

// ---------- 结构化写法 ----------

function parseTime(time: string): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? "").trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`时间要写成 HH:MM，比如 02:00（收到的是「${time}」）`);
  return [Number(m[1]), Number(m[2])];
}

function formatHM(h: number, m: number): string {
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function toMinutes(time: string): number {
  const [h, m] = parseTime(time);
  return h * 60 + m;
}

/** 读出一个带时间字段的计划所包含的全部执行时间（兼容旧数据的单 time 字段） */
export function scheduleTimes(s: Extract<TaskSchedule, { time: string }>): string[] {
  return s.times && s.times.length > 0 ? s.times : [s.time];
}

function normalizeTimes(rawTimes: unknown, rawTime: unknown): string[] {
  let list: unknown[];
  if (rawTimes !== undefined) {
    if (!Array.isArray(rawTimes)) throw new Error("执行时间列表格式不对");
    list = rawTimes.length > 0 ? rawTimes : rawTime !== undefined ? [rawTime] : [];
  } else if (rawTime !== undefined) {
    list = [rawTime];
  } else {
    list = [];
  }
  if (list.length === 0) throw new Error("至少需要设置一个执行时间");
  const unique = [...new Set(list.map((t) => {
    const [h, m] = parseTime(String(t ?? ""));
    return formatHM(h, m);
  }))].sort();
  if (unique.length > MAX_TIMES_PER_DAY) throw new Error(`最多只能设置 ${MAX_TIMES_PER_DAY} 个执行时间`);
  return unique;
}

function hasConsecutiveDays(s: Extract<TaskSchedule, { time: string }>): boolean {
  if (s.kind === "daily" || s.kind === "weekdays") return true;
  if (s.kind === "monthly") return false;
  const set = new Set(s.days);
  return s.days.some((d) => set.has((d + 1) % 7));
}

function checkTimesGap(s: Extract<TaskSchedule, { time: string }>): void {
  const times = scheduleTimes(s);
  if (times.length < 2) return;
  const minGapMin = MIN_GAP_MS / 60_000;
  const mins = times.map(toMinutes).sort((a, b) => a - b);
  for (let i = 1; i < mins.length; i++) {
    if (mins[i]! - mins[i - 1]! < minGapMin) {
      throw new Error(`太频繁了：两次运行至少要隔 ${minGapMin} 分钟`);
    }
  }
  if (hasConsecutiveDays(s)) {
    const wrapGap = 24 * 60 - mins[mins.length - 1]! + mins[0]!;
    if (wrapGap < minGapMin) {
      throw new Error(`太频繁了：两次运行至少要隔 ${minGapMin} 分钟`);
    }
  }
}

export function toCrons(s: Exclude<TaskSchedule, { kind: "once" }>): string[] {
  switch (s.kind) {
    case "daily":
      return scheduleTimes(s).map((t) => {
        const [h, m] = parseTime(t);
        return `${m} ${h} * * *`;
      });
    case "weekdays":
      return scheduleTimes(s).map((t) => {
        const [h, m] = parseTime(t);
        return `${m} ${h} * * 1-5`;
      });
    case "weekly": {
      const days = [...new Set(s.days)].sort((a, b) => a - b).join(",");
      return scheduleTimes(s).map((t) => {
        const [h, m] = parseTime(t);
        return `${m} ${h} * * ${days}`;
      });
    }
    case "monthly":
      return scheduleTimes(s).map((t) => {
        const [h, m] = parseTime(t);
        return `${m} ${h} ${s.day} * *`;
      });
    case "hourly":
      return [`${s.minute} ${s.every === 1 ? "*" : `*/${s.every}`} * * *`];
    case "cron":
      return [s.expr.trim()];
  }
}

export function toCron(s: Exclude<TaskSchedule, { kind: "once" }>): string {
  return toCrons(s)[0]!;
}

/** 多时刻计划每次只推进刚匹配的表达式，避免抽查间隔时重复换算其它时刻。 */
function* upcoming(specs: CronSpec[], from: number, tz: string): Generator<number, undefined> {
  const candidates = specs.map((spec) => cronNext(spec, from, tz) ?? Infinity);
  while (true) {
    const next = Math.min(...candidates);
    if (!Number.isFinite(next)) return;
    yield next;
    for (const [i, spec] of specs.entries()) {
      if (candidates[i] === next) candidates[i] = cronNext(spec, next, tz) ?? Infinity;
    }
  }
}

const int = (v: unknown, lo: number, hi: number, what: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${what}要是 ${lo}-${hi} 之间的整数`);
  return n;
};

/** 校验并规整（来自网页表单或 agent 的工具调用，都不可信）。不合规直接抛出给人看的错误 */
export function normalizeSchedule(raw: unknown, now = Date.now(), tz = serverTimeZone()): TaskSchedule {
  const r = (raw ?? {}) as Record<string, unknown>;
  let s: Exclude<TaskSchedule, { kind: "once" }>;
  switch (r.kind) {
    case "once": {
      const at = typeof r.at === "string" && r.at.includes("T") ? parseLocalDateTime(r.at, tz) : Number(r.at);
      if (!Number.isFinite(at)) throw new Error(`请填写有效的运行时间（${tz}）`);
      if (Math.floor(at / 60_000) * 60_000 <= now) throw new Error("运行时间要在现在之后");
      if (at > now + ONCE_MAX_MS) throw new Error("最多只能排到一年以后");
      return { kind: "once", at: Math.floor(at / 60_000) * 60_000 };
    }
    case "daily":
    case "weekdays": {
      const times = normalizeTimes(r.times, r.time);
      s = { kind: r.kind, time: times[0]!, ...(times.length > 1 ? { times } : {}) };
      break;
    }
    case "weekly": {
      const days = Array.isArray(r.days) ? r.days.map((d) => int(d, 0, 7, "星期") % 7) : [];
      if (days.length === 0) throw new Error("「每周」至少选一天");
      const times = normalizeTimes(r.times, r.time);
      s = { kind: "weekly", days: [...new Set(days)].sort((a, b) => a - b), time: times[0]!, ...(times.length > 1 ? { times } : {}) };
      break;
    }
    case "monthly": {
      const times = normalizeTimes(r.times, r.time);
      s = { kind: "monthly", day: int(r.day, 1, 31, "日期"), time: times[0]!, ...(times.length > 1 ? { times } : {}) };
      break;
    }
    case "hourly":
      s = { kind: "hourly", every: int(r.every, 1, 23, "间隔小时数"), minute: int(r.minute ?? 0, 0, 59, "分钟") };
      break;
    case "cron":
      s = { kind: "cron", expr: String(r.expr ?? "").trim().replace(/\s+/g, " ") };
      break;
    default:
      throw new Error("不认识的频率");
  }
  if ("time" in s) checkTimesGap(s);
  const specs = toCrons(s).map(parseCron);
  // 抽查接下来的几次，相邻两次不能太近
  const runs = upcoming(specs, now, tz);
  let prev = runs.next().value;
  if (prev === undefined) throw new Error("按这个写法一年内都不会运行");
  const checks = Math.max(8, specs.length * 2 + 2);
  for (let i = 0; i < checks; i++) {
    const next = runs.next().value;
    if (next === undefined) break;
    if (next - prev < MIN_GAP_MS) throw new Error(`太频繁了：两次运行至少要隔 ${MIN_GAP_MS / 60_000} 分钟`);
    prev = next;
  }
  return s;
}

/** from 之后下一次该跑的时刻；「一次」跑过了就没有 */
export function nextRun(s: TaskSchedule, from: number, tz = serverTimeZone()): number | undefined {
  if (s.kind === "once") return s.at > from ? s.at : undefined;
  try {
    return upcoming(toCrons(s).map(parseCron), from, tz).next().value;
  } catch {
    return undefined;
  }
}

// ---------- 描述 ----------

const WEEK = ["日", "一", "二", "三", "四", "五", "六"];

export function formatClock(ms: number, tz = serverTimeZone()): string {
  return formatDateTime(ms, tz).slice(11);
}

export function formatDateTime(ms: number, tz = serverTimeZone()): string {
  const local = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(tz).toPlainDateTime();
  return local.toString({ smallestUnit: "minute" }).replace("T", " ");
}

/** 给人看的一句话：「每天 02:00」「工作日 09:30」「每周一、三 08:00、09:00」 */
export function describeSchedule(s: TaskSchedule, tz = serverTimeZone()): string {
  switch (s.kind) {
    case "once":
      return `一次：${formatDateTime(s.at, tz)}`;
    case "daily":
      return `每天 ${scheduleTimes(s).join("、")}`;
    case "weekdays":
      return `工作日 ${scheduleTimes(s).join("、")}`;
    case "weekly": {
      const timeText = scheduleTimes(s).join("、");
      return s.days.length === 7 ? `每天 ${timeText}` : `每周${[...s.days].sort((a, b) => (a || 7) - (b || 7)).map((d) => WEEK[d]).join("、")} ${timeText}`;
    }
    case "monthly":
      return `每月 ${s.day} 日 ${scheduleTimes(s).join("、")}`;
    case "hourly":
      return s.every === 1 ? `每小时第 ${s.minute} 分` : `每 ${s.every} 小时（第 ${s.minute} 分）`;
    case "cron":
      return `cron：${s.expr}`;
  }
}

/** 无偏移量的日期时间来自表单或 agent，按账号时区解析。显式偏移量保留绝对时刻。 */
export function parseLocalDateTime(text: string, tz = serverTimeZone()): number {
  const t = String(text ?? "").trim();
  try {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(t);
    if (!m) return Temporal.Instant.from(t).epochMilliseconds;
    const local = Temporal.PlainDateTime.from({
      year: Number(m[1]), month: Number(m[2]), day: Number(m[3]), hour: Number(m[4]),
      minute: Number(m[5]), second: Number(m[6] ?? 0), millisecond: Number((m[7] ?? "").padEnd(3, "0")),
    }, { overflow: "reject" });
    const zoned = local.toZonedDateTime(tz);
    return zoned.toPlainDateTime().equals(local) ? zoned.epochMilliseconds : NaN;
  } catch {
    return NaN;
  }
}
