// Bot 本机脚本自动化回环接口（Local Scripts Automation API）：
//   - 仅当至少一个活跃 Bot 启用了 automation.enabled 时，才在 127.0.0.1 随机空闲端口拉起 HTTP 服务；
//   - 将 url / token / headers 写入 <dataDir>/automation/（目录 0700、文件 0600），每次启动轮换新令牌，关闭时清理；
//   - 安全防线：拒绝任何带 Origin 头或非 loopback Host 头的请求（防浏览器 CSRF 与 DNS Rebinding）；
//     按 Bot 滑动窗口限流（runsPerHour）；本机脚本不可自行开启 automation 或代批高危审批。
import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { dataDir } from "../home.js";
import { recordBotActivity } from "./bot-activity.js";
import { botEvents, botUnavailableReason, listAllActiveBots, type Bot } from "./bots.js";
import { hub, type EventEnvelope } from "./hub.js";
import { interactions, isDetached, type Interaction } from "./interactions.js";

export type AutomationRunStatus = "queued" | "running" | "done" | "waiting_human" | "error";

export type AutomationRun = {
  runId: string;
  botId: string;
  botName: string;
  convKey: string;
  idempotencyKey?: string;
  status: AutomationRunStatus;
  createdAt: number;
  endedAt?: number;
  reply?: string;
  error?: string;
  pendingInteraction?: { id: string; kind: string; title: string };
};

const MAX_RUNS_KEPT = 200;
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_WAIT_MS = 30 * 60_000;
const MAX_WAIT_MS = 2 * 60 * 60_000;

let server: http.Server | null = null;
let boundPort = 0;
let currentToken = "";
let syncAttached = false;

/** botId -> 过去 1 小时内的运行时间戳 */
const rateWindows = new Map<string, number[]>();
/** runId -> AutomationRun */
const runs = new Map<string, AutomationRun>();
/** `${botId}:${idempotencyKey}` -> runId */
const idempotencyIndex = new Map<string, string>();
/** runId -> waiters */
const waiters = new Map<string, Set<() => void>>();

export function automationDir(): string {
  return process.env.AGENT_LOFT_AUTOMATION_DIR?.trim() || path.join(dataDir, "automation");
}

function writeAuthFiles(port: number, token: string): void {
  const dir = automationDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  const url = `http://127.0.0.1:${port}`;
  for (const [name, content] of [
    ["url", `${url}\n`],
    ["token", `${token}\n`],
    ["headers", `Authorization: Bearer ${token}\n`],
  ] as const) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content, { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {}
  }
}

function removeAuthFiles(): void {
  const dir = automationDir();
  for (const name of ["url", "token", "headers"]) {
    try {
      fs.rmSync(path.join(dir, name), { force: true });
    } catch {}
  }
}

function notifyWaiters(runId: string): void {
  const set = waiters.get(runId);
  if (!set) return;
  for (const fn of [...set]) fn();
}

function resolveBotByRef(ref: string): { bot?: Bot; ambiguous?: boolean } {
  const enabledBots = listAllActiveBots().filter((b) => b.automation.enabled);
  const byId = enabledBots.find((b) => b.id === ref);
  if (byId) return { bot: byId };
  const lower = ref.trim().toLowerCase();
  const byName = enabledBots.filter((b) => b.name.trim().toLowerCase() === lower);
  if (byName.length === 1) return { bot: byName[0] };
  if (byName.length > 1) return { ambiguous: true };
  return {};
}

function checkRateLimit(bot: Bot, now = Date.now()): boolean {
  const cutoff = now - 3600_000;
  const list = (rateWindows.get(bot.id) ?? []).filter((ts) => ts > cutoff);
  if (list.length >= bot.automation.runsPerHour) {
    rateWindows.set(bot.id, list);
    return false;
  }
  list.push(now);
  rateWindows.set(bot.id, list);
  return true;
}

function pruneRuns(): void {
  while (runs.size > MAX_RUNS_KEPT) {
    const oldest = runs.keys().next().value;
    if (!oldest) break;
    const item = runs.get(oldest);
    runs.delete(oldest);
    waiters.delete(oldest);
    if (item?.idempotencyKey) {
      idempotencyIndex.delete(`${item.botId}:${item.idempotencyKey}`);
    }
  }
}

function sendJson(res: ServerResponse, code: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("请求体超过 256KB 上限"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function verifyBearer(header: string | undefined): boolean {
  if (!header || !currentToken) return false;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!m?.[1]) return false;
  const a = Buffer.from(m[1], "utf8");
  const b = Buffer.from(currentToken, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  return h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;
}

function waitForRun(run: AutomationRun, timeoutMs: number): Promise<{ timedOut: boolean }> {
  if (run.status === "done" || run.status === "error" || run.status === "waiting_human") {
    return Promise.resolve({ timedOut: false });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiters.get(run.runId)?.delete(onChange);
      resolve({ timedOut });
    };
    const onChange = () => {
      if (run.status === "done" || run.status === "error" || run.status === "waiting_human") {
        finish(false);
      }
    };
    let set = waiters.get(run.runId);
    if (!set) {
      set = new Set();
      waiters.set(run.runId, set);
    }
    set.add(onChange);
    const timer = setTimeout(() => finish(true), Math.max(100, Math.min(MAX_WAIT_MS, timeoutMs)));
    timer.unref?.();
  });
}

