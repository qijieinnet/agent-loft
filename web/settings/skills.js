import { fill, h, icon, starsLoader, toast } from "../lib/dom.js";
import { loadError, settingsLink } from "./common.js";
import { api } from "../lib/api.js";
import { renderMarkdown } from "../lib/markdown.js";
import { confirmDialog, modal, showMenu } from "../lib/overlay.js";

// ---------- 技能（设置里的一页） ----------
// 我的技能：自己建的和安装的；共享技能：别人分享给自己的，可查看、安装；管理员另有「本机技能」。
// 技能有变化时服务端推 { t: "skills" }（lib/ws.js 转成 aim:skills 事件），这一页开着就重新拉。

const K = { data: null, tab: "mine", query: "", token: 0, reloadTimer: 0, box: null };

const SHARED = { private: "仅自己可见", users: "共享给指定用户", all: "所有人可见" };

export async function skillsTab(panel, section) {
  K.tab = section === "shared" ? "shared" : "mine";
  K.query = "";
  K.box = h("div", { class: "skills-page" }, h("div", { class: "section" }, h("h4", {}, "技能"), h("span", { class: "spinner" })));
  fill(panel, K.box);
  await reload();
}

/** 这一页还开着（没关设置、没切到别的标签页） */
const showing = () => !!K.box?.isConnected;

async function reload() {
  const my = ++K.token;
  try {
    const data = await api("/api/skills");
    if (my !== K.token || !showing()) return;
    K.data = data;
    render();
  } catch (err) {
    if (my === K.token && showing()) fill(K.box, loadError(err, reload));
  }
}

document.addEventListener("aim:skills", () => {
  if (!showing()) return;
  clearTimeout(K.reloadTimer);
  K.reloadTimer = setTimeout(() => void reload(), 300);
});

function mine() {
  return K.data.skills.filter((s) => s.installed).sort((a, b) => a.name.localeCompare(b.name));
}

function shared() {
  return K.data.skills.filter((s) => !s.mine).sort((a, b) => a.name.localeCompare(b.name));
}

function matches(s) {
  const q = K.query.trim().toLowerCase();
  return !q || s.name.toLowerCase().includes(q) || (s.description ?? "").toLowerCase().includes(q) || (s.ownerName ?? "").toLowerCase().includes(q);
}

function render() {
  const tabs = [
    ["mine", `我的技能 ${mine().length}`],
    ["shared", `共享技能 ${shared().length}`],
    ...(K.data.machine ? [["machine", `本机技能 ${K.data.machine.length}`]] : []),
  ];
  const search = h("input", { class: "skill-search", type: "search", "aria-label": "搜索技能", placeholder: "搜索名称、说明或作者", value: K.query });
  search.oninput = () => {
    K.query = search.value;
    fill(listBox, renderList());
  };
  const listBox = h("div", { class: "skill-list-box" }, renderList());
  fill(
    K.box,
    h(
      "div",
      { class: "skills-head" },
      h(
        "p",
        { class: "skill-note" },
        "新建、上传或安装共享技能。共享技能的变量由每人单独填写。在「专家与引擎」中选择每个专家加载的技能。",
      ),
      h(
        "div",
        { class: "skill-head-btns" },
        settingsLink("experts", "选择加载的专家"),
        h("button", { class: "btn", "data-section": "upload", onclick: () => pickUpload() }, "上传"),
        h("button", { class: "btn primary", onclick: () => openEditor() }, icon("plus"), "新建"),
      ),
    ),
    h(
      "div",
      { class: "skill-tabs" },
      tabs.length
        ? h(
            "div",
            { class: "seg" },
            tabs.map(([id, label]) =>
              h(
                "button",
                {
                  "data-section": K.tab === id ? id : null,
                  "aria-pressed": String(K.tab === id),
                  class: K.tab === id ? "on" : "",
                  onclick: () => {
                    if (K.tab === id) return;
                    K.tab = id;
                    K.query = "";
                    render();
                    K.box.querySelector(".seg [aria-pressed=true]")?.focus({ preventScroll: true });
                  },
                },
                label,
              ),
            ),
          )
        : null,
      search,
    ),
    listBox,
  );
}

