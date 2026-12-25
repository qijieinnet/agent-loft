import { fill, h, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { confirmDialog, modal, showMenu } from "../lib/overlay.js";
import { field, loadError, markDirty, saveButton, settingsLink } from "./common.js";
import { deviceList } from "./security.js";
import { backupSection } from "./backup.js";
import { createMetricsSection } from "../views/system-metrics.js";

/** null 沿用全部；指定列表可以全部取消，新增资源不会自动加入。 */
function permissionFields(resources, permissions = {}) {
  const pickers = {};
  const el = h("div", { class: "user-permissions" });
  for (const [kind, label] of [["experts", "共享专家"], ["agents", "内置 Agent"], ["servers", "服务器切换"]]) {
    const selected = permissions[kind];
    const items = resources?.[kind] ?? [];
    const known = new Set(items.map((item) => item.id));
    const missing = (selected ?? []).filter((id) => !known.has(id)).map((id) => ({ id, name: `${id}（暂不可用）` }));
    const mode = h("select", { "aria-label": `${label}范围` },
      h("option", { value: "all", selected: selected == null }, "全部允许（含以后新增）"),
      h("option", { value: "pick", selected: selected != null }, "仅允许勾选项（可全部取消）"));
    const inputs = [...items, ...missing].map((item) => ({ id: item.id, input: h("input", { type: "checkbox", checked: selected == null || selected.includes(item.id) }), name: item.name }));
    const list = h("div", { class: "check-list" }, inputs.length
      ? inputs.map(({ input, name }) => h("label", { class: "check-item" }, input, h("span", {}, name)))
      : h("small", {}, kind === "servers" ? "尚未添加其他服务器" : "暂无可选项"));
    const sync = () => { list.hidden = mode.value !== "pick"; };
    mode.onchange = sync;
    sync();
    pickers[kind] = () => mode.value === "all" ? null : inputs.filter((x) => x.input.checked).map((x) => x.id);
    el.append(h("div", { class: "field" }, h("span", {}, label), mode, list));
  }
  el.append(h("small", {}, "自己创建的专家仍可使用。内置 Agent 权限只控制直接使用 Claude Code / Codex，不影响已获授权的专家。当前服务器保持可用；其他服务器仍需各自登录，由对应服务器管理账号权限。"));
  return { el, value: () => Object.fromEntries(Object.entries(pickers).map(([kind, value]) => [kind, value()])) };
}

// ---------- 用户（管理员） ----------

export async function usersTab(page) {
  const box = h("div", { class: "section" }, h("h4", {}, "用户"), h("span", { class: "spinner" }));
  fill(page, box);
  const reload = () => {
    fill(page);
    void usersTab(page);
  };
  let data;
  try {
    data = await api("/api/users");
  } catch (err) {
    fill(box, h("h4", {}, "用户"), loadError(err, reload));
    return;
  }
  /** 菜单里的一项：做完重新拉一遍；fn 返回 false = 取消了 */
  const act = (fn) => async () => {
    try {
      if ((await fn()) !== false) reload();
    } catch (err) {
      toast(err.message);
    }
  };
  const patch = (u, body) => api(`/api/users/${encodeURIComponent(u.id)}`, { method: "PATCH", body });

  const canSwitch = async holder => {
    if (holder.querySelector("[data-saving]")) return false;
    if (!holder.querySelector("[data-dirty]")) return true;
    return confirmDialog({ title: "有修改还没保存", message: "切换后将丢弃这位成员的修改。", confirmText: "不保存", danger: true });
  };
  const permissionsRow = async (u, holder) => {
    const existing = holder.querySelector(".user-permissions");
    if (existing) { existing.querySelector("select")?.focus(); return; }
    if (!(await canSwitch(holder))) return;
    const picker = permissionFields(data.resources, u.permissions);
    const save = saveButton(async () => {
      await patch(u, { permissions: picker.value() });
      u.permissions = picker.value();
      toast(`已更新「${u.name}」的使用权限`);
      fill(holder);
    }, "保存使用权限");
    fill(holder, h("div", { "data-form": "" }, h("h4", {}, "使用权限"), picker.el,
      h("div", { class: "row" }, save, h("button", { class: "btn", onclick: () => fill(holder) }, "取消"))));
  };

  /** 重置密码：就地展开一个输入框 */
  const resetRow = async (u, holder) => {
    const current = holder.querySelector(".user-reset input");
    if (current) { current.focus(); return; }
    if (!(await canSwitch(holder))) return;
    const pw = h("input", { type: "password", autocomplete: "new-password", required: true, minlength: 8, "aria-label": "重置密码", placeholder: "新密码（至少 8 位）" });
    const ok = h("button", { class: "btn small primary" }, "确定");
    const cancel = h("button", { class: "btn small", onclick: () => fill(holder) }, "取消");
    ok.onclick = async () => {
      if (!pw.reportValidity()) return;
      ok.disabled = true;
      try {
        await patch(u, { password: pw.value });
        toast(`已重置「${u.name}」的密码，他的设备已下线`);
        reload();
      } catch (err) {
        toast(err.message);
        ok.disabled = false;
      }
    };
    pw.onkeydown = (e) => e.key === "Enter" && !e.isComposing && ok.click();
    fill(holder, h("div", { class: "row user-reset", "data-form": "" }, pw, ok, cancel));
    pw.focus();
  };

  /** 一个用户能做的事：常用的直接放在行上，其余收进「⋯」 */
  const actions = (u, self, extra) => {
    const items = [{ label: "登录设备", onclick: () => showDevices(u) }, { label: "重置密码", onclick: () => resetRow(u, extra) }];
    if (!self) {
      items.push({ label: u.role === "admin" ? "设为成员" : "设为管理员", onclick: act(() => patch(u, { role: u.role === "admin" ? "member" : "admin" })) });
      items.push({
        label: u.disabled ? "启用账号" : "停用账号…",
        onclick: act(async () => {
          if (!u.disabled) {
            const sure = await confirmDialog({
              title: `停用「${u.name}」？`,
              message: "他的设备会立刻下线，之后登录不了。对话、记忆都保留，随时可以再启用。",
              confirmText: "停用",
              danger: true,
            });
            if (!sure) return false;
          }
          await patch(u, { disabled: !u.disabled });
          toast(u.disabled ? "已启用" : "已停用");
        }),
      });
    }
    // 远程控制：管理员一直能用，成员要单独开
    if (u.role !== "admin") {
      items.push({
        label: u.remote ? "关闭远程控制" : "开通远程控制…",
        onclick: act(async () => {
          if (!u.remote) {
            const sure = await confirmDialog({
              title: `给「${u.name}」开通远程控制？`,
              message:
                "他能在网页里直接用这台机器的终端和桌面，以运行 agent-loft 的系统用户（和登录桌面的人）做任何事，不经过授权卡：读写这台机器上的所有文件（包括别人的对话记录和配置里的密钥）、装软件、停掉服务。只开给完全信任的人。",
              confirmText: "开通",
              danger: true,
            });
            if (!sure) return false;
          }
          await patch(u, { remote: !u.remote });
          toast(u.remote ? "已关闭，他开着的终端和桌面已经断开" : "已开通");
        }),
      });
    }
    // 工作区面板：管理员一直能用，成员要单独开
    if (u.role !== "admin") {
      items.push({
        label: u.files ? "关闭工作区面板" : "开通工作区面板…",
        onclick: act(async () => {
          if (!u.files) {
            const sure = await confirmDialog({
              title: `给「${u.name}」开通工作区面板？`,
              message: "他能在自己的对话里浏览、编辑、上传和删除工作目录下的文件，并在 Git 仓库里暂存、丢弃、提交、切换分支、撤销一轮的改动，都不经过授权卡。密钥一类的敏感文件不显示也改不了。他能在工作区任意目录开对话，所以相当于能读写整个工作区。",
              confirmText: "开通",
            });
            if (!sure) return false;
          }
          await patch(u, { files: !u.files });
          toast(u.files ? "已关闭" : "已开通");
        }),
      });
    }
    // 连 Git 远程：用的是服务器的凭据，默认谁都没有，开了工作区面板的成员才用得上
    if (u.role !== "admin" && (u.files || u.gitRemote)) {
      items.push({
        label: u.gitRemote ? "关闭 Git 远程操作" : "开通 Git 远程操作…",
        onclick: act(async () => {
          if (!u.gitRemote) {
            const sure = await confirmDialog({
              title: `给「${u.name}」开通 Git 远程操作？`,
              message: "他能在工作区面板里获取、拉取、推送，用的是这台服务器上配置的 Git 账号和密钥，提交会以这个账号的权限推到远程。不会强制推送。只开给你信任的人。",
              confirmText: "开通",
              danger: true,
            });
            if (!sure) return false;
          }
          await patch(u, { gitRemote: !u.gitRemote });
          toast(u.gitRemote ? "已关闭" : "已开通");
        }),
      });
    }
    // 设备控制（智能体操作浏览器 / 电脑桌面）：管理员一直能用，成员由管理员单独开通
    if (u.role !== "admin") {
      items.push({
        label: u.deviceBrowser ? "关闭浏览器控制" : "开通浏览器控制…",
        onclick: act(async () => {
          if (!u.deviceBrowser) {
            const sure = await confirmDialog({
              title: `给「${u.name}」开通浏览器控制？`,
              message: "开启后，在全局已安装并启用 agent-browser 时，他的智能体可以操作内置浏览器访问和交互网页。",
              confirmText: "开通",
            });
            if (!sure) return false;
          }
          await patch(u, { deviceBrowser: !u.deviceBrowser });
          toast(u.deviceBrowser ? "已关闭浏览器控制" : "已开通浏览器控制");
        }),
      });
      items.push({
        label: u.deviceDesktop ? "关闭桌面控制" : "开通桌面控制…",
        onclick: act(async () => {
          if (!u.deviceDesktop) {
            const sure = await confirmDialog({
              title: `给「${u.name}」开通电脑桌面控制？`,
              message: "开启后，在全局已安装并启用 cua-driver 时，他的智能体可以查看本机屏幕并模拟鼠键操作图形桌面应用。只开给信任的人。",
              confirmText: "开通",
              danger: true,
            });
            if (!sure) return false;
          }
          await patch(u, { deviceDesktop: !u.deviceDesktop });
          toast(u.deviceDesktop ? "已关闭桌面控制" : "已开通桌面控制");
        }),
      });
    }
    items.push("sep");
    if (u.feishuLinks) {
      items.push({
        label: "解除飞书绑定",
        onclick: act(async () => {
          await api(`/api/users/${encodeURIComponent(u.id)}/feishu`, { method: "DELETE" });
          toast("已解除，他和机器人的私聊交还给管理员");
        }),
      });
    }
    items.push({
      label: "清空记忆…",
      danger: true,
      onclick: act(async () => {
        const sure = await confirmDialog({
          title: `清空「${u.name}」的记忆？`,
          message: "他的「关于我」和所有记住的事都会删除，不能恢复。管理员看不到记忆的内容，只能清空。",
          confirmText: "清空",
          danger: true,
        });
        if (!sure) return false;
        await api(`/api/users/${encodeURIComponent(u.id)}/memory`, { method: "DELETE" });
        toast("已清空");
      }),
    });
    if (!self) {
      items.push({
        label: "删除用户…",
        danger: true,
        onclick: act(async () => {
          const sure = await confirmDialog({
            title: `删除用户「${u.name}」？`,
            message: "他的设备会退出登录。私人记忆、Bot 私聊和个人归档会删除。共用 Bot 优先交给最早加入的可用成员，只有停用成员时保留给其中最早加入者；没有其他成员的 Bot 会删除。工作台对话归管理员。",
            confirmText: "删除",
            danger: true,
          });
          if (!sure) return false;
          await api(`/api/users/${encodeURIComponent(u.id)}`, { method: "DELETE" });
          toast("已删除");
        }),
      });
    }
    const more = h("button", { class: "btn small", "aria-haspopup": "menu" }, "管理 ▾");
    more.onclick = () => showMenu(more, items);
    return more;
  };

  fill(
    box,
    h("h4", {}, `用户（${data.users.length}）`, h("span", { class: "grow" }), h("button", { class: "btn small", onclick: () => openAddUser() }, "添加用户")),
    h("div", { class: "muted" }, "每个人只看得到自己的对话、授权和通知。管理员能改所有设置，还能看到飞书机器人的对话。"),
    h(
      "div",
      { class: "settings-warning", role: "note" },
      h("strong", {}, "仅给信任的人开通账号。"),
      "所有智能体共用服务器上的系统用户及模型订阅。成员可能通过智能体读取其他人的对话记录和配置密钥。",
    ),
    h("div", { class: "settings-related" }, settingsLink("remote", "终端与桌面总开关"), settingsLink("device-control", "设备控制总开关")),
    data.users.map((u) => {
      const self = u.id === data.me;
      const extra = h("div");
      return h(
        "div",
        { class: "list-item user-entry" },
        h("div", { class: "user-entry-head" },
        h(
          "div",
          { class: "grow" },
          h(
            "div",
            { class: "t" },
            u.name,
            self ? "（你）" : "",
            " ",
            h("span", { class: "status-tag" }, u.role === "admin" ? "管理员" : "成员"),
            u.disabled ? h("span", { class: "status-tag bad" }, "已停用") : null,
            u.role !== "admin" && u.remote ? h("span", { class: "status-tag" }, "远程控制") : null,
            u.role !== "admin" && u.files ? h("span", { class: "status-tag" }, "工作区面板") : null,
            u.role !== "admin" && u.files && u.gitRemote ? h("span", { class: "status-tag" }, "Git 远程") : null,
            u.role !== "admin" && u.deviceBrowser ? h("span", { class: "status-tag" }, "浏览器控制") : null,
            u.role !== "admin" && u.deviceDesktop ? h("span", { class: "status-tag" }, "桌面控制") : null,
          ),
          h("div", { class: "s" }, `创建于 ${relTime(u.createdAt)} · ${u.devices} 台设备已登录${u.feishuLinks ? ` · 绑定了 ${u.feishuLinks} 个飞书账号` : ""}`),
        ),
        h("div", { class: "row" },
          u.role !== "admin" ? h("button", { class: "btn small", onclick: () => permissionsRow(u, extra) }, "使用权限") : null,
          actions(u, self, extra))),
        extra,
      );
    }),
  );

  const openAddUser = () => {
    const addBox = h("div", { class: "modal-body settings-stack", "data-form": "" });
    for (const event of ["input", "change"]) addBox.addEventListener(event, () => markDirty(addBox));
    const name = h("input", { autocomplete: "off", autocapitalize: "off", spellcheck: "false", required: true, maxlength: 32, placeholder: "登录用的名字" });
    const pw = h("input", { type: "password", autocomplete: "new-password", required: true, minlength: 8, placeholder: "至少 8 位" });
    const role = h("select", {}, h("option", { value: "member" }, "成员"), h("option", { value: "admin" }, "管理员"));
    const permissions = permissionFields(data.resources);
    const remote = h("input", { type: "checkbox" });
    const files = h("input", { type: "checkbox" });
    const gitRemote = h("input", { type: "checkbox" });
    const deviceBrowser = h("input", { type: "checkbox" });
    const deviceDesktop = h("input", { type: "checkbox" });
    const memberOptions = h("div", { class: "user-permissions" }, permissions.el,
      h("div", { class: "field" }, h("span", {}, "远程权限"), h("label", { class: "check-item" }, remote, h("span", {}, "允许使用终端和桌面"))),
      h("div", { class: "field" }, h("span", {}, "文件权限"), h("label", { class: "check-item" }, files, h("span", {}, "允许用工作区面板读写文件、操作 Git"))),
      h("div", { class: "field" }, h("span", {}, "Git 远程权限"), h("label", { class: "check-item" }, gitRemote, h("span", {}, "允许用服务器的 Git 账号获取、拉取、推送（还要开文件权限）"))),
      h("div", { class: "field" }, h("span", {}, "设备控制权限"),
        h("label", { class: "check-item" }, deviceBrowser, h("span", {}, "允许智能体使用浏览器控制（agent-browser）")),
        h("label", { class: "check-item" }, deviceDesktop, h("span", {}, "允许智能体使用电脑桌面控制（cua-driver）"))));
    role.onchange = () => { memberOptions.hidden = role.value === "admin"; };
    fill(
      addBox,
      field("用户名", name),
      field("密码", pw, "告诉对方，让他登录后在 设置 → 个人 → 账号与设备里自己改掉"),
      field("角色", role, "成员只能用自己的对话；管理员能改所有设置、管理用户"),
      memberOptions,
      h(
        "div",
        { class: "row" },
        saveButton(async () => {
          if (role.value === "member" && remote.checked && !(await confirmDialog({
            title: `给「${name.value.trim()}」开通远程控制？`,
            message: "他能以运行 agent-loft 的系统用户直接使用终端和桌面，读写服务器上的文件、安装软件、停止服务，不经过授权卡。只开给完全信任的人。",
            confirmText: "开通并添加", danger: true,
          }))) return false;
          if (role.value === "member" && gitRemote.checked && !(await confirmDialog({
            title: `给「${name.value.trim()}」开通 Git 远程操作？`,
            message: "他能用这台服务器上配置的 Git 账号和密钥获取、拉取、推送。不会强制推送。只开给你信任的人。",
            confirmText: "开通并添加", danger: true,
          }))) return false;
          if (role.value === "member" && deviceDesktop.checked && !(await confirmDialog({
            title: `给「${name.value.trim()}」开通电脑桌面控制？`,
            message: "开启后，在全局已启用 cua-driver 时，他的智能体可以查看本机屏幕并模拟鼠键操作图形桌面应用。只开给信任的人。",
            confirmText: "开通并添加", danger: true,
          }))) return false;
          await api("/api/users", { method: "POST", body: { name: name.value.trim(), password: pw.value, role: role.value,
            ...(role.value === "member" ? { remote: remote.checked, files: files.checked, gitRemote: gitRemote.checked, deviceBrowser: deviceBrowser.checked, deviceDesktop: deviceDesktop.checked, permissions: permissions.value() } : {}) } });
          toast(`已添加「${name.value.trim()}」`);
          close();
          reload();
        }, "添加"),
        h("button", { class: "btn", onclick: () => close() }, "取消"),
      ),
    );

    const close = modal({ editor: true, title: "添加用户", body: addBox, wide: true });
    name.focus();
  };

  const showDevices = (user) => {
    const body = h("div", { class: "modal-body settings-stack" });
    modal({ title: `${user.name} · 登录设备`, body, wide: true });
    const load = async () => {
      try {
        const sessions = await api("/api/web-sessions");
        const mine = sessions.filter((session) => session.userId === user.id || (!session.userId && user.id === data.me));
        fill(body, h("div", { class: "muted" }, `已登录的设备（${mine.length}）`), deviceList(mine, { onChange: load }));
      } catch (err) {
        fill(body, loadError(err, load));
      }
    };
    void load();
  };
}

/** 设置 → 系统：服务端运行状态、版本和升级、重启，网络访问 */
export async function systemTab(page) {
  const sysBox = h("div", { class: "section" }, h("h4", {}, "服务端", h("span", { class: "grow" }), h("span", { class: "spinner" })));
  const metricsBox = createMetricsSection();
  page.append(sysBox, metricsBox);

  let restarting = false;
  const restart = async () => {
    if (restarting) return;
    if (!(await confirmDialog({ title: "重启 agent-loft？", message: "进行中的对话会被中断。", confirmText: "重启", danger: true }))) return;
    try {
      restarting = true;
      render();
      await api("/api/system/restart", { method: "POST" });
      toast("正在重启…");
      setTimeout(() => location.reload(), 5000);
    } catch (err) {
      restarting = false;
      render();
      toast(err.message);
    }
  };

  // 运行状态马上就有；最新版本要去 npm 查，可能要几秒，查到了再补上
  let sys = null;
  let v = null;
  let checking = true;
  const render = () => {
    const recheck = h("button", { class: "btn small", disabled: checking }, checking ? "检查中…" : "检查更新");
    recheck.onclick = () => void checkVersion(true);
    let status = null;
    if (checking) status = h("span", { class: "status-tag" }, "正在检查更新…");
    else if (v?.upgrading) status = h("span", { class: "status-tag" }, "正在下载并检查新版…");
    else if (v?.pendingVersion) {
      const state = v.version === v.pendingVersion ? "正在验证" : "等待重启验证";
      status = h("span", { class: "status-tag" }, `${v.pendingVersion} ${state}`);
    } else if (v?.updateAvailable) status = h("span", { class: "status-tag ok" }, `有新版本 ${v.latest}`);
    else if (v?.latest) status = h("span", { class: "status-tag" }, "已是最新版本");
    else if (v) status = h("span", { class: "status-tag bad", title: v.latestError ?? "" }, "查不到最新版本");
    const upgradeBtn = v?.updateAvailable && v.canUpgrade && !v.upgrading && !v.pendingVersion && !checking ? h("button", { class: "btn small primary" }, `升级到 ${v.latest}`) : null;
    if (upgradeBtn) {
      upgradeBtn.onclick = async () => {
        upgradeBtn.disabled = true;
        upgradeBtn.textContent = "正在升级…";
        try {
          await api("/api/server/upgrade?background=1", { method: "POST" });
          await followUpgrade(v.latest);
        } catch (err) {
          toast(`升级失败：${err.message}`, 6000);
          void checkVersion(false);
        }
      };
    }
    fill(
      sysBox,
      h("h4", {}, "服务端"),
      h("div", { class: "row" }, h("b", {}, `agent-loft ${v?.version ?? sys.version}`), status),
      h("div", { class: "muted" }, `Node ${sys.node} · 已运行 ${uptime(sys.uptimeMs)} · ${sys.underSystemd ? "以系统服务运行" : "前台运行（重启需要在终端里操作）"}`),
      v?.upgradeError && !v.pendingVersion ? h("div", { class: "muted" }, v.upgradeError) : null,
      v && !checking && !v.latest && v.latestError ? h("div", { class: "muted" }, v.latestError) : null,
      v?.updateAvailable && !v.canUpgrade && v.reason ? h("div", { class: "muted" }, v.reason) : null,
      v?.updateAvailable && v.canUpgrade && !v.service ? h("div", { class: "muted" }, "agent-loft 是在前台手动运行的，升级后要自己重启一下。") : null,
      h(
        "div",
        { class: "row" },
        upgradeBtn,
        recheck,
        h("span", { class: "grow" }),
        h("button", { class: "btn small", disabled: restarting || !sys.underSystemd, title: sys.underSystemd ? "" : "前台运行时请在终端里重启", onclick: () => void restart() }, restarting ? "正在重启…" : "重启服务"),
      ),
    );
  };
  /** refresh：「检查更新」时让服务端重新去 npm 查最新版本 */
  const checkVersion = async (refresh) => {
    checking = true;
    if (sys) render();
    try {
      v = await api(`/api/server/version${refresh ? "?refresh=1" : ""}`);
    } catch (err) {
      v = null;
      toast(`检查更新失败：${err.message}`);
    }
    checking = false;
    if (sys) render();
  };
  async function followUpgrade(target) {
    let disconnectedAt = 0;
    while (sysBox.isConnected) {
      let progress;
      try {
        progress = await api("/api/server/upgrade");
        disconnectedAt = 0;
      } catch (err) {
        if (err.status && err.status < 500) throw err;
        // 服务重启时反向代理可能短暂返回 502，继续等新进程报告结果。
        disconnectedAt ||= Date.now();
        if (Date.now() - disconnectedAt > 150_000) {
          toast("暂时连不上服务，恢复连接后可在设置里查看升级结果", 6000);
          return;
        }
      }
      if (progress?.error) throw new Error(progress.error);
      if (progress && !progress.upgrading && (!progress.pendingVersion || !v?.service)) {
        if (progress.pendingVersion) toast("新版已准备好，重启 agent-loft 后验证并启用", 6000);
        else if (progress.version === target) toast(`已验证并启用 ${target}`, 6000);
        await checkVersion(false);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
  const versionDone = checkVersion(false);
  try {
    sys = await api("/api/system");
    if (sys.backup) page.append(backupSection(sys.backup));
  } catch (err) {
    fill(sysBox, h("h4", {}, "服务端"), h("div", { class: "error-text" }, err.message));
    return;
  }
  render();
  await versionDone;
  if (v?.upgrading || (v?.pendingVersion && v.service)) void followUpgrade(v.pendingVersion || v.latest).catch(err => { toast(err.message); void checkVersion(false); });
}

/** 运行了多久：分钟 / 小时 / 天 */
function uptime(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} 分钟`;
  if (min < 1440) return `${Math.floor(min / 60)} 小时 ${min % 60} 分钟`;
  return `${Math.floor(min / 1440)} 天 ${Math.floor((min % 1440) / 60)} 小时`;
}
