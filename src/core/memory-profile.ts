// L2 综合画像层（Living Profile / MEMORY.md）：
//   - 在 L1 原子事实库（memory_items）之上，按 Scope（个人 / 群组 / Bot）维护一份结构化 Markdown 综合画像文档；
//   - 支持 Dreaming 后台周期综合（合并碎片、处理时间演化、附 [^m_id] 可追溯角标）、版本历史回滚、以及用户划词纠偏与设禁区闭环。
import { sql, transaction } from "./db.js";
import {
  addScopedMemoryEntry,
  isProtected,
  listScopedMemoryItems,
  listUnsynthesizedItems,
  localDate,
  looksSecret,
  markItemsSynthesized,
  scopeOwner,
  setScopedMemoryTier,
  type MemoryItem,
  type MemoryScope,
  type MemoryScopeType,
} from "./memory.js";
import type { MemorySummary } from "./memory-summaries.js";
import type { AgentDriver } from "./types.js";

export type MemoryProfile = {
  scopeType: MemoryScopeType;
  scopeId: string;
  ownerId: string;
  content: string;
  rev: number;
  sourceItemIds: string[];
  updatedAt: number;
  updatedBy: string;
  lastSynthesizedAt?: number;
};

export type MemoryProfileRevision = {
  id: number;
  scopeType: MemoryScopeType;
  scopeId: string;
  rev: number;
  content: string;
  actor: string;
  note?: string;
  at: number;
};

export const PROFILE_LIMITS = {
  maxChars: 4000,
  promptInputMax: 24_000,
  maxRevisionsKept: 30,
  minItemsAuto: 3,
} as const;

type ProfileRow = {
  scope_type: MemoryScopeType;
  scope_id: string;
  owner_id: string;
  content: string;
  rev: number;
  source_item_ids: string;
  updated_at: number;
  updated_by: string;
  last_synthesized_at: number | null;
};

type RevisionRow = {
  id: number;
  scope_type: MemoryScopeType;
  scope_id: string;
  owner_id: string;
  rev: number;
  content: string;
  actor: string;
  note: string | null;
  at: number;
};

function parseIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
  } catch {
    return [];
  }
}

function rowToProfile(r: ProfileRow): MemoryProfile {
  return {
    scopeType: r.scope_type,
    scopeId: r.scope_id,
    ownerId: r.owner_id,
    content: r.content,
    rev: r.rev,
    sourceItemIds: parseIds(r.source_item_ids),
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
    ...(r.last_synthesized_at ? { lastSynthesizedAt: r.last_synthesized_at } : {}),
  };
}

function rowToRevision(r: RevisionRow): MemoryProfileRevision {
  return {
    id: r.id,
    scopeType: r.scope_type,
    scopeId: r.scope_id,
    rev: r.rev,
    content: r.content,
    actor: r.actor,
    ...(r.note ? { note: r.note } : {}),
    at: r.at,
  };
}

export function readMemoryProfile(scope: MemoryScope): MemoryProfile {
  const ownerId = scopeOwner(scope);
  const row = sql(
    "SELECT scope_type, scope_id, owner_id, content, rev, source_item_ids, updated_at, updated_by, last_synthesized_at FROM memory_profiles WHERE scope_type = ? AND scope_id = ?",
  ).get(scope.type, scope.id) as ProfileRow | undefined;
  if (!row) {
    return {
      scopeType: scope.type,
      scopeId: scope.id,
      ownerId,
      content: "",
      rev: 0,
      sourceItemIds: [],
      updatedAt: 0,
      updatedBy: "system",
    };
  }
  return rowToProfile(row);
}

