// Bundle this checkout's server and Node/npm from the Windows build job.
// The desktop installer does not depend on a matching npm release or global Node.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("Build the Windows runtime on Windows");
const root = fileURLToPath(new URL("../../", import.meta.url));
const bundle = path.join(root, "desktop/windows-server-bundle");
const runtime = path.join(bundle, "runtime");
const node = path.dirname(process.execPath);
fs.mkdirSync(runtime, { recursive: true });
fs.copyFileSync(process.execPath, path.join(runtime, "node.exe"));
fs.cpSync(path.join(node, "node_modules/npm"), path.join(runtime, "node_modules/npm"), { recursive: true });
for (const name of ["npm.cmd", "npx.cmd", "LICENSE"]) {
  fs.copyFileSync(path.join(node, name), path.join(runtime, name));
}
const cli = path.join(node, "node_modules/npm/bin/npm-cli.js");
const [packed] = JSON.parse(execFileSync(process.execPath, [cli, "pack", "--json", "--pack-destination", bundle], { cwd: root, encoding: "utf8", maxBuffer: 32 << 20 }));
fs.renameSync(path.join(bundle, packed.filename), path.join(bundle, "agent-loft.tgz"));
fs.writeFileSync(path.join(bundle, "node-version"), process.version + "-" + process.arch);
