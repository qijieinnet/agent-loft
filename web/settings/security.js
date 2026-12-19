import { fill, h, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { confirmDialog } from "../lib/overlay.js";
import { copyText } from "../lib/markdown.js";
import { resetShell } from "../lib/shell.js";
import { desktop, framed, isAdmin, S } from "../state.js";
import { dropPushSub } from "../lib/push.js";
import { field, loadError, markClean, saveButton } from "./common.js";

function taskTimeZoneSection() {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const current = S.taskTimeZone || local || "UTC";
  const names = new Set([current, local, "UTC", "Asia/Shanghai", "Asia/Hong_Kong", "Asia/Singapore", ...(Intl.supportedValuesOf?.("timeZone") ?? [])]);
  const zone = h("select", { "aria-label": "定时任务时区" }, [...names].filter(Boolean).map((tz) =>
    h("option", { value: tz }, tz + (tz === local ? "（本设备）" : tz === "Asia/Shanghai" ? "（北京时间）" : ""))));
  zone.value = current;
  return h("div", { class: "section", "data-section": "timezone", "data-form": "" },
    h("h4", {}, "定时任务时区"),
    field("时区", zone, "所有设备共用。保存后，周期任务按新时区重新计算下次运行时间，一次性任务的实际执行时刻保持不变。"),
    saveButton(async () => {
      const result = await api("/api/tasks/timezone", { method: "PUT", body: { tz: zone.value } });
      S.taskTimeZone = result.tz;
      document.dispatchEvent(new Event("aim:tasks"));
      toast("定时任务时区已保存");
    }, "保存时区"),
  );
}

/** 设置 → 个人 → 账号与设备。管理员可在「成员与权限」查看他人的设备 */
export async function accountTab(page) {
  const logout = h("button", { class: "btn small danger" }, "退出登录");
  logout.onclick = async () => {
    logout.disabled = true;
    // 退出了就别再收这个账号的通知：换个人在这台设备上登录，不能收到上一个人的
    try {
      const localPushEndpoints = await dropPushSub().catch(() => []);
      await api("/api/logout", { method: "POST", body: { localPushEndpoints } });
      if (!desktop && !framed) await resetShell();
      location.reload();
    } catch (err) {
      toast(err.message);
      logout.disabled = false;
    }
  };
  const old = h("input", { type: "password", required: true, autocomplete: "current-password" });
  const pw = h("input", { type: "password", required: true, minlength: 8, autocomplete: "new-password" });
  const name = h("input", { value: S.user?.name ?? "", required: true, autocomplete: "username", autocapitalize: "off", spellcheck: "false", maxlength: "32" });
  const currentName = h("span", {}, S.user?.name ?? "");
  const devicesBox = h("div", { class: "section", "data-section": "devices" }, h("h4", {}, "已登录的设备"), h("span", { class: "spinner" }));
  const nameForm = h("div", { class: "account-edit", "data-form": "", hidden: true });
  const passwordForm = h("div", { class: "account-edit", "data-form": "", hidden: true });
  const hideForms = () => {
    nameForm.hidden = passwordForm.hidden = true;
    old.value = pw.value = "";
    markClean(nameForm);
    markClean(passwordForm);
  };
  const switchForm = async (target, input) => {
    if (!target.hidden) { input.focus(); return false; }
    if (page.querySelector("[data-saving]")) return false;
    if (page.querySelector("[data-dirty]") && !(await confirmDialog({
      title: "有修改还没保存", message: "切换后将丢弃当前表单的修改。", confirmText: "不保存", danger: true,
    }))) return false;
    hideForms();
    return true;
  };
  const rename = h("button", { class: "btn small", "data-section": "rename", onclick: async () => {
    if (!(await switchForm(nameForm, name))) return;
    name.value = S.user?.name ?? "";
    nameForm.hidden = false;
    name.focus();
  } }, "修改名称");
  const password = h("button", { class: "btn small", "data-section": "password", onclick: async () => {
    if (!(await switchForm(passwordForm, old))) return;
    passwordForm.hidden = false;
    old.focus();
  } }, "修改密码");
  nameForm.append(
    field("账号名称", name, "也是登录时使用的用户名。1～32 个字符，可用文字、数字和 _ . @ -；修改后请用新名称登录。"),
    h("div", { class: "row" }, saveButton(async () => {
      const data = await api("/api/account", { method: "PATCH", body: { name: name.value.trim() } });
      S.user = data.user;
      name.value = currentName.textContent = data.user.name;
      hideForms();
      toast("账号名称已修改");
    }, "保存账号名称"), h("button", { class: "btn", onclick: hideForms }, "取消")),
  );
  passwordForm.append(
    field("原密码", old),
    field("新密码（至少 8 位）", pw),
    h("div", { class: "row" }, saveButton(async () => {
      await api("/api/password", { method: "POST", body: { old: old.value, password: pw.value } });
      hideForms();
      toast("密码已修改，你的其它设备已下线");
      void loadDevices();
    }, "保存密码"), h("button", { class: "btn", onclick: hideForms }, "取消")),
  );
  page.append(
    h("div", { class: "section" },
      h("h4", {}, "当前账号"),
      S.user ? h("div", {}, currentName, " ", h("span", { class: "status-tag" }, S.user.role === "admin" ? "管理员" : "成员")) : null,
      h("div", { class: "row account-actions" }, rename, password, logout),
      nameForm,
      passwordForm,
    ),
    taskTimeZoneSection(),
    devicesBox,
  );
  const loadDevices = async () => {
    let sessions;
    try {
      sessions = await api("/api/web-sessions");
    } catch (err) {
      fill(devicesBox, h("h4", {}, "已登录的设备"), loadError(err, loadDevices));
      return;
    }
    // 管理员拿到的是所有人的：这里只放自己的（以前单用户时登录的设备没有主人，也算管理员自己的）
    const mine = isAdmin() && S.user ? sessions.filter((s) => !s.userId || s.userId === S.user.id) : sessions;
    fill(devicesBox, h("h4", {}, `已登录的设备（${mine.length}）`), deviceList(mine, { onChange: loadDevices }));
  };
  await loadDevices();
}

export async function bindingsTab(page) {
  const box = h("div", { class: "section", "data-section": "feishu" });
  page.append(box);
  await loadFeishuLinks(box);
}

/** 登录设备列表，每台一个「下线」。showOwner：标上是谁的（管理员看所有人时） */
export function deviceList(sessions, { showOwner = false, onChange }) {
  if (!sessions.length) return h("div", { class: "muted" }, "没有");
  return sessions
    .slice()
    .sort((a, b) => Number(!!b.current) - Number(!!a.current) || b.lastSeen - a.lastSeen)
    .map((s) => {
      const off = h("button", { class: "btn small danger" }, "下线");
      off.onclick = async () => {
        if (!await confirmDialog({ title: "让这台设备下线？", message: `${s.userAgent.slice(0, 80) || "未知设备"}（${s.ip}）需要重新登录。`, confirmText: "确认下线", danger: true })) return;
        off.disabled = true;
        try {
          const result = await api("/api/web-sessions/revoke", { method: "POST", body: { id: s.id } });
          toast(result.ok ? "已下线" : "设备已不在登录列表中");
          onChange();
        } catch (err) {
          toast(err.message);
          off.disabled = false;
        }
      };
      return h(
        "div",
        { class: "list-item session-device" },
        h(
          "div",
          { class: "grow" },
          h("div", { class: "t", title: s.userAgent }, s.userAgent.slice(0, 80) || "未知设备"),
          h("div", { class: "s" }, `${showOwner ? `${s.userName ?? "已删除的用户"} · ` : ""}${s.ip} · 最近活动 ${relTime(s.lastSeen)}`),
        ),
        s.current ? h("span", { class: "status-tag" }, "当前设备") : off,
      );
    });
}

/** 「账号」页里的飞书绑定：Web 上生成绑定码，再在飞书私聊里发 /bind，两边都证明是本人 */
async function loadFeishuLinks(box) {
  const load = async () => {
    fill(box, h("h4", {}, "飞书账号"), h("span", { class: "spinner", role: "status", "aria-label": "加载绑定" }));
    let data;
    try {
      data = await api("/api/account/feishu");
    } catch (err) {
      fill(box, h("h4", {}, "飞书账号"), loadError(err, load));
      return;
    }
    if (!data.bots.length && !data.links.length) return fill(box, h("h4", {}, "飞书账号"),
      h("div", { class: "muted" }, isAdmin() ? "请先在「机器人管理」添加飞书应用，再回来生成个人绑定码。" : "当前还没有可绑定的飞书机器人，请联系管理员添加。"));
    const codeBox = h("div");
    const gen = h("button", { class: "btn" }, data.links.length ? "再绑一个" : "生成绑定码");
    gen.onclick = async () => {
      gen.disabled = true;
      try {
        const { code, expiresAt } = await api("/api/account/feishu/code", { method: "POST" });
        const cmd = `/bind ${code}`;
        const copy = h("button", { class: "btn small" }, "复制");
        copy.onclick = () => copyText(cmd, copy);
        fill(
          codeBox,
          h(
            "div",
            { class: "list-item" },
            h(
              "div",
              { class: "grow" },
              h("div", { class: "t" }, h("code", {}, cmd)),
              h("div", { class: "s" }, `在飞书里私聊机器人（${data.bots.map((b) => b.name).join("、") || "飞书机器人"}）发这条消息，${Math.round((expiresAt - Date.now()) / 60000)} 分钟内有效。没用过机器人的话，要先让管理员批准你的配对码。`),
            ),
            copy,
          ),
        );
      } catch (err) {
        toast(err.message);
      }
      gen.disabled = false;
    };
    fill(
      box,
      h("h4", {}, "飞书账号", h("span", { class: "grow" }), gen),
      h("div", { class: "muted" }, "绑定后，你和飞书机器人的私聊就是你的个人会话：用你的记忆，/sessions 只列你的会话，/web 能接上你自己的 Web 会话。群聊不受影响。"),
      data.links.map((l) => {
        const rm = h("button", { class: "btn small danger" }, "解除绑定");
        rm.onclick = async () => {
          if (!await confirmDialog({ title: "解除飞书绑定？", message: `「${l.botName}」的这条私聊将不再使用你的记忆和工具。`, confirmText: "解除绑定", danger: true })) return;
          rm.disabled = true;
          try {
            await api("/api/account/feishu", { method: "DELETE", body: { botId: l.botId, openId: l.openId } });
            toast("已解除，那个私聊不再用你的记忆");
            void load();
          } catch (err) {
            toast(err.message);
            rm.disabled = false;
          }
        };
        return h(
          "div",
          { class: "list-item" },
          h("div", { class: "grow" }, h("div", { class: "t" }, l.botName), h("div", { class: "s" }, `${l.openIdShort} · 绑定于 ${relTime(l.boundAt)}`)),
          rm,
        );
      }),
      codeBox,
    );
  };
  await load();
}
