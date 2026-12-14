import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_LOFT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "loft-sync-test-"));
const { sql } = await import("../src/core/db.js");
const mem = await import("../src/core/memory.js");
const chats = await import("../src/core/chat-history.js");
const sums = await import("../src/core/memory-summaries.js");
const sync = await import("../src/core/memory-sync-store.js");
const { connectLink, enableRelay, reset, servePull, servePush, status, syncNow } = await import("../src/core/memory-sync.js");
const links = await import("../src/core/instance-links.js");
const users = await import("../src/core/users.js");

test("offline replicas merge, replay, redact deletions and search full source-owned chats", () => {
  const relay = "relay",
    alice = "alice",
    bob = "bob";
  for (const u of [relay, alice, bob]) mem.setMemoryOptions(u, { enabled: true });
  const local = mem.addMemoryItem(relay, "original", "user");
  // Independent legacy entries may share an ID, but must remain distinct after bootstrap.
  mem.importMemory(alice, { format: mem.EXPORT_FORMAT, items: [{ ...local, text: "unrelated" }] });
  for (const u of [relay, alice, bob]) sync.activate(u);
  function push(u: string) {
    const batch = sync.staged(u);
    sync.acceptPush(relay, sync.account(u)!.device, batch);
    sync.acceptPush(relay, sync.account(u)!.device, batch);
    sync.acknowledge(u, batch);
  }
  function pull(u: string) {
    for (;;) {
      const page = sync.feed(relay, sync.account(u)!.cursor);
      assert.equal(sync.receive(u, page.docs, page.cursor), true);
      if (!page.docs.length) break;
    }
  }
  push(alice);
  push(bob);
  pull(alice);
  pull(bob);
  for (const u of [relay, alice, bob]) assert.equal(mem.readMemory(u).items.length, 2);
  const a = mem.readMemory(alice).items.find((i) => i.text === "original")!;
  const b = mem.readMemory(bob).items.find((i) => i.text === "original")!;
  mem.updateMemoryItem(alice, a.id, "east");
  mem.updateMemoryItem(bob, b.id, "west");
  push(alice);
  push(bob);
  pull(alice);
  pull(bob);
  for (const u of [relay, alice, bob]) {
    assert.equal(
      mem.readMemory(u).items.some((i) => i.text === "original"),
      true,
    );
    assert.deepEqual(sync.syncConflicts(u)[0]!.choices, ["east", "west"]);
  }
  const conflict = sync.syncConflicts(bob)[0]!;
  sync.resolveConflict(bob, conflict.gid, conflict.choices, "accepted");
  push(bob);
  pull(alice);
  pull(bob);
  assert.equal(mem.getMemoryItem(alice, a.id)!.text, "accepted");
  assert.equal(sync.syncConflicts(relay).length, 0);
  mem.updateMemoryItem(alice, a.id, "stale offline edit");
  mem.purgeMemoryItem(relay, local.id);
  push(alice);
  pull(alice);
  pull(bob);
  for (const u of [relay, alice, bob]) {
    assert.deepEqual(
      mem.readMemory(u).items.map((i) => i.text),
      ["unrelated"],
    );
    assert.equal(sql("SELECT body FROM sync_doc WHERE gid=? AND user_id=?").get(conflict.gid, u)!.body, null);
  }

  const k = "web:collision";
  const long = "开头".repeat(5500) + " veryuniqueword " + "结尾".repeat(8500);
  for (const u of [alice, bob]) chats.appendRecords(u, [{ k, a: "claude", r: "a", t: u === alice ? long : "different source", ts: 2 }]);
  sums.upsertSummary(alice, { kind: "conv", scope: k, title: "summary", text: "source synopsis", fromTs: 1, toTs: 2 });
  push(alice);
  push(bob);
  pull(bob);
  const hit = chats.searchHistory(bob, "veryuniqueword")[0]!;
  assert.notEqual(hit.key, k);
  assert.equal(chats.readConversationRecords(bob, hit.key).rows[0]!.t, long);
  assert.equal(sums.readSummary(bob, "conv", hit.key)?.text, "source synopsis");
  assert.equal(
    chats.pendingConversations(bob, 0).some((p) => p.key === hit.key),
    false,
  );
  chats.replaceConversationRecords(alice, k, []);
  push(alice);
  pull(bob);
  assert.equal(chats.searchHistory(bob, "veryuniqueword").length, 0);
  assert.equal(sums.readSummary(bob, "conv", hit.key), undefined);
  assert.equal(chats.readConversationRecords(bob, k).total, 1);
});

