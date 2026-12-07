// The ACP wire, version 1: the host acts as the agent's ACP client (spec: protocol/acp-wire.mdx).
// One driver for every ACP agent: nothing here branches on which agent it talks to.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import type { Spec } from "../specs.ts";
import { launchEnv, spawnLines, type LineProcess } from "../launch.ts";
import { presetAllows, WireError, type ApprovalKind, type Outcome, type TurnSink, type Wire, type WireContext } from "./wire.ts";

type Json = Record<string, any>;
class RpcError extends Error { constructor(readonly code: number, message: string) { super(message); } }
/** The host's own code for a request the agent never answered because its process exited. */
const AGENT_EXITED = -32099;
/** Updates an agent may send about its session at any time; every other update during a turn answers the prompt. */
const SESSION_METADATA = new Set(["available_commands_update", "current_mode_update", "config_option_update", "session_info_update", "usage_update"]);

/** JSON-RPC 2.0 over the agent's stdin and stdout, one object per line. */
class Rpc {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly proc: LineProcess;
  private closed?: string;
  private readonly incoming = new Map<unknown, AbortController>();
  constructor(argv: string[], cwd: string, env: Record<string, string>,
    private readonly onRequest: (method: string, params: Json, withdrawn: AbortSignal) => Promise<unknown>,
    private readonly onNotify: (method: string, params: Json) => void) {
    this.proc = spawnLines(argv, cwd, env, line => this.line(line), (code, stderr) => {
      this.closed = `the agent exited with code ${code}${stderr ? `: ${stderr}` : ""}`;
      for (const p of this.pending.values()) p.reject(new RpcError(AGENT_EXITED, this.closed));
      this.pending.clear();
    });
  }
  request(method: string, params: Json): Promise<any> {
    if (this.closed) return Promise.reject(new RpcError(AGENT_EXITED, this.closed));
    const id = ++this.nextId;
    const reply = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.send({ jsonrpc: "2.0", id, method, params });
    return reply;
  }
  notify(method: string, params: Json): void { if (!this.closed) this.send({ jsonrpc: "2.0", method, params }); }
  /** Withdraws every request of the host's still waiting for its reply (spec: acp-wire.mdx, Cancel). */
  withdrawAll(reason: string): void {
    for (const [id, p] of this.pending) {
      this.notify("$/cancel_request", { requestId: id });
      p.reject(new RpcError(-32800, reason));
    }
    this.pending.clear();
  }
  stop(): Promise<void> { return this.proc.stop(); }
  private send(message: Json): void {
    try { this.proc.write(`${JSON.stringify(message)}\n`); } catch { /* the exit handler reports it */ }
  }
  private line(line: string): void {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { return; }
    if (typeof msg !== "object" || msg === null) return;
    if (msg.method === undefined && typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new RpcError(msg.error.code ?? -32603, msg.error.message ?? "error"));
      else p.resolve(msg.result ?? null);
      return;
    }
    if (typeof msg.method !== "string") return;
    const params = (msg.params ?? {}) as Json;
    if (msg.id === undefined || msg.id === null) {
      // The agent withdrew a request it made of the host: it is answered -32800 at once (spec: acp-wire.mdx, Cancel).
      if (msg.method === "$/cancel_request") {
        const withdrawn = this.incoming.get(params.requestId);
        if (withdrawn) {
          this.incoming.delete(params.requestId);
          withdrawn.abort();
          this.send({ jsonrpc: "2.0", id: params.requestId, error: { code: -32800, message: "Request cancelled" } });
        }
        return;
      }
      this.onNotify(msg.method, params);
      return;
    }
    const withdrawn = new AbortController();
    this.incoming.set(msg.id, withdrawn);
    const reply = (body: Json) => { if (this.incoming.delete(msg.id)) this.send({ jsonrpc: "2.0", id: msg.id, ...body }); };
    this.onRequest(msg.method, params, withdrawn.signal).then(
      result => reply({ result: result ?? null }),
      (error: unknown) => reply({ error: error instanceof RpcError
        ? { code: error.code, message: error.message } : { code: -32603, message: (error as Error).message } }));
  }
}

