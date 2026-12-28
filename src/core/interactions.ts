// 交互中枢：agent 发起的每一次审批 / 提问，都在这里变成一条「待处理」和一个 Promise。
//
// 和旧桥接器的区别在于它不认识任何渠道：飞书、Web 都只是订阅者。同一条请求可以
// 同时显示在飞书卡片和 Web 页面上，哪边先处理算哪边，其余订阅者收到 settled 事件
// 后把自己那份改成「已处理」。
//
// 继承下来的几条硬规矩：
//   - 超时一律按「没放行」收束，绝不能是放行；
//   - 选项用「设成」语义而不是「切换」，渠道重投回调时结果不变；
//   - 丢弃 / 中断会话时必须取消它挂着的所有请求，否则阻塞的那一轮永远走不完。
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import {
  allowToolForConversation,
  approvalPolicyEvents,
  classifyApprovalRisk,
  getToolGrantGeneration,
  grantChannelApproval,
  matchingChannelGrant,
  type ChannelApprovalScope,
  deriveApprovalToolKey,
  isToolAllowedForConversation,
} from "./approval-policy.js";
import { isMultiActorChannel } from "./bot-channels.js";
import type { ApprovalDecision, InteractionOutcome, InteractionSpec, QuestionSpec, Settlement } from "./types.js";

/** 是否允许参与「同会话多条常规授权」合并展示与批量放行（高危、隔离设备、计划确认、非阻塞卡一律独立处理） */
export function isBatchableApproval(ix: Pick<Interaction, "spec" | "settled">): boolean {
  const spec = ix.spec;
  return (
    spec.kind === "approval" &&
    !ix.settled &&
    !spec.highRisk &&
    !spec.scopedToolTask &&
    !spec.allowLabel &&
    !spec.denyLabel &&
    !spec.detached
  );
}

const BATCH_DECISIONS = new Set<ApprovalDecision>([
  "allow-once",
  "allow-session",
  "allow-tool-session",
  "allow-task",
  "allow-actor-session",
  "deny",
]);

function isMultiActorChannelConv(convKey: string): boolean {
  if (!convKey.startsWith("ch:")) return false;
  const channelId = convKey.split(":")[1];
  return !channelId || isMultiActorChannel(channelId);
}

export type Interaction = {
  id: string;
  convKey: string;
  spec: InteractionSpec;
  createdAt: number;
  expiresAt: number;
  /** 仅提问：与 questions 等长，每问已选中的选项下标 */
  selections: number[][];
  /** 仅提问：自由作答，按问题下标存 */
  freeText: Record<number, string>;
  settled?: { settlement: Settlement; by: string; at: number };
  /** 发起它的会话进程编号：只有这个进程还活着时，普通消息才能拿来作答 */
  owner?: number;
};

type Entry = Interaction & {
  scope?: ChannelApprovalScope;
  deviceActor?: string;
  /** 隔离工具集创建时的授权代次；撤销或配置变更后代次递增，旧卡拒绝落权 */
  grantGen?: number;
  resolve: (outcome: InteractionOutcome) => void;
  timer: NodeJS.Timeout;
};

export type InteractionEvents = {
  created: [Interaction];
  updated: [Interaction];
  settled: [Interaction];
};

class InteractionCenter extends EventEmitter<InteractionEvents> {
  channelScope?: (key: string) => ChannelApprovalScope | undefined;
  private pending = new Map<string, Entry>();
  /** 已收束的留一小段时间，供渠道回调时给出准确的「已由 xx 处理」提示 */
  private recent = new Map<string, Interaction>();

