import { agentIcon, fill, h, icon, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { expertMemoField } from "../lib/memo-access.js";
import { confirmDialog, modal, showMenu } from "../lib/overlay.js";
import { isAdmin, S, ui } from "../state.js";
import { openAgentDefaults } from "./agent-defaults.js";
import { expertIcon, reloadExperts, sortExperts } from "../views/experts.js";
import { baseName } from "../views/topbar.js";
import { modelPicker } from "../views/model-picker.js";
import { changeCwd } from "../views/conv-actions.js";

// ---------- 专家（设置里的一页） ----------
// 专家 = 一份配置：引擎、提示词、权限、技能、MCP、子智能体。新建对话、定时任务时选，对话中途不能换。
// 内置的 Claude Code / Codex 不在这里改（就是 agent 原装的样子）。

const ENGINE_LABEL = { claude: "Claude", codex: "Codex", workbuddy: "WorkBuddy", pi: "pi", agy: "Antigravity", trae: "TRAE 企业版", dsh: "dsh" };
/** 权限的几项勾选。读文件 → 改文件 → 跑命令一级包含一级（跑命令就等于能改任何文件） */
const PERMS = [
  { id: "webSearch", label: "联网搜索", hint: "用搜索引擎查资料", engines: ["claude", "codex"] },
  { id: "webFetch", label: "读网页", hint: "打开网址读内容", claudeOnly: true },
  { id: "read", label: "读文件", hint: "读工作目录里的文件，不能改" },
  { id: "edit", label: "改文件", hint: "读写工作目录里的文件，不能跑命令（Codex 改文件也要跑命令，只能改工作目录里的）" },
  { id: "exec", label: "跑命令", hint: "执行命令，等于能改任何文件；需要授权时会弹卡" },
];
const FILE_LEVELS = ["read", "edit", "exec"];
/** Codex 自带、专家默认关掉的能力（core/experts.ts 的 CODEX_TOOLS）。admin：用这台机器上的东西，只有管理员能开 */
const CODEX_TOOLS = [
  { id: "image_generation", label: "生图", hint: "Codex 自带的生图工具，图片显示在回复里，占 ChatGPT 订阅额度" },
  { id: "multi_agent", label: "子智能体", hint: "把子任务派给 Codex 子智能体并行做，更费额度" },
  { id: "browser", label: "操作浏览器", hint: "打开网页、点击、填表，用这台机器上 Codex 的浏览器和登录状态", admin: true },
  { id: "computer_use", label: "操作桌面", hint: "截屏、点鼠标、敲键盘，控制这台机器的桌面（要有图形桌面）", admin: true },
  { id: "apps", label: "插件和应用", hint: "Codex 插件，和 Codex 登录的 ChatGPT 账号连接的应用（邮箱、网盘……）", admin: true },
];
const CODEX_TOOL_LABEL = Object.fromEntries(CODEX_TOOLS.map((t) => [t.id, t.label]));
let refreshExpertsPage = () => {};
document.addEventListener("aim:experts", () => refreshExpertsPage());

export async function expertsTab(panel) {
  const box = h("div", { class: "experts-page" }, h("span", { class: "spinner" }));
  fill(panel, box);
  const load = async () => {
    let data;
    try {
      data = await api("/api/experts");
    } catch (err) {
      fill(box, h("div", { class: "error-text" }, err.message));
      return;
    }
    if (!box.isConnected) return;
    S.expertOrder = data.expertOrder ?? [];
    render(box, data, load);
  };
  refreshExpertsPage = () => { if (box.isConnected) void load(); };
  await load();
}

function render(box, data, reload) {
  const add = h("button", { class: "btn primary", onclick: () => openEditor(data, null, reload) }, icon("plus"), "新建");
  const choices = sortExperts([...data.builtin.map((b) => ({ ...b, builtin: true })), ...data.experts], data.expertOrder ?? []);
  const list = h("div", { class: "task-list expert-sort-list", role: "list", "aria-label": "专家顺序" });
  const rows = new Map();
  let saving = false;
  const ids = () => [...list.children].map((el) => el.dataset.expert);
  const restore = (order) => order.forEach((id) => list.append(rows.get(id)));
  const save = async (before) => {
    const order = [...ids(), ...(data.expertOrder ?? []).filter((id) => !rows.has(id))];
    if (ids().join("\n") === before.join("\n")) return;
    saving = true;
    for (const handle of list.querySelectorAll(".expert-sort-grip")) handle.disabled = true;
    try {
      const next = await api("/api/experts/order", { method: "PUT", body: { order } });
      data.expertOrder = next.order;
      S.expertOrder = next.order;
    } catch (err) {
      restore(before);
      toast(`保存专家顺序失败：${err.message}`);
    } finally {
      saving = false;
      for (const handle of list.querySelectorAll(".expert-sort-grip")) handle.disabled = false;
    }
  };
  const move = (row, to) => {
    const others = [...list.children].filter((el) => el !== row);
    list.insertBefore(row, others[Math.max(0, to)] ?? null);
  };
  for (const e of choices) {
    const row = e.builtin ? h("div", { class: "task-card skill-card" },
      h(
        "div",
        { class: "task-top" },
        h("span", { class: "task-title" }, agentIcon(e.engine, "expert-card-icon"), e.name),
        h("span", { class: "badge" }, "内置"),
        h("button", { class: "btn", "aria-label": `${e.name} 默认设置`, onclick: () => openAgentDefaults(e.engine, e.name) }, "设置"),
      ),
      h("div", { class: "task-prompt" }, "使用引擎自带的提示词。默认权限和加载的工具按你的账号保存。"),
      isAdmin() ? h("button", { class: "btn small", onclick: () => ui.settings.selectTab("engines/" + e.engine) }, "配置实例模型") : null,
    ) : expertCard(data, e, reload);
    row.dataset.expert = e.id;
    row.setAttribute("role", "listitem");
    row.classList.add("expert-sort-card");
    let drag = null;
    const end = (ev) => {
      if (!drag) return;
      const { before, pointer } = drag;
      drag = null;
      row.classList.remove("dragging");
      if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
      if (ev.type === "pointercancel") restore(before);
      else void save(before);
    };
    const handle = h("button", {
      class: "expert-sort-grip", type: "button", title: "拖动排序，也可用上下方向键调整",
      "aria-label": `调整${e.name}顺序`,
      onpointerdown: (ev) => {
        if (ev.button !== 0 || saving) return;
        ev.preventDefault();
        drag = { before: ids(), y: ev.clientY, pointer: ev.pointerId };
        handle.setPointerCapture(ev.pointerId);
      },
      onpointermove: (ev) => {
        if (!drag || Math.abs(ev.clientY - drag.y) < 4) return;
        row.classList.add("dragging");
        const others = [...list.children].filter((el) => el !== row);
        const to = others.filter((el) => { const r = el.getBoundingClientRect(); return ev.clientY > r.top + r.height / 2; }).length;
        move(row, to);
        handle.setPointerCapture(ev.pointerId);
      },
      onpointerup: end, onpointercancel: end,
      onkeydown: (ev) => {
        if (saving || !["ArrowUp", "ArrowDown"].includes(ev.key)) return;
        ev.preventDefault();
        const before = ids();
        const to = before.indexOf(e.id) + (ev.key === "ArrowUp" ? -1 : 1);
        if (to < 0 || to >= before.length) return;
        move(row, to);
        handle.focus();
        void save(before);
      },
    }, "⋮⋮");
    row.prepend(handle);
    rows.set(e.id, row);
    list.append(row);
  }
  fill(
    box,
    h(
      "div",
      { class: "skills-head" },
      h(
        "p",
        { class: "skill-note" },
        "拖动卡片左侧手柄调整顺序，自动保存并用于选择智能体。专家决定引擎、提示词和能力。共享给所有账号后，设定由创建者维护，每个人的记忆、技能和 MCP 仍各自独立；点「我的工具」选择自己要用的工具。内置的 Claude Code、Codex 在内置专家卡片的「设置」中选择技能和 MCP。",
      ),
      h("div", { class: "skill-head-btns" }, add),
    ),
    list,
    data.experts.length ? null : h("div", { class: "tasks-empty" }, h("div", { class: "t" }, "还没有自己的专家"), h("div", { class: "s" }, "点「新建」建一个。")),
  );
}

function expertCard(data, e, reload) {
  const editable = e.editable !== false;
  const open = () => editable ? openEditor(data, e, reload) : viewSharedExpert(e);
  const access = data.access.find((a) => a.id === e.access)?.label ?? e.access;
  const more = h("button", { class: "icon-btn", title: "更多" }, icon("more"));
  more.onclick = () =>
    showMenu(more, [
      { label: editable ? "编辑…" : "查看设定…", onclick: open },
      { label: "复制一份…", onclick: () => openEditor(data, null, reload, { ...e, shared: false, subagents: editable ? e.subagents : [], name: `${e.name} 副本` }) },
      ...(editable ? ["sep", { label: "删除", danger: true, onclick: () => removeExpert(e, reload) }] : []),
    ]);
  const extras = [
    e.skills.length ? `${e.skills.length} 个技能` : null,
    e.mcp.length ? `${e.mcp.length} 个 MCP` : null,
    e.subagents.length ? `${e.subagents.length} 个子智能体` : null,
    ...(e.engine === "codex" ? (e.codexTools ?? []).map((t) => CODEX_TOOL_LABEL[t]).filter(Boolean) : []),
    e.memory ? null : "不带记忆",
  ].filter(Boolean);
  return h(
    "div",
    { class: "task-card skill-card" },
    h(
      "div",
      { class: "task-top" },
      h("button", { class: "task-title skill-name", title: editable ? "编辑" : "查看设定", onclick: open }, expertIcon(e, "expert-card-icon"), e.name),
      e.shared ? h("span", { class: "badge" }, editable ? "已共享" : "共享") : null,
      e.shared ? h("button", { class: "btn", onclick: () => openTools(data, e, reload) }, "我的工具") : null,
      more,
    ),
    h("div", { class: "task-meta" }, h("span", {}, ENGINE_LABEL[e.engine]), h("span", {}, access), e.model ? h("span", {}, e.model) : null, extras.map((x) => h("span", {}, x))),
    e.description ? h("div", { class: "task-prompt" }, e.description) : null,
  );
}

function viewSharedExpert(e) {
  const prompt = h("textarea", { rows: 12, readonly: true, "aria-label": "提示词" });
  prompt.value = e.prompt;
  modal({ title: e.name, wide: true, body: h("div", { class: "modal-body" },
    h("p", { class: "muted" }, "这是共享专家，设定由创建者维护。你的记忆和工具独立，工具可在「我的工具」里配置。"),
    field("说明", h("p", {}, e.description || "暂无说明")),
    field("引擎", h("p", {}, ENGINE_LABEL[e.engine])),
    e.engine === "codex" && e.codexTools?.length
      ? field("Codex 扩展能力", h("p", {}, e.codexTools.map((t) => CODEX_TOOL_LABEL[t] ?? t).join("、")), CODEX_TOOLS.some((t) => t.admin && e.codexTools.includes(t.id)) ? "操作浏览器、操作桌面、插件和应用只在管理员使用时打开" : null)
      : null,
    field("提示词", prompt),
  ) });
}

function openTools(data, e, reload) {
  const memos = expertMemoField(data.memoLibraries, e.id);
  const skills = checkList(data.skills.map((s) => ({ id: s.id, label: s.name, hint: s.description })), e.skills, "还没有启用的技能（设置 → 助手 → 技能）");
  const machine = (data.machineMcp?.[e.engine] ?? []).map((name) => ({ id: `${data.machinePrefix}${name}`, label: `${name}（本机）` }));
  const mcp = checkList([...data.mcp.map((s) => ({ id: s.id, label: s.name, hint: s.description })), ...machine], e.mcp, "还没有 MCP（设置 → 助手 → MCP）");
  const save = h("button", { class: "btn primary" }, "保存我的工具");
  const close = modal({ editor: true, title: `${e.name} · 我的工具`, body: h("div", { class: "modal-body" },
    h("p", { class: "muted" }, "只影响你使用这个专家时加载的工具，网页和绑定账号后的飞书私聊共用。未选择时不加载技能或 MCP；记忆使用你自己的设置。子智能体的工具需在对应专家中单独配置。"),
    field("我的技能", skills.el), field("我的 MCP", mcp.el), memos.el,
  ), foot: h("div", { class: "modal-foot" }, save) });
  save.onclick = async () => {
    save.disabled = true;
    try {
      await api(`/api/experts/${e.id}/tools`, { method: "PUT", body: { skills: skills.value(), mcp: mcp.value(), memoAccess: memos.changes() } });
      close();
      toast("已保存，你的对话下一条消息起使用新的工具");
      void reload();
    } catch (err) {
      save.disabled = false;
      toast(err.message);
    }
  };
}

async function removeExpert(e, reload) {
  const sure = await confirmDialog({
    title: `删除专家「${e.name}」？`,
    message: "用它的对话还能看，但不能再发消息；用它的定时任务会暂停，要换个专家再启用。",
    confirmText: "删除",
    danger: true,
  });
  if (!sure) return;
  try {
    await api(`/api/experts/${e.id}`, { method: "DELETE" });
    toast("已删除");
    void reload();
    void reloadExperts();
  } catch (err) {
    toast(err.message);
  }
}

function field(label, input, hint) {
  return h("div", { class: "field" }, h("span", {}, label), input, hint ? h("small", {}, hint) : null);
}

/** 编辑框里的一组字段，带个小标题。所有字段都藏起来时整组跟着藏（见 syncSections） */
function section(title, ...fields) {
  return h("section", { class: "form-section" }, h("h3", { class: "form-section-title" }, title), ...fields);
}

function syncSections(body) {
  for (const sec of body.querySelectorAll(".form-section")) {
    sec.hidden = [...sec.children].filter((c) => !c.classList.contains("form-section-title")).every((c) => c.hidden);
  }
}

/** Codex 扩展能力的勾选：本机能力只有管理员能勾，成员看得到但勾不了 */
function codexToolChecks(picked) {
  const admin = isAdmin();
  const boxes = CODEX_TOOLS.map((t) => {
    const locked = !!t.admin && !admin;
    const box = h("input", { type: "checkbox", checked: picked.includes(t.id) && !locked, disabled: locked });
    const el = h(
      "label",
      { class: `check-item${locked ? " disabled" : ""}`, title: locked ? "只有管理员能开" : t.hint },
      box,
      h("span", {}, t.label, t.admin ? h("em", { class: "check-tag" }, "管理员") : null),
      h("small", {}, t.hint),
    );
    return { id: t.id, box, el };
  });
  return {
    el: h("div", { class: "check-list grid perm-list" }, boxes.map((b) => b.el)),
    value: () => boxes.filter((b) => b.box.checked).map((b) => b.id),
  };
}

/** 一组勾选框：items [{ id, label, hint }]，返回 { el, value() } */
function checkList(items, picked, empty) {
  const boxes = items.map((it) => {
    const box = h("input", { type: "checkbox", checked: picked.includes(it.id) });
    return { id: it.id, box, el: h("label", { class: "check-item tool-check-item", title: [it.label, it.hint].filter(Boolean).join(" · ") }, box, h("span", {}, it.label), it.hint ? h("small", {}, it.hint) : null) };
  });
  return {
    el: boxes.length ? h("div", { class: "check-list" }, boxes.map((b) => b.el)) : h("div", { class: "muted" }, empty),
    value: () => boxes.filter((b) => b.box.checked).map((b) => b.id),
  };
}

/** e：编辑这个；preset：新建时预填（模板、复制） */
function openEditor(data, e, reload, preset) {
  const src = e ?? preset ?? {};
  const memos = expertMemoField(data.memoLibraries, e?.id);
  const name = h("input", { value: src.name ?? "", maxlength: "40", placeholder: "比如：证券观察员" });
  const avatar = avatarPicker(src, !e);
  const desc = h("input", { value: src.description ?? "", maxlength: "500", placeholder: "一句话说它是干什么的（选专家时、当子智能体时都看这句）" });
  const engine = h(
    "select",
    { disabled: !!e },
    data.engines.map((id) => h("option", { value: id, selected: id === (src.engine ?? data.engines[0]) }, ENGINE_LABEL[id] ?? id)),
  );
  const models = modelPicker(src);
  const prompt = h("textarea", { rows: 10, class: "skill-body-input", maxlength: "20000", placeholder: "人设、规则、输出格式。比如：每个数字都必须来自实时查询，查不到就说查不到……" });
  prompt.value = src.prompt ?? "";
  const basePrompt = h(
    "select",
    {},
    h("option", { value: "lean", selected: (src.basePrompt ?? "lean") === "lean" }, "只用上面的提示词（省 token，推荐）"),
    h("option", { value: "claude_code", selected: src.basePrompt === "claude_code" }, "追加在 Claude Code 原装提示词后面（写代码、干活更稳，每轮多约 1.6 万 token）"),
  );
  // 「追加在原装后面」的说法跟着引擎变：pi 的原装提示词很短
  const BASE_LABEL = {
    claude: "追加在 Claude Code 原装提示词后面（写代码、干活更稳，每轮多约 1.6 万 token）",
    pi: "追加在 pi 原装提示词后面（带上 pi 的工具用法和规则，每轮多约 600 token）",
  };
  const perms = permChecks(src);
  const codexTools = codexToolChecks(src.codexTools ?? []);
  let cwd = src.cwd ?? "";
  const cwdBtn = h("button", { type: "button", class: "btn task-cwd" });
  const showCwd = () => {
    cwdBtn.textContent = cwd ? baseName(cwd) : `${baseName(S.workspaceRoot) || "工作区"}（工作区根目录）`;
    cwdBtn.title = cwd || S.workspaceRoot || "";
  };
  showCwd();
  cwdBtn.onclick = () =>
    changeCwd({
      current: cwd || S.workspaceRoot || "",
      onPick: (p) => {
        cwd = p === S.workspaceRoot ? "" : p;
        showCwd();
      },
    });
  const memory = h("input", { type: "checkbox", checked: src.memory !== false });
  const shared = h("input", { type: "checkbox", checked: src.shared === true });
  const welcome = h("input", { value: src.welcome ?? "", maxlength: "500", placeholder: "新对话页上的那句话，比如：想了解哪只股票？" });
  const quick = h("textarea", { rows: 4, placeholder: "一行一个，新对话页上点一下就填进输入框。可以写成「标题｜提示词」，提示词里的 ___ 是要用户填的空" });
  quick.value = (src.quickPrompts ?? []).map((q) => (q.title && q.title !== q.prompt.slice(0, 20) ? `${q.title}｜${q.prompt}` : q.prompt)).join("\n");

  const skills = checkList(
    data.skills.map((s) => ({ id: s.id, label: s.name, hint: s.description })),
    src.skills ?? [],
    "还没有启用的技能（设置 → 助手 → 技能）",
  );
  const mcpBox = h("div");
  const subBox = h("div");
  let mcp = { value: () => src.mcp ?? [] };
  let subs = { value: () => src.subagents ?? [] };
  const renderEngineParts = () => {
    const eng = engine.value;
    const machine = (data.machineMcp?.[eng] ?? []).map((n) => ({ id: `${data.machinePrefix}${n}`, label: `${n}（本机）`, hint: "机器上配的 MCP，只有管理员能选" }));
    const keep = mcp.value();
    mcp = checkList(
      [...data.mcp.map((m) => ({ id: m.id, label: m.name, hint: m.description || mcpTypeLabel(m.type) })), ...machine],
      keep,
      "还没有 MCP（设置 → 助手 → MCP 里添加）",
    );
    fill(mcpBox, mcp.el);
    const keepSubs = subs.value();
    // 子智能体只有 Claude：自己的 Claude 专家，不能是自己
    subs = checkList(
      data.experts.filter((x) => x.editable !== false && x.engine === "claude" && x.id !== e?.id).map((x) => ({ id: x.id, label: !x.avatar && x.icon ? `${x.icon} ${x.name}` : x.name, hint: x.description })),
      keepSubs,
      "还没有别的 Claude 专家可以当子智能体",
    );
    fill(subBox, subs.el);
    subField.hidden = eng !== "claude";
    codexField.hidden = eng !== "codex";
    baseField.hidden = eng !== "claude" && eng !== "pi";
    if (BASE_LABEL[eng]) basePrompt.options[1].textContent = BASE_LABEL[eng];
    perms.setEngine(eng);
    syncSections(body);
    void models.load(eng);
  };
  const sync = () => {
    cwdField.hidden = perms.access() === "web";
    syncSections(body);
  };
  const cwdField = field("定时任务默认工作目录", cwdBtn, "定时任务未指定目录时使用。");
  const baseField = field("基础提示词", basePrompt);
  const subField = field("子智能体", subBox, "主专家可以把子任务派给它们（Agent 工具）。子智能体的权限不能超过主专家，只支持 Claude 专家");
  const codexField = field(
    "Codex 扩展能力",
    codexTools.el,
    "Codex 自带、专家默认关掉的能力（关着省 token）。标「管理员」的用的是这台机器上的浏览器、桌面和账号，只有管理员能开；共享给别人后，别人用时也不开",
  );
  engine.onchange = renderEngineParts;
  perms.onchange = sync;

  const body = h(
    "div",
    { class: "modal-body task-form expert-form" },
    section(
      "基本信息",
      h("div", { class: "row-fields avatar-row" }, field("头像", avatar.el), field("名字", name)),
      field("说明", desc),
      field("共享", h("label", { class: "check-item" }, shared, h("span", {}, "共享给所有账号")), "其他账号可在网页、飞书私聊和定时任务中使用；只有你能修改设定。取消共享后，其他人的旧对话保留但不能继续调用。子智能体也需要先共享。"),
    ),
    section(
      "模型和提示词",
      h("div", { class: "row-fields" }, field("引擎", engine, e ? "建好后不能换" : null), field("模型", models.model), field("思考程度", models.effort)),
      field("提示词", prompt, "agent-loft 会在后面自动补上：这个专家能做什么、不能做什么，今天的日期，记忆"),
      baseField,
    ),
    section(
      "权限和能力",
      field("权限", perms.el, "改文件包含读文件，跑命令包含改文件。什么都不勾就是只能聊天"),
      memos.el,
      cwdField,
      codexField,
    ),
    section(
      "工具",
      field("我的技能", skills.el, "只影响你的工具选择；共享后其他账号单独选择自己的技能"),
      field("我的 MCP", mcpBox, "只使用你的 MCP；共享后不会把你的 MCP 或凭据交给其他账号"),
      subField,
      field("记忆", h("label", { class: "check-item" }, memory, h("span", {}, "使用聊天者自己的个人记忆（需在设置 → 个人 → 记忆 → 记忆偏好开启）"))),
    ),
    section("新对话页", field("欢迎语", welcome), field("快捷提问", quick)),
  );
  renderEngineParts();
  sync();
  const save = h("button", { class: "btn primary" }, e ? "保存" : "创建");
  const close = modal({ editor: true, title: e ? `编辑 ${e.name}` : "新建专家", wide: true, tall: true, body, foot: h("div", { class: "modal-foot" }, save) });
  name.focus();
  save.onclick = async () => {
    const quickPrompts = quick.value
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const i = l.indexOf("｜") >= 0 ? l.indexOf("｜") : l.indexOf("|");
        return i > 0 ? { title: l.slice(0, i).trim(), prompt: l.slice(i + 1).trim() } : { title: "", prompt: l };
      });
    const payload = {
      name: name.value,
      shared: shared.checked,
      ...avatar.payload(),
      description: desc.value,
      engine: engine.value,
      model: models.model.value,
      effort: models.effort.value,
      prompt: prompt.value,
      basePrompt: basePrompt.value,
      access: perms.access(),
      cwd,
      webSearch: perms.checked("webSearch"),
      webFetch: perms.checked("webFetch"),
      skills: skills.value(),
      mcp: mcp.value(),
      subagents: engine.value === "claude" ? subs.value() : [],
      codexTools: engine.value === "codex" ? codexTools.value() : [],
      memory: memory.checked,
      memoAccess: memos.changes(),
      welcome: welcome.value,
      quickPrompts,
    };
    save.disabled = true;
    try {
      if (e) await api(`/api/experts/${e.id}`, { method: "PATCH", body: payload });
      else await api("/api/experts", { method: "POST", body: payload });
      close();
      toast(e ? "已保存，用它的对话下一条消息起生效" : "已创建，新建对话时就能选");
      void reload();
      void reloadExperts();
    } catch (err) {
      save.disabled = false;
      toast(err.message);
    }
  };
}

