// 记忆多源证据溯源：根据记忆条目的 evidence / sourceConv 解析原始对话与上下文片段。
// 已删除或隐藏的对话严禁泄露原话，只标记 deleted: true。
import { sql } from "./db.js";
import {
  getScopedMemoryItem,
  readItemMemoryLog,
  scopeOwner,
  type MemoryEvidence,
  type MemoryItem,
  type MemoryLogEntry,
  type MemoryScope,
} from "./memory.js";
import { getConversation } from "./store.js";

export type EvidenceSnippet = {
  role: "user" | "assistant" | "system";
  author?: string;
  text: string;
  at: number;
  highlight?: boolean;
  seq?: number;
  msgId?: string;
};

export type ResolvedEvidenceSource = {
  convKey: string;
  kind: "conv" | "channel";
  title: string;
  channelId?: string;
  at: number;
  excerpt?: string;
  deleted: boolean;
  snippets: EvidenceSnippet[];
};

export type MemoryItemEvidenceDetail = {
  item: MemoryItem;
  logs: MemoryLogEntry[];
  sources: ResolvedEvidenceSource[];
};

const SNIPPET_CLIP = 280;

function clip(text: string, max = SNIPPET_CLIP): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function resolveChannelSource(ev: MemoryEvidence, fallbackChannelId?: string): ResolvedEvidenceSource {
  const parsedCh = /^ch:([^:]+):/.exec(ev.convKey)?.[1] ?? fallbackChannelId;
  const ch = parsedCh
    ? (sql("SELECT id, name, archived_at FROM bot_channels WHERE id = ?").get(parsedCh) as
        | { id: string; name: string; archived_at: number | null }
        | undefined)
    : undefined;
  if (!ch || ch.archived_at) {
    return {
      convKey: ev.convKey,
      kind: "channel",
      ...(parsedCh ? { channelId: parsedCh } : {}),
      title: ch ? `#${ch.name}（已归档）` : "已删除群组",
      at: ev.at,
      ...(ev.excerpt ? { excerpt: ev.excerpt } : {}),
      deleted: true,
      snippets: [],
    };
  }
  type ChMsgRow = { seq: number; id: string; author_kind: string; author_name: string; text: string; created_at: number };
  let anchorSeq: number | undefined = ev.seq;
  if (anchorSeq === undefined && ev.msgId) {
    const found = sql("SELECT seq FROM bot_channel_messages WHERE channel_id = ? AND id = ?").get(ch.id, ev.msgId) as
      | { seq: number }
      | undefined;
    anchorSeq = found?.seq;
  }
  if (anchorSeq === undefined) {
    const near = sql(
      "SELECT seq FROM bot_channel_messages WHERE channel_id = ? AND status = 'completed' AND author_kind != 'system' ORDER BY abs(created_at - ?) ASC LIMIT 1",
    ).get(ch.id, ev.at) as { seq: number } | undefined;
    anchorSeq = near?.seq;
  }
  let rows: ChMsgRow[] = [];
  if (anchorSeq !== undefined) {
    const before = (
      sql(
        "SELECT seq, id, author_kind, author_name, text, created_at FROM bot_channel_messages WHERE channel_id = ? AND seq <= ? AND status = 'completed' AND trim(text) != '' ORDER BY seq DESC LIMIT 3",
      ).all(ch.id, anchorSeq) as ChMsgRow[]
    ).reverse();
    const after = sql(
      "SELECT seq, id, author_kind, author_name, text, created_at FROM bot_channel_messages WHERE channel_id = ? AND seq > ? AND status = 'completed' AND trim(text) != '' ORDER BY seq ASC LIMIT 2",
    ).all(ch.id, anchorSeq) as ChMsgRow[];
    rows = [...before, ...after];
  }
  const snippets: EvidenceSnippet[] = rows.map((r) => ({
    role: r.author_kind === "user" ? "user" : r.author_kind === "bot" ? "assistant" : "system",
    author: r.author_name,
    text: clip(r.text),
    at: r.created_at,
    seq: r.seq,
    msgId: r.id,
    ...(anchorSeq !== undefined && r.seq === anchorSeq ? { highlight: true } : {}),
  }));
  return {
    convKey: ev.convKey,
    kind: "channel",
    channelId: ch.id,
    title: `#${ch.name}`,
    at: ev.at,
    ...(ev.excerpt ? { excerpt: ev.excerpt } : {}),
    deleted: false,
    snippets,
  };
}