  create(convKey: string, rawSpec: InteractionSpec, timeoutMs: number, owner?: number, deviceActor?: string): Promise<InteractionOutcome> {
    const id = `req_${crypto.randomBytes(4).toString("hex")}`;
    const now = Date.now();
    let spec: InteractionSpec = rawSpec;
    let scope: ChannelApprovalScope | undefined;
    let grantGen: number | undefined;

    if (rawSpec.kind === "approval") {
      const shared = isMultiActorChannelConv(convKey);
      const risk = classifyApprovalRisk({ title: rawSpec.title, detail: rawSpec.detail });
      const category = rawSpec.riskCategory ?? risk.category;
      const riskLabel = rawSpec.riskLabel ?? risk.label;
      const highRisk = rawSpec.highRisk ?? risk.highRisk;
      const derived = deriveApprovalToolKey(rawSpec.title, rawSpec.toolKey);
      const toolKey = !rawSpec.scopedToolTask && derived?.startsWith("device:") ? "tool:" + derived : derived;
      // 资金/凭据类高风险动作绝不放开「本会话全部允许」或「同类临时放行」，每次必须确认
      const strictPerAction = category === "payment" || category === "credential";
      // 共享引擎不能记住任何人的授权。只有驱动明确标明可放行的普通操作才能复用。
      const channelEngine = convKey.startsWith("ch:") && (owner !== undefined || !!rawSpec.scopedToolTask);
      const isolatedTool = !!rawSpec.scopedToolTask && !!toolKey;
      if (isolatedTool) rawSpec = { ...rawSpec, allowSession: false, alwaysLabel: undefined };
      if (isolatedTool && toolKey) {
        grantGen = getToolGrantGeneration(toolKey);
      }
      if (channelEngine && owner !== undefined && (rawSpec.scopedApproval || isolatedTool) && !rawSpec.detached && !rawSpec.allowLabel &&
        !rawSpec.denyLabel && !highRisk && !risk.highRisk && category === "normal") {
        scope = this.channelScope?.(convKey);
        if (isolatedTool && (!scope?.personal || (deviceActor && scope.actorId !== deviceActor))) scope = undefined;
      }
      // 单人群组的隔离工具集（如桌面/浏览器控制）仅在本地本人会话（scope.personal）下允许按 toolKey 本会话放行；
      // 多人群组绝不跨人共享 allowToolSession，仅允许当前发起人「本次任务允许此类」（allowTask，按 toolKey 隔离）。
      if (shared || (channelEngine && !scope) || (isolatedTool && owner === undefined)) {
        rawSpec = { ...rawSpec, allowSession: false, allowToolSession: false, alwaysLabel: undefined };
      }
      const allowToolSession =
        rawSpec.allowToolSession !== undefined
          ? rawSpec.allowToolSession && !!toolKey && !strictPerAction
          : !!toolKey && !rawSpec.detached && !rawSpec.allowLabel && !strictPerAction;
      spec = {
        ...rawSpec,
        allowTask: shared && !!scope,
        allowActorSession: shared && !isolatedTool && !!scope?.personal,
        riskCategory: category,
        riskLabel,
        highRisk,
        ...(toolKey ? { toolKey } : {}),
        allowToolSession,
        ...(strictPerAction ? { allowSession: false } : {}),
      };

      // 单人群组的会话授权也由 Loft 兑现，之后加人或绑定群时可立即清除。
      const grantToolKey = isolatedTool ? toolKey : undefined;
      const scoped = scope && owner !== undefined ? matchingChannelGrant(convKey, scope, owner, grantToolKey) : undefined;
      const canUseToolAllow = allowToolSession && !!toolKey && (!channelEngine || (!shared && !!scope));
      const tool = canUseToolAllow
        ? isToolAllowedForConversation(convKey, toolKey, {
            ...(isolatedTool ? { owner, grantGen, actorId: deviceActor } : {}),
            ...(channelEngine && scope ? { owner, actorId: scope.actorId } : {}),
          })
        : undefined;
      const granted = scoped ?? (tool && (!highRisk || tool.category === category) ? tool : undefined);
      if (granted) {
        const autoView: Interaction = {
          id, convKey, spec, createdAt: now, expiresAt: now, selections: [], freeText: {},
          settled: {
            settlement: scoped?.decision ?? "allow-tool-session",
            by: granted.by + (scoped?.decision === "allow-task" ? "（本次任务已放行）" : "（本会话已放行）"),
            at: now,
          },
          ...(owner !== undefined ? { owner } : {}),
        };
        this.recent.set(id, autoView);
        if (this.recent.size > 200) this.recent.delete(this.recent.keys().next().value!);
        this.emit("settled", autoView);
        return Promise.resolve({ settlement: "allow-once", answers: {} });
      }
    }

    let resolve!: (outcome: InteractionOutcome) => void;
    const promise = new Promise<InteractionOutcome>((r) => {
      resolve = r;
    });
    const timer = setTimeout(() => this.settle(id, "timeout", "无人响应"), timeoutMs);
    timer.unref?.();
    const entry: Entry = {
      id,
      convKey,
      spec,
      createdAt: now,
      expiresAt: now + timeoutMs,
      selections: spec.kind === "question" ? spec.questions.map(() => []) : [],
      freeText: {},
      ...(owner !== undefined ? { owner } : {}),
      scope,
      deviceActor,
      ...(grantGen !== undefined ? { grantGen } : {}),
      resolve,
      timer,
    };
    this.pending.set(id, entry);
    this.emit("created", publicView(entry));
    return promise;
  }

