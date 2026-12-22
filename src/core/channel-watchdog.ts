// 群组委托子任务哨兵与主 Bot 巡检判定（L1 确定性规则 + L2 裁决解析）：
//   - L1（0 Token）：检测静默卡死（长时间无新步骤/文本输出）、工具原地打转（重复同类命令）、超长运行预警与硬超时兜底；
//   - L2（低成本按需触发）：仅在命中预警或达到步数里程碑且冷却到期时触发主 Bot 只读巡检，最多巡检 3 次，防死循环烧 Token。

export type WatchdogAlertKind = "stall" | "loop" | "long_run";

export type WatchdogAlert = {
  kind: WatchdogAlertKind;
  message: string;
  since: number;
  notifiedAt?: number;
};

export type CheckinVerdict = "ok" | "steer" | "stop";

export type CheckinVerdictRecord = {
  verdict: CheckinVerdict;
  summary: string;
  guidance?: string;
  at: number;
  byBotId: string;
  byBotName: string;
  manual: boolean;
};

export type WatchdogConfig = {
  /** 无任何新步骤/输出的静默卡死阈值（默认 8 分钟） */
  stallMs: number;
  /** 静默无输出达到此阈值自动硬中断，防止僵死进程无限挂起（默认 45 分钟） */
  hardStopStallMs: number;
  /** 单子任务总运行时长预警阈值（默认 20 分钟） */
  longRunMs: number;
  /** 最近窗口内同类工具步骤重复次数达到阈值判定原地打转（默认 5 次） */
  loopRepeatThreshold: number;
  /** 重复检测回看窗口大小（默认最近 8 步） */
  loopWindowSize: number;
  /** 子任务每累计 N 步可触发一次主 Bot 巡检（默认 45 步） */
  stepCheckinInterval: number;
  /** 自动主 Bot 巡检最小间隔（默认 10 分钟） */
  checkinCooldownMs: number;
  /** 单次子任务自动主 Bot 巡检上限（默认 3 次，手动巡检不计入此上限） */
  maxAutoCheckins: number;
};

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  stallMs: 8 * 60_000,
  hardStopStallMs: 45 * 60_000,
  longRunMs: 20 * 60_000,
  loopRepeatThreshold: 5,
  loopWindowSize: 8,
  stepCheckinInterval: 45,
  checkinCooldownMs: 10 * 60_000,
  maxAutoCheckins: 3,
};

/** 归一化步骤/命令签名，去掉易变的数字/哈希/空白，识别原地重复执行同一类排查命令 */
export function normalizeStepSignature(kind: string, text: string): string {
  const cleaned = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b[0-9a-f]{7,40}\b/gi, "<hex>")
    .replace(/\b\d+\b/g, "<n>")
    .slice(0, 72);
  return `${kind}:${cleaned}`;
}

export function detectStepLoop(
  recentSigs: readonly string[],
  threshold = DEFAULT_WATCHDOG_CONFIG.loopRepeatThreshold,
  windowSize = DEFAULT_WATCHDOG_CONFIG.loopWindowSize,
): { looped: boolean; signature?: string; count: number } {
  if (recentSigs.length < threshold) return { looped: false, count: 0 };
  const slice = recentSigs.slice(-windowSize);
  const counts = new Map<string, number>();
  let bestSig = "";
  let bestCount = 0;
  for (const sig of slice) {
    if (!sig || sig.endsWith(":")) continue;
    const next = (counts.get(sig) ?? 0) + 1;
    counts.set(sig, next);
    if (next > bestCount) {
      bestCount = next;
      bestSig = sig;
    }
  }
  return bestCount >= threshold ? { looped: true, signature: bestSig, count: bestCount } : { looped: false, count: bestCount };
}

export type HealthEvaluationInput = {
  now: number;
  startedAt: number;
  lastActivityAt: number;
  totalSteps: number;
  recentSigs: readonly string[];
  hasPendingInteraction: boolean;
  isDelegated: boolean;
  autoCheckinCount: number;
  lastCheckinAt: number;
  checkinInFlight: boolean;
  existingAlert?: WatchdogAlert;
  cfg?: WatchdogConfig;
};

export type HealthEvaluationResult = {
  alert?: WatchdogAlert;
  shouldAutoCheckin: boolean;
  shouldHardStop: boolean;
  triggerReason?: string;
};

function fmtMin(ms: number): string {
  return `${Math.max(1, Math.round(ms / 60_000))} 分钟`;
}

