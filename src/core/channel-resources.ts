import fs from "node:fs";
import path from "node:path";

// Shared reads are compatible. Treat aliases and nested paths as one resource for writes.
export function resourceKey(raw: string): string {
  const key = raw.trim();
  if (!key || key.toLowerCase() === "none") return "";
  const workspace = /^(workspace|read):(.+)$/i.exec(key);
  if (!workspace) return key.startsWith("conv:") ? key : key.toLowerCase();
  const dir = path.resolve(workspace[2]!.trim());
  let canonical = dir;
  try { canonical = fs.realpathSync(dir); } catch { /* A new folder may not exist yet. */ }
  return workspace[1]!.toLowerCase() + ":" + canonical;
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function resourcesConflict(a: string, b: string): boolean {
  if (a.startsWith("read:") && b.startsWith("read:")) return false;
  if (a === b) return true;
  if (!/^(workspace|read):/.test(a) || !/^(workspace|read):/.test(b)) return false;
  const x = a.slice(a.indexOf(":") + 1);
  const y = b.slice(b.indexOf(":") + 1);
  return contains(x, y) || contains(y, x);
}

export function conflictKey(keys: string[], other: string[]): string | undefined {
  return keys.find(a => other.some(b => resourcesConflict(a, b)));
}
