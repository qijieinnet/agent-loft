import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { sql, transaction } from "./db.js";

const scope = "owner = ? AND source = ? AND path = ?";

export function rememberMemoVersion(owner: string, source: string, path: string, bytes: Buffer, actor?: string) {
  const key = [owner, source, path];
  const digest = createHash("sha256").update(bytes).digest("hex");
  const who = actor?.trim().slice(0, 80) || null;
  transaction(() => {
    const last = sql(`SELECT digest FROM memo_versions WHERE ${scope} ORDER BY id DESC LIMIT 1`).get(...key);
    if (last?.digest === digest) return;
    sql("INSERT INTO memo_versions (owner,source,path,at,digest,content,actor) VALUES (?,?,?,?,?,?,?)")
      .run(...key, Date.now(), digest, gzipSync(bytes, { level: 1 }), who);
    sql(`DELETE FROM memo_versions WHERE ${scope} AND id < (
      SELECT id FROM memo_versions WHERE ${scope} ORDER BY id DESC LIMIT 1 OFFSET 49)`).run(...key, ...key);
  });
}

export function memoVersions(owner: string, source: string, path: string) {
  return sql(`SELECT id, at, actor FROM memo_versions WHERE ${scope} ORDER BY id DESC`).all(owner, source, path);
}

export function memoVersionText(owner: string, source: string, path: string, id: number) {
  const row = sql(`SELECT content FROM memo_versions WHERE ${scope} AND id = ?`).get(owner, source, path, id);
  return row ? gunzipSync(row.content as Uint8Array).toString("utf8") : null;
}

export function moveMemoVersions(owner: string, source: string, from: string, to: string) {
  sql("UPDATE memo_versions SET path = ? WHERE " + scope).run(to, owner, source, from);
}

export function moveMemoFolderVersions(owner: string, source: string, fromDir: string, toDir: string) {
  const prefix = fromDir + "/";
  const rows = sql("SELECT id, path FROM memo_versions WHERE owner = ? AND source = ? AND substr(path, 1, length(?)) = ?").all(
    owner, source, prefix, prefix,
  ) as { id: number; path: string }[];
  if (!rows.length) return;
  transaction(() => {
    const update = sql("UPDATE memo_versions SET path = ? WHERE id = ?");
    for (const row of rows) {
      update.run(toDir + "/" + row.path.slice(prefix.length), row.id);
    }
  });
}
