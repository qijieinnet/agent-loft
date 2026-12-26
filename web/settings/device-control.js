import { fill, h, icon, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { confirmDialog } from "../lib/overlay.js";
import { loadError, settingsLink } from "./common.js";

const TOOL_META = {
  browser: {
    id: "browser",
    title: "浏览器控制",
    pkg: "agent-browser",
    iconName: "laptop",
    chips: ["全引擎可用", "支持无头", "用户隔离"],
    pathPlaceholder: "留空自动使用托管安装，或填写 agent-browser 路径",
  },
  desktop: {
    id: "desktop",
    title: "电脑桌面控制",
    pkg: "cua-driver",
    iconName: "pointer",
    chips: ["7 引擎 MCP", "独占互斥锁", "需图形桌面"],
    pathPlaceholder: "留空自动使用托管安装，或填写 cua-driver 路径",
  },
};

function pillSwitch({ checked, disabled = false, label, standalone = false, onChange }) {
  const input = h("input", {
    type: "checkbox",
    role: "switch",
    checked,
    disabled,
    "aria-label": label,
  });
  input.addEventListener("change", () => onChange(input));
  const tag = standalone ? "label" : "span";
  return {
    input,
    el: h(tag, { class: "switch dc-switch" }, input, h("span", { class: "slider", "aria-hidden": "true" })),
  };
}

function statusDescriptor(st) {
  if (st.busy) return { dot: "busy", text: st.stage || "正在安装…", state: "busy" };
  if (st.error && !st.installed) return { dot: "bad", text: "安装失败", state: "warn" };
  if (!st.installed) return { dot: "off", text: "未安装", state: "off" };
  if (!st.enabled) {
    if (!st.ready) return { dot: "warn", text: "已安装 · 需补权", state: "warn" };
    return { dot: "off", text: "已安装 · 未开启", state: "off" };
  }
  if (!st.ready) return { dot: "warn", text: "已开启 · 需检查环境", state: "warn" };
  return { dot: "ok", text: "已开启 · 就绪", state: "ready" };
}

/** 设置 → 实例管理 → 设备控制：按需安装/开启浏览器控制（agent-browser）与桌面控制（cua-driver），并管理成员权限 */
export async function deviceControlTab(cfg, page) {
  const pollAlert = h("div", { class: "dc-poll-alert", hidden: true });
  const cardsHost = h("div", { class: "dc-grid" }, h("span", { class: "spinner", "aria-label": "正在加载设备控制状态" }));
  const membersHost = h("div", { class: "section dc-members", "data-section": "members" },
    h("h4", {}, "成员权限", h("span", { class: "grow" }), h("span", { class: "spinner" })));
  page.append(pollAlert, cardsHost, membersHost);

  let statusMap = null;
  let usersData = null;
  let pollTimer = null;
  let pollFailures = 0;
  const busyBefore = { browser: false, desktop: false };
  const openAdvanced = { browser: false, desktop: false };
  const draftPaths = { browser: null, desktop: null };
  const pendingRender = { browser: false, desktop: false };
  const pointerInCard = { browser: false, desktop: false };
  const lastCardSig = { browser: "", desktop: "" };
  const cardEls = { browser: null, desktop: null };

  const stopPoll = () => {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
  };

  const hidePollAlert = () => {
    pollAlert.hidden = true;
    fill(pollAlert);
  };

  const showPollAlert = (msg) => {
    pollAlert.hidden = false;
    fill(
      pollAlert,
      h("span", {}, `状态轮询暂时断开：${msg}`),
      h("button", {
        type: "button",
        class: "btn small",
        onclick: () => {
          pollFailures = 0;
          hidePollAlert();
          void loadStatus(true, false);
        },
      }, "重新连接"),
    );
  };

  const schedulePoll = (delay = 1600) => {
    stopPoll();
    if (!page.isConnected) return;
    if (statusMap?.browser?.busy || statusMap?.desktop?.busy) {
      pollTimer = setTimeout(() => void loadStatus(false, true), delay);
    }
  };

  const patchToolConfig = async (id, patch) => {
    const next = await api("/api/config", { method: "PUT", body: { deviceControl: { [id]: patch } } });
    Object.assign(cfg, next);
    await loadStatus(true);
  };

  const runInstall = async (id) => {
    const meta = TOOL_META[id];
    const ok = await confirmDialog({
      title: `安装并开启${meta.title}？`,
      message: id === "browser"
        ? "将安装 agent-browser 与内置 Chromium 到实例隔离目录，装好后自动开启供有权限的智能体使用。"
        : "macOS 优先安装到 /Applications/CuaDriver.app，已有外部版本或目录不可写时使用实例目录。检测通过后自动开启。",
      confirmText: "安装并开启",
    });
    if (!ok) return;
    try {
      const st = await api(`/api/device-control/${id}/install`, { method: "POST", body: { autoEnable: true } });
      if (statusMap) statusMap[id] = st;
      busyBefore[id] = true;
      pollFailures = 0;
      hidePollAlert();
      renderCards(true);
      schedulePoll();
    } catch (err) {
      toast(err.message, 5000);
    }
  };

  const runUninstall = async (id) => {
    const meta = TOOL_META[id];
    const ok = await confirmDialog({
      title: `卸载${meta.title}？`,
      message: `将关闭该功能并删除 Agent Loft 托管安装的 ${meta.pkg}${id === "browser" ? " 与用户浏览器配置" : ""}。`,
      confirmText: "卸载",
      danger: true,
    });
    if (!ok) return;
    try {
      const st = await api(`/api/device-control/${id}/uninstall`, { method: "POST" });
      if (statusMap) statusMap[id] = st;
      if (cfg.deviceControl?.[id]) cfg.deviceControl[id].enabled = false;
      draftPaths[id] = null;
      toast(`已卸载 ${meta.pkg}`);
      renderCards(true);
    } catch (err) {
      toast(err.message, 5000);
    }
  };

  const buildCard = (id) => {
    const meta = TOOL_META[id];
    const st = statusMap[id];
    const desc = statusDescriptor(st);
    const card = h("section", { class: "section dc-card", "data-section": id, "data-state": desc.state });

    const masterSwitch = pillSwitch({
      checked: st.enabled && st.installed,
      disabled: st.busy || (!st.installed && !st.platformSupported),
      label: `开关${meta.title}`,
      standalone: true,
      onChange: async (input) => {
        if (!st.installed) {
          input.checked = false;
          await runInstall(id);
          return;
        }
        const want = input.checked;
        input.disabled = true;
        try {
          await patchToolConfig(id, { enabled: want });
          toast(want ? `已开启${meta.title}` : `已关闭${meta.title}`);
        } catch (err) {
          input.checked = !want;
          toast(err.message, 5000);
        } finally {
          input.disabled = false;
        }
      },
    });

    const refreshBtn = h("button", {
      type: "button",
      class: "icon-btn dc-refresh-btn",
      title: "重新检测状态",
      "aria-label": `重新检测${meta.title}`,
      disabled: st.busy,
      onclick: () => void loadStatus(true),
    }, icon("refresh"));

    const head = h(
      "div",
      { class: "dc-card-head" },
      h("div", { class: "dc-title-wrap" },
        h("span", { class: "dc-icon", "aria-hidden": "true" }, icon(meta.iconName)),
        h("div", { class: "dc-title-text" },
          h("h4", {}, meta.title),
          h("span", { class: "dc-pkg-tag" }, meta.pkg),
        ),
      ),
      h("div", { class: "dc-head-ctrl" }, masterSwitch.el),
    );

    const statusRow = h(
      "div",
      { class: "dc-status-row" },
      st.busy
        ? h("span", { class: "spinner dc-mini-spin", "aria-hidden": "true" })
        : h("span", { class: `health-dot ${desc.dot}`, "aria-hidden": "true" }),
      h("span", { class: "dc-status-text" }, desc.text),
      st.version ? h("span", { class: "status-tag" }, `v${st.version}`) : null,
      st.installed && !st.managed ? h("span", { class: "status-tag" }, "外部") : null,
      h("span", { class: "grow" }),
      refreshBtn,
    );

    const chips = h(
      "div",
      { class: "dc-chips" },
      meta.chips.map((label) => h("span", { class: "dc-chip" }, label)),
    );

    let doctorBox = null;
    if (!st.platformSupported && st.unsupportedReason) {
      doctorBox = h("div", { class: "dc-doctor bad" }, h("span", {}, st.unsupportedReason));
    } else if (st.doctor && (!st.doctor.ok || (id === "desktop" && st.installed))) {
      const detailsEl = st.doctor.details?.length
        ? h("details", { class: "dc-doctor-details" },
            h("summary", {}, "查看检测详情"),
            h("pre", {}, st.doctor.details.join("\n")))
        : null;
      doctorBox = h(
        "div",
        { class: `dc-doctor ${st.doctor.ok ? "ok" : "warn"}` },
        h("div", { class: "dc-doctor-summary" }, st.doctor.summary),
        detailsEl,
      );
    }

    const logBox = (st.busy || st.error)
      ? h("div", { class: "dc-log-wrap" },
          st.error ? h("div", { class: "error-text", role: "alert" }, st.error) : null,
          st.output?.trim() ? h("pre", { class: "dc-log" }, st.output.trim()) : null,
        )
      : null;

    const askSwitch = pillSwitch({
      checked: st.ask !== false,
      disabled: st.busy,
      label: `${meta.title}调用前需确认`,
      standalone: false,
      onChange: async (input) => {
        const want = input.checked;
        input.disabled = true;
        try {
          await patchToolConfig(id, { ask: want });
        } catch (err) {
          input.checked = !want;
          toast(err.message, 5000);
        } finally {
          input.disabled = false;
        }
      },
    });
    const askRow = h(
      "label",
      { class: "dc-toggle-row" },
      h("span", { class: "dc-toggle-label" }, "调用前弹授权卡"),
      askSwitch.el,
    );

    const actions = h("div", { class: "dc-card-actions" });
    if (!st.installed) {
      actions.append(
        h("button", {
          type: "button",
          class: "btn primary",
          disabled: st.busy || !st.platformSupported,
          onclick: () => void runInstall(id),
        }, st.busy ? "安装中…" : "安装并开启"),
      );
    } else {
      if (st.managed) {
        actions.append(
          h("button", {
            type: "button",
            class: "btn small",
            disabled: st.busy,
            onclick: () => void runInstall(id),
          }, "重新安装"),
          h("button", {
            type: "button",
            class: "btn small danger",
            disabled: st.busy,
            onclick: () => void runUninstall(id),
          }, "卸载"),
        );
      } else {
        actions.append(
          h("button", {
            type: "button",
            class: "btn small",
            disabled: st.busy,
            onclick: () => void loadStatus(true),
          }, "刷新检测"),
        );
      }
    }

    const pathInput = h("input", {
      value: draftPaths[id] !== null ? draftPaths[id] : (st.customPath ?? ""),
      placeholder: meta.pathPlaceholder,
      autocapitalize: "off",
      spellcheck: "false",
      "aria-label": `${meta.title}自定义路径`,
      oninput: (e) => {
        draftPaths[id] = e.target.value;
      },
    });
    const savePathBtn = h("button", {
      type: "button",
      class: "btn small",
      onclick: async () => {
        savePathBtn.disabled = true;
        try {
          await patchToolConfig(id, { path: pathInput.value.trim() });
          draftPaths[id] = null;
          toast("已保存路径并重新检测");
        } catch (err) {
          toast(err.message, 5000);
        } finally {
          savePathBtn.disabled = false;
        }
      },
    }, "保存路径");
    const advanced = h(
      "details",
      {
        class: "dc-advanced",
        ...(openAdvanced[id] ? { open: true } : {}),
        ontoggle: (e) => {
          openAdvanced[id] = e.target.open;
        },
      },
      h("summary", {}, "自定义可执行文件路径"),
      h("div", { class: "dc-path-row" }, pathInput, savePathBtn),
      st.binaryPath ? h("div", { class: "dc-bin-path" }, st.binaryPath) : null,
    );

    fill(card, head, statusRow, chips, doctorBox, logBox, askRow, actions, advanced);
    card.addEventListener("pointerdown", () => {
      pointerInCard[id] = true;
      const clear = () => {
        setTimeout(() => {
          pointerInCard[id] = false;
          if (!pendingRender[id] || !page.isConnected) return;
          const active = document.activeElement;
          if (active?.tagName === "INPUT" && cardEls[id]?.contains(active)) return;
          pendingRender[id] = false;
          renderCards(true);
        }, 0);
      };
      window.addEventListener("pointerup", clear, { once: true });
      window.addEventListener("pointercancel", clear, { once: true });
    });
    return card;
  };

  const renderCards = (force = false) => {
    if (!page.isConnected || !statusMap) return;
    if (!cardEls.browser || !cardEls.desktop) {
      cardEls.browser = buildCard("browser");
      cardEls.desktop = buildCard("desktop");
      lastCardSig.browser = JSON.stringify(statusMap.browser);
      lastCardSig.desktop = JSON.stringify(statusMap.desktop);
      fill(cardsHost, cardEls.browser, cardEls.desktop);
      return;
    }
    for (const id of ["browser", "desktop"]) {
      const sig = JSON.stringify(statusMap[id]);
      if (!force && sig === lastCardSig[id]) continue;
      // 避免轮询时打断用户正在输入的自定义路径框；失焦时若正在点击卡内保存按钮则延后到点击事件完成后再补刷新
      const active = document.activeElement;
      if (!force && active?.tagName === "INPUT" && cardEls[id]?.contains(active)) {
        if (!pendingRender[id]) {
          pendingRender[id] = true;
          active.addEventListener("blur", () => {
            if (!pendingRender[id] || !page.isConnected) return;
            if (pointerInCard[id]) return;
            pendingRender[id] = false;
            renderCards(true);
          }, { once: true });
        }
        continue;
      }
      pendingRender[id] = false;
      const nextEl = buildCard(id);
      cardEls[id].replaceWith(nextEl);
      cardEls[id] = nextEl;
      lastCardSig[id] = sig;
    }
  };

  const renderMembers = () => {
    if (!page.isConnected || !usersData) return;
    const members = (usersData.users ?? []).filter((u) => u.role !== "admin");
    const head = h(
      "div",
      { class: "dc-members-head" },
      h("h4", {}, "成员使用权限"),
      h("span", { class: "grow" }),
      h("div", { class: "dc-members-links" },
        settingsLink("remote", "远程桌面"),
        settingsLink("users", "成员管理"),
      ),
    );
    if (!members.length) {
      fill(
        membersHost,
        head,
        h("div", { class: "dc-members-empty" },
          h("span", { class: "muted" }, "管理员默认可用；添加普通成员后，可在此逐一开启或关闭浏览器与桌面控制权限。"),
        ),
      );
      return;
    }

    const list = h("div", { class: "dc-member-list", role: "list" });
    for (const u of members) {
      const toggleField = (fieldName, label, highRisk) => {
        const sw = pillSwitch({
          checked: u[fieldName] === true,
          disabled: u.disabled === true,
          label: `${u.name} · ${label}`,
          standalone: false,
          onChange: async (input) => {
            const want = input.checked;
            if (want && highRisk) {
              const sure = await confirmDialog({
                title: `给「${u.name}」开通电脑桌面控制？`,
                message: "开启后，他的智能体可以查看本机屏幕并模拟鼠标键盘操作桌面应用。只授权给信任的成员。",
                confirmText: "开通",
                danger: true,
              });
              if (!sure) {
                input.checked = false;
                return;
              }
            }
            input.disabled = true;
            try {
              const updated = await api(`/api/users/${encodeURIComponent(u.id)}`, {
                method: "PATCH",
                body: { [fieldName]: want },
              });
              u[fieldName] = updated[fieldName];
              toast(`已${want ? "开通" : "关闭"}「${u.name}」的${label}`);
            } catch (err) {
              input.checked = !want;
              toast(err.message, 5000);
            } finally {
              input.disabled = u.disabled === true;
            }
          },
        });
        return h("label", { class: "dc-member-toggle" }, h("span", {}, label), sw.el);
      };

      list.append(
        h(
          "div",
          { class: "dc-member-row", role: "listitem" },
          h("div", { class: "dc-member-info" },
            h("span", { class: "dc-member-name" }, u.name),
            u.disabled ? h("span", { class: "status-tag bad" }, "已停用") : null,
          ),
          h("div", { class: "dc-member-controls" },
            toggleField("deviceBrowser", "浏览器控制", false),
            toggleField("deviceDesktop", "桌面控制", true),
          ),
        ),
      );
    }

    fill(membersHost, head, list);
  };

  const loadStatus = async (refresh = false, fromPoll = false) => {
    try {
      const next = await api(`/api/device-control${refresh ? "?refresh=1" : ""}`);
      if (!page.isConnected) return;
      pollFailures = 0;
      hidePollAlert();
      statusMap = next;
      for (const id of ["browser", "desktop"]) {
        if (busyBefore[id] && !next[id].busy) {
          busyBefore[id] = false;
          if (next[id].installed && !next[id].error) {
            toast(next[id].enabled
              ? `已安装并开启${TOOL_META[id].title}`
              : `已安装${TOOL_META[id].title}，请按提示完成环境/权限检查后再开启`);
          }
        } else if (next[id].busy) {
          busyBefore[id] = true;
        }
      }
      renderCards(!fromPoll);
      schedulePoll();
    } catch (err) {
      if (!page.isConnected) return;
      if (!fromPoll) {
        fill(cardsHost, loadError(err, () => void loadStatus(true)));
        cardEls.browser = null;
        cardEls.desktop = null;
        stopPoll();
        return;
      }
      pollFailures += 1;
      if (pollFailures <= 3) {
        schedulePoll(2000 * pollFailures);
      } else {
        stopPoll();
        showPollAlert(err.message || "网络异常");
      }
    }
  };

  const loadUsers = async () => {
    try {
      usersData = await api("/api/users");
      renderMembers();
    } catch (err) {
      if (page.isConnected) fill(membersHost, h("h4", {}, "成员使用权限"), loadError(err, () => void loadUsers()));
    }
  };

  await Promise.all([loadStatus(false), loadUsers()]);
}
