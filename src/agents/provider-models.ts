// Pi 和 OMP 共用表单。模型列表代表最终选择，同一 ID 只覆盖提交过的字段。
export type ProviderModelPatch = {
  id: string;
  name?: string;
  reasoning?: boolean;
  image?: boolean;
  input?: ("text" | "image")[];
  contextWindow?: number | null;
  maxTokens?: number | null;
};

type ModelRecord = Record<string, unknown>;
export function mergeProviderModels(models: unknown, previous: unknown): (ModelRecord & { id: string })[] {
  if (!Array.isArray(models) || !models.length) throw new Error("至少填一个模型");
  if (models.length > 200) throw new Error("模型最多 200 个");
  const prev = new Map<string, ModelRecord>();
  if (Array.isArray(previous)) {
    for (const m of previous) if (typeof m?.id === "string") prev.set(m.id.trim(), m);
  }
  const seen = new Set<string>();
  const out: (ModelRecord & { id: string })[] = [];
  for (const raw of models as ModelRecord[]) {
    const id = typeof raw?.id === "string" ? raw.id.trim() : "";
    if (!id || id.length > 200 || /\s/.test(id)) throw new Error(`模型 id 不对：${String(raw?.id ?? "")}`);
    if (seen.has(id)) continue;
    seen.add(id);
    const next: ModelRecord & { id: string } = { ...prev.get(id), id };
    if (typeof raw.name === "string") {
      if (raw.name.trim()) next.name = raw.name.trim().slice(0, 100);
      else delete next.name;
    }
    if (typeof raw.reasoning === "boolean") next.reasoning = raw.reasoning;
    if (typeof raw.image === "boolean") next.input = raw.image ? ["text", "image"] : ["text"];
    else if (Array.isArray(raw.input)) {
      const input = raw.input.filter((v) => v === "text" || v === "image");
      if (input.length) next.input = input;
      else delete next.input;
    }
    for (const [key, min, max] of [["contextWindow", 1024, 10_000_000], ["maxTokens", 256, 1_000_000]] as const) {
      const value = raw[key];
      if (value === undefined) continue;
      if (value === null || value === "") delete next[key];
      else {
        const n = Number(value);
        if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${id} 的 ${key} 应为 ${min} 到 ${max} 的整数`);
        next[key] = n;
      }
    }
    out.push(next);
  }
  return out;
}

export function checkSavedKeyAddress(savedUrl: unknown, baseUrl: string): void {
  if (typeof savedUrl !== "string" || savedUrl.trim().replace(/\/+$/, "") !== baseUrl.trim().replace(/\/+$/, "")) {
    throw new Error("服务商地址已更改，请重新填写 API Key 或勾选清除已保存的 Key");
  }
}

// 探测与保存的上限分开，允许在大目录中搜索后只添加需要的模型。
const MAX_DISCOVERED = 5000;
export async function fetchProviderModels(baseUrl: string, api: string, secret: string) {
  const url = baseUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 500) throw new Error("地址要以 http:// 或 https:// 开头");
  const headers: Record<string, string> = { accept: "application/json" };
  if (api === "anthropic-messages") {
    if (secret) headers["x-api-key"] = secret;
    headers["anthropic-version"] = "2023-06-01";
  } else if (api === "google-generative-ai") {
    if (secret) headers["x-goog-api-key"] = secret;
  } else if (secret) headers.authorization = `Bearer ${secret}`;
  const res = await fetch(`${url}/models`, { headers, signal: AbortSignal.timeout(10_000), redirect: "error" });
  if (!res.ok) throw new Error(`服务返回 ${res.status}`);
  const body = await res.json() as {
    data?: { id?: unknown }[];
    models?: { id?: unknown; name?: unknown }[];
    has_more?: boolean;
    nextPageToken?: string;
  };
  const ids = new Set<string>();
  function add(value: unknown) {
    const id = typeof value === "string" ? value.trim() : "";
    if (id && id.length <= 200 && !/\s/.test(id)) ids.add(id);
  }
  for (const m of body.data ?? []) add(m?.id);
  for (const m of body.models ?? []) add(m?.id ?? (typeof m?.name === "string" ? m.name.replace(/^models\//, "") : undefined));
  return {
    models: [...ids].slice(0, MAX_DISCOVERED),
    total: ids.size,
    truncated: ids.size > MAX_DISCOVERED || !!body.has_more || !!body.nextPageToken,
  };
}