test("sync applies multiple changes to messages in the same full-text index segment", () => {
  const source = "ftsSource", client = "ftsClient";
  sync.activate(source);
  sync.activate(client);
  chats.appendRecords(source, ["first", "second", "kept"].map((t, ts) => ({
    k: "web:batch", a: "codex", r: "u" as const, t: `ftsbatch${t}`, ts,
  })));
  const page = sync.feed(source, 0);
  assert.equal(sync.receive(client, page.docs, page.cursor), true);
  // Index the rows together so the second deletion updates an existing FTS5 tombstone.
  assert.equal(chats.searchHistory(client, "ftsbatchsecond").length, 1);
  const [first, second] = page.docs.filter((d) => d.kind === "message");
  const changes = [
    { ...first!, body: null },
    { ...second!, body: { ...second!.body, text: "ftsbatchupdated" } },
  ];
  assert.equal(sync.receive(client, changes, page.cursor + 2), true);
  assert.equal(sync.account(client)!.cursor, page.cursor + 2);
  assert.equal(chats.searchHistory(client, "ftsbatchfirst").length, 0);
  assert.equal(chats.searchHistory(client, "ftsbatchsecond").length, 0);
  assert.equal(chats.searchHistory(client, "ftsbatchupdated").length, 1);
  assert.equal(chats.searchHistory(client, "ftsbatchkept").length, 1);
});

test("one-time pairing binds an account, revocation stops a credential", () => {
  const u = users.createUser({ name: "sync-owner", password: "password-1" });
  const { code } = links.issueLinkInvite(u.id);
  const device = sync.randomId();
  const { token } = links.redeemLinkInvite(code, device, "home-box");
  const authed = links.authenticatePeer(token, "memory-sync");
  assert.deepEqual(authed, { user_id: u.id, device, name: "home-box", scopes: ["memory-sync", "memo-sync"] });
  assert.throws(() => links.redeemLinkInvite(code, sync.randomId()));
  links.revokeInboundPeer(u.id, device);
  assert.equal(links.authenticatePeer(token, "memory-sync"), undefined);
});

test("loss of an acknowledgement followed by a second offline edit replays exactly the first operation", () => {
  const client = "lostack",
    relay = "retryrelay";
  const device = sync.randomId();
  const item = mem.addMemoryItem(client, "first", "agent");
  sync.activate(client, device);
  sync.activate(relay);
  const sent = sync.preparePush(client);
  sync.acceptPush(relay, device, sent);
  mem.updateMemoryItem(client, item.id, "second");
  const retry = sync.preparePush(client);
  assert.equal(JSON.stringify(retry), JSON.stringify(sent));
  sync.acceptPush(relay, device, retry);
  sync.acknowledge(client, retry);
  const next = sync.preparePush(client);
  assert.equal(next[0]?.base?.text, "first");
  sync.acceptPush(relay, device, next);
  sync.acknowledge(client, next);
  assert.deepEqual(
    mem.readMemory(relay).items.map((i) => i.text),
    ["second"],
  );
  assert.deepEqual(sync.syncConflicts(relay), []);
  const remote = mem.readMemory(relay).items[0]!;
  mem.setMemoryTier(relay, remote.id, "core", { actor: "user" });
  mem.removeMemoryItem(client, item.id, { actor: "auto" });
  const remove = sync.preparePush(client);
  sync.acceptPush(relay, device, remove);
  assert.equal(mem.readMemory(relay).items[0]!.locked, true);
  assert.equal(mem.listMemoryItems(relay, "trash").length, 0);
});

