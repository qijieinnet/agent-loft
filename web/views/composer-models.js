import { api } from "../lib/api.js";
import { agentIcon, fill, h, icon, toast } from "../lib/dom.js";
import { closeMenu, placePopover, showPopover } from "../lib/overlay.js";
import { S, ui } from "../state.js";
import { doAction } from "./conv-actions.js";
import { findExpert } from "./experts.js";
import {
  agentCatalog,
  allAgentCatalogs,
  cachedAgentCatalogs,
  catalogDefaults,
  catalogLoaded,
  composerModelLabel,
  draftPick,
  effortLabel,
  modelName,
  renderContext,
  renderTopbar,
  saveDraftPick,
  visibleModels,
} from "./topbar.js";

/** 简短供应商名，避免窄屏胶囊条拥挤 */
function shortProviderLabel(id, label) {
  const map = { claude: "Claude", codex: "Codex", agy: "AGY", pi: "Pi", omp: "OMP", trae: "Trae", dsh: "DSH", workbuddy: "WB" };
  return map[id] ?? label ?? id;
}

/**
 * 统一「引擎 + 模型 + 思考程度」一屏选择器（私聊 / Bot 窗口 / 群聊输入框共用）：
 * - 顶部：横向 Provider 胶囊条（支持鼠标滚轮直接横向滚动，只读话题自动锁定不支持只读的引擎）；
 * - 中部：独立可滚动模型列表（按引擎严格分桶，乐观更新零延迟）；
 * - 底部：思考程度滑块 + 快速模式 + 重置按钮（位于当前思考程度前面）。
 */
