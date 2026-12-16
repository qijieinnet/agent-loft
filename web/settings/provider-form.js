import { fill, h, icon, toast } from "../lib/dom.js";
import { modal } from "../lib/overlay.js";
import { api } from "../lib/api.js";
import { field } from "./common.js";

const API_LABEL = {
  "openai-completions": "OpenAI 兼容（/chat/completions）",
  "openai-responses": "OpenAI Responses（/responses）",
  "anthropic-messages": "Anthropic 兼容（/messages）",
  "google-generative-ai": "Google Gemini 兼容",
};
const LIMIT = 200;
const button = (label, onclick, primary = false) =>
  h("button", { type: "button", class: "btn small" + (primary ? " primary" : ""), onclick }, label);
const count = (n) => h("span", { class: "pm-count" }, String(n));
const spacer = () => h("div", { class: "grow" });

function pickModels({ models, total, truncated }, existing, add) {
  const picked = new Set();
  const search = h("input", { type: "search", placeholder: "搜索模型 ID", "aria-label": "搜索模型 ID" });
  const list = h("div", { class: "pm-candidates" });
  const summary = h("div", { class: "pm-summary", role: "status" });
  const submit = button("添加所选", () => { if (add([...picked])) close(); }, true);
  const available = LIMIT - existing.size;
  const update = () => {
    summary.textContent = picked.size > available
      ? `已超出上限，请减少 ${picked.size - available} 个模型`
      : `已选 ${picked.size} 个 · 最多可添加 ${available} 个`;
    summary.classList.toggle("error-text", picked.size > available);
    submit.disabled = !picked.size || picked.size > available;
  };
  const results = h("b");
  let matches = [];
  const toggle = (id, on) => on ? picked.add(id) : picked.delete(id);
  function select(mode) {
    for (const id of matches) {
      if (!existing.has(id)) toggle(id, mode === "invert" ? !picked.has(id) : mode === "all");
    }
    render();
  }
  function render() {
    const query = search.value.trim().toLowerCase();
    matches = models.filter((id) => id.toLowerCase().includes(query));
    results.textContent = query ? `匹配 ${matches.length} / ${models.length} 个` : `共 ${models.length} 个模型`;
    list.replaceChildren();
    if (matches.length) appendPage(0);
    else list.append(h("div", { class: "pm-empty" }, "没有匹配的模型"));
    list.scrollTop = 0;
    update();
  }
  // 搜索和全选对全部匹配项生效，只分段创建列表节点。
  function appendPage(start) {
    const end = start + 100;
    for (const id of matches.slice(start, end)) {
      const added = existing.has(id);
      const box = h("input", { type: "checkbox", checked: added || picked.has(id), disabled: added,
        onchange: () => { toggle(id, box.checked); update(); } });
      list.append(h("label", { class: "pm-choice" }, box, h("span", {}, id), added ? h("small", {}, "已添加") : null));
    }
    if (end < matches.length) {
      const more = button(`加载更多（已显示 ${end} / ${matches.length}）`, () => {
        more.remove();
        appendPage(end);
      });
      list.append(more);
    }
  }
  search.oninput = render;
  const close = modal({
    title: "选择要添加的模型",
    className: "pm-picker",
    body: h("div", { class: "modal-body field" },
      h("label", { class: "pm-search" }, icon("search"), search),
      h("div", { class: "row" }, results, spacer(), button("全选", () => select("all")),
        button("反选", () => select("invert")), button("取消全选", () => select("none"))),
      truncated ? h("small", {}, `仅显示服务返回的前 ${models.length} 个模型${total > models.length ? "（本页共 " + total + " 个）" : ""}，其余可手动添加。`) : null,
      list),
    foot: h("div", { class: "modal-foot" }, summary, button("取消", () => close()), submit),
  });
  render();
  search.focus();
}

function manualModels(add) {
  const ids = h("textarea", { rows: 5, placeholder: "一行一个模型 ID，也可用逗号分隔", spellcheck: "false" });
  const close = modal({
    title: "手动添加模型",
    body: h("div", { class: "modal-body" }, field("模型 ID", ids, "自动跳过已添加的模型。")),
    foot: h("div", { class: "modal-foot" }, button("取消", () => close()), button("添加", () => {
      if (add(ids.value.split(/[\n,，]+/).map((s) => s.trim()).filter(Boolean))) close();
    }, true)),
  });
  ids.focus();
}

