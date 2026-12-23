import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("CLI update verifies the configured executable before and after installation", { skip: process.platform === "win32" }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loft-cli-update-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldHome = process.env.AGENT_LOFT_HOME;
  process.env.AGENT_LOFT_HOME = path.join(root, "instance");
  t.after(() => {
    if (oldHome === undefined) delete process.env.AGENT_LOFT_HOME;
    else process.env.AGENT_LOFT_HOME = oldHome;
  });
  const { config, saveConfig } = await import("../src/core/config.js");
  const { cliStatus, checkCliUpdate, beginCliUpdate, cliUpdating } = await import("../src/agents/cli-updates.js");
  const instance = path.join(root, "fixture");
  const link = path.join(root, "traecli");
  const version = path.join(root, "version");
  const calls = path.join(root, "calls");
  fs.writeFileSync(instance, `#!${process.execPath}
    const fs = require("node:fs");
    const args = process.argv.slice(2).join(" ");
    fs.appendFileSync(${JSON.stringify(calls)}, args + "\\n");
    if (args === "--version") console.log("TRAE v" + fs.readFileSync(${JSON.stringify(version)}, "utf8"));
    else if (args === "update --help") console.log("update check");
    else if (args === "update check") console.log("latest: v2.0.0");
    else if (args === "update --version 2.0.0") {
      if (!fs.existsSync(${JSON.stringify(path.join(root, "noop"))})) fs.writeFileSync(${JSON.stringify(version)}, "2.0.0");
    } else process.exit(1);
  `, { mode: 0o700 });
  fs.symlinkSync(instance, link);
  fs.writeFileSync(version, "1.9.0");
  // 首次加载创建配置文件也可能触发热更新，确保重读时仍指向测试程序。
  const fixture = structuredClone(config());
  fixture.agents.trae.path = link;
  saveConfig(fixture);
  const check = () => checkCliUpdate("trae");
  const install = () => new Promise<void>(resolve => beginCliUpdate("trae", "2.0.0", resolve));
  assert.equal(cliStatus("trae").updateAvailable, false);
  const [checked] = await Promise.all([check(), check()]);
  assert.equal(checked.error, undefined);
  assert.equal(checked.current, "1.9.0");
  assert.equal(checked.updateAvailable, true);
  assert.equal(fs.readFileSync(calls, "utf8"), "--version\nupdate --help\nupdate check\n");
  assert.throws(() => beginCliUpdate("trae", "9.0.0", () => {}), /重新检查/);

  fs.renameSync(instance, instance + "-new");
  fs.unlinkSync(link);
  fs.symlinkSync(instance + "-new", link);
  await install();
  assert.match(cliStatus("trae").error!, /路径或版本已变更/);
  await check();
  fs.writeFileSync(path.join(root, "noop"), "");
  await install();
  assert.match(cliStatus("trae").error!, /仍报告 1.9.0/);
  assert.equal(cliStatus("trae").restart, false);
  fs.unlinkSync(path.join(root, "noop"));
  const done = install();
  assert.equal(cliUpdating(), true);
  beginCliUpdate("trae", "2.0.0", () => assert.fail("duplicate job"));
  await done;
  assert.equal(cliUpdating(), false);
  assert.equal(cliStatus("trae").current, "2.0.0");
  assert.equal(cliStatus("trae").restart, true);
  assert.equal((await check()).updateAvailable, false);
  assert.throws(() => beginCliUpdate("trae", "2.0.0", () => {}), /重新检查/);
  config().agents.trae.path = path.join(root, "absent");
  assert.equal(cliStatus("trae").restart, false);
  assert.match((await check()).error!, /找不到/);
});
