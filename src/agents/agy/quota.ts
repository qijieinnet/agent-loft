import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { agentEnvironment } from "../../core/agent-env.js";
import type { QuotaInfo } from "../../core/types.js";

const names: Record<string, [string, string]> = {
  "gemini-5h": ["Gemini · 5 小时", "G 5h"],
  "gemini-weekly": ["Gemini · 每周", "G 7d"],
  "3p-5h": ["第三方模型 · 5 小时", "3P 5h"],
  "3p-weekly": ["第三方模型 · 每周", "3P 7d"],
};

type Bucket = { remaining_fraction?: number; remaining_amount?: number; disabled?: boolean; reset_time?: string; reset_in_seconds?: number };

export function parseQuota(data: { quota?: Record<string, Bucket>; plan_tier?: string }, now = Date.now()): QuotaInfo | null {
  const buckets = data.quota ?? {};
  const windows: QuotaInfo["windows"] = [];
  const balances: string[] = [];
  for (const id of new Set([...Object.keys(names), ...Object.keys(buckets)])) {
    const bucket = buckets[id];
    if (!bucket || bucket.disabled) continue;
    const [label, short] = Object.hasOwn(names, id) ? names[id]! : [id, id];
    const remaining = bucket.remaining_fraction;
    if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) {
      if (Number.isFinite(bucket.remaining_amount)) balances.push(`${label} 剩余 ${bucket.remaining_amount}`);
      continue;
    }
    const reset = Date.parse(bucket.reset_time ?? "");
    const seconds = bucket.reset_in_seconds;
    const resetsAt = reset > 0 ? reset : seconds && seconds > 0 ? now + seconds * 1000 : undefined;
    windows.push({ id, label, short, percent: (1 - remaining) * 100, resetsAt });
  }
  return windows.length || balances.length ? { plan: data.plan_tier || undefined, windows, extra: balances.join(" · ") || undefined } : null;
}

export async function probeQuota(command: string): Promise<QuotaInfo | null> {
  const pty: typeof import("node-pty") = createRequire(import.meta.url)("node-pty");
  const dir = await mkdtemp(path.join(os.tmpdir(), "loft-agy-quota-"));
  const result = path.join(dir, "quota.json");
  let term: import("node-pty").IPty | undefined;
  let exited = false;
  try {
    const hook = process.platform === "win32" ? '"%LOFT_QUOTA_NODE%" "%LOFT_QUOTA_HOOK%"' : '"$LOFT_QUOTA_NODE" "$LOFT_QUOTA_HOOK"';
    const settings = { statusLine: { enabled: true, type: "command", command: hook } };
    term = pty.spawn(command, ["--sandbox", "--settings", JSON.stringify(settings)], {
      cwd: dir, cols: 132, rows: 42, name: "xterm-256color",
      env: { ...agentEnvironment(), TERM: "xterm-256color", LOFT_QUOTA_NODE: process.execPath,
        LOFT_QUOTA_HOOK: fileURLToPath(new URL("./quota-hook.cjs", import.meta.url)), LOFT_QUOTA_RESULT: result },
    });
    term.onExit(() => { exited = true; });
    term.onData(chunk => {
      if (chunk.includes("\x1b[6n")) term?.write("\x1b[1;1R");
      if (chunk.includes("\x1b]11;?")) term?.write("\x1b]11;rgb:0000/0000/0000\x1b\\");
    });
    const deadline = Date.now() + 15_000;
    while (!existsSync(result) && !exited && Date.now() < deadline) await delay(150);
    if (!existsSync(result)) throw new Error(exited ? "AGY 在返回订阅额度前已退出" : "等待 AGY 订阅额度超时");
    return parseQuota(JSON.parse(await readFile(result, "utf8")));
  } finally {
    try { if (!exited) term?.kill(); } finally { await rm(dir, { recursive: true, force: true }); }
  }
}
