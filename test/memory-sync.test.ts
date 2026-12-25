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
const {
  bindLocalScope,
  connectLink,
  createAndBindScope,
  enableRelay,
  publishLocalScope,
  reset,
  resolveV2Conflict,
  serveCatalog,
  servePull,
  servePullV2,
  servePush,
  servePushV2,
  status,
  syncNow,
  unbindLocalScope,
} = await import("../src/core/memory-sync.js");
const profiles = await import("../src/core/memory-profile.js");
const botsMod = await import("../src/core/bots.js");
const channelsMod = await import("../src/core/bot-channels.js");
const cfgMod = await import("../src/core/config.js");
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
    if (sub === "memory-sync/v1/push") {
      servePush(peer, body.changes);
      return Response.json({ ok: true });
    }
    if (sub === "memory-sync/v2/catalog") return Response.json(serveCatalog(peer, body.slots));
    if (sub === "memory-sync/v2/push") {
      servePushV2(peer, body.changes);
      return Response.json({ ok: true });
    }
    if (sub === "memory-sync/v2/pull") return Response.json(servePullV2(peer, body.cursors));
    return Response.json({ error: "not found" }, { status: 404 });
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
  assert.deepEqual(
    new Set(requests),
    new Set([
      "link/v1/pair",
      "memory-sync/v1/push",
      "memory-sync/v1/pull",
      "memory-sync/v2/catalog",
      "memory-sync/v2/pull",
    ]),
  );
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
  assert.equal(requests.at(-1), "memory-sync/v2/pull");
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
    if (sub === "memory-sync/v1/push") {
      servePush(peer, body.changes);
      return Response.json({ ok: true });
    }
    if (sub === "memory-sync/v2/catalog") return Response.json(serveCatalog(peer, body.slots));
    if (sub === "memory-sync/v2/push") {
      servePushV2(peer, body.changes);
      return Response.json({ ok: true });
    }
    if (sub === "memory-sync/v2/pull") return Response.json(servePullV2(peer, body.cursors));
    return Response.json({ error: "not found" }, { status: 404 });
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