test("a stale offline edit cannot change the text a user restores from trash", () => {
  const relay = "trashrelay",
    client = "trashclient";
  const before = mem.addMemoryItem(relay, "kept in trash", "user");
  sync.activate(relay);
  sync.activate(client);
  const snapshot = sync.feed(relay, 0);
  sync.receive(client, snapshot.docs, snapshot.cursor);
  const copy = mem.readMemory(client).items[0]!;
  mem.updateMemoryItem(client, copy.id, "stale");
  mem.removeMemoryItem(relay, before.id);
  sync.acceptPush(relay, sync.account(client)!.device, sync.staged(client));
  assert.equal(mem.listMemoryItems(relay, "trash")[0]!.text, "kept in trash");
  assert.equal(mem.restoreMemoryItem(relay, before.id).text, "kept in trash");
});

test("memory-sync uses instance-link channel with Cloudflare Access and rotates credentials without re-pairing", async (t) => {
  const owner = users.createUser({ name: "access-client", password: "password-1" }).id;
  const relay = users.createUser({ name: "access-relay", password: "password-2" }).id;
  const url = "https://relay.example.test/prefix";
  const first = { clientId: "client-id.access", clientSecret: "test-secret" };
  const next = { clientId: "second-id.access", clientSecret: "rotated-secret" };
  let expected: typeof first | null = first;
  let redirect = false;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    assert.ok(target.startsWith(url + "/api/services/"));
    const sub = target.slice((url + "/api/services/").length);
    assert.equal(init.redirect, "manual");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("CF-Access-Client-Id"), expected?.clientId ?? null);
    assert.equal(headers.get("CF-Access-Client-Secret"), expected?.clientSecret ?? null);
    requests.push(sub);
    if (redirect) return new Response(null, { status: 302, headers: { location: "https://login.example.test/" } });
    const body = JSON.parse(String(init.body));
    if (sub === "link/v1/pair") {
      assert.equal(headers.has("authorization"), false);
      return Response.json(links.redeemLinkInvite(body.code, body.device, body.name));
    }
    const peer = links.authenticatePeer(headers.get("authorization")!.slice(7), "memory-sync")!;
    assert.equal(peer.user_id, relay);
    if (sub === "memory-sync/v1/pull") return Response.json(servePull(peer, body.cursor));
    assert.equal(sub, "memory-sync/v1/push");
    servePush(peer, body.changes);
    return Response.json({ ok: true });
  });

  enableRelay(relay);
  const { code } = links.issueLinkInvite(relay);
  await assert.rejects(links.createOutboundLink(owner, { url, code, access: { clientId: first.clientId } }), /Client Secret/);
  assert.deepEqual(requests, []);
  redirect = true;
  await assert.rejects(links.createOutboundLink(owner, { url, code, access: first }), /Cloudflare Access/);
  assert.equal(links.listOutboundLinks(owner).length, 0);
  redirect = false;

  mem.addMemoryItem(owner, "through Access", "user");
  const link = await links.createOutboundLink(owner, { url, code, access: first });
  connectLink(owner, link.id);
  await syncNow(owner);
  assert.deepEqual(new Set(requests), new Set(["link/v1/pair", "memory-sync/v1/push", "memory-sync/v1/pull"]));
  assert.ok(status(owner).accessConfigured);
  assert.ok(!JSON.stringify(status(owner)).includes(first.clientSecret));
  assert.equal(mem.readMemory(relay).items[0]?.text, "through Access");

  links.updateOutboundLink(owner, link.id, { access: next });
  expected = next;
  await syncNow(owner);
  await links.repairOutboundLink(owner, link.id, { code: links.issueLinkInvite(relay).code });
  expected = null;
  links.updateOutboundLink(owner, link.id, { access: null });
  await syncNow(owner);
  assert.equal(status(owner).accessConfigured, false);
  assert.equal(requests.at(-1), "memory-sync/v1/pull");
});

