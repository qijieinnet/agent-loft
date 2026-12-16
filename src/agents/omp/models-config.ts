// OMP（Oh My Pi）模型配置文件（~/.omp/agent/models.yml）读写、表单管理、YAML 校验与模型自动探测。
// 始终遵循服务端解析的 ompHome()（含 data/pi 隔离校验），以 0600 权限原子落盘。
import { checkSavedKeyAddress, fetchProviderModels, mergeProviderModels, type ProviderModelPatch } from "../provider-models.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { ompHome, resetCatalogCache } from "./sdk.js";

export const OMP_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;

export type OmpModelEntry = {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
};

export type OmpProviderView = {
  id: string;
  name: string;
  baseUrl: string;
  api: string;
  hasKey: boolean;
  models: OmpModelEntry[];
};

export type OmpProviderInput = {
  id: string;
  name?: string;
  baseUrl: string;
  api: string;
  /** undefined = 沿用原值；空字符串 = 清除 Key */
  apiKey?: string;
  models: ProviderModelPatch[];
};

export type OmpModelsConfigView = {
  path: string;
  exists: boolean;
  raw: string;
  parseError: string | null;
  providers: OmpProviderView[];
  apis: readonly string[];
};

type RawProvider = Record<string, unknown>;
type RawDoc = Record<string, unknown>;

const MAX_YAML_BYTES = 256 * 1024;
const PROVIDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/;
const API_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,60}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 解析当前 OMP 的 models.yml 路径（已存在 models.yaml 且无 models.yml 时兼容复用）。 */
export function ompModelsFile(): string {
  const dir = ompHome();
  const yml = path.join(dir, "models.yml");
  if (fs.existsSync(yml)) return yml;
  const yaml = path.join(dir, "models.yaml");
  if (fs.existsSync(yaml)) return yaml;
  return yml;
}

function writeTextAtomic(file: string, content: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.models-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function parseDocStrict(raw: string): RawDoc {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`YAML 语法有误：${msg}`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (!isRecord(parsed)) throw new Error("models.yml 顶层必须是 YAML 映射对象（例如包含 providers:）");
  if (parsed.providers !== undefined) {
    if (!isRecord(parsed.providers)) throw new Error("providers 必须是映射对象（服务商 ID → 配置）");
    for (const [id, entry] of Object.entries(parsed.providers)) {
      if (!isRecord(entry)) throw new Error(`服务商「${id}」的配置必须是对象`);
      if (entry.models !== undefined) {
        if (!Array.isArray(entry.models)) throw new Error(`服务商「${id}」的 models 必须是数组`);
        for (const m of entry.models) {
          if (!isRecord(m) || typeof m.id !== "string" || !m.id.trim()) {
            throw new Error(`服务商「${id}」的 models 中每一项都必须包含非空字符串 id`);
          }
        }
      }
    }
  }
  return parsed;
}

function extractProviders(doc: RawDoc): OmpProviderView[] {
  if (!isRecord(doc.providers)) return [];
  const out: OmpProviderView[] = [];
  for (const [id, raw] of Object.entries(doc.providers)) {
    if (!isRecord(raw)) continue;
    const rawModels = Array.isArray(raw.models) ? raw.models : [];
    const models: OmpModelEntry[] = [];
    for (const m of rawModels) {
      if (!isRecord(m) || typeof m.id !== "string" || !m.id.trim()) continue;
      const entry: OmpModelEntry = { id: m.id.trim() };
      if (typeof m.name === "string" && m.name.trim()) entry.name = m.name.trim();
      if (typeof m.reasoning === "boolean") entry.reasoning = m.reasoning;
      if (Array.isArray(m.input)) {
        const input = m.input.filter((x): x is "text" | "image" => x === "text" || x === "image");
        if (input.length) entry.input = input;
      }
      if (typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow)) entry.contextWindow = m.contextWindow;
      if (typeof m.maxTokens === "number" && Number.isFinite(m.maxTokens)) entry.maxTokens = m.maxTokens;
      models.push(entry);
    }
    out.push({
      id,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id,
      baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : "",
      api: typeof raw.api === "string" ? raw.api : "",
      hasKey: typeof raw.apiKey === "string" && raw.apiKey.trim() !== "",
      models,
    });
  }
  return out;
}

export function readOmpModelsConfig(): OmpModelsConfigView {
  const file = ompModelsFile();
  let exists = false;
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
    exists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (!raw.trim()) {
    return { path: file, exists, raw, parseError: null, providers: [], apis: OMP_APIS };
  }
  try {
    const doc = parseDocStrict(raw);
    return { path: file, exists, raw, parseError: null, providers: extractProviders(doc), apis: OMP_APIS };
  } catch (err) {
    return {
      path: file,
      exists,
      raw,
      parseError: err instanceof Error ? err.message : String(err),
      providers: [],
      apis: OMP_APIS,
    };
  }
}