test("V2 sync: no auto name matching, manual 1:1 bind with union merge, L2 profiles, conflict resolution, and one-click create", async (t) => {
  cfgMod.loadConfig();
  cfgMod.saveConfig({
    ...cfgMod.config(),
    agents: {
      ...cfgMod.config().agents,
      claude: { ...cfgMod.config().agents.claude, enabled: true },
    },
  });

  const relay = users.createUser({ name: "v2-relay", password: "password-1" }).id;
  const client = users.createUser({ name: "v2-client", password: "password-2" }).id;
  const url = "https://v2-relay.example.test";

  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    assert.ok(target.startsWith(url + "/api/services/"));
    const sub = target.slice((url + "/api/services/").length);
    const body = JSON.parse(String(init.body));
    if (sub === "link/v1/pair") return Response.json(links.redeemLinkInvite(body.code, body.device, body.name));
    const headers = new Headers(init.headers);
    const peer = links.authenticatePeer(headers.get("authorization")!.slice(7), "memory-sync")!;
    assert.equal(peer.user_id, relay);
    if (sub === "memory-sync/v1/pull") return Response.json(servePull(peer, body.cursor));
    if (sub === "memory-sync/v1/push") {
      servePush(peer, body.changes);
      return Response.json({ ok: true });
    }
    if (sub === "memory-sync/v2/catalog") return Response.json(serveCatalog(peer, body.slots));
    if (sub === "memory-sync/v2/push") {
      servePushV2(peer, body.changes);
      return Response.json({ ok: true });
    }
    if (sub === "memory-sync/v2/pull") return Response.json(servePullV2(peer, body.cursors));
    throw new Error("unexpected path: " + sub);
  });

  // 1. Both devices independently create same-named Bot ("莫斯") and Channel ("Agent Loft") with distinct histories
  const relayBot = botsMod.createBot(relay, { name: "莫斯", description: "架构师", soul: "冷静客观", engine: "claude" }, ["claude"]);
  const clientBot = botsMod.createBot(client, { name: "莫斯", description: "本地副本", soul: "本地人设", engine: "claude" }, ["claude"]);
  const relayCh = channelsMod.createBotChannel(relay, { name: "Agent Loft", title: "开发群", instructions: "主分支开发", icon: "#", color: "#5b7cfa" });
  const clientCh = channelsMod.createBotChannel(client, { name: "Agent Loft", title: "本地群", instructions: "本地指令" });

  // Also create an extra Bot & Channel on relay ONLY (to test one-click create & bind on client)
  const relayOnlyBot = botsMod.createBot(relay, { name: "巡检官", description: "负责巡检", soul: "严谨巡检", engine: "claude" }, ["claude"]);
  const relayOnlyCh = channelsMod.createBotChannel(relay, { name: "运维群", title: "生产运维", instructions: "先备份再变更", icon: "!", color: "#10b981" });

  const rBotItem = mem.addScopedMemoryEntry(mem.botScope(relay, relayBot.id), "中转 Bot 架构原则", "user", { tier: "core", kind: "constraint" }).item;
  mem.addScopedMemoryEntry(mem.botScope(client, clientBot.id), "客户端 Bot 本地习惯", "user", { tier: "active", kind: "preference" });
  profiles.saveMemoryProfile(mem.botScope(relay, relayBot.id), `## 架构原则\n- 严守边界 [^${rBotItem.id}]`, { actor: "auto" });

  const rChItem = mem.addScopedMemoryEntry(mem.channelScope(relay, relayCh.id), "群组约定：直推 main", "user", { tier: "core", kind: "fact" }).item;
  mem.addScopedMemoryEntry(mem.channelScope(client, clientCh.id), "客户端群组笔记", "agent", { tier: "active", kind: "fact" });
  profiles.saveMemoryProfile(mem.channelScope(relay, relayCh.id), `## 群组约定\n- 直推 main [^${rChItem.id}]`, { actor: "user" });

  mem.addScopedMemoryEntry(mem.botScope(relay, relayOnlyBot.id), "每日检查磁盘", "user", { tier: "core", kind: "fact" });
  profiles.saveMemoryProfile(mem.botScope(relay, relayOnlyBot.id), "## 巡检画像\n- 关注磁盘", { actor: "auto" });
  mem.addScopedMemoryEntry(mem.channelScope(relay, relayOnlyCh.id), "变更窗口在凌晨", "user", { tier: "core", kind: "constraint" });
  profiles.saveMemoryProfile(mem.channelScope(relay, relayOnlyCh.id), "## 运维规范\n- 凌晨变更", { actor: "user" });

  // Personal L2 profile on relay
  profiles.saveMemoryProfile(mem.userScope(relay), "## 个人画像\n- 偏爱 TypeScript", { actor: "user" });

  // 2. Enable relay + publish all 4 relay scopes, connect client, sync
  enableRelay(relay);
  const { syncKey: botKey } = publishLocalScope(relay, "bot", relayBot.id);
  const { syncKey: chKey } = publishLocalScope(relay, "channel", relayCh.id);
  const { syncKey: onlyBotKey } = publishLocalScope(relay, "bot", relayOnlyBot.id);
  const { syncKey: onlyChKey } = publishLocalScope(relay, "channel", relayOnlyCh.id);

  const link = await links.createOutboundLink(client, { url, code: links.issueLinkInvite(relay).code });
  connectLink(client, link.id);
  await syncNow(client);

  // Personal L2 profile syncs automatically
  assert.equal(profiles.readMemoryProfile(mem.userScope(client)).content, "## 个人画像\n- 偏爱 TypeScript");

  // NO automatic name matching! Same-name Bot/Channel must stay unbound on client and show nameMatches cue
  const stBefore = status(client);
  assert.equal(stBefore.v2Supported, true);
  assert.equal(stBefore.scopes.remoteSlots.length, 4);
  const remoteMoss = stBefore.scopes.remoteSlots.find((s) => s.syncKey === botKey)!;
  assert.equal(remoteMoss.boundLocalId, null);
  assert.deepEqual(remoteMoss.nameMatches, [{ id: clientBot.id, name: "莫斯" }]);
  assert.equal(mem.listScopedMemoryItems(mem.botScope(client, clientBot.id)).length, 1);
  assert.equal(profiles.readMemoryProfile(mem.botScope(client, clientBot.id)).content, "");

  // Guard: cross-type bind must fail
  assert.throws(() => bindLocalScope(client, "bot", clientBot.id, chKey), /不匹配/);

  // 3. Manually bind same-name Bot & Channel -> union merge L1 + sync L2 + preserve citation IDs
  bindLocalScope(client, "bot", clientBot.id, botKey);
  bindLocalScope(client, "channel", clientCh.id, chKey);
  await syncNow(client);

  const clientBotItems = mem.listScopedMemoryItems(mem.botScope(client, clientBot.id));
  const relayBotItems = mem.listScopedMemoryItems(mem.botScope(relay, relayBot.id));
  assert.equal(clientBotItems.length, 2);
  assert.equal(relayBotItems.length, 2);
  const syncedConstraint = clientBotItems.find((i) => i.text === "中转 Bot 架构原则")!;
  assert.equal(syncedConstraint.kind, "constraint");
  assert.equal(syncedConstraint.tier, "core");
  assert.equal(syncedConstraint.id, rBotItem.id); // citation ID preserved!
  assert.equal(profiles.readMemoryProfile(mem.botScope(client, clientBot.id)).content, `## 架构原则\n- 严守边界 [^${rBotItem.id}]`);

  assert.equal(mem.listScopedMemoryItems(mem.channelScope(client, clientCh.id)).length, 2);
  assert.equal(mem.listScopedMemoryItems(mem.channelScope(relay, relayCh.id)).length, 2);
  assert.equal(profiles.readMemoryProfile(mem.channelScope(client, clientCh.id)).content, `## 群组约定\n- 直推 main [^${rChItem.id}]`);

  // 4. L2 Profile conflict (user manual edits on both devices) -> surface conflict -> resolve -> converge
  profiles.saveMemoryProfile(mem.channelScope(relay, relayCh.id), "## 群组约定\n- 中转手改版", { actor: "user" });
  profiles.saveMemoryProfile(mem.channelScope(client, clientCh.id), "## 群组约定\n- 客户端手改版", { actor: "user" });
  await syncNow(client);

  const conflicts = status(client).conflicts.filter((c) => c.kind === "profile");
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0]!.choices, ["## 群组约定\n- 中转手改版", "## 群组约定\n- 客户端手改版"]);
  resolveV2Conflict(client, conflicts[0]!.gid, conflicts[0]!.choices, "## 群组约定\n- 最终合并版");
  await syncNow(client);
  assert.equal(status(client).conflicts.length, 0);
  assert.equal(profiles.readMemoryProfile(mem.channelScope(relay, relayCh.id)).content, "## 群组约定\n- 最终合并版");
  assert.equal(profiles.readMemoryProfile(mem.channelScope(client, clientCh.id)).content, "## 群组约定\n- 最终合并版");

  // 5. One-click create & bind when remote Bot / Channel doesn't exist locally
  const createdBot = createAndBindScope(client, onlyBotKey);
  const createdCh = createAndBindScope(client, onlyChKey);
  await syncNow(client);

  const localNewBot = botsMod.getBot(createdBot.localScopeId)!;
  assert.equal(localNewBot.name, "巡检官");
  assert.equal(localNewBot.soul, "严谨巡检");
  assert.equal(mem.listScopedMemoryItems(mem.botScope(client, localNewBot.id))[0]?.text, "每日检查磁盘");
  assert.equal(profiles.readMemoryProfile(mem.botScope(client, localNewBot.id)).content, "## 巡检画像\n- 关注磁盘");

  const localNewCh = channelsMod.getBotChannel(createdCh.localScopeId)!;
  assert.equal(localNewCh.name, "运维群");
  assert.equal(localNewCh.instructions, "先备份再变更");
  assert.equal(localNewCh.icon, "!");
  assert.equal(mem.listScopedMemoryItems(mem.channelScope(client, localNewCh.id))[0]?.kind, "constraint");
  assert.equal(profiles.readMemoryProfile(mem.channelScope(client, localNewCh.id)).content, "## 运维规范\n- 凌晨变更");

  // 6. Unbind preserves local memories; deleting bound local Bot/Channel does NOT wipe relay memories!
  assert.equal(unbindLocalScope(client, "bot", clientBot.id), true);
  assert.equal(mem.listScopedMemoryItems(mem.botScope(client, clientBot.id)).length, 2);

  botsMod.deleteBot(client, createdBot.localScopeId);
  channelsMod.deleteBotChannel(client, createdCh.localScopeId);
  await syncNow(client);
  // Relay's memories for relayOnlyBot & relayOnlyCh MUST remain intact!
  assert.equal(mem.listScopedMemoryItems(mem.botScope(relay, relayOnlyBot.id)).length, 1);
  assert.equal(profiles.readMemoryProfile(mem.botScope(relay, relayOnlyBot.id)).content, "## 巡检画像\n- 关注磁盘");
  assert.equal(mem.listScopedMemoryItems(mem.channelScope(relay, relayOnlyCh.id)).length, 1);
  assert.equal(profiles.readMemoryProfile(mem.channelScope(relay, relayOnlyCh.id)).content, "## 运维规范\n- 凌晨变更");
});

