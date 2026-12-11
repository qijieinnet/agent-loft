import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const devBundle = fileURLToPath(new URL("../windows-server-bundle", import.meta.url));
const bundle = process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, "windows-server", "node-version"))
  ? path.join(process.resourcesPath, "windows-server") : devBundle;
const helpers = bundle === devBundle ? fileURLToPath(new URL("../../bin/", import.meta.url)) : path.join(bundle, "bin");
const { powershell, encoded, psLiteral, taskInstalled, startTask, unregisterTask } = await import(pathToFileURL(path.join(helpers, "windows-task.mjs")));
const { controlHost } = await import(pathToFileURL(path.join(helpers, "windows-host.mjs")));

export { taskInstalled };

function run(file, args, opts = {}) {
  return new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, maxBuffer: 4 << 20, ...opts }, (err, stdout, stderr) => {
    if (err) reject(new Error((stderr || stdout || err.message).trim().slice(-1600)));
    else resolve();
  }));
}

export async function install(home) {
  if (taskInstalled(home)) { startTask(home); return; }
  const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData/Local"), "AgentLoftServer");
  const version = (await fs.promises.readFile(path.join(bundle, "node-version"), "utf8")).trim();
  if (!/^v[\d.]+-(x64|arm64)$/.test(version)) throw new Error("安装包中的 Node.js 版本无效");
  const runtime = path.join(base, version);
  await fs.promises.mkdir(base, { recursive: true });
  if (!fs.existsSync(runtime)) {
    const tmp = await fs.promises.mkdtemp(path.join(base, "runtime-"));
    try {
      await fs.promises.cp(path.join(bundle, "runtime"), tmp, { recursive: true });
      try { await fs.promises.rename(tmp, runtime); }
      catch (err) { if (!fs.existsSync(runtime)) throw err; }
    } finally { await fs.promises.rm(tmp, { force: true, recursive: true }); }
  }
  const node = path.join(runtime, "node.exe");
  const prefix = path.join(base, "packages");
  const entry = path.join(prefix, "node_modules/agent-loft/bin/cli.js");
  const env = { ...process.env, AGENT_LOFT_HOME: home };
  // npm lifecycle hooks use node from PATH even when npm itself is called by absolute path.
  const key = Object.keys(env).find(k => k.toUpperCase() === "PATH") || "Path";
  env[key] = runtime + path.delimiter + (env[key] || "");
  if (!fs.existsSync(path.join(path.dirname(entry), "windows-service.mjs"))) {
    await run(node, [path.join(runtime, "node_modules/npm/bin/npm-cli.js"), "install", "--global", "--prefix", prefix,
      "--no-audit", "--no-fund", path.join(bundle, "agent-loft.tgz")], { env, timeout: 12 * 60_000 });
  }
  await run(node, [entry, "service", "install"], { env });
}

export async function restart(home) {
  if (!await controlHost(home, "restart")) startTask(home);
}
export const stop = home => controlHost(home, "stop");
export async function uninstall(home) {
  await stop(home);
  await unregisterTask(home);
}

export function login(agent, sdkClaude, home) {
  let script;
  if (agent === "codex") {
    script = "$cli = Get-Command codex.exe,codex.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if (!$cli) { throw 'Codex is not installed' }; & $cli.Source login";
  } else if (agent === "claude") {
    const bundled = sdkClaude && path.isAbsolute(sdkClaude) && path.basename(sdkClaude).toLowerCase() === "claude.exe" && fs.existsSync(sdkClaude);
    script = bundled ? "& " + psLiteral(sdkClaude) : "& claude";
  } else throw new Error("不支持的登录方式");
  const env = { ...process.env };
  if (fs.existsSync(path.join(bundle, "node-version"))) {
    const runtime = path.join(process.env.LOCALAPPDATA, "AgentLoftServer", fs.readFileSync(path.join(bundle, "node-version"), "utf8").trim());
    const key = Object.keys(env).find(k => k.toUpperCase() === "PATH") || "Path";
    env[key] = [runtime, path.join(process.env.APPDATA, "npm"), env[key]].join(path.delimiter);
  }
  if (agent === "codex" && fs.existsSync(path.join(home, "config.json"))) {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")).agents?.codex;
    if (cfg?.home) env.CODEX_HOME = cfg.home.replace(/^~(?=[\\/])/, os.homedir());
  }
  const child = spawn(powershell, ["-NoProfile", "-NoExit", "-EncodedCommand", encoded(script)], { detached: true, stdio: "ignore", env });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}
