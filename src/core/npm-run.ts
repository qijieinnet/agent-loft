import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** npm 和 node 放在一起（官方安装包、Homebrew、fnm、nvm 都是），用同一套，装到同一个地方 */
export function npmBin(): string {
  const beside = path.join(path.dirname(process.execPath), process.platform === "win32" ? "npm.cmd" : "npm");
  return fs.existsSync(beside) ? beside : "npm";
}

export function npmEnv(): NodeJS.ProcessEnv {
  // 系统服务下 PATH 很短：npm 是个 node 脚本，得让它找得到 node
  return { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}` };
}

export function run(cmd: string, args: string[], timeoutMs: number, env = npmEnv()): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    let out = "";
    const npmCli = path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    if (process.platform === "win32" && cmd === npmBin() && fs.existsSync(npmCli)) {
      args = [npmCli, ...args];
      cmd = process.execPath;
    }
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", (d) => (out = (out + d).slice(-8000)));
    child.stderr.on("data", (d) => (out = (out + d).slice(-8000)));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, out: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: timedOut ? `操作超时（${timeoutMs / 1000} 秒）。${out.trim()}` : out.trim() });
    });
  });
}