export function evaluateRunHealth(input: HealthEvaluationInput): HealthEvaluationResult {
  const cfg = input.cfg ?? DEFAULT_WATCHDOG_CONFIG;
  if (input.hasPendingInteraction) {
    return { shouldAutoCheckin: false, shouldHardStop: false };
  }

  const idleMs = Math.max(0, input.now - input.lastActivityAt);
  const elapsedMs = Math.max(0, input.now - input.startedAt);
  const loop = detectStepLoop(input.recentSigs, cfg.loopRepeatThreshold, cfg.loopWindowSize);

  let alert: WatchdogAlert | undefined;
  let triggerReason: string | undefined;

  if (idleMs >= cfg.stallMs) {
    const since = input.existingAlert?.kind === "stall" ? input.existingAlert.since : input.lastActivityAt;
    alert = {
      kind: "stall",
      message: `已连续 ${fmtMin(idleMs)} 无新进展，可能卡在命令或外部等待中`,
      since,
      ...(input.existingAlert?.kind === "stall" && input.existingAlert.notifiedAt ? { notifiedAt: input.existingAlert.notifiedAt } : {}),
    };
    triggerReason = `连续 ${fmtMin(idleMs)} 无任何新步骤或文本输出`;
  } else if (loop.looped) {
    const since = input.existingAlert?.kind === "loop" ? input.existingAlert.since : input.now;
    alert = {
      kind: "loop",
      message: `最近 ${cfg.loopWindowSize} 步内重复执行同类操作 ${loop.count} 次，疑似原地打转`,
      since,
      ...(input.existingAlert?.kind === "loop" && input.existingAlert.notifiedAt ? { notifiedAt: input.existingAlert.notifiedAt } : {}),
    };
    triggerReason = `疑似原地打转（近 ${cfg.loopWindowSize} 步重复 ${loop.count} 次）`;
  } else if (elapsedMs >= cfg.longRunMs) {
    const since = input.existingAlert?.kind === "long_run" ? input.existingAlert.since : input.startedAt;
    alert = {
      kind: "long_run",
      message: `已持续运行 ${fmtMin(elapsedMs)}（累计 ${input.totalSteps} 步）`,
      since,
      ...(input.existingAlert?.kind === "long_run" && input.existingAlert.notifiedAt ? { notifiedAt: input.existingAlert.notifiedAt } : {}),
    };
    triggerReason = `持续运行已达 ${fmtMin(elapsedMs)}（累计 ${input.totalSteps} 步）`;
  }

  const shouldHardStop = idleMs >= cfg.hardStopStallMs;

  const stepMilestone = input.totalSteps >= cfg.stepCheckinInterval &&
    Math.floor(input.totalSteps / cfg.stepCheckinInterval) > input.autoCheckinCount;
  const cooldownReady = !input.lastCheckinAt || input.now - input.lastCheckinAt >= cfg.checkinCooldownMs;
  const canAutoCheckin = input.isDelegated &&
    !input.checkinInFlight &&
    !shouldHardStop &&
    input.autoCheckinCount < cfg.maxAutoCheckins &&
    cooldownReady;

  const shouldAutoCheckin = canAutoCheckin && (Boolean(alert) || stepMilestone);
  if (shouldAutoCheckin && !triggerReason && stepMilestone) {
    triggerReason = `已执行 ${input.totalSteps} 步，触发阶段性进度巡检`;
  }

  return { alert, shouldAutoCheckin, shouldHardStop, ...(triggerReason ? { triggerReason } : {}) };
}

export type ParsedCheckinVerdict = {
  verdict: CheckinVerdict;
  reason: string;
  guidance?: string;
};

/** 解析主 Bot 只读巡检返回的结构化 JSON（容忍 markdown 代码块与首尾说明文字） */
export function parseCheckinVerdict(raw: string): ParsedCheckinVerdict {
  const text = String(raw ?? "").trim();
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1));
  candidates.push(text);

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand) as Record<string, unknown>;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      const v = String(obj.verdict ?? "").trim().toLowerCase();
      if (v === "ok" || v === "steer" || v === "stop") {
        const reason = String(obj.reason ?? obj.summary ?? "").trim().slice(0, 240) ||
          (v === "ok" ? "方向正常，继续执行" : v === "steer" ? "需要纠偏" : "任务偏离或卡死，建议停止");
        const guidance = typeof obj.guidance === "string" && obj.guidance.trim()
          ? obj.guidance.trim().slice(0, 500)
          : undefined;
        return { verdict: v, reason, ...(v === "steer" && guidance ? { guidance } : {}) };
      }
    } catch {
      // 尝试下一个候选块
    }
  }
  // 兜底：无法解析为 JSON 时保守返回 ok，不误杀正在运行的子任务
  return {
    verdict: "ok",
    reason: text.replace(/\s+/g, " ").slice(0, 140) || "巡检已完成（无明确异常结论）",
  };
}