  get(id: string): Interaction | undefined {
    const entry = this.pending.get(id);
    return entry ? publicView(entry) : this.recent.get(id);
  }

  isPending(id: string): boolean {
    return this.pending.has(id);
  }

  /** 某会话当前挂着的全部请求（Web 端打开会话时要补画出来）。 */
  listPending(convKey?: string): Interaction[] {
    return [...this.pending.values()]
      .filter((e) => !convKey || e.convKey === convKey)
      .map(publicView);
  }

  /** 审批决定。返回 undefined 表示请求已不在（超时、已处理、或进程重启过）。 */
  decide(id: string, decision: Settlement, by: string, userId?: string): Interaction | undefined {
    const entry = this.pending.get(id);
    if (!entry || entry.spec.kind !== "approval") return undefined;
    // 隔离工具集（如设备控制）授权代次已递增时，历史待处理卡一律拒绝落权
    if (entry.grantGen !== undefined && entry.spec.toolKey && getToolGrantGeneration(entry.spec.toolKey) !== entry.grantGen) {
      return undefined;
    }
    if (entry.spec.scopedToolTask && decision !== "deny") {
      if (decision !== "allow-once" && decision !== "allow-tool-session" && decision !== "allow-task") return;
      if (entry.deviceActor && userId !== entry.deviceActor) return;
      if (entry.scope) {
        const current = this.channelScope?.(entry.convKey);
        if (!current?.personal || current.taskId !== entry.scope.taskId || current.actorId !== entry.scope.actorId ||
          current.approverId !== userId) return;
      }
    }
    // 卡上没有这个按钮（比如批准计划、资金/凭据高危卡、多人/外部共享群组）就不认：不能靠手打 /approve 绕过去
    const shared = isMultiActorChannelConv(entry.convKey);
    if (entry.convKey.startsWith("ch:") && decision === "allow-always" && !entry.spec.alwaysLabel) return undefined;
    const scoped = decision === "allow-task" || decision === "allow-actor-session";
    const soloSession = !shared && entry.scope && (decision === "allow-session" && entry.spec.allowSession ||
      decision === "allow-always" && entry.spec.alwaysLabel && !entry.spec.alwaysGlobal);
    if (scoped || soloSession) {
      const current = this.channelScope?.(entry.convKey);
      if (!entry.scope || !current || entry.owner === undefined || current.approverId !== userId ||
        current.taskId !== entry.scope.taskId || current.actorId !== entry.scope.actorId) return undefined;
      if (decision === "allow-task" && (!shared || !entry.spec.allowTask)) return undefined;
      if (decision === "allow-actor-session" && (!shared || !entry.spec.allowActorSession)) return undefined;
      if (decision !== "allow-task" && !current.personal) return undefined;
      const grant = decision === "allow-task" ? decision : "allow-actor-session";
      const grantToolKey = entry.spec.scopedToolTask ? entry.spec.toolKey : undefined;
      grantChannelApproval(entry.convKey, current, entry.owner, grant, by, grantToolKey);
      const settled = this.settle(id, grant, by);
      for (const other of [...this.pending.values()]) {
        const otherToolKey = other.spec.kind === "approval" && other.spec.scopedToolTask ? other.spec.toolKey : undefined;
        if (other.convKey === entry.convKey && other.owner === entry.owner && other.scope?.taskId === current.taskId &&
          other.scope.actorId === current.actorId && other.deviceActor === entry.deviceActor && otherToolKey === grantToolKey &&
          (other.grantGen === undefined || other.grantGen === entry.grantGen)) this.settle(other.id, grant, by);
      }
      return settled;
    }
    if (shared && decision !== "allow-once" && decision !== "deny") return undefined;
    if (decision === "allow-session" && !entry.spec.allowSession) return undefined;
    if (decision === "allow-tool-session" && (!entry.spec.allowToolSession || !entry.spec.toolKey)) return undefined;
    if (decision === "allow-tool-session" && entry.owner !== undefined && entry.convKey.startsWith("ch:")) {
      const current = this.channelScope?.(entry.convKey);
      if (!entry.scope || !current || entry.owner === undefined || !current.personal ||
        current.taskId !== entry.scope.taskId || current.approverId !== userId ||
        current.actorId !== entry.scope.actorId) return undefined;
    }
    if (decision === "allow-tool-session" && entry.spec.toolKey) {
      allowToolForConversation(entry.convKey, {
        toolKey: entry.spec.toolKey,
        label: entry.spec.toolLabel ?? entry.spec.toolKey,
        category: entry.spec.riskCategory ?? "normal",
        by,
        ...(entry.spec.scopedToolTask || entry.convKey.startsWith("ch:") ? { owner: entry.owner } : {}),
        actorId: entry.scope?.actorId ?? entry.deviceActor,
        ...(entry.grantGen !== undefined ? { grantGen: entry.grantGen } : {}),
      });
    }
    const settled = this.settle(id, decision, by);
    if (decision === "allow-tool-session" && entry.spec.toolKey) {
      for (const other of [...this.pending.values()]) {
        if (other.convKey !== entry.convKey || other.spec.kind !== "approval") continue;
        if (!other.spec.allowToolSession || other.spec.toolKey !== entry.spec.toolKey) continue;
        if (other.deviceActor !== entry.deviceActor) continue;
        if (!!other.spec.scopedToolTask !== !!entry.spec.scopedToolTask) continue;
        if ((entry.spec.scopedToolTask || entry.convKey.startsWith("ch:")) && other.owner !== entry.owner) continue;
        if (entry.scope && (other.scope?.actorId !== entry.scope.actorId || other.scope?.taskId !== entry.scope.taskId)) continue;
        if (other.grantGen !== undefined && other.grantGen !== entry.grantGen) continue;
        if (other.spec.highRisk && other.spec.riskCategory !== entry.spec.riskCategory) continue;
        this.settle(other.id, "allow-tool-session", `${by}（随「本会话允许此类操作」）`);
      }
    }
    if (decision === "allow-session") {
      // 并行的工具调用会同时挂着好几张卡：只连带放行非高危的常规操作，高危语义操作绝不顺带跳过
      for (const other of [...this.pending.values()]) {
        if (other.convKey !== entry.convKey || other.owner !== entry.owner) continue;
        if (other.spec.kind !== "approval" || !other.spec.allowSession || other.spec.highRisk) continue;
        this.settle(other.id, "allow-session", `${by}（随「本会话全部允许」）`);
      }
    }
    return settled;
  }