/**
 * 权限勾选：联网搜索、读网页、读文件、改文件、跑命令。
 * 文件那三项一级包含一级：勾上高的，低的跟着勾上；取消低的，高的跟着取消。读网页只有 Claude 能单独开关
 */
function permChecks(src) {
  const rank = FILE_LEVELS.indexOf(src.access ?? "web");
  const boxes = new Map();
  const api = { onchange: null };
  const items = PERMS.map((p) => {
    const checked = p.id === "webSearch" || p.id === "webFetch" ? src[p.id] !== false : FILE_LEVELS.indexOf(p.id) <= rank;
    const box = h("input", { type: "checkbox", checked });
    boxes.set(p.id, box);
    box.onchange = () => {
      const i = FILE_LEVELS.indexOf(p.id);
      if (i >= 0) {
        FILE_LEVELS.forEach((id, n) => {
          if (box.checked && n < i) boxes.get(id).checked = true;
          if (!box.checked && n > i) boxes.get(id).checked = false;
        });
      }
      api.onchange?.();
    };
    const el = h("label", { class: "check-item" }, box, h("span", {}, p.label), h("small", {}, p.hint));
    return { p, el };
  });
  return Object.assign(api, {
    el: h("div", { class: "check-list grid perm-list" }, items.map((x) => x.el)),
    // 藏起来的（Codex 的读网页）照旧按勾选状态存，和以前一样
    checked: (id) => boxes.get(id).checked,
    access: () => [...FILE_LEVELS].reverse().find((id) => boxes.get(id).checked) ?? "web",
    setEngine: (engine) => {
      // pi 没有自带的联网工具：要联网就给专家挂一个搜索 MCP
      for (const x of items) x.el.hidden = (!!x.p.claudeOnly && engine !== "claude") || (!!x.p.engines && !x.p.engines.includes(engine));
    },
  });
}

