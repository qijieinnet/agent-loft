import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { canUseExpert } from "../../core/experts.js";
import {
  clearMemoIndex,
  memoIndexStatus,
  queryMemoBacklinks,
  queryMemoMeta,
  queryMemosByTag,
  queryMemoTasks,
  queryQuickNotes,
  refreshMemoIndex,
  removeMemoFolderIndex,
  removeMemoIndexEntry,
  searchMemos,
  syncMemoIndexAccess,
} from "../../core/memo-index.js";
import {
  addMemoSource,
  canIndexMemo,
  memberAccess,
  memoHistoryKey,
  memoSources,
  parseMemoAccess,
  parseMemoSource,
  removeMemoSource,
  setMemoAccess,
  setMemoSharing,
  sourceConfig,
  sourceSettings,
  updateMemoSource,
  validMemoPath,
  visibleMemoSources,
  type MemoAccess,
  type MemoSource,
} from "../../core/memo-sources.js";
import { hasMemoSyncConflict, scheduleLocalMemoSync } from "../../core/memo-sync.js";
import { memoVersions, memoVersionText, moveMemoFolderVersions, moveMemoVersions } from "../../core/memo-versions.js";
import { getMemoPrefs, setMemoPrefs } from "../../core/ui-prefs.js";
import { sniff } from "../../core/uploads.js";
import { getUser, isAdmin, listUsers, type User } from "../../core/users.js";
import { HttpError, readBody, readJsonBody, SECURITY_HEADERS, sendJson } from "./http.js";
import { invalidateMemo, joinMemo, pullMemo, pushMemo, withMemoLock } from "./memo-collab.js";
import { memoFile, notifyLocalMemoChange } from "./memo-file.js";
import { rewriteMemoLinks } from "./memo-links.js";
import { editable, IMAGE_LIMIT, MemoStorage, TEXT_LIMIT } from "./memo-storage.js";
import { buildZip, type ZipEntry } from "./memo-zip.js";

