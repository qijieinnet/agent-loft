// 设置页：连接苹果应用（仅 macOS，2 列应用权限网格 + 极简 MCP 配置卡）。

let appleSigning = "local";

const APPLE_KINDS = [
  ["calendars", "日历", "读写日程"],
  ["reminders", "提醒事项", "读写待办"],
  ["notes", "备忘录", "读写笔记"],
  ["contacts", "通讯录", "读写联系人"],
  ["photos", "照片", "只读检索与导出"],
  ["mail", "邮件", "只读与起草"],
];
const APPLE_PANES = { calendars: "日历", reminders: "提醒事项", contacts: "通讯录", photos: "照片" };

function applePermText(kind, v) {
  if (kind === "notes" || kind === "mail") {
    if (v === "granted") return { text: "已授权", ok: true };
    if (v === "denied") return { text: "已拒绝", bad: true, fix: "settings" };
    if (v === "notDetermined") return { text: "未授权", fix: "request" };
    return { text: "待检测", fix: "request" };
  }
  const pane = APPLE_PANES[kind];
  if (v === "fullAccess") return { text: "完全访问", ok: true };
  if (v === "limited") return { text: "部分访问", ok: true, fix: "settings", tip: `在系统设置 → ${pane} 中可改为全部` };
  if (v === "writeOnly") return { text: "仅写入", bad: true, fix: "settings" };
  if (v === "denied") return { text: "已拒绝", bad: true, fix: "settings" };
  if (v === "restricted") return { text: "系统限制", bad: true };
  if (v === "notDetermined") return { text: "未授权", fix: "request" };
  return { text: "未知" };
}

async function appleAction(e, method, ...args) {
  e.currentTarget.disabled = true;
  try {
    await call(method, ...args);
  } catch (err) {
    alert(errText(err));
  }
  renderManage();
}

function appleSigningPicker() {
  return h(
    "div",
    { class: "row" },
    h("div", { class: "grow" }, h("div", {}, "签名方式"), h("div", { class: "sub" }, appleSigning === "local" ? "更新后保留系统授权" : "每次更新需重新授权")),
    h(
      "div",
      { class: "pick" },
      [
        ["local", "本机证书"],
        ["adhoc", "无证书"],
      ].map(([key, name]) =>
        h(
          "button",
          {
            class: appleSigning === key ? "on" : "",
            "aria-pressed": String(appleSigning === key),
            onclick: () => {
              appleSigning = key;
              renderManage();
            },
          },
          name,
        ),
      ),
    ),
  );
}

function copyButton(label, what, url) {
  return h(
    "button",
    {
      class: "btn",
      onclick: async (e) => {
        const btn = e.currentTarget;
        try {
          await call("appleMcpCopy", what, url);
          btn.textContent = "已复制";
          setTimeout(() => (btn.textContent = label), 1500);
        } catch (err) {
          alert(errText(err));
        }
      },
    },
    label,
  );
}

function appleMcpCard(m, busy) {
  if (!m) return null;
  const urls = [m.localUrl, ...m.lanUrls];
  const status = m.error ? m.error : m.running ? "运行中" : "启动中…";
  const port = h("input", {
    class: "num",
    type: "number",
    min: 1024,
    max: 65535,
    value: m.port,
    onchange: async (e) => {
      try {
        await call("appleMcpPort", Number(e.target.value));
      } catch (err) {
        alert(errText(err));
        e.target.value = m.port;
      }
    },
  });
  return h(
    "div",
    { class: "card" },
    h(
      "div",
      { class: "row" },
      h("span", { class: `dot ${m.error ? "offline" : m.running ? "online" : "unknown"}` }),
      h(
        "div",
        { class: "grow" },
        h("div", { class: "name" }, `MCP 服务 · ${status}`),
        urls.map((u) => h("div", { class: "sub mono" }, u)),
      ),
      h("div", { class: "actions" }, copyButton("Token", "token"), copyButton("Header", "header"), copyButton("Claude 命令", "claude", urls[0]), copyButton("JSON", "json", urls[0])),
    ),
    h(
      "div",
      { class: "row" },
      h("div", { class: "grow" }, "访问范围"),
      h(
        "div",
        { class: "pick" },
        [
          ["local", "仅本机"],
          ["lan", "局域网"],
        ].map(([key, name]) =>
          h("button", { class: m.scope === key ? "on" : "", "aria-pressed": String(m.scope === key), disabled: busy, onclick: () => call("appleMcpScope", key) }, name),
        ),
      ),
    ),
    h(
      "div",
      { class: "row" },
      h("div", { class: "grow" }, "端口与凭据"),
      h("div", { class: "actions" }, port, h("button", { class: "btn", disabled: busy, onclick: (e) => appleAction(e, "appleMcpRegenerate") }, "重置 Token")),
    ),
  );
}

