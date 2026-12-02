// Search the checked-out working tree, including unstaged edits and untracked files.
import fs from "node:fs";
import path from "node:path";
import { repoSearchPaths } from "./git.js";
import { EDIT_MAX_BYTES, resolveWorkspaceFile } from "./workspace-files.js";

const RESULT_LIMIT = 100;
const TIME_LIMIT_MS = 15_000;
type Hit = { path: string; line?: number; column?: number; before?: string; match?: string; after?: string };

/** Search never follows a symlink (including intermediate components) into another tree. */
function regularFile(root: string, rel: string) {
  const file = resolveWorkspaceFile(root, rel);
  return file === path.join(root, rel) ? file : undefined;
}

/** Recheck eligibility when opening a read-only repo result outside the conversation directory. */
export async function resolveRepoSearchFile(root: string, rel: string) {
  const file = regularFile(root, rel);
  if (!file) return undefined;
  const { paths } = await repoSearchPaths(root, rel);
  return paths.has(rel) ? file : undefined;
}

export async function searchRepo(root: string, query: string, mode: "path" | "content", signal: AbortSignal) {
  const listing = await repoSearchPaths(root);
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const hits: Hit[] = [];
  let truncated = listing.truncated;
  let largeFiles = 0;
  const deadline = Date.now() + TIME_LIMIT_MS;
  // Reuse the buffer and never read past the source preview's size limit.
  const buffer = mode === "content" ? Buffer.alloc(EDIT_MAX_BYTES) : Buffer.alloc(0);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let visited = 0;
  for (const rel of listing.paths) {
    if (++visited % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    if (signal.aborted || Date.now() >= deadline || hits.length > RESULT_LIMIT) {
      truncated = true;
      break;
    }
    if (mode === "path" && !pattern.test(rel)) continue;
    const file = regularFile(root, rel);
    if (!file) continue;
    if (mode === "path") {
      hits.push({ path: rel });
      continue;
    }
    let handle;
    try {
      handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile()) continue;
      if (stat.size > EDIT_MAX_BYTES) {
        largeFiles++;
        continue;
      }
      let length = 0;
      while (length < stat.size) {
        const { bytesRead } = await handle.read(buffer, length, stat.size - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const bytes = buffer.subarray(0, length);
      if (bytes.includes(0)) continue;
      const text = decoder.decode(bytes);
      if (!pattern.test(text)) continue;
      let line = 0;
      for (const value of text.split(/\r\n|\r|\n/)) {
        line++;
        const found = pattern.exec(value);
        if (!found) continue;
        const start = found.index, end = start + found[0].length;
        hits.push({ path: rel, line, column: start + 1, before: value.slice(Math.max(0, start - 50), start), match: found[0], after: value.slice(end, end + 90) });
        if (hits.length > RESULT_LIMIT) break;
      }
    } catch {
      // Files can disappear during a search. Invalid UTF-8 is not source text.
    } finally {
      await handle?.close();
    }
  }
  return { hits: hits.slice(0, RESULT_LIMIT), truncated: truncated || hits.length > RESULT_LIMIT, largeFiles };
}
