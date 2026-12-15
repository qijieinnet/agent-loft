import { fill, h, icon, toast } from "../lib/dom.js";
import { confirmDialog } from "../lib/overlay.js";
import { enginePackagesSection } from "./engine-packages.js";
import { api } from "../lib/api.js";
import { copyText } from "../lib/markdown.js";
import { compactQuotaSettings } from "../views/quota.js";
import { desktopQuota, S, ui } from "../state.js";
import { defaultEntryName, usableAgents } from "../views/topbar.js";
import { renderEmpty } from "../views/messages.js";
import { field, saveButton, saveConfig } from "./common.js";
import { modelPicker } from "./commands.js";
import { engineLabels } from "./tabs.js";

const WORKBUDDY_SITES = [
  ["workbuddy", "WorkBuddy（www.workbuddy.cn，用本机的 WorkBuddy 桌面版）"],
  ["internal", "CodeBuddy 国内版（copilot.tencent.com）"],
  ["external", "CodeBuddy 国际版（codebuddy.ai）"],
  ["ioa", "腾讯 iOA"],
];

/**
 * 实例配置：勾选哪些模型出现在输入框的模型列表里。
 * 全部勾上存成空数组 = 「全部显示」，以后 agent 新增的模型也会自动出现；
 * 只勾了一部分就只显示这些。一个都不勾不允许保存。
 */
function modelChecklist(modelList, selected) {
  const box = h("div", { class: "model-checks" }, h("small", {}, "正在读取模型列表…"));
  const summaryText = h("span", {}, "正在读取模型列表…");
  const summary = h("summary", { class: "input model-check-summary" }, summaryText, icon("down"));
  const dropdown = h("details", { class: "model-check-dropdown" }, summary, box);
  let boxes = null;
  const syncSummary = () => {
    const count = boxes.filter((b) => b.el.checked).length;
    summaryText.textContent = count === boxes.length ? `全部模型（${count} 个）` : `已选 ${count} / ${boxes.length} 个模型`;
  };
  box.addEventListener("change", syncSummary);
  dropdown.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dropdown.open) {
      e.preventDefault();
      e.stopPropagation();
      dropdown.open = false;
      summary.focus();
    }
  });
  modelList
    .then((data) => {
      const models = data?.models ?? [];
      if (!models.length) {
        summaryText.textContent = "没读到模型列表";
        return fill(box, h("small", {}, "没读到模型列表，保留原来的选择"));
      }
      boxes = models.map((m) => ({ id: m.id, el: h("input", { type: "checkbox", checked: !selected.length || selected.includes(m.id) }) }));
      syncSummary();
      fill(
        box,
        boxes.map(({ el }, i) => {
          const m = models[i];
          return h(
            "label",
            { class: "model-check" },
            el,
            h("span", { class: "t" }, m.label || m.id),
            h("span", { class: "s" }, m.id === "default" && defaultEntryName(m) ? `跟随默认 · 现在是 ${defaultEntryName(m)}` : m.id),
          );
        }),
        h("small", {}, "只影响输入框里的模型选择列表；全部勾上 = 以后新出的模型也自动显示"),
      );
    })
    .catch((err) => {
      summaryText.textContent = "读取模型列表失败";
      fill(box, h("small", {}, err.status === 409 ? err.message : `读取模型列表失败：${err.message ?? err}`));
    });
  return {
    el: dropdown,
    /** 列表没读到时原样保留；null = 一个都没勾 */
    value: () => {
      if (!boxes) return selected;
      const on = boxes.filter((b) => b.el.checked).map((b) => b.id);
      if (on.length === 0) return null;
      return on.length === boxes.length ? [] : on;
    },
  };
}

/** Agent 运行环境：装没装、登没登录；没好的给出在终端里执行的命令 */
function agentHealthSection(engine, { onOmpInstalled } = {}) {
  const details = h("div", { class: "health-row" });
  const recheck = h("button", { type: "button", class: "btn small", onclick: () => load(true) }, "重新检查");
  const box = h("section", { class: "section", "aria-label": "运行环境" },
    h("h4", {}, "运行环境", h("span", { class: "grow" }), recheck), details);
  let cliUpdates;
  let ompInstaller = null;
  let sequence = 0;
  const load = async (refresh) => {
    const current = ++sequence;
    recheck.disabled = true;
    fill(details, h("span", { class: "spinner", "aria-label": "正在检查运行环境" }));
    let data;
    try {
      data = await api(`/api/agents/health${refresh ? "?refresh=1" : ""}`);
    } catch (err) {
      if (current === sequence) fill(details, h("div", { class: "error-text" }, err.message));
      return;
    } finally {
      if (current === sequence) recheck.disabled = false;
    }
    if (current !== sequence) return;
    if (!packages) {
      const installed = data.agents.some(a => a.id === engine && a.installed);
      if (!installed || refresh) { cliUpdates?.box.remove(); cliUpdates = null; }
      if (installed && !cliUpdates && box.isConnected) {
        cliUpdates = enginePackagesSection(engine, () => load(true), true);
        box.append(cliUpdates.box);
      }
    }
    // 体检结果顺手同步到新对话的 agent 列表：刚装好 / 登录好的立刻能选，不行的立刻消失
    for (const a of data.agents) {
      const known = S.agents.find((x) => x.id === a.id);
      if (known) known.available = a.installed && a.loggedIn !== false;
    }
    if (!usableAgents().some((a) => a.id === S.draftAgent)) S.draftAgent = usableAgents()[0]?.id ?? null;
    if (!S.current) renderEmpty();
    fill(
      details,
      ...data.agents.filter(a => a.id === engine).map((a) => {
        const ok = a.installed && a.loggedIn === true;
        const state = !a.installed ? "未安装" : a.loggedIn === false ? "未登录" : a.loggedIn === null ? "无法确认" : "正常";
        const version = packages && a.version?.startsWith("SDK ") ? null : a.version;
        return h(
          "div",
          { class: "health-row" },
          h(
            "div",
            { class: "health-head" },
            h("span", { class: `health-dot ${ok ? "ok" : "bad"}` }),
            h("b", {}, a.label),
            h("span", { class: "health-state" }, state),
            a.enabled ? null : h("span", { class: "health-off" }, "（未启用）"),
          ),
          a.account || version ? h("div", { class: "health-meta" }, [a.account, version].filter(Boolean).join(" · ")) : null,
          a.problem ? h("div", { class: "health-meta" }, a.problem) : null,
          a.fix
            ? h(
                "div",
                { class: "health-fix" },
                a.fix.web || !a.fix.commands.length
                  ? h("div", {}, `${a.fix.title}：`)
                  : h("div", {}, `${a.fix.title}：在运行 agent-loft 的机器上打开终端执行${a.fix.commands.length > 1 ? "（任选一条）" : ""}`),
                a.fix.commands.map((cmd) => {
                  const copy = h("button", { class: "btn small", onclick: () => copyText(cmd, copy) }, "复制");
                  return h("div", { class: "health-cmd" }, h("code", {}, cmd), copy);
                }),
                a.fix.note ? h("small", {}, a.fix.note) : null,
                a.id === "codex" && a.fix.action === "install" ? installCodexButton(() => load(true)) : null,
                a.id === "omp" && a.fix.action === "install" && ompInstaller ? ompInstaller.installButton() : null,
                a.id === "workbuddy" && a.fix.web ? workbuddyLoginButton(() => load(true)) : null,
              )
            : null,
        );
      }),
    );
  };
  const packages = ["claude", "workbuddy", "pi"].includes(engine)
    ? enginePackagesSection(engine, () => load(true)) : null;
  if (packages) box.append(packages.box);
  if (engine === "omp") {
    ompInstaller = ompInstallSection((state) => {
      void load(true);
      onOmpInstalled?.(state);
    });
    box.append(ompInstaller.box);
  }
  void load(false);
  return {
    box,
    packages,
    prepareEnable: packages ? () => packages.prepareEnable() : ompInstaller ? () => ompInstaller.prepareEnable() : null,
    refresh: () => load(true),
  };
}