export async function openEngineModelPicker(opts) {
  const {
    anchor,
    menuTag = "model",
    initialAgent,
    initialModel,
    initialEffort,
    initialFastModel,
    allowEngineSwitch = true,
    readOnlyTopic = false,
    botContext = null,
    routing,
    matchesContext,
    loadInitial,
    onOptimistic,
    onSameEngineSave,
    onSwitchEngine,
  } = opts;

  if (!anchor) return;
  if (ui.menu?.dataset.for === menuTag) return closeMenu();

  const pop = showPopover(anchor);
  pop.dataset.for = menuTag;
  pop.dataset.view = "unified";
  anchor.dataset.picker = "unified";
  pop.matchesContext = matchesContext;
  pop.classList.add("model-pop");
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "引擎、模型与思考程度");
  const trigger = () => anchor.querySelector("button");
  trigger()?.setAttribute("aria-expanded", "true");
  const position = () => {
    pop.style.maxHeight = `min(520px, ${Math.max(0, anchor.getBoundingClientRect().top - 16)}px)`;
    placePopover(pop, anchor);
    pop.style.setProperty("--picker-left", pop.style.left);
  };
  window.addEventListener("resize", position);
  window.visualViewport?.addEventListener("resize", position);
  pop.onMenuClose = () => {
    delete anchor.dataset.picker;
    trigger()?.setAttribute("aria-expanded", "false");
    window.removeEventListener("resize", position);
    window.visualViewport?.removeEventListener("resize", position);
    if (pop.contains(document.activeElement)) trigger()?.focus({ preventScroll: true });
  };

  let activeAgent = initialAgent;
  let browsingAgent = initialAgent;
  let providers = cachedAgentCatalogs() ?? [];
  /** 按引擎严格隔离模型列表，绝不出现切引擎后串显示旧引擎模型的问题 */
  const modelsByAgent = new Map();
  let current = initialModel;
  let currentEffort = initialEffort;
  let fastModel = initialFastModel;
  let effortSupported = true;
  let configuredEffort = [];
  let provisional = false;
  let setAsBotDefault = false;
  let pendingCrossEffort = null;
  let opSeq = 0;

  const isOpen = () => ui.menu === pop && pop.matchesContext();

  function providerOf(agentId) {
    return providers.find((p) => p.id === agentId);
  }

  function modelsFor(agentId) {
    const own = modelsByAgent.get(agentId);
    if (own?.length) return own;
    const fromProvider = providerOf(agentId)?.models;
    if (fromProvider?.length) return fromProvider;
    return catalogLoaded.get(agentId) ?? [];
  }

  function supportsEffortFor(agentId) {
    if (agentId === activeAgent) return effortSupported;
    return providerOf(agentId)?.capabilities?.effort
      ?? S.agents.find((a) => a.id === agentId)?.capabilities?.effort
      ?? true;
  }

  function selectedModelFor(agentId) {
    const list = modelsFor(agentId);
    const id = agentId === activeAgent ? current : (providerOf(agentId)?.defaults?.model ?? catalogDefaults.get(agentId)?.model);
    const exact = list.find((m) => m.id === id);
    if (exact) return exact;
    const name = modelName(agentId, id);
    return list.find((m) => m.id !== "default" && (m.label || m.id) === name)
      ?? list.find((m) => m.isDefault)
      ?? list.find((m) => m.id === "default")
      ?? list[0];
  }

  function effortsFor(agentId, modelObj) {
    if (!supportsEffortFor(agentId)) return [];
    const m = modelObj ?? selectedModelFor(agentId) ?? modelsFor(agentId).find((x) => x.efforts?.length);
    return m?.efforts ?? [];
  }

  function snapshotState() {
    return {
      activeAgent,
      browsingAgent,
      current,
      currentEffort,
      fastModel,
      effortSupported,
      configuredEffort: [...configuredEffort],
    };
  }

  function restoreState(snap) {
    activeAgent = snap.activeAgent;
    browsingAgent = snap.browsingAgent;
    current = snap.current;
    currentEffort = snap.currentEffort;
    fastModel = snap.fastModel;
    effortSupported = snap.effortSupported;
    configuredEffort = snap.configuredEffort;
    onOptimistic?.({ agent: activeAgent, model: current, effort: currentEffort, fastModel });
    if (isOpen()) renderUnified(false);
  }

  function buildRouteBar() {
    if (!routing || (routing.members.length < 2 && !routing.selected)) return null;
    const option = (id, label) => {
      const selected = routing.selected === id;
      return h("button", {
        type: "button", class: "picker-recipient", "aria-pressed": String(selected),
        title: !id || selected ? "恢复自动路由" : `默认将任务交给 ${label}`,
        onclick: () => routing.select(selected ? undefined : id),
      }, label);
    };
    const bar = h("div", { class: "picker-providers picker-recipients", role: "group", "aria-label": "默认任务分配" },
      option(undefined, "自动路由"), routing.members.map(b => option(b.botId, "@" + b.name)));
    bar.addEventListener("wheel", scrollPills, { passive: false });
    return bar;
  }

  function scrollPills(e) {
    const bar = e.currentTarget;
    if (bar.scrollWidth <= bar.clientWidth) return;
    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!delta) return;
    e.preventDefault();
    bar.scrollLeft += delta;
  }

  function buildProviderBar() {
    if (!allowEngineSwitch) return null;
    const list = providers.length ? providers : S.agents.filter((a) => a.enabled !== false).map((a) => ({
      id: a.id,
      label: a.label,
      supportsReadOnly: a.id === "claude" || a.id === "codex",
      capabilities: a.capabilities,
      models: catalogLoaded.get(a.id) ?? [],
      defaults: catalogDefaults.get(a.id) ?? {},
    }));
    if (list.length <= 1) return null;

    const bar = h("div", { class: "picker-providers", role: "tablist", "aria-label": "切换引擎" });
    // 鼠标滚轮直接驱动引擎栏横向滚动，无需按住 Shift
    bar.addEventListener("wheel", scrollPills, { passive: false });

    for (const p of list) {
      const locked = readOnlyTopic && p.supportsReadOnly === false;
      const selected = p.id === browsingAgent;
      const isActive = p.id === activeAgent;
      bar.append(
        h(
          "button",
          {
            type: "button",
            role: "tab",
            class: `picker-provider${selected ? " is-selected" : ""}${isActive ? " is-current" : ""}`,
            "aria-selected": String(selected),
            disabled: locked,
            title: locked ? `${p.label} 暂不支持只读/问答话题` : p.label,
            onclick: async () => {
              if (locked) return;
              browsingAgent = p.id;
              pendingCrossEffort = null;
              if (isOpen()) renderUnified(false);
              if (!modelsFor(p.id).length) {
                try {
                  const loaded = await agentCatalog(p.id);
                  if (loaded?.length) {
                    modelsByAgent.set(p.id, loaded);
                    if (providerOf(p.id)) providerOf(p.id).models = loaded;
                  }
                } catch {}
                if (isOpen() && browsingAgent === p.id) renderUnified(false);
              }
            },
          },
          agentIcon(p.id, "picker-provider-icon"),
          h("span", { class: "picker-provider-label" }, shortProviderLabel(p.id, p.label)),
          locked ? h("span", { class: "picker-lock", "aria-hidden": "true" }, icon("shield")) : null,
        ),
      );
    }
    return bar;
  }

  function buildBotDefaultToggle() {
    if (!botContext?.canSetDefault) return null;
    const isDiffEngine = browsingAgent !== botContext.defaultEngine;
    if (!isDiffEngine && !setAsBotDefault) return null;
    return h(
      "button",
      {
        type: "button",
        role: "switch",
        class: "picker-default-toggle",
        "aria-checked": String(setAsBotDefault),
        onclick: () => {
          setAsBotDefault = !setAsBotDefault;
          renderUnified(false);
        },
      },
      h("span", { class: "picker-default-dot" }),
      h("span", { class: "picker-default-text" }, `同时设为 ${botContext.name || "Bot"} 默认引擎`),
    );
  }

  async function saveSameEngine(kind, value, seq, rollback) {
    if (!pop.matchesContext()) return false;
    const res = await onSameEngineSave(kind, value);
    if (seq !== opSeq) return false;
    if (!res) {
      if (rollback) restoreState(rollback);
      return false;
    }
    if (res.fastModel !== undefined) fastModel = res.fastModel;
    if (res.effort !== undefined) currentEffort = res.effort;
    if (res.model !== undefined) current = res.model;
    if (kind === "effort") currentEffort = value;
    if (kind === "model") current = value;
    if (isOpen()) renderUnified(false);
    return true;
  }

  async function commitSwitch(targetAgent, modelId, effortValue, seq, rollback) {
    const res = await onSwitchEngine({
      agent: targetAgent,
      ...(modelId !== undefined ? { model: modelId } : {}),
      ...(effortValue !== undefined ? { effort: effortValue } : {}),
      setAsBotDefault,
    });
    if (seq !== opSeq) return false;
    if (!res) {
      if (rollback) restoreState(rollback);
      return false;
    }
    activeAgent = targetAgent;
    browsingAgent = targetAgent;
    current = res.model ?? modelId ?? current;
    currentEffort = res.effort ?? effortValue ?? providerOf(targetAgent)?.defaults?.effort;
    fastModel = res.fastModel;
    effortSupported = providerOf(targetAgent)?.capabilities?.effort
      ?? S.agents.find((a) => a.id === targetAgent)?.capabilities?.effort
      ?? true;
    configuredEffort = [providerOf(targetAgent)?.defaults?.effort ?? catalogDefaults.get(targetAgent)?.effort];
    if (res.defaultUpdated && botContext) botContext.defaultEngine = targetAgent;
    setAsBotDefault = false;
    pendingCrossEffort = null;
    provisional = false;
    if (res.deferred) {
      const mLabel = composerModelLabel(targetAgent, modelName(targetAgent, current) || current || shortProviderLabel(targetAgent));
      toast(`已切换至 ${shortProviderLabel(targetAgent)} · ${mLabel}，将在下一轮生效`);
    }
    if (isOpen()) renderUnified(false);
    return true;
  }

  function applyOptimisticModel(targetAgent, modelObj, effortOverride) {
    const targetEffortCap = providerOf(targetAgent)?.capabilities?.effort
      ?? S.agents.find((a) => a.id === targetAgent)?.capabilities?.effort
      ?? true;
    const supported = targetEffortCap ? (modelObj?.efforts ?? []) : [];
    const desiredEffort = effortOverride
      ?? (targetAgent === activeAgent ? currentEffort : (providerOf(targetAgent)?.defaults?.effort ?? catalogDefaults.get(targetAgent)?.effort))
      ?? modelObj?.defaultEffort;
    const nextEffort = supported.includes(desiredEffort)
      ? desiredEffort
      : ([providerOf(targetAgent)?.defaults?.effort, catalogDefaults.get(targetAgent)?.effort, modelObj?.defaultEffort].find((v) => supported.includes(v)));
    activeAgent = targetAgent;
    browsingAgent = targetAgent;
    current = modelObj?.id ?? current;
    currentEffort = nextEffort;
    if (fastModel && fastModel !== current) fastModel = undefined;
    effortSupported = targetEffortCap;
    configuredEffort = [providerOf(targetAgent)?.defaults?.effort ?? catalogDefaults.get(targetAgent)?.effort];
    provisional = false;
    onOptimistic?.({ agent: activeAgent, model: current, effort: currentEffort, fastModel });
    if (isOpen()) renderUnified(false);
  }

  function pickModel(targetAgent, modelObj) {
    if (!pop.matchesContext()) return;
    const sameEngine = targetAgent === activeAgent;
    const currentSelected = sameEngine ? selectedModelFor(activeAgent) : null;
    if (sameEngine && !provisional && modelObj === currentSelected && !setAsBotDefault) return;

    const seq = ++opSeq;
    const rollback = snapshotState();
    const eff = !sameEngine && pendingCrossEffort && modelObj.efforts?.includes(pendingCrossEffort)
      ? pendingCrossEffort
      : undefined;
    // 零延迟乐观更新：选中态、思考滑块与输入框胶囊瞬间响应
    applyOptimisticModel(targetAgent, modelObj, eff);

    if (sameEngine && !setAsBotDefault) {
      void saveSameEngine("model", modelObj.id, seq, rollback);
    } else {
      void commitSwitch(targetAgent, modelObj.id, eff, seq, rollback);
    }
  }

  function buildEffortSection(targetAgent) {
    const sameEngine = targetAgent === activeAgent;
    const model = selectedModelFor(targetAgent);
    const levels = effortsFor(targetAgent, model);
    const hasFast = sameEngine && !!model?.fastMode;
    if (!levels.length && !hasFast) return null;

    const fallback = [
      ...(sameEngine ? configuredEffort : [providerOf(targetAgent)?.defaults?.effort, catalogDefaults.get(targetAgent)?.effort]),
      model?.defaultEffort,
    ].find((v) => levels.includes(v));
    const currentVal = sameEngine ? currentEffort : (pendingCrossEffort ?? fallback);
    const initial = levels.includes(currentVal) ? currentVal : fallback;
    const resetTo = fallback ?? initial;

    const valEl = h("strong", { class: "effort-inline-value" }, initial ? effortLabel(initial) : "默认");
    const resetBtn = resetTo && levels.length
      ? h(
          "button",
          {
            type: "button",
            class: "picker-icon-inline picker-reset-inline",
            title: fallback ? "恢复默认思考程度" : "还原打开时的思考程度",
            disabled: initial === resetTo,
            onclick: () => slider?.select(resetTo),
          },
          icon("undo"),
        )
      : null;

    let slider;
    function commitEffort(value) {
      if (!pop.matchesContext()) return;
      const seq = ++opSeq;
      const rollback = snapshotState();
      if (browsingAgent === activeAgent) {
        if (value === currentEffort) return;
        currentEffort = value;
        onOptimistic?.({ agent: activeAgent, model: current, effort: currentEffort, fastModel });
        void saveSameEngine("effort", value, seq, rollback);
      } else {
        // 预览另一家供应商时拖动滑块：立即按该供应商默认模型 + 所选思考档位乐观切换
        pendingCrossEffort = value;
        const targetModel = selectedModelFor(browsingAgent);
        const targetAgent = browsingAgent;
        applyOptimisticModel(targetAgent, targetModel, value);
        void commitSwitch(targetAgent, targetModel?.id, value, seq, rollback);
      }
    }

    if (levels.length) {
      slider = effortSlider(
        levels,
        initial,
        (value) => {
          valEl.textContent = value ? effortLabel(value) : "默认";
          if (resetBtn) resetBtn.disabled = !resetTo || value === resetTo;
        },
        commitEffort,
      );
    }

    let fastBtn = null;
    if (hasFast) {
      const speed = model.fastMode.description?.match(/(\d+(?:\.\d+)?)\s*[x×]/i)?.[1];
      fastBtn = h(
        "button",
        {
          type: "button",
          class: "picker-icon-inline picker-fast-inline",
          role: "switch",
          "aria-label": "快速模式",
          "aria-checked": String(fastModel === model.id),
          title: speed ? `快速模式（${speed} 倍速度，用量更多）` : "快速模式（用量更多）",
          onclick: () => {
            const seq = ++opSeq;
            const rollback = snapshotState();
            const nextFast = fastModel === model.id ? "" : model.id;
            fastModel = nextFast || undefined;
            fastBtn.setAttribute("aria-checked", String(fastModel === model.id));
            onOptimistic?.({ agent: activeAgent, model: current, effort: currentEffort, fastModel });
            void saveSameEngine("fastModel", nextFast, seq, rollback);
          },
        },
        icon("bolt"),
      );
    }

    return h(
      "div",
      { class: "picker-effort-section" },
      h(
        "div",
        { class: "picker-effort-bar" },
        h(
          "span",
          { class: "picker-effort-left" },
          fastBtn,
          levels.length ? h("span", { class: "picker-effort-title" }, "思考程度") : h("span", { class: "picker-effort-title" }, "快速模式"),
        ),
        // 刷新按钮放在当前思考程度值前面：[刷新] 高
        h("span", { class: "picker-effort-right" }, resetBtn, levels.length ? valEl : null),
      ),
      slider?.el,
    );
  }

  function renderUnified(focus) {
    const prevBarScroll = pop.querySelector(".picker-providers[role=tablist]")?.scrollLeft ?? 0;
    const prevRoutes = pop.querySelector(".picker-recipients")?.scrollLeft;
    const prevListScroll = pop.querySelector(".picker-options")?.scrollTop ?? 0;
    const prevAgent = pop.dataset.browsingAgent;

    const targetAgent = browsingAgent;
    pop.dataset.browsingAgent = targetAgent;
    const listModels = modelsFor(targetAgent);
    const shown = visibleModels(targetAgent, listModels);
    const selected = targetAgent === activeAgent ? selectedModelFor(activeAgent) : null;
    const list = h("div", { class: "picker-options", "aria-label": "选择模型", role: "group" });
    for (const m of shown) {
      const isPicked = targetAgent === activeAgent && m === selected;
      list.append(
        h(
          "button",
          {
            type: "button",
            class: "picker-option",
            "aria-pressed": String(isPicked),
            onclick: () => pickModel(targetAgent, m),
          },
          h("span", { class: "picker-option-name" }, composerModelLabel(targetAgent, m.label || m.id)),
          isPicked ? icon("check") : null,
        ),
      );
    }
    list.onkeydown = (e) => {
      const option = e.target;
      const to = {
        ArrowDown: option.nextElementSibling,
        ArrowUp: option.previousElementSibling,
        Home: list.firstElementChild,
        End: list.lastElementChild,
      };
      if (Object.hasOwn(to, e.key)) {
        e.preventDefault();
        to[e.key]?.focus();
      }
    };
    const bar = buildProviderBar();
    const routes = buildRouteBar();
    const effortSection = buildEffortSection(targetAgent);
    const defToggle = buildBotDefaultToggle();
    fill(
      pop,
      routes,
      bar ?? h("div", { class: "pop-head" }, "选择模型"),
      list,
      effortSection,
      defToggle,
    );
    if (!shown.length) fill(list, h("div", { class: "pop-error" }, "暂无可选模型"));
    position();
    if (routes) {
      if (prevRoutes != null) routes.scrollLeft = prevRoutes;
      else routes.querySelector('[aria-pressed="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
    }
    if (bar) {
      bar.scrollLeft = prevBarScroll;
      if (prevAgent !== targetAgent) {
        bar.querySelector(".picker-provider.is-selected")?.scrollIntoView({ inline: "nearest", block: "nearest" });
      }
    }
    if (prevAgent === targetAgent) {
      list.scrollTop = prevListScroll;
    } else {
      const active = list.querySelector('[aria-pressed="true"]') ?? list.querySelector("button");
      active?.scrollIntoView({ block: "nearest" });
    }
    if (focus) {
      const active = list.querySelector('[aria-pressed="true"]') ?? list.querySelector("button");
      active?.focus({ preventScroll: true });
    }
  }

  function renderData(data) {
    const focus = !pop.childElementCount || pop.contains(document.activeElement);
    const dataAgent = data.agent ?? activeAgent;
    if (data.models?.length) modelsByAgent.set(dataAgent, data.models);
    if (dataAgent === activeAgent) {
      current = data.current ?? current;
      currentEffort = data.currentEffort ?? currentEffort;
      fastModel = data.fastModel;
      effortSupported = data.effortSupported ?? true;
      if (data.configuredEffort) configuredEffort = data.configuredEffort;
      const list = modelsFor(activeAgent);
      current ||= (list.find((m) => m.isDefault) ?? list.find((m) => m.id === "default"))?.id;
      currentEffort ||= catalogDefaults.get(activeAgent)?.effort;
    }
    renderUnified(focus);
  }

  let interacted = false;
  const markInteraction = () => { interacted = true; };
  for (const event of ["pointerdown", "keydown", "click"]) {
    pop.addEventListener(event, markInteraction, { capture: true, once: true });
  }

  const cachedModels = catalogLoaded.get(activeAgent);
  if (cachedModels?.length) {
    provisional = true;
    renderData({
      agent: activeAgent,
      models: cachedModels,
      current: initialModel ?? catalogDefaults.get(activeAgent)?.model,
      currentEffort: initialEffort,
      fastModel: initialFastModel,
      effortSupported: S.agents.find((a) => a.id === activeAgent)?.capabilities?.effort ?? true,
      configuredEffort: [catalogDefaults.get(activeAgent)?.effort],
    });
  } else {
    fill(pop, h("div", { class: "pop-loading", role: "status", "aria-label": "正在读取模型" }, h("span", { class: "spinner" })));
    position();
  }

  try {
    const [all, detail] = await Promise.all([
      allowEngineSwitch ? allAgentCatalogs().catch(() => providers) : Promise.resolve(providers),
      loadInitial(),
    ]);
    if (!isOpen()) return;
    providers = all;
    for (const p of all) {
      if (p.models?.length && !modelsByAgent.has(p.id)) modelsByAgent.set(p.id, p.models);
    }
    if (!interacted) {
      provisional = false;
      renderData(detail);
    } else if (allowEngineSwitch && !pop.querySelector(".picker-providers[role=tablist]")) {
      renderUnified(false);
    }
  } catch (err) {
    if (isOpen() && !provisional) fill(pop, h("div", { class: "pop-error", role: "alert" }, err.message));
  }
}

