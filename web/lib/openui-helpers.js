// OpenUI 纯逻辑辅助函数（不依赖 DOM，便于 Node 单元测试与浏览器端复用）。

const OPENUI_LANGS = new Set(["openui", "openui-lang"]);

export function isOpenUILang(lang) {
  return typeof lang === "string" && OPENUI_LANGS.has(lang.trim().toLowerCase());
}

/** 仅允许 http / https 外链，拦截 javascript: / data: 等危险协议 */
export function sanitizeOpenUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim(), typeof location !== "undefined" ? location.href : "https://localhost");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function normalizeOptions(options) {
  if (!Array.isArray(options)) return [];
  const out = [];
  for (const item of options) {
    if (typeof item === "string" || typeof item === "number") {
      const s = String(item);
      out.push({ label: s, value: s });
    } else if (item && typeof item === "object") {
      const value = item.value != null ? String(item.value) : String(item.label ?? "");
      const label = item.label != null ? String(item.label) : value;
      out.push({ label, value });
    }
  }
  return out;
}

export function normalizeTableData(columns, rows) {
  const cols = (Array.isArray(columns) ? columns : []).map((col, idx) => {
    if (typeof col === "string") return { key: col, label: col, align: "left", idx };
    if (col && typeof col === "object") {
      const label = String(col.label ?? col.key ?? `列 ${idx + 1}`);
      const key = String(col.key ?? col.label ?? idx);
      const align = col.align === "center" || col.align === "right" ? col.align : "left";
      return { key, label, align, idx };
    }
    return { key: String(idx), label: String(col ?? ""), align: "left", idx };
  });

  const normalizedRows = (Array.isArray(rows) ? rows : []).map((row) => {
    if (Array.isArray(row)) {
      return cols.map((_, idx) => formatCell(row[idx]));
    }
    if (row && typeof row === "object") {
      return cols.map((col) => formatCell(row[col.key] ?? row[col.label]));
    }
    return cols.map((_, idx) => (idx === 0 ? formatCell(row) : "—"));
  });

  return { cols, rows: normalizedRows };
}

export function formatCell(v) {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "是" : "否";
  if (typeof v === "number") return Number.isFinite(v) ? v.toLocaleString() : String(v);
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** 解包 lang-core 表单状态里的 { value, componentType } 包装 */
export function unwrapFormValues(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === "object" && !Array.isArray(v) && "value" in v && "componentType" in v) {
      out[k] = v.value;
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = unwrapFormValues(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function hasPayloadContent(data) {
  if (data === null || data === undefined) return false;
  if (typeof data === "string") return data.trim().length > 0;
  if (Array.isArray(data)) return data.length > 0;
  if (typeof data === "object") return Object.keys(data).length > 0;
  return true;
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 兼容模型在 pie / scatter 图表里漏写 x 占位符 null 的情况 */
export function normalizeChartProps(props) {
  if (!props || typeof props !== "object") return props;
  const hasSeries = Array.isArray(props.series) && props.series.length > 0;
  if (!hasSeries && Array.isArray(props.x) && props.x.length > 0 && props.x.every((it) => it && typeof it === "object" && Array.isArray(it.data))) {
    return { ...props, series: props.x, x: undefined };
  }
  return props;
}

/**
 * 把 OpenUI 的 @ToAssistant / Form 提交事件拼成清晰的用户回传消息：
 * - 无结构化数据时直接发 humanFriendlyMessage；
 * - 若同时存在表单字段与显式 context 对象，按 { ...formValues, ...context } 合并（显式 context 优先）；
 * - 附上合法 JSON 代码块，方便助手精准消费。
 */
export function formatOpenUIActionMessage(event, explicitFormValues) {
  const headline = String(event?.humanFriendlyMessage ?? "").trim() || "提交表单";
  const formData = hasPayloadContent(explicitFormValues)
    ? explicitFormValues
    : event?.formName && event?.formState?.[event.formName]
      ? unwrapFormValues(event.formState[event.formName])
      : undefined;
  const hasCtx = event?.params && event.params.context !== undefined;
  let payload;
  if (hasCtx && isPlainObject(event.params.context) && isPlainObject(formData)) {
    payload = { ...formData, ...event.params.context };
  } else if (hasCtx) {
    payload = event.params.context;
  } else if (hasPayloadContent(formData)) {
    payload = formData;
  }

  if (!hasPayloadContent(payload)) return headline;
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return `${headline}\n\n\`\`\`json\n${serialized}\n\`\`\``;
}