function renderList() {
  if (K.tab === "machine") {
    const list = K.data.machine.filter((m) => matches({ ...m, ownerName: "" }));
    return [
      h("p", { class: "skill-note" }, "这台机器上原有的技能（~/.claude/skills、~/.agents/skills 等）。只有管理员的会话能用。要共享给别人，请在「我的技能」中新建或上传技能包，再设置共享范围。"),
      list.length ? h("div", { class: "task-list" }, list.map(machineCard)) : h("div", { class: "skill-empty" }, "没有找到"),
    ];
  }
  if (K.tab === "shared") {
    const list = shared().filter(matches);
    return [
      h("p", { class: "skill-note" }, "这里是其他用户共享给你的技能。安装前可点开查看说明和附带文件；作者改了内容后，要你看过并确认新版才会继续加载，撤回共享后将无法再用。变量和密钥使用你自己填写的值。"),
      list.length ? h("div", { class: "task-list" }, list.map(sharedCard)) : h("div", { class: "skill-empty" }, K.query ? "没有找到" : "还没有别人共享给你的技能"),
    ];
  }
  const list = mine().filter(matches);
  if (list.length) return h("div", { class: "task-list" }, list.map(mineCard));
  if (K.query) return h("div", { class: "skill-empty" }, "没有找到");
  return h(
    "div",
    { class: "tasks-empty" },
    h("div", { class: "t" }, "还没有技能"),
    h("div", { class: "s" }, "点「新建」写一个，「上传」一个技能包（.zip / .skill / SKILL.md / 文件夹），或者在对话里让 agent「把刚才的做法存成技能」。"),
  );
}

// ---------- 卡片 ----------

/** 变量：几个、缺几个必填的 */
function varsState(s) {
  if (!s.vars.length) return null;
  const missing = s.vars.filter((v) => v.required && !K.data.vars[v.name]?.set);
  const pending = s.vars.filter((v) => s.hosts?.[v.name]?.pending?.length);
  if (missing.length) return h("span", { class: "skill-warn" }, `${missing.length} 个变量没填`);
  if (pending.length) return h("span", { class: "skill-warn" }, "密钥的发送地址待确认");
  return h("span", {}, `${s.vars.length} 个变量`);
}

/** 要去「填写变量」处理的：必填的没填，或者受保护密钥的地址待确认 */
function varsNeedAttention(s) {
  return s.vars.some((v) => (v.required && !K.data.vars[v.name]?.set) || s.hosts?.[v.name]?.pending?.length);
}

