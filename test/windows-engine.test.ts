// The Windows job installs the official Codex npm shim under a temporary prefix.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("Windows Codex npm installation initializes its native app-server", {
  skip: process.platform !== "win32" || !process.env.LOFT_TEST_CODEX_PREFIX, timeout: 45_000,
}, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "Loft 原生 "));
  process.env.AGENT_LOFT_HOME = fixture;
  try {
    const shim = path.join(process.env.LOFT_TEST_CODEX_PREFIX!, "codex.cmd");
    const { codexExecutable } = await import("../src/agents/codex/executable.js");
    assert.equal(codexExecutable(shim).npmPrefix, path.dirname(shim));
    assert.equal(path.basename(codexExecutable(shim).file), "codex.exe");
    fs.writeFileSync(path.join(fixture, "config.json"), JSON.stringify({ agents: { codex: { path: shim, home: fixture } } }));
    const { appServer } = await import("../src/agents/codex/app-server.js");
    try { assert.ok(await appServer.start()); }
    finally { await appServer.stop(); }
    assert.equal(appServer.running, false);
    setTimeout(() => console.error("Windows test still has active resources:", process.getActiveResourcesInfo()), 8000).unref();
  } finally { fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});