/** 头像图片缩成这么大的正方形（显示时最大 56px，留够高清屏的余量） */
const AVATAR_PX = 128;

/**
 * 头像：点一下选图片，居中裁成正方形、缩到 128px 再上传。没传时显示加号。
 * src.avatar 是已有头像的地址；isNew（复制一份）时把它读成 data URL 一起带上。
 * payload()：没动过就不带 avatar（服务端沿用），换了图片就带上新的 data URL
 */
function avatarPicker(src, isNew) {
  let value; // undefined = 没动过；data URL = 新的
  let shown = src.avatar || "";
  const preview = h("button", { type: "button", class: "avatar-preview", title: "上传头像", "aria-label": "上传头像" });
  const file = h("input", { type: "file", accept: "image/*", hidden: true });
  const refresh = () => {
    fill(preview, shown ? h("img", { src: shown, alt: "", draggable: "false" }) : icon("plus"));
  };
  preview.onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files?.[0];
    file.value = "";
    if (!f) return;
    try {
      value = shown = await squareImage(f, AVATAR_PX);
      refresh();
    } catch (err) {
      toast(err.message);
    }
  };
  // 复制一份：头像也带过去（新专家还没有自己的头像地址）
  if (src.avatar && isNew) {
    void fetch(src.avatar)
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => b && readDataUrl(b))
      .then((url) => {
        if (url && value === undefined) value = shown = url;
        refresh();
      })
      .catch(() => {});
  }
  refresh();
  return {
    el: h("div", { class: "avatar-field" }, preview, file),
    payload: () => (value === undefined ? {} : { avatar: value }),
  };
}

function readDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("读不了这张图片"));
    r.readAsDataURL(blob);
  });
}

/** 图片居中裁成正方形、缩到 size，转成 data URL（优先 WebP，浏览器不支持就是 PNG） */
async function squareImage(f, size) {
  if (!f.type.startsWith("image/")) throw new Error("请选一张图片");
  const url = URL.createObjectURL(f);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("读不了这张图片"));
      el.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = Math.min(size, side) || size;
    canvas.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
    const webp = canvas.toDataURL("image/webp", 0.9);
    return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------- MCP（设置里的一页） ----------

export async function mcpTab(panel) {
  const box = h("div", { class: "experts-page" }, h("span", { class: "spinner" }));
  fill(panel, box);
  const load = async () => {
    let data;
    try {
      data = await api("/api/mcp");
    } catch (err) {
      fill(box, h("div", { class: "error-text" }, err.message));
      return;
    }
    if (!box.isConnected) return;
    renderMcp(box, data, load);
  };
  await load();
}

function mcpTypeLabel(type) {
  return type === "stdio" ? "本机进程" : type.toUpperCase();
}

/** 这个账号能不能添加本机进程（stdio）MCP：只有管理员 */
let canStdio = true;

function renderMcp(box, data, reload) {
  canStdio = data.stdio !== false;
  fill(
    box,
    h(
      "div",
      { class: "skills-head" },
      h(
        "p",
        { class: "skill-note" },
        "MCP 服务提供查数据、调接口等工具。这里加好后，自定义专家在「专家」里勾选；内置的 Claude Code / Codex 在「专家」页内置卡片的「设置」中选择。可以把自己的 MCP 共享给所有账号：别人拿到的是地址、命令这些设置，标成密钥的项各自填自己的值，你的密钥不会给出去；别人用共享的 MCP 时，调用工具前都会先询问。" +
          (canStdio ? "" : "本机进程（stdio）会在服务器上直接执行命令，只有管理员能添加。"),
      ),
      h("div", { class: "skill-head-btns" }, h("button", { class: "btn primary", onclick: () => openMcpEditor(null, reload) }, icon("plus"), "添加")),
    ),
    data.servers.length
      ? h(
          "div",
          { class: "task-list" },
          data.servers.map((s) => {
            const secrets = [...(s.env ?? []), ...(s.headers ?? [])].filter((p) => p.secret);
            const open = () => (s.mine ? openMcpEditor(s, reload) : secrets.length ? openMcpValues(s, secrets, reload) : null);
            const more = h("button", { class: "icon-btn", title: "更多" }, icon("more"));
            more.onclick = () =>
              showMenu(
                more,
                s.mine
                  ? [{ label: "编辑…", onclick: () => openMcpEditor(s, reload) }, "sep", { label: "删除", danger: true, onclick: () => removeMcp(s, reload) }]
                  : [{ label: secrets.length ? "填写我的密钥…" : "不需要填写密钥", onclick: () => secrets.length && openMcpValues(s, secrets, reload) }],
              );
            const missing = !s.mine && secrets.some((p) => !p.set);
            return h(
              "div",
              { class: "task-card skill-card" },
              h("div", { class: "task-top" }, h("button", { class: "task-title skill-name", onclick: open }, s.name), more),
              h(
                "div",
                { class: "task-meta" },
                s.mine ? (s.shared ? h("span", {}, "已共享给所有人") : null) : h("span", {}, `${s.ownerName} 共享`),
                h("span", {}, mcpTypeLabel(s.type)),
                h("span", { class: "mono" }, s.type === "stdio" ? [s.command, ...s.args].join(" ") : s.url),
                !s.runnable ? h("span", { class: "skill-warn" }, "已停用：本机进程只有管理员能用，请改用 HTTP 或删除") : null,
                missing ? h("span", { class: "skill-warn" }, "密钥没填") : null,
                s.ask || !s.mine ? h("span", {}, "调用前询问") : null,
                h("span", {}, s.usedBy.length ? `${s.usedBy.join("、")} 在用` : "还没有专家用它"),
              ),
              s.description ? h("div", { class: "task-prompt" }, s.description) : null,
            );
          }),
        )
      : h("div", { class: "tasks-empty" }, h("div", { class: "t" }, "还没有 MCP"), h("div", { class: "s" }, "点「添加」：本机进程（比如 npx -y some-mcp、python -m server）或者 HTTP 地址。")),
  );
}

