// 语义级审批风险分级与「本会话临时放行」策略（Approval Policy）：
//   1. 按动作语义识别高风险类别（payment / credential / delete / external_send / share），
//      在审批卡上清晰标出风险徽章，且禁止被其他普通操作的「本会话全部允许」顺带放行；
//   2. 支持按「本会话 + 指定工具/动作」粒度的临时放行（allow-tool-session），
//      仅在当前会话内存中生效（滚存 / 重启 / 随时点「收回」即刻失效）。
import { EventEmitter } from "node:events";

export type ApprovalRiskCategory = "payment" | "credential" | "delete" | "external_send" | "share" | "normal";

export type ApprovalRiskInfo = {
  category: ApprovalRiskCategory;
  label: string;
  highRisk: boolean;
};

const RISK_META: Record<ApprovalRiskCategory, { label: string; highRisk: boolean }> = {
  payment: { label: "资金/支付操作", highRisk: true },
  credential: { label: "凭据/安全设置", highRisk: true },
  delete: { label: "删除/破坏性操作", highRisk: true },
  external_send: { label: "对外发送/发布", highRisk: true },
  share: { label: "共享/权限变更", highRisk: true },
  normal: { label: "常规操作", highRisk: false },
};

const PAYMENT_RE = /\b(pay|payment|checkout|transfer|payout|withdraw|refund|purchase|billing|invoice|charge|payroll)\b|付款|转账|支付|扣款|下单|结算/i;
const CREDENTIAL_RE = /\b(password|passwd|2fa|mfa|totp|api[_-]?key|secret|token|rotate|ssh[_-]?key|credential|oauth)\b|改密|密码|密钥|令牌|安全设置|两步验证/i;
const DELETE_RE = /\b(rm\s+-[^\n]*[rf]|delete|destroy|erase|purge|wipe|drop\s+table|truncate|rmdir|trash|archive[_-]?contact)\b|删除|清空|销毁|移除成员|吊销/i;
const EXTERNAL_SEND_RE = /\b(git\s+push|send[_-]?mail|send[_-]?message|broadcast|publish|tweet|post[_-]?to|webhook|curl\s+.*-X\s*(POST|PUT|DELETE|PATCH))\b|外发|发送邮件|发送消息|公开发布|推送到/i;
const SHARE_RE = /\b(share|grant[_-]?access|invite|collaborator|chmod|chown|set[_-]?permission|add[_-]?member)\b|共享|授权给|邀请成员|移交所有权/i;

/**
 * 基于标题、工具名与关键详情对审批请求做语义风险分类。
 * 优先检查标题与工具名（动作本身），其次检查命令/操作摘要，避免被普通文本误伤。
 */
export function classifyApprovalRisk(input: {
  title: string;
  detail?: string;
  toolName?: string;
  destructiveHint?: boolean;
}): ApprovalRiskInfo {
  const head = `${input.toolName ?? ""} ${input.title}`.trim();
  // 只取详情前 600 字做动作扫描，避免长正文里的普通讨论词误判
  const scan = `${head}\n${(input.detail ?? "").slice(0, 600)}`;

  if (PAYMENT_RE.test(head) || /\b(pay|transfer|payout|checkout|purchase|invoice)\b|付款|转账|支付/i.test(scan)) {
    return { category: "payment", ...RISK_META.payment };
  }
  if (CREDENTIAL_RE.test(head) || /\b(UPDATE_USER_PASSWORD|CREATE_API_KEY|rotateTriggerSecret)\b|轮换密钥|修改密码/i.test(scan)) {
    return { category: "credential", ...RISK_META.credential };
  }
  if (input.destructiveHint || DELETE_RE.test(head) || /\b(rm\s+-[^\n]*[rf]|drop\s+table|truncate\s+table)\b/i.test(scan)) {
    return { category: "delete", ...RISK_META.delete };
  }
  if (EXTERNAL_SEND_RE.test(head) || /\b(git\s+push)\b/i.test(scan)) {
    return { category: "external_send", ...RISK_META.external_send };
  }
  if (SHARE_RE.test(head)) {
    return { category: "share", ...RISK_META.share };
  }
  return { category: "normal", ...RISK_META.normal };
}