function renderAppleCard(el) {
  const a = state.apple;
  if (!a) return fill(el);
  if (el.contains(document.activeElement) && document.activeElement.type === "number") return;
  const busy = !!a.busy;

  if (!a.installed) {
    fill(
      el,
      h(
        "div",
        { class: "card" },
        h(
          "div",
          { class: "row" },
          h("span", { class: "dot unknown" }),
          h(
            "div",
            { class: "grow" },
            h("div", { class: "name" }, a.busy === "enable" ? "正在连接…" : "未连接"),
            h("div", { class: "sub" }, "通过独立 Bridge + MCP 读写日历、提醒、备忘录、通讯录、照片与邮件"),
          ),
          h(
            "div",
            { class: "actions" },
            h("button", { class: "btn primary", disabled: busy || !a.available, onclick: (e) => appleAction(e, "appleEnable", appleSigning) }, "连接"),
          ),
        ),
        appleSigningPicker(),
        a.available ? null : h("div", { class: "row hint" }, "当前构建未包含 Agent Loft Bridge"),
        a.error ? h("div", { class: "row error-text" }, a.error) : null,
      ),
    );
    return;
  }

  const p = a.perms ?? {};
  const enabled = a.services ?? {};
  const allOk = APPLE_KINDS.every(([k]) => !enabled[k] || applePermText(k, p[k]).ok);
  const busyText = { upgrade: "更新 Bridge 中…", resign: "重新签名中…", disable: "断开中…" }[a.busy];

  const tiles = APPLE_KINDS.map(([kind, name, what]) => {
    const on = !!enabled[kind];
    const s = applePermText(kind, p[kind]);
    const requesting = a.busy === `request:${kind}`;
    const permLabel = !on ? what : requesting ? "等待授权…" : s.text;
    return h(
      "div",
      { class: `apple-tile${on ? "" : " off"}`, title: s.tip || `${name} · ${what}` },
      h(
        "div",
        { class: "apple-tile-head" },
        h("span", { class: `dot ${!on ? "unknown" : s.ok ? "online" : s.bad ? "offline" : "login"}` }),
        h("span", { class: "apple-tile-name" }, name),
        h("input", {
          type: "checkbox",
          class: "switch",
          checked: on,
          disabled: busy,
          onchange: (e) => call("appleService", kind, e.target.checked),
        }),
      ),
      h(
        "div",
        { class: "apple-tile-foot" },
        h("span", { class: `apple-tile-perm${on && s.ok ? " ok" : on && s.bad ? " bad" : ""}` }, permLabel),
        on && s.fix === "request"
          ? h("button", { class: "btn primary", disabled: busy, onclick: (e) => appleAction(e, "appleRequest", kind) }, "授权")
          : on && s.fix === "settings"
            ? h("button", { class: "btn", onclick: () => call("appleOpenPrivacy", kind) }, "系统设置")
            : null,
      ),
    );
  });

  fill(
    el,
    h(
      "div",
      { class: "card" },
      h(
        "div",
        { class: "row" },
        h("span", { class: `dot ${allOk ? "online" : "login"}` }),
        h(
          "div",
          { class: "grow" },
          h("div", { class: "name" }, busyText ?? (allOk ? "已连接" : "已连接 · 需补全权限")),
          h("div", { class: "sub" }, a.signing === "adhoc" ? "无证书签名" : "本机证书签名"),
        ),
        h(
          "div",
          { class: "actions" },
          h("button", { class: "btn", disabled: busy, onclick: (e) => appleAction(e, "appleResign", a.signing === "adhoc" ? "local" : "adhoc") }, a.signing === "adhoc" ? "换本机证书" : "换无证书"),
          h("button", { class: "btn", disabled: busy, onclick: (e) => appleAction(e, "appleDisable") }, "断开"),
        ),
      ),
      h(
        "div",
        { class: "row switch-row" },
        h("label", { for: "p-appleConfirm" }, h("div", {}, "删除与修改前弹窗确认")),
        h("input", { id: "p-appleConfirm", type: "checkbox", class: "switch", checked: a.confirmWrites, disabled: busy, onchange: (e) => call("appleConfirmWrites", e.target.checked) }),
      ),
      a.error ? h("div", { class: "row error-text" }, a.error) : null,
    ),
    h("div", { class: "apple-grid" }, tiles),
    h("div", { class: "section-label" }, "MCP 接入"),
    appleMcpCard(a.mcp, busy),
  );
}
