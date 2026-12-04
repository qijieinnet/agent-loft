import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_LOFT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "loft-links-test-"));
const { closeDatabaseForTest, database, dbPath, sql } = await import("../src/core/db.js");
const links = await import("../src/core/instance-links.js");
const memSync = await import("../src/core/memory-sync.js");
const mem = await import("../src/core/memory.js");
const users = await import("../src/core/users.js");

test("multi-channel pairing, ping, scope control, CF Access rotation, repair, and removal hooks", async (t) => {
  const local = users.createUser({ name: "link-local", password: "password-1" }).id;
  const remoteA = users.createUser({ name: "link-remote-a", password: "password-2" }).id;
  const remoteB = users.createUser({ name: "link-remote-b", password: "password-3" }).id;

  const urlA = "https://remote-a.example.test/prefix";
  const urlB = "https://remote-b.example.test";
  const remotes = new Map([
    [urlA, remoteA],
    [urlB, remoteB],
  ]);

  const accessA1 = { clientId: "id-a1", clientSecret: "secret-a1" };
  const accessA2 = { clientId: "id-a2", clientSecret: "secret-a2" };
  let expectedAccessA: typeof accessA1 | null = accessA1;
  let forceRedirect = false;

  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    const entry = [...remotes.entries()].find(([prefix]) => target.startsWith(prefix + "/api/services/"));
    assert.ok(entry, "unexpected url: " + target);
    const [prefix, remoteUser] = entry;
    const headers = new Headers(init.headers);
    if (prefix === urlA) {
      assert.equal(headers.get("CF-Access-Client-Id"), expectedAccessA?.clientId ?? null);
      assert.equal(headers.get("CF-Access-Client-Secret"), expectedAccessA?.clientSecret ?? null);
      if (forceRedirect) return new Response(null, { status: 302, headers: { location: "https://access.example.test/" } });
    }
    const sub = target.slice((prefix + "/api/services/").length);
    const body = JSON.parse(String(init.body));
    if (sub === "link/v1/pair") {
      return Response.json(links.redeemLinkInvite(body.code, body.device, body.name));
    }
    const token = headers.get("authorization")?.slice(7) ?? "";
    const peer = links.authenticatePeer(token);
    if (!peer || peer.user_id !== remoteUser) {
      return Response.json({ error: "实例通道凭据已失效" }, { status: 401 });
    }
    if (sub === "link/v1/ping") {
      return Response.json(links.servePing(peer));
    }
    throw new Error("unexpected service path: " + sub);
  });

  // 1) Cloudflare Access redirect detection
  const inviteA = links.issueLinkInvite(remoteA, ["memory-sync"]);
  forceRedirect = true;
  await assert.rejects(
    links.createOutboundLink(local, { url: urlA, code: inviteA.code, name: "新加坡", access: accessA1 }),
    /Cloudflare Access/,
  );
  forceRedirect = false;

  // 2) Create two outbound channels for the same user
  const chA = await links.createOutboundLink(local, { url: urlA, code: inviteA.code, name: "新加坡", access: accessA1 });
  assert.equal(chA.name, "新加坡");
  assert.equal(chA.accessConfigured, true);
  assert.deepEqual(chA.scopes, ["memory-sync"]);
  assert.ok(!JSON.stringify(chA).includes(accessA1.clientSecret));

  // Duplicate URL rejected
  await assert.rejects(
    links.createOutboundLink(local, { url: urlA, code: links.issueLinkInvite(remoteA).code }),
    /已配置过通道/,
  );

  const chB = await links.createOutboundLink(local, { url: urlB, code: links.issueLinkInvite(remoteB).code });
  assert.equal(links.listOutboundLinks(local).length, 2);
  assert.equal(links.listInboundPeers(remoteA).length, 1);

  // 3) Ping & rotate CF Access without re-pairing
  const ping1 = await links.pingOutboundLink(local, chA.id);
  assert.equal(ping1.ok, true);
  assert.deepEqual(ping1.scopes, ["memory-sync"]);

  links.updateOutboundLink(local, chA.id, { name: "新加坡中转", access: accessA2 });
  expectedAccessA = accessA2;
  const ping2 = await links.pingOutboundLink(local, chA.id);
  assert.equal(ping2.ok, true);
  assert.equal(links.getOutboundLink(local, chA.id)!.name, "新加坡中转");

  // 4) Repair rejects code from another remote, accepts code from same remote using saved CF Access
  await assert.rejects(
    links.repairOutboundLink(local, chA.id, { code: links.issueLinkInvite(remoteB).code }),
    /其他账号或实例/,
  );
  await links.repairOutboundLink(local, chA.id, { code: links.issueLinkInvite(remoteA).code });

  // Remove CF Access token
  links.updateOutboundLink(local, chA.id, { access: null });
  expectedAccessA = null;
  assert.equal(links.getOutboundLink(local, chA.id)!.accessConfigured, false);
  assert.equal((await links.pingOutboundLink(local, chA.id)).ok, true);

  // 5) Binding memory-sync marks channel as usedBy and removing channel cleanly detaches memory-sync
  mem.addMemoryItem(local, "keep me locally", "user");
  memSync.connectLink(local, chA.id);
  assert.deepEqual(links.getOutboundLink(local, chA.id)!.usedBy, ["memory-sync"]);
  assert.equal(memSync.status(local).mode, "client");
  assert.equal(memSync.status(local).linkId, chA.id);

  links.removeOutboundLink(local, chA.id);
  assert.equal(memSync.status(local).mode, "off");
  assert.equal(mem.readMemory(local).items[0]?.text, "keep me locally");
  assert.equal(links.listOutboundLinks(local).length, 1);
  assert.equal(links.listOutboundLinks(local)[0]!.id, chB.id);
});

