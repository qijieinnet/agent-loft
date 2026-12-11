// 在独立进程里验证候选 SDK。加载失败不会污染正在服务的进程及其模块缓存。
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const [, , root, engine] = process.argv;
const require = createRequire(import.meta.url);
async function check(name, methods) {
  const dir = path.resolve(root, "node_modules", name);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const entry = path.join(dir, pkg.main);
  const sdk = engine === "claude" ? require(entry) : await import(pathToFileURL(entry).href);
  for (const method of methods) if (typeof sdk[method] !== "function") throw new Error(name + " 缺少 " + method);
  return createRequire(entry);
}
if (engine === "claude") {
  const fromSdk = await check("@anthropic-ai/claude-agent-sdk", ["query", "listSessions", "getSessionMessages", "getSessionInfo", "forkSession"]);
  const musl = process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime;
  const pkg = "@anthropic-ai/claude-agent-sdk-" + process.platform + "-" + process.arch + (musl ? "-musl" : "");
  const cli = path.join(path.dirname(fromSdk.resolve(pkg + "/package.json")), process.platform === "win32" ? "claude.exe" : "claude");
  execFileSync(cli, ["--version"], { timeout: 20_000, stdio: "pipe" });
} else if (engine === "workbuddy") {
  await check("@tencent-ai/agent-sdk", ["query", "unstable_v2_createSession", "unstable_v2_resumeSession", "unstable_v2_authenticate", "unstable_v2_logout"]);
} else if (engine === "pi") {
  await check("@earendil-works/pi-coding-agent", ["ModelRuntime", "createAgentSession", "SessionManager", "DefaultResourceLoader", "SettingsManager"]);
  await check("@earendil-works/pi-ai", ["getSupportedThinkingLevels"]);
} else throw new Error("未知引擎");