function mineCard(s) {
  const toggle = h("input", { type: "checkbox", checked: s.enabled });
  toggle.onchange = async () => {
    try {
      await api(`/api/skills/${s.id}/enable`, { method: "POST", body: { on: toggle.checked } });
      toast(toggle.checked ? "已启用" : "已停用");
      void reload();
    } catch (err) {
      toggle.checked = !toggle.checked;
      toast(err.message);
    }
  };
  const more = h("button", { class: "icon-btn", title: "更多" }, icon("more"));
  more.onclick = () =>
    showMenu(more, [
      { label: "查看", onclick: () => openDetail(s) },
      ...(s.vars.length ? [{ label: "填写变量…", onclick: () => openVars(s) }] : []),
      ...(s.mine
        ? [
            { label: "编辑…", onclick: () => openEditor(s) },
            { label: "共享…", onclick: () => openSharing(s) },
            { label: "用文件替换…", onclick: () => pickUpload(s) },
          ]
        : []),
      "sep",
      s.mine
        ? { label: "删除", danger: true, onclick: () => removeSkill(s) }
        : { label: "卸载", danger: true, onclick: () => uninstall(s) },
    ]);
  return h(
    "div",
    { class: `task-card skill-card${s.enabled ? "" : " off"}` },
    h(
      "div",
      { class: "task-top" },
      h("button", { class: "task-title skill-name", title: "查看", onclick: () => openDetail(s) }, s.name),
      h("label", { class: "switch", title: s.enabled ? "已启用，点击停用" : "已停用，点击启用" }, toggle, h("span", { class: "slider" })),
      more,
    ),
    h(
      "div",
      { class: "task-meta" },
      h("span", {}, s.mine ? "我建的" : `${s.ownerName} 建的`),
      s.mine && SHARED[s.visibility] ? h("span", {}, SHARED[s.visibility]) : null,
      s.mine && s.installs ? h("span", {}, `${s.installs} 人安装`) : null,
      s.source === "agent" ? h("span", {}, "agent 生成") : null,
      s.updatePending ? h("span", { class: "skill-warn" }, "作者已更新，待确认") : null,
      varsState(s),
    ),
    h("div", { class: "task-prompt" }, s.description),
    s.updatePending
      ? h("button", { class: "task-run", onclick: () => openDetail(s) }, "作者更新了内容，查看并确认后才会继续加载 →")
      : varsNeedAttention(s)
      ? h("button", { class: "task-run", onclick: () => openVars(s) }, s.vars.some((v) => v.required && !K.data.vars[v.name]?.set) ? "填写变量后才能正常使用 →" : "确认密钥的发送地址 →")
      : null,
  );
}

function sharedCard(s) {
  const install = s.canInstall ? h("button", { class: "btn primary", onclick: () => installShared(s, install) }, "安装") : null;
  return h(
    "div",
    { class: "task-card skill-card" },
    h("div", { class: "task-top" },
      h("button", { class: "task-title skill-name", title: "查看", onclick: () => openDetail(s) }, s.name),
      s.installed ? h("span", { class: "badge" }, s.updatePending ? "已安装 · 有更新待确认" : s.enabled ? "已安装" : "已安装 · 已停用") : install,
      s.canDelete ? h("button", { class: "btn", onclick: () => removeSkill(s) }, "下架") : null,
    ),
    h("div", { class: "task-meta" }, h("span", {}, `${s.ownerName} 建的`), h("span", {}, s.canInstall ? SHARED[s.visibility] : "分享给了别人（管理员可查看、下架）"), s.vars.length ? h("span", {}, `${s.vars.length} 个变量`) : null),
    h("div", { class: "task-prompt" }, s.description),
  );
}

function machineCard(m) {
  return h(
    "div",
    { class: "task-card skill-card" },
    h("div", { class: "task-top" }, h("button", { class: "task-title skill-name", onclick: () => openMachine(m) }, m.name), h("span", { class: "badge" }, m.agents.map((a) => (a === "claude" ? "Claude" : "Codex")).join(" · "))),
    h("div", { class: "task-meta" }, h("span", { title: m.dir }, m.dir)),
    h("div", { class: "task-prompt" }, m.description || "（没有说明）"),
  );
}

// ---------- 操作 ----------

async function installShared(s, button) {
  button.disabled = true;
  try {
    const installed = await api(`/api/skills/${s.id}/install`, { method: "POST", body: { on: true } });
    toast(`已安装 ${s.name}`);
    await reload();
    if (varsNeedAttention(installed)) openVars(installed);
    return true;
  } catch (err) {
    button.disabled = false;
    toast(err.message);
    return false;
  }
}

async function uninstall(s) {
  const sure = await confirmDialog({
    title: `卸载「${s.name}」？`,
    message: `这是 ${s.ownerName} 建的技能。卸载后不再加载；只要作者仍共享给你，就可以在「共享技能」中重新安装。`,
    confirmText: "卸载",
    danger: true,
  });
  if (!sure) return;
  try {
    await api(`/api/skills/${s.id}/install`, { method: "POST", body: { on: false } });
    toast(`已卸载 ${s.name}`);
    void reload();
  } catch (err) {
    toast(err.message);
  }
}