test("V2 client degrades gracefully when connected to a V1-only relay (404 on /v2/catalog)", async (t) => {
  const relay = users.createUser({ name: "v1only-relay", password: "password-1" }).id;
  const client = users.createUser({ name: "v1only-client", password: "password-2" }).id;
  const url = "https://v1only.example.test";

  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    const sub = target.slice((url + "/api/services/").length);
    const body = JSON.parse(String(init.body));
    if (sub === "link/v1/pair") return Response.json(links.redeemLinkInvite(body.code, body.device, body.name));
    const headers = new Headers(init.headers);
    const peer = links.authenticatePeer(headers.get("authorization")!.slice(7), "memory-sync")!;
    if (sub === "memory-sync/v1/pull") return Response.json(servePull(peer, body.cursor));
    if (sub === "memory-sync/v1/push") {
      servePush(peer, body.changes);
      return Response.json({ ok: true });
    }
    return Response.json({ error: "服务接口不存在" }, { status: 404 });
  });

  enableRelay(relay);
  mem.addMemoryItem(relay, "v1 personal memory", "user");
  const link = await links.createOutboundLink(client, { url, code: links.issueLinkInvite(relay).code });
  connectLink(client, link.id);
  await syncNow(client);

  assert.equal(mem.readMemory(client).items[0]?.text, "v1 personal memory");
  assert.equal(status(client).error, null);
  assert.equal(status(client).v2Supported, false);
});
