import assert from "node:assert/strict";
import test from "node:test";
import { mergeShellDirectories, normalizeDirectoryPayload, resolveLocalMatch, transposeDirectory } from "../src/directory-sync.js";

test("normalizeDirectoryPayload：清洗非法条目并按 ID 与 URL 去重", () => {
  const dir = normalizeDirectoryPayload({
    self: { id: "home", name: "Singapore", icon: "🇸🇬", instanceId: "inst_sg" },
    list: [
      { id: "mb1", name: "MacBook", icon: "💻", url: "https://mac.fewero.com/" },
      { id: "home", name: "非法保留id", url: "https://bad1.example.com" },
      { id: "all", name: "非法保留all", url: "https://bad2.example.com" },
      { id: "dup_url", name: "重复地址", url: "https://mac.fewero.com" },
      { id: "nas1", name: "NAS", icon: "🗄️", url: "https://nas.fewero.com" },
    ],
  });
  assert.deepEqual(dir, {
    self: { id: "home", name: "Singapore", icon: "🇸🇬", instanceId: "inst_sg" },
    list: [
      { id: "mb1", name: "MacBook", icon: "💻", url: "https://mac.fewero.com" },
      { id: "nas1", name: "NAS", icon: "🗄️", url: "https://nas.fewero.com" },
    ],
  });
});

test("resolveLocalMatch：优先级 手动指定 > 进程探针 > instanceId > URL", () => {
  const directory = {
    list: [
      { id: "mb1", url: "https://mac.fewero.com", instanceId: "id_mb" },
      { id: "mm1", url: "https://mini.fewero.com", instanceId: "id_mm" },
      { id: "loc1", url: "http://127.0.0.1:8800" },
    ],
  };
  assert.deepEqual(
    resolveLocalMatch({ directory, localServer: { url: "http://127.0.0.1:8800" }, localInstanceId: "id_mb", probedMatchId: "mm1", manualLocalMatchId: "mb1" }),
    { id: "mb1", source: "manual" },
  );
  assert.deepEqual(
    resolveLocalMatch({ directory, localServer: { url: "http://127.0.0.1:8800" }, localInstanceId: "id_mb", probedMatchId: "mm1", manualLocalMatchId: "__none__" }),
    { id: null, source: "none-manual" },
  );
  assert.deepEqual(
    resolveLocalMatch({ directory, localServer: { url: "http://127.0.0.1:8800" }, localInstanceId: "id_mb", probedMatchId: "mm1" }),
    { id: "mm1", source: "probe" },
  );
  assert.deepEqual(
    resolveLocalMatch({ directory, localServer: { url: "http://127.0.0.1:8800" }, localInstanceId: "id_mb" }),
    { id: "mb1", source: "instance" },
  );
  assert.deepEqual(
    resolveLocalMatch({ directory, localServer: { url: "http://127.0.0.1:8800" } }),
    { id: "loc1", source: "url" },
  );
  // 探针被 CF 网关挡住时，对非通用名称且唯一的同名本机项兜底匹配；通用名「本机」不误匹配
  const namedDir = {
    list: [
      { id: "mb1", name: "Macbook", url: "https://mac.fewero.com" },
      { id: "nas1", name: "NAS", url: "https://nas.fewero.com" },
    ],
  };
  assert.deepEqual(
    resolveLocalMatch({ directory: namedDir, localServer: { name: "MacBook", url: "http://127.0.0.1:8800" } }),
    { id: "mb1", source: "name" },
  );
  assert.deepEqual(
    resolveLocalMatch({ directory: { list: [{ id: "x1", name: "本机", url: "https://x.fewero.com" }] }, localServer: { name: "本机", url: "http://127.0.0.1:8800" } }),
    { id: null, source: null },
  );
});

test("transposeDirectory：本机做 home，中心服与其余 N-1 台转置为远端列表并剔除本机公网条目", () => {
  const localServer = { id: "s_local", name: "本机", icon: "💻", url: "http://127.0.0.1:8800" };
  const hubServer = { id: "s_sg", name: "SG", icon: "🌏", url: "https://agents.fewero.com" };
  const directory = {
    self: { id: "home", name: "Singapore", icon: "🇸🇬" },
    list: [
      { id: "mb1", name: "MacBook Pro", icon: "🍎", url: "https://mac.fewero.com" },
      { id: "nas1", name: "NAS", icon: "🗄️", url: "https://nas.fewero.com" },
      { id: "mm1", name: "Mac mini", icon: "🖥️", url: "https://mini.fewero.com" },
    ],
  };

  const transposed = transposeDirectory({ localServer, hubServer, directory, localMatchId: "mb1" });
  assert.deepEqual(transposed, {
    self: { id: "home", name: "MacBook Pro", icon: "🍎" },
    list: [
      { id: "hub_s_sg", name: "Singapore", icon: "🇸🇬", url: "https://agents.fewero.com" },
      { id: "nas1", name: "NAS", icon: "🗄️", url: "https://nas.fewero.com" },
      { id: "mm1", name: "Mac mini", icon: "🖥️", url: "https://mini.fewero.com" },
    ],
  });
});

test("transposeDirectory：首次尚无目录缓存时仍保留中心服，便于用户直接点进去完成登录", () => {
  const transposed = transposeDirectory({
    localServer: { id: "s_local", name: "MacBook", icon: "💻", url: "http://127.0.0.1:8800" },
    hubServer: { id: "s_sg", name: "Singapore", icon: "🇸🇬", url: "https://agents.fewero.com" },
    directory: null,
    localMatchId: null,
  });
  assert.deepEqual(transposed, {
    self: { id: "home", name: "MacBook", icon: "💻" },
    list: [{ id: "hub_s_sg", name: "Singapore", icon: "🇸🇬", url: "https://agents.fewero.com" }],
  });
});

test("mergeShellDirectories：同步目录优先，保留本机额外自配的不冲突远端", () => {
  const synced = {
    self: { id: "home", name: "MacBook", icon: "💻" },
    list: [
      { id: "hub_sg", name: "Singapore", icon: "🇸🇬", url: "https://agents.fewero.com" },
      { id: "nas1", name: "NAS", icon: "🗄️", url: "https://nas.fewero.com" },
    ],
  };
  const base = {
    self: { id: "home", name: "本机", icon: "" },
    list: [
      { id: "dup", name: "重复新加坡", icon: "", url: "https://agents.fewero.com" },
      { id: "lab1", name: "内网测试机", icon: "🧪", url: "http://192.168.1.99:8800" },
    ],
  };
  const merged = mergeShellDirectories(synced, base);
  assert.equal(merged.self.name, "MacBook");
  assert.deepEqual(merged.list.map((s) => s.url), [
    "https://agents.fewero.com",
    "https://nas.fewero.com",
    "http://192.168.1.99:8800",
  ]);
});