const initializeParams = (fsRead: boolean, fsWrite: boolean) => ({
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: fsRead, writeTextFile: fsWrite }, terminal: false },
  clientInfo: { name: "for-agent-protocol-driver", version: "0.1.0" },
});

/** Asks the agent's `initialize` without opening a session (spec: acp-wire.mdx, The probe). */
export async function probeAcp(spec: Spec, cwd: string): Promise<Json> {
  const rpc = new Rpc(spec.argv, cwd, launchEnv(spec, {}), async () => { throw new RpcError(-32601, "Method not found"); }, () => {});
  try {
    return await Promise.race([rpc.request("initialize", initializeParams(spec.acp?.fs !== false, false)),
      Bun.sleep(20_000).then(() => { throw new Error("initialize got no answer within 20 s"); })]);
  } finally { await rpc.stop(); }
}

/** The For Agent Protocol capabilities an `initialize` answer grants (spec: acp-wire.mdx, What the host reads from the agent). */
export function granted(init: Json): { resume: boolean; close: boolean } {
  const caps = init.agentCapabilities ?? {};
  return { resume: caps.loadSession === true || caps.sessionCapabilities?.resume != null, close: caps.sessionCapabilities?.close != null };
}

const approvalKind = (toolKind: unknown): ApprovalKind =>
  toolKind === "edit" || toolKind === "delete" || toolKind === "move" ? "file_change" : toolKind === "execute" ? "command" : "permission";
const insideRoot = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
/** Files that steer execution or approval need full-access to write (spec: acp-wire.mdx, Files). */
const CONTROL = new Set([".git", ".claude", ".codex", ".opencode", ".gemini", ".agents", ".mcp.json", "opencode.json", "opencode.jsonc"]);
const controlsExecution = (root: string, path: string): boolean => relative(root, path).split(sep).some(part => CONTROL.has(part));
const contentText = (content: unknown): string => {
  const parts = Array.isArray(content) ? content : content ? [content] : [];
  return parts.map((c: Json) => c?.type === "text" ? c.text : c?.content?.type === "text" ? c.content.text : c?.type === "diff" ? `diff ${c.path}` : "").filter(Boolean).join("\n");
};
const optionValues = (options: unknown): string[] =>
  (Array.isArray(options) ? options : []).flatMap((o: Json) => Array.isArray(o.options) ? optionValues(o.options) : [String(o.value)]);