/** 私聊 / 普通会话 / Bot 并行窗口入口（保留原有函数签名） */
export async function openModelPicker(_view = "effort", catalog) {
  const anchor = ui.modelSlot;
  if (!anchor) return;
  const key = S.current;
  const expertId = S.draftExpert;
  const conv = S.convs.get(key);
  const agent = conv?.agent ?? S.draftAgent;
  const bot = conv?.botId ? S.bots?.find((b) => b.id === conv.botId) : null;
  const allowSwitch = !!conv && !conv.taskId;

  return openEngineModelPicker({
    anchor,
    menuTag: "model",
    initialAgent: agent,
    initialModel: conv ? (conv.runtimeModel ?? conv.model) : (draftPick().model || findExpert(expertId)?.model),
    initialEffort: conv ? (conv.runtimeEffort ?? conv.effort) : (draftPick().effort || findExpert(expertId)?.effort),
    initialFastModel: conv ? conv.fastModel : S.draftFastModel,
    allowEngineSwitch: allowSwitch,
    readOnlyTopic: false,
    botContext: bot
      ? { id: bot.id, name: bot.name, defaultEngine: bot.engine, canSetDefault: bot.owner === S.user?.id }
      : null,
    matchesContext: () => S.current === key && (!!key || (S.draftExpert === expertId && S.draftAgent === agent)),
    loadInitial: async () => {
      if (conv) {
        const data = catalog ?? (await api(`/api/conversations/${encodeURIComponent(key)}/models`));
        return {
          ...data,
          agent: data.agent ?? conv.agent,
          configuredEffort: [findExpert(conv.expert?.id ?? conv.agent)?.effort, catalogDefaults.get(conv.agent)?.effort],
        };
      }
      const models = await agentCatalog(agent);
      const expert = findExpert(expertId);
      return {
        agent,
        models,
        current: draftPick().model || expert?.model || catalogDefaults.get(agent)?.model,
        currentEffort: draftPick().effort || expert?.effort,
        fastModel: S.draftFastModel,
        effortSupported: S.agents.find((a) => a.id === agent)?.capabilities?.effort ?? true,
        configuredEffort: [expert?.effort, catalogDefaults.get(agent)?.effort],
      };
    },
    onOptimistic: ({ agent: nextAgent, model, effort, fastModel }) => {
      if (!conv) return;
      const cur = S.convs.get(key);
      if (!cur) return;
      S.convs.set(key, {
        ...cur,
        agent: nextAgent,
        model: model || undefined,
        runtimeModel: model || undefined,
        effort: effort || undefined,
        runtimeEffort: effort || undefined,
        fastModel: fastModel || undefined,
      });
      renderContext();
    },
    onSameEngineSave: async (kind, value) => {
      if (conv) {
        const res = await doAction(kind, value, {}, { quiet: true });
        if (!res) return null;
        return {
          model: res.info.runtimeModel ?? res.info.model,
          effort: res.info.runtimeEffort ?? res.info.effort,
          fastModel: res.info.fastModel,
        };
      }
      const pick = draftPick();
      if (kind === "fastModel") {
        S.draftFastModel = value || null;
      } else {
        if (kind === "model") {
          if (S.draftFastModel !== value) S.draftFastModel = null;
          const supported = catalogLoaded.get(agent)?.find((m) => m.id === value)?.efforts;
          if (pick.effort && !supported?.includes(pick.effort)) delete pick.effort;
        }
        pick[kind] = value;
        saveDraftPick();
      }
      renderContext();
      return { model: pick.model, effort: pick.effort, fastModel: S.draftFastModel };
    },
    onSwitchEngine: async ({ agent: nextAgent, model, effort, setAsBotDefault }) => {
      try {
        const res = await api(`/api/conversations/${encodeURIComponent(key)}/engine`, {
          method: "POST",
          body: {
            agent: nextAgent,
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(setAsBotDefault ? { setAsBotDefault: true } : {}),
          },
        });
        if (res.info) {
          S.convs.set(key, res.info);
          if (res.defaultUpdated && bot) bot.engine = nextAgent;
          renderContext();
          renderTopbar();
        }
        return {
          model: res.info?.runtimeModel ?? res.info?.model ?? model,
          effort: res.info?.runtimeEffort ?? res.info?.effort,
          fastModel: res.info?.fastModel,
          deferred: res.deferred,
          defaultUpdated: res.defaultUpdated,
        };
      } catch (err) {
        toast(err.message || "切换引擎失败");
        return null;
      }
    },
  });
}

