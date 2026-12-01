import type { TodoItem, TokenUsage } from "../../core/types.js";
import type { SessionUpdate } from "../acp/connection.js";

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

export function contextOf({ used, size }: SessionUpdate) {
  if (count(used) && count(size) && size > 0) return { used, window: size, percent: Math.round(1000 * used / size) / 10 };
}

export function turnUsage(u?: Record<string, unknown>): TokenUsage | undefined {
  if (!u || !count(u.inputTokens) || !count(u.outputTokens)) return;
  return { input: u.inputTokens, output: u.outputTokens, cacheRead: count(u.cachedReadTokens) ? u.cachedReadTokens : 0,
    cacheWrite: count(u.cachedWriteTokens) ? u.cachedWriteTokens : 0, reasoning: count(u.thoughtTokens) ? u.thoughtTokens : undefined };
}

export function todosOf(u: SessionUpdate): TodoItem[] | undefined {
  if (u.sessionUpdate !== "plan" || !Array.isArray(u.entries)) return;
  return u.entries.filter(e => typeof e?.content === "string" && ["pending", "in_progress", "completed"].includes(e.status))
    .map(e => ({ content: e.content, status: e.status }));
}

function diffPreview(path: string, before: string, after: string) {
  const old = before.split("\n"), next = after.split("\n");
  let first = 0, a = old.length, b = next.length;
  while (first < a && first < b && old[first] === next[first]) first++;
  while (a > first && b > first && old[a - 1] === next[b - 1]) { a--; b--; }
  const lines = [...old.slice(first, Math.min(a, first + 3)).map(s => "- " + s.slice(0, 180)),
    ...next.slice(first, Math.min(b, first + 3)).map(s => "+ " + s.slice(0, 180))];
  return [path, ...lines, ...(a - first > 3 || b - first > 3 ? ["…"] : [])].join("\n");
}

const statuses: Record<string, string> = { pending: "等待中", in_progress: "进行中", completed: "完成", failed: "失败" };

export class ToolProgress {
  private calls = new Map<string, { title: string; last?: string }>();
  private plans = new Map<string, string>();
  completedPlan?: string;

  step(u: SessionUpdate, planSession?: string) {
    if (!["tool_call", "tool_call_update"].includes(u.sessionUpdate) || typeof u.toolCallId !== "string") return;
    if (planSession) {
      const input = u.rawInput as { Path?: unknown; Content?: unknown } | undefined;
      if (u.name === "write_file" && typeof input?.Path === "string" && typeof input.Content === "string" &&
          input.Path.replaceAll("\\", "/").endsWith("/" + planSession + "/implementation_plan.md")) {
        this.plans.set(u.toolCallId, input.Content);
        this.completedPlan = undefined;
      }
      if (u.status === "completed" && this.plans.has(u.toolCallId)) this.completedPlan = this.plans.get(u.toolCallId);
    }
    const call = this.calls.get(u.toolCallId) ?? { title: "工具调用" };
    if (typeof u.title === "string" && u.title) call.title = u.title;
    const status = typeof u.status === "string" ? statuses[u.status] : "";
    const parts = Array.isArray(u.content) ? u.content.flatMap(c => {
      if (c?.type === "content" && c.content?.type === "text" && typeof c.content.text === "string") return [c.content.text.slice(0, 1000)];
      if (c?.type === "diff" && typeof c.path === "string" && typeof c.newText === "string") return [diffPreview(c.path, typeof c.oldText === "string" ? c.oldText : "", c.newText)];
      return [];
    }) : [];
    const line = [call.title + (status ? " · " + status : ""), ...parts].join("\n").slice(0, 1500);
    if (line === call.last) return;
    call.last = line;
    this.calls.set(u.toolCallId, call);
    return line;
  }
}