// 单个编辑和批量编辑共用参数表单。批量编辑时空值保留各模型原配置。
function editModels(models, apply) {
  const single = models.length === 1 ? models[0] : null;
  const name = h("input", { value: single?.name ?? "", placeholder: single?.id, maxlength: 100 });
  const capability = (value) => h("select", {},
    single ? null : h("option", { value: "" }, "保持原值"),
    h("option", { value: "yes", selected: value === true }, "支持"),
    h("option", { value: "no", selected: !!single && !value }, "不支持"));
  const reasoning = capability(single?.reasoning);
  const image = capability(single?.input?.includes("image"));
  const numeric = (value, min, max) => h("input", { type: "number", min, max, value, placeholder: single ? "使用默认值" : "保持原值" });
  const ctx = numeric(single?.contextWindow, 1024, 10000000);
  const max = numeric(single?.maxTokens, 256, 1000000);
  function submit() {
    if (!ctx.reportValidity() || !max.reportValidity()) return;
    const patch = {};
    if (single && name.value.trim() !== (single.name ?? "")) patch.name = name.value.trim();
    if (reasoning.value && (!single || (reasoning.value === "yes") !== !!single.reasoning)) patch.reasoning = reasoning.value === "yes";
    if (image.value && (!single || (image.value === "yes") !== !!single.input?.includes("image"))) patch.image = image.value === "yes";
    for (const [key, input] of [["contextWindow", ctx], ["maxTokens", max]]) {
      if (single ? input.value !== String(single[key] ?? "") : input.value) patch[key] = input.value ? Number(input.value) : null;
    }
    apply(patch);
    close();
  }
  const close = modal({
    title: single ? "编辑模型" : `批量设置 · ${models.length} 个模型`,
    body: h("div", { class: "modal-body" },
      single ? field("显示名称", name, single.id) : h("small", {}, "只修改指定的参数，其余设置保持原值。"),
      h("div", { class: "pm-fields" }, field("思考", reasoning), field("图片输入", image),
        field("上下文长度（token）", ctx), field("最大输出（token）", max))),
    foot: h("div", { class: "modal-foot" }, button("取消", () => close()), button("应用", submit, true)),
  });
  (single ? name : reasoning).focus();
}

