// Older settings selected an agent's two main windows together.
export function expandItems(items) {
  return [...new Set(items.flatMap(key => /:(claude|codex)$/.test(key)
    ? [key + ":5h", key + ":7d"] : [key]))];
}

export function quotaChoices(servers) {
  const choices = new Map();
  const add = (agent, name, w) => {
    const id = w.id ?? w.short;
    if (!id) return;
    const key = agent + ":" + encodeURIComponent(id);
    choices.set(key, { key, agent, id, short: w.short, label: name + " · " + (w.label || w.short) });
  };
  for (const [agent, name] of [["claude", "Claude"], ["codex", "Codex"]]) {
    add(agent, name, { short: "5h", label: "5 小时" });
    add(agent, name, { short: "7d", label: "每周" });
  }
  for (const s of servers) for (const q of s.quotas ?? []) {
    for (const w of q.windows ?? []) add(q.agent, q.label || q.agent, w);
  }
  return [...choices.values()];
}

export function compactWindows(servers, items) {
  const selected = new Set(expandItems(items));
  const byKey = new Map();
  for (const s of servers) for (const q of s.quotas ?? []) for (const w of q.windows ?? []) {
    if (!Number.isFinite(w.percent)) continue;
    const id = w.id ?? w.short;
    const suffix = q.agent + ":" + encodeURIComponent(id);
    for (const scope of ["*", s.id]) {
      const key = scope + ":" + suffix;
      if (selected.has(key) && (!byKey.has(key) || byKey.get(key).percent < w.percent)) {
        byKey.set(key, { scope, agent: q.agent, name: q.label || q.agent, id, short: w.short, percent: w.percent });
      }
    }
  }
  return [...selected].map(key => byKey.get(key)).filter(Boolean);
}

export function quotaBars(servers, items, mode = "remaining") {
  const groups = new Map();
  for (const w of compactWindows(servers, items)) {
    const used = Math.round(Math.max(0, Math.min(100, w.percent)));
    const value = mode === "used" ? used : 100 - used;
    const standard = ["claude", "codex"].includes(w.agent) && ["5h", "7d"].includes(w.id);
    const key = JSON.stringify([w.scope, w.agent, standard ? "" : w.id]);
    if (standard) {
      const bar = groups.get(key) ?? { agent: w.agent };
      bar[w.id === "5h" ? "body" : "week"] = value;
      groups.set(key, bar);
    } else {
      groups.set(key, { agent: w.agent, mark: w.short, body: value });
    }
  }
  return [...groups.values()].map(bar => bar.body !== undefined ? bar :
    bar.agent === "codex" ? { agent: bar.agent, ring: bar.week } : { agent: bar.agent, body: bar.week });
}