function attachRunListeners(run: AutomationRun): void {
  const onEvent = (env: EventEnvelope) => {
    if (env.key !== run.convKey) return;
    if (env.ev.type === "turn_start" && run.status === "queued") {
      run.status = "running";
    } else if (env.ev.type === "result") {
      run.status = "done";
      run.endedAt = Date.now();
      run.reply = env.ev.text;
      delete run.pendingInteraction;
      cleanup();
      recordBotActivity({
        botId: run.botId,
        convKey: run.convKey,
        actor: "automation",
        kind: "automation",
        summary: `本机脚本任务完成（${run.runId}）`,
        detail: env.ev.text.slice(0, 400),
        outcome: "ok",
      });
      notifyWaiters(run.runId);
    } else if (env.ev.type === "error") {
      run.status = "error";
      run.endedAt = Date.now();
      run.error = env.ev.message;
      cleanup();
      recordBotActivity({
        botId: run.botId,
        convKey: run.convKey,
        actor: "automation",
        kind: "automation",
        summary: `本机脚本任务失败（${run.runId}）`,
        detail: env.ev.message,
        outcome: "failed",
      });
      notifyWaiters(run.runId);
    }
  };

  const onIxCreated = (ix: Interaction) => {
    if (ix.convKey !== run.convKey || isDetached(ix)) return;
    if (run.status === "done" || run.status === "error") return;
    run.status = "waiting_human";
    run.pendingInteraction = { id: ix.id, kind: ix.spec.kind, title: ix.spec.title };
    notifyWaiters(run.runId);
  };

  const onIxSettled = (ix: Interaction) => {
    if (ix.convKey !== run.convKey) return;
    if (run.pendingInteraction?.id === ix.id && run.status === "waiting_human") {
      delete run.pendingInteraction;
      run.status = "running";
    }
  };

  const cleanup = () => {
    hub.off("event", onEvent);
    interactions.off("created", onIxCreated);
    interactions.off("settled", onIxSettled);
  };

  hub.on("event", onEvent);
  interactions.on("created", onIxCreated);
  interactions.on("settled", onIxSettled);
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // 1. 在检查令牌前先拦浏览器 Origin 与非法 Host（防 CSRF / DNS Rebinding）
  if (req.headers.origin !== undefined || !isAllowedHost(req.headers.host)) {
    sendJson(res, 403, { ok: false, error: "禁止跨源或非本机回环访问" });
    return;
  }
  if (!verifyBearer(req.headers.authorization)) {
    sendJson(res, 401, { ok: false, error: "本机自动化令牌无效" });
    return;
  }

  const url = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
  const method = req.method ?? "GET";
  const pathname = url.pathname;

  if (method === "GET" && pathname === "/v1/bots") {
    const bots = listAllActiveBots()
      .filter((b) => b.automation.enabled)
      .map((b) => ({
        id: b.id,
        name: b.name,
        expertId: b.expertId,
        convKey: b.sharedConvKey ?? b.mainConvKey,
        runsPerHour: b.automation.runsPerHour,
      }));
    sendJson(res, 200, { ok: true, bots });
    return;
  }

  const runMatch = /^\/v1\/bots\/([^/]+)\/run$/.exec(pathname);
  if (method === "POST" && runMatch) {
    const ref = decodeURIComponent(runMatch[1]!);
    const resolved = resolveBotByRef(ref);
    if (resolved.ambiguous) {
      sendJson(res, 409, { ok: false, code: "ambiguous", error: `存在多个同名 Bot「${ref}」，请改用 Bot ID` });
      return;
    }
    const bot = resolved.bot;
    if (!bot) {
      sendJson(res, 404, { ok: false, code: "not_found", error: `找不到已开启本机脚本自动化的 Bot「${ref}」` });
      return;
    }
    const enabled = hub.enabledAgents().map((d) => d.id);
    const unavailable = botUnavailableReason(bot, enabled);
    if (unavailable) {
      sendJson(res, 503, { ok: false, code: "unavailable", error: unavailable });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) {
      sendJson(res, 400, { ok: false, code: "bad_args", error: "prompt 不能为空" });
      return;
    }
    const wait = body.wait === true;
    const timeoutMs =
      typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
        ? Math.max(100, Math.min(MAX_WAIT_MS, body.timeoutMs))
        : DEFAULT_WAIT_MS;
    const idempotencyKey =
      typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
        ? body.idempotencyKey.trim().slice(0, 120)
        : undefined;

    let run: AutomationRun | undefined;
    if (idempotencyKey) {
      const existingId = idempotencyIndex.get(`${bot.id}:${idempotencyKey}`);
      if (existingId) run = runs.get(existingId);
    }

    if (!run) {
      if (!checkRateLimit(bot)) {
        sendJson(res, 429, {
          ok: false,
          code: "rate_limited",
          error: `已超出该 Bot 每小时脚本触发上限（${bot.automation.runsPerHour} 次/小时）`,
        });
        return;
      }
      const convKey = bot.sharedConvKey ?? bot.mainConvKey;
      const runId = `auto_${crypto.randomBytes(5).toString("hex")}`;
      run = {
        runId,
        botId: bot.id,
        botName: bot.name,
        convKey,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        status: "queued",
        createdAt: Date.now(),
      };
      runs.set(runId, run);
      if (idempotencyKey) idempotencyIndex.set(`${bot.id}:${idempotencyKey}`, runId);
      pruneRuns();

      // 检查是否已有未决的人类交互阻塞在前面
      const existingPending = interactions.listPending(convKey).find((ix) => !isDetached(ix));
      attachRunListeners(run);
      const wrapped = `--- 来自本机脚本的任务（${runId}）---\n${prompt}`;
      try {
        hub.send(convKey, { text: wrapped, attachments: [] }, {
          channel: "web",
          channelId: `automation:${runId}`,
          name: "本机脚本",
        });
      } catch (err) {
        run.status = "error";
        run.endedAt = Date.now();
        run.error = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { ok: false, ...run });
        return;
      }
      if (existingPending && run.status === "queued") {
        run.status = "waiting_human";
        run.pendingInteraction = { id: existingPending.id, kind: existingPending.spec.kind, title: existingPending.spec.title };
      }
      recordBotActivity({
        botId: bot.id,
        convKey,
        actor: "automation",
        kind: "automation",
        summary: `收到本机脚本派发（${runId}）`,
        detail: prompt.slice(0, 400),
        outcome: "pending",
      });
    }

    if (!wait) {
      sendJson(res, 202, { ok: true, ...run });
      return;
    }

    const { timedOut } = await waitForRun(run, timeoutMs);
    if (timedOut) {
      sendJson(res, 200, { ok: false, timedOut: true, ...run });
      return;
    }
    sendJson(res, 200, { ok: run.status === "done", ...run });
    return;
  }

  const statusMatch = /^\/v1\/bots\/([^/]+)\/runs\/([^/]+)$/.exec(pathname);
  if (method === "GET" && statusMatch) {
    const ref = decodeURIComponent(statusMatch[1]!);
    const runId = decodeURIComponent(statusMatch[2]!);
    const resolved = resolveBotByRef(ref);
    if (resolved.ambiguous) {
      sendJson(res, 409, { ok: false, code: "ambiguous", error: `存在多个同名 Bot「${ref}」，请改用 Bot ID` });
      return;
    }
    const bot = resolved.bot;
    if (!bot) {
      sendJson(res, 404, { ok: false, code: "not_found", error: `找不到已开启本机脚本自动化的 Bot「${ref}」` });
      return;
    }
    const run = runs.get(runId);
    if (!run || run.botId !== bot.id) {
      sendJson(res, 404, { ok: false, code: "run_not_found", error: `找不到运行记录 ${runId}` });
      return;
    }
    sendJson(res, 200, { ok: run.status === "done" || run.status === "queued" || run.status === "running", ...run });
    return;
  }

  sendJson(res, 404, { ok: false, error: "接口不存在" });
}