/** 别人共享的 MCP：填自己的密钥（作者的不会给你） */
function openMcpValues(s, secrets, reload) {
  const rows = secrets.map((p) => {
    const input = h("input", { type: "password", autocomplete: "off", spellcheck: "false", placeholder: p.set ? "已填写（不显示），留空不改" : "填你自己的值" });
    const clear = p.set ? h("button", { type: "button", class: "btn ghost", onclick: () => ((input.dataset.clear = "1"), (input.value = ""), (clear.hidden = true)) }, "清除") : null;
    return { p, input, el: h("div", { class: "field" }, h("span", {}, h("code", {}, p.name)), h("div", { class: "skill-var-row" }, input, clear)) };
  });
  const save = h("button", { class: "btn primary" }, "保存");
  const close = modal({
    editor: true,
    title: `${s.name} 的密钥`,
    body: h("div", { class: "modal-body task-form" }, h("p", { class: "skill-note" }, `${s.ownerName} 共享的 MCP。这些值只给你自己的会话用，作者看不到；不填就不带这一项。`), rows.map((r) => r.el)),
    foot: h("div", { class: "modal-foot" }, save),
  });
  rows[0]?.input.focus();
  save.onclick = async () => {
    const values = {};
    for (const r of rows) {
      if (r.input.value) values[r.p.name] = r.input.value;
      else if (r.input.dataset.clear === "1") values[r.p.name] = null;
    }
    if (!Object.keys(values).length) return close();
    save.disabled = true;
    try {
      await api(`/api/mcp/${s.id}/values`, { method: "PUT", body: { values } });
      close();
      toast("已保存，新消息起生效");
      void reload();
    } catch (err) {
      save.disabled = false;
      toast(err.message);
    }
  };
}

