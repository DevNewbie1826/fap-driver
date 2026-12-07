#!/usr/bin/env bun
// A stand-in ACP v1 agent. Its behaviour is chosen by the prompt text, so tests need no timing.
import { signal } from "./signal.ts";
type Json = Record<string, any>;
const send = (m: Json) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
let nextId = 1000, sessions = 0, mode = "default", loading: unknown;
const waiting = new Map<number, (result: Json) => void>();
const config = new Map<string, string>();
let cancel: (() => void) | undefined;
const ask = (method: string, params: Json) => new Promise<Json>(resolve => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }); });
const say = (sessionId: string, text: string) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

async function prompt(id: number, p: Json) {
  const text: string = p.prompt[0].text, sid = p.sessionId;
  if (text === "block") {
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "w", title: "wait", kind: "other", status: "in_progress" } } });
    await new Promise<void>(r => { cancel = r; });
    return send({ id, result: { stopReason: "cancelled" } });
  }
  if (text === "tool") {
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Run ls", kind: "execute", status: "pending", rawInput: { command: "ls" } } } });
    const answer = await ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "c1", title: "Run ls", kind: "execute" },
      options: [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "once", name: "Once", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }] });
    const picked = answer.result?.outcome?.optionId ?? answer.result?.outcome?.outcome;
    const ok = picked === "once" || picked === "always";
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: ok ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: ok ? "ran" : "denied" } }] } } });
    say(sid, `picked:${picked}`);
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (text.startsWith("read ")) {
    const r = await ask("fs/read_text_file", { sessionId: sid, path: text.slice(5) });
    say(sid, r.error ? `error:${r.error.code}` : `content:${r.result.content}`);
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (text === "withdraw") {
    const asked = ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "c2", title: "Delete", kind: "delete" },
      options: [{ optionId: "once", name: "Once", kind: "allow_once" }] });
    send({ method: "$/cancel_request", params: { requestId: nextId - 1 } });
    const reply = await asked;
    say(sid, `withdrawn:${reply.error?.code ?? "answered"}`);
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (text === "mode") { say(sid, `mode:${mode}`); return send({ id, result: { stopReason: "end_turn" } }); }
  if (text === "thought") { say(sid, `thought:${config.get("thought") ?? "none"}`); return send({ id, result: { stopReason: "end_turn" } }); }
  if (text === "refuse" || text.endsWith("\n\nrefuse")) return send({ id, result: { stopReason: "refusal" } });
  if (text === "die" || text.endsWith("\n\ndie")) process.exit(1);
  if (text.endsWith("\n\nstream-die")) { say(sid, "partial"); process.exit(1); }
  if (text.endsWith("\n\nplan-die")) {
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "plan", entries: [{ content: "read SKILL.md", priority: "high", status: "pending" }] } } });
    process.exit(1);
  }
  if (text.endsWith("\n\nmeta-die")) {
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 0, size: 1000 } } });
    process.exit(1);
  }
  say(sid, `session:${sid} said:${text}`);
  send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } } });
}

for await (const line of console) {
  if (!line.trim()) continue;
  const m = JSON.parse(line) as Json;
  if (m.method === undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); continue; }
  switch (m.method) {
    case "initialize":
      send({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake-acp", version: "0.0.1" }, authMethods: [],
        agentCapabilities: { loadSession: true, promptCapabilities: {}, sessionCapabilities: { close: {} } } } });
      break;
    case "session/new":
      if (process.env.FAKE_SLOW_LOAD && loading !== undefined) await signal(process.env.FAKE_SLOW_LOAD, "new after cancel");
      send({ id: m.id, result: { sessionId: `s-${++sessions}`, modes: { currentModeId: mode, availableModes: [{ id: "default" }, { id: "plan" }] },
        configOptions: [{ id: "thought", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }] } }); break;
    case "session/load":
      say(m.params.sessionId, "replayed history");
      // FAKE_SLOW_LOAD (a signal socket): the load never ends on its own; it signals that it started and waits to be withdrawn.
      if (process.env.FAKE_SLOW_LOAD) { loading = m.id; await signal(process.env.FAKE_SLOW_LOAD, "loading"); break; }
      send({ id: m.id, result: {} });
      break;
    case "$/cancel_request":
      if (m.params.requestId === loading) {
        send({ id: loading, error: { code: -32800, message: "cancelled" } });
        await signal(process.env.FAKE_SLOW_LOAD!, "cancelled");
      }
      break;
    case "session/set_mode": mode = m.params.modeId; send({ id: m.id, result: {} }); break;
    case "session/set_config_option": config.set(m.params.configId, m.params.value); send({ id: m.id, result: { configOptions: [] } }); break;
    case "session/prompt": void prompt(m.id, m.params); break;
    case "session/cancel": cancel?.(); break;
    case "session/close": send({ id: m.id, result: {} }); break;
    default: if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "Method not found" } });
  }
}
export {};
