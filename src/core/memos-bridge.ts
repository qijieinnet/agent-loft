import { randomUUID } from "node:crypto";
import { HttpError } from "../channels/web/http.js";
import { editMemoRange, invalidateMemo, withMemoLock } from "../channels/web/memo-collab.js";
import { memoFile } from "../channels/web/memo-file.js";
import { rewriteMemoLinks } from "../channels/web/memo-links.js";
import { MemoStorage } from "../channels/web/memo-storage.js";
import { MEMO_TOOLS } from "../mcp/memo-tools.js";
import { canUseExpert, getExpert } from "./experts.js";
import {
  memoIndexStatus,
  queryMemoBacklinks,
  queryMemoMeta,
  queryMemosByTag,
  queryMemoTasks,
  refreshMemoIndex,
  removeMemoIndexEntry,
  searchMemos,
} from "./memo-index.js";
import { canIndexMemo, memoAccessFor, memoHistoryKey, memoSources, publicSource, validMemoPath } from "./memo-sources.js";
import { scheduleLocalMemoSync } from "./memo-sync.js";
import { moveMemoVersions } from "./memo-versions.js";
import { memoryOwnerOf } from "./personal.js";
import { expertIdOf, getConversation } from "./store.js";
import { getUser, isAdmin } from "./users.js";

function parseLineNum(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "行号必须是大于 0 的整数");
  return n;
}

