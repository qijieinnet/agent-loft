#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const sid = "trae-session";
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
const reply = (id, result) => send({ id, result });
const notice = update => send({ method: "session/update", params: { sessionId: sid, update } });
let prompt, model = "large", effort = "high";
function configOptions() {
  return [{ id: "collaboration_mode", currentValue: "default" },
    { id: "model", currentValue: model, options: ["large", "small"].map(value => ({ value })) },
    ...(model === "large" ? [{ id: "reasoning_effort", currentValue: effort, options: ["low", "high"].map(value => ({ value })) }] : [])];
}
const pending = new Map();
const requestApproval = id => send({ id, method: "session/request_permission", params: {
  sessionId: sid, toolCall: { toolCallId: id, title: id, rawInput: { itemId: id } },
  options: [{ kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }],
} });
function finish(text) {
  notice({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  reply(prompt, { stopReason: "end_turn", usage: { totalTokens: 19132, inputTokens: 19130, outputTokens: 2, cachedReadTokens: 14336 } });
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") {
    reply(id, { protocolVersion: 1 });
  } else if (method === "session/new" || method === "session/resume") {
    appendFileSync(new URL("./calls.jsonl", import.meta.url), JSON.stringify({ method, args: process.argv.slice(2), params }) + "\n");
    reply(id, { sessionId: sid, configOptions: configOptions() });
  } else if (method === "session/list") {
    reply(id, { sessions: params.cwd ? [] : [{ sessionId: sid, cwd: "/original" }] });
  } else if (method === "session/set_config_option") {
    if (params.configId === "model") model = params.value;
    if (params.configId === "reasoning_effort") effort = params.value;
    reply(id, { configOptions: configOptions() });
  } else if (method === "session/prompt") {
    prompt = id;
    if (params.prompt[0].text === "parallel") {
      for (const key of ["first", "second"]) { pending.set(key, undefined); requestApproval(key); }
      continue;
    }
    if (params.prompt[0].text === "context") {
      finish(params.prompt.slice(1).map(p => p.text).join("\n"));
      continue;
    }
    notice({ sessionUpdate: "tool_call", toolCallId: "edit-1", kind: "edit", title: "Editing files", status: "pending",
      content: [{ type: "diff", path: "sample.txt", oldText: "", newText: "sample" }] });
    requestApproval("edit-1");
  } else if (pending.has(id)) {
    pending.set(id, result.outcome.optionId);
    if ([...pending.values()].every(Boolean)) finish([...pending.values()].join(","));
  } else if (id === "edit-1") {
    finish(result.outcome.optionId || result.outcome.outcome);
  } else if (method === "session/cancel") {
    reply(prompt, { stopReason: "cancelled" });
  }
}