/** OMP 服务端异步安装控制：启用开关前确认 + 安装进度轮询 + 失败重试 */
function ompInstallSection(afterInstall) {
  const status = h("p", { class: "muted" });
  const log = h("pre", { class: "omp-install-log", hidden: true });
  const error = h("p", { class: "error-text", role: "alert" });
  const controls = h("div", { class: "row" });
  const box = h("div", { class: "health-row engine-sdk omp-install-box", hidden: true }, status, log, controls, error);
  let timer = null;
  let wasBusy = false;

  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  function render(state) {
    fill(controls);
    fill(error);
    const hasLog = !!state.output?.trim();
    log.hidden = !hasLog || (!state.busy && !state.error);
    if (hasLog) {
      log.textContent = state.output.trim();
      log.scrollTop = log.scrollHeight;
    }
    if (state.busy) {
      box.hidden = false;
      fill(status, `正在安装 OMP（${state.via || "自动安装"}）… `, h("span", { class: "spinner", role: "progressbar", "aria-label": "正在安装 OMP" }));
      return;
    }
    if (state.error) {
      box.hidden = false;
      fill(status, "OMP 自动安装未完成");
      fill(error, state.error);
      controls.append(h("button", { type: "button", class: "btn small primary", onclick: () => void triggerInstall() }, "重试安装"));
      return;
    }
    box.hidden = true;
  }

  async function poll() {
    stopTimer();
    try {
      const state = await api("/api/agents/omp/install");
      render(state);
      if (state.busy && box.isConnected) {
        wasBusy = true;
        timer = setTimeout(() => void poll(), 2000);
        return state;
      }
      if (wasBusy && !state.busy) {
        wasBusy = false;
        if (state.installed) {
          toast(`已装好 OMP${state.version ? `（${state.version}）` : ""}`);
          afterInstall(state);
        }
      }
      return state;
    } catch (err) {
      wasBusy = false;
      box.hidden = false;
      fill(error, err.message);
      return null;
    }
  }

  async function triggerInstall() {
    stopTimer();
    try {
      const state = await api("/api/agents/omp/install", { method: "POST" });
      render(state);
      if (state.busy) {
        wasBusy = true;
        timer = setTimeout(() => void poll(), 2000);
      } else if (state.installed) {
        toast(`已装好 OMP${state.version ? `（${state.version}）` : ""}`);
        afterInstall(state);
      }
      return true;
    } catch (err) {
      box.hidden = false;
      fill(status, "OMP 自动安装未启动");
      fill(error, err.message);
      toast(`安装失败：${err.message}`, 6000);
      return false;
    }
  }

  async function prepareEnable() {
    const state = await api("/api/agents/omp/install");
    if (state.installed) {
      if (state.needsPathUpdate) {
        const synced = await api("/api/agents/omp/install", { method: "POST" }).catch(() => state);
        afterInstall(synced);
      } else {
        afterInstall(state);
      }
      return true;
    }
    if (state.busy) {
      render(state);
      wasBusy = true;
      timer = setTimeout(() => void poll(), 2000);
      return true;
    }
    if (!state.platformSupported) {
      return confirmDialog({
        title: "尚未检测到 OMP",
        message: `${state.unsupportedReason || "当前环境暂不支持自动安装 OMP。"}也可以先启用引擎，稍后在终端安装并在下方填写路径。`,
        confirmText: "仍先启用",
      });
    }
    const ok = await confirmDialog({
      title: "启用时自动安装 OMP？",
      message: `服务器尚未安装 OMP，将执行 ${state.method}（默认安装到 ~/.local/bin/omp，装好后自动配置可执行路径）。`,
      confirmText: "安装并启用",
    });
    if (!ok) return false;
    return triggerInstall();
  }

  // 如果打开页面时后台正在安装，自动接上轮询进度
  void poll();

  return {
    box,
    prepareEnable,
    triggerInstall,
    installButton: () => h("div", {}, h("button", { type: "button", class: "btn small primary", onclick: () => void triggerInstall() }, "直接在服务器上安装 OMP")),
  };
}

/** 直接在服务端那台机器上装 Codex（Homebrew 或 npm），装完重新检查 */
function installCodexButton(after) {
  const btn = h(
    "button",
    {
      class: "btn small primary",
      onclick: async () => {
        btn.disabled = true;
        btn.textContent = "正在安装，可能要几分钟…";
        try {
          const r = await api("/api/agents/codex/install", { method: "POST" });
          toast(r.ok ? `已用 ${r.via} 装好 Codex` : `安装失败：${r.output.slice(-200)}`, 6000);
          after();
        } catch (err) {
          toast(`安装失败：${err.message}`, 6000);
          btn.disabled = false;
          btn.textContent = "直接在服务器上安装";
        }
      },
    },
    "直接在服务器上安装",
  );
  return h("div", {}, btn);
}

/**
 * WorkBuddy 网页登录：服务端拿到登录链接，在新标签页里打开（用的是你自己的浏览器，不是服务器的），
 * 登录完这边轮询到结果就重新检查。弹窗被拦时把链接留在按钮下面，手动点
 */
function workbuddyLoginButton(after) {
  const status = h("small", {});
  const btn = h(
    "button",
    {
      class: "btn small primary",
      onclick: async () => {
        // 先开空白页再填地址：等接口回来再 window.open 会被浏览器当成弹窗拦掉
        const tab = window.open("", "_blank");
        btn.disabled = true;
        btn.textContent = "正在获取登录链接…";
        try {
          const { url } = await api("/api/agents/workbuddy/login", { method: "POST" });
          if (tab) tab.location.href = url;
          fill(status, "请在 1 分钟内在打开的页面里登录（超时要重新点），完成后这里会自动刷新。没弹出来的话点这里：", h("a", { href: url, target: "_blank", rel: "noopener" }, "打开登录页"));
          btn.textContent = "等待登录…";
          const started = Date.now();
          const poll = async () => {
            if (!btn.isConnected) return;
            const st = await api("/api/agents/workbuddy/login").catch(() => null);
            if (st?.status === "done") {
              toast(`WorkBuddy 已登录：${st.user}`);
              after();
              return;
            }
            if (st?.status === "failed" || Date.now() - started > 3 * 60_000) {
              fill(status, `登录没有完成：${st?.error ?? "超时"}。点「重新登录」再来一次，拿到链接后尽快登录`);
              btn.disabled = false;
              btn.textContent = "重新登录";
              return;
            }
            setTimeout(poll, 2000);
          };
          setTimeout(poll, 2000);
        } catch (err) {
          tab?.close();
          toast(err.message, 6000);
          btn.disabled = false;
          btn.textContent = "登录 WorkBuddy";
        }
      },
    },
    "登录 WorkBuddy",
  );
  return h("div", {}, btn, status);
}