/** 群聊输入框：为当前目标 Bot（主线或指定话题）一屏切换引擎、模型与思考程度 */
export async function openChannelModelPicker({ anchor, channelId, bot, topicId, routing, readOnlyTopic, matchesContext, onOptimistic, onUpdated }) {
  const topicCfg = topicId ? bot.topicEngines?.[topicId] : null;
  let activeAgent = topicCfg?.agent || bot.agent || "claude";
  const activeModel = topicCfg ? topicCfg.model : bot.model;
  const activeEffort = topicCfg ? topicCfg.effort : bot.effort;
  const activeFastModel = topicCfg ? topicCfg.fastModel : bot.fastModel;

  return openEngineModelPicker({
    anchor,
    menuTag: "ch-model",
    routing,
    initialAgent: activeAgent,
    initialModel: activeModel,
    initialEffort: activeEffort,
    initialFastModel: activeFastModel,
    allowEngineSwitch: true,
    readOnlyTopic: !!readOnlyTopic,
    botContext: bot.canSetDefault
      ? { id: bot.botId, name: bot.name, defaultEngine: bot.expertId || bot.agent, canSetDefault: true }
      : null,
    matchesContext,
    loadInitial: async () => {
      const models = await agentCatalog(activeAgent).catch(() => catalogLoaded.get(activeAgent) ?? []);
      return {
        agent: activeAgent,
        models,
        current: activeModel || catalogDefaults.get(activeAgent)?.model,
        currentEffort: activeEffort || catalogDefaults.get(activeAgent)?.effort,
        fastModel: activeFastModel,
        effortSupported: S.agents.find((a) => a.id === activeAgent)?.capabilities?.effort ?? true,
        configuredEffort: [catalogDefaults.get(activeAgent)?.effort],
      };
    },
    onOptimistic: (next) => {
      activeAgent = next.agent;
      onOptimistic?.(next);
    },
    onSameEngineSave: async (kind, value) => {
      try {
        const res = await api(`/api/channels/${encodeURIComponent(channelId)}/bots/${encodeURIComponent(bot.botId)}/engine`, {
          method: "POST",
          body: {
            agent: activeAgent,
            ...(kind === "model" ? { model: value } : {}),
            ...(kind === "effort" ? { effort: value } : {}),
            ...(kind === "fastModel" ? { fastModel: value } : {}),
            ...(topicId ? { topicId } : {}),
          },
        });
        onUpdated?.(res);
        return {
          model: res.info?.runtimeModel ?? res.info?.model,
          effort: res.info?.runtimeEffort ?? res.info?.effort,
          fastModel: res.info?.fastModel,
        };
      } catch (err) {
        toast(err.message || "更新模型失败");
        return null;
      }
    },
    onSwitchEngine: async ({ agent: nextAgent, model, effort, setAsBotDefault }) => {
      try {
        const res = await api(`/api/channels/${encodeURIComponent(channelId)}/bots/${encodeURIComponent(bot.botId)}/engine`, {
          method: "POST",
          body: {
            agent: nextAgent,
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(topicId ? { topicId } : {}),
            ...(setAsBotDefault ? { setAsBotDefault: true } : {}),
          },
        });
        activeAgent = nextAgent;
        onUpdated?.(res);
        return {
          model: res.info?.runtimeModel ?? res.info?.model ?? model,
          effort: res.info?.runtimeEffort ?? res.info?.effort,
          fastModel: res.info?.fastModel,
          deferred: res.deferred,
          defaultUpdated: res.defaultUpdated,
        };
      } catch (err) {
        toast(err.message || "切换引擎失败");
        return null;
      }
    },
  });
}

