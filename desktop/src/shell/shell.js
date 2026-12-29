// 桌面端本地界面：
//   - 独立设置窗口（mode=utility）：左侧原生双栏导航（服务器 / 菜单栏 / 启动与休眠 / 苹果应用 / 用量汇总 / 更新），右侧极简交互卡片；
//   - 主窗口无顶栏兜底页（mode=fallback）：仅首次启动向导或主入口离线/证书确认时显示。

let state = null;
let quotaSelection;
let metricSelection;
const $nav = document.getElementById("utility-nav");
const $panel = document.getElementById("panel");

const call = (method, ...args) => window.loft.call(method, ...args);

/** 当前选中的设置分页 */
let activeTab = "servers";
let lastStatePanel = null;

const NAV_ICON = {
  servers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
  menubar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 8 8" stroke-width="2.6"/></svg>',
  power: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>',
  apple: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="17" rx="3"/><path d="M8 2v4M16 2v4M3 10h18"/></svg>',
  usage: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16"/><path d="M8 16v-5M12 16V6M16 16v-8"/></svg>',
  about: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0-4-4m4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
};

function navItems() {
  const hasUpdate = !!state.system.update.available;
  const serverUpdate = state.servers.some((s) => s.server?.updateAvailable && s.server.canUpgrade);
  const appleOk = state.apple?.installed;
  const awakeOn = !!state.awake?.keeping;
  return [
    { id: "servers", label: "服务器", dot: serverUpdate ? "warn" : "" },
    { id: "menubar", label: IS_MAC ? "菜单栏" : "托盘监控", dot: "" },
    { id: "power", label: "启动与休眠", dot: awakeOn ? "ok" : "" },
    ...(state.apple ? [{ id: "apple", label: "苹果应用", dot: appleOk ? "ok" : "" }] : []),
    "sep",
    { id: "usage", label: "用量汇总", dot: "" },
    { id: "about", label: "更新与关于", dot: hasUpdate ? "red" : "" },
  ];
}

function selectTab(id) {
  if (id === activeTab) return;
  activeTab = id;
  if (state) {
    const nextPanel = id === "usage" ? "usage" : "manage";
    if (state.panel !== nextPanel) {
      state.panel = nextPanel;
      lastStatePanel = nextPanel;
      void call("switchUtilityPanel", nextPanel);
    }
  }
  mode = null;
  render();
}

function renderNav() {
  const isUtility = state.mode === "utility";
  document.body.classList.toggle("fullscreen", !!state.fullscreen);
  document.body.classList.toggle("fallback-mode", !isUtility);
  $nav.hidden = !isUtility;
  if (!isUtility) return;

  const list = h(
    "div",
    { class: "nav-list", role: "tablist", "aria-orientation": "vertical" },
    navItems().map((it) => {
      if (it === "sep") return h("div", { class: "nav-sep" });
      const on = activeTab === it.id;
      const ic = h("span", { class: "nav-icon", "aria-hidden": "true" });
      ic.innerHTML = NAV_ICON[it.id];
      return h(
        "button",
        {
          class: `nav-item${on ? " on" : ""}`,
          "data-tab": it.id,
          role: "tab",
          "aria-selected": String(on),
          onclick: () => selectTab(it.id),
        },
        ic,
        h("span", { class: "nav-label" }, it.label),
        it.dot ? h("span", { class: `nav-dot ${it.dot === "red" ? "" : it.dot}`.trim() }) : null,
      );
    }),
  );

  $nav.replaceChildren(
    h(
      "div",
      { class: "nav-brand" },
      h("img", { src: "../../assets/icon.png", alt: "" }),
      h("span", { class: "nav-brand-name" }, "Agent Loft"),
      h("span", { class: "nav-brand-ver" }, `v${state.version}`),
    ),
    list,
  );
}

// ---------- 右侧内容区 ----------

let mode = null;
let manage = {};

function renderPanel() {
  if (state.mode === "utility") {
    if (activeTab === "usage") {
      if (mode !== "usage") usagePanel.build($panel);
      mode = "usage";
      return;
    }
    const wantMode = `tab:${activeTab}`;
    if (mode !== wantMode) buildTab(activeTab);
    mode = wantMode;
    renderTab(activeTab);
    return;
  }

  if (!state.onboarded || wizardOverride) {
    if (!mode?.startsWith("wizard")) wiz.built = null;
    mode = "wizard";
    renderWizard();
    return;
  }

  const active = state.servers.find((s) => s.id === state.primaryId);
  if (!active) {
    mode = "empty";
    $panel.replaceChildren(
      h(
        "div",
        { class: "panel-inner notice" },
        h("h1", {}, "连接你的服务器"),
        h("p", { class: "muted" }, "添加一台 Agent Loft 服务器作为桌面端主入口"),
        h(
          "div",
          { class: "actions" },
          h("button", { class: "btn primary", onclick: () => openServerDialog(null) }, "连接主入口"),
          h("button", { class: "btn", onclick: () => call("manage") }, "桌面端设置"),
        ),
      ),
    );
    return;
  }

  mode = `server:${active.id}:${active.connecting ? "connecting" : active.loadFailed ? "failed" : "ok"}:${active.cert ? "cert" : ""}`;
  if (active.connecting) {
    $panel.replaceChildren(
      h(
        "div",
        { class: "panel-inner notice" },
        serverIcon(active, "big-avatar"),
        h("h1", {}, `正在连接「${active.name}」`),
        h("p", { class: "muted" }, active.url),
        h("div", { class: "actions" }, h("button", { class: "btn", onclick: () => call("manage") }, "桌面端设置")),
      ),
    );
    return;
  }
  if (!active.loadFailed) {
    $panel.replaceChildren();
    return;
  }
  $panel.replaceChildren(active.cert ? certNotice(active) : offlineNotice(active));
}

