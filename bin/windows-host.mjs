// The scheduled action stays alive across upgrades. Its control files inherit
// the owner's data-directory ACL. A fresh nonce prevents replay after reboot.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

function activeFile(home) { return path.join(home, "run", "windows-host.json"); }
function active(home) {
  try {
    const { id, pid } = JSON.parse(fs.readFileSync(activeFile(home), "utf8"));
    if (!/^[a-f\d-]{36}$/.test(id) || !Number.isSafeInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    return id;
  } catch { return null; }
}

export async function controlHost(home, action) {
  if (!["stop", "restart"].includes(action)) throw new Error("Unknown host action");
  const id = active(home);
  if (!id) return false;
  const file = path.join(home, "run", id + "." + action);
  fs.writeFileSync(file, "");
  try {
    for (let i = 0; i < 200; i++) {
      if (active(home) !== id || !fs.existsSync(file)) return true;
      await delay(100);
    }
    throw new Error("等待 Windows 服务端退出超时，请检查日志");
  } finally { fs.rmSync(file, { force: true }); }
}

async function supervise(home, entry) {
  const id = randomUUID();
  const dir = path.join(home, "run");
  const logs = path.join(home, "logs");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  const tmp = path.join(dir, id + ".tmp");
  fs.writeFileSync(tmp, JSON.stringify({ id, pid: process.pid }));
  fs.renameSync(tmp, activeFile(home));
  const stop = path.join(dir, id + ".stop");
  const restart = path.join(dir, id + ".restart");
  const env = { ...process.env, AGENT_LOFT_HOME: home, AGENT_LOFT_WINDOWS_TASK: "1" };
  // Windows environment names are case insensitive, JS object keys are not.
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === "PATH") || "Path";
  env[pathKey] = [path.dirname(process.execPath), path.join(process.env.APPDATA || home, "npm"), env[pathKey]].filter(Boolean).join(path.delimiter);
  if (process.platform === "win32" && !env.npm_config_prefix && process.env.APPDATA) env.npm_config_prefix = path.join(process.env.APPDATA, "npm");
  const out = fs.openSync(path.join(logs, "out.log"), "a");
  const err = fs.openSync(path.join(logs, "err.log"), "a");
  try {
    while (!fs.existsSync(stop)) {
      const child = fork(entry, ["start"], { env, cwd: home, execArgv: [], windowsHide: true, stdio: ["ignore", out, err, "ipc"] });
      let requested = 0;
      const timer = setInterval(() => {
        if (!fs.existsSync(stop) && !fs.existsSync(restart)) return;
        if (!requested) {
          requested = Date.now();
          if (child.connected) child.send({ type: "loft-shutdown" }, () => {});
        } else if (Date.now() - requested > 12000) child.kill("SIGKILL");
      }, 200);
      try {
        await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
      } finally { clearInterval(timer); }
      fs.rmSync(restart, { force: true });
      for (let i = 0; i < 25 && !fs.existsSync(stop); i++) await delay(200);
    }
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
    if (active(home) === id) fs.rmSync(activeFile(home), { force: true });
    fs.rmSync(stop, { force: true });
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await supervise(path.resolve(process.argv[2]), path.resolve(process.argv[3]));
}
