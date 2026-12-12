import { sql } from "./db.js";
import { getOutboundLink, listOutboundLinks, pingOutboundLink } from "./instance-links.js";
import { memoSources } from "./memo-sources.js";

export type Route = {
  linkId: string;
  keys: string[] | null;
  cursor: number;
  lastSync: number | null;
  error: string | null;
};

export const validKey = (key: unknown): key is string => typeof key === "string" && /^[a-z0-9-]{8,64}$/i.test(key);

export function parseKeys(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(validKey)) throw new Error("无效的笔记库选择");
  return [...new Set<string>(value)];
}

// An account without explicit routes is an existing installation syncing all vaults.
// The empty link id denotes the relay's local selection.
export function routes(u: string): Route[] {
  const rows = sql("SELECT * FROM memo_sync_route WHERE user_id=? ORDER BY link_id").all(u);
  if (rows.length)
    return rows.map((r) => ({
      linkId: String(r.link_id),
      keys: parseKeys(JSON.parse(String(r.vaults))),
      cursor: Number(r.cursor),
      lastSync: r.last_sync as number | null,
      error: r.error as string | null,
    }));
  const a = sql("SELECT * FROM memo_sync_account WHERE user_id=?").get(u);
  return a
    ? [
        {
          linkId: String(a.link_id ?? ""),
          keys: null,
          cursor: Number(a.cursor),
          lastSync: a.last_sync as number | null,
          error: a.error as string | null,
        },
      ]
    : [];
}

export function selectedKeys(u: string) {
  const all = routes(u);
  return all.some((r) => r.keys === null) ? null : new Set(all.flatMap((r) => r.keys ?? []));
}

export function saveSelection(u: string, linkId: string, input: unknown) {
  const keys = parseKeys(input);
  const previous = routes(u);
  const old = previous.find((r) => r.linkId === linkId);
  if (!keys.length && !old && linkId) throw new Error("请至少选择一个笔记库");
  if (linkId && !getOutboundLink(u, linkId)?.scopes.includes("memo-sync")) throw new Error("请先刷新通道权限");
  for (const route of previous) {
    if (route.linkId === linkId) continue;
    if (!route.keys || keys.some((k) => route.keys!.includes(k)))
      throw new Error("同一个库只能连接一台中转，请先在原通道调整同步范围");
  }
  const conflicts = sql("SELECT DISTINCT vault_key FROM memo_sync_conflict WHERE user_id=?").all(u);
  if (
    old &&
    conflicts.some((c) => (!old.keys || old.keys.includes(String(c.vault_key))) && !keys.includes(String(c.vault_key)))
  ) {
    throw new Error("请先处理该库的同步冲突");
  }
  // Clients reconcile re-enabled vaults from scratch. The relay retains its
  // baseline while paused so removed files cannot reappear in its published feed.
  const keep = new Set([...keys, ...previous.filter((r) => r.linkId !== linkId).flatMap((r) => r.keys ?? [])]);
  const outside = "WHERE user_id=? AND vault_key NOT IN (SELECT value FROM json_each(?))";
  const retained = JSON.stringify([...keep]);
  sql("DELETE FROM memo_sync_skip " + outside).run(u, retained);
  if (linkId) sql("DELETE FROM memo_sync_state " + outside).run(u, retained);
  else sql("UPDATE memo_sync_state SET dirty=0,mtime=0 " + outside).run(u, retained);
  sql("INSERT OR REPLACE INTO memo_sync_route(user_id,link_id,vaults) VALUES(?,?,?)").run(u, linkId, JSON.stringify(keys));
  sql("UPDATE memo_sync_account SET cursor=0,last_sync=NULL,error=NULL WHERE user_id=?").run(u);
}

export function localVaults(u: string) {
  return memoSources(u).filter((s) => s.kind === "local" && s.syncKey);
}

export async function refreshMemoLinks(u: string) {
  const errors: string[] = [];
  await Promise.all(
    listOutboundLinks(u).map(async (link) => {
      try {
        await pingOutboundLink(u, link.id);
      } catch (e) {
        errors.push(link.name + " · " + (e instanceof Error ? e.message : "刷新权限失败"));
      }
    }),
  );
  return { errors };
}