  /**
   * 批量审批：底层仍逐条调用 decide() 校验权限、风险与会话作用域，不绕过任何单卡护栏。
   * 当 ids 超过 1 条且为放行决策时，要求所有目标均属于同一 convKey 且满足 isBatchableApproval。
   */
  decideBatch(ids: string[], decision: ApprovalDecision, by: string, userId?: string): Interaction[] {
    if (!BATCH_DECISIONS.has(decision)) return [];
    const unique = [...new Set(ids.filter((x): x is string => typeof x === "string" && x.length > 0))].slice(0, 50);
    if (unique.length === 0) return [];
    if (unique.length === 1) {
      const one = this.decide(unique[0]!, decision, by, userId);
      return one ? [one] : [];
    }
    const entries: Entry[] = [];
    for (const id of unique) {
      const entry = this.pending.get(id);
      if (!entry || entry.spec.kind !== "approval") continue;
      entries.push(entry);
    }
    if (entries.length === 0) return [];
    const firstConvKey = entries[0]!.convKey;
    if (entries.some((e) => e.convKey !== firstConvKey)) return [];
    if (decision !== "deny" && entries.some((e) => !isBatchableApproval(e))) return [];

    const candidateIds = entries.map((e) => e.id);
    const settledIds = new Set<string>();
    for (const id of candidateIds) {
      if (!this.pending.has(id)) {
        // 可能已被前面同批的 allow-session / allow-task / allow-tool-session 连带收束
        if (this.recent.get(id)?.settled) settledIds.add(id);
        continue;
      }
      const res = this.decide(id, decision, by, userId);
      if (res) settledIds.add(res.id);
    }
    // 补收最后一次 decide 连带收束的同批条目
    for (const id of candidateIds) {
      if (!this.pending.has(id) && this.recent.get(id)?.settled) settledIds.add(id);
    }
    return candidateIds.filter((id) => settledIds.has(id)).map((id) => this.get(id)!).filter(Boolean);
  }

