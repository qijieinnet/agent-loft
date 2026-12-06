// 命令行：agent-loft bot <list|run|status>
// 通过本机回环自动化接口（<dataDir>/automation/{url,token}）驱动已授权的 Bot，提供标准化退出码：
//   0 = 完成 / 已入队
//   1 = 执行失败 / 被拒绝 / 未知错误
//   2 = 参数错误或 Bot 重名
//   3 = Bot 正在等待人工审批或提问
//   4 = 等待超时（后台仍继续执行，可随后用 status 查询）
//   5 = 自动化服务未启动 / 未找到该 Bot
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "../home.js";

const USAGE = `用法：
  agent-loft bot list [--json]
  agent-loft bot run <Bot名或ID> <任务内容|-> [--wait] [--timeout 5m] [--id <幂等键>] [--json]
  agent-loft bot status <Bot名或ID> <runId> [--json]

退出码：
  0 完成（或未加 --wait 时已入队）
  1 失败 / 出错 / 被拒绝
  2 参数错误或存在重名 Bot
  3 正在等待人工审批或提问
  4 等待超时（Bot 仍在后台继续运行）
  5 自动化服务未运行，或未找到开启本机脚本的 Bot
`;

function automationDir(): string {
  return process.env.AGENT_LOFT_AUTOMATION_DIR?.trim() || path.join(dataDir, "automation");
}

function parseDurationMs(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i.exec(raw.trim());
  if (!m) return null;
  const val = Number(m[1]);
  const unit = (m[2] ?? "s").toLowerCase();
  if (!Number.isFinite(val) || val <= 0) return null;
  if (unit === "ms") return Math.round(val);
  if (unit === "s") return Math.round(val * 1000);
  if (unit === "m") return Math.round(val * 60_000);
  if (unit === "h") return Math.round(val * 3600_000);
  return null;
}