async function removeMcp(s, reload) {
  const sure = await confirmDialog({
    title: `删除 MCP「${s.name}」？`,
    message: s.usedBy.length ? `${s.usedBy.join("、")} 正在用它，删了以后这些专家就没有它的工具了。` : "删除后找不回来。",
    confirmText: "删除",
    danger: true,
  });
  if (!sure) return;
  try {
    await api(`/api/mcp/${s.id}`, { method: "DELETE" });
    toast("已删除");
    void reload();
  } catch (err) {
    toast(err.message);
  }
}

/** 环境变量 / 请求头：一行一个，名字、值、是不是密钥。已经填过的密钥不回显，留空就是不改 */
function pairsEditor(list, what) {
  const rows = h("div", { class: "pairs" });
  const add = (p = {}) => {
    const name = h("input", { value: p.name ?? "", placeholder: what === "env" ? "变量名" : "请求头", spellcheck: "false" });
    const value = h("input", { value: p.secret ? "" : (p.value ?? ""), placeholder: p.secret && p.set ? "已填，留空不改" : "值", type: p.secret ? "password" : "text", spellcheck: "false" });
    const secret = h("input", { type: "checkbox", checked: !!p.secret });
    secret.onchange = () => (value.type = secret.checked ? "password" : "text");
    const del = h("button", { class: "icon-btn", title: "删除", type: "button" }, icon("x"));
    const row = h("div", { class: "pair-row" }, name, value, h("label", { class: "check-item", title: "密钥：网页上不回显" }, secret, h("span", {}, "密钥")), del);
    row.read = () => ({ name: name.value.trim(), value: value.value, secret: secret.checked });
    del.onclick = () => row.remove();
    rows.append(row);
  };
  for (const p of list ?? []) add(p);
  return {
    el: h("div", {}, rows, h("button", { class: "btn small", type: "button", onclick: () => add() }, icon("plus"), what === "env" ? "加环境变量" : "加请求头")),
    value: () => [...rows.children].map((r) => r.read()).filter((p) => p.name),
  };
}