/** 为审批卡提取稳定的工具/动作键，用于「本会话允许同类工具」范围匹配 */
export function deriveApprovalToolKey(title: string, explicitToolKey?: string): string | undefined {
  if (explicitToolKey?.trim()) return explicitToolKey.trim().slice(0, 80);
  const clean = title.trim();
  if (!clean) return undefined;
  // 计划批准、跨 Bot 委托、新建/删除定时任务与 Webhook 不允许通过同类临时放行绕过
  if (/批准计划|跨 Bot 协助|新建定时任务|修改定时任务|删除定时任务|创建 Webhook|新建技能|修改技能/.test(clean)) {
    return undefined;
  }
  // 常见格式如 "运行命令" / "写入文件" / "调用工具 foo" / "Bash: ..."
  const colon = clean.indexOf("：");
  const colonAscii = clean.indexOf(":");
  const cut = colon > 0 && (colonAscii < 0 || colon < colonAscii) ? colon : colonAscii;
  const base = (cut > 0 ? clean.slice(0, cut) : clean).trim();
  return base ? base.slice(0, 80) : undefined;
}

export type SessionToolAllow = {
  toolKey: string;
  label: string;
  category: ApprovalRiskCategory;
  by: string;
  at: number;
};

export const approvalPolicyEvents = new EventEmitter<{
  changed: [convKey: string];
}>();

/** convKey -> (toolKey -> SessionToolAllow) */
const convAllows = new Map<string, Map<string, SessionToolAllow>>();

export function allowToolForConversation(
  convKey: string,
  entry: Omit<SessionToolAllow, "at"> & { at?: number },
): SessionToolAllow {
  let map = convAllows.get(convKey);
  if (!map) {
    map = new Map();
    convAllows.set(convKey, map);
  }
  const saved: SessionToolAllow = {
    toolKey: entry.toolKey,
    label: entry.label,
    category: entry.category,
    by: entry.by,
    at: entry.at ?? Date.now(),
  };
  map.set(entry.toolKey, saved);
  approvalPolicyEvents.emit("changed", convKey);
  return saved;
}

export function isToolAllowedForConversation(convKey: string, toolKey: string | undefined): SessionToolAllow | undefined {
  if (!toolKey) return undefined;
  return convAllows.get(convKey)?.get(toolKey);
}

export function listConversationToolAllows(convKey: string): SessionToolAllow[] {
  const map = convAllows.get(convKey);
  return map ? [...map.values()].sort((a, b) => a.at - b.at) : [];
}

export function revokeConversationToolAllow(convKey: string, toolKey: string): boolean {
  const map = convAllows.get(convKey);
  if (!map || !map.delete(toolKey)) return false;
  if (map.size === 0) convAllows.delete(convKey);
  approvalPolicyEvents.emit("changed", convKey);
  return true;
}

// 群组授权只存在内存中。会话进程、Bot、话题、发起人都必须一致。
// 创建者代审时 actorId 仍是实际外部发起人，不能用审批者的身份查授权。
export type ChannelApprovalScope = {
  taskId: string;
  actorId: string;
  approverId: string;
  personal: boolean;
};
type ChannelGrant = {
  owner: number;
  by: string;
  decision: "allow-task" | "allow-actor-session";
  taskId?: string;
};
const channelGrants = new Map<string, Map<string, ChannelGrant>>();

export function grantChannelApproval(key: string, scope: ChannelApprovalScope, owner: number, decision: ChannelGrant["decision"], by: string): void {
  const grants = channelGrants.get(key) ?? new Map<string, ChannelGrant>();
  grants.set(scope.actorId, { owner, by, decision, taskId: decision === "allow-task" ? scope.taskId : undefined });
  channelGrants.set(key, grants);
}

export function matchingChannelGrant(key: string, scope: ChannelApprovalScope, owner: number): ChannelGrant | undefined {
  const grant = channelGrants.get(key)?.get(scope.actorId);
  if (!grant || grant.owner !== owner) return;
  if (grant.decision === "allow-task" ? grant.taskId === scope.taskId : scope.personal) return grant;
}

export function endChannelTaskGrant(key: string, taskId: string): void {
  const grants = channelGrants.get(key);
  if (!grants) return;
  for (const [actorId, grant] of grants) if (grant.taskId === taskId) grants.delete(actorId);
  if (!grants.size) channelGrants.delete(key);
}

export function clearConversationToolAllows(convKey: string): void {
  channelGrants.delete(convKey);
  if (convAllows.delete(convKey)) {
    approvalPolicyEvents.emit("changed", convKey);
  }
}
