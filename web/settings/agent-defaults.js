import { fill, h, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { expertMemoField } from "../lib/memo-access.js";
import { checkList, machineTools } from "../lib/tool-picker.js";
import { engineLabels } from "./tabs.js";
import { isAdmin, S } from "../state.js";
import { renderContext } from "../views/topbar.js";
import { DEFAULT_LEVELS, engineSupports, permissionDescription, PERMISSIONS } from "../lib/permission.js";
import { field, saveButton, settingsLink } from "./common.js";

// ---------- 内置 Agent 的默认设置（设置 → 智能体 → 专家与引擎 → 内置卡片上的「设置」） ----------
// 默认模型 / 思考程度：整台服务器的（config），只有管理员能改；
// 默认权限、默认加载的技能和 MCP：每个人自己的（/api/agents/defaults），单独保存，互不覆盖。

/** 设置里的默认权限「跟随」时实际是什么 */
const FOLLOW_LABEL = { claude: "跟随 Claude Code（逐次询问）", codex: "跟随沙箱设置", workbuddy: "跟随 WorkBuddy（逐次询问）", trae: "跟随 TRAE（只读，写入需审批）", agy: "跟随 Antigravity 权限设置", dsh: "跟随 dsh（工作区可写，越界才问）", pi: "跟随 pi（逐次询问）" };

/** 技能 / MCP：「跟随」或者「指定加载」+ 勾选 */
function loadPicker(label, items, selected, inheritLabel) {
  const mode = h(
    "select",
    { "aria-label": label },
    ...(inheritLabel ? [h("option", { value: "inherit", selected: selected === null }, inheritLabel)] : []),
    h("option", { value: "pick", selected: selected !== null }, "指定加载（可全部取消）"),
  );
  const list = checkList(items, selected, "暂无可选项，请先在设置中添加", { keepMissing: true });
  const sync = () => {
    list.el.hidden = mode.value !== "pick";
  };
  mode.addEventListener("change", sync);
  sync();
  return {
    el: h("div", { class: "field" }, h("span", {}, label), mode, list.el),
    value: () => (mode.value === "inherit" ? null : list.value()),
  };
}

export async function defaultsTab(page, section) {
  const engine = section.split("-")[0];
  const label = engineLabels[engine];
  const form = h("div", { class: "settings-stack builtin-agent-defaults", "data-form": "" });
  page.append(form);
  const data = await api("/api/agents/defaults");
  const prefs = data.agents[engine];
  if (!prefs) {
    fill(form, h("p", { class: "muted" }, `没有 ${label} 的使用权限，请联系管理员。`));
    return;
  }

  const skills = loadPicker(`${label} 技能`, data.skills, prefs.skills, "全部已启用的个人技能（含以后新增）");
  const memos = expertMemoField(data.memoLibraries, engine);
  const machine = machineTools(data, engine);
  const mcp = loadPicker(`${label} MCP`, [...data.mcp, ...machine], prefs.mcp, data.machineMcp && engine !== "agy" && engine !== "trae" ? "沿用机器上的 MCP 配置" : null);
  const machineSkills = h("input", { type: "checkbox", checked: prefs.machineSkills });
  // 成员最高到自动改文件；自动判断只有 Claude 有
  const levels = DEFAULT_LEVELS.filter((l) => engineSupports(engine, l) && (l !== "auto" || isAdmin()));
  const permission = h(
    "select",
    { "aria-label": `${label} 默认权限` },
    h("option", { value: "", selected: !prefs.permission }, FOLLOW_LABEL[engine] ?? "跟随默认"),
    levels.map((l) => h("option", { value: l, selected: l === prefs.permission }, `${PERMISSIONS[l].label}：${permissionDescription(engine, l)}`)),
  );

  permission.dataset.section = engine;
  skills.el.dataset.section = engine + "-skills";
  mcp.el.dataset.section = engine + "-mcp";
  memos.el.dataset.section = engine + "-memos";
  const save = saveButton(async () => {
    const values = {
      permission: permission.value || null,
      skills: skills.value(),
      machineSkills: machineSkills.checked,
      ...(engine === "trae" ? {} : { mcp: mcp.value(), memoAccess: memos.changes() }),
    };
    const res = await api("/api/agents/defaults", {
      method: "PUT", body: { agents: { [engine]: values } },
    });
    S.defaultPermission = { ...S.defaultPermission, [engine]: res.agents?.[engine]?.permission ?? null };
    memos.commit();
    renderContext();
    toast("已保存，下次发消息生效");
  }, `保存 ${label} 默认设置`);
  form.append(
    h("div", { class: "section" },
      h("h4", {}, "新对话"),
      field("默认权限", permission,
        "未单独选择权限的对话沿用此设置，可随时用输入框里的盾牌按钮更改。自定义专家受各自的权限上限约束。定时任务的专用对话沿用任务设置。"),
    ),
    h("div", { class: "section" },
      h("h4", {}, "默认加载"),
      h("p", { class: "settings-note" }, "此处只影响你使用这个内置专家时加载的工具。自定义专家的工具单独选择。"),
      skills.el,
      data.machineMcp && engine !== "agy" && engine !== "trae" ? h("label", { class: "check-item" }, machineSkills, "同时加载机器上的技能") : null,
      engine === "trae" ? null : mcp.el,
      engine === "trae" ? null : memos.el,
      h("small", {}, engine === "trae" ? "TRAE 使用原生工具，此驱动未挂载 Loft MCP。" : "技能和 MCP 可分别全部取消。记忆、定时任务、技能管理等系统工具仍按功能设置提供。"),
    ),
    h("div", { class: "row" }, save),
  );
  page.append(h("div", { class: "settings-related" }, settingsLink("skills", "管理技能"),
    engine !== "trae" && settingsLink("mcp", "管理 MCP 服务")));
}
