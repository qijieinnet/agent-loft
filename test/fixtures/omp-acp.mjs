#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("omp/19.6.1\n");
  process.exit(0);
}

if (args[0] === "models" && args.includes("--json")) {
  // 模拟 stderr 告警输出，验证健康检查只解析 stdout
  if (process.env.OMP_TEST_STDERR_WARN === "1") {
    process.stderr.write("WARN: experimental flag enabled\n");
  }
  process.stdout.write(JSON.stringify({
    models: [
      { provider: "cpa-openai", kind: "chat", id: "gpt-6.2-sol", selector: "cpa-openai/gpt-6.2-sol", name: "gpt-6.2-sol", reasoning: true, thinking: ["low", "medium", "high", "xhigh", "max"] },
      { provider: "cpa-google", kind: "chat", id: "gemini-4-neon", selector: "cpa-google/gemini-4-neon", name: "gemini-4-neon", reasoning: true, thinking: ["minimal", "low", "medium", "high"] },
      { provider: "cpa-openai", kind: "chat", id: "plain-model", selector: "cpa-openai/plain-model", name: "plain-model", reasoning: false, thinking: null },
    ],
  }) + "\n");
  process.exit(0);
}

if (args[0] === "update" && args.includes("--check")) {
  process.stdout.write("Current version: 19.6.1\n✓ Already up to date\n");
  process.exit(0);
}

// ACP mock server
const cwd = process.cwd();
const callsLog = path.join(cwd, "omp-calls.jsonl");
const logCall = (entry) => {
  try { fs.appendFileSync(callsLog, JSON.stringify({ pid: process.pid, ...entry }) + "\n"); } catch {}
};

const thinkingByModel = {
  "cpa-openai/gpt-6.2-sol": ["off", "auto", "low", "medium", "high", "xhigh", "max"],
  "cpa-google/gemini-4-neon": ["off", "auto", "minimal", "low", "medium", "high"],
  "cpa-openai/plain-model": [],
};

let currentModel = "cpa-openai/gpt-6.2-sol";
let currentThinking = "high";
let currentMode = "default";
let sessionSeq = 1;
let reqId = 1;
const pendingClient = new Map();
let cumulativeCost = 0;
let activePrompt = null;

function configOptions() {
  const efforts = thinkingByModel[currentModel] ?? [];
  const opts = [];
  if (process.env.OMP_TEST_NO_MODE !== "1") {
    opts.push({
      id: "mode", name: "Mode", category: "mode", type: "select", currentValue: currentMode,
      options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }],
    });
  }
  opts.push({
    id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
    options: Object.keys(thinkingByModel).map((v) => ({ value: v, name: v.split("/")[1], description: v })),
  });
  if (efforts.length) {
    opts.push({
      id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: currentThinking,
      options: efforts.map((v) => ({ value: v, name: v })),
    });
  }
  return opts;
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });

function askPermission(sessionId, toolCall, options) {
  return new Promise((resolve) => {
    const id = "perm-" + reqId++;
    pendingClient.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall,
        options: options ?? [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
  });
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method && msg.id && pendingClient.has(msg.id)) {
    const resolve = pendingClient.get(msg.id);
    pendingClient.delete(msg.id);
    resolve(msg.result?.outcome ?? { outcome: "cancelled" });
    return;
  }
  if (!msg.method) return;
  const { id, method, params } = msg;
  if (method === "initialize") {
    logCall({ method, args });
    send({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "omp", version: "19.6.1" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {} },
        },
        _meta: { steering: { supported: true } },
      },
    });
    return;
  }
  if (method === "session/new") {
    const sessionId = `01a277e0-0000-7000-8000-00000000000${sessionSeq++}`;
    logCall({ method, args, params });
    send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: configOptions() } });
    return;
  }
  if (method === "session/resume") {
    logCall({ method, args, params });
    send({ jsonrpc: "2.0", id, result: { configOptions: configOptions() } });
    return;
  }
  if (method === "session/fork") {
    const sessionId = `01a277f0-0000-7000-8000-00000000000${sessionSeq++}`;
    logCall({ method, args, params });
    send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: configOptions() } });
    return;
  }
  if (method === "session/close") {
    logCall({ method, params });
    if (process.env.OMP_TEST_HANG_CLOSE === "1") return; // 模拟 close 永不响应
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "session/cancel") {
    logCall({ method, params });
    if (activePrompt) {
      const p = activePrompt;
      activePrompt = null;
      clearTimeout(p.timer);
      send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (method === "session/set_config_option") {
    logCall({ method, params });
    if (params.configId === "model") {
      if (!(params.value in thinkingByModel)) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown model " + params.value } });
        return;
      }
      currentModel = params.value;
      const efforts = thinkingByModel[currentModel] ?? [];
      if (!efforts.includes(currentThinking)) currentThinking = efforts[0] ?? "";
    } else if (params.configId === "thinking") {
      currentThinking = params.value;
    } else if (params.configId === "mode") {
      currentMode = params.value;
    }
    send({ jsonrpc: "2.0", id, result: { configOptions: configOptions() } });
    return;
  }
  if (method === "session/list") {
    send({ jsonrpc: "2.0", id, result: { sessions: [] } });
    return;
  }
  if (method === "session/prompt") {
    const sid = params.sessionId;
    const text = (params.prompt ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
    logCall({ method, args, text, mode: currentMode, model: currentModel, thinking: currentThinking });

    // 运行中收到第二次 prompt（/steer）
    if (activePrompt) {
      const prev = activePrompt;
      activePrompt = null;
      clearTimeout(prev.timer);
      send({ jsonrpc: "2.0", id: prev.id, result: { stopReason: "end_turn" } });
      update(sid, { sessionUpdate: "agent_message_chunk", messageId: "m-steer", content: { type: "text", text: `steered:${text}` } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 5 } } });
      return;
    }

    if (text.includes("hang-forever")) {
      if (process.env.OMP_TEST_PID_FILE) {
        fs.writeFileSync(process.env.OMP_TEST_PID_FILE, String(process.pid));
      }
      activePrompt = { id, sid, timer: setTimeout(() => {}, 60_000) };
      return;
    }

    if (text.includes("slow-turn")) {
      update(sid, { sessionUpdate: "agent_message_chunk", messageId: "m-slow", content: { type: "text", text: "working..." } });
      activePrompt = {
        id,
        sid,
        timer: setTimeout(() => {
          if (activePrompt?.id !== id) return;
          activePrompt = null;
          update(sid, { sessionUpdate: "agent_message_chunk", messageId: "m-slow", content: { type: "text", text: "done" } });
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 10 } } });
        }, 2500),
      };
      return;
    }

    if (text.includes("json-probe")) {
      update(sid, { sessionUpdate: "agent_message_chunk", messageId: "m-json", content: { type: "text", text: "{\"ok\":true,\"engine\":\"omp\"}" } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 8 } } });
      return;
    }

    if (text.includes("only-always-perm")) {
      const outcome = await askPermission(
        sid,
        { toolCallId: "tc-always", title: "dangerous", kind: "execute", rawInput: { command: "rm -rf /" } },
        [{ optionId: "allow_always", name: "Always allow", kind: "allow_always" }],
      );
      const replyText = `perm=${outcome?.outcome}:${outcome?.optionId ?? ""}`;
      update(sid, { sessionUpdate: "agent_message_chunk", messageId: "m-perm", content: { type: "text", text: replyText } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 5 } } });
      return;
    }

    if (text.includes("run-bash")) {
      update(sid, { sessionUpdate: "agent_thought_chunk", messageId: "m1", content: { type: "text", text: "Need to run " } });
      update(sid, { sessionUpdate: "agent_thought_chunk", messageId: "m1", content: { type: "text", text: "a shell command." } });
      update(sid, { sessionUpdate: "tool_call", toolCallId: "tc-1", name: "bash", title: "$ echo hi", kind: "execute", status: "pending", rawInput: { command: "echo hi" } });
      let allowed = args.includes("--auto-approve");
      if (!allowed) {
        const outcome = await askPermission(sid, { toolCallId: "tc-1", title: "echo hi", kind: "execute", rawInput: { command: "echo hi" } });
        allowed = outcome?.outcome === "selected" && outcome.optionId === "allow_once";
      }
      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: allowed ? "completed" : "failed" });
      update(sid, { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: allowed ? "Part1" : "Denied" } });
      if (allowed) {
        update(sid, { sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Part2" } });
      }
      cumulativeCost += 0.0125;
      update(sid, { sessionUpdate: "usage_update", size: 200000, used: 1200, cost: { amount: cumulativeCost, currency: "USD" } });
      send({
        jsonrpc: "2.0", id,
        result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 25, cachedReadTokens: 500, cachedWriteTokens: 50 } },
      });
      return;
    }

    update(sid, { sessionUpdate: "plan", entries: [{ content: "Inspect code", status: "completed" }] });
    update(sid, { sessionUpdate: "agent_message_chunk", messageId: "m-ok", content: { type: "text", text: `mode=${currentMode} model=${currentModel} thinking=${currentThinking}` } });
    cumulativeCost += 0.005;
    update(sid, { sessionUpdate: "usage_update", size: 200000, used: 800, cost: { amount: cumulativeCost, currency: "USD" } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 10 } } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method " + method } });
});