/** 引擎选择和离开前的检查由设置路由统一处理。 */
export function agentsTab(cfg, page, section) {
  const engine = section.split("-")[0];
  if (!cfg.agents?.[engine]) { page.append(h("p", { class: "muted" }, "没有可配置的引擎")); return; }
  const label = engineLabels[engine];
  const panel = h("div", { class: "settings-stack", role: "region", "aria-label": label });
  page.append(panel);
  const options = h("div", { class: "settings-stack", id: "engine-options-" + engine });
  const fields = h("div", { class: "agent-config", id: "engine-fields-" + engine });
  const form = h("div", { class: "section", "data-agent": engine, "data-form": "" }, fields);
  const on = h("input", { type: "checkbox", switch: true, role: "switch", checked: cfg.agents[engine].enabled,
    "aria-controls": options.id + " " + fields.id });
  const control = "switch" in HTMLInputElement.prototype ? on
    : h("span", { class: "switch" }, on, h("span", { class: "slider", "aria-hidden": "true" }));
  panel.append(h("div", { class: "section engine-enable" },
    h("label", {}, "启用此引擎", control),
    h("p", { class: "settings-note" }, "启停立即生效。模型和运行设置分别保存。")), options, form);

  let editor;
  function sync() {
    options.hidden = form.hidden = !on.checked;
    if (on.checked && !editor) editor = engineOptions(cfg, engine, options, fields);
  }
  on.addEventListener("change", async () => {
    const enabled = on.checked;
    on.disabled = true;
    try {
      if (engine !== "trae") sync();
      if (enabled && editor?.health.prepareEnable && !(await editor.health.prepareEnable())) return;
      if (await saveConfig(cfg, { agents: { [engine]: { enabled } } }) && panel.isConnected) ui.settings.refreshHeader();
      if (enabled && cfg.agents[engine].enabled) {
        sync();
        void editor.health.refresh();
      }
    } catch (err) {
      toast(err.message);
    } finally {
      on.checked = cfg.agents[engine].enabled;
      on.disabled = false;
      sync();
    }
  });
  form.append(h("div", { class: "row" }, saveButton(() => editor.save(), `保存 ${label} 设置`)));
  sync();
}

