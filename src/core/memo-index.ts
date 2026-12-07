import { MemoStorage, editable, type MemoListEntry } from "../channels/web/memo-storage.js";
import { withMemoLock } from "../channels/web/memo-collab.js";
import { HttpError } from "../channels/web/http.js";
import { sql, transaction } from "./db.js";
import { ftsIndexText, ftsMatch, needles, terms } from "./fts.js";
import { memoSources, canIndexMemo, setExpertMemoAccess, validMemoPath, type MemoSource } from "./memo-sources.js";
import { getUser, isAdmin, listUsers } from "./users.js";

const scope = "owner = ? AND source = ?";
type Job = { scanned: number; error?: string; pending?: Promise<void> };
const jobs = new Map<string, Job>(); // Source IDs are UUIDs.
let timer: NodeJS.Timeout | undefined;

export type MemoTaskItem = { line: number; text: string; done: boolean };
export type MemoExtractedMeta = { tags: string[]; links: string[]; tasks: MemoTaskItem[] };

const HEX_COLOR = /^(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export function extractMemoMeta(text: string): MemoExtractedMeta {
  const tags = new Set<string>();
  const links = new Set<string>();
  const tasks: MemoTaskItem[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let startLine = 0;

  // Optional YAML frontmatter tags
  if (lines[0]?.trim() === "---") {
    let end = -1;
    for (let i = 1; i < Math.min(lines.length, 80); i++) {
      if (lines[i]!.trim() === "---" || lines[i]!.trim() === "...") { end = i; break; }
    }
    if (end > 0) {
      startLine = end + 1;
      let inTags = false;
      for (let i = 1; i < end; i++) {
        const line = lines[i]!;
        const inline = /^tags\s*:\s*(.*)$/i.exec(line.trim());
        if (inline) {
          const rest = inline[1]!.trim();
          if (rest) {
            inTags = false;
            const cleaned = rest.replace(/^\[|\]$/g, "");
            for (const raw of cleaned.split(/[,，]/)) {
              const t = raw.trim().replace(/^['"#]+|['"]+$/g, "");
              if (t && t.length <= 40) tags.add(t);
            }
          } else {
            inTags = true;
          }
        } else if (inTags) {
          const item = /^-\s+(.+)$/.exec(line.trim());
          if (item) {
            const t = item[1]!.trim().replace(/^['"#]+|['"]+$/g, "");
            if (t && t.length <= 40) tags.add(t);
          } else if (line.trim() && !line.startsWith(" ") && !line.startsWith("\t")) {
            inTags = false;
          }
        }
      }
    }
  }

  let fence: string | null = null;
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!fence) fence = marker;
      else if (fence === marker && trimmed.replace(new RegExp(`^${marker}+`), "").trim() === "") fence = null;
      continue;
    }
    if (fence) continue;

    // Task list items
    const taskMatch = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[([ xX])\][ \t]+(.*)$/.exec(line);
    if (taskMatch && tasks.length < 200) {
      const taskText = taskMatch[2]!.trim();
      if (taskText) tasks.push({ line: i + 1, text: taskText.slice(0, 200), done: taskMatch[1] !== " " });
    }

    // Strip inline code before scanning tags and links
    const plain = line.replace(/`[^`]*`/g, " ");

    // Inline #tags (avoid headings, URLs, pure numbers, hex colors)
    for (const m of plain.matchAll(/(?:^|[\s(（[【,，;；])#([\p{L}\p{N}_/-]{1,40})/gu)) {
      const tag = m[1]!.replace(/\/+$/g, "");
      if (!tag || /^\d+$/.test(tag) || HEX_COLOR.test(tag)) continue;
      tags.add(tag);
    }

    // Wiki-links [[target#heading|alias]]
    for (const m of plain.matchAll(/\[\[([^\]\n|#]+)(?:#[^\]\n|]*)?(?:\|[^\]\n]+)?\]\]/g)) {
      const target = m[1]!.trim();
      if (target) links.add(target);
    }

    // Relative Markdown links [label](target.md)
    for (const m of plain.matchAll(/\]\(<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\)/g)) {
      let target = m[1]!.split("#")[0]!.split("?")[0]!.trim();
      if (!target || /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(target)) continue;
      try { target = decodeURIComponent(target); } catch { /* literal % */ }
      if (target) links.add(target);
    }
  }

  return { tags: [...tags].slice(0, 100), links: [...links].slice(0, 200), tasks };
}

export function indexMemo(
  owner: string,
  source: string,
  filePath: string,
  text: string,
  version: string,
  opts?: { fingerprint?: string; mtime?: number },
) {
  const key = [owner, source, filePath];
  const existing = sql(`SELECT version, fingerprint, tags FROM memo_documents WHERE ${scope} AND path = ?`).get(...key) as
    | { version?: string; fingerprint?: string; tags?: string | null }
    | undefined;
  if (existing?.version === version && existing.tags !== null && existing.tags !== undefined) {
    if (opts?.fingerprint && existing.fingerprint !== opts.fingerprint) {
      sql(`UPDATE memo_documents SET fingerprint = ?, mtime = COALESCE(?, mtime) WHERE ${scope} AND path = ?`).run(
        opts.fingerprint, opts.mtime ?? null, ...key,
      );
    }
    return;
  }
  const meta = extractMemoMeta(text);
  transaction(() => {
    sql(`DELETE FROM memo_documents WHERE ${scope} AND path = ?`).run(...key);
    const { lastInsertRowid } = sql(
      "INSERT INTO memo_documents(owner,source,path,version,body,fingerprint,mtime,tags,links,tasks) VALUES(?,?,?,?,?,?,?,?,?,?)",
    ).run(
      ...key,
      version,
      text,
      opts?.fingerprint ?? null,
      opts?.mtime ?? Date.now(),
      JSON.stringify(meta.tags),
      JSON.stringify(meta.links),
      JSON.stringify(meta.tasks),
    );
    sql("INSERT INTO memo_fts(rowid,path,body) VALUES(?,?,?)").run(lastInsertRowid, ftsIndexText(filePath), ftsIndexText(text));
  });
}

export function removeMemoIndexEntry(owner: string, source: string, filePath: string) {
  sql(`DELETE FROM memo_documents WHERE ${scope} AND path = ?`).run(owner, source, filePath);
}

export function removeMemoFolderIndex(owner: string, source: string, dirPath: string) {
  const prefix = dirPath + "/";
  sql(`DELETE FROM memo_documents WHERE ${scope} AND substr(path, 1, length(?)) = ?`).run(owner, source, prefix, prefix);
}

export function clearMemoIndex(owner: string, source: string) {
  jobs.delete(source);
  transaction(() => {
    sql(`DELETE FROM memo_documents WHERE ${scope}`).run(owner, source);
    sql(`DELETE FROM memo_scans WHERE ${scope}`).run(owner, source);
  });
}

export function memoIndexStatus(owner: string, source: string) {
  const last = sql(`SELECT success FROM memo_scans WHERE ${scope}`).get(owner, source);
  const job = jobs.get(source);
  return { success: Number(last?.success ?? 0), scanned: job?.scanned ?? 0, running: !!job?.pending, error: job?.error };
}

// A failed local index update must not turn a successful remote PUT into a
// failed edit. The periodic scan retries it using the remote file as truth.
export function indexSavedMemo(owner: string, source: string, filePath: string, text: string, version: string, opts?: { fingerprint?: string; mtime?: number }) {
  try {
    indexMemo(owner, source, filePath, text, version, opts);
    // Mark as scanned if this is the first save on a local vault so search/tags work immediately.
    const existingScan = sql(`SELECT success FROM memo_scans WHERE ${scope}`).get(owner, source);
    if (!existingScan) sql("INSERT OR REPLACE INTO memo_scans VALUES(?,?,?)").run(owner, source, Date.now());
  } catch {
    const job = jobs.get(source) ?? { scanned: 0 };
    job.error = "最近保存的笔记尚未完成索引，请刷新索引";
    jobs.set(source, job);
  }
}

type ListedTextFile = { path: string; etag?: string; fingerprint?: string; mtime?: number };

async function listAllTextFiles(storage: MemoStorage, current: () => boolean): Promise<ListedTextFile[]> {
  const results: ListedTextFile[] = [];
  const folders = new Set([""]);
  for (const folder of folders) {
    let cursor = "";
    const cursors = new Set<string>();
    do {
      if (!current()) return results;
      const page = await storage.list(folder, cursor);
      for (const entry of page.entries) {
        const entryPath = folder ? folder + "/" + entry.name : entry.name;
        if (entryPath === ".agent-loft-trash" || !validMemoPath(entryPath)) continue;
        if (entry.directory) folders.add(entryPath);
        else if (editable(entryPath)) results.push({ path: entryPath, etag: entry.etag, fingerprint: entry.fingerprint, mtime: entry.mtime });
      }
      cursor = page.next;
      if (cursor && cursors.has(cursor)) throw new HttpError(502, "存储服务返回了重复的分页标记");
      cursors.add(cursor);
    } while (cursor);
  }
  return results;
}

export function syncMemoIndexAccess(owner: string, before: MemoSource, after: MemoSource) {
  if (!canIndexMemo(after)) clearMemoIndex(owner, after.id);
  else if (!canIndexMemo(before)) void refreshMemoIndex(owner, after);
}

export function purgeExpertMemoAccess(expert: string) {
  for (const user of listUsers()) {
    const grants = memoSources(user.id).filter(s => Object.hasOwn(s.expertAccess ?? {}, expert));
    const changes = new Map(grants.map(s => [s.id, null]));
    for (const { before, after } of setExpertMemoAccess(user.id, expert, changes)) syncMemoIndexAccess(user.id, before, after);
  }
}

export function refreshMemoIndex(owner: string, source: MemoSource) {
  const pending = jobs.get(source.id)?.pending;
  if (pending || !canIndexMemo(source)) return pending;
  const user = getUser(owner);
  if (!user || user.disabled) return;
  const role = user.role;
  const job: Job = { scanned: 0 };
  jobs.set(source.id, job);
  const storage = new MemoStorage(source, isAdmin(user), owner);
  const current = () => {
    const active = getUser(owner);
    return jobs.get(source.id) === job && !!active && !active.disabled && active.role === role &&
      memoSources(owner).some(s => s.id === source.id && canIndexMemo(s));
  };
  job.pending = scanMemoSource(owner, source.id, storage, job, current).finally(() => { job.pending = undefined; });
  return job.pending;
}

const SCAN_CONCURRENCY = 6;

async function scanMemoSource(owner: string, source: string, storage: MemoStorage, job: Job, current: () => boolean) {
  try {
    // Only prune rows present at the start. Concurrent saves get a new row ID.
    const old = sql(`SELECT id,path,version,fingerprint,tags FROM memo_documents WHERE ${scope}`).all(owner, source) as {
      id: number; path: string; version: string; fingerprint: string | null; tags: string | null;
    }[];
    const missing = new Map(old.map(row => [String(row.path), row]));
    const files = await listAllTextFiles(storage, current);
    if (!current()) return;

    const toFetch: { item: ListedTextFile; previous?: (typeof old)[number] }[] = [];
    for (const item of files) {
      if (!current()) return;
      const previous = missing.get(item.path);
      missing.delete(item.path);
      job.scanned++;
      const hasMeta = previous?.tags !== null && previous?.tags !== undefined;
      if (hasMeta && ((item.etag && item.etag === previous?.version) || (item.fingerprint && item.fingerprint === previous?.fingerprint))) {
        continue;
      }
      toFetch.push({ item, previous });
    }

    let cursor = 0;
    let firstError: unknown = null;
    const workers = Array.from({ length: Math.min(SCAN_CONCURRENCY, Math.max(1, toFetch.length)) }, async () => {
      while (cursor < toFetch.length && !firstError && current()) {
        const entry = toFetch[cursor++]!;
        try {
          await withMemoLock(storage.objectURL(entry.item.path).href, async () => {
            if (!current() || firstError) return;
            try {
              const file = await storage.readText(entry.item.path);
              if (current()) {
                indexMemo(owner, source, entry.item.path, file.text, file.version, {
                  fingerprint: entry.item.fingerprint,
                  mtime: entry.item.mtime ?? file.mtime,
                });
              }
            } catch (err) {
              if (!(err instanceof HttpError && [404, 413, 415].includes(err.status))) throw err;
              if (entry.previous) missing.set(entry.item.path, entry.previous);
            }
          });
        } catch (err) {
          firstError ??= err;
        }
      }
    });
    await Promise.all(workers);
    if (firstError) throw firstError;
    if (!current()) return;
    transaction(() => {
      for (const row of missing.values()) sql("DELETE FROM memo_documents WHERE id = ?").run(row.id!);
      sql("INSERT OR REPLACE INTO memo_scans VALUES(?,?,?)").run(owner, source, Date.now());
    });
  } catch (err) {
    job.error = err instanceof HttpError ? err.message : "索引更新失败，请重新刷新";
  }
}

export function startMemoIndexer() {
  if (timer) return;
  const refresh = () => {
    for (const user of listUsers()) {
      if (!user.disabled) for (const source of memoSources(user.id)) {
        if (canIndexMemo(source)) void refreshMemoIndex(user.id, source);
      }
    }
  };
  refresh();
  timer = setInterval(refresh, 10 * 60_000);
  timer.unref();
}
export function stopMemoIndexer() { clearInterval(timer); timer = undefined; jobs.clear(); }

function buildSnippet(body: string, query: string): string {
  const lower = body.toLowerCase();
  const candidates = [...terms(query), ...needles(query)];
  const at = candidates.map(w => lower.indexOf(w)).find(i => i >= 0) ?? 0;
  return body.slice(Math.max(0, at - 60), at + 140);
}

export function searchMemos(
  owner: string,
  sources: MemoSource[],
  query: string,
  folder: string,
  opts?: { limit?: number; offset?: number; tag?: string },
) {
  if (query.length > 512) throw new HttpError(400, "搜索关键词限 512 字符");
  const match = ftsMatch(query);
  if (!match) throw new HttpError(400, "请输入搜索关键词");
  const libraries = sources.map(s => ({ id: s.id, name: s.name, ...memoIndexStatus(owner, s.id) }));
  if (!sources.length) return { libraries, hits: [] };
  const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 20)));
  const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
  const slots = sources.map(() => "?").join(",");
  const prefix = folder ? folder + "/" : "";
  const tag = opts?.tag?.trim();
  const tagClause = tag ? "AND d.tags LIKE ?" : "";
  const tagParams = tag ? [`%"${tag.replace(/["%_\\]/g, "")}"%`] : [];
  const rows = sql(`SELECT d.source,d.path,d.body,d.mtime FROM memo_fts JOIN memo_documents d ON d.id = memo_fts.rowid
    WHERE memo_fts MATCH ? AND d.owner = ? AND d.source IN (${slots}) AND substr(d.path,1,length(?)) = ? ${tagClause}
    ORDER BY bm25(memo_fts, 4, 1), d.path LIMIT ? OFFSET ?`).all(
    match, owner, ...sources.map(s => s.id), prefix, prefix, ...tagParams, limit + 1, offset,
  ) as { source: string; path: string; body: string; mtime: number | null }[];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const hits = page.map(row => ({
    source: row.source,
    library: sources.find(s => s.id === row.source)?.name,
    path: row.path,
    snippet: buildSnippet(String(row.body), query),
    ...(row.mtime ? { mtime: row.mtime } : {}),
  }));
  return { libraries, hits, ...(hasMore ? { hasMore } : {}) };
}

export function queryMemoMeta(owner: string, sourceId: string) {
  const rows = sql(`SELECT path, tags, tasks FROM memo_documents WHERE ${scope}`).all(owner, sourceId) as {
    path: string; tags: string | null; tasks: string | null;
  }[];
  const tagCounts = new Map<string, number>();
  let openTasksCount = 0;
  let totalTasksCount = 0;
  for (const row of rows) {
    if (row.tags) {
      try {
        for (const tag of JSON.parse(row.tags) as string[]) {
          tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
        }
      } catch { /* ignore malformed json */ }
    }
    if (row.tasks) {
      try {
        for (const task of JSON.parse(row.tasks) as MemoTaskItem[]) {
          totalTasksCount++;
          if (!task.done) openTasksCount++;
        }
      } catch { /* ignore malformed json */ }
    }
  }
  const tags = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN"));
  return { totalDocs: rows.length, tags, openTasksCount, totalTasksCount };
}

export function queryMemosByTag(owner: string, sourceId: string, tag: string) {
  const wanted = tag.trim().replace(/^#/, "").toLowerCase();
  if (!wanted) return [];
  const rows = sql(`SELECT path, body, mtime, tags FROM memo_documents WHERE ${scope} AND tags IS NOT NULL ORDER BY COALESCE(mtime, 0) DESC, path`).all(
    owner, sourceId,
  ) as { path: string; body: string; mtime: number | null; tags: string }[];
  const out: { path: string; mtime?: number; snippet: string }[] = [];
  for (const row of rows) {
    try {
      const list = JSON.parse(row.tags) as string[];
      if (list.some(t => t.toLowerCase() === wanted || t.toLowerCase().startsWith(wanted + "/"))) {
        out.push({
          path: row.path,
          ...(row.mtime ? { mtime: row.mtime } : {}),
          snippet: buildSnippet(row.body, "#" + wanted),
        });
      }
    } catch { /* ignore */ }
  }
  return out;
}

export function queryMemoTasks(owner: string, sourceId: string, includeDone = false) {
  const rows = sql(`SELECT path, mtime, tasks FROM memo_documents WHERE ${scope} AND tasks IS NOT NULL AND tasks != '[]' ORDER BY COALESCE(mtime, 0) DESC, path`).all(
    owner, sourceId,
  ) as { path: string; mtime: number | null; tasks: string }[];
  const out: { path: string; line: number; text: string; done: boolean; mtime?: number }[] = [];
  for (const row of rows) {
    try {
      const items = JSON.parse(row.tasks) as MemoTaskItem[];
      for (const item of items) {
        if (!includeDone && item.done) continue;
        out.push({ path: row.path, line: item.line, text: item.text, done: item.done, ...(row.mtime ? { mtime: row.mtime } : {}) });
      }
    } catch { /* ignore */ }
  }
  return out;
}

function noteStemOf(p: string) {
  return p.split("/").pop()!.replace(/\.(md|markdown)$/i, "").toLowerCase();
}

function relativeResolved(fromPath: string, ref: string): string | null {
  const parts = fromPath.split("/").slice(0, -1);
  for (const part of ref.split("/")) {
    if (part === "..") { if (!parts.length) return null; parts.pop(); }
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/").toLowerCase();
}

export function queryMemoBacklinks(owner: string, sourceId: string, targetPath: string) {
  const targetLower = targetPath.toLowerCase();
  const targetNoExt = targetLower.replace(/\.(md|markdown)$/i, "");
  const targetStem = noteStemOf(targetPath);
  const rows = sql(`SELECT path, body, links FROM memo_documents WHERE ${scope} AND path != ? AND links IS NOT NULL AND links != '[]' ORDER BY path`).all(
    owner, sourceId, targetPath,
  ) as { path: string; body: string; links: string }[];
  const hits: { path: string; snippet: string; count: number }[] = [];
  for (const row of rows) {
    let list: string[];
    try { list = JSON.parse(row.links) as string[]; } catch { continue; }
    let count = 0;
    let matchedRef = "";
    for (const ref of list) {
      const refLower = ref.toLowerCase();
      const refNoExt = refLower.replace(/\.(md|markdown)$/i, "");
      const resolved = relativeResolved(row.path, ref);
      const resolvedNoExt = resolved?.replace(/\.(md|markdown)$/i, "");
      const isMatch =
        refLower === targetLower ||
        refNoExt === targetNoExt ||
        resolved === targetLower ||
        resolvedNoExt === targetNoExt ||
        (!ref.includes("/") && refNoExt === targetStem) ||
        noteStemOf(ref) === targetStem && targetNoExt.endsWith("/" + refNoExt);
      if (isMatch) {
        count++;
        if (!matchedRef) matchedRef = ref;
      }
    }
    if (count > 0) {
      hits.push({ path: row.path, count, snippet: buildSnippet(row.body, matchedRef || targetStem) });
    }
  }
  return hits;
}

export function queryQuickNotes(owner: string, sources: MemoSource[], query: string, limit = 20) {
  if (!sources.length) return [];
  const q = query.trim().toLowerCase();
  const slots = sources.map(() => "?").join(",");
  const rows = sql(`SELECT source, path, mtime FROM memo_documents WHERE owner = ? AND source IN (${slots}) ORDER BY COALESCE(mtime, 0) DESC, path LIMIT 500`).all(
    owner, ...sources.map(s => s.id),
  ) as { source: string; path: string; mtime: number | null }[];
  const filtered = q
    ? rows.filter(r => r.path.toLowerCase().includes(q))
    : rows;
  return filtered.slice(0, limit).map(r => ({
    source: r.source,
    library: sources.find(s => s.id === r.source)?.name ?? "",
    path: r.path,
    ...(r.mtime ? { mtime: r.mtime } : {}),
  }));
}
