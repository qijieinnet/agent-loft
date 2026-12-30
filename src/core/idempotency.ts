import { sql, transaction } from "./db.js";

const TTL = 24 * 60 * 60 * 1000;
export function pruneIdempotency(now = Date.now()): void {
  sql("DELETE FROM client_idempotency WHERE created_at <= ?").run(now - TTL);
}

type Result = Record<string, unknown>;
type Claim = {
  duplicate?: Result;
  complete(result?: Result): Result;
  cancel(): void;
};

/** 在消费一次性附件和派发前提交占位。只有明确未派发的请求才能取消。 */
export function claimMessage(userId: string, scope: string, clientMsgId: unknown): Claim {
  if (clientMsgId === undefined) return { complete: (result = {}) => result, cancel() {} };
  if (typeof clientMsgId !== "string" || !/^[\w.:-]{1,128}$/.test(clientMsgId)) throw new Error("无效的 clientMsgId");
  const key = [userId, scope, clientMsgId] as const;
  const now = Date.now();
  const where = "user_id=? AND scope_key=? AND client_msg_id=?";
  const duplicate = transaction(() => {
    sql(`DELETE FROM client_idempotency WHERE ${where} AND created_at<=?`).run(...key, now - TTL);
    const r = sql(`INSERT INTO client_idempotency(user_id,scope_key,client_msg_id,status,created_at)
      VALUES(?,?,?,'accepted',?) ON CONFLICT DO NOTHING`).run(...key, now);
    if (r.changes) return;
    const row = sql(`SELECT result_json FROM client_idempotency WHERE ${where}`).get(...key) as { result_json: string | null };
    return { ...(row.result_json ? JSON.parse(row.result_json) : {}), clientMsgId, deduplicated: true };
  });
  return {
    duplicate,
    complete(result = {}) {
      if (!duplicate) sql(`UPDATE client_idempotency SET status='completed',result_json=? WHERE ${where} AND created_at=?`)
        .run(JSON.stringify(result), ...key, now);
      return { ...result, clientMsgId };
    },
    cancel() {
      if (!duplicate) sql(`DELETE FROM client_idempotency WHERE ${where} AND created_at=? AND status='accepted'`).run(...key, now);
    },
  };
}