async function removeSkill(s) {
  const sure = await confirmDialog({
    title: `${s.mine ? "删除" : "下架"}技能「${s.name}」？`,
    message: `删除后找不回来${s.mine ? s.installs ? `，装了它的 ${s.installs} 个人也用不了了` : "" : "，作者和安装它的用户也将无法使用"}。`,
    confirmText: s.mine ? "删除" : "下架",
    danger: true,
  });
  if (!sure) return;
  try {
    await api(`/api/skills/${s.id}`, { method: "DELETE" });
    toast("已删除");
    void reload();
  } catch (err) {
    toast(err.message);
  }
}

// ---------- 查看 ----------

async function openDetail(s) {
  const body = h("div", { class: "modal-body skill-detail" }, starsLoader());
  const foot = h("div", { class: "modal-foot" });
  const close = modal({ title: s.name, body, foot, wide: true });
  let d;
  try {
    d = await api(`/api/skills/${s.id}`);
  } catch (err) {
    fill(body, h("div", { class: "error-text" }, err.message));
    return;
  }
  if (d.mine) foot.append(h("button", { class: "btn", onclick: () => (close(), openSharing(d)) }, "共享…"));
  else if (d.updatePending) {
    const accept = h("button", { class: "btn primary" }, "确认使用新版");
    accept.onclick = async () => {
      accept.disabled = true;
      try {
        const next = await api(`/api/skills/${d.id}/accept`, { method: "POST", body: {} });
        toast("已确认，新消息起加载新版");
        close();
        await reload();
        if (varsNeedAttention(next)) openVars(next);
      } catch (err) {
        accept.disabled = false;
        toast(err.message);
      }
    };
    foot.append(accept);
  } else if (!d.installed && d.canInstall) {
    const install = h("button", { class: "btn primary", onclick: async () => { if (await installShared(d, install)) close(); } }, "安装");
    foot.append(install);
  }
  const filePreview = h("div", { class: "skill-file-preview" });
  fill(
    body,
    h(
      "div",
      { class: "task-meta" },
      h("span", {}, d.mine ? "我建的" : `${d.ownerName} 建的`),
      h("span", {}, SHARED[d.visibility]),
      h("span", {}, `更新于 ${new Date(d.updatedAt).toLocaleString()}`),
    ),
    d.updatePending
      ? h("p", { class: "skill-pending" }, "作者在你安装之后改过这个技能（说明、附带文件或变量）。下面是现在的内容，看过没问题再点「确认使用新版」；确认之前你的会话不会加载它。")
      : null,
    h("p", { class: "skill-desc" }, d.description),
    d.vars.length
      ? h(
          "div",
          { class: "skill-section" },
          h("h4", {}, "变量"),
          h(
            "ul",
            { class: "skill-vars" },
            d.vars.map((v) =>
              h(
                "li",
                {},
                h("code", {}, v.name),
                v.required ? h("span", { class: "badge" }, "必填") : null,
                v.secret ? h("span", { class: "badge" }, v.hosts?.length ? `受保护：只发往 ${v.hosts.join("、")}` : "密钥") : null,
                K.data.vars[v.name]?.set ? h("span", { class: "badge ok" }, "已填") : null,
                v.description ? h("span", { class: "skill-var-desc" }, v.description) : null,
              ),
            ),
          ),
          d.installed ? h("button", { class: "btn", onclick: () => openVars(d) }, "填写变量…") : null,
        )
      : null,
    h("div", { class: "skill-section" }, h("h4", {}, "SKILL.md"), h("div", { class: "skill-md" }, renderMarkdown(d.body))),
    d.files.length
      ? h(
          "div",
          { class: "skill-section" },
          h("h4", {}, `附带文件（${d.files.length}）`),
          h(
            "div",
            { class: "skill-files" },
            d.files.map((f) =>
              h(
                "button",
                {
                  class: "skill-file",
                  onclick: async () => {
                    try {
                      const r = await api(`/api/skills/${s.id}/file?path=${encodeURIComponent(f.path)}`);
                      fill(filePreview, h("div", { class: "skill-file-name" }, f.path), r.text === null ? h("div", { class: "skill-note" }, "二进制文件，不预览") : h("pre", {}, r.text));
                    } catch (err) {
                      toast(err.message);
                    }
                  },
                },
                h("code", {}, f.path),
                h("span", {}, sizeText(f.size)),
              ),
            ),
          ),
          filePreview,
        )
      : null,
  );
}

