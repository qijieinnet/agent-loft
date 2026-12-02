#!/usr/bin/env node
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const sid = "test-session";
const permissions = [
  { optionId: "yes", kind: "allow_once" },
  { optionId: "no", kind: "reject_once" },
];
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const reply = (id, result) => send({ id, result });
const update = (sessionUpdate, text) => send({ method: "session/update", params: {
  sessionId: sid, update: { sessionUpdate, content: { type: "text", text } },
} });
const notice = update => send({ method: "session/update", params: { sessionId: sid, update } });
const options = values => values.map(value => ({ value, name: value }));
let mode = "default", model = "large", effort = "low", questionCount = 0;
const configOptions = () => [
  { id: "mode", currentValue: mode, options: options(["default", "accept-edits", "auto", "plan"]) },
  { id: "model", currentValue: model, options: options(["large", "small"]) },
  ...(model === "large" ? [{ id: "thought_level", currentValue: effort, options: options(["low", "high"]) }] : []),
];
const usage = { inputTokens: 11, outputTokens: 7, cachedReadTokens: 5, cachedWriteTokens: 2, thoughtTokens: 3 };
let turn;
let forms = false;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (process.env.AGY_TEST_TRACE && ["session/new", "session/resume", "session/prompt", "session/cancel", "session/close"].includes(method)) {
    appendFileSync(process.env.AGY_TEST_TRACE, JSON.stringify([process.pid, method, params.sessionId, params.prompt?.[0]?.text]) + "\n");
  }
  switch (method) {
    case "initialize":
      forms = !!params.clientCapabilities?.elicitation?.form;
      reply(id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true }, sessionCapabilities: { additionalDirectories: {} } } });
      break;
    case "session/new":
    case "session/resume":
      notice({ sessionUpdate: "usage_update", used: 12, size: 100 });
      notice({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] });
      reply(id, { sessionId: sid, configOptions: configOptions() });
      break;
    case "session/set_config_option":
      if (params.configId === "mode") mode = params.value;
      if (params.configId === "model") model = params.value;
      if (params.configId === "thought_level") effort = params.value;
      reply(id, { configOptions: configOptions() });
      break;
    case "session/load":
      for (const n of [1, 2, 3]) {
        update("user_message_chunk", "question " + n);
        notice({ sessionUpdate: "tool_call", toolCallId: "q-" + n, title: "Run ask_question" });
        update("agent_message_chunk", "received");
      }
      reply(id, {});
      break;
    case "session/close":
      reply(id, {});
      break;
    case "session/prompt":
      if (params.prompt[0].text === "start steering") {
        turn = id;
        update("agent_thought_chunk", "ready for steering");
        break;
      }
      if (params.prompt[0].text === "supplement") {
        reply(turn, { stopReason: "end_turn" });
        update("agent_message_chunk", "steered result");
        reply(id, { stopReason: "end_turn", usage });
        turn = undefined;
        break;
      }
      turn = id;
      if (params.prompt[0].text.startsWith("read attachment")) {
        update("agent_message_chunk", JSON.stringify(params.prompt.find(block => block.type === "resource")?.resource));
        reply(id, { stopReason: "end_turn" });
        turn = undefined;
        break;
      }
      if (params.prompt[0].text === "draft plan") {
        notice({ sessionUpdate: "tool_call", toolCallId: "plan", name: "write_file", rawInput: {
          Path: "/brain/" + sid + "/implementation_plan.md", Content: "Add two numbers" } });
        notice({ sessionUpdate: "tool_call_update", toolCallId: "plan", status: "completed" });
        update("agent_message_chunk", "Please review.");
        reply(id, { stopReason: "end_turn" });
        turn = undefined;
        break;
      }
      update("agent_message_chunk", params.prompt[0].text === "mode:" ? mode : params.prompt[0].text);
      if (params.prompt[0].text === "question:") {
        if (!forms) throw new Error("Client did not advertise forms");
        send({ id: "form", method: "elicitation/create", params: { sessionId: sid, toolCallId: "q-" + (++questionCount), mode: "form", message: "水果", requestedSchema: {
          type: "object", properties: { q1: { type: "string", title: "选哪种水果？", oneOf: [{ const: "fruit-2", title: "梨" }] },
            q1_other: { type: "string", title: "其他" } },
        } } });
        break;
      }
      send({ id: "approval", method: "session/request_permission", params: {
        sessionId: sid, toolCall: { toolCallId: "1", title: "test" }, options: permissions,
      } });
      break;
    case "session/cancel":
      reply(turn, { stopReason: "cancelled" });
      update("agent_message_chunk", "late old output");
      turn = undefined;
      break;
    case undefined:
      if (id === "form" && turn !== undefined) {
        update("agent_message_chunk", JSON.stringify(result));
        reply(turn, { stopReason: "end_turn", usage });
        turn = undefined;
      }
      if (id === "approval" && turn !== undefined) {
        update("agent_message_chunk", result.outcome.optionId);
        reply(turn, { stopReason: "end_turn", usage });
        turn = undefined;
      }
      break;
    default:
      send({ id, error: { code: -32601, message: "unsupported" } });
  }
}