/** 提取 Markdown 画像中合法的角标引用（[^m_xxxx] / [^cmem_xxxx]）。 */
export function extractCitedIds(markdown: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /\[\^((?:m|cmem)_[a-f0-9]+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown))) {
    const id = m[1]!;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** 清理模型可能编造的不存在引用角标，避免前端渲染出死链。 */
export function sanitizeProfileCitations(markdown: string, validIds: Set<string>): string {
  return markdown
    .replace(/\[\^((?:m|cmem)_[a-f0-9]+)\]/g, (full, id: string) => (validIds.has(id) ? full : ""))
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

export function saveMemoryProfile(
  scope: MemoryScope,
  content: string,
  opts: { actor: string; sourceItemIds?: string[]; note?: string; synthesizedAt?: number; now?: number } = { actor: "user" },
): MemoryProfile {
  const ownerId = scopeOwner(scope);
  const cleaned = String(content ?? "").replace(/\r\n/g, "\n").trim().slice(0, PROFILE_LIMITS.maxChars);
  if (opts.actor !== "user" && looksSecret(cleaned)) {
    throw new Error("综合画像内容疑似包含密码或密钥，已拦截保存。");
  }
  const now = opts.now ?? Date.now();
  return transaction(() => {
    const prev = readMemoryProfile(scope);
    const nextRev = prev.rev + 1;
    const cited = opts.sourceItemIds ?? extractCitedIds(cleaned);
    const lastSynth = opts.synthesizedAt ?? prev.lastSynthesizedAt ?? null;
    sql(
      `INSERT INTO memory_profiles (scope_type, scope_id, owner_id, content, rev, source_item_ids, updated_at, updated_by, last_synthesized_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_type, scope_id) DO UPDATE SET
         owner_id = excluded.owner_id,
         content = excluded.content,
         rev = excluded.rev,
         source_item_ids = excluded.source_item_ids,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by,
         last_synthesized_at = excluded.last_synthesized_at`,
    ).run(scope.type, scope.id, ownerId, cleaned, nextRev, JSON.stringify(cited), now, opts.actor, lastSynth);

    sql(
      `INSERT INTO memory_profile_revisions (scope_type, scope_id, owner_id, rev, content, actor, note, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(scope.type, scope.id, ownerId, nextRev, cleaned, opts.actor, opts.note ?? null, now);

    // 只保留最近 N 个历史版本，防止表无限增长
    sql(
      `DELETE FROM memory_profile_revisions
       WHERE scope_type = ? AND scope_id = ? AND id NOT IN (
         SELECT id FROM memory_profile_revisions WHERE scope_type = ? AND scope_id = ? ORDER BY id DESC LIMIT ?
       )`,
    ).run(scope.type, scope.id, scope.type, scope.id, PROFILE_LIMITS.maxRevisionsKept);

    if (opts.synthesizedAt && cited.length > 0) {
      markItemsSynthesized(scope, cited, opts.synthesizedAt);
    }
    return readMemoryProfile(scope);
  });
}

export function listMemoryProfileRevisions(scope: MemoryScope, limit = 15): MemoryProfileRevision[] {
  const rows = sql(
    `SELECT id, scope_type, scope_id, owner_id, rev, content, actor, note, at
     FROM memory_profile_revisions
     WHERE scope_type = ? AND scope_id = ?
     ORDER BY id DESC LIMIT ?`,
  ).all(scope.type, scope.id, Math.max(1, Math.min(50, limit))) as RevisionRow[];
  return rows.map(rowToRevision);
}

export function restoreMemoryProfileRevision(scope: MemoryScope, revisionId: number, actor = "user"): MemoryProfile {
  const row = sql(
    "SELECT id, scope_type, scope_id, owner_id, rev, content, actor, note, at FROM memory_profile_revisions WHERE id = ? AND scope_type = ? AND scope_id = ?",
  ).get(revisionId, scope.type, scope.id) as RevisionRow | undefined;
  if (!row) throw new Error("找不到该画像历史版本");
  return saveMemoryProfile(scope, row.content, {
    actor,
    note: `恢复到版本 v${row.rev}`,
  });
}

export function clearMemoryProfile(scope: MemoryScope): void {
  transaction(() => {
    sql("DELETE FROM memory_profiles WHERE scope_type = ? AND scope_id = ?").run(scope.type, scope.id);
    sql("DELETE FROM memory_profile_revisions WHERE scope_type = ? AND scope_id = ?").run(scope.type, scope.id);
  });
}

// ---------- Dreaming 综合管道（L1 事实库 → L2 综合画像） ----------

export const PROFILE_SYNTHESIS_SCHEMA = {
  type: "object",
  properties: {
    content: { type: "string" },
    summary_note: { type: "string" },
  },
  required: ["content", "summary_note"],
  additionalProperties: false,
};

function synthesisSystemPrompt(scopeType: MemoryScopeType): string {
  if (scopeType === "channel") {
    return [
      "你在维护一个多 Bot 开发/协作群组的长期项目记忆文档（MEMORY.md）。",
      "输入包含：群组专属指令、上一版综合记忆文档（如有）、以及群组底层原子事实条目（每条带 [id]、日期和类型）。",
      "",
      "编写规则：",
      "- 用中文输出结构化 Markdown，使用二级标题（`##`）按主题组织（如：项目架构与模块、仓库与开发约定、关键技术决策、环境与依赖、近期重点关注）。只保留有实质内容的分节，不要写空章节。",
      "- 综合多条碎片事实，按时间线融合演化过程（以最新事实为准，淘汰明显已被替代的旧状态），让整篇文档连贯可读。",
      "- **严格保留溯源角标**：在每个关键论断或列表项末尾，附上它依据的底层条目 ID，格式为 `[^cmem_xxxx]`（多条依据可连写如 `[^cmem_a][^cmem_b]`，最多 3 个）。**只允许使用输入中真实存在的 ID，绝不可编造 ID**。",
      "- 标着「禁区/不再提及（constraint）」的条目代表团队明确要求回避的边界，**不要把被禁止的内容展开写进画像正文里**，只需确保正文绝不违背这些边界。",
      "- 严禁编造输入中没有的事实，严禁写入密码、密钥或令牌。总字数控制在 2500 字以内。",
      "- `summary_note` 用 20 字以内概括本次更新的要点（如「整合内存隔离与构建规范」）。",
    ].join("\n");
  }
  return [
    "你在维护一个 AI 助手对用户的长期综合画像文档（MEMORY.md，类似 ChatGPT Dreaming Memory Summary）。",
    "输入包含：用户自己写的「关于我」、上一版综合画像（如有）、底层原子事实条目（每条带 [id]、日期和类型）、以及近期月度摘要参考。",
    "",
    "编写规则：",
    "- 用中文输出结构化 Markdown，使用二级标题（`##`）按主题归类（如：身份与背景、工作与项目、习惯与偏好、常用设备与环境、近期关注）。只保留有实质内容的分节，不要写空章节。",
    "- 跨多条事实做综合理解与时间演化归纳（例如从早期学习 A 到近期全面迁移到 B，写成连贯的现状与演进，而不是平铺罗列）。",
    "- 标着「受保护」的事实必须忠实反映，不可扭曲或丢弃。",
    "- **严格保留溯源角标**：在每个关键论断或要点末尾，附上它依据的底层条目 ID，格式为 `[^m_xxxx]`（多条依据可连写如 `[^m_a][^m_b]`，最多 3 个）。**只允许使用输入中真实存在的 ID，绝不可编造 ID**。",
    "- 标着「禁区/不再提及（constraint）」的条目代表用户明确要求以后不再主动提及的话题，**绝对不要把这些被禁话题写入画像正文**。",
    "- 严禁凭空编造输入中没有的信息，严禁写入密码、密钥、验证码、证件号等敏感信息。总字数控制在 2500 字以内。",
    "- `summary_note` 用 20 字以内概括本次综合更新的要点（如「更新近期架构关注与开发习惯」）。",
  ].join("\n");
}

function buildSynthesisPrompt(params: {
  scope: MemoryScope;
  prev: MemoryProfile;
  items: MemoryItem[];
  about?: string;
  channelName?: string;
  channelInstructions?: string;
  recentMonths?: MemorySummary[];
  now: number;
}): string {
  const { scope, prev, items, about, channelName, channelInstructions, recentMonths, now } = params;
  const lines: string[] = [`今天是 ${localDate(now)}。`];
  if (scope.type === "channel") {
    lines.push("", `## 群组信息`, `名称：#${channelName || scope.id}`);
    if (channelInstructions?.trim()) lines.push("", "### 群组专属指令", channelInstructions.trim().slice(0, 2000));
  } else {
    lines.push("", "## 关于我（用户手写，最高优先级参考）", about?.trim() || "（未填写）");
  }
  if (prev.content.trim()) {
    lines.push("", `## 上一版综合画像（rev ${prev.rev}）`, prev.content.trim().slice(0, 3500));
  }
  if (recentMonths && recentMonths.length > 0) {
    lines.push("", "## 近期月度背景（仅作时间脉络参考，不要脱离事实编造）");
    for (const m of recentMonths.slice(0, 2)) {
      lines.push(`- ${m.scope}「${m.title}」：${m.text.slice(0, 350)}`);
    }
  }
  const constraints = items.filter((i) => i.kind === "constraint");
  if (constraints.length > 0) {
    lines.push("", "## 禁区与回避边界（constraint，绝对不要把这些话题写进画像正文）");
    for (const c of constraints) {
      lines.push(`- [${c.id}] ${c.text}`);
    }
  }
  const facts = items.filter((i) => i.kind !== "constraint");
  lines.push("", `## 底层事实条目（共 ${facts.length} 条）`);
  let used = lines.reduce((n, l) => n + l.length + 1, 0);
  const ordered = [
    ...facts.filter((i) => i.tier === "core"),
    ...facts.filter((i) => i.tier !== "core"),
  ];
  for (const i of ordered) {
    const tags = [
      isProtected(i) ? "受保护" : "",
      i.tier === "core" ? "core" : "active",
      i.kind === "preference" ? "偏好" : "",
    ]
      .filter(Boolean)
      .join("，");
    const until = i.validUntil ? `，至 ${localDate(i.validUntil)}` : "";
    const line = `- [${i.id}]（${tags}）${localDate(i.observedAt ?? i.createdAt)}${until}：${i.text}`;
    if (used + line.length + 1 > PROFILE_LIMITS.promptInputMax) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}

export type SynthesizeOutcome = {
  updated: boolean;
  skipped?: string;
  error?: string;
  profile: MemoryProfile;
  note?: string;
  itemCount: number;
};

export async function synthesizeMemoryProfile(
  scope: MemoryScope,
  opts: {
    driver: AgentDriver;
    model?: string;
    about?: string;
    channelName?: string;
    channelInstructions?: string;
    recentMonths?: MemorySummary[];
    now?: number;
    force?: boolean;
    actor?: string;
  },
): Promise<SynthesizeOutcome> {
  const now = opts.now ?? Date.now();
  const prev = readMemoryProfile(scope);
  const allLive = listScopedMemoryItems(scope, "live").filter((i) => !i.validUntil || i.validUntil > now);
  const nonConstraint = allLive.filter((i) => i.kind !== "constraint");
  if (!opts.force && nonConstraint.length < PROFILE_LIMITS.minItemsAuto) {
    return {
      updated: false,
      skipped: `记忆条目不足 ${PROFILE_LIMITS.minItemsAuto} 条，暂不综合画像`,
      profile: prev,
      itemCount: allLive.length,
    };
  }
  if (allLive.length === 0 && !opts.about?.trim()) {
    return {
      updated: false,
      skipped: "目前还没有可综合的记忆条目",
      profile: prev,
      itemCount: 0,
    };
  }
  if (!opts.force && prev.content.trim()) {
    const unsynth = listUnsynthesizedItems(scope, now);
    if (unsynth.length === 0) {
      return {
        updated: false,
        skipped: "自上次综合以来没有新增或变动的记忆",
        profile: prev,
        itemCount: allLive.length,
      };
    }
  }
  if (!opts.driver.complete) {
    return { updated: false, error: "当前引擎不支持后台结构化综合", profile: prev, itemCount: allLive.length };
  }
  const prompt = buildSynthesisPrompt({
    scope,
    prev,
    items: allLive,
    about: opts.about,
    channelName: opts.channelName,
    channelInstructions: opts.channelInstructions,
    recentMonths: opts.recentMonths,
    now,
  });
  let raw: unknown;
  try {
    raw = await opts.driver.complete({
      system: synthesisSystemPrompt(scope.type),
      prompt,
      schema: PROFILE_SYNTHESIS_SCHEMA,
      ...(opts.model ? { model: opts.model } : {}),
      timeoutMs: 180_000,
    });
  } catch (err) {
    return {
      updated: false,
      error: err instanceof Error ? err.message : String(err),
      profile: prev,
      itemCount: allLive.length,
    };
  }
  const obj = (raw ?? {}) as { content?: unknown; summary_note?: unknown };
  const rawContent = typeof obj.content === "string" ? obj.content.trim() : "";
  if (!rawContent) {
    return { updated: false, error: "模型未返回有效的画像正文", profile: prev, itemCount: allLive.length };
  }
  const validIds = new Set(allLive.map((i) => i.id));
  const sanitized = sanitizeProfileCitations(rawContent, validIds).slice(0, PROFILE_LIMITS.maxChars);
  if (looksSecret(sanitized)) {
    return { updated: false, error: "生成结果疑似包含敏感凭据，已安全拦截", profile: prev, itemCount: allLive.length };
  }
  const note = typeof obj.summary_note === "string" && obj.summary_note.trim() ? obj.summary_note.trim().slice(0, 60) : "周期综合画像";
  const allIds = allLive.map((i) => i.id);
  const saved = saveMemoryProfile(scope, sanitized, {
    actor: opts.actor ?? "auto",
    sourceItemIds: extractCitedIds(sanitized),
    note,
    synthesizedAt: now,
    now,
  });
  // 将本轮参与输入的所有活跃事实都标记为已综合（避免未被显式引用的旧条目反复触发重算）
  markItemsSynthesized(scope, allIds, now);
  return { updated: true, profile: saved, note, itemCount: allLive.length };
}

// ---------- 划词纠偏与设禁区闭环 ----------

export type ProfileCorrectionInput = {
  mode: "correct" | "forbid";
  selectedText: string;
  correction?: string;
  citedItemIds?: string[];
  driver?: AgentDriver;
  model?: string;
  about?: string;
  channelName?: string;
  channelInstructions?: string;
};

export type ProfileCorrectionResult = {
  item: MemoryItem;
  archivedIds: string[];
  profile: MemoryProfile;
  recompiled: boolean;
};

/** 确定性局部更新 L2 文档（无模型或模型超时时的即时兜底，保证用户操作 0 失败）。 */
function patchProfileLocally(
  content: string,
  selectedText: string,
  mode: "correct" | "forbid",
  replacement: string,
  newItemId: string,
): string {
  const sel = selectedText.trim();
  if (!content.trim()) return content;
  if (!sel) return content;
  if (mode === "forbid") {
    const lines = content.split("\n");
    const kept = lines.filter((line) => !line.includes(sel));
    if (kept.length !== lines.length) return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    return content.replace(sel, "").replace(/\n{3,}/g, "\n\n").trim();
  }
  if (content.includes(sel)) {
    return content.replace(sel, `${replacement} [^${newItemId}]`).trim();
  }
  return `${content.trim()}\n\n## 补充纠偏\n- ${replacement} [^${newItemId}]`.slice(0, PROFILE_LIMITS.maxChars);
}

/**
 * 用户在 L2 综合画像中划词纠正或标为「不再提及」：
 * 1. 先落一条受保护的 L1 事实（source='user', locked=true；forbid 记为 kind='constraint'），防后续 Dreaming 反弹；
 * 2. 将被选片段关联的旧条目归档（保留历史与撤销能力）；
 * 3. 若有可用模型且存在画像，尝试立即增量重编译 L2；否则做确定性局部更新并落新版本。
 */
export async function applyProfileCorrection(
  scope: MemoryScope,
  input: ProfileCorrectionInput,
): Promise<ProfileCorrectionResult> {
  const selected = String(input.selectedText ?? "").trim().slice(0, 500);
  if (!selected) throw new Error("请先选中画像中需要处理的内容");
  const mode = input.mode === "forbid" ? "forbid" : "correct";
  const rawCorrection = String(input.correction ?? "").trim();
  if (mode === "correct" && !rawCorrection) throw new Error("请填写纠正后的内容");

  const itemText =
    mode === "forbid"
      ? rawCorrection
        ? `不要主动提及：${rawCorrection}`
        : `不要主动提及关于「${selected.slice(0, 120)}」的内容`
      : rawCorrection;

  const { item } = addScopedMemoryEntry(scope, itemText, "user", {
    tier: "core",
    kind: mode === "forbid" ? "constraint" : "fact",
    locked: true,
    idPrefix: scope.type === "channel" ? "cmem_" : "m_",
  });

  // 归档选中片段所引用的旧条目（保留在归档层，用户可随时查看/恢复）
  const candidateIds = new Set<string>([...(input.citedItemIds ?? []), ...extractCitedIds(selected)]);
  candidateIds.delete(item.id);
  const archivedIds: string[] = [];
  for (const id of candidateIds) {
    try {
      const archived = setScopedMemoryTier(scope, id, "archive", {
        actor: "user",
        note: mode === "forbid" ? "划词设为禁区" : "已被画像纠偏替代",
      });
      if (archived.tier === "archive") archivedIds.push(id);
    } catch {
      // 该 ID 可能已不在本 scope 或已删除，安全跳过
    }
  }

  const prev = readMemoryProfile(scope);
  // 尝试用 AI 即时重编译；不可用或失败时自动降级为确定性局部替换
  let recompiled = false;
  let nextProfile = prev;
  if (input.driver?.complete && prev.content.trim()) {
    const res = await synthesizeMemoryProfile(scope, {
      driver: input.driver,
      model: input.model,
      about: input.about,
      channelName: input.channelName,
      channelInstructions: input.channelInstructions,
      force: true,
      actor: "user",
    });
    if (res.updated) {
      recompiled = true;
      nextProfile = res.profile;
    }
  }
  if (!recompiled && prev.content.trim()) {
    const patched = patchProfileLocally(prev.content, selected, mode, rawCorrection || itemText, item.id);
    nextProfile = saveMemoryProfile(scope, patched, {
      actor: "user",
      note: mode === "forbid" ? "划词设为禁区" : "划词纠偏",
    });
    markItemsSynthesized(scope, [item.id], Date.now());
  }

  return { item, archivedIds, profile: nextProfile, recompiled };
}