async function openMachine(m) {
  const body = h("div", { class: "modal-body skill-detail" }, starsLoader());
  modal({ title: m.name, body, wide: true });
  try {
    const d = await api(`/api/skills/machine?name=${encodeURIComponent(m.name)}`);
    fill(body, h("div", { class: "task-meta" }, h("span", {}, d.dir)), h("pre", { class: "skill-raw" }, d.skillMd));
  } catch (err) {
    fill(body, h("div", { class: "error-text" }, err.message));
  }
}

function sizeText(n) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ---------- 变量 ----------

/** 填这个技能要用的变量。值按名字存，几个技能用同一个名字就共用一个值 */
function openVars(s) {
  const rows = s.vars.map((v) => {
    const cur = K.data.vars[v.name];
    const input = h("input", {
      type: v.secret ? "password" : "text",
      autocomplete: "off",
      spellcheck: "false",
      placeholder: cur?.set ? (v.secret ? "已填写（不显示），留空不改" : "") : v.required ? "必填" : "可不填",
      value: cur?.value ?? "",
    });
    const clear = cur?.set ? h("button", { type: "button", class: "btn ghost", onclick: () => ((input.value = ""), (input.dataset.clear = "1"), (clear.hidden = true)) }, "清除") : null;
    // 受保护的密钥：agent 看不到值，只能经 agent-loft 发往这些地址；作者改了地址要这里再确认
    const hosts = s.hosts?.[v.name];
    const guard = v.secret && v.hosts?.length
      ? h("small", { class: "skill-guard" }, `受保护：agent 看不到这个值，只能通过 agent-loft 代发请求。${cur?.set && hosts?.allowed?.length ? `这个技能可以发往 ${hosts.allowed.join("、")}。` : `填写即表示同意这个技能发往 ${v.hosts.join("、")}（别的技能声明的地址要在各自的变量页里另外确认）。`}`)
      : cur?.guarded
        ? h("small", { class: "skill-guard" }, "这个值是按受保护的密钥填的，不会作为环境变量交给 agent。要当普通变量用，请在这里重新填写。")
        : null;
    const r = { v, input, approve: false };
    const pending = hosts?.pending?.length
      ? h(
          "div",
          { class: "skill-pending" },
          `这个技能要把 ${v.name} 发往还没确认过的地址：${hosts.pending.join("、")}。确认之前，不会发往这些地址。`,
          h("button", { type: "button", class: "btn small", onclick: (e) => ((r.approve = true), (e.currentTarget.textContent = "保存后生效"), (e.currentTarget.disabled = true)) }, "确认"),
        )
      : null;
    r.el = h("div", { class: "field" }, h("span", {}, h("code", {}, v.name), v.required ? " *" : ""), h("div", { class: "skill-var-row" }, input, clear), v.description ? h("small", {}, v.description) : null, guard, pending);
    return r;
  });
  const save = h("button", { class: "btn primary" }, "保存");
  const close = modal({
    editor: true,
    title: `${s.name} 的变量`,
    body: h(
      "div",
      { class: "modal-body task-form" },
      h(
        "p",
        { class: "skill-note" },
        "只给你自己的会话用。普通变量作为环境变量注入能跑命令的专家的会话，agent 能读到值；标了「受保护」的密钥 agent 看不到，只能让 agent-loft 代发到指定地址。几个技能用同一个变量名时共用一个值。",
      ),
      rows.map((r) => r.el),
    ),
    foot: h("div", { class: "modal-foot" }, save),
  });
  rows[0]?.input.focus();
  save.onclick = async () => {
    const values = {};
    for (const r of rows) {
      const val = r.input.value;
      if (r.input.dataset.clear === "1" && !val) values[r.v.name] = null;
      else if (val || !r.v.secret) {
        // 密钥留空 = 不改；普通变量留空 = 删掉
        if (val !== (K.data.vars[r.v.name]?.value ?? "")) values[r.v.name] = val || null;
      }
    }
    const approve = rows.filter((r) => r.approve).map((r) => r.v.name);
    // 什么都没改：别去存（存一次会让会话重新加载）
    if (!Object.keys(values).length && !approve.length) return close();
    save.disabled = true;
    try {
      await api("/api/skills/vars", { method: "PUT", body: { values, approve, skill: s.id } });
      close();
      toast("已保存，新消息起生效");
      void reload();
    } catch (err) {
      save.disabled = false;
      toast(err.message);
    }
  };
}