function openMcpEditor(s, reload) {
  const name = h("input", { value: s?.name ?? "", disabled: !!s, placeholder: "小写字母、数字、- 和 _，比如 akshare", spellcheck: "false" });
  const desc = h("input", { value: s?.description ?? "", maxlength: "500", placeholder: "它提供什么工具（给自己看）" });
  const type = h(
    "select",
    { disabled: !!s },
    canStdio || s?.type === "stdio" ? h("option", { value: "stdio", selected: (s?.type ?? (canStdio ? "stdio" : "http")) === "stdio" }, "本机进程（stdio）") : null,
    h("option", { value: "http", selected: (s?.type ?? (canStdio ? "stdio" : "http")) === "http" }, "HTTP 地址"),
    h("option", { value: "sse", selected: s?.type === "sse" }, "SSE 地址"),
  );
  const command = h("input", { value: s?.command ?? "", placeholder: "比如 npx、python、/usr/local/bin/xxx-mcp", spellcheck: "false" });
  const args = h("textarea", { rows: 3, placeholder: "一行一个参数，比如：\n-y\n@modelcontextprotocol/server-fetch", spellcheck: "false" });
  args.value = (s?.args ?? []).join("\n");
  const url = h("input", { value: s?.url ?? "", placeholder: "https://example.com/mcp", spellcheck: "false" });
  const env = pairsEditor(s?.env, "env");
  const headers = pairsEditor(s?.headers, "header");
  const ask = h("input", { type: "checkbox", checked: !!s?.ask });
  const shared = h("input", { type: "checkbox", checked: !!s?.shared });
  const stdioPart = h("div", { class: "field-group" }, field("命令", command), field("参数", args), field("环境变量", env.el, "比如 API 密钥。标成密钥的网页上不回显，只交给这个 MCP 进程，agent 看不到"));
  const httpPart = h("div", { class: "field-group" }, field("地址", url), field("请求头", headers.el, "比如 Authorization: Bearer xxx。标成密钥的网页上不回显"));
  const sync = () => {
    stdioPart.hidden = type.value !== "stdio";
    httpPart.hidden = type.value === "stdio";
  };
  type.onchange = sync;
  sync();
  const body = h(
    "div",
    { class: "modal-body task-form" },
    field("名字", name, s ? "建好后不能改" : "工具在 agent 里叫 mcp__名字__工具名"),
    field("说明", desc),
    field("类型", type),
    stdioPart,
    httpPart,
    field("授权", h("label", { class: "check-item" }, ask, h("span", {}, "调用它的工具前先问我（不勾就直接用：这是你自己给专家挂的）"))),
    field(
      "共享",
      h("label", { class: "check-item" }, shared, h("span", {}, "共享给所有账号")),
      "别人拿到命令、地址和普通的环境变量 / 请求头；标成「密钥」的项各自填自己的值，你填的不会给出去。取消共享后别人填的值一起删掉",
    ),
  );
  const save = h("button", { class: "btn primary" }, s ? "保存" : "添加");
  const close = modal({ editor: true, title: s ? `编辑 ${s.name}` : "添加 MCP", wide: true, body, foot: h("div", { class: "modal-foot" }, save) });
  (s ? desc : name).focus();
  save.onclick = async () => {
    const payload = {
      description: desc.value,
      ask: ask.checked,
      shared: shared.checked,
      ...(type.value === "stdio"
        ? {
            command: command.value,
            args: args.value
              .split("\n")
              .map((a) => a.trim())
              .filter(Boolean),
            env: env.value(),
          }
        : { url: url.value, headers: headers.value() }),
    };
    save.disabled = true;
    try {
      if (s) await api(`/api/mcp/${s.id}`, { method: "PATCH", body: payload });
      else await api("/api/mcp", { method: "POST", body: { name: name.value.trim().toLowerCase(), type: type.value, ...payload } });
      close();
      toast(s ? "已保存，用它的专家下一条消息起生效" : "已添加，到「专家」里给专家勾上");
      void reload();
    } catch (err) {
      save.disabled = false;
      toast(err.message);
    }
  };
}
