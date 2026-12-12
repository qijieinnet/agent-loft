import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { after, test } from "node:test";
import { randomUUID } from "node:crypto";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-memo-sync-"));
process.env.AGENT_LOFT_HOME = home;
const { createUser, getUser } = await import("../src/core/users.js");
const { memoFile } = await import("../src/channels/web/memo-file.js");
const s = await import("../src/core/memo-sources.js");
const m = await import("../src/core/memo-sync.js");
const l = await import("../src/core/instance-links.js");
const { refreshMemoLinks } = await import("../src/core/memo-sync-routes.js");
const original = globalThis.fetch;
after(() => {
  globalThis.fetch = original;
  fs.rmSync(home, { recursive: true, force: true });
});

let afterPull: (() => Promise<void>) | undefined;
globalThis.fetch = async (input, init) => {
  const endpoint = new URL(String(input)).pathname.split("/").pop();
  const b = JSON.parse(String(init?.body));
  if (endpoint === "pair") return Response.json(l.redeemLinkInvite(b.code, b.device, b.name));
  const peer = l.authenticatePeer(
    new Headers(init?.headers).get("authorization")!.slice(7),
    endpoint === "ping" ? undefined : "memo-sync",
  )!;
  switch (endpoint) {
    case "ping":
      return Response.json(l.servePing(peer));
    case "catalog":
      return Response.json({ vaults: m.memoCatalog(peer.user_id, true) });
    case "push":
      return Response.json(m.serveMemoPush(peer, b.changes));
    case "pull": {
      const page = m.serveMemoPull(peer, b.cursor, b.keys);
      const run = afterPull;
      afterPull = undefined;
      await run?.();
      return Response.json(page);
    }
    default:
      throw Error("unexpected request");
  }
};
let i = 0;
const user = () => createUser({ name: "test" + ++i, role: "admin", password: "test-password" }).id;
function vault(u: string, name = "note") {
  const v = s.parseMemoSource({ name, kind: "local" });
  s.addMemoSource(u, v);
  return v;
}
const dir = (u: string, v = s.memoSources(u)[0]!) => s.localMemoDir(u, v.id);
const write = (u: string, text: string, file = "a.md") => fs.writeFileSync(path.join(dir(u), file), text);
const read = (u: string, file = "a.md") => fs.readFileSync(path.join(dir(u), file), "utf8");
const sync = m.syncMemosNow;
async function pair(r: string, c: string, old = false) {
  const invite = l.issueLinkInvite(r, old ? ["memory-sync"] : ["memo-sync"]);
  const link = await l.createOutboundLink(c, {
    url: "https://" + r.replaceAll("_", "") + ".example.com",
    name: "relay",
    code: invite.code,
  });
  m.enableMemoRelay(r);
  return link.id;
}
async function ready() {
  const r = user(),
    c = user(),
    link = await pair(r, c);
  const v = vault(r);
  write(r, "initial");
  m.configureMemoSync(c, link, [v.syncKey]);
  await sync(c);
  assert.equal(read(c), "initial");
  return { r, c, link };
}
test("通道授权刷新、预览和复用空库，不会误传未选库或修改库名", async () => {
  const r = user(),
    c = user(),
    link = await pair(r, c, true);
  const src = vault(r),
    empty = vault(c);
  write(r, "one");
  l.updateInboundScopes(r, l.getIdentity(c)!, ["memory-sync", "memo-sync"]);
  await sync(r);
  assert.equal(m.memoSyncStatus(c).availableLinks.length, 0);
  assert.equal(m.memoSyncStatus(r).peers[0]?.pulled, undefined);
  assert.equal(m.memoSyncStatus(r).lastSync, undefined);
  assert.deepEqual((await refreshMemoLinks(c)).errors, []);
  const preview = await m.previewMemoSync(c, link);
  assert.equal(preview.remote[0]?.files, 1);
  assert.equal(preview.local[0]?.reusable, true);
  const reuse = [{ local: empty.syncKey!, remote: src.syncKey!, name: "note" }];
  write(c, "new file");
  assert.throws(() => m.configureMemoSync(c, link, [src.syncKey], reuse), /重新预览/);
  fs.unlinkSync(path.join(dir(c), "a.md"));
  m.configureMemoSync(c, link, [src.syncKey], reuse);
  vault(c, "private");
  vault(r, "remote private");
  await sync(c);
  await sync(c);
  assert.equal(read(c), "one");
  assert.equal(s.memoSources(c)[0]!.id, empty.id);
  assert.deepEqual(
    s.memoSources(c).map((v) => v.name),
    ["note", "private"],
  );
  assert.deepEqual(
    s.memoSources(r).map((v) => v.name),
    ["note", "remote private"],
  );
  assert.ok(m.memoSyncStatus(r).peers[0]?.pulled);
});
test("传输期间保存新正文，旧回显不会回滚编辑", async () => {
  const { c, r } = await ready();
  const source = s.memoSources(c)[0]!;
  const file = memoFile(getUser(c)!, source, "a.md", () => {});
  const v1 = await file.persist("first", (await file.read()).version);
  afterPull = async () => {
    await file.persist("second", v1);
  };
  await sync(c);
  assert.equal(read(c), "second");
  assert.equal(read(r), "second");
  assert.equal(m.memoSyncStatus(c).pending, 0);
  assert.equal(m.memoTransferStatus(c, source.id, "a.md", (await file.read()).version).message, "已送达中转");
});
test("中转删库后离线编辑不会复活原库，可保留本机独立副本", async () => {
  const { c, r } = await ready();
  const key = s.memoSources(c)[0]!.syncKey;
  s.removeMemoSource(r, s.memoSources(r)[0]!.id);
  write(c, "offline");
  await sync(c);
  assert.equal(s.memoSources(r).length, 0);
  assert.equal(read(c), "offline");
  const conflict = m.memoSyncConflicts(c)[0]!;
  assert.equal(conflict.relPath, "");
  m.resolveMemoSyncConflict(c, conflict.id, "copy");
  await sync(c);
  assert.notEqual(s.memoSources(c)[0]!.syncKey, key);
  assert.equal(s.memoSources(r).length, 0);
  assert.equal(read(c), "offline");
});
test("离线删库不会删除中转新内容，恢复可跨页重拉", async () => {
  const { c, r } = await ready();
  s.removeMemoSource(c, s.memoSources(c)[0]!.id);
  for (let n = 0; n < 36; n++) write(r, "new", n + ".md");
  await sync(c);
  assert.equal(read(r, "35.md"), "new");
  assert.equal(s.memoSources(c).length, 0);
  const conflict = m.memoSyncConflicts(c)[0]!;
  m.resolveMemoSyncConflict(c, conflict.id, "remote");
  await sync(c);
  assert.equal(read(c, "35.md"), "new");
  assert.equal(read(c), "initial");
  assert.equal(m.memoSyncConflicts(c).length, 0);
});
test("正常整库删除可传播，新设备不会收到残留文件", async () => {
  const { c, r } = await ready();
  s.removeMemoSource(c, s.memoSources(c)[0]!.id);
  await sync(c);
  assert.equal(s.memoSources(r).length, 0);
  const second = user();
  m.connectMemoLink(second, await pair(r, second));
  await sync(second);
  assert.equal(s.memoSources(second).length, 0);
});
test("冲突不阻塞新文件，冲突后继续编辑需要重新核对，副本保留最新内容", async () => {
  const { c, r } = await ready();
  for (let n = 0; n < 33; n++) {
    write(r, "remote", n + ".md");
    write(c, "local", n + ".md");
  }
  await sync(c);
  write(c, "free", "new.md");
  await sync(c);
  assert.equal(read(r, "new.md"), "free");
  assert.equal(m.memoSyncStatus(c).pending, 0);
  const conflicts = m.memoSyncConflicts(c);
  assert.equal(conflicts.length, 33);
  const cf = conflicts[0]!;
  write(c, "new local", cf.relPath);
  assert.throws(() => m.resolveMemoSyncConflict(c, cf.id, "copy"), /再次变化/);
  const updated = m.memoSyncConflicts(c).find((x) => x.relPath === cf.relPath)!;
  const copy = m.resolveMemoSyncConflict(c, updated.id, "copy")!;
  assert.equal(read(c, copy), "new local");
  assert.equal(read(c, cf.relPath), "remote");
});
test("目录和回收站可同步、还原和删除，超限项单独列出", async () => {
  const { c, r } = await ready();
  const bin = ".agent-loft-trash/" + randomUUID() + "/a.md";
  fs.mkdirSync(path.dirname(path.join(dir(c), bin)), { recursive: true });
  fs.renameSync(path.join(dir(c), "a.md"), path.join(dir(c), bin));
  fs.mkdirSync(path.join(dir(c), "empty/nested"), { recursive: true });
  fs.writeFileSync(path.join(dir(c), "big"), Buffer.alloc(12 * 1024 * 1024 + 1));
  await sync(c);
  assert.equal(read(r, bin), "initial");
  assert.ok(fs.existsSync(path.join(dir(r), "empty/nested")));
  assert.equal(m.memoSyncStatus(c).skipped[0]?.path, "big");
  fs.renameSync(path.join(dir(r), bin), path.join(dir(r), "a.md"));
  fs.rmSync(path.join(dir(r), "empty"), { recursive: true });
  await sync(c);
  assert.equal(read(c), "initial");
  assert.ok(!fs.existsSync(path.join(dir(c), "empty")));
  assert.ok(!fs.existsSync(path.join(dir(c), bin)));
});
test("多个通道有独立进度，取消勾选或移除通道不会删除本地文件", async () => {
  const { c, r, link } = await ready();
  const other = user(),
    id = await pair(other, c);
  const second = vault(other, "second");
  write(other, "other");
  assert.throws(() => m.configureMemoSync(c, id, [s.memoSources(c)[0]!.syncKey]), /一台中转/);
  m.configureMemoSync(c, id, [second.syncKey]);
  await sync(c);
  assert.equal(s.memoSources(c).length, 2);
  assert.equal(s.memoSources(other).length, 1);
  m.configureMemoSync(c, link, []);
  write(c, "not sent");
  await sync(c);
  assert.equal(read(r), "initial");
  l.removeOutboundLink(c, link);
  write(other, "changed");
  await sync(c);
  assert.equal(read(c), "not sent");
  assert.equal(fs.readFileSync(path.join(dir(c, s.memoSources(c)[1]!), "a.md"), "utf8"), "changed");
});
test("中转删除与本机正在保存相撞时，即使扫描前没有脏标记也保护本机", async () => {
  const { c, r } = await ready();
  s.removeMemoSource(r, s.memoSources(r)[0]!.id);
  afterPull = async () => {
    write(c, "changed while waiting");
  };
  await sync(c);
  assert.equal(read(c), "changed while waiting");
  assert.equal(m.memoSyncConflicts(c)[0]?.remoteHash, null);
});
test("删除与修改冲突时，不能把删除伪装成空白副本", async () => {
  const { c, r } = await ready();
  write(r, "remote edit");
  fs.unlinkSync(path.join(dir(c), "a.md"));
  await sync(c);
  const cf = m.memoSyncConflicts(c)[0]!;
  assert.equal(cf.localHash, null);
  assert.throws(() => m.resolveMemoSyncConflict(c, cf.id, "copy"), /一侧已删除/);
  m.resolveMemoSyncConflict(c, cf.id, "remote");
  assert.equal(read(c), "remote edit");
});
test("中转仅提供勾选的库，客户端首次下载可跨页，重命名后仍保留库名", async () => {
  const r = user(),
    c = user(),
    link = await pair(r, c);
  const src = vault(r);
  vault(r, "private");
  m.configureMemoSync(r, "", [src.syncKey]);
  for (let i = 0; i < 20; i++) write(r, "post", i + ".md");
  await sync(r);
  s.updateMemoSource(r, src.id, { ...src, name: "renamed" });
  m.connectMemoLink(c, link);
  await sync(c);
  assert.deepEqual(
    s.memoSources(c).map((v) => v.name),
    ["renamed"],
  );
  assert.equal(read(c, "19.md"), "post");
  assert.equal(m.memoSyncConflicts(c).length, 0);
  assert.equal((await m.previewMemoSync(c, link)).remote.length, 1);
});

test("中转暂停时不误报成功，恢复后不发布已删除的旧文件", async () => {
  const { r, c } = await ready();
  const key = s.memoSources(r)[0]!.syncKey!;
  m.configureMemoSync(r, "", []);
  fs.unlinkSync(path.join(dir(r), "a.md"));
  await assert.rejects(sync(c), /中转已暂停/);
  assert.equal(read(c), "initial");
  m.configureMemoSync(r, "", [key]);
  await sync(c);
  assert.equal(fs.existsSync(path.join(dir(c), "a.md")), false);
  const another = user();
  m.connectMemoLink(another, await pair(r, another));
  await sync(another);
  assert.equal(fs.existsSync(path.join(dir(another), "a.md")), false);
});