test("legacy sync tables migrate smoothly into instance-links preserving device, token, CF Access and cursor", () => {
  // Close current DB and manually fabricate a pre-migration legacy DB schema & rows.
  closeDatabaseForTest();
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(dbPath + "-wal", { force: true });
  fs.rmSync(dbPath + "-shm", { force: true });

  const mod = process.getBuiltinModule!("node:sqlite") as typeof import("node:sqlite");
  const legacy = new mod.DatabaseSync(dbPath);
  const clientUser = "legacy_client";
  const relayUser = "legacy_relay";
  const clientDevice = crypto.randomBytes(16).toString("hex");
  const relayDevice = crypto.randomBytes(16).toString("hex");
  const peerDevice = crypto.randomBytes(16).toString("hex");
  const token = crypto.randomBytes(32).toString("hex");
  const peerToken = crypto.randomBytes(32).toString("hex");
  const peerHash = crypto.createHash("sha256").update(peerToken).digest("hex");

  legacy.exec(`
    CREATE TABLE migrations (name TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE sync_account (user_id TEXT PRIMARY KEY, device TEXT NOT NULL, relay TEXT, url TEXT, token TEXT, cursor INTEGER NOT NULL DEFAULT 0, applying INTEGER NOT NULL DEFAULT 0, last_sync INTEGER, error TEXT);
    CREATE TABLE sync_access (user_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_secret TEXT NOT NULL);
    CREATE TABLE sync_peer (user_id TEXT NOT NULL, device TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, last_sync INTEGER, PRIMARY KEY(user_id, device));
    CREATE TABLE sync_invite (user_id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL);
  `);
  legacy
    .prepare("INSERT INTO sync_account(user_id,device,relay,url,token,cursor,last_sync) VALUES(?,?,?,?,?,?,?)")
    .run(clientUser, clientDevice, relayDevice, "https://agents-sg.example.com", token, 42, 1700000000000);
  legacy
    .prepare("INSERT INTO sync_access(user_id,client_id,client_secret) VALUES(?,?,?)")
    .run(clientUser, "cf-id", "cf-secret");
  legacy
    .prepare("INSERT INTO sync_account(user_id,device,relay,url,token,cursor,last_sync) VALUES(?,?,?,?,?,?,?)")
    .run(relayUser, relayDevice, null, null, null, 0, 1700000000000);
  legacy
    .prepare("INSERT INTO sync_peer(user_id,device,hash,last_sync) VALUES(?,?,?,?)")
    .run(relayUser, peerDevice, peerHash, 1700000000123);
  legacy.close();

  // Re-open through db.ts to trigger automatic migration
  database();

  assert.equal(links.getIdentity(clientUser), clientDevice);
  assert.equal(links.getIdentity(relayUser), relayDevice);

  const outbound = links.listOutboundLinks(clientUser);
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0]!.url, "https://agents-sg.example.com");
  assert.equal(outbound[0]!.name, "agents-sg.example.com");
  assert.equal(outbound[0]!.remoteDevice, relayDevice);
  assert.equal(outbound[0]!.accessConfigured, true);
  assert.deepEqual(outbound[0]!.scopes, ["memory-sync"]);

  const rawRow = links.getOutboundRow(clientUser, outbound[0]!.id)!;
  assert.equal(rawRow.token, token);
  assert.equal(rawRow.access_client_id, "cf-id");
  assert.equal(rawRow.access_client_secret, "cf-secret");

  const syncRow = sql("SELECT link_id, cursor FROM sync_account WHERE user_id=?").get(clientUser) as {
    link_id: string;
    cursor: number;
  };
  assert.equal(syncRow.link_id, outbound[0]!.id);
  assert.equal(syncRow.cursor, 42);

  const inbound = links.listInboundPeers(relayUser);
  assert.equal(inbound.length, 1);
  assert.equal(inbound[0]!.device, peerDevice);
  assert.deepEqual(inbound[0]!.scopes, ["memory-sync"]);
  assert.equal(inbound[0]!.lastSeen, 1700000000123);
});
