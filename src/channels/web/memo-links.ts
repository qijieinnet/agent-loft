// Rewrites [[wikilinks]] and relative Markdown links across a memo library when a note is renamed or moved.
import { posix } from "node:path";
import { memoIndexStatus, queryMemoBacklinks } from "../../core/memo-index.js";
import { canIndexMemo, type MemoSource } from "../../core/memo-sources.js";
import type { User } from "../../core/users.js";
import { invalidateMemo, withMemoLock } from "./memo-collab.js";
import { memoFile } from "./memo-file.js";
import type { MemoStorage } from "./memo-storage.js";

const stripMd = (p: string) => p.replace(/\.(md|markdown)$/i, "");
const baseStem = (p: string) => stripMd(p.split("/").pop()!);

function relativeTarget(fromNote: string, toNote: string): string {
  const fromDir = posix.dirname(fromNote);
  const rel = posix.relative(fromDir === "." ? "" : fromDir, toNote);
  return rel.split("/").map(seg => encodeURIComponent(seg)).join("/");
}

function rewriteNoteContent(notePath: string, text: string, oldPath: string, newPath: string): string {
  const oldLower = oldPath.toLowerCase();
  const oldNoExt = stripMd(oldLower);
  const oldStem = baseStem(oldPath).toLowerCase();
  const newNoExt = stripMd(newPath);
  const newStem = baseStem(newPath);
  const sameDirMove = posix.dirname(oldPath) === posix.dirname(newPath);

  // Rewrite [[target#heading|alias]]
  let next = text.replace(/\[\[([^\]\n|#]+)(#[^\]\n|]*)?(\|[^\]\n]+)?\]\]/g, (full, rawTarget: string, heading = "", alias = "") => {
    const trimmed = rawTarget.trim();
    const tLower = trimmed.toLowerCase();
    const tNoExt = stripMd(tLower);
    const hasSlash = trimmed.includes("/");
    const matches = hasSlash
      ? tLower === oldLower || tNoExt === oldNoExt
      : tNoExt === oldStem;
    if (!matches) return full;
    const replacement = hasSlash || !sameDirMove ? newNoExt : newStem;
    return `[[${replacement}${heading}${alias}]]`;
  });

  // Rewrite relative Markdown links [label](path#heading)
  next = next.replace(/(\]\()(<?)([^)\s>]+)(>?)(\s+["'][^"']*["'])?(\))/g, (full, open, lt, rawUrl: string, gt, title = "", close) => {
    if (/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(rawUrl)) return full;
    const hashIdx = rawUrl.indexOf("#");
    const urlPart = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
    const hashPart = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
    let decoded = urlPart;
    try { decoded = decodeURIComponent(urlPart); } catch { /* literal % */ }
    const fromDir = posix.dirname(notePath);
    const resolved = posix.normalize(fromDir === "." ? decoded : posix.join(fromDir, decoded)).toLowerCase();
    if (resolved !== oldLower && stripMd(resolved) !== oldNoExt) return full;
    const nextRel = relativeTarget(notePath, newPath);
    return `${open}${lt}${nextRel}${hashPart}${gt}${title}${close}`;
  });

  return next;
}

export async function rewriteMemoLinks(
  storage: MemoStorage,
  user: User,
  owner: User,
  source: MemoSource,
  oldPath: string,
  newPath: string,
  check: () => void,
  actor?: string,
): Promise<number> {
  if (!/\.(md|markdown)$/i.test(oldPath) || !/\.(md|markdown)$/i.test(newPath)) return 0;

  let candidates: string[] = [];
  if (canIndexMemo(source) && memoIndexStatus(owner.id, source.id).success) {
    candidates = queryMemoBacklinks(owner.id, source.id, oldPath).map(h => h.path);
  } else {
    // Fallback: list markdown files (capped at 200 to stay responsive on unindexed remotes)
    const dirs = [""];
    while (dirs.length && candidates.length < 200) {
      const dir = dirs.shift()!;
      let cursor = "";
      const seen = new Set<string>();
      do {
        if (seen.has(cursor)) break;
        seen.add(cursor);
        const page = await storage.list(dir, cursor);
        for (const entry of page.entries) {
          const p = dir ? `${dir}/${entry.name}` : entry.name;
          if (p === ".agent-loft-trash") continue;
          if (entry.directory) dirs.push(p);
          else if (/\.(md|markdown)$/i.test(p) && p !== oldPath && p !== newPath) candidates.push(p);
        }
        cursor = page.next;
      } while (cursor && candidates.length < 200);
    }
  }

  let updated = 0;
  for (const notePath of candidates) {
    if (notePath === oldPath || notePath === newPath) continue;
    try {
      const file = memoFile(user, source, notePath, check, owner, actor);
      await withMemoLock(file.lockKey, async () => {
        check();
        const { text, version } = await file.read();
        const rewritten = rewriteNoteContent(notePath, text, oldPath, newPath);
        if (rewritten === text) return;
        await file.persist(rewritten, version, text);
        invalidateMemo(file.key);
        updated++;
      });
    } catch {
      // Skip individual files that fail to update (e.g. concurrent change or non-UTF8)
    }
  }
  return updated;
}
