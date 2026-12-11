// Run on a disposable, elevated Windows runner. The local account never signs
// in interactively. Only the human credential prompt is replaced in this test.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { powershell, encoded, systemModules, psLiteral as q, registrationScript, removalScript, taskName } from "../bin/windows-task.mjs";
import { controlHost } from "../bin/windows-host.mjs";

if (process.platform !== "win32") throw new Error("Requires Windows");
function ps(script, input) {
  return execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-EncodedCommand",
    encoded(systemModules + "$ErrorActionPreference='Stop'\n" + script)], { encoding: "utf8", input, windowsHide: true }).trim();
}
const user = "LoftCI" + randomUUID().slice(0, 8);
const password = randomUUID() + "aB!";
const dir = fs.mkdtempSync(path.join(process.env.ProgramData, "AgentLoftCI-"));
const home = path.join(dir, "测试 data");
const node = process.execPath;
const entry = path.resolve(process.argv[2]);
const host = path.join(path.dirname(entry), "windows-host.mjs");
const listener = net.createServer();
await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const name = taskName(home);
const pw = '$secret = ConvertTo-SecureString ([Console]::In.ReadToEnd()) -AsPlainText -Force';
let created = false;
let registered = false;
try {
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ web: { port }, workspaceRoot: home, agents: { codex: { enabled: false }, claude: { enabled: false } } }));
  const sid = ps(pw + "\n(New-LocalUser -Name " + q(user) + " -Password $secret).SID.Value", password);
  created = true;
  execFileSync("icacls.exe", [home, "/grant", "*" + sid + ":(OI)(CI)M"]);
  const creds = "function Get-Credential { param($UserName, $Message) [PSCredential]::new($UserName, $secret) }";
  ps([pw, creds, registrationScript({ home, node, host, entry, port, sid })].join("\n"), password);
  registered = true;
  const policy = ps(`$t = Get-ScheduledTask -TaskName ${q(name)}; @($t.Principal.LogonType,$t.Principal.RunLevel,$t.Triggers[0].CimClass.CimClassName,$t.Settings.ExecutionTimeLimit) -join ','`);
  assert.match(policy, /^Password,Limited,MSFT_TaskBootTrigger,PT0S$/);
  assert.equal(ps("Get-NetFirewallRule -Name " + q(name) + " | Select-Object -ExpandProperty Profile"), "Private");

  const lan = Object.values(os.networkInterfaces()).flat().find(a => a?.family === "IPv4" && !a.internal).address;
  const url = `http://${lan}:${port}`;
  async function waitForWeb() {
    for (let i = 0; i < 90; i++) {
      try {
        const r = await fetch(url + "/api/me", { signal: AbortSignal.timeout(1500) });
        if (r.ok) return await r.json();
      } catch { /* startup */ }
      await delay(1000);
    }
    throw new Error("Windows batch-logon server did not listen on the LAN interface");
  }
  assert.equal((await waitForWeb()).needsSetup, true);
  const token = fs.readFileSync(path.join(home, "data/web-setup-token"), "utf8").trim();
  const setup = await fetch(url + "/api/setup", { method: "POST", headers: { "Content-Type": "application/json", Origin: url },
    body: JSON.stringify({ token, password: randomUUID() }) });
  assert.equal(setup.ok, true, "initial Web setup returned " + setup.status);
  assert.equal(await controlHost(home, "restart"), true);
  assert.equal((await waitForWeb()).needsSetup, false);
  assert.equal(await controlHost(home, "stop"), true);
  const logs = fs.readFileSync(path.join(home, "logs/out.log"), "utf8");
  assert.match(logs, /正在收尾/);
  assert.doesNotMatch(fs.readFileSync(path.join(home, "logs/err.log"), "utf8"), /工具通道出错/);
  console.log("Boot trigger, noninteractive account, scoped firewall, LAN setup, graceful restart and stop passed.");
} catch (err) {
  for (const f of ["out.log","err.log"]) {
    const log = path.join(home, "logs", f);
    if (fs.existsSync(log)) console.error(fs.readFileSync(log, "utf8").split("\n").filter(line => !/设置码|setup.token|密码|password/i.test(line)).slice(-16).join("\n"));
  }
  throw err;
} finally {
  try { if (registered) ps(removalScript(home)); }
  finally {
    if (created) ps("Remove-LocalUser -Name " + q(user));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
  }
}
