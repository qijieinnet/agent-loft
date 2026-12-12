import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { invalidateMemo } from "../channels/web/memo-collab.js";
import { editable, IMAGE_LIMIT, TEXT_LIMIT } from "../channels/web/memo-storage.js";
import { indexSavedMemo, removeMemoIndexEntry } from "./memo-index.js";
import { canIndexMemo, localMemoDir, memoHistoryKey, validMemoPath, type MemoSource } from "./memo-sources.js";
import { rememberMemoVersion } from "./memo-versions.js";

export const randomOp = () => randomBytes(16).toString("hex");
export const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export const vaultHash = (name: string) => sha256(Buffer.from(JSON.stringify({ name, deleted: false })));
export const folderHash = sha256(Buffer.from("directory"));
const trash = ".agent-loft-trash/";

export function validSyncPath(rel: string) {
  if (!rel || typeof rel !== "string") return false;
  const name = rel.endsWith("/") ? rel.slice(0, -1) : rel;
  return (
    validMemoPath(name) &&
    name !== ".agent-loft-trash" &&
    (!name.startsWith(trash) || /^\.agent-loft-trash\/[0-9a-f-]{36}\/.+/.test(name))
  );
}

export function safeLocalFilePath(root: string, rel: string): string {
  if (!validSyncPath(rel)) throw new Error("同步路径无效");
  let full = root;
  for (const part of rel.split("/")) {
    if (fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("不能同步符号链接");
    if (part) full = path.join(full, part);
  }
  if (fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("不能同步符号链接");
  return full;
}

export function isTextBytes(rel: string, bytes: Buffer): boolean {
  if (!editable(rel) || bytes.length > TEXT_LIMIT) return false;
  try {
    return !new TextDecoder("utf-8", { fatal: true }).decode(bytes).includes("\0");
  } catch {
    return false;
  }
}

export function walkLocalFiles(root: string) {
  const found = new Map<string, { full: string; mtime: number; size: number }>();
  const skipped = new Map<string, string>();
  if (!fs.lstatSync(root).isDirectory()) throw new Error("本地笔记库目录不可用，已暂停同步");
  const stack = [""];
  while (stack.length) {
    const dir = stack.pop()!;
    // An unreadable directory must never look like a collection of deletions.
    for (const d of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir + d.name;
      if (d.name.endsWith(".tmp")) continue;
      if (!validMemoPath(rel) || d.isSymbolicLink()) {
        skipped.set(rel, "不支持的路径或符号链接");
        continue;
      }
      const full = path.join(root, rel);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        stack.push(rel + "/");
        if (!rel.startsWith(".agent-loft-trash")) found.set(rel + "/", { full, mtime: 0, size: 0 });
      } else if (!st.isFile() || !validSyncPath(rel)) {
        skipped.set(rel, "不支持的文件类型或路径");
      } else if (st.size > IMAGE_LIMIT) {
        skipped.set(rel, "超过单文件 12 MiB 上限");
      } else found.set(rel, { full, mtime: Math.floor(st.mtimeMs * 1000), size: st.size });
    }
  }
  return { found, skipped };
}

export function readLocal(full: string, rel: string) {
  const st = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!st) return { bytes: null, hash: null, mtime: 0, size: 0 };
  if (rel.endsWith("/") && st.isDirectory()) return { bytes: null, hash: folderHash, mtime: 0, size: 0 };
  if (rel.endsWith("/") || !st.isFile() || st.size > IMAGE_LIMIT)
    throw new Error(`文件类型不一致或超限，已保护本地内容：${rel}`);
  const bytes = fs.readFileSync(full);
  return { bytes, hash: sha256(bytes), mtime: Math.floor(st.mtimeMs * 1000), size: bytes.length };
}

export function applyBytesToLocalVault(u: string, vault: MemoSource, rel: string, bytes: Buffer | null, actor: string) {
  const root = localMemoDir(u, vault.id);
  const full = safeLocalFilePath(root, rel);
  const current = readLocal(full, rel);
  if (rel.endsWith("/")) {
    if (bytes) fs.mkdirSync(full, { recursive: true, mode: 0o700 });
    else if (current.hash) {
      // Never recursively remove untracked or concurrently created children.
      try {
        fs.rmdirSync(full);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw e;
      }
    }
    return { mtime: 0, size: 0 };
  }
  if (bytes ? current.bytes?.equals(bytes) : !current.bytes) return current;
  if (current.bytes && isTextBytes(rel, current.bytes))
    rememberMemoVersion(u, memoHistoryKey(vault), rel, current.bytes, actor);
  if (bytes) {
    fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
    const tmp = full + "." + randomOp() + ".tmp";
    fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
    try {
      fs.renameSync(tmp, full);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  } else fs.unlinkSync(full);
  const encoded = rel
    .split("/")
    .map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()))
    .join("/");
  const lock = `http://local.memo/${encodeURIComponent(u)}/${encodeURIComponent(vault.id)}/${encoded}`;
  invalidateMemo(sha256(Buffer.from(JSON.stringify([vault.kind, lock, vault.username, vault.secret]))));
  const mtime = bytes ? fs.statSync(full).mtimeMs : 0;
  if (bytes && !rel.startsWith(trash) && canIndexMemo(vault) && isTextBytes(rel, bytes)) {
    indexSavedMemo(u, vault.id, rel, bytes.toString("utf8"), "sha256:" + sha256(bytes), {
      mtime: Math.floor(mtime),
      fingerprint: `${Math.floor(mtime)}:${bytes.length}`,
    });
  } else removeMemoIndexEntry(u, vault.id, rel);
  return { mtime: Math.floor(mtime * 1000), size: bytes?.length ?? 0 };
}