function resolveConvSource(ownerId: string, ev: MemoryEvidence): ResolvedEvidenceSource {
  const conv = getConversation(ev.convKey);
  const title =
    conv?.title ||
    (ev.convKey.startsWith("feishu:") ? "飞书私聊" : ev.convKey.startsWith("weixin:") ? "微信对话" : "未命名对话");
  if (!conv || conv.hidden) {
    return {
      convKey: ev.convKey,
      kind: "conv",
      title: conv?.title ? `${conv.title}（已删除）` : "已删除对话",
      at: ev.at,
      deleted: true,
      snippets: [],
    };
  }
  type HistRow = { id: number; role: "u" | "a"; text: string; ts: number; msg_id: string | null; ord: number };
  let anchorOrd: number | undefined;
  if (ev.msgId) {
    const byMsg = sql(
      "SELECT coalesce(source_order, id) AS ord FROM history WHERE user_id = ? AND conv_key = ? AND msg_id = ? LIMIT 1",
    ).get(ownerId, ev.convKey, ev.msgId) as { ord: number } | undefined;
    anchorOrd = byMsg?.ord;
  }
  if (anchorOrd === undefined) {
    const near = sql(
      "SELECT coalesce(source_order, id) AS ord FROM history WHERE user_id = ? AND conv_key = ? ORDER BY abs(ts - ?) ASC LIMIT 1",
    ).get(ownerId, ev.convKey, ev.at) as { ord: number } | undefined;
    anchorOrd = near?.ord;
  }
  let rows: HistRow[] = [];
  if (anchorOrd !== undefined) {
    const before = (
      sql(
        "SELECT id, role, text, ts, msg_id, coalesce(source_order, id) AS ord FROM history WHERE user_id = ? AND conv_key = ? AND coalesce(source_order, id) <= ? ORDER BY coalesce(source_order, id) DESC LIMIT 3",
      ).all(ownerId, ev.convKey, anchorOrd) as HistRow[]
    ).reverse();
    const after = sql(
      "SELECT id, role, text, ts, msg_id, coalesce(source_order, id) AS ord FROM history WHERE user_id = ? AND conv_key = ? AND coalesce(source_order, id) > ? ORDER BY coalesce(source_order, id) ASC LIMIT 2",
    ).all(ownerId, ev.convKey, anchorOrd) as HistRow[];
    rows = [...before, ...after];
  }
  const snippets: EvidenceSnippet[] = rows.map((r) => ({
    role: r.role === "u" ? "user" : "assistant",
    text: clip(r.text),
    at: r.ts,
    ...(r.msg_id ? { msgId: r.msg_id } : {}),
    ...(anchorOrd !== undefined && r.ord === anchorOrd ? { highlight: true } : {}),
  }));
  return {
    convKey: ev.convKey,
    kind: "conv",
    title,
    at: ev.at,
    ...(ev.excerpt ? { excerpt: ev.excerpt } : {}),
    deleted: false,
    snippets,
  };
}

export function getMemoryItemEvidence(scope: MemoryScope, itemId: string): MemoryItemEvidenceDetail | undefined {
  const item = getScopedMemoryItem(scope, itemId);
  if (!item) return undefined;
  const ownerId = scopeOwner(scope);
  const logs = readItemMemoryLog(ownerId, item.id, 20);
  const rawList: MemoryEvidence[] = item.evidence?.length
    ? item.evidence
    : item.sourceConv
      ? [{ convKey: item.sourceConv, at: item.createdAt }]
      : [];
  const sources = rawList.map((ev) =>
    scope.type === "channel" || ev.convKey.startsWith("ch:")
      ? resolveChannelSource(ev, scope.type === "channel" ? scope.id : undefined)
      : resolveConvSource(ownerId, ev),
  );
  return { item, logs, sources };
}
