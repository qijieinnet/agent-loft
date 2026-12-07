import { createHash } from "node:crypto";
import { canIndexMemo, memoHistoryKey, memoSources, validMemoPath, type MemoSource } from "../../core/memo-sources.js";
import { indexSavedMemo } from "../../core/memo-index.js";
import { rememberMemoVersion } from "../../core/memo-versions.js";
import { isAdmin, type User } from "../../core/users.js";
import { HttpError } from "./http.js";
import { editable, MemoStorage, TEXT_LIMIT } from "./memo-storage.js";

type LocalChangeListener = (ownerId: string, source: MemoSource, relPath: string) => void;
let localChangeListener: LocalChangeListener | undefined;
export function onLocalMemoChange(listener: LocalChangeListener) {
  localChangeListener = listener;
}
export function notifyLocalMemoChange(ownerId: string, source: MemoSource, relPath: string) {
  if (source.kind === "local") localChangeListener?.(ownerId, source, relPath);
}

export function memoFile(user: User, source: MemoSource, filePath: string, check: () => void, owner = user, actor?: string) {
  if (!validMemoPath(filePath) || !editable(filePath)) throw new HttpError(400, "请选择可编辑的文本文件");
  const storage = new MemoStorage(source, isAdmin(owner), owner.id);
  const lockKey = storage.objectURL(filePath).href;
  const key = createHash("sha256").update(JSON.stringify([source.kind, lockKey, source.username, source.secret])).digest("hex");
  const account = JSON.stringify([user.id, source.id, user.role]);
  const who = actor || user.name;
  const persist = async (text: string, version: string | null, expected?: string) => {
    check();
    if (typeof text !== "string" || text.includes("\0") || /[\uD800-\uDFFF]/u.test(text)) throw new HttpError(400, "正文无效");
    const bytes = Buffer.from(text);
    if (bytes.length > TEXT_LIMIT) throw new HttpError(413, "文本上限为 2 MB");
    const saved = await storage.put(filePath, bytes, /\.md$/i.test(filePath) ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8", version, previous => {
      check();
      if (expected !== undefined && !previous.equals(Buffer.from(expected))) throw new HttpError(409, "远端正文已被修改");
      rememberMemoVersion(owner.id, memoHistoryKey(source), filePath, previous, who);
    });
    const active = memoSources(owner.id).find(s => s.id === source.id);
    if (active && canIndexMemo(active)) indexSavedMemo(owner.id, source.id, filePath, text, saved, { mtime: Date.now() });
    if (active) notifyLocalMemoChange(owner.id, active, filePath);
    return saved;
  };
  return { key, lockKey, account, persist, read: () => storage.readText(filePath) };
}