test("reset clears memory-sync mode while preserving channels and local data, and switching channels works cleanly", async (t) => {
  const relayA = users.createUser({ name: "reset-relay-a", password: "password-1" }).id;
  const relayB = users.createUser({ name: "reset-relay-b", password: "password-2" }).id;
  const node = users.createUser({ name: "reset-node", password: "password-3" }).id;

  // Relay guard: paired peer cannot push/pull until relay mode is enabled.
  const preInvite = links.issueLinkInvite(node);
  const preRedeem = links.redeemLinkInvite(preInvite.code, sync.randomId());
  const prePeer = links.authenticatePeer(preRedeem.token, "memory-sync")!;
  assert.throws(() => servePull(prePeer, 0), /未启用记忆同步中转模式/);

  enableRelay(node);
  assert.equal(status(node).mode, "relay");
  assert.deepEqual(servePull(prePeer, 0), { docs: [], cursor: 0 });
  reset(node);
  assert.equal(status(node).mode, "off");
  // Underlying channel peer stays intact after resetting memory-sync mode.
  assert.ok(links.authenticatePeer(preRedeem.token, "memory-sync"));
  assert.throws(() => servePull(prePeer, 0), /未启用记忆同步中转模式/);

  const urlA = "https://relay-a.example.test";
  const urlB = "https://relay-b.example.test";
  const relays = new Map([
    [urlA, relayA],
    [urlB, relayB],
  ]);
  enableRelay(relayA);
  enableRelay(relayB);

  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    const match = [...relays.entries()].find(([prefix]) => target.startsWith(prefix + "/api/services/"));
    assert.ok(match, "unexpected fetch url: " + target);
    const [prefix, relayUser] = match;
    const sub = target.slice((prefix + "/api/services/").length);
    const body = JSON.parse(String(init.body));
    if (sub === "link/v1/pair") return Response.json(links.redeemLinkInvite(body.code, body.device, body.name));
    const headers = new Headers(init.headers);
    const peer = links.authenticatePeer(headers.get("authorization")!.slice(7), "memory-sync")!;
    assert.equal(peer.user_id, relayUser);
    if (sub === "memory-sync/v1/pull") return Response.json(servePull(peer, body.cursor));
    servePush(peer, body.changes);
    return Response.json({ ok: true });
  });

  mem.addMemoryItem(relayA, "from relay A", "user");
  chats.appendRecords(relayA, [{ k: "web:from-a", a: "claude", r: "a", t: "remotechatfromA", ts: 10 }]);
  sums.upsertSummary(relayA, { kind: "conv", scope: "web:from-a", title: "A", text: "summary from A", fromTs: 1, toTs: 10 });
  mem.addMemoryItem(node, "local on node", "user");
  chats.appendRecords(node, [{ k: "web:local-node", a: "claude", r: "u", t: "localchatonnode", ts: 20 }]);

  const linkA = await links.createOutboundLink(node, {
    url: urlA,
    code: links.issueLinkInvite(relayA).code,
    access: { clientId: "id-a", clientSecret: "sec-a" },
  });
  const linkB = await links.createOutboundLink(node, {
    url: urlB,
    code: links.issueLinkInvite(relayB).code,
  });

  connectLink(node, linkA.id);
  await syncNow(node);
  assert.equal(status(node).mode, "client");
  assert.equal(status(node).accessConfigured, true);
  assert.equal(chats.searchHistory(node, "remotechatfromA").length, 1);

  reset(node);
  assert.equal(status(node).mode, "off");
  assert.equal(status(node).url, undefined);
  // Both channels remain configured in instance-links!
  assert.equal(links.listOutboundLinks(node).length, 2);
  assert.equal(links.getOutboundLink(node, linkA.id)!.accessConfigured, true);
  // Local data and previously synced copies are preserved locally.
  assert.equal(mem.readMemory(node).items.length, 2);
  assert.equal(chats.searchHistory(node, "remotechatfromA").length, 1);
  assert.equal(chats.searchHistory(node, "localchatonnode").length, 1);

  // Switching to linkB works cleanly without hitting origin validation errors.
  connectLink(node, linkB.id);
  await syncNow(node);
  assert.equal(status(node).mode, "client");
  assert.equal(status(node).url, urlB);
  assert.equal(status(node).error, null);
  assert.equal(chats.searchHistory(relayB, "localchatonnode").length, 1);
  assert.equal(mem.readMemory(relayB).items.length, 2);
});