// 首次展开才读取安装包、运行环境和模型；临时收起时保留输入。
function engineOptions(cfg, engine, panel, config) {
  const label = engineLabels[engine];
  const settings = cfg.agents[engine];
  let omp = null;
  let ompModelsWidget = null;
  let refreshOmpModels = () => {};
  const health = agentHealthSection(engine, {
    onOmpInstalled: (state) => {
      if (omp && state?.path && omp.path.value.trim() !== state.path) {
        omp.path.value = state.path;
        cfg.agents.omp.path = state.path;
      }
      refreshOmpModels();
    },
  });
  panel.append(health.box);
  const modelList = api(`/api/agents/${engine}/models`);
  let defaults = modelPicker(engine, settings.defaultModel ?? "", settings.defaultEffort ?? "", "跟随引擎默认", modelList);
  panel.append(h("div", { class: "section", "data-form": "" },
    h("h4", {}, "实例默认模型"),
    h("p", { class: "muted" }, "适用于本实例的所有成员。专家或对话单独选择的模型优先。"),
    h("div", { class: "engine-model-fields" }, field("模型", defaults.modelEl), engine === "workbuddy" ? null : field("思考程度", defaults.effortEl)),
    h("div", { class: "row" }, saveButton(() => saveConfig(cfg, { agents: { [engine]: {
      defaultModel: defaults.model(), defaultEffort: defaults.effort(),
    } } }), "保存默认模型"))));
  let models = modelChecklist(modelList, settings.models ?? []);
  refreshOmpModels = () => {
    const fresh = api(`/api/agents/${engine}/models`);
    const picker = modelPicker(engine, defaults.model(), defaults.effort(), "跟随引擎默认", fresh);
    defaults.modelEl.replaceWith(picker.modelEl);
    defaults.effortEl.replaceWith(picker.effortEl);
    defaults = picker;
    const checklist = modelChecklist(fresh, models.value() ?? settings.models ?? []);
    models.el.replaceWith(checklist.el);
    models = checklist;
  };
  let codex = null;
  if (engine === "codex") {
    const path = h("input", { "data-section": "codex-path", value: settings.path });
    const home = h("input", { value: settings.home, placeholder: "留空用 ~/.codex" });
    const sandbox = h("select", { "data-section": "codex-sandbox" }, ["read-only", "workspace-write", "danger-full-access"].map((mode) => h("option", { value: mode, selected: mode === settings.sandbox }, mode)));
    codex = { path, home, sandbox };
    config.append(h("details", { class: "engine-advanced" }, h("summary", {}, "运行路径与沙箱"),
      field("codex 可执行文件", path, "以系统服务运行时 PATH 很短，建议写绝对路径"),
      field("CODEX_HOME", home), field("沙箱", sandbox, "workspace-write：目录内可读写，越界才弹授权。danger-full-access 等于关掉沙箱")));
  }
  let titles = null;
  if (engine === "codex" || engine === "pi") {
    const on = h("input", { type: "checkbox", checked: settings.autoTitle ?? engine === "pi" });
    const pick = modelPicker(engine, settings.titleModel ?? "", "", engine === "pi" ? "跟随会话模型" : "跟随 config.toml", modelList);
    const model = h("div", { class: "grow field" }, pick.modelEl);
    const sync = () => { model.hidden = !on.checked; };
    on.addEventListener("change", sync);
    sync();
    titles = { on, pick, model };
  }
  let site = null;
  let cliPath = null;
  if (engine === "workbuddy") {
    site = h("select", { "data-section": "workbuddy-site" }, WORKBUDDY_SITES.map(([value, name]) => h("option", { value, selected: value === (settings.environment || "workbuddy") }, name)));
    cliPath = h("input", { value: settings.cliPath ?? "", placeholder: "留空自动找（如 /opt/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy）" });
    const cliField = field("WorkBuddy CLI 路径", cliPath, "WorkBuddy 桌面版里自带的 CLI，装在常见位置时不用填");
    const syncSite = () => { cliField.hidden = site.value !== "workbuddy"; };
    site.addEventListener("change", syncSite);
    syncSite();
    config.append(
      h("p", { class: "muted" }, "腾讯 WorkBuddy：调用这台服务器上 WorkBuddy 桌面版自带的 CLI；也可以改用 CodeBuddy 的账号（用 SDK 自带的 CLI）。启用后，到上面「运行环境」里登录——桌面版里登录过也要在这里再登一次，同一个账号就行。暂不支持自定义专家和分叉。"),
      field("账号站点", site, "登录和对话都走这个站点。换了站点要重新登录"),
      cliField,
    );
  }
  if (engine === "pi") {
    config.append(
      h("p", { class: "muted" }, "Pi（pi.dev）：开源的编程 agent，用官方 SDK 在 agent-loft 进程里运行。不用登录账号，按模型服务商填 API Key（DeepSeek、智谱、Kimi、通义、MiniMax、OpenRouter……），整台服务器共用。凭据和会话记录都存在 agent-loft 的 data/pi/ 下，不读机器上的 ~/.pi。Pi 本身没有权限系统，授权卡、计划模式、提问卡是 agent-loft 补上的；跑命令（bash）没有沙箱。暂不支持自定义专家。"),
      piProvidersSection(),
      piCustomSection(),
    );
  }
  let traePath;
  if (engine === "trae") {
    traePath = h("input", { value: settings.path || "traecli" });
    config.append(field("traecli 可执行文件", traePath, "在服务账号下运行 traecli login，或用 traecli login --from-app 复用桌面端登录。首次启用绑定当前 Loft 账号。"));
  }
  let agyPath;
  if (engine === "agy") {
    agyPath = h("input", { value: settings.path || "agy" });
    config.append(field("agy 可执行文件", agyPath, "先在服务器用 agy acp --login 登录。首次启用会绑定到当前 Loft 账号，飞书需在绑定的私聊中使用。"));
  }
  let dsh = null;
  if (engine === "dsh") {
    const path = h("input", { value: settings.path ?? "dsh", placeholder: "dsh" });
    const home = h("input", { value: settings.home ?? "", placeholder: "留空用 ~/.dsh" });
    const patch = h("input", { "data-section": "dsh-patch", value: settings.patch ?? "", placeholder: "留空不加（如 ~/.dsh/loft.patch.yml）" });
    dsh = { path, home, patch };
    config.append(
      h("p", { class: "muted" }, "dsh（DeepSeek Harness）：DeepSeek 官方的编程 agent，通过标准 ACP 协议接入，每个会话一个 dsh 进程（第一条消息要等 4~5 秒拉起）。用 dsh 自己的凭据（~/.dsh/.credentials.yaml 里的 DeepSeek API Key）和会话记录，dsh 网页里建的会话这里也能接着聊。权限用 dsh 的沙箱：逐次询问 = 只读、自动改文件 = 工作区可写、完全允许 = 不设沙箱；越界时弹授权卡。不支持自定义专家、分叉 / 回退、提问卡和图片直传（附件给路径）；设成「调用前询问」的 MCP 不会挂上。"),
      field("dsh 可执行文件", path, "npm install -g @deepseek-ai/dsh 装的；以系统服务运行时 PATH 很短，建议写绝对路径"),
      field("DSH_HOME", home),
      field("额外的 patch 文件", patch, "每个 dsh 进程都加 --patch 这个文件。dsh 的 ACP 模式默认只有官方 DeepSeek 模型，要接别家模型（llm-pi-ai）就写在这里"),
    );
  }

  if (engine === "omp") {
    const path = h("input", { value: settings.path ?? "omp", placeholder: "omp" });
    const home = h("input", { value: settings.home ?? "", placeholder: "留空用 ~/.omp/agent" });
    const cfgFile = h("input", { "data-section": "omp-config", value: settings.config ?? "", placeholder: "留空不加（额外的 config.yml 覆盖文件）" });
    omp = { path, home, config: cfgFile };
    ompModelsWidget = ompModelsSection(() => {
      refreshOmpModels();
      void health.refresh();
    });
    config.append(
      h("p", { class: "muted" }, "OMP（Oh My Pi）：独立的开源编程 agent，通过标准 ACP 协议接入，与内置 Pi 引擎完全隔离。使用 ~/.omp/agent 下的配置（omp login 或 models.yml）和会话记录，支持流式输出、原生计划模式、会话分叉、图片附件、MCP 与运行中补充指令（/steer）。暂不支持自定义专家；设成「调用前询问」的 MCP 会跳过加载。"),
      ompModelsWidget.el,
      field("omp 可执行文件", path, "curl -fsSL https://omp.sh/install | sh 安装，默认在 ~/.local/bin/omp；系统服务下建议写绝对路径"),
      field("PI_CODING_AGENT_DIR", home, "留空使用 ~/.omp/agent；单独指定目录时可完全隔离模型配置与会话"),
      field("额外的 config.yml 文件", cfgFile, "每次启动 omp 时通过 --config 叠加的配置文件路径，留空不加"),
    );
  }
  config.append(h("div", { class: "field" }, h("span", {}, "输入框可选模型"), models.el));
  if (titles) {
    config.append(h("div", { class: "row title-row" }, h("label", { class: "check" }, titles.on, "自动生成会话名称"), titles.model));
    if (engine === "pi") config.append(h("small", { class: "muted" }, "第一轮回复后在后台生成一次，会额外调用模型；留空跟随会话模型，可另选低成本模型。手动改名不会被覆盖。"));
  }
  async function save() {
    const selected = models.value();
    if (!selected) {
      toast(`${label} 至少勾选一个模型`);
      return false;
    }
    const previousPath = cfg.agents[engine].path;
    const previousOmp = omp ? JSON.stringify([cfg.agents.omp.path, cfg.agents.omp.home, cfg.agents.omp.config]) : "";
    const saved = await saveConfig(cfg, { agents: { [engine]: {
      models: selected,
      ...(site ? { environment: site.value, cliPath: cliPath.value.trim() } : {}),
      ...(traePath ? { path: traePath.value.trim() || "traecli" } : {}),
      ...(agyPath ? { path: agyPath.value.trim() || "agy" } : {}),
      ...(dsh ? { path: dsh.path.value.trim() || "dsh", home: dsh.home.value.trim(), patch: dsh.patch.value.trim() } : {}),
      ...(omp ? { path: omp.path.value.trim() || "omp", home: omp.home.value.trim(), config: omp.config.value.trim() } : {}),
      ...(codex ? { path: codex.path.value.trim() || "codex", home: codex.home.value.trim(), sandbox: codex.sandbox.value } : {}),
      ...(titles ? { autoTitle: titles.on.checked, titleModel: titles.pick.model() } : {}),
    } } });
    const ompChanged = !!omp && previousOmp !== JSON.stringify([cfg.agents.omp.path, cfg.agents.omp.home, cfg.agents.omp.config]);
    if (saved && ((traePath && previousPath !== cfg.agents[engine].path) || ompChanged)) {
      refreshOmpModels();
      if (ompChanged) void ompModelsWidget?.reload();
    }
    if (saved && (previousPath !== cfg.agents[engine].path || ompChanged)) void health.refresh();
    return saved;
  }
  return { health, save };
}

/** 常用的排前面：国内能直接用的几家、再是 OpenRouter 和海外几家 */
const PI_PROVIDER_ORDER = ["deepseek", "zai-coding-cn", "kimi-coding", "moonshotai-cn", "qwen-token-plan-cn", "minimax-cn", "xiaomi-token-plan-cn", "openrouter", "anthropic", "openai", "google"];

/**
 * pi 的模型服务商：哪些能用了（存了 Key，或服务进程有环境变量），填 / 换 / 删 API Key。
 * Key 只往服务端写，不回显；存在 data/pi/auth.json（0600）
 */