// ---------- 新建 / 编辑 ----------

function visibilityEditor(skill = {}) {
  const select = h("select", { "aria-label": "共享范围" },
    h("option", { value: "private" }, "仅自己可见"),
    h("option", { value: "users" }, "指定用户"),
    h("option", { value: "all" }, "所有人可见"),
  );
  select.value = skill.visibility ?? "private";
  const selected = new Set(skill.sharedWith ?? []);
  // 已停用或删除的接收者也保留，让编辑正文不会意外改变共享名单。
  const users = [...K.data.users];
  for (const id of selected) if (!users.some((u) => u.id === id)) users.push({ id, name: `${id}（当前不可登录）` });
  const checks = users.map((u) => {
    const input = h("input", { type: "checkbox", checked: selected.has(u.id) });
    return { id: u.id, input, el: h("label", { class: "skill-person" }, input, u.name) };
  });
  const people = h("div", { class: "skill-people" }, checks.length ? checks.map((c) => c.el) : h("small", {}, "暂无其他用户，请先添加用户或选择所有人可见。"));
  const sync = () => (people.hidden = select.value !== "users");
  select.onchange = sync;
  sync();
  return {
    el: h("div", { class: "skill-visibility" }, select, people),
    value: () => {
      const sharedWith = select.value === "users" ? checks.filter((c) => c.input.checked).map((c) => c.id) : [];
      if (select.value === "users" && !sharedWith.length) throw new Error("选「指定用户」时至少勾一个人");
      return { visibility: select.value, sharedWith };
    },
  };
}

async function openSharing(s) {
  let d;
  try {
    d = await api(`/api/skills/${s.id}`);
  } catch (err) {
    return toast(err.message);
  }
  const visibility = visibilityEditor(d);
  const save = h("button", { class: "btn primary" }, "保存");
  const close = modal({
    editor: true,
    title: `共享 ${d.name}`,
    body: h("div", { class: "modal-body task-form" },
      field("共享范围", visibility.el),
      h("p", { class: "skill-note" }, "其他用户在「共享技能」中查看和安装。共享的是技能正文和附带文件，安装后跟随你的更新；变量和密钥由每个人自己填写。缩小范围或改为仅自己可见后，不在范围内的用户将无法再使用。"),
    ),
    foot: h("div", { class: "modal-foot" }, save),
  });
  save.onclick = async () => {
    try {
      const payload = visibility.value();
      save.disabled = true;
      await api(`/api/skills/${d.id}`, { method: "PATCH", body: payload });
      close();
      toast("已更新共享范围");
      void reload();
    } catch (err) {
      save.disabled = false;
      toast(err.message);
    }
  };
}

