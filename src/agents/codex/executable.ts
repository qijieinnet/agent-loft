// Resolve npm's Windows shim to its native app-server without invoking a shell.
// Both vendor layouts have shipped in the official @openai/codex package.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

export function codexExecutable(command: string): { file: string; npmPrefix?: string } {
  if (process.platform !== "win32") return { file: command };
  const candidates = /[\\/]/.test(command) ? [command] : (process.env.PATH || "").split(path.delimiter)
    .filter(Boolean).map(dir => path.join(dir.replace(/^"|"$/g, ""), command));
  const target = (process.arch === "arm64" ? "aarch64" : "x86_64") + "-pc-windows-msvc";
  for (const candidate of candidates) {
    const exe = /\.exe$/i.test(candidate) ? candidate : candidate + ".exe";
    if (fs.existsSync(exe)) return { file: exe };
    const shim = /\.cmd$/i.test(candidate) ? candidate : candidate + ".cmd";
    if (path.basename(shim).toLowerCase() !== "codex.cmd" || !fs.existsSync(shim)) continue;
    const prefix = path.dirname(shim);
    const pkg = path.join(prefix, "node_modules/@openai/codex");
    let vendor = path.join(pkg, "vendor");
    try {
      const manifest = createRequire(path.join(pkg, "package.json")).resolve(`@openai/codex-win32-${process.arch}/package.json`);
      vendor = path.join(path.dirname(manifest), "vendor");
    } catch { /* older packages bundle vendor directly */ }
    for (const sub of ["bin", "codex"]) {
      const file = path.join(vendor, target, sub, "codex.exe");
      if (fs.existsSync(file)) return { file, npmPrefix: prefix };
    }
  }
  return { file: command };
}