export function saveOmpProvider(input: OmpProviderInput): OmpModelsConfigView {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!PROVIDER_ID_RE.test(id)) throw new Error("服务商 ID 只能用字母、数字、.、_ 和 -，最长 61 个字符");
  const baseUrl = typeof input.baseUrl === "string" ? input.baseUrl.trim().replace(/\/+$/, "") : "";
  if (!/^https?:\/\/[^\s]+$/i.test(baseUrl) || baseUrl.length > 500) throw new Error("地址要以 http:// 或 https:// 开头");
  const api = typeof input.api === "string" ? input.api.trim() : "";
  if (!API_NAME_RE.test(api)) throw new Error("接口类型格式不对");

  const file = ompModelsFile();
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const doc = parseDocStrict(raw);
  const providers: Record<string, RawProvider> = isRecord(doc.providers) ? { ...(doc.providers as Record<string, RawProvider>) } : {};
  const prev = isRecord(providers[id]) ? providers[id]! : undefined;
  const next: RawProvider = prev ? { ...prev } : {};

  const name = typeof input.name === "string" ? input.name.trim().slice(0, 60) : "";
  if (name && name !== id) next.name = name;
  else delete next.name;

  next.baseUrl = baseUrl;
  next.api = api;

  if (input.apiKey !== undefined) {
    if (typeof input.apiKey !== "string" || input.apiKey.length > 4096 || /[\r\n]/.test(input.apiKey)) {
      throw new Error("API Key 格式不对（不能换行或超过 4096 字符）");
    }
    const trimmed = input.apiKey.trim();
    if (trimmed) next.apiKey = trimmed;
    else delete next.apiKey;
  } else if (typeof prev?.apiKey === "string" && prev.apiKey.trim()) {
    checkSavedKeyAddress(prev.baseUrl, baseUrl);
  }

  next.models = mergeProviderModels(input.models, prev?.models);
  providers[id] = next;

  const updatedDoc: RawDoc = { ...doc, providers };
  const serialized = stringifyYaml(updatedDoc, { lineWidth: 0 });
  writeTextAtomic(file, serialized);
  resetCatalogCache();
  return readOmpModelsConfig();
}

export function deleteOmpProvider(id: string): OmpModelsConfigView {
  const cleanId = id.trim();
  const file = ompModelsFile();
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error("没有这个服务商");
    throw err;
  }
  const doc = parseDocStrict(raw);
  if (!isRecord(doc.providers) || !Object.hasOwn(doc.providers, cleanId)) {
    throw new Error("没有这个服务商");
  }
  const providers: Record<string, unknown> = { ...doc.providers };
  delete providers[cleanId];
  const updatedDoc: RawDoc = { ...doc, providers };
  const serialized = Object.keys(providers).length || Object.keys(doc).length > 1
    ? stringifyYaml(updatedDoc, { lineWidth: 0 })
    : "";
  writeTextAtomic(file, serialized);
  resetCatalogCache();
  return readOmpModelsConfig();
}

export function saveOmpModelsYaml(raw: string): OmpModelsConfigView {
  if (typeof raw !== "string") throw new Error("YAML 内容必须是字符串");
  if (Buffer.byteLength(raw, "utf8") > MAX_YAML_BYTES) throw new Error("models.yml 超过 256 KB 限制");
  parseDocStrict(raw);
  const file = ompModelsFile();
  const normalized = raw.trim() ? (raw.endsWith("\n") ? raw : `${raw}\n`) : "";
  writeTextAtomic(file, normalized);
  resetCatalogCache();
  return readOmpModelsConfig();
}

/** 向自定义服务商拉取 GET /models 列表（支持沿用已保存的 apiKey）。仅管理员调用。 */
export async function discoverOmpModels(baseUrl: string, api: string, key?: string, savedId?: string) {
  let secret = key?.trim() || "";
  if (!secret && savedId) {
    const file = ompModelsFile();
    const doc = fs.existsSync(file) ? parseDocStrict(fs.readFileSync(file, "utf8")) : {};
    const provider = isRecord(doc.providers) ? doc.providers[savedId] : undefined;
    const saved = isRecord(provider) && typeof provider.apiKey === "string" ? provider.apiKey.trim() : "";
    if (saved && !saved.startsWith("!") && !saved.startsWith("$")) {
      checkSavedKeyAddress(isRecord(provider) && provider.baseUrl, baseUrl);
      secret = saved;
    }
  }
  return fetchProviderModels(baseUrl, api, secret);
}