/** 拖动时按连续坐标绘制，释放时吸附到最近档位并保存。 */
function effortSlider(levels, initial, preview, commit) {
  const last = levels.length - 1;
  const lane = h("span", { class: "effort-lane", "aria-hidden": "true" },
    h("span", { class: "effort-fill" }),
    levels.map((_, i) => h("i", { style: { left: `${last ? i / last * 100 : 0}%` } })),
    h("span", { class: "effort-handle" }));
  const el = h("div", {
    class: "effort-slider", role: "slider", tabindex: "0", "aria-label": "思考程度",
    "aria-valuemin": "0", "aria-valuemax": last, "aria-disabled": String(!last),
  }, lane);
  const ticks = lane.querySelectorAll("i");
  let value = initial;
  let index = Math.max(0, levels.indexOf(value));
  let drag;
  function draw(position, label = levels[Math.round(position)]) {
    index = Math.round(position);
    ticks.forEach((tick, i) => tick.classList.toggle("passed", i < position));
    lane.style.setProperty("--position", `${last ? position / last * 100 : 0}%`);
    el.setAttribute("aria-valuenow", String(index));
    el.setAttribute("aria-valuetext", label ? effortLabel(label) : "默认");
    preview(label);
  }
  function restore(saved) {
    value = saved;
    if (!drag) draw(Math.max(0, levels.indexOf(value)), value ?? null);
  }
  function select(next) {
    restore(next);
    void commit(next);
  }
  function move(e) {
    const fraction = (e.clientX - drag.left - drag.offset) / drag.width;
    draw(Math.max(0, Math.min(1, fraction)) * last);
  }
  el.onpointerdown = (e) => {
    if (drag || !last || e.button !== 0) return;
    const { left, width } = lane.getBoundingClientRect();
    const offset = e.clientX - (left + width * index / last);
    drag = { id: e.pointerId, left, width, offset: Math.abs(offset) < 13 ? offset : 0 };
    el.setPointerCapture(e.pointerId);
    el.classList.add("dragging");
    move(e);
  };
  el.onpointermove = (e) => { if (drag?.id === e.pointerId) move(e); };
  el.onpointerup = (e) => {
    if (drag?.id !== e.pointerId) return;
    move(e);
    drag = null;
    el.classList.remove("dragging");
    select(levels[index]);
  };
  el.onlostpointercapture = el.onpointercancel = () => {
    if (!drag) return;
    drag = null;
    el.classList.remove("dragging");
    restore(value);
  };
  el.onkeydown = (e) => {
    if (drag || !last) return;
    const steps = { ArrowRight: index + 1, ArrowUp: index + 1, ArrowLeft: index - 1, ArrowDown: index - 1, Home: 0, End: last };
    if (!Object.hasOwn(steps, e.key)) return;
    e.preventDefault();
    select(levels[Math.max(0, Math.min(last, steps[e.key]))]);
  };
  restore(initial);
  return { el, restore, select };
}