function readAuth(): { url: string; token: string } | null {
  const dir = automationDir();
  try {
    const url = fs.readFileSync(path.join(dir, "url"), "utf8").trim();
    const token = fs.readFileSync(path.join(dir, "token"), "utf8").trim();
    if (!url || !token) return null;
    return { url, token };
  } catch {
    return null;
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function out(jsonMode: boolean, payload: unknown, text: string, code: number): never {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else if (text) {
    (code === 0 ? process.stdout : process.stderr).write(`${text.endsWith("\n") ? text : `${text}\n`}`);
  }
  process.exit(code);
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0];
  const jsonMode = args.includes("--json");

  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const auth = readAuth();
  if (!auth) {
    out(
      jsonMode,
      { ok: false, exitCode: 5, error: "未检测到正在运行的 Bot 自动化服务（请先启动 agent-loft 并在 Bot 概览开启「允许本机脚本调用」）" },
      "未检测到正在运行的 Bot 自动化服务（请先启动 agent-loft 并在 Bot 概览开启「允许本机脚本调用」）。",
      5,
    );
  }

  const reqJson = async (method: string, route: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> => {
    let resp: Response;
    try {
      resp = await fetch(`${auth.url}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${auth.token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      out(
        jsonMode,
        { ok: false, exitCode: 5, error: `无法连接本机自动化服务：${err instanceof Error ? err.message : String(err)}` },
        `无法连接本机自动化服务：${err instanceof Error ? err.message : String(err)}`,
        5,
      );
    }
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: resp.status, data };
  };

  if (sub === "list") {
    const { status, data } = await reqJson("GET", "/v1/bots");
    if (status >= 400) {
      out(jsonMode, { ok: false, exitCode: 1, ...data }, String(data.error ?? "获取列表失败"), 1);
    }
    const bots = Array.isArray(data.bots) ? (data.bots as Array<{ id: string; name: string; runsPerHour: number }>) : [];
    const lines = bots.length
      ? bots.map((b) => `${b.id}\t${b.name}\t(限流 ${b.runsPerHour}/h)`).join("\n")
      : "暂无开启本机脚本自动化的 Bot。";
    out(jsonMode, { ok: true, bots }, lines, 0);
  }

  if (sub === "status") {
    const pos = args.slice(1).filter((a) => !a.startsWith("-"));
    if (pos.length < 2) {
      out(jsonMode, { ok: false, exitCode: 2, error: "用法：agent-loft bot status <Bot> <runId>" }, USAGE, 2);
    }
    const [botRef, runId] = pos;
    const { status, data } = await reqJson("GET", `/v1/bots/${encodeURIComponent(botRef!)}/runs/${encodeURIComponent(runId!)}`);
    if (status === 404) out(jsonMode, { ok: false, exitCode: data.code === "not_found" ? 5 : 1, ...data }, String(data.error ?? "未找到"), data.code === "not_found" ? 5 : 1);
    if (status === 409) out(jsonMode, { ok: false, exitCode: 2, ...data }, String(data.error ?? "Bot 重名"), 2);
    if (data.status === "waiting_human") {
      const p = data.pendingInteraction as { title?: string } | undefined;
      out(jsonMode, { ok: false, exitCode: 3, ...data }, `等待人工处理：${p?.title ?? "待确认"}`, 3);
    }
    if (data.status === "error") {
      out(jsonMode, { ok: false, exitCode: 1, ...data }, String(data.error ?? "执行失败"), 1);
    }
    out(jsonMode, { ok: true, ...data }, String(data.reply ?? `状态：${data.status}`), 0);
  }

  if (sub === "run") {
    let wait = false;
    let timeoutMs = 30 * 60_000;
    let idempotencyKey: string | undefined;
    const pos: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--wait") {
        wait = true;
      } else if (a === "--json") {
        // 已处理
      } else if (a === "--timeout") {
        const next = args[++i];
        const parsed = next ? parseDurationMs(next) : null;
        if (!parsed) out(jsonMode, { ok: false, exitCode: 2, error: `无效超时参数：${next ?? ""}` }, `无效超时参数：${next ?? ""}`, 2);
        timeoutMs = parsed;
      } else if (a === "--id") {
        const next = args[++i];
        if (!next) out(jsonMode, { ok: false, exitCode: 2, error: "缺少 --id 参数值" }, "缺少 --id 参数值", 2);
        idempotencyKey = next;
      } else {
        pos.push(a);
      }
    }
    if (pos.length < 2) {
      out(jsonMode, { ok: false, exitCode: 2, error: "用法：agent-loft bot run <Bot> <任务内容|-> [--wait]" }, USAGE, 2);
    }
    const botRef = pos[0]!;
    const rawPrompt = pos.slice(1).join(" ");
    const prompt = rawPrompt === "-" ? (await readStdin()).trim() : rawPrompt.trim();
    if (!prompt) {
      out(jsonMode, { ok: false, exitCode: 2, error: "任务内容不能为空" }, "任务内容不能为空", 2);
    }

    const { status, data } = await reqJson("POST", `/v1/bots/${encodeURIComponent(botRef)}/run`, {
      prompt,
      wait,
      timeoutMs,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    if (status === 404) out(jsonMode, { ok: false, exitCode: 5, ...data }, String(data.error ?? "未找到 Bot"), 5);
    if (status === 409) out(jsonMode, { ok: false, exitCode: 2, ...data }, String(data.error ?? "存在重名 Bot"), 2);
    if (status >= 400) out(jsonMode, { ok: false, exitCode: 1, ...data }, String(data.error ?? "执行失败"), 1);

    if (data.timedOut) {
      out(jsonMode, { ok: false, exitCode: 4, ...data }, `等待超时（runId=${data.runId}），Bot 仍在后台继续运行。`, 4);
    }
    if (data.status === "waiting_human") {
      const p = data.pendingInteraction as { id?: string; title?: string } | undefined;
      out(jsonMode, { ok: false, exitCode: 3, ...data }, `等待人工处理（${p?.id ?? ""}）：${p?.title ?? "待审批/提问"}`, 3);
    }
    if (data.status === "error") {
      out(jsonMode, { ok: false, exitCode: 1, ...data }, String(data.error ?? "执行失败"), 1);
    }
    if (!wait) {
      out(jsonMode, { ok: true, ...data }, `已入队：runId=${data.runId}（Bot：${data.botName}）`, 0);
    }
    out(jsonMode, { ok: true, ...data }, String(data.reply ?? ""), 0);
  }

  out(jsonMode, { ok: false, exitCode: 2, error: `未知子命令：${sub}` }, `未知子命令：${sub}\n\n${USAGE}`, 2);
}

await runCli();