/** 变量声明的编辑器：一行一个 */
function varsEditor(list) {
  const rows = [];
  const box = h("div", { class: "skill-var-edit" });
  const add = (v = {}) => {
    const name = h("input", { value: v.name ?? "", placeholder: "变量名，如 WEATHER_API_KEY", spellcheck: "false" });
    name.oninput = () => (name.value = name.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"));
    const desc = h("input", { value: v.description ?? "", placeholder: "说明：是什么、去哪拿" });
    const secret = h("input", { type: "checkbox", checked: !!v.secret });
    const required = h("input", { type: "checkbox", checked: !!v.required });
    // 密钥才有：填了允许的地址就是受保护的密钥
    const hosts = h("input", {
      value: (v.hosts ?? []).join(", "),
      placeholder: "可不填。填了就受保护，比如 api.example.com, 192.168.8.2:8080",
      spellcheck: "false",
      title: "填了就受保护：不进环境变量，agent 看不到值，只能让 agent-loft 代发到这些地址",
    });
    const hostsLine = h("label", { class: "skill-var-hosts" }, h("span", {}, "只允许发往"), hosts);
    const syncHosts = () => (hostsLine.hidden = !secret.checked);
    secret.onchange = syncHosts;
    syncHosts();
    const row = h(
      "div",
      { class: "skill-var-item" },
      h(
        "div",
        { class: "skill-var-line" },
        name,
        desc,
        h("label", {}, secret, "密钥"),
        h("label", {}, required, "必填"),
        h("button", { type: "button", class: "icon-btn", title: "删掉", onclick: () => (row.remove(), rows.splice(rows.indexOf(r), 1)) }, icon("x")),
      ),
      hostsLine,
    );
    const r = { name, desc, secret, required, hosts };
    rows.push(r);
    box.append(row);
  };
  for (const v of list ?? []) add(v);
  return {
    el: h("div", {}, box, h("button", { type: "button", class: "btn ghost", onclick: () => add() }, icon("plus"), "加一个变量")),
    value: () =>
      rows
        .filter((r) => r.name.value.trim())
        .map((r) => ({
          name: r.name.value.trim(),
          description: r.desc.value.trim(),
          secret: r.secret.checked,
          required: r.required.checked,
          ...(r.secret.checked && r.hosts.value.trim() ? { hosts: r.hosts.value.split(/[\s,，、]+/).filter(Boolean) } : {}),
        })),
  };
}

const BODY_TEMPLATE = `## 什么时候用

（用户要做什么的时候用这个技能）

## 怎么做

1. 第一步……
2. 调接口的例子：\`curl -H "Authorization: Bearer $MY_API_KEY" https://example.com/api\`

## 注意

- 不要把密钥打印出来`;

/** s：编辑这个（自己的）；不给就是新建。上传后也用这个确认。 */
async function openEditor(s) {
  let d = null;
  if (s) {
    try {
      d = await api(`/api/skills/${s.id}`);
    } catch (err) {
      return toast(err.message);
    }
  }
  const name = h("input", { value: d?.name ?? "", placeholder: "小写字母、数字和 -，比如 weather-report", spellcheck: "false", disabled: !!d });
  const desc = h("textarea", { rows: 2, maxlength: "1024", placeholder: "一两句话说清什么时候用它。agent 靠这句话判断要不要用这个技能。" });
  desc.value = d?.description ?? "";
  const body = h("textarea", { rows: 14, class: "skill-body-input", spellcheck: "false", placeholder: "写给 agent 的操作说明（Markdown）" });
  body.value = d?.body ?? (s ? "" : BODY_TEMPLATE);
  const vars = varsEditor(d?.vars);
  const visibility = visibilityEditor(d ?? {});
  const save = h("button", { class: "btn primary" }, d ? "保存" : "创建");
  const close = modal({
    editor: true,
    title: d ? `编辑 ${d.name}` : "新建技能",
    wide: true,
    tall: true,
    body: h(
      "div",
      { class: "modal-body task-form" },
      field("名字", name, d ? "建好后不能改。" : "全站唯一，建好后不能改。"),
      field("说明", desc),
      field("共享范围", visibility.el, "其他用户可在「共享技能」中安装，正文和附带文件跟随你的更新；变量和密钥由每个人自己填写。"),
      field("正文（SKILL.md）", body, d?.files?.length ? `另有 ${d.files.length} 个附带文件，要改的话用「用文件替换」上传整个包。` : "可以引用同目录下的脚本、资料（上传技能包时一起带上）。"),
      field(
        "变量",
        vars.el,
        "要调的接口地址、密钥之类，每个人填自己的值。普通变量注入到他自己的会话环境里，正文里用 $变量名 引用；密钥再填上「只允许发往」的地址就受保护：agent 看不到值，正文里写成让 agent 用 skill_request 工具发请求、在地址或请求头里写 {{变量名}}。",
      ),
    ),
    foot: h("div", { class: "modal-foot" }, save),
  });
  (d ? desc : name).focus();
  save.onclick = async () => {
    try {
      const payload = { description: desc.value, body: body.value, vars: vars.value(), ...visibility.value() };
      save.disabled = true;
      if (d) await api(`/api/skills/${d.id}`, { method: "PATCH", body: payload });
      else await api("/api/skills", { method: "POST", body: { name: name.value.trim().toLowerCase(), ...payload } });
      close();
      toast(d ? "已保存" : "已创建");
      void reload();
    } catch (err) {
      save.disabled = false;
      toast(err.message);
    }
  };
}

function field(label, input, hint) {
  return h("div", { class: "field" }, h("span", {}, label), input, hint ? h("small", {}, hint) : null);
}

// ---------- 上传 ----------

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * 上传技能：压缩包（.zip / .skill）、单个 SKILL.md，或者整个文件夹。target 给了就是替换那个技能的内容。
 * 传完打开编辑框让人确认说明和变量。
 */
function pickUpload(target) {
  const choose = (folder) => {
    const input = h("input", { type: "file", style: { display: "none" }, ...(folder ? { webkitdirectory: true, multiple: true } : { accept: ".zip,.skill,.md" }) });
    input.onchange = () => {
      const files = [...input.files];
      input.remove();
      if (files.length) void upload(files, target);
    };
    document.body.append(input);
    input.click();
  };
  const close = modal({
    title: target ? `用文件替换 ${target.name}` : "上传技能",
    body: h(
      "div",
      { class: "modal-body" },
      h("p", { class: "skill-note" }, "技能包里要有 SKILL.md（开头的 frontmatter 写 name 和 description），可以带脚本、模板等文件。要声明变量的话，放一个 agent-loft.json：{ \"vars\": [{ \"name\": \"MY_API_KEY\", \"secret\": true, \"required\": true }] }。"),
      target ? h("p", { class: "skill-note" }, "替换后名字不变，包里写的 name 会被忽略。") : null,
      h(
        "div",
        { class: "skill-upload-btns" },
        h("button", { class: "btn primary", onclick: () => (close(), choose(false)) }, "选压缩包或 SKILL.md"),
        h("button", { class: "btn", onclick: () => (close(), choose(true)) }, "选文件夹"),
      ),
    ),
  });
}

async function upload(files, target) {
  let payload;
  try {
    const total = files.reduce((n, f) => n + f.size, 0);
    if (total > 10 * 1024 * 1024) throw new Error("太大了（最多 10MB）");
    const one = files.length === 1 ? files[0] : null;
    if (one && /\.(zip|skill)$/i.test(one.name)) payload = { zip: toBase64(await one.arrayBuffer()) };
    else {
      const list = [];
      for (const f of files) {
        // 选文件夹时带相对路径；单个 SKILL.md 就叫 SKILL.md
        const rel = f.webkitRelativePath || (one ? "SKILL.md" : f.name);
        list.push({ path: rel, data: toBase64(await f.arrayBuffer()) });
      }
      payload = { files: list };
    }
  } catch (err) {
    return toast(err.message);
  }
  toast("上传中…", 1500);
  try {
    if (target) {
      await api(`/api/skills/${target.id}`, { method: "PATCH", body: { upload: payload } });
      toast(`已替换 ${target.name}`);
      void reload();
      return;
    }
    const s = await api("/api/skills", { method: "POST", body: { upload: payload, visibility: "private" } });
    toast(`已导入 ${s.name}`);
    void reload();
    await openEditor(s);
  } catch (err) {
    toast(err.message);
  }
}