function isLoopbackAddress(url) {
  try {
    const { hostname } = new URL(url);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

function describeOfflineFailure(s) {
  const code = Number(s.loadFailed?.code);
  const errorName = String(s.loadFailed?.message ?? "").trim().replace(/^net::/i, "");
  const localNetwork = IS_MAC && (code === -109 || errorName === "ERR_ADDRESS_UNREACHABLE") && !isLoopbackAddress(s.url);
  if (localNetwork) {
    return {
      localNetwork: true,
      code,
      errorName: errorName || "ERR_ADDRESS_UNREACHABLE",
      heading: `无法访问「${s.name}」`,
      reason: "macOS 阻止了局域网连接，开启「本地网络」权限后重试即可恢复。",
    };
  }
  const reasons = {
    ERR_ADDRESS_UNREACHABLE: "当前网络无法到达该地址，请确认设备与服务器网络连通。",
    ERR_CONNECTION_REFUSED: "目标端口未响应，请确认服务端已启动且地址正确。",
    ERR_NAME_NOT_RESOLVED: "域名无法解析，请检查地址拼写或 DNS 设置。",
    ERR_CONNECTION_TIMED_OUT: "服务器长时间未响应，请检查网络连通性。",
    ERR_TIMED_OUT: "服务器长时间未响应，请检查网络连通性。",
    ERR_INTERNET_DISCONNECTED: "当前设备未连接到网络。",
  };
  return {
    localNetwork: false,
    code,
    errorName,
    heading: `连不上「${s.name}」`,
    reason: reasons[errorName] || "",
  };
}

function offlineNotice(s) {
  const info = describeOfflineFailure(s);
  const codeBadge = [Number.isFinite(info.code) && info.code !== 0 ? String(info.code) : "", info.errorName].filter(Boolean).join(" · ");
  const guide = info.localNetwork
    ? h(
        "div",
        { class: "notice-guide", "aria-label": "本地网络权限路径" },
        h(
          "div",
          { class: "notice-steps" },
          h("span", { class: "notice-step" }, "系统设置"),
          h("span", { class: "notice-chev", "aria-hidden": "true" }, "›"),
          h("span", { class: "notice-step" }, "隐私与安全性"),
          h("span", { class: "notice-chev", "aria-hidden": "true" }, "›"),
          h("span", { class: "notice-step" }, "本地网络"),
          h("span", { class: "notice-chev", "aria-hidden": "true" }, "›"),
          h(
            "span",
            { class: "notice-step toggle" },
            h("span", {}, "Agent Loft"),
            h("span", { class: "mini-switch", "aria-hidden": "true" }, h("i")),
          ),
        ),
      )
    : null;
  return h(
    "div",
    { class: "panel-inner notice" },
    serverIcon(s, "big-avatar"),
    h("h1", {}, info.heading),
    info.reason ? h("p", { class: "muted notice-reason" }, info.reason) : null,
    h(
      "div",
      { class: "notice-meta" },
      h("span", { class: "notice-pill mono" }, s.url),
      codeBadge ? h("span", { class: `notice-pill code mono${info.localNetwork ? " warn" : ""}` }, codeBadge) : null,
    ),
    guide,
    h(
      "div",
      { class: "actions" },
      h("button", { class: "btn primary", onclick: () => call("reload", s.id) }, "重试"),
      info.localNetwork
        ? h("button", { class: "btn", onclick: () => call("openLocalNetworkSettings") }, "打开本地网络设置")
        : null,
      h("button", { class: "btn", onclick: () => openServerDialog(s) }, "修改地址"),
      h("button", { class: "btn", onclick: () => call("manage") }, "桌面端设置"),
    ),
  );
}

function certNotice(s) {
  return h(
    "div",
    { class: "panel-inner notice" },
    serverIcon(s, "big-avatar"),
    h("h1", {}, "证书不受信任"),
    h("p", { class: "muted" }, `${s.url}（${s.cert.error}）`),
    h(
      "div",
      { class: "fingerprint mono" },
      h("div", {}, `指纹：${s.cert.fingerprint}`),
      h("div", {}, `签发给：${s.cert.subject}`),
      h("div", {}, `签发者：${s.cert.issuer}`),
    ),
    h(
      "div",
      { class: "actions" },
      h("button", { class: "btn primary", onclick: () => call("trustCert", s.id) }, "信任此证书"),
      h("button", { class: "btn", onclick: () => call("reload", s.id) }, "重试"),
      h("button", { class: "btn", onclick: () => call("manage") }, "桌面端设置"),
    ),
  );
}

// ---------- 各设置分页构建与渲染 ----------

function buildTab(tab) {
  manage = {};
  if (tab === "servers") {
    manage.head = h("div", { class: "page-head" });
    manage.primaryCard = h("div", { class: "card primary-card" });
    manage.syncedHead = h("div", { class: "section-head" });
    manage.list = h("div", { class: "card server-list" });
    manage.syncLabel = h("div", { class: "section-label" }, "跨服目录同步");
    manage.sync = h("div", { class: "card" });
    manage.local = h("div", { class: "card" });
    $panel.replaceChildren(
      h(
        "div",
        { class: "panel-inner" },
        manage.head,
        manage.primaryCard,
        manage.syncedHead,
        manage.list,
        manage.syncLabel,
        manage.sync,
        h("div", { class: "section-label" }, "本机服务端"),
        manage.local,
      ),
    );
    return;
  }

  if (tab === "menubar") {
    manage.winDock = IS_WIN ? h("div", { class: "card" }) : null;
    manage.quota = h("div", { class: "card" });
    manage.metrics = h("div", { class: "card" });
    $panel.replaceChildren(
      h(
        "div",
        { class: "panel-inner" },
        h("div", { class: "page-head" }, h("h1", {}, IS_MAC ? "菜单栏" : "托盘与监控")),
        IS_WIN ? h("div", { class: "section-label" }, "底部工具栏") : null,
        manage.winDock,
        h("div", { class: "section-label" }, "账号额度"),
        manage.quota,
        h("div", { class: "section-label" }, "设备资源"),
        manage.metrics,
      ),
    );
    return;
  }

  if (tab === "power") {
    manage.head = h("div", { class: "page-head" });
    manage.startup = h("div", { class: "card" });
    manage.sleep = h("div", { class: "card" });
    $panel.replaceChildren(
      h(
        "div",
        { class: "panel-inner" },
        manage.head,
        manage.startup,
        h("div", { class: "section-label" }, "防休眠"),
        manage.sleep,
      ),
    );
    return;
  }

  if (tab === "apple") {
    manage.apple = h("div");
    $panel.replaceChildren(
      h(
        "div",
        { class: "panel-inner" },
        h("div", { class: "page-head" }, h("h1", {}, "苹果应用")),
        manage.apple,
      ),
    );
    return;
  }

  if (tab === "about") {
    manage.update = h("div", { class: "card", id: "update-card" });
    $panel.replaceChildren(
      h(
        "div",
        { class: "panel-inner" },
        h("div", { class: "page-head" }, h("h1", {}, "更新与关于")),
        manage.update,
      ),
    );
  }
}

/** 供 apple.js 等回调兼容触发重绘 */
function renderManage() {
  if (state?.mode === "utility" && activeTab !== "usage") renderTab(activeTab);
}

function renderTab(tab) {
  if (tab === "servers") {
    const primary = state.servers.find((s) => s.id === state.primaryId) ?? state.servers[0] ?? null;
    const remotes = state.servers.filter((s) => !primary || s.id !== primary.id);
    const localRunning = !!state.system.local?.running;
    const isLocalPrimary = !!primary && primary.id === state.localId;
    const storedRemote = (state.storedServers ?? []).find((s) => s.id !== state.localId) ?? null;

    const modeSwitch = h(
      "div",
      { class: "seg-switch", role: "group", "aria-label": "主入口模式" },
      h(
        "button",
        {
          type: "button",
          class: `seg-btn${isLocalPrimary ? " on" : ""}`,
          disabled: !isLocalPrimary && !localRunning && !state.localId,
          title: localRunning || state.localId ? "使用本机服务端作为主入口" : "请先安装并启动本机服务端",
          onclick: () => {
            if (!isLocalPrimary) void call("useLocalPrimary");
          },
        },
        "本机",
      ),
      h(
        "button",
        {
          type: "button",
          class: `seg-btn${primary && !isLocalPrimary ? " on" : ""}`,
          onclick: () => {
            if (primary && !isLocalPrimary) return;
            if (storedRemote) void call("setPrimary", storedRemote.id);
            else void openServerDialog(null);
          },
        },
        "远端",
      ),
    );

    manage.head.replaceChildren(h("h1", {}, "服务器"), modeSwitch);

    if (!primary) {
      manage.primaryCard.replaceChildren(
        h(
          "div",
          { class: "row" },
          h("div", { class: "grow muted" }, "尚未连接主入口服务器"),
          h("button", { class: "btn primary", onclick: () => openServerDialog(null) }, "连接主入口"),
        ),
      );
    } else {
      manage.primaryCard.replaceChildren(
        h(
          "div",
          { class: "server-item primary-item", "data-id": primary.id },
          h(
            "div",
            { class: "row" },
            serverIcon(primary, "mini-avatar"),
            h(
              "div",
              { class: "grow" },
              h("div", { class: "name" }, primary.name, h("span", { class: "primary-badge" }, "主入口")),
              h(
                "div",
                { class: "sub" },
                h("span", { class: `dot ${primary.status}`, style: { marginRight: "6px", verticalAlign: "0" } }),
                [
                  STATUS_TEXT[primary.status] ?? primary.status,
                  primary.url,
                  primary.trusted ? "已信任证书" : "",
                  primary.serviceTokenId ? "CF Token" : "",
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
              serverVersionLine(primary),
            ),
            h(
              "div",
              { class: "actions" },
              serverUpgradeButton(primary),
              h("button", { class: "btn", onclick: () => openServerDialog(primary) }, "编辑"),
            ),
          ),
        ),
      );
    }

    const pd = state.primaryDirectory ?? { status: "idle", syncing: false, count: 0 };
    const syncBadge = pd.syncing
      ? h("span", { class: "status-pill" }, "同步中…")
      : remotes.length > 0
        ? h("span", { class: "status-pill ok" }, `${remotes.length} 台`)
        : pd.status === "login"
          ? h("span", { class: "status-pill warn" }, "待登录")
          : null;

    manage.syncedHead.replaceChildren(
      h("div", { class: "section-head-title" }, h("span", { class: "section-label" }, "已同步的远端"), syncBadge),
      h(
        "div",
        { class: "actions" },
        primary
          ? h(
              "button",
              { class: "btn", disabled: !!pd.syncing, onclick: () => call("refreshDirectory") },
              pd.syncing ? "同步中" : "同步",
            )
          : null,
        primary ? h("button", { class: "btn", onclick: () => call("showMain") }, "在主窗口管理") : null,
      ),
    );

    manage.list.hidden = false;
    if (!remotes.length) {
      manage.list.replaceChildren(
        h(
          "div",
          { class: "row" },
          h(
            "div",
            { class: "grow muted" },
            pd.status === "login"
              ? "在主窗口登录主入口后，将自动同步远端服务器到托盘与用量汇总"
              : "在主窗口 Web 端添加的远端服务器会自动同步到这里",
          ),
          primary ? h("button", { class: "btn", onclick: () => call("showMain") }, "打开主窗口") : null,
        ),
      );
    } else {
      manage.list.replaceChildren(
        ...remotes.map((s) => {
          const needAuth = s.status === "login" || s.status === "access" || s.status === "setup";
          return h(
            "div",
            { class: "server-item", "data-id": s.id },
            h(
              "div",
              { class: "row" },
              serverIcon(s, "mini-avatar"),
              h(
                "div",
                { class: "grow" },
                h("div", { class: "name" }, s.name),
                h(
                  "div",
                  { class: "sub" },
                  h("span", { class: `dot ${s.status}`, style: { marginRight: "6px", verticalAlign: "0" } }),
                  [
                    STATUS_TEXT[s.status] ?? s.status,
                    s.url,
                    s.trusted ? "已信任证书" : "",
                    s.serviceTokenId ? "CF Token" : "",
                  ]
                    .filter(Boolean)
                    .join(" · "),
                ),
                serverVersionLine(s),
              ),
              h(
                "div",
                { class: "actions" },
                serverUpgradeButton(s),
                h("button", { class: "btn", onclick: () => call("open", s.id) }, needAuth ? "去登录" : "打开"),
              ),
            ),
          );
        }),
      );
    }
    renderDirectorySyncCard(manage.syncLabel, manage.sync);
    renderLocalCard(manage.local);
    return;
  }

  if (tab === "menubar") {
    renderMenubarTab();
    return;
  }

  if (tab === "power") {
    renderPowerTab();
    return;
  }

  if (tab === "apple") {
    renderAppleCard(manage.apple);
    return;
  }

  if (tab === "about") {
    renderUpdateCard(manage.update);
  }
}

function renderDirectorySyncCard(labelEl, card) {
  const stored = state.storedServers ?? state.servers;
  const remotes = stored.filter((s) => s.id !== state.localId);
  const show = !!state.localId && remotes.length > 0;
  labelEl.hidden = !show;
  card.hidden = !show;
  if (!show) return;

  const ds = state.directorySync ?? { hubId: null, active: false, status: "idle", syncing: false, rawList: [], transposed: null, match: { id: null, source: null } };
  const hubId = ds.hubId ?? "";
  const totalCount = ds.transposed ? ds.transposed.list.length + 1 : 0;

  let badge = null;
  if (hubId) {
    if (ds.needsLocalPrimary) {
      badge = h("span", { class: "status-pill warn" }, h("span", { class: "dot login" }), "需以本机为主入口");
    } else if (ds.syncing) {
      badge = h("span", { class: "status-pill" }, "同步中…");
    } else if (ds.status === "synced") {
      badge = h("span", { class: "status-pill ok" }, h("span", { class: "dot online" }), `已同步 · ${totalCount} 台`);
    } else if (ds.status === "cached") {
      badge = h("span", { class: "status-pill warn" }, h("span", { class: "dot login" }), `离线缓存 · ${totalCount} 台`);
    } else if (ds.status === "login") {
      badge = h("span", { class: "status-pill warn" }, h("span", { class: "dot login" }), "待登录中心服");
    } else if (ds.status === "offline") {
      badge = h("span", { class: "status-pill warn" }, h("span", { class: "dot offline" }), "中心服暂不可达");
    }
  }

  const hubSelect = h(
    "select",
    {
      class: "select",
      "aria-label": "目录同步源",
      onchange: (e) => void call("setDirectoryHub", e.target.value || null),
    },
    h("option", { value: "", selected: !hubId }, "关闭"),
    ...remotes.map((s) => h("option", { value: s.id, selected: s.id === hubId }, `${s.icon ? `${s.icon} ` : ""}${s.name}`)),
  );

  const rows = [
    h(
      "div",
      { class: "row" },
      h(
        "div",
        { class: "grow" },
        h("div", { class: "name sync-title" }, "目录同步源", badge),
        ds.error && hubId ? h("div", { class: "sub" }, ds.error) : null,
      ),
      h(
        "div",
        { class: "actions" },
        hubId && ds.needsLocalPrimary
          ? h("button", { class: "btn primary", onclick: () => call("setPrimary", state.localId) }, "切回本机主入口")
          : null,
        hubSelect,
        hubId
          ? h("button", { class: "btn", disabled: ds.syncing, onclick: () => call("refreshDirectory") }, ds.syncing ? "同步中" : "同步")
          : null,
      ),
    ),
  ];

  if (hubId && ds.transposed) {
    const localNode = ds.transposed.self;
    rows.push(
      h(
        "div",
        { class: "row sync-topo-row" },
        h(
          "div",
          { class: "sync-topo" },
          h(
            "span",
            { class: "topo-chip local", title: "本机流量 100% 走 127.0.0.1 回环，断网亦可用" },
            h("span", { class: "dot online" }),
            `${localNode.icon ? `${localNode.icon} ` : ""}${localNode.name}`,
            h("span", { class: "topo-meta" }, "127.0.0.1"),
          ),
          h("span", { class: "topo-arrow" }, "+"),
          ...ds.transposed.list.map((item) =>
            h(
              "span",
              { class: "topo-chip", title: item.url },
              `${item.icon ? `${item.icon} ` : ""}${item.name}`,
            ),
          ),
        ),
      ),
    );
  }

  if (hubId && ds.rawList?.length > 0) {
    const curVal = ds.match?.source === "manual"
      ? ds.match.id
      : ds.match?.source === "none-manual"
        ? "__none__"
        : "";
    const matchedItem = ds.match?.id ? ds.rawList.find((x) => x.id === ds.match.id) : null;
    const autoLabel = matchedItem && !curVal ? `自动识别：${matchedItem.name}` : "自动识别";
    const matchSelect = h(
      "select",
      {
        class: "select",
        "aria-label": "目录中对应本机的条目",
        onchange: (e) => void call("setDirectoryLocalMatch", e.target.value || null),
      },
      h("option", { value: "", selected: !curVal }, autoLabel),
      ...ds.rawList.map((item) => h("option", { value: item.id, selected: curVal === item.id }, `${item.icon ? `${item.icon} ` : ""}${item.name}`)),
      h("option", { value: "__none__", selected: curVal === "__none__" }, "本机不在目录中"),
    );
    rows.push(
      h(
        "div",
        { class: "row" },
        h(
          "div",
          { class: "grow" },
          h("div", { class: "name" }, "目录中的本机项"),
          h("div", { class: "sub" }, matchedItem ? `已替换为 127.0.0.1 直连（绕过 ${matchedItem.url}）` : "若本机在目录中，选中后将自动替换为本机直连"),
        ),
        matchSelect,
      ),
    );
  }

  fill(card, ...rows);
}

// ---------- 菜单栏 / 托盘监控 ----------

function miniRingSvg(pct, color = "var(--accent)") {
  const r = 6;
  const c = 2 * Math.PI * r;
  const dash = ((Math.max(4, Math.min(100, pct)) / 100) * c).toFixed(1);
  const el = h("span", { class: "mb-ring" });
  el.innerHTML = `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="${r}" fill="none" stroke="var(--track)" stroke-width="2.2"/><circle cx="8" cy="8" r="${r}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="${dash} ${c.toFixed(1)}" transform="rotate(-90 8 8)"/></svg>`;
  return el;
}

function menubarPreviewStrip(p) {
  if (!IS_MAC) return null;
  const qCount = quotaSelection.expandItems(p.trayItems).length;
  const mCount = p.trayMetricItems.length;
  const total = qCount + mCount;
  const samplePct = p.trayBarMode === "used" ? 32 : 68;
  const strip = [];
  if (total === 0) {
    strip.push(h("span", { class: "mb-ring-empty" }, "默认应用图标"));
  } else {
    if (qCount > 0) strip.push(h("span", { class: "mb-ring" }, miniRingSvg(samplePct, "var(--accent)"), `额度 ×${qCount}`));
    if (mCount > 0) strip.push(h("span", { class: "mb-ring" }, miniRingSvg(42, "var(--accent-2)"), `资源 ×${mCount}`));
  }
  return h(
    "div",
    { class: "menubar-preview", title: "按住 ⌘ 可拖动菜单栏图标顺序" },
    h("span", { class: "menubar-preview-label" }, total ? "菜单栏实时预览（⌘ 可拖排）" : "未勾选时显示默认图标"),
    h("div", { class: "menubar-strip" }, strip),
  );
}

function trayPicker(items) {
  const selected = quotaSelection.expandItems(items);
  const lines = [["*", "全部（最高）"]];
  for (const s of state.servers) {
    if (state.servers.length > 1 || selected.some((key) => key.startsWith(s.id + ":"))) lines.push([s.id, s.name]);
  }
  return h(
    "div",
    { class: "row" },
    h(
      "div",
      { class: "grow" },
      h("div", { class: "name" }, "显示项"),
      h(
        "div",
        { class: "tray-pick" },
        lines.map(([sid, label]) => {
          const pool = sid === "*" ? state.servers : state.servers.filter((s) => s.id === sid);
          return h(
            "div",
            { class: "tray-line" },
            h("span", { class: "tray-label" }, label),
            h(
              "div",
              { class: "pick quota-picks" },
              quotaSelection.quotaChoices(pool).map((w) => {
                const key = sid + ":" + w.key;
                const checked = selected.includes(key);
                return h(
                  "label",
                  {},
                  h("input", {
                    type: "checkbox",
                    checked,
                    onchange: (e) => {
                      const next = new Set(quotaSelection.expandItems(state.prefs.trayItems));
                      if (e.target.checked) next.add(key);
                      else next.delete(key);
                      state.prefs.trayItems = [...next];
                      void call("setPref", "trayItems", state.prefs.trayItems);
                    },
                  }),
                  w.label,
                );
              }),
            ),
          );
        }),
      ),
    ),
  );
}

function metricPicker(items) {
  const selected = new Set(items);
  const rows = state.servers.map((s) => {
    const reason = s.status !== "online"
      ? STATUS_TEXT[s.status]
      : s.metricsUnsupported
        ? "版本不支持"
        : s.metricsForbidden || !s.isAdmin
          ? "需管理员"
          : "";
    const choices = metricSelection.METRIC_CHOICES.map(({ id, label }) => {
      const key = s.id + ":" + id;
      const checked = selected.has(key);
      return h(
        "label",
        { title: reason || `${s.name} · ${label}` },
        h("input", {
          type: "checkbox",
          value: key,
          checked,
          disabled: !!reason && !checked,
          "aria-label": s.name + " · " + label,
          onchange: (e) => {
            const next = new Set(state.prefs.trayMetricItems);
            if (e.target.checked) next.add(key);
            else next.delete(key);
            state.prefs.trayMetricItems = [...next];
            void call("setPref", "trayMetricItems", state.prefs.trayMetricItems);
          },
        }),
        label,
      );
    });
    return h(
      "div",
      { class: "tray-line" },
      h("div", { class: "tray-label", title: s.name }, s.name, reason ? h("span", { class: "sub", style: { marginLeft: "6px" } }, reason) : null),
      h("div", { class: "pick metric-picks" }, choices),
    );
  });
  return h(
    "div",
    { class: "row" },
    h(
      "div",
      { class: "grow" },
      h("div", { class: "name" }, "监控指标"),
      rows.length ? h("div", { class: "tray-pick" }, rows) : h("div", { class: "sub", style: { marginTop: "6px" } }, "连接主入口后可选"),
    ),
  );
}

function winTaskbarPreview(p) {
  if (!IS_WIN) return null;
  const qCount = quotaSelection.expandItems(p.trayItems).length;
  const mCount = p.trayMetricItems.length;
  const total = qCount + mCount;
  const samplePct = p.trayBarMode === "used" ? 32 : 68;
  const dots = [];
  for (let i = 0; i < Math.min(qCount, 3); i++) dots.push(miniRingSvg(samplePct, "var(--accent)"));
  for (let i = 0; i < Math.min(mCount, 3); i++) dots.push(miniRingSvg(42, "var(--accent-2)"));
  if (!dots.length) dots.push(h("span", { class: "wt-empty-dot" }));

  const mode = p.winWidgetMode ?? "dock";
  const corner = p.winWidgetCorner ?? "bottom-left";
  const leftOn = mode === "dock" && corner === "bottom-left";
  const rightOn = mode === "dock" && corner === "bottom-right";
  const trayOn = mode === "tray";

  const applyDock = (nextCorner) => {
    if (p.winWidgetMode !== "dock") void call("setPref", "winWidgetMode", "dock");
    if (p.winWidgetCorner !== nextCorner) void call("setPref", "winWidgetCorner", nextCorner);
  };

  return h(
    "div",
    { class: "wt-stage" },
    h(
      "div",
      { class: "wt-bar", role: "group", "aria-label": "Windows 任务栏布局预览" },
      h(
        "button",
        {
          type: "button",
          class: `wt-slot wt-left${leftOn ? " on" : ""}`,
          title: "贴边状态条 · 左下角",
          onclick: () => applyDock("bottom-left"),
        },
        leftOn ? dots : h("span", { class: "wt-ghost" }, "左下"),
      ),
      h(
        "div",
        { class: "wt-center", "aria-hidden": "true" },
        h("span", { class: "wt-win-logo" }),
        h("span", { class: "wt-app" }),
        h("span", { class: "wt-app" }),
        h("span", { class: "wt-app" }),
      ),
      h(
        "div",
        { class: "wt-right-group" },
        h(
          "button",
          {
            type: "button",
            class: `wt-slot wt-right${rightOn ? " on" : ""}`,
            title: "贴边状态条 · 右下角",
            onclick: () => applyDock("bottom-right"),
          },
          rightOn ? dots : h("span", { class: "wt-ghost" }, "右下"),
        ),
        h(
          "button",
          {
            type: "button",
            class: `wt-slot wt-tray${trayOn ? " on" : ""}`,
            title: "右下角原生托盘圆环（首次从 ^ 拖出固定）",
            onclick: () => call("setPref", "winWidgetMode", "tray"),
          },
          h("span", { class: "wt-chev", "aria-hidden": "true" }, "⌃"),
          trayOn ? dots : h("span", { class: "wt-tray-dot" }),
        ),
        h("span", { class: "wt-clock", "aria-hidden": "true" }, "09:41"),
      ),
    ),
    trayOn
      ? h("div", { class: "wt-hint-chip" }, "⌃ 溢出区拖出图标即可永久固定")
      : total === 0 && mode !== "off"
        ? h("div", { class: "wt-hint-chip" }, "在下方勾选至少一项额度或资源")
        : null,
  );
}

function renderMenubarTab() {
  const p = state.prefs;
  const editing = document.activeElement;
  if ([manage.quota, manage.metrics].some((card) => card?.contains(editing)) && editing?.type === "number") return;

  if (IS_WIN && manage.winDock) {
    const mode = p.winWidgetMode ?? "dock";
    const corner = p.winWidgetCorner ?? "bottom-left";
    fill(
      manage.winDock,
      winTaskbarPreview(p),
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, "显示方式"),
        h(
          "div",
          { class: "pick" },
          [
            ["dock", "贴边状态条"],
            ["tray", "原生托盘"],
            ["off", "关闭"],
          ].map(([key, name]) =>
            h("button", { class: mode === key ? "on" : "", "aria-pressed": String(mode === key), onclick: () => call("setPref", "winWidgetMode", key) }, name),
          ),
        ),
      ),
      mode === "dock"
        ? h(
            "div",
            { class: "row" },
            h("div", { class: "grow" }, "停靠位置"),
            h(
              "div",
              { class: "pick" },
              [
                ["bottom-left", "左下角"],
                ["bottom-right", "右下角"],
              ].map(([key, name]) =>
                h("button", { class: corner === key ? "on" : "", "aria-pressed": String(corner === key), onclick: () => call("setPref", "winWidgetCorner", key) }, name),
              ),
            ),
          )
        : null,
    );
  }

  const quotaInterval = h("input", {
    class: "num",
    type: "number",
    min: 1,
    max: 1440,
    value: p.quotaRefreshMin,
    onchange: (e) => {
      const v = Number(e.target.value);
      if (Number.isFinite(v) && v >= 1) void call("setPref", "quotaRefreshMin", v);
    },
  });

  const showBarSettings = IS_MAC || IS_WIN;

  fill(
    manage.quota,
    menubarPreviewStrip(p),
    showBarSettings ? trayPicker(p.trayItems) : null,
    showBarSettings
      ? h(
          "div",
          { class: "row" },
          h("div", { class: "grow" }, "进度环方向"),
          h(
            "div",
            { class: "pick" },
            [
              ["remaining", "剩余比例"],
              ["used", "已用比例"],
            ].map(([key, name]) =>
              h("button", { class: p.trayBarMode === key ? "on" : "", "aria-pressed": String(p.trayBarMode === key), onclick: () => call("setPref", "trayBarMode", key) }, name),
            ),
          ),
        )
      : null,
    h("div", { class: "row" }, h("div", { class: "grow" }, "刷新间隔"), h("span", { class: "num-wrap" }, quotaInterval, "分钟")),
  );

  fill(
    manage.metrics,
    showBarSettings ? metricPicker(p.trayMetricItems) : null,
    h(
      "div",
      { class: "row" },
      h("label", { class: "grow", for: "p-metricsRefreshSec" }, "采样间隔"),
      h(
        "span",
        { class: "num-wrap" },
        h("input", {
          id: "p-metricsRefreshSec",
          class: "num",
          type: "number",
          min: 3,
          max: 300,
          value: p.metricsRefreshSec,
          onchange: ({ target }) => {
            const v = target.valueAsNumber;
            target.value = Number.isFinite(v) ? Math.max(3, Math.min(300, Math.round(v))) : p.metricsRefreshSec;
            void call("setPref", "metricsRefreshSec", target.valueAsNumber);
          },
        }),
        "秒",
      ),
    ),
  );
}

// ---------- 启动与休眠 ----------

const AWAKE_MODES = [
  ["system", "跟随系统"],
  ["always", "永不休眠"],
  ...(IS_MAC ? [["scheduled", "定时休眠"]] : []),
];
const WINDOW_LENGTHS = [30, 60, 120, 180, 240, 360, 480, 600, 720];
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const lengthText = (min) => (min < 60 ? `${min} 分钟` : `${min / 60} 小时`);

function sleepWindowRow(w, list) {
  const save = (patch) => call("setPref", "sleepWindows", list.map((x) => (x.id === w.id ? { ...x, ...patch } : x)));
  const end = w.start + w.length;
  return h(
    "div",
    { class: `sleep-window ${w.enabled ? "" : "off"}` },
    h("input", { type: "checkbox", class: "switch", checked: w.enabled, title: "启用此时段", onchange: (e) => save({ enabled: e.target.checked }) }),
    h("input", {
      type: "time",
      class: "time",
      value: hhmm(w.start),
      onchange: (e) => {
        const [hh, mm] = e.target.value.split(":").map(Number);
        if (Number.isFinite(hh) && Number.isFinite(mm)) void save({ start: hh * 60 + mm });
      },
    }),
    h("span", { class: "sub" }, "起"),
    h(
      "select",
      { class: "len", onchange: (e) => save({ length: Number(e.target.value) }) },
      WINDOW_LENGTHS.map((m) => h("option", { value: m, selected: m === w.length }, lengthText(m))),
    ),
    h("span", { class: "sub end" }, `至 ${end >= 1440 ? "次日 " : ""}${hhmm(end % 1440)}`),
    h(
      "div",
      { class: "days" },
      WEEKDAYS.map((name, d) => {
        const on = w.days.includes(d);
        return h(
          "button",
          {
            class: on ? "on" : "",
            "aria-pressed": String(on),
            onclick: () => save({ days: on ? w.days.filter((x) => x !== d) : [...w.days, d].sort((a, b) => a - b) }),
          },
          name,
        );
      }),
    ),
    list.length > 1
      ? h("button", { class: "btn icon-btn", title: "删除时段", onclick: () => call("setPref", "sleepWindows", list.filter((x) => x.id !== w.id)) }, "×")
      : null,
  );
}

function renderPowerTab() {
  const p = state.prefs;
  const a = state.awake;
  const editing = document.activeElement;
  if (manage.sleep?.contains(editing) && ["number", "time"].includes(editing?.type)) return;

  const pill = a?.keeping
    ? h("span", { class: "status-pill ok" }, h("span", { class: "dot online" }), a.reason || "防休眠中")
    : a?.waiting
      ? h("span", { class: "status-pill warn" }, h("span", { class: "dot login" }), a.waiting)
      : h("span", { class: "status-pill" }, "跟随系统");

  manage.head.replaceChildren(h("h1", {}, "启动与休眠"), pill);

  const toggle = (key, label, hint) =>
    h(
      "div",
      { class: "row switch-row" },
      h("label", { for: `p-${key}` }, h("div", {}, label), hint ? h("div", { class: "sub" }, hint) : null),
      h("input", { id: `p-${key}`, type: "checkbox", class: "switch", checked: p[key], onchange: (e) => call("setPref", key, e.target.checked) }),
    );

  fill(manage.startup, toggle("openAtLogin", "登录时自动启动", `静默驻留${TRAY_PLACE}`));

  const scheduled = IS_MAC && p.awakeMode === "scheduled";
  const rows = [
    toggle("keepAwake", "本机有会话运行时阻止休眠", state.localId ? "会话结束后恢复" : "需先连接本机服务端"),
    h(
      "div",
      { class: "row" },
      h("div", { class: "grow" }, "休眠策略"),
      h(
        "div",
        { class: "pick" },
        AWAKE_MODES.map(([key, name]) =>
          h("button", { class: p.awakeMode === key ? "on" : "", "aria-pressed": String(p.awakeMode === key), onclick: () => call("setPref", "awakeMode", key) }, name),
        ),
      ),
    ),
  ];

  if (scheduled) {
    rows.push(
      h(
        "div",
        { class: "row" },
        h(
          "div",
          { class: "grow sleep-windows" },
          p.sleepWindows.map((w) => sleepWindowRow(w, p.sleepWindows)),
          p.sleepWindows.length < 10
            ? h(
                "button",
                {
                  class: "btn add-window",
                  onclick: () => call("setPref", "sleepWindows", [...p.sleepWindows, { id: `w${Date.now()}`, start: 60, length: 360, days: [0, 1, 2, 3, 4, 5, 6], enabled: true }]),
                },
                "+ 添加时段",
              )
            : null,
        ),
      ),
      toggle("sleepRequireLocked", "仅锁屏后进入休眠"),
    );
  }

  if (IS_MAC) {
    rows.push(
      h(
        "div",
        { class: "row switch-row" },
        h("label", { for: "p-lidGuard" }, h("div", {}, "合盖不休眠"), h("div", { class: "sub" }, a?.lidGuard === null ? "无法读取系统状态" : "系统级 pmset 开关")),
        h("input", {
          id: "p-lidGuard",
          type: "checkbox",
          class: "switch",
          checked: !!a?.lidGuard,
          disabled: a?.lidGuard === null,
          onchange: async (e) => {
            const want = e.target.checked;
            e.target.disabled = true;
            try {
              await call("setLidGuard", want);
            } catch (err) {
              alert(errText(err));
            }
            renderPowerTab();
          },
        }),
      ),
    );
    if (scheduled && a?.lidGuard && !a.lidSudo) {
      rows.push(
        h(
          "div",
          { class: "row" },
          h("div", { class: "grow" }, "授权定时休眠免密接管"),
          h(
            "button",
            {
              class: "btn",
              onclick: async (e) => {
                e.target.disabled = true;
                try {
                  await call("authorizeLid");
                } catch (err) {
                  alert(errText(err));
                }
                renderPowerTab();
              },
            },
            "授权",
          ),
        ),
      );
    }
  }
  fill(manage.sleep, ...rows);
}

// ---------- 状态 ----------

let renderQueued = false;

function render() {
  if (!state) return;
  if (sortDragging) {
    renderQueued = true;
    return;
  }
  renderNav();
  renderPanel();
}

function applyIncomingState(s) {
  if (!s) return;
  if (s.panel !== lastStatePanel) {
    lastStatePanel = s.panel;
    if (s.mode === "utility") {
      if (s.panel === "usage") activeTab = "usage";
      else if (activeTab === "usage") activeTab = "servers";
    }
  }
  state = s;
  render();
}

function flushRender() {
  if (!renderQueued) return;
  renderQueued = false;
  render();
}

Promise.all([import("../quota-selection.js"), import("../metric-selection.js")]).then((modules) => {
  [quotaSelection, metricSelection] = modules;
  window.loft.onState((s) => applyIncomingState(s));
  window.loft.onShow((what) => {
    if (what === "add") {
      selectTab("servers");
      requestAnimationFrame(() => void openServerDialog(null));
    }
    if (what === "update") selectTab("about");
  });
  window.loft.state().then((s) => applyIncomingState(s));
});