export async function startAcp(spec: Spec, ctx: WireContext, interrupted: AbortSignal): Promise<Wire> {
  const presetMap = spec.acp?.presets?.[ctx.preset] ?? {};
  const fsRead = spec.acp?.fs !== false, fsWrite = presetAllows(ctx.preset, "file_change");
  const root = realpathSync(ctx.cwd);
  const skillRoots = (ctx.skills ?? []).flatMap(p => { try { return [realpathSync(p)]; } catch { return []; } });
  let sink: TurnSink | undefined;
  let loading = false;
  const started = new Set<string>();

  const onUpdate = (params: Json): void => {
    const u = params.update ?? {};
    if (loading || !sink) return;
    if (!SESSION_METADATA.has(u.sessionUpdate)) sink.delivered();
    switch (u.sessionUpdate) {
      case "agent_message_chunk": if (u.content?.type === "text") sink.text(u.content.text); return;
      case "agent_thought_chunk": if (u.content?.type === "text") sink.thinking(u.content.text); return;
      case "tool_call":
      case "tool_call_update": {
        const id = String(u.toolCallId ?? "");
        if (!started.has(id)) { started.add(id); sink.toolStart(id, u.title ?? u.kind ?? "tool", u.rawInput ?? u.content ?? null); }
        if (u.status === "completed" || u.status === "failed")
          sink.toolEnd(id, contentText(u.content) || (u.rawOutput === undefined ? "" : JSON.stringify(u.rawOutput)), u.status === "failed");
        return;
      }
    }
  };
  const refuse = (message: string): never => { sink?.notice(message); throw new RpcError(-32602, message); };
  const onRequest = async (method: string, params: Json, withdrawn: AbortSignal): Promise<unknown> => {
    switch (method) {
      case "session/request_permission": {
        const call = params.toolCall ?? {};
        if (!sink) return { outcome: { outcome: "cancelled" } };
        const answer = await sink.permission({
          title: String(call.title ?? call.kind ?? "permission"), approval_kind: approvalKind(call.kind),
          options: (params.options ?? []).map((o: Json) => ({ option_id: String(o.optionId), name: String(o.name ?? o.optionId), option_kind: String(o.kind ?? "") })),
          subject: { type: "tool_call", tool_call_id: call.toolCallId, kind: call.kind },
        }, withdrawn);
        return "option_id" in answer ? { outcome: { outcome: "selected", optionId: answer.option_id } } : { outcome: { outcome: "cancelled" } };
      }
      case "fs/read_text_file": {
        if (!fsRead) throw new RpcError(-32601, "Method not found");
        let path: string;
        try { path = realpathSync(String(params.path)); } catch { throw new RpcError(-32002, `Resource not found: ${params.path}`); }
        if (!insideRoot(root, path) && !skillRoots.some(s => insideRoot(s, path))) refuse(`Refused a read outside the thread's folder: ${params.path}`);
        if (!statSync(path).isFile()) refuse(`Refused a read of something that is not a regular file: ${params.path}`);
        let lines = readFileSync(path, "utf8").split("\n");
        if (typeof params.line === "number") lines = lines.slice(Math.max(0, params.line - 1));
        if (typeof params.limit === "number") lines = lines.slice(0, params.limit);
        return { content: lines.join("\n") };
      }
      case "fs/write_text_file": {
        if (!fsWrite) throw new RpcError(-32601, "Method not found");
        const target = String(params.path);
        if (!isAbsolute(target)) refuse(`Refused a write to a relative path: ${target}`);
        let existing = dirname(target), missing = "";
        while (!existsSync(existing)) { missing = `${basename(existing)}${sep}${missing}`; existing = dirname(existing); }
        let path = `${realpathSync(existing)}${sep}${missing}${basename(target)}`;
        try { path = realpathSync(path); } catch { /* a new file */ }
        if (!insideRoot(root, path)) refuse(`Refused a write outside the thread's folder: ${target}`);
        if (controlsExecution(root, path) && ctx.preset !== "full-access") refuse(`Refused a write to a file that controls execution or approval under ${ctx.preset}: ${target}`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, String(params.content ?? ""));
        return null;
      }
      default: throw new RpcError(-32601, "Method not found");
    }
  };

  const rpc = new Rpc([...spec.argv, ...(presetMap.args ?? [])], ctx.cwd, launchEnv(spec, {}), onRequest,
    (method, params) => { if (method === "session/update") onUpdate(params); });
  // An interrupt while the session opens withdraws the host's request in flight, such as a long session/load.
  const withdraw = () => rpc.withdrawAll("The turn was interrupted while the session opened.");
  interrupted.addEventListener("abort", withdraw, { once: true });
  const fail = async (error: unknown): Promise<never> => {
    await rpc.stop();
    if (interrupted.aborted) throw new WireError("The turn was interrupted while the session opened.", "interrupted");
    if (error instanceof RpcError && error.code === -32000)
      throw new WireError(`The agent needs a sign-in: ${error.message}`, "auth_required", "Sign the agent in on this machine with its own login command, then send again.");
    throw error instanceof WireError ? error : new WireError((error as Error).message);
  };

  let init: Json, opened: Json, sessionId: string, notice: string | undefined;
  try {
    init = await rpc.request("initialize", initializeParams(fsRead, fsWrite));
    if (init.protocolVersion !== 1) throw new WireError(`The agent answered ACP version ${init.protocolVersion}, and this thread speaks version 1.`, "acp_version_changed");
    const caps = init.agentCapabilities ?? {};
    const open = { cwd: root, mcpServers: [] };
    opened = {};
    if (ctx.session_id && (caps.sessionCapabilities?.resume != null || caps.loadSession === true)) {
      const viaResume = caps.sessionCapabilities?.resume != null;
      loading = !viaResume;
      try { opened = await rpc.request(viaResume ? "session/resume" : "session/load", { sessionId: ctx.session_id, ...open }) ?? {}; sessionId = ctx.session_id; }
      catch (error) {
        if (interrupted.aborted) throw error;
        notice = `Could not continue session ${ctx.session_id} (${(error as Error).message}); a new session was opened.`; }
      finally { loading = false; }
    }
    if (sessionId! === undefined) {
      opened = await rpc.request("session/new", open);
      sessionId = String(opened.sessionId);
    }
    if (presetMap.mode !== undefined) {
      const modes: string[] = (opened.modes?.availableModes ?? []).map((m: Json) => String(m.id));
      if (modes.length > 0 && !modes.includes(presetMap.mode))
        throw new WireError(`The agent does not offer mode ${presetMap.mode}, which preset ${ctx.preset} maps to. It offers: ${modes.join(", ")}.`, "mode_not_found",
          "Update the agent's ACP adapter to the version the spec file targets, or pick another preset.");
      await rpc.request("session/set_mode", { sessionId, modeId: presetMap.mode });
    }
    for (const [configId, value] of Object.entries(presetMap.config ?? {})) await rpc.request("session/set_config_option", { sessionId, configId, value });
    const options: Json[] = Array.isArray(opened.configOptions) ? opened.configOptions : [];
    if (ctx.model !== "default") {
      const modelOption = options.find(o => o.category === "model");
      const listed = modelOption ? optionValues(modelOption.options) : (opened.models?.availableModels ?? []).map((m: Json) => String(m.modelId));
      if (!listed.includes(ctx.model)) throw new WireError(`The agent does not list model ${ctx.model}. It takes: ${listed.join(", ") || "no model choice"}.`, "model_not_found");
      if (modelOption) await rpc.request("session/set_config_option", { sessionId, configId: modelOption.id, value: ctx.model });
      else await rpc.request("session/set_model", { sessionId, modelId: ctx.model });
    }
    const thought = options.find(o => o.category === "thought_level");
    if (ctx.reasoning !== undefined && thought) await rpc.request("session/set_config_option", { sessionId, configId: thought.id, value: ctx.reasoning });
    if (interrupted.aborted) throw new WireError("interrupted", "interrupted");
  } catch (error) { return fail(error); }
  interrupted.removeEventListener("abort", withdraw);

  const mapStop: Record<string, Outcome["status"]> = { end_turn: "success", cancelled: "interrupted" };
  return {
    session: sessionId,
    notice,
    async turn(_turnId, message, turnSink) {
      sink = turnSink;
      started.clear();
      try {
        const reply: Json = await rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: message }] });
        turnSink.delivered();
        const stop = String(reply?.stopReason ?? "");
        const u = reply?.usage;
        if (u) turnSink.usage({ input_tokens: u.inputTokens ?? 0, output_tokens: u.outputTokens ?? 0, thinking_tokens: u.thoughtTokens ?? 0, cache_read_tokens: u.cachedReadTokens ?? 0 });
        const status = mapStop[stop] ?? "error";
        return { status, harness_status: stop, ...(status === "error" && { error: `the agent stopped with ${stop || "no stop reason"}` }) };
      } catch (error) {
        if (error instanceof RpcError && error.code !== AGENT_EXITED) {
          turnSink.delivered();
          if (error.code === -32000)
            return { status: "error", error: `The agent needs a sign-in: ${error.message}`, error_kind: "auth_required", next_action: "Sign the agent in on this machine with its own login command, then send again." };
        }
        return { status: "error", error: (error as Error).message };
      } finally { sink = undefined; }
    },
    abort() { rpc.notify("session/cancel", { sessionId }); },
    async steer() { return "not_applied"; },
    async stop() {
      if (granted(init).close) await Promise.race([rpc.request("session/close", { sessionId }).catch(() => null), Bun.sleep(3000)]);
      await rpc.stop();
    },
  };
}
