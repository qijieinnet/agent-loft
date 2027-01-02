import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agentEnvironment } from "../../core/agent-env.js";
import { loadNodePty } from "../../core/pty.js";
import type { QuotaInfo } from "../../core/types.js";

const execFileAsync = promisify(execFile);

const names: Record<string, [string, string]> = {
  "gemini-5h": ["Gemini · 5 小时", "G 5h"],
  "gemini-weekly": ["Gemini · 每周", "G 7d"],
  "3p-5h": ["第三方模型 · 5 小时", "3P 5h"],
  "3p-weekly": ["第三方模型 · 每周", "3P 7d"],
};

type Bucket = {
  id?: string;
  name?: string;
  remaining_fraction?: number;
  remaining_amount?: number;
  disabled?: boolean;
  reset_time?: string;
  reset_in_seconds?: number;
};

type UsageJson = {
  status?: string;
  quota?: Record<string, Bucket>;
  plan_tier?: string;
  command?: {
    name?: string;
    data?: {
      plan_tier?: string;
      quota?: Record<string, Bucket>;
      groups?: { name?: string; buckets?: Bucket[] }[];
    };
  };
};

export function parseQuota(data: { quota?: Record<string, Bucket>; plan_tier?: string }, now = Date.now()): QuotaInfo | null {
  const buckets = data.quota ?? {};
  const windows: QuotaInfo["windows"] = [];
  const balances: string[] = [];
  for (const id of new Set([...Object.keys(names), ...Object.keys(buckets)])) {
    const bucket = buckets[id];
    if (!bucket || bucket.disabled) continue;
    const [label, short] = Object.hasOwn(names, id) ? names[id]! : [bucket.name || id, id];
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

function decodeJson(raw: string): UsageJson | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? (parsed as UsageJson) : null;
  } catch {
    // 兼容 CLI 在 JSON 前输出诊断行的情况：从末尾找完整 JSON 行
    for (const line of trimmed.split(/\r?\n/).reverse()) {
      const s = line.trim();
      if (!s.startsWith("{") || !s.endsWith("}")) continue;
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === "object") return parsed as UsageJson;
      } catch {
        // 继续尝试上一行
      }
    }
    return null;
  }
}

export function parseUsageOutput(raw: string, now = Date.now()): QuotaInfo | null {
  const parsed = decodeJson(raw);
  if (!parsed) return null;
  if (parsed.quota) return parseQuota(parsed, now);
  const data = parsed.command?.data;
  if (!data) return null;
  if (data.quota) return parseQuota({ quota: data.quota, plan_tier: data.plan_tier ?? parsed.plan_tier }, now);
  const buckets: Record<string, Bucket> = {};
  for (const group of data.groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      const id = bucket.id?.trim();
      if (!id) continue;
      buckets[id] = bucket;
    }
  }
  return parseQuota({ quota: buckets, plan_tier: data.plan_tier ?? parsed.plan_tier }, now);
}

function isUnsupportedUsageCli(err: unknown): boolean {
  const e = err as { stderr?: string; stdout?: string; message?: string };
  const text = `${e?.stderr ?? ""}\n${e?.stdout ?? ""}\n${e?.message ?? ""}`;
  return /unknown (?:command|subcommand)|flags? provided but not defined|unrecognized (?:option|flag|command)|not a valid command/i.test(text);
}

async function probeQuotaUsage(command: string): Promise<QuotaInfo | null> {
  const nullLog = process.platform === "win32" ? "NUL" : "/dev/null";
  const { stdout } = await execFileAsync(command, ["--log-file", nullLog, "usage", "--json"], {
    env: agentEnvironment(),
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return parseUsageOutput(stdout);
}

async function probeQuotaPty(command: string): Promise<QuotaInfo | null> {
  const { pty, error } = loadNodePty();
  if (!pty) throw new Error(error);
  const dir = await mkdtemp(path.join(os.tmpdir(), "loft-agy-quota-"));
  const result = path.join(dir, "quota.json");
  let term: import("node-pty").IPty | undefined;
  let exited = false;
  let resolveExit: (() => void) | undefined;
  const exitDone = new Promise<void>(resolve => { resolveExit = resolve; });
  try {
    const hook = process.platform === "win32" ? '"%LOFT_QUOTA_NODE%" "%LOFT_QUOTA_HOOK%"' : '"$LOFT_QUOTA_NODE" "$LOFT_QUOTA_HOOK"';
    const settings = { statusLine: { enabled: true, type: "command", command: hook } };
    term = pty.spawn(command, ["--sandbox", "--settings", JSON.stringify(settings)], {
      cwd: dir, cols: 132, rows: 42, name: "xterm-256color",
      env: { ...agentEnvironment(), TERM: "xterm-256color", LOFT_QUOTA_NODE: process.execPath,
        LOFT_QUOTA_HOOK: fileURLToPath(new URL("./quota-hook.cjs", import.meta.url)), LOFT_QUOTA_RESULT: result },
    });
    term.onExit(() => {
      exited = true;
      resolveExit?.();
    });
    term.onData(chunk => {
      if (chunk.includes("\x1b[6n")) term?.write("\x1b[1;1R");
      if (chunk.includes("\x1b]11;?")) term?.write("\x1b]11;rgb:0000/0000/0000\x1b\\");
    });
    const deadline = Date.now() + 15_000;
    while (!existsSync(result) && !exited && Date.now() < deadline) await delay(150);
    if (!existsSync(result)) throw new Error(exited ? "AGY 在返回订阅额度前已退出" : "等待 AGY 订阅额度超时");
    return parseQuota(JSON.parse(await readFile(result, "utf8")));
  } finally {
    try {
      if (!exited && term) {
        term.kill();
        // 等待 PTY 子进程退出再删临时目录，避免状态栏重绘触发 quota-hook 报 ENOENT
        await Promise.race([exitDone, delay(2_000)]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export async function probeQuota(command: string): Promise<QuotaInfo | null> {
  try {
    return await probeQuotaUsage(command);
  } catch (err) {
    if (isUnsupportedUsageCli(err)) return probeQuotaPty(command);
    throw err;
  }
}
