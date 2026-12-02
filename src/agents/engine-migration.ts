// 第一次升级复用旧 npm 安装树。只复制这个引擎可到达的包，并保留 npm 原有的
// 嵌套目录和 peer 解析顺序；以后清理旧服务版本时不会破坏引擎。不会访问账号或会话文件。
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { home, writeJsonAtomic } from "../home.js";
import { readRelease, releaseRoot, releaseStore } from "../core/upgrade-releases.js";
import { engineIds, engineSpecs, packageVersion, projectRoot, prunePackages, sdkVersion, stagePackage, verifySelectedPackage, type PackageEngine } from "./engine-packages.js";

export function copyLegacyPackages(source: string, dest: string, id: PackageEngine) {
  const modules = path.join(source, "node_modules");
  const copied = new Set<string>();
  function copy(dir: string) {
    if (copied.has(dir)) return;
    copied.add(dir);
    const target = path.join(dest, "node_modules", path.relative(modules, dir));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(dir, target, { recursive: true, mode: fs.constants.COPYFILE_FICLONE,
      verbatimSymlinks: true, filter: file => path.basename(file) !== "node_modules" });
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const resolver = createRequire(path.join(dir, "package.json"));
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies })) {
      const found = resolver.resolve.paths(name)?.map(p => path.join(p, name))
        .find(p => p.startsWith(modules + path.sep) && fs.existsSync(path.join(p, "package.json")));
      if (found) copy(found);
      else if (!(name in (pkg.optionalDependencies ?? {})) && !pkg.peerDependenciesMeta?.[name]?.optional) {
        throw new Error("旧安装缺少依赖 " + name);
      }
    }
    // npm 的命令链接相对于包所在层级。只带上已经复制的包提供的命令。
    const bin = typeof pkg.bin === "string" ? { [path.basename(pkg.name)]: pkg.bin } : pkg.bin ?? {};
    const binDir = path.join(pkg.name.startsWith("@") ? path.dirname(path.dirname(dir)) : path.dirname(dir), ".bin");
    for (const name of Object.keys(bin)) {
      if (!name || name === "." || name === ".." || name !== path.basename(name)) continue;
      for (const ext of process.platform === "win32" ? ["", ".cmd", ".ps1"] : [""]) {
        const file = path.join(binDir, name + ext);
        if (!fs.existsSync(file)) continue;
        const to = path.join(dest, path.relative(source, file));
        fs.mkdirSync(path.dirname(to), { recursive: true });
        if (!fs.lstatSync(to, { throwIfNoEntry: false })) fs.cpSync(file, to, { verbatimSymlinks: true });
      }
    }
  }
  for (const name of engineSpecs[id].packages) copy(path.join(modules, name));
}

export async function migrateEnginePackages(enabled: (id: PackageEngine) => boolean, previouslyUsed: (id: PackageEngine) => boolean) {
  const marker = path.join(home, "engine-packages", "migrated.json");
  for (const id of engineIds) prunePackages(id);
  if (fs.existsSync(marker)) {
    if (process.env.AGENT_LOFT_UPGRADE_TRIAL) {
      for (const id of engineIds) if (enabled(id)) await verifySelectedPackage(id);
    }
    return;
  }
  const store = releaseStore(path.resolve(projectRoot));
  const active = readRelease(store, "active");
  const legacy = active ? releaseRoot(store, active) : path.dirname(store);
  for (const id of engineIds) {
    if (!enabled(id) || packageVersion(id)) continue;
    const version = legacy !== path.resolve(projectRoot) && sdkVersion(legacy, id);
    if (version) {
      // 旧服务还留在上一个 release slot，校验通过再允许候选服务报健康。
      await stagePackage(id, version, dest => copyLegacyPackages(legacy, dest, id));
    } else if (previouslyUsed(id)) {
      // 手动 npm -g 覆盖升级后旧 node_modules 可能已经消失，优先用 npm 缓存恢复。
      await stagePackage(id, engineSpecs[id].baseline);
    }
  }
  writeJsonAtomic(marker, { version: 1 });
}
