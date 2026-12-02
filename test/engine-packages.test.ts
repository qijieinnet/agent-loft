import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

test("独立 SDK 安装、更新、验证失败和回退，保留运行中版本与会话 ID", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loft-sdk-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL("../", import.meta.url));
  // 独立的发布目录没有开发 SDK，不让测试误用仓库的 devDependencies。
  for (const file of ["src/home.ts", "src/core/npm-run.ts", "src/core/upgrade-releases.ts",
    "src/agents/engine-migration.ts", "src/agents/engine-packages.ts", "bin/verify-engine.mjs", "package.json"]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(repo, file), path.join(root, file));
  }
  const oldHome = process.env.AGENT_LOFT_HOME;
  process.env.AGENT_LOFT_HOME = path.join(root, "instance");
  t.after(() => {
    if (oldHome) process.env.AGENT_LOFT_HOME = oldHome;
    else delete process.env.AGENT_LOFT_HOME;
  });
  type Packages = typeof import("../src/agents/engine-packages.js");
  const file = pathToFileURL(path.join(root, "src/agents/engine-packages.ts")).href;
  const manager: Packages = await import(file);
  for (const id of manager.engineIds) assert.equal(manager.packageStatus(id).current, undefined);
  const name = "@tencent-ai/agent-sdk";
  function prepare(version: string, valid = true) {
    return (prefix: string) => {
      const dir = path.join(prefix, "node_modules", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, type: "module", main: "index.js" }));
      fs.writeFileSync(path.join(dir, "index.js"), valid ? [
        "export function query() {}", "export function unstable_v2_createSession() {}",
        "export function unstable_v2_authenticate() {}", "export function unstable_v2_logout() {}",
        "export function unstable_v2_resumeSession(id) { return id }",
      ].join("\n") : "");
    };
  }
  await manager.stagePackage("workbuddy", "0.3.301", prepare("0.3.301"));
  assert.equal(manager.packageStatus("workbuddy").current, "0.3.301");
  await manager.stagePackage("workbuddy", "0.3.302", prepare("0.3.302"));
  assert.equal(manager.packageStatus("workbuddy").restart, true);
  assert.equal(manager.packageStatus("workbuddy").current, "0.3.301");
  const restarted: Packages = await import(file + "?next-process");
  assert.equal(restarted.packageStatus("workbuddy").current, "0.3.302");
  await restarted.verifySelectedPackage("workbuddy");
  await restarted.verifySelectedPackage("claude");
  const sdk = await restarted.importSdk<{ unstable_v2_resumeSession(id: string): string }>("workbuddy");
  assert.equal(sdk.unstable_v2_resumeSession("existing-session"), "existing-session");
  await assert.rejects(restarted.stagePackage("workbuddy", "0.3.303", prepare("0.3.303", false)), /验证失败/);
  await assert.rejects(restarted.stagePackage("workbuddy", "0.4.0", prepare("0.4.0")), /不兼容/);
  assert.equal(restarted.packageStatus("workbuddy").selected, "0.3.302");
  await restarted.rollbackPackage("workbuddy");
  assert.equal(restarted.packageStatus("workbuddy").selected, "0.3.301");
  assert.equal(restarted.packageStatus("workbuddy").current, "0.3.302");
  assert.equal(restarted.packageStatus("claude").current, undefined);
});