export async function memoToolCall(owner: string, convKey: string, name: string, args: Record<string, unknown>) {
  const tool = MEMO_TOOLS.find(t => t.name === name);
  if (!tool) throw new HttpError(400, "未知备忘录操作");
  const { properties, required } = tool.inputSchema;
  // Normalize numeric line numbers if caller passed numbers instead of strings
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(args)) {
    if (!Object.hasOwn(properties, k)) throw new HttpError(400, "备忘录工具参数无效");
    if ((k === "start_line" || k === "end_line") && typeof v === "number" && Number.isInteger(v)) {
      normalized[k] = String(v);
    } else if ((k === "update_links" || k === "include_done") && typeof v === "boolean") {
      normalized[k] = String(v);
    } else if (typeof v === "string") {
      normalized[k] = v;
    } else {
      throw new HttpError(400, "备忘录工具参数无效");
    }
  }
  if (required.some(k => typeof normalized[k] !== "string")) throw new HttpError(400, "备忘录工具参数无效");

  const {
    source: id,
    path,
    to,
    version,
    text,
    original,
    folder = "",
    query,
    tag,
    cursor,
    start_line,
    end_line,
    update_links,
    include_done,
  } = normalized;
  if (folder && !validMemoPath(folder)) throw new HttpError(400, "笔记目录无效");

  const authorize = () => {
    const conv = getConversation(convKey), user = getUser(owner);
    if (!conv || !user || user.disabled || memoryOwnerOf(conv) !== owner) throw new HttpError(403, "当前对话无权访问备忘录");
    const expert = expertIdOf(conv);
    if (!canUseExpert(owner, expert)) throw new HttpError(403, "当前对话无权使用此专家");
    const sources = memoSources(owner).map(s => {
      const access = memoAccessFor(s, expert);
      return { ...s, access: conv.plan && access === "write" ? "read" as const : access };
    }).filter(s => s.access !== "off");
    const source = sources.find(s => s.id === id);
    if (id !== undefined && !source) throw new HttpError(404, "未找到已授权的笔记库");
    if (!tool.annotations.readOnlyHint && source?.access !== "write") throw new HttpError(403, "当前笔记库或对话仅允许读取");
    const expertObj = getExpert(expert);
    const actor = expertObj ? `专家:${expertObj.name}` : `智能体:${expert}`;
    return { user, sources, source, actor };
  };
  const { user, sources, source, actor } = authorize();
  if (name === "list_memo_sources") return sources.map(publicSource);
  if (name === "search_memos") return searchMemos(owner, source ? [source] : sources, query!, folder, { tag });
  if (name === "list_memo_tags_and_tasks") {
    const targetSources = source ? [source] : sources;
    const includeDone = include_done === "true";
    return targetSources.map(s => {
      const ready = !!memoIndexStatus(owner, s.id).success;
      return {
        id: s.id,
        name: s.name,
        ready,
        ...(ready ? {
          ...queryMemoMeta(owner, s.id),
          ...(tag ? { taggedNotes: queryMemosByTag(owner, s.id, tag) } : {}),
          tasks: queryMemoTasks(owner, s.id, includeDone).slice(0, 100),
        } : {}),
      };
    });
  }
  if (!source) throw new HttpError(400, "请选择笔记库");
  const role = user.role;
  const check = () => {
    if (authorize().user.role !== role) throw new HttpError(403, "账号权限已变更");
  };
  const storage = new MemoStorage(source, isAdmin(user), owner);

  if (name === "list_memo_files") {
    const page = await storage.list(folder, cursor);
    check();
    return page;
  }
  if (name === "get_memo_backlinks") {
    if (!path || !validMemoPath(path)) throw new HttpError(400, "笔记路径无效");
    const ready = !!memoIndexStatus(owner, source.id).success;
    return { ready, hits: ready ? queryMemoBacklinks(owner, source.id, path) : [] };
  }
  if (name === "create_memo_folder") {
    if (!folder || !validMemoPath(folder)) throw new HttpError(400, "目录路径无效");
    const parts = folder.split("/");
    for (let n = 1; n <= parts.length; n++) {
      check();
      await storage.mkdir(parts.slice(0, n).join("/"), true);
    }
    return { ok: true, folder };
  }
  if (name === "move_memo" || name === "trash_memo") {
    if (!path || !validMemoPath(path) || path.startsWith(".agent-loft-trash/")) throw new HttpError(400, "源文件路径无效");
    const dest = name === "trash_memo" ? `.agent-loft-trash/${randomUUID()}/${path}` : to!;
    if (!dest || !validMemoPath(dest) || dest === path || dest === ".agent-loft-trash" || (name === "move_memo" && dest.startsWith(".agent-loft-trash/"))) {
      throw new HttpError(400, "目标路径无效");
    }
    const keys = [storage.objectURL(path).href, storage.objectURL(dest).href].sort();
    await withMemoLock(keys[0]!, () => withMemoLock(keys[1]!, async () => {
      check();
      const parts = dest.split("/");
      for (let n = 1; n < parts.length; n++) {
        check();
        await storage.mkdir(parts.slice(0, n).join("/"), true);
      }
      await storage.moveFile(path, dest, check);
      moveMemoVersions(owner, memoHistoryKey(source), path, dest);
      removeMemoIndexEntry(owner, source.id, path);
      invalidateMemo(memoFile(user, source, path, check, user, actor).key);
      if (name === "move_memo") invalidateMemo(memoFile(user, source, dest, check, user, actor).key);
    }));
    let updatedLinks = 0;
    if (name === "move_memo" && update_links === "true") {
      updatedLinks = await rewriteMemoLinks(storage, user, user, source, path, dest, check, actor);
    }
    if (canIndexMemo(source)) void refreshMemoIndex(owner, source);
    if (source.kind === "local") scheduleLocalMemoSync(owner);
    return { path: dest, ...(updatedLinks ? { updatedLinks } : {}) };
  }

  const file = memoFile(user, source, path!, check, user, actor);
  return withMemoLock(file.lockKey, async () => {
    check();
    if (name === "create_memo") {
      const parts = path!.split("/");
      for (let n = 1; n < parts.length; n++) {
        check();
        await storage.mkdir(parts.slice(0, n).join("/"), true);
      }
      const saved = await file.persist(text!, null);
      invalidateMemo(file.key);
      return { version: saved };
    }
    const latest = await file.read();
    check();
    if (name === "read_memo") {
      const sLine = parseLineNum(start_line);
      const eLine = parseLineNum(end_line);
      if (sLine !== undefined || eLine !== undefined) {
        const lines = latest.text.split(/\r?\n/);
        const from = Math.max(1, sLine ?? 1);
        const toLine = Math.min(lines.length, eLine ?? lines.length);
        const slice = from <= toLine ? lines.slice(from - 1, toLine).join("\n") : "";
        return {
          text: slice,
          version: latest.version,
          totalLines: lines.length,
          startLine: from,
          endLine: Math.max(from - 1, toLine),
          truncated: from > 1 || toLine < lines.length,
        };
      }
      return { text: latest.text, version: latest.version };
    }
    if (version !== latest.version) throw new HttpError(409, "笔记版本已变更，请重新读取后修改");
    let start = latest.text.length, end = start;
    if (name === "edit_memo") {
      if (!original) throw new HttpError(400, "请选择一段非空原文");
      start = latest.text.indexOf(original);
      if (start < 0 || latest.text.indexOf(original, start + 1) >= 0) throw new HttpError(409, "原文未找到或出现多次，请重新选择唯一片段");
      end = start + original.length;
    }
    return { version: await editMemoRange(file.key, file.account, latest.text, version, start, end, text!, file.persist, actor) };
  });
}