  /** 把某个选项设成选中 / 未选中。全单选且都答完时自动收束。 */
  select(
    id: string,
    questionIndex: number,
    optionIndex: number,
    selected: boolean,
    by: string,
  ): { interaction: Interaction; submitted: boolean } | undefined {
    const entry = this.pending.get(id);
    if (!entry || entry.spec.kind !== "question") return undefined;
    const spec = entry.spec.questions[questionIndex];
    const picked = entry.selections[questionIndex];
    if (!spec || !picked || !spec.options[optionIndex]) return undefined;

    if (spec.multiSelect) {
      const at = picked.indexOf(optionIndex);
      if (selected && at < 0) picked.push(optionIndex);
      if (!selected && at >= 0) picked.splice(at, 1);
    } else {
      entry.selections[questionIndex] = selected ? [optionIndex] : [];
      delete entry.freeText[questionIndex];
    }

    const allSingle = entry.spec.questions.every((q) => !q.multiSelect);
    if (allSingle && unansweredCount(entry) === 0) {
      return { interaction: this.settle(id, "answered", by)!, submitted: true };
    }
    this.emit("updated", publicView(entry));
    return { interaction: publicView(entry), submitted: false };
  }

  /** 点「提交」。还有没答的问题时返回 { missing }。 */
  submit(id: string, by: string): Interaction | { missing: number } | undefined {
    const entry = this.pending.get(id);
    if (!entry || entry.spec.kind !== "question") return undefined;
    const missing = unansweredCount(entry);
    if (missing > 0) return { missing };
    return this.settle(id, "answered", by);
  }

  skip(id: string, by: string): Interaction | undefined {
    const entry = this.pending.get(id);
    if (!entry || entry.spec.kind !== "question") return undefined;
    entry.selections = entry.selections.map(() => []);
    entry.freeText = {};
    return this.settle(id, "skipped", by);
  }

  /**
   * 用一条普通消息回答提问 —— 等价于官方 UI 里的「Other」自由输入。
   * 写进第一个还没作答的问题；返回 true 表示这条消息已被消费，不该再送进会话。
   */
  answerWithText(id: string, text: string, by: string): boolean {
    const entry = this.pending.get(id);
    if (!entry || entry.spec.kind !== "question") return false;
    const index = entry.selections.findIndex((picked, i) => picked.length === 0 && !entry.freeText[i]);
    if (index < 0) {
      // 都答过了（多选还没点提交）：这条消息不是作答，交给会话照常处理
      return false;
    }
    entry.freeText[index] = text;
    // 还有没答的问题：留着让人继续答（下一条消息或点按钮），不能提前交卷
    if (unansweredCount(entry) > 0) {
      this.emit("updated", publicView(entry));
      return true;
    }
    this.settle(id, "answered", by);
    return true;
  }

  /** 这条会话里挂着的提问（正常同时只会有一个）。 */
  findQuestion(convKey: string): Interaction | undefined {
    let oldest: Entry | undefined;
    for (const entry of this.pending.values()) {
      if (entry.spec.kind !== "question" || entry.spec.detached || entry.convKey !== convKey) continue;
      if (!oldest || entry.createdAt < oldest.createdAt) oldest = entry;
    }
    return oldest ? publicView(oldest) : undefined;
  }

  /** 用户发了新消息：不阻塞的提问不再需要回答，撤掉。 */
  dismissDetached(convKey: string, note: string): void {
    for (const entry of [...this.pending.values()]) {
      // 群组内下一条消息可能属于另一位成员。异步问题保留到显式回答、跳过或超时。
      if (convKey.startsWith("ch:") && entry.spec.kind === "question") continue;
      if (entry.convKey === convKey && isDetached(entry)) this.settle(entry.id, "skipped", note);
    }
  }

