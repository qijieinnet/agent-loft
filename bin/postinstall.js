// 安装后兜底：node-pty@1.1.0 的 macOS 预编译包里 spawn-helper 缺少可执行权限（644），
// 装完后顺手补上 +x，兼容 sudo npm install -g 后服务以普通用户运行的场景。
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

if (process.platform !== "win32") {
  try {
    const req = createRequire(import.meta.url);
    const ptyRoot = path.dirname(req.resolve("node-pty/package.json"));
    const candidates = [
      path.join(ptyRoot, "build", "Release", "spawn-helper"),
      path.join(ptyRoot, "build", "Debug", "spawn-helper"),
    ];
    const prebuilds = path.join(ptyRoot, "prebuilds");
    if (fs.existsSync(prebuilds)) {
      for (const entry of fs.readdirSync(prebuilds)) {
        candidates.push(path.join(prebuilds, entry, "spawn-helper"));
      }
    }
    for (const helper of candidates) {
      if (!fs.existsSync(helper)) continue;
      const mode = fs.statSync(helper).mode & 0o777;
      if ((mode & 0o111) !== 0o111) fs.chmodSync(helper, mode | 0o111);
    }
  } catch {
    // node-pty 是可选依赖；没装或无权限时静默跳过，不能阻断 npm install
  }
}