export function providerForm(engine, config, src, onSaved, onCancel) {
  const pi = engine === "pi";
  const id = h("input", { value: src?.id ?? "", placeholder: "如 my-gateway", disabled: !!src });
  const name = h("input", { value: src?.name ?? "", placeholder: "留空使用服务商 ID" });
  const url = h("input", { value: src?.baseUrl ?? "", placeholder: "https://example.com/v1" });
  const choices = new Set(config.apis ?? Object.keys(API_LABEL));
  if (src?.api) choices.add(src.api);
  const protocol = h("select", {}, [...choices].map((a) => h("option",
    { value: a, selected: a === (src?.api || "openai-completions") }, API_LABEL[a] ?? a)));
  const key = h("input", { type: "password", autocomplete: "off", placeholder: src?.hasKey ? "留空沿用已保存的 Key" : "本地服务可留空" });
  const clear = h("input", { type: "checkbox" });
  clear.onchange = () => { key.disabled = clear.checked; };
  const original = new Map((src?.models ?? []).map((m) => [m.id, m]));
  const changes = new Map([...original.keys()].map((id) => [id, { id }]));
  const selected = new Set();
  const table = h("div", { class: "pm-table" });
  const size = count(changes.size);
  const batch = button("批量设置", () => edit([...selected]));
  const discover = button([icon("refresh"), "读取模型列表"], load);
  const save = button("保存服务商", submit, true);
  let revision = 0;
  for (const el of [url, protocol, key, clear]) el.addEventListener("input", () => { revision++; });

  async function load() {
    const current = revision;
    discover.disabled = true;
    discover.textContent = "读取中…";
    try {
      const endpoint = pi ? "/api/agents/pi/custom-discover" : "/api/agents/omp/models-config/discover";
      const result = await api(endpoint, { method: "POST", body: {
        baseUrl: url.value, api: protocol.value, apiKey: clear.checked ? "" : key.value, ...(src && !clear.checked ? { id: src.id } : {}),
      } });
      if (!discover.isConnected || current !== revision) return;
      if (!result.models.length) return toast("服务没有返回可添加的模型");
      pickModels(result, changes, add);
    } catch (err) {
      if (discover.isConnected && current === revision) toast(err.message, 6000);
    } finally {
      discover.disabled = false;
      fill(discover, icon("refresh"), "读取模型列表");
    }
  }

  function add(ids) {
    const fresh = [...new Set(ids)].filter((id) => !changes.has(id));
    if (!fresh.length) return toast("请填写尚未添加的模型 ID");
    if (fresh.some((id) => id.length > 200 || /\s/.test(id))) return toast("模型 ID 不能含空格，最长 200 个字符");
    if (changes.size + fresh.length > LIMIT) return toast(`每个服务商最多添加 ${LIMIT} 个模型`);
    for (const id of fresh) changes.set(id, { id });
    render();
    return true;
  }

  function currentModel(id) {
    const patch = changes.get(id);
    const model = { ...original.get(id), ...patch };
    if (patch.image !== undefined) model.input = patch.image ? ["text", "image"] : ["text"];
    return model;
  }

  function edit(ids) {
    editModels(ids.map(currentModel), (patch) => {
      for (const id of ids) Object.assign(changes.get(id), patch);
      selected.clear();
      render();
    });
  }

  function render() {
    size.textContent = changes.size;
    const all = h("input", { type: "checkbox", "aria-label": "全选已添加模型", onchange: () => {
      selected.clear();
      if (all.checked) for (const id of changes.keys()) selected.add(id);
      render();
    } });
    const sync = () => {
      batch.disabled = !selected.size;
      batch.textContent = selected.size ? `批量设置 (${selected.size})` : "批量设置";
      all.checked = changes.size > 0 && selected.size === changes.size;
      all.indeterminate = selected.size > 0 && !all.checked;
    };
    sync();
    if (!changes.size) return fill(table, h("div", { class: "pm-empty" }, "从服务读取模型列表，或手动添加模型 ID"));
    const number = (v) => v ? v.toLocaleString("en-US") : "默认";
    const rows = [...changes.keys()].map((id) => {
      const model = currentModel(id);
      const check = h("input", { type: "checkbox", "aria-label": "选择 " + id, checked: selected.has(id),
        onchange: () => { if (check.checked) selected.add(id); else selected.delete(id); sync(); } });
      const action = (label, glyph, fn) => h("button", { type: "button", class: "icon-btn", title: label,
        "aria-label": label + " " + id, onclick: fn }, icon(glyph));
      const caps = [model.reasoning && "思考", model.input?.includes("image") && "图片"].filter(Boolean);
      return h("div", { class: "pm-row" }, check,
        h("div", { class: "pm-id" }, h("b", {}, model.name || id), model.name && model.name !== id ? h("small", {}, id) : null),
        h("div", { class: "pm-caps" }, (caps.length ? caps : ["文本"]).map((s) => h("span", {}, s))),
        h("div", { "data-label": "上下文" }, number(model.contextWindow)),
        h("div", { "data-label": "最大输出" }, number(model.maxTokens)),
        h("div", { class: "pm-actions" }, action("编辑", "edit", () => edit([id])),
          action("移除", "trash", () => { changes.delete(id); selected.delete(id); render(); })));
    });
    fill(table, h("div", { class: "pm-row pm-head" }, all, ["模型", "能力", "上下文", "最大输出", "操作"].map((t) => h("span", {}, t))), rows);
  }

  async function submit() {
    const target = src?.id ?? id.value.trim();
    if (!target) return toast("请填写服务商 ID");
    if (!src && config.providers?.some((p) => p.id === target)) return toast("该服务商 ID 已存在，请直接编辑已有服务商");
    if (!changes.size) return toast("请至少添加一个模型");
    const body = {
      name: name.value.trim(), baseUrl: url.value.trim(), api: protocol.value,
      models: [...changes.values()],
      ...(!clear.checked && key.value.trim() ? { apiKey: key.value.trim() } : clear.checked || !src ? { apiKey: "" } : {}),
    };
    save.disabled = true;
    try {
      const endpoint = pi ? "/api/agents/pi/custom" : "/api/agents/omp/models-config/providers";
      const next = await api(`${endpoint}/${encodeURIComponent(target)}`, { method: "PUT", body });
      toast(pi ? "已保存服务商" : "已保存到 models.yml");
      onSaved(next);
    } catch (err) {
      toast(`保存失败：${err.message}`, 6000);
      save.disabled = false;
    }
  }
  render();
  return h("div", { class: "provider-form" },
    h("b", { class: "pm-title" }, (pi ? "Pi" : "OMP") + (src ? " · 编辑服务商" : " · 添加服务商")),
    h("div", { class: "pm-fields" }, field("服务商 ID", id), field("显示名称", name),
      field("地址（baseUrl）", url), field("接口类型", protocol)),
    field("API Key", key),
    src?.hasKey ? h("label", { class: "check" }, clear, "清除已保存的 Key") : null,
    h("div", { class: "row pm-toolbar" }, h("b", {}, "已添加模型"), size, spacer(),
      batch, button([icon("plus"), "手动添加"], () => manualModels(add)), discover),
    table,
    h("div", { class: "row" }, h("small", {}, `每个服务商最多 ${LIMIT} 个模型，保存后生效。`), spacer(),
      button("取消", onCancel), save));
}