  /** 配置变更或权限撤销时，立即取消挂起中对应 toolKey 的全部旧审批卡，防止旧卡重新落权 */
  cancelDeviceApprovals(convKey?: string, toolKey?: string): Interaction[] {
    const out: Interaction[] = [];
    for (const entry of [...this.pending.values()]) {
      if (entry.spec.kind !== "approval" || !entry.spec.scopedToolTask) continue;
      if ((convKey && entry.convKey !== convKey) || (toolKey && entry.spec.toolKey !== toolKey)) continue;
      const settled = this.settle(entry.id, "cancelled", "设备控制权限或配置已变更");
      if (settled) out.push(settled);
    }
    return out;
  }

  /** 取消某会话上所有挂着的请求。中断、切目录、开新会话时必须调用。 */
  cancelAll(convKey: string, note: string, keepDetached: boolean | ((ix: Interaction) => boolean) = false): Interaction[] {
    const out: Interaction[] = [];
    for (const entry of [...this.pending.values()]) {
      if (entry.convKey !== convKey) continue;
      if (isDetached(entry) && (typeof keepDetached === "function" ? keepDetached(entry) : keepDetached)) continue;
      const settled = this.settle(entry.id, "cancelled", note);
      if (settled) out.push(settled);
    }
    return out;
  }

  private settle(id: string, settlement: Settlement, by: string): Interaction | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.settled = { settlement, by, at: Date.now() };
    const view = publicView(entry);
    this.recent.set(id, view);
    if (this.recent.size > 200) this.recent.delete(this.recent.keys().next().value!);
    // 限范围授权永远只向引擎返回单次放行，避免 Codex 等把权限记到共享 thread。
    const driverSettlement: Settlement = settlement === "allow-tool-session" || settlement === "allow-task" ||
      settlement === "allow-actor-session" ? "allow-once" : settlement;
    entry.resolve({ settlement: driverSettlement, answers: answersOf(entry),
      ...(entry.convKey.startsWith("ch:") && isDetached(entry) ? { followUpId: id } : {}) });
    this.emit("settled", view);
    return view;
  }
}

function publicView(entry: Entry | Interaction): Interaction {
  const { id, convKey, spec, createdAt, expiresAt, selections, freeText, settled, owner } = entry;
  return {
    id,
    convKey,
    spec,
    createdAt,
    expiresAt,
    selections: selections.map((s) => [...s]),
    freeText: { ...freeText },
    ...(settled ? { settled } : {}),
    ...(owner !== undefined ? { owner } : {}),
  };
}

export function isDetached(interaction: Interaction): boolean {
  return !!interaction.spec.detached;
}

export function unansweredCount(entry: Interaction): number {
  return entry.selections.filter((picked, i) => picked.length === 0 && !entry.freeText[i]).length;
}

/** 问题 id → 答案。没作答的问题不出现在表里 —— 不替人编答案。 */
export function answersOf(entry: Interaction): Record<string, string[]> {
  const answers: Record<string, string[]> = {};
  if (entry.spec.kind !== "question") return answers;
  if (entry.settled && entry.settled.settlement !== "answered") return answers;
  entry.spec.questions.forEach((spec: QuestionSpec, i) => {
    const free = entry.freeText[i];
    if (free) {
      answers[spec.id] = [free];
      return;
    }
    const labels = (entry.selections[i] ?? [])
      .map((o) => spec.options[o]?.label)
      .filter((l): l is string => !!l);
    if (labels.length > 0) answers[spec.id] = labels;
  });
  return answers;
}

/** 给人看的：问题原文 → 答案文字。 */
export function answerTextOf(entry: Interaction): Record<string, string> {
  const shown: Record<string, string> = {};
  if (entry.spec.kind !== "question") return shown;
  const answers = answersOf(entry);
  for (const spec of entry.spec.questions) {
    const picked = answers[spec.id];
    if (picked) shown[spec.question] = picked.join(", ");
  }
  return shown;
}

export const SETTLEMENT_LABEL: Record<Settlement, string> = {
  "allow-once": "已允许（本次）",
  "allow-always": "已允许",
  "allow-session": "已允许（本会话全部放行）",
  "allow-task": "已允许（本次任务）",
  "allow-actor-session": "已允许（仅本人本会话）",
  "allow-tool-session": "已允许（本会话此类操作）",
  deny: "已拒绝",
  timeout: "已超时，按拒绝处理",
  cancelled: "已取消",
  answered: "已回答",
  skipped: "已跳过",
};

export const interactions = new InteractionCenter();
approvalPolicyEvents.on("revoked", (key, toolKey) => interactions.cancelDeviceApprovals(key, toolKey));