export async function startBotAutomationServer(): Promise<{ url: string; token: string } | null> {
  if (server && boundPort > 0) {
    return { url: `http://127.0.0.1:${boundPort}`, token: currentToken };
  }
  const token = crypto.randomBytes(32).toString("hex");
  const srv = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = srv.address();
  if (!addr || typeof addr === "string") {
    srv.close();
    return null;
  }
  server = srv;
  boundPort = addr.port;
  currentToken = token;
  writeAuthFiles(boundPort, currentToken);
  return { url: `http://127.0.0.1:${boundPort}`, token: currentToken };
}

export async function stopBotAutomationServer(): Promise<void> {
  if (syncAttached) {
    botEvents.off("changed", onBotsChanged);
    syncAttached = false;
  }
  const srv = server;
  server = null;
  boundPort = 0;
  currentToken = "";
  removeAuthFiles();
  if (srv) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

export async function syncBotAutomationServer(): Promise<void> {
  const anyEnabled = listAllActiveBots().some((b) => b.automation.enabled);
  if (anyEnabled) {
    await startBotAutomationServer();
  } else if (server) {
    const srv = server;
    server = null;
    boundPort = 0;
    currentToken = "";
    removeAuthFiles();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

function onBotsChanged(): void {
  void syncBotAutomationServer().catch((err) => console.error("[bot-automation] 同步状态失败:", err));
}

export function startBotAutomationSync(): void {
  if (!syncAttached) {
    botEvents.on("changed", onBotsChanged);
    syncAttached = true;
  }
  onBotsChanged();
}

export function resetBotAutomationForTest(): void {
  rateWindows.clear();
  runs.clear();
  idempotencyIndex.clear();
  waiters.clear();
}