function parseExpertAccess(value: unknown, owner: string, previous: Record<string, MemoAccess> = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "专家权限无效");
  return Object.fromEntries(Object.entries(value).map(([id, access]) => {
    if (!Object.hasOwn(previous, id) && !canUseExpert(owner, id)) throw new HttpError(400, "专家不可用，请刷新后重试");
    return [id, parseMemoAccess(access)] as const;
  }));
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderExportHtml(title: string, text: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; max-width: 760px; margin: 40px auto; padding: 0 24px 64px; line-height: 1.75; color: #1f2328; background: #fff; }
  h1.doc-title { font-size: 1.9em; border-bottom: 1px solid #d0d7de; padding-bottom: .4em; margin-bottom: 1em; }
  pre { white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 14px; line-height: 1.7; background: #f6f8fa; padding: 18px; border-radius: 8px; }
  @media print { body { margin: 0; max-width: none; } pre { background: transparent; padding: 0; } }
</style>
</head>
<body>
<h1 class="doc-title">${escapeHtml(title)}</h1>
<pre>${escapeHtml(text)}</pre>
</body>
</html>`;
}

function contentDisposition(filename: string) {
  const safeAscii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

const SHARED_ACTIONS = new Set([
  "tree", "file", "changes", "history", "image", "folder", "attachment",
  "organize", "search", "meta", "tag", "tasks", "backlinks", "export", "import",
]);

export async function handleMemosApi(req: IncomingMessage, res: ServerResponse, url: URL, user: User, current: () => User | undefined) {
  const action = url.pathname.slice("/api/memos/".length);
  const method = req.method;

  if (action === "sources" && method === "GET") return sendJson(res, 200, visibleMemoSources(user));
  if (action === "sources" && method === "POST") {
    const body = await readJsonBody(req, 16_384);
    let source: MemoSource;
    try {
      source = parseMemoSource(body);
      if (body.expertAccess !== undefined) source.expertAccess = parseExpertAccess(body.expertAccess, user.id);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : "数据源配置无效");
    }
    if (source.kind !== "local") {
      await new MemoStorage(source, isAdmin(user), user.id).list("");
    }
    addMemoSource(user.id, source);
    if (canIndexMemo(source)) void refreshMemoIndex(user.id, source);
    if (source.kind === "local") scheduleLocalMemoSync(user.id);
    return sendJson(res, 201, sourceSettings(source));
  }

  // Cloud-synced favorites & recent notes preferences per user
  if (action === "prefs") {
    const sourceId = url.searchParams.get("source") ?? undefined;
    if (method === "GET") return sendJson(res, 200, getMemoPrefs(user.id, sourceId));
    if (method === "PUT") {
      if (!sourceId) throw new HttpError(400, "缺少笔记库标识");
      const body = await readJsonBody(req, 65_536);
      try {
        return sendJson(res, 200, setMemoPrefs(user.id, sourceId, { stars: body?.stars, recent: body?.recent }));
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : "偏好设置无效");
      }
    }
  }

  // Quick note list across all user's libraries (used by chat @ mention autocomplete)
  if (action === "quick-list" && method === "GET") {
    const q = url.searchParams.get("q") ?? "";
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? 20) || 20));
    const ownSources = memoSources(user.id);
    const items = queryQuickNotes(user.id, ownSources, q, limit);
    return sendJson(res, 200, {
      sources: visibleMemoSources(user),
      items,
    });
  }

  const owner = getUser(url.searchParams.get("owner") ?? user.id);
  const id = url.searchParams.get("source");
  if (!owner || owner.disabled) throw new HttpError(404, "笔记库不存在");
  const mine = owner.id === user.id;
  const ownerId = owner.id;
  const ownerRole = owner.role;
  const writing = method !== "GET";
  function authorize() {
    const source = memoSources(ownerId).find(s => s.id === id);
    if (!source) throw new HttpError(404, "笔记库不存在");
    if (!mine) {
      const permission = memberAccess(source, user.id);
      if (!permission) throw new HttpError(404, "笔记库不存在或共享已撤回");
      if (!SHARED_ACTIONS.has(action)) throw new HttpError(403, "只有库主可以管理笔记库");
      if (writing && permission !== "write") throw new HttpError(403, "此笔记库共享为只读");
    }
    return source;
  }
  const source = authorize();
  const checkAccess = () => {
    const active = current(), activeOwner = getUser(owner.id);
    if (active?.id !== user.id || active.disabled || active.role !== user.role || !activeOwner || activeOwner.disabled || activeOwner.role !== ownerRole) {
      throw new HttpError(403, "笔记库访问权限已变更");
    }
    return authorize();
  };

  if (action === "config" && method === "GET") {
    return sendJson(res, 200, sourceConfig(source));
  }

  if (action === "sources" && method === "PATCH") {
    const body = await readJsonBody(req, 16_384);
    const latest = memoSources(user.id).find(s => s.id === source.id);
    if (!latest) throw new HttpError(404, "笔记库不存在");
    let next: MemoSource;
    try {
      next = parseMemoSource(body, latest);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : "数据源配置无效");
    }
    const connChanged =
      next.kind !== "local" &&
      (next.endpoint !== latest.endpoint || next.username !== latest.username || next.secret !== latest.secret ||
        next.bucket !== latest.bucket || next.region !== latest.region || next.prefix !== latest.prefix);
    if (connChanged) {
      await new MemoStorage(next, isAdmin(user), user.id).list("");
    }
    const { before, after } = updateMemoSource(user.id, source.id, next);
    if (connChanged) {
      clearMemoIndex(user.id, after.id);
      if (canIndexMemo(after)) void refreshMemoIndex(user.id, after);
    } else {
      syncMemoIndexAccess(user.id, before, after);
    }
    if (after.kind === "local") scheduleLocalMemoSync(user.id);
    return sendJson(res, 200, { ...sourceSettings(after), config: sourceConfig(after) });
  }

  if (action === "sharing" && method === "GET") {
    const members = listUsers().filter(u => u.id !== user.id && (!u.disabled || memberAccess(source, u.id)));
    return sendJson(res, 200, members.map(u => ({ id: u.id, name: u.name, disabled: u.disabled, access: memberAccess(source, u.id) ?? "off" })));
  }
  if (action === "sharing" && method === "PUT") {
    const body = await readJsonBody(req, 65_536);
    checkAccess();
    try { setMemoSharing(owner.id, source.id, body?.changes); }
    catch (err) { throw new HttpError(400, err instanceof Error ? err.message : "共享设置无效"); }
    return sendJson(res, 200, { ok: true });
  }
  if (action === "sources" && method === "DELETE") {
    if (source.kind === "local" && source.syncKey && hasMemoSyncConflict(user.id, source.syncKey))
      throw new HttpError(409, "这个库还有未解决的同步冲突，请先在「跨设备同步」中处理。");
    clearMemoIndex(user.id, source.id);
    const removed = removeMemoSource(user.id, source.id);
    if (removed?.kind === "local") scheduleLocalMemoSync(user.id);
    return sendJson(res, 200, { ok: true });
  }
  if (action === "access" && method === "GET") return sendJson(res, 200, sourceSettings(source));
  if (action === "access" && method === "PUT") {
    const body = await readJsonBody(req, 65_536);
    const latest = memoSources(user.id).find(s => s.id === source.id);
    if (!latest) throw new HttpError(404, "笔记库不存在");
    let access, expertAccess;
    const indexEnabled = typeof body.indexEnabled === "boolean" ? body.indexEnabled : undefined;
    try {
      access = body.access !== undefined ? parseMemoAccess(body.access) : (latest.access ?? "off");
      // Older clients only send the library-wide setting. Their off switch revokes all grants.
      expertAccess = body.defaultOnly === true ? latest.expertAccess ?? {}
        : body.expertAccess === undefined ? (access === "off" && body.access !== undefined ? {} : latest.expertAccess ?? {})
        : parseExpertAccess(body.expertAccess, user.id, latest.expertAccess);
    } catch (err) { throw new HttpError(400, err instanceof Error ? err.message : "智能体访问权限无效"); }
    const updated = setMemoAccess(user.id, source.id, access, expertAccess, indexEnabled);
    syncMemoIndexAccess(user.id, latest, updated);
    return sendJson(res, 200, sourceSettings(updated));
  }
  if (action === "index" && (method === "GET" || method === "POST")) {
    if (method === "POST" && canIndexMemo(source)) void refreshMemoIndex(user.id, source);
    return sendJson(res, 200, { ...memoIndexStatus(user.id, source.id), indexEnabled: canIndexMemo(source) });
  }

  const storage = new MemoStorage(source, isAdmin(owner), owner.id);
  const filePath = url.searchParams.get("path") ?? "";

  if (action === "search" && method === "GET") {
    const indexEnabled = canIndexMemo(source);
    const ready = indexEnabled && !!memoIndexStatus(owner.id, source.id).success;
    const limit = Number(url.searchParams.get("limit") ?? 20) || 20;
    const offset = Number(url.searchParams.get("offset") ?? 0) || 0;
    const tag = url.searchParams.get("tag") ?? undefined;
    const result = ready ? searchMemos(owner.id, [source], url.searchParams.get("q") ?? "", "", { limit, offset, tag }) : { hits: [] as unknown[], hasMore: false };
    return sendJson(res, 200, { ready, indexEnabled, hits: result.hits, ...(result.hasMore ? { hasMore: true } : {}) });
  }

  if (action === "meta" && method === "GET") {
    const indexEnabled = canIndexMemo(source);
    const ready = indexEnabled && !!memoIndexStatus(owner.id, source.id).success;
    if (!ready) return sendJson(res, 200, { ready: false, indexEnabled, totalDocs: 0, tags: [], openTasksCount: 0, totalTasksCount: 0 });
    return sendJson(res, 200, { ready: true, indexEnabled, ...queryMemoMeta(owner.id, source.id) });
  }

  if (action === "tag" && method === "GET") {
    const tag = url.searchParams.get("tag") ?? "";
    const ready = canIndexMemo(source) && !!memoIndexStatus(owner.id, source.id).success;
    return sendJson(res, 200, { ready, hits: ready ? queryMemosByTag(owner.id, source.id, tag) : [] });
  }

  if (action === "tasks" && method === "GET") {
    const includeDone = url.searchParams.get("done") === "1";
    const ready = canIndexMemo(source) && !!memoIndexStatus(owner.id, source.id).success;
    return sendJson(res, 200, { ready, items: ready ? queryMemoTasks(owner.id, source.id, includeDone) : [] });
  }

  if (action === "backlinks" && method === "GET") {
    if (!validMemoPath(filePath)) throw new HttpError(400, "笔记路径无效");
    const ready = canIndexMemo(source) && !!memoIndexStatus(owner.id, source.id).success;
    return sendJson(res, 200, { ready, hits: ready ? queryMemoBacklinks(owner.id, source.id, filePath) : [] });
  }

  // Export single file (.md / .html) or whole library (.zip)
  if (action === "export" && method === "GET") {
    const format = url.searchParams.get("format") || "md";
    if (format === "zip") {
      const entries: ZipEntry[] = [];
      let totalBytes = 0;
      const MAX_ZIP_FILES = 300;
      const MAX_ZIP_BYTES = 50 * 1024 * 1024;
      const dirs = [filePath && validMemoPath(filePath) ? filePath : ""];
      for (const dir of dirs) {
        if (entries.length >= MAX_ZIP_FILES) break;
        let cursor = "";
        const seen = new Set<string>();
        do {
          if (seen.has(cursor)) break;
          seen.add(cursor);
          const page = await storage.list(dir, cursor);
          checkAccess();
          for (const entry of page.entries) {
            const p = dir ? `${dir}/${entry.name}` : entry.name;
            if (p === ".agent-loft-trash" || !validMemoPath(p)) continue;
            if (entry.directory) dirs.push(p);
            else if (entries.length < MAX_ZIP_FILES && (editable(p) || /\.(png|jpe?g|gif|webp)$/i.test(p))) {
              try {
                const { bytes, mtime } = await storage.read(p, IMAGE_LIMIT);
                if (totalBytes + bytes.length > MAX_ZIP_BYTES) continue;
                totalBytes += bytes.length;
                entries.push({ name: p, data: bytes, mtime: entry.mtime ?? mtime });
              } catch { /* skip unreadable */ }
            }
          }
          cursor = page.next;
        } while (cursor && entries.length < MAX_ZIP_FILES);
      }
      const zip = buildZip(entries);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "application/zip",
        "Content-Disposition": contentDisposition(`${source.name}.zip`),
        "Cache-Control": "private, no-store",
      });
      res.end(zip);
      return;
    }
    if (!validMemoPath(filePath) || !editable(filePath)) throw new HttpError(400, "请选择可导出的文本文件");
    const { text } = await storage.readText(filePath);
    checkAccess();
    const base = filePath.split("/").pop()!;
    if (format === "html") {
      const title = base.replace(/\.(md|markdown)$/i, "");
      const html = renderExportHtml(title, text);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": contentDisposition(title + ".html"),
        "Cache-Control": "private, no-store",
      });
      res.end(html);
      return;
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": contentDisposition(base),
      "Cache-Control": "private, no-store",
    });
    res.end(text);
    return;
  }

  // Batch import files into a folder
  if (action === "import" && method === "POST") {
    if (filePath && !validMemoPath(filePath)) throw new HttpError(400, "目标目录无效");
    const body = await readJsonBody(req, 20 * 1024 * 1024);
    const items = Array.isArray(body?.files) ? body.files : null;
    if (!items || !items.length || items.length > 50) throw new HttpError(400, "请选择 1 到 50 个待导入文件");
    const imported: string[] = [];
    const skipped: { name: string; reason: string }[] = [];
    for (const raw of items) {
      const rawName = typeof raw?.name === "string" ? raw.name.replace(/\\/g, "/").replace(/^\/+/, "") : "";
      if (!rawName || !validMemoPath(rawName)) { skipped.push({ name: rawName || "未命名", reason: "文件名无效" }); continue; }
      const dest = filePath ? `${filePath}/${rawName}` : rawName;
      if (!validMemoPath(dest)) { skipped.push({ name: rawName, reason: "路径无效" }); continue; }
      const isText = editable(dest);
      const isImage = /\.(png|jpe?g|gif|webp)$/i.test(dest);
      if (!isText && !isImage) { skipped.push({ name: rawName, reason: "不支持的文件类型" }); continue; }
      try {
        checkAccess();
        const parts = dest.split("/");
        for (let n = 1; n < parts.length; n++) await storage.mkdir(parts.slice(0, n).join("/"), true);
        if (isText) {
          const text = typeof raw.text === "string" ? raw.text : Buffer.from(String(raw.base64 ?? ""), "base64").toString("utf8");
          const mf = memoFile(user, source, dest, checkAccess, owner, user.name);
          await withMemoLock(mf.lockKey, async () => {
            await mf.persist(text, null);
            invalidateMemo(mf.key);
          });
        } else {
          const bytes = Buffer.from(String(raw.base64 ?? ""), "base64");
          if (bytes.length > IMAGE_LIMIT) { skipped.push({ name: rawName, reason: "图片超过大小限制" }); continue; }
          const type = sniff(bytes);
          if (!type?.mediaType.startsWith("image/")) { skipped.push({ name: rawName, reason: "图片格式无效" }); continue; }
          await storage.put(dest, bytes, type.mediaType, null);
          notifyLocalMemoChange(owner.id, source, dest);
        }
        imported.push(dest);
      } catch (err) {
        skipped.push({ name: rawName, reason: err instanceof Error ? err.message : "导入失败" });
      }
    }
    return sendJson(res, 200, { imported, skipped });
  }

  const listing = action === "tree" && method === "GET";
  const isEmptyTrash = action === "organize" && method === "POST" && filePath === "";
  if (!((listing || isEmptyTrash) && filePath === "") && !validMemoPath(filePath)) throw new HttpError(400, "笔记路径无效");

  if (action === "organize" && method === "POST") {
    const body = await readJsonBody(req, 16_384);
    const bin = ".agent-loft-trash/";

    // Empty entire trash bin
    if (body?.op === "empty-trash") {
      checkAccess();
      try {
        await storage.deleteFolder(".agent-loft-trash", checkAccess);
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 404)) throw err;
      }
      return sendJson(res, 200, { ok: true });
    }

    // Permanently delete a single trashed file
    if (body?.op === "purge") {
      if (!filePath.startsWith(bin)) throw new HttpError(400, "只能永久删除回收站中的文件");
      await withMemoLock(storage.objectURL(filePath).href, async () => {
        checkAccess();
        await storage.deleteFile(filePath, checkAccess);
      });
      return sendJson(res, 200, { ok: true });
    }

    // Folder rename / move
    if (body?.op === "move-folder") {
      const dest = typeof body.to === "string" ? body.to : "";
      if (!filePath || filePath.startsWith(bin) || !validMemoPath(dest) || dest === filePath || dest === ".agent-loft-trash" || dest.startsWith(bin)) {
        throw new HttpError(400, "目标文件夹路径无效");
      }
      const movedFiles = await storage.moveFolder(filePath, dest, checkAccess);
      moveMemoFolderVersions(owner.id, memoHistoryKey(source), filePath, dest);
      removeMemoFolderIndex(owner.id, source.id, filePath);
      for (const f of movedFiles) {
        if (editable(f)) {
          invalidateMemo(memoFile(user, source, f, checkAccess, owner).key);
          const nextFile = dest + "/" + f.slice(filePath.length + 1);
          invalidateMemo(memoFile(user, source, nextFile, checkAccess, owner).key);
        }
      }
      if (canIndexMemo(source)) void refreshMemoIndex(owner.id, source);
      if (source.kind === "local") scheduleLocalMemoSync(owner.id);
      return sendJson(res, 200, { path: dest });
    }

    // Folder delete
    if (body?.op === "delete-folder") {
      if (!filePath || filePath === ".agent-loft-trash" || filePath.startsWith(bin)) throw new HttpError(400, "文件夹路径无效");
      const deletedFiles = await storage.deleteFolder(filePath, checkAccess);
      removeMemoFolderIndex(owner.id, source.id, filePath);
      for (const f of deletedFiles) {
        if (editable(f)) invalidateMemo(memoFile(user, source, f, checkAccess, owner).key);
      }
      if (source.kind === "local") scheduleLocalMemoSync(owner.id);
      return sendJson(res, 200, { ok: true });
    }

    const trashed = filePath.startsWith(bin);
    let dest: string;
    if (body?.op === "restore" && trashed && /^\.agent-loft-trash\/[0-9a-f-]{36}\/.+/.test(filePath)) dest = filePath.split("/").slice(2).join("/");
    else if (body?.op === "trash" && !trashed) dest = bin + randomUUID() + "/" + filePath;
    else if (body?.op === "move" && !trashed && typeof body.to === "string" && !body.to.startsWith(bin)) dest = body.to;
    else throw new HttpError(400, "文件操作无效");
    if (!validMemoPath(dest) || dest === filePath || dest === ".agent-loft-trash") throw new HttpError(400, "目标路径无效");
    const keys = [storage.objectURL(filePath).href, storage.objectURL(dest).href].sort();
    await withMemoLock(keys[0]!, () => withMemoLock(keys[1]!, async () => {
      checkAccess();
      if (body.op !== "move") {
        const parts = dest.split("/");
        for (let n = 1; n < parts.length; n++) { checkAccess(); await storage.mkdir(parts.slice(0, n).join("/"), true); }
      }
      await storage.moveFile(filePath, dest, checkAccess);
      moveMemoVersions(owner.id, memoHistoryKey(source), filePath, dest);
      removeMemoIndexEntry(owner.id, source.id, filePath);
      for (const file of [filePath, dest]) {
        if (editable(file)) invalidateMemo(memoFile(user, source, file, checkAccess, owner).key);
      }
    }));
    let updatedLinks = 0;
    if (body.op === "move" && body.updateLinks === true) {
      updatedLinks = await rewriteMemoLinks(storage, user, owner, source, filePath, dest, checkAccess, user.name);
    }
    if (canIndexMemo(source)) void refreshMemoIndex(owner.id, source);
    if (source.kind === "local") scheduleLocalMemoSync(owner.id);
    return sendJson(res, 200, { path: dest, ...(updatedLinks ? { updatedLinks } : {}) });
  }

  if (listing) {
    const page = await storage.list(filePath, url.searchParams.get("cursor") ?? "");
    checkAccess();
    return sendJson(res, 200, page);
  }
  if (action === "folder" && method === "POST") {
    await storage.mkdir(filePath);
    return sendJson(res, 201, { ok: true });
  }
  if (action === "image" && method === "GET") {
    if (!/\.(png|jpe?g|gif|webp)$/i.test(filePath)) throw new HttpError(415, "不支持此图片格式");
    const { bytes } = await storage.read(filePath, IMAGE_LIMIT);
    checkAccess();
    const type = sniff(bytes)?.mediaType;
    if (!type?.startsWith("image/")) throw new HttpError(415, "图片格式无效");
    res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": type, "Cache-Control": "private, no-store" });
    res.end(bytes);
    return;
  }
  if (!editable(filePath)) throw new HttpError(415, "此格式暂不支持编辑");
  if (action === "history" && method === "GET") {
    const verId = url.searchParams.get("id");
    if (verId === null) return sendJson(res, 200, memoVersions(owner.id, memoHistoryKey(source), filePath));
    if (!/^[1-9]\d*$/.test(verId) || !Number.isSafeInteger(Number(verId))) throw new HttpError(400, "版本编号无效");
    const text = memoVersionText(owner.id, memoHistoryKey(source), filePath, Number(verId));
    if (text === null) throw new HttpError(404, "历史版本不存在");
    return sendJson(res, 200, { text });
  }
  if (action === "attachment" && method === "POST") {
    const bytes = await readBody(req, IMAGE_LIMIT);
    checkAccess();
    const type = sniff(bytes);
    if (!type?.mediaType.startsWith("image/")) throw new HttpError(415, "请选择 PNG、JPEG、GIF 或 WebP 图片");
    const dir = posix.join(posix.dirname(filePath), "assets");
    const name = `image-${randomUUID()}.${type.ext}`;
    await storage.mkdir(dir, true);
    checkAccess();
    const target = posix.join(dir, name);
    await storage.put(target, bytes, type.mediaType, null);
    notifyLocalMemoChange(owner.id, source, target);
    return sendJson(res, 201, { relative: "assets/" + name });
  }
  const joining = url.searchParams.get("collab") === "1";
  const { lockKey, key, account, persist, read } = memoFile(user, source, filePath, checkAccess, owner, user.name);
  if (action === "changes") {
    const token = String(req.headers["x-memo-client"] ?? "");
    const since = Number(url.searchParams.get("since") ?? NaN);
    if (method === "GET") {
      const result = await pullMemo(key, token, account, since, res);
      if (!result) return;
      const activeSource = checkAccess();
      return sendJson(res, 200, mine ? result : { ...result, permission: memberAccess(activeSource, user.id) });
    }
    if (method === "POST") {
      const body = await readJsonBody(req, TEXT_LIMIT * 8);
      const result = await withMemoLock(lockKey, () => {
        checkAccess();
        return pushMemo(key, token, account, since, body?.updates, persist);
      });
      checkAccess();
      return sendJson(res, 200, result);
    }
  }
  if (action === "file" && method === "GET") {
    const result = await withMemoLock(lockKey, async () => {
      const { text, version } = await read();
      checkAccess();
      return { text, version, collab: joining ? joinMemo(key, account, text, version, user.name) : undefined };
    });
    return sendJson(res, 200, result);
  }
  if (action === "file" && method === "PUT") {
    const data = await readJsonBody(req, TEXT_LIMIT * 6 + 1024);
    const { text, version } = data ?? {};
    if (typeof text !== "string" || text.includes("\0") || (version !== null && typeof version !== "string")) throw new HttpError(400, "正文或版本无效");
    const result = await withMemoLock(lockKey, async () => {
      const saved = await persist(text, version);
      invalidateMemo(key);
      return { version: saved, collab: joining ? joinMemo(key, account, text, saved, user.name) : undefined };
    });
    return sendJson(res, 200, result);
  }
  throw new HttpError(404, "备忘录操作不存在");
}