function piProvidersSection() {
  const box = h("div", { class: "field pi-providers", "data-section": "pi-providers", "data-nodirty": "" }, h("span", {}, "模型服务商"), h("small", {}, "正在读取…"));
  const load = async () => {
    let data;
    try {
      data = await api("/api/agents/pi/providers");
    } catch (err) {
      fill(box, h("span", {}, "模型服务商"), h("div", { class: "error-text" }, err.message), h("button", { class: "btn small", onclick: load }, "重试"));
      return;
    }
    const rank = (p) => {
      const i = PI_PROVIDER_ORDER.indexOf(p.id);
      return i < 0 ? PI_PROVIDER_ORDER.length : i;
    };
    const providers = [...data.providers].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    const ready = providers.filter((p) => p.configured && !p.custom);
    const rows = ready.map((p) => {
      const remove = p.stored
        ? h("button", {
            class: "btn small",
            onclick: async () => {
              if (!confirm(`删除 ${p.name} 的凭据？用它的模型的对话会用不了。`)) return;
              remove.disabled = true;
              try {
                await api(`/api/agents/pi/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" });
                toast(`已删除 ${p.name} 的凭据`);
              } catch (err) {
                toast(`删除失败：${err.message}`, 5000);
              }
              void load();
            },
          }, "删除")
        : null;
      const where = p.stored === "oauth" ? "已登录（OAuth）" : p.stored ? "API Key 已保存" : "来自服务的环境变量 / 云凭据";
      return h("div", { class: "health-row" }, h("div", { class: "health-head" }, h("span", { class: "health-dot ok" }), h("b", {}, p.name), h("span", { class: "health-state" }, `${where} · ${p.models} 个模型`), h("span", { class: "grow" }), remove));
    });
    const keyable = providers.filter((p) => p.apiKey && !p.custom);
    const sel = h("select", { "aria-label": "服务商" }, keyable.map((p) => h("option", { value: p.id }, `${p.name}${p.configured ? "（已配置，填了就替换）" : ""}`)));
    const key = h("input", { type: "password", autocomplete: "off", placeholder: "粘贴 API Key", "aria-label": "API Key" });
    const save = h("button", {
      class: "btn small primary",
      onclick: async () => {
        const value = key.value.trim();
        if (!value) {
          toast("先粘贴 API Key");
          return;
        }
        save.disabled = true;
        try {
          await api(`/api/agents/pi/providers/${encodeURIComponent(sel.value)}`, { method: "PUT", body: { key: value } });
          key.value = "";
          toast("已保存。模型列表一分钟内刷新，刷新设置页就能在下拉框里选", 5000);
        } catch (err) {
          toast(`保存失败：${err.message}`, 6000);
        }
        save.disabled = false;
        void load();
      },
    }, "保存 Key");
    const oauthable = providers.filter((p) => p.oauth);
    const oauthSel = h("select", { "aria-label": "订阅账号" }, oauthable.map((p) => h("option", { value: p.id }, `${p.oauth}${p.stored === "oauth" ? "（已登录，重新登录）" : ""}`)));
    const panel = h("div", { class: "pi-oauth" });
    const loginBtn = h("button", { class: "btn small", onclick: () => piOAuthFlow(panel, oauthSel.value, load) }, "登录");
    fill(
      box,
      h("span", {}, "模型服务商"),
      rows.length ? rows : h("small", {}, "还没有能用的服务商：在下面选一家、填上 API Key，或者登录订阅账号。"),
      h("div", { class: "row" }, sel, key, save),
      oauthable.length ? h("div", { class: "row" }, oauthSel, loginBtn) : null,
      oauthable.length ? h("small", {}, "订阅账号（Claude Pro/Max、ChatGPT Plus/Pro、GitHub Copilot、Kimi Code……）在你自己的浏览器里登录，整台服务器共用。订阅能不能用在第三方工具里，以各家的条款为准。") : null,
      panel,
      h("small", {}, "Key 只存在这台服务器上（data/pi/auth.json），网页上不会再显示。也可以给 agent-loft 服务设环境变量（如 DEEPSEEK_API_KEY），重启后自动识别。"),
    );
  };
  void load();
  return box;
}

const PI_API_LABEL = {
  "openai-completions": "OpenAI 兼容（/chat/completions，Ollama、LM Studio、vLLM、one-api 等）",
  "openai-responses": "OpenAI Responses（/responses）",
  "anthropic-messages": "Anthropic 兼容（/messages）",
  "google-generative-ai": "Google Gemini 兼容",
};

/**
 * 自定义服务商：写 data/pi/models.json。本地模型、OpenAI 兼容网关都在这里加。
 * 模型的能力（思考、图片、上下文）按整个服务商统一设，够用；要细调可以直接改文件。
 */
function piCustomSection() {
  const box = h("div", { class: "field pi-custom", "data-nodirty": "" }, h("span", {}, "自定义服务商"), h("small", {}, "正在读取…"));
  const load = async () => {
    let data;
    try {
      data = await api("/api/agents/pi/custom");
    } catch (err) {
      fill(box, h("span", {}, "自定义服务商"), h("div", { class: "error-text" }, err.message), h("button", { class: "btn small", onclick: load }, "重试"));
      return;
    }
    const formSlot = h("div");
    const providers = Array.isArray(data.providers) ? data.providers : [];
    const apis = Array.isArray(data.apis) ? data.apis : Object.keys(PI_API_LABEL);
    const rows = providers.map((p) => {
      const del = h("button", { class: "btn small", onclick: async () => {
        if (!confirm(`删除自定义服务商 ${p.name}？用它的模型的对话会用不了。`)) return;
        try {
          await api(`/api/agents/pi/custom/${encodeURIComponent(p.id)}`, { method: "DELETE" });
          toast(`已删除 ${p.name}`);
        } catch (err) {
          toast(`删除失败：${err.message}`, 5000);
        }
        void load();
      } }, "删除");
      const edit = h("button", { class: "btn small", onclick: () => fill(formSlot, customForm(data.apis, p, () => { formSlot.replaceChildren(); void load(); })) }, "编辑");
      return h("div", { class: "health-row" },
        h("div", { class: "health-head" }, h("b", {}, p.name), h("span", { class: "health-state" }, `${p.models.length} 个模型${p.hasKey ? " · 有 Key" : ""}`), h("span", { class: "grow" }), edit, del),
        h("div", { class: "health-meta" }, `${p.id} · ${p.baseUrl}`));
    });
    const add = h("button", { class: "btn small", onclick: () => fill(formSlot, customForm(data.apis, null, () => { formSlot.replaceChildren(); void load(); })) }, "添加自定义服务商");
    fill(box, h("span", {}, "自定义服务商"), rows, h("div", { class: "row" }, add), formSlot,
      h("small", {}, "本地的 Ollama（http://localhost:11434/v1）、LM Studio、vLLM、llama.cpp，或 one-api 之类的 OpenAI 兼容网关。存在 data/pi/models.json。"));
  };
  void load();
  return box;
}

function customForm(apis, src, done) {
  const first = src?.models?.[0] ?? {};
  const id = h("input", { value: src?.id ?? "", placeholder: "如 ollama、my-gateway", disabled: !!src });
  const name = h("input", { value: src?.name ?? "", placeholder: "显示名称，留空用 id" });
  const baseUrl = h("input", { value: src?.baseUrl ?? "", placeholder: "如 http://localhost:11434/v1" });
  const apiSel = h("select", {}, apis.map((a) => h("option", { value: a, selected: a === (src?.api || "openai-completions") }, PI_API_LABEL[a] ?? a)));
  const key = h("input", { type: "password", autocomplete: "off", placeholder: src?.hasKey ? "留空沿用已保存的" : "本地服务不用填" });
  const clearKey = h("input", { type: "checkbox" });
  const models = h("textarea", { rows: 4, placeholder: "一行一个模型 id，如 qwen2.5-coder:7b" }, (src?.models ?? []).map((m) => m.id).join("\n"));
  const reasoning = h("input", { type: "checkbox", checked: !!first.reasoning });
  const image = h("input", { type: "checkbox", checked: (first.input ?? []).includes("image") });
  const ctx = h("input", { type: "number", min: 1024, step: 1024, value: first.contextWindow ?? "", placeholder: "128000" });
  const discover = h("button", { class: "btn small", onclick: async () => {
    discover.disabled = true;
    try {
      const r = await api("/api/agents/pi/custom-discover", { method: "POST", body: { baseUrl: baseUrl.value, api: apiSel.value, apiKey: key.value, ...(src ? { id: src.id } : {}) } });
      if (!r.models.length) toast("服务没有返回模型");
      else {
        models.value = r.models.join("\n");
        toast(`读到 ${r.models.length} 个模型，删掉不要的再保存`);
      }
    } catch (err) {
      toast(err.message, 6000);
    }
    discover.disabled = false;
  } }, "从服务读取模型列表");
  const save = h("button", { class: "btn small primary", onclick: async () => {
    const ids = models.value.split(/\n+/).map((x) => x.trim()).filter(Boolean);
    const contextWindow = Number(ctx.value) || undefined;
    const body = {
      name: name.value.trim(),
      baseUrl: baseUrl.value.trim(),
      api: apiSel.value,
      models: ids.map((m) => ({ id: m, reasoning: reasoning.checked, image: image.checked, ...(contextWindow ? { contextWindow } : {}) })),
      ...(key.value.trim() ? { apiKey: key.value.trim() } : clearKey.checked || !src ? { apiKey: "" } : {}),
    };
    save.disabled = true;
    try {
      await api(`/api/agents/pi/custom/${encodeURIComponent(src?.id ?? id.value.trim())}`, { method: "PUT", body });
      toast("已保存。刷新设置页后可以在默认模型里选");
      done();
    } catch (err) {
      toast(`保存失败：${err.message}`, 6000);
      save.disabled = false;
    }
  } }, "保存");
  return h("div", { class: "health-fix" },
    h("div", { class: "row-fields" }, field("id", id, src ? "建好后不能改" : "小写字母、数字和 -"), field("名称", name)),
    field("地址（baseUrl）", baseUrl),
    field("接口类型", apiSel),
    field("API Key", key, "只存在服务器上，不会再显示"),
    src?.hasKey ? h("label", { class: "check-item" }, clearKey, "清除已保存的 Key") : null,
    field("模型", models),
    h("div", { class: "row" }, discover),
    h("div", { class: "row" }, h("label", { class: "check" }, reasoning, "支持思考"), h("label", { class: "check" }, image, "支持图片"), field("上下文长度（token）", ctx)),
    h("div", { class: "row" }, save, h("button", { class: "btn small", onclick: done }, "取消")));
}

const OMP_YAML_TEMPLATES = {
  openai: `providers:\n  my-openai:\n    baseUrl: https://api.openai.com/v1\n    api: openai-responses\n    apiKey: sk-your-key\n    models:\n      - id: gpt-5.4\n        name: GPT-5.4\n        reasoning: true\n        input:\n          - text\n          - image\n        contextWindow: 200000\n        maxTokens: 65536\n`,
  anthropic: `providers:\n  my-anthropic:\n    baseUrl: https://api.anthropic.com\n    api: anthropic-messages\n    apiKey: sk-ant-your-key\n    models:\n      - id: claude-sonnet-4-6\n        name: Claude Sonnet 4.6\n        reasoning: true\n        input:\n          - text\n          - image\n        contextWindow: 200000\n        maxTokens: 64000\n`,
};

/**
 * OMP 模型配置（~/.omp/agent/models.yml）：表单 + YAML 双模式，在 Agent Loft 内闭环管理。
 */
function ompModelsSection(onSaved) {
  const box = h("div", { class: "field omp-models-box", "data-section": "omp-models", "data-nodirty": "" });
  const body = h("div", { class: "omp-models-body" }, h("small", { class: "muted" }, "正在读取 models.yml…"));
  const pathMeta = h("small", { class: "muted omp-models-path" });
  let mode = "form";
  let data = null;
  let yamlDirty = false;
  let yamlDraft = "";

  const formTab = h("button", { type: "button", class: "active", onclick: () => void switchMode("form") }, "表单");
  const yamlTab = h("button", { type: "button", onclick: () => void switchMode("yaml") }, "YAML");
  const switcher = h("div", { class: "segmented-control", role: "tablist", "aria-label": "OMP 模型配置编辑模式" }, formTab, yamlTab);

  box.append(
    h("div", { class: "omp-models-head" }, h("div", { class: "omp-models-title" }, h("span", {}, "模型配置（models.yml）"), pathMeta), switcher),
    body,
  );

  function syncTabs() {
    formTab.classList.toggle("active", mode === "form");
    yamlTab.classList.toggle("active", mode === "yaml");
    formTab.setAttribute("aria-selected", String(mode === "form"));
    yamlTab.setAttribute("aria-selected", String(mode === "yaml"));
  }

  async function switchMode(next) {
    if (next === mode) return;
    if (mode === "yaml" && yamlDirty) {
      const discard = await confirmDialog({
        title: "放弃未保存的 YAML 修改？",
        message: "切回表单模式会丢弃当前尚未保存的 YAML 编辑内容。",
        confirmText: "放弃并切换",
      });
      if (!discard) return;
      yamlDirty = false;
      yamlDraft = data?.raw ?? "";
    }
    mode = next;
    syncTabs();
    render();
  }

  async function load() {
    fill(body, h("small", { class: "muted" }, "正在读取 models.yml…"));
    try {
      data = await api("/api/agents/omp/models-config");
      yamlDraft = data.raw ?? "";
      yamlDirty = false;
      pathMeta.textContent = data.path || "";
      // 若文件存在语法错误，自动切到 YAML 模式便于直接修复
      if (data.parseError) mode = "yaml";
      syncTabs();
      render();
    } catch (err) {
      fill(body, h("div", { class: "error-text" }, err.message), h("div", { class: "row" }, h("button", { type: "button", class: "btn small", onclick: () => void load() }, "重试")));
    }
  }

  function render() {
    if (!data) return;
    if (mode === "yaml") renderYaml();
    else renderForm();
  }

  function renderForm() {
    const formSlot = h("div");
    if (data.parseError) {
      fill(
        body,
        h("div", { class: "health-fix" },
          h("div", {}, `当前 models.yml 存在 YAML 语法错误，请先切到 YAML 模式修复：${data.parseError}`),
          h("div", { class: "row" }, h("button", { type: "button", class: "btn small primary", onclick: () => void switchMode("yaml") }, "切到 YAML 修复"))),
      );
      return;
    }
    const providers = Array.isArray(data.providers) ? data.providers : [];
    const apis = Array.isArray(data.apis) ? data.apis : Object.keys(PI_API_LABEL);
    const rows = providers.map((p) => {
      const del = h("button", {
        type: "button",
        class: "btn small",
        onclick: async () => {
          const ok = await confirmDialog({
            title: `删除服务商「${p.name}」？`,
            message: "会从 models.yml 中移除该服务商及其模型配置。",
            confirmText: "删除",
            danger: true,
          });
          if (!ok) return;
          try {
            data = await api(`/api/agents/omp/models-config/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" });
            yamlDraft = data.raw ?? "";
            yamlDirty = false;
            toast(`已删除 ${p.name}`);
            render();
            onSaved?.();
          } catch (err) {
            toast(`删除失败：${err.message}`, 5000);
          }
        },
      }, "删除");
      const edit = h("button", {
        type: "button",
        class: "btn small",
        onclick: () => fill(formSlot, ompProviderForm(apis, p, (next) => {
          data = next;
          yamlDraft = data.raw ?? "";
          yamlDirty = false;
          render();
          onSaved?.();
        }, () => formSlot.replaceChildren())),
      }, "编辑");
      return h("div", { class: "health-row" },
        h("div", { class: "health-head" },
          h("b", {}, p.name),
          h("span", { class: "health-state" }, `${p.models.length} 个模型${p.hasKey ? " · 已填 Key" : ""}`),
          h("span", { class: "grow" }),
          edit,
          del),
        h("div", { class: "health-meta" }, [p.id, p.api, p.baseUrl].filter(Boolean).join(" · ")));
    });
    const add = h("button", {
      type: "button",
      class: "btn small",
      onclick: () => fill(formSlot, ompProviderForm(apis, null, (next) => {
        data = next;
        yamlDraft = data.raw ?? "";
        yamlDirty = false;
        render();
        onSaved?.();
      }, () => formSlot.replaceChildren())),
    }, "添加服务商");
    const reloadBtn = h("button", { type: "button", class: "btn small", onclick: () => void load() }, "重新读取");
    fill(
      body,
      rows.length ? rows : h("p", { class: "muted" }, "暂未在 models.yml 中配置自定义服务商，点击下方「添加服务商」或切到 YAML 模式直接编辑。"),
      h("div", { class: "row" }, add, reloadBtn),
      formSlot,
    );
  }

  function renderYaml() {
    const errEl = h("div", { class: "error-text", role: "alert" }, data.parseError || "");
    const editor = h("textarea", {
      class: "omp-yaml-editor",
      rows: 14,
      spellcheck: "false",
      placeholder: "在此直接编辑 models.yml，例如：\nproviders:\n  my-openai:\n    baseUrl: https://api.openai.com/v1\n    api: openai-responses\n    apiKey: sk-...\n    models:\n      - id: gpt-5.4",
    }, yamlDraft);
    const saveBtn = h("button", { type: "button", class: "btn small primary" }, "保存 YAML");
    const resetBtn = h("button", { type: "button", class: "btn small", disabled: !yamlDirty }, "还原修改");
    const syncDirty = () => {
      yamlDraft = editor.value;
      yamlDirty = editor.value !== (data.raw ?? "");
      resetBtn.disabled = !yamlDirty;
    };
    editor.addEventListener("input", syncDirty);
    editor.addEventListener("keydown", (e) => {
      if (e.key === "Tab") {
        e.preventDefault();
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        editor.value = `${editor.value.slice(0, start)}  ${editor.value.slice(end)}`;
        editor.selectionStart = editor.selectionEnd = start + 2;
        syncDirty();
      }
    });
    const insertTemplate = async (kind) => {
      const tpl = OMP_YAML_TEMPLATES[kind];
      if (editor.value.trim()) {
        const ok = await confirmDialog({
          title: "替换为示例模板？",
          message: "当前编辑器里已有内容，插入模板会覆盖未保存的文本。",
          confirmText: "替换",
        });
        if (!ok) return;
      }
      editor.value = tpl;
      syncDirty();
      editor.focus();
    };
    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      fill(errEl);
      try {
        data = await api("/api/agents/omp/models-config/yaml", { method: "PUT", body: { raw: editor.value } });
        yamlDraft = data.raw ?? "";
        yamlDirty = false;
        editor.value = yamlDraft;
        resetBtn.disabled = true;
        toast(`已保存 models.yml（${data.providers.length} 个服务商）`);
        onSaved?.();
      } catch (err) {
        fill(errEl, err.message);
        toast(`保存失败：${err.message}`, 6000);
      } finally {
        saveBtn.disabled = false;
      }
    });
    resetBtn.addEventListener("click", () => {
      editor.value = data.raw ?? "";
      syncDirty();
      fill(errEl, data.parseError || "");
    });
    fill(
      body,
      h("div", { class: "row omp-yaml-tools" },
        h("button", { type: "button", class: "btn small", onclick: () => void insertTemplate("openai") }, "OpenAI 模板"),
        h("button", { type: "button", class: "btn small", onclick: () => void insertTemplate("anthropic") }, "Anthropic 模板"),
        h("span", { class: "grow" }),
        h("button", { type: "button", class: "btn small", onclick: () => void load() }, "重新读取")),
      editor,
      errEl,
      h("div", { class: "row" }, saveBtn, resetBtn),
      h("small", { class: "muted" }, "保存前会自动校验 YAML 语法并以 0600 权限写入；支持所有 OMP 高级字段（headers、compat、cost 等）。"),
    );
  }

  void load();
  return { el: box, reload: load };
}

function ompProviderForm(apis, src, onSaved, onCancel) {
  const first = src?.models?.[0] ?? {};
  const apiChoices = src?.api && !apis.includes(src.api) ? [src.api, ...apis] : apis;
  const id = h("input", { value: src?.id ?? "", placeholder: "如 cpa-openai、my-gateway", disabled: !!src });
  const name = h("input", { value: src && src.name !== src.id ? src.name : "", placeholder: "显示名称，留空用 ID" });
  const baseUrl = h("input", { value: src?.baseUrl ?? "", placeholder: "如 https://api.openai.com/v1" });
  const apiSel = h("select", {}, apiChoices.map((a) => h("option", { value: a, selected: a === (src?.api || "openai-completions") }, PI_API_LABEL[a] ?? a)));
  const key = h("input", { type: "password", autocomplete: "off", placeholder: src?.hasKey ? "留空沿用已保存的 Key" : "可选；本地服务可留空" });
  const clearKey = h("input", { type: "checkbox" });
  const models = h("textarea", { rows: 4, placeholder: "一行一个模型 id，如 gpt-5.4" }, (src?.models ?? []).map((m) => m.id).join("\n"));
  const reasoning = h("input", { type: "checkbox", checked: src ? !!first.reasoning : true });
  const image = h("input", { type: "checkbox", checked: src ? (first.input ?? []).includes("image") : true });
  const ctx = h("input", { type: "number", min: 1024, step: 1024, value: first.contextWindow ?? "", placeholder: "200000" });
  const maxOut = h("input", { type: "number", min: 256, step: 256, value: first.maxTokens ?? "", placeholder: "65536" });
  const discover = h("button", {
    type: "button",
    class: "btn small",
    onclick: async () => {
      discover.disabled = true;
      try {
        const r = await api("/api/agents/omp/models-config/discover", {
          method: "POST",
          body: { baseUrl: baseUrl.value, api: apiSel.value, apiKey: key.value, ...(src ? { id: src.id } : {}) },
        });
        if (!r.models.length) toast("服务没有返回模型");
        else {
          models.value = r.models.join("\n");
          toast(`读到 ${r.models.length} 个模型，删掉不要的再保存`);
        }
      } catch (err) {
        toast(err.message, 6000);
      }
      discover.disabled = false;
    },
  }, "从服务读取模型列表");
  const save = h("button", {
    type: "button",
    class: "btn small primary",
    onclick: async () => {
      const targetId = src?.id ?? id.value.trim();
      if (!targetId) {
        toast("请填写服务商 ID");
        return;
      }
      const ids = models.value.split(/\n+/).map((x) => x.trim()).filter(Boolean);
      const contextWindow = Number(ctx.value) || undefined;
      const maxTokens = Number(maxOut.value) || undefined;
      const body = {
        name: name.value.trim(),
        baseUrl: baseUrl.value.trim(),
        api: apiSel.value,
        models: ids.map((m) => ({
          id: m,
          reasoning: reasoning.checked,
          image: image.checked,
          ...(contextWindow ? { contextWindow } : {}),
          ...(maxTokens ? { maxTokens } : {}),
        })),
        ...(key.value.trim() ? { apiKey: key.value.trim() } : clearKey.checked || !src ? { apiKey: "" } : {}),
      };
      save.disabled = true;
      try {
        const next = await api(`/api/agents/omp/models-config/providers/${encodeURIComponent(targetId)}`, { method: "PUT", body });
        toast("已保存到 models.yml");
        onSaved(next);
      } catch (err) {
        toast(`保存失败：${err.message}`, 6000);
        save.disabled = false;
      }
    },
  }, "保存服务商");
  return h("div", { class: "omp-form-card" },
    h("div", { class: "row-fields" }, field("服务商 ID", id, src ? "建好后不能改" : "字母、数字、.、_ 和 -"), field("显示名称", name)),
    field("地址（baseUrl）", baseUrl),
    field("接口类型（api）", apiSel),
    field("API Key", key, "表单模式不回显已保存的 Key；需查看原文可切到 YAML 模式"),
    src?.hasKey ? h("label", { class: "check-item" }, clearKey, "清除已保存的 Key") : null,
    field("模型列表", models),
    h("div", { class: "row" }, discover),
    h("div", { class: "row omp-cap-row" },
      h("label", { class: "check" }, reasoning, "支持思考"),
      h("label", { class: "check" }, image, "支持图片"),
      field("上下文长度", ctx),
      field("最大输出", maxOut)),
    h("div", { class: "row" }, save, h("button", { type: "button", class: "btn small", onclick: onCancel }, "取消")));
}

/**
 * 订阅账号登录：服务端在后台跑 pi 的登录流程，这里每 1.5 秒拉一次状态，
 * 把登录链接、设备码显示出来，pi 要问的（登录方式、企业域名、回调地址）就地作答。
 */
async function piOAuthFlow(panel, provider, after) {
  let timer = null;
  let shownPrompt = null;
  const stop = () => {
    clearTimeout(timer);
    timer = null;
  };
  const cancel = h("button", { class: "btn small", onclick: async () => {
    stop();
    await api("/api/agents/pi/oauth", { method: "DELETE" }).catch(() => {});
    panel.replaceChildren();
  } }, "取消");
  const answer = async (id, value) => {
    try {
      render((await api("/api/agents/pi/oauth/answer", { method: "POST", body: { id, value } })).state);
    } catch (err) {
      toast(err.message, 5000);
    }
  };
  const promptEl = (pr) => {
    if (pr.type === "select") {
      return h("div", { class: "field" }, h("span", {}, pr.message), h("div", { class: "row" }, pr.options.map((o) => h("button", { class: "btn small", title: o.description ?? "", onclick: () => answer(pr.id, o.id) }, o.label))));
    }
    const input = h("input", { type: pr.type === "secret" ? "password" : "text", autocomplete: "off", placeholder: pr.placeholder ?? (pr.type === "manual_code" ? "粘贴浏览器最后跳到的地址，或者授权码" : "") });
    const submit = h("button", { class: "btn small primary", onclick: () => answer(pr.id, input.value) }, "提交");
    input.addEventListener("keydown", (e) => e.key === "Enter" && submit.click());
    return h("div", { class: "field" }, h("span", {}, pr.message), h("div", { class: "row" }, input, submit),
      pr.type === "manual_code" ? h("small", {}, "浏览器在别的机器上时，登录完会跳到一个打不开的 127.0.0.1 / localhost 地址：把地址栏里的整个地址复制过来就行。") : null);
  };
  const noticeEl = (n) => {
    if (n.type === "auth_url") return h("div", {}, h("a", { href: n.url, target: "_blank", rel: "noopener noreferrer", class: "btn small primary" }, "打开登录页"), n.instructions ? h("small", {}, ` ${n.instructions}`) : null);
    if (n.type === "device_code") {
      const copy = h("button", { class: "btn small", onclick: () => copyText(n.userCode, copy) }, "复制");
      return h("div", {}, h("div", { class: "health-cmd" }, h("code", {}, n.userCode), copy), h("small", {}, "到 ", h("a", { href: n.verificationUri, target: "_blank", rel: "noopener noreferrer" }, n.verificationUri), " 输入上面的代码"));
    }
    return h("small", { class: "muted" }, n.message, ...(n.links ?? []).map((l) => [" ", h("a", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, l.label ?? l.url)]));
  };
  const render = (st) => {
    if (!st) {
      stop();
      panel.replaceChildren();
      return;
    }
    if (st.status === "done") {
      stop();
      panel.replaceChildren();
      toast("订阅账号已登录。模型列表一分钟内刷新", 5000);
      after();
      return;
    }
    if (st.status !== "running") {
      stop();
      fill(panel, h("div", { class: "error-text" }, st.status === "cancelled" ? "登录已取消" : `登录失败：${st.error ?? "未知原因"}`));
      return;
    }
    // 输入框里正在打字：问题没变就别重画
    if (st.prompt && shownPrompt === st.prompt.id && panel.contains(document.activeElement)) return;
    shownPrompt = st.prompt?.id ?? null;
    fill(panel, h("div", { class: "health-fix" }, st.notices.map(noticeEl), st.prompt ? promptEl(st.prompt) : h("small", {}, "等你在浏览器里完成登录…"), h("div", { class: "row" }, cancel)));
  };
  const poll = async () => {
    try {
      render((await api("/api/agents/pi/oauth")).state);
    } catch {
      // 网络抖一下，下次再拉
    }
    if (timer !== null) timer = setTimeout(poll, 1500);
  };
  try {
    render((await api("/api/agents/pi/oauth", { method: "POST", body: { provider } })).state);
    timer = setTimeout(poll, 1500);
  } catch (err) {
    toast(`登录失败：${err.message}`, 6000);
  }
}

/** 账号额度：侧栏底部、/status、桌面端显示的 Claude / Codex 订阅额度，查不查、多久查一次 */
function quotaSection(cfg) {
  const quotaOn = h("input", { type: "checkbox", checked: cfg.web?.quotaEnabled !== false });
  const quotaMin = h("input", { type: "number", required: true, min: 0, max: 1440, value: cfg.web?.quotaRefreshMin ?? 10 });
  const minField = field(
    "自动刷新间隔（分钟）",
    quotaMin,
    desktopQuota
      ? "在桌面端里额度由桌面端统一刷新，以桌面端设置里的间隔为准；这里只对浏览器打开的页面生效"
      : "侧栏底部的额度，空闲时多久刷新一次；0 表示不自动刷新（跑完一轮、点击额度区域仍会刷新）",
  );
  const sync = () => {
    minField.hidden = !quotaOn.checked;
    quotaMin.disabled = !quotaOn.checked;
  };
  quotaOn.addEventListener("change", sync);
  sync();
  return h(
    "div",
    { class: "section", "data-form": "" },
    h("h4", {}, "订阅额度查询", h("span", { class: "grow" }), h("label", { class: "check" }, quotaOn, "查询")),
    h("div", { class: "muted" }, "侧栏底部、/status、桌面端显示的订阅额度（5 小时、每周）。关掉后都不再去问 agent（Claude 每次要临时起一个 CLI 进程才查得到）。"),
    minField,
    h(
      "div",
      { class: "row" },
      saveButton(() => saveConfig(cfg, { web: { quotaRefreshMin: quotaOn.checked ? Number(quotaMin.value) : (cfg.web?.quotaRefreshMin ?? 10), quotaEnabled: quotaOn.checked } }), "保存额度设置"),
    ),
  );
}

export function quotaTab(page) {
  page.append(compactQuotaSettings());
}

export function quotaQueryTab(cfg, page) {
  page.append(quotaSection(cfg));
}
