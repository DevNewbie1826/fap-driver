// ForAgentProtocolConversation is adapted from ovis (https://github.com/ovis-sh/ovis, the conversation and process
// drivers in server/agent-tools/drivers/ @ 321f6e6), MIT License, Copyright (c) 2026 devswha. See THIRD_PARTY_NOTICES.md.
import type { Spec } from "../specs.ts";
import { launchEnv, spawnLines } from "../launch.ts";
import type { Outcome, Steering, TurnSink, Wire, WireContext } from "./wire.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const shown = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value) ?? "none";

interface PendingTurn {
  readonly id: string; readonly turnId: string; readonly sink: TurnSink;
  readonly ack: ReturnType<typeof Promise.withResolvers<boolean>>; readonly done: ReturnType<typeof Promise.withResolvers<Outcome>>;
  accepted: boolean; response: string;
}

/** One line channel to one agent process. The unnumbered output belongs to the oldest accepted turn. */
export class ForAgentProtocolConversation {
  private seq = 0;
  private readonly greeting = Promise.withResolvers<string | null>();
  readonly ready = this.greeting.promise;
  private phase: "hello" | "ready" | "closed" = "hello";
  private closedReason?: string;
  private readonly turns: PendingTurn[] = [];
  private readonly steers = new Map<string, (status: Steering) => void>();
  constructor(private readonly write: (line: string) => void) { this.send({ type: "hello", id: "h1", "for-agent-protocol": 1 }); }

  private send(frame: object): void {
    try { this.write(`${JSON.stringify(frame)}\n`); }
    catch (error) { this.exit(error instanceof Error ? error.message : "Agent input closed."); }
  }
  prompt(turnId: string, message: string, sink: TurnSink): Promise<Outcome> {
    if (this.phase !== "ready") return Promise.resolve({ status: "error", error: this.closedReason ?? "The agent is not ready." });
    const turn: PendingTurn = { id: `p${++this.seq}`, turnId, sink, ack: Promise.withResolvers<boolean>(), done: Promise.withResolvers<Outcome>(), accepted: false, response: "" };
    this.turns.push(turn);
    this.send({ type: "prompt", id: turn.id, turn_id: turnId, message });
    return turn.done.promise;
  }
  steer(message: string): Promise<Steering> {
    if (!this.turns[0]?.accepted) return Promise.resolve("not_applied");
    const id = `s${++this.seq}`, reply = Promise.withResolvers<Steering>();
    this.steers.set(id, reply.resolve);
    this.send({ type: "steer", id, message });
    return reply.promise;
  }
  abort(): void { if (this.turns[0]?.accepted) this.send({ type: "abort" }); }
  line(line: string): void {
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return; }
    if (!isRecord(raw) || this.phase === "closed") return;
    if (this.phase === "hello") {
      if (raw.type === "ready" && raw.id === "h1") { this.phase = "ready"; this.greeting.resolve(null); }
      return;
    }
    if (raw.type === "ack") {
      if (typeof raw.id !== "string") return;
      const steer = this.steers.get(raw.id);
      if (steer) { this.steers.delete(raw.id); steer(raw.status === "applied" ? "applied" : "not_applied"); return; }
      const turn = this.turns.find(t => t.id === raw.id && !t.accepted);
      if (!turn) return;
      turn.sink.delivered();
      if (raw.status === "active" || raw.status === "queued") { turn.accepted = true; turn.ack.resolve(true); return; }
      this.turns.splice(this.turns.indexOf(turn), 1);
      turn.done.resolve({ status: "error", error: typeof raw.reason === "string" ? raw.reason : `the agent answered the prompt with status ${shown(raw.status)}` });
      return;
    }
    const turn = this.turns[0];
    if (!turn) return;
    // Late frames are dropped, never carried into the next turn (spec: events.mdx "Rules of the stream").
    if (typeof raw.turn_id === "string" && raw.turn_id !== turn.turnId) return;
    if (!turn.accepted && raw.type !== "session") return;
    const sink = turn.sink;
    switch (raw.type) {
      case "turn_ended": {
        const status = raw.status === "success" || raw.status === "error" || raw.status === "interrupted" || raw.status === "canceled" ? raw.status : "error";
        const error = typeof raw.error === "string" ? raw.error : status === "error" && raw.status !== "error" ? `the agent ended the turn with status ${shown(raw.status)}` : undefined;
        this.turns.shift();
        this.endSteers();
        turn.done.resolve({ status, response: typeof raw.response === "string" ? raw.response : turn.response, ...(error !== undefined && { error }) });
        return;
      }
      case "assistant": if (typeof raw.text === "string") { turn.response += raw.text; sink.text(raw.text); } return;
      case "thinking": if (typeof raw.text === "string") sink.thinking(raw.text); return;
      case "notice": if (typeof raw.text === "string") sink.notice(raw.text); return;
      case "tool_start": sink.toolStart(typeof raw.id === "string" ? raw.id : "", typeof raw.name === "string" ? raw.name : "tool", raw.input); return;
      case "tool_end": sink.toolEnd(typeof raw.id === "string" ? raw.id : "", typeof raw.output === "string" ? raw.output : "", raw.failed === true); return;
      case "session": if (typeof raw.id === "string" && raw.id !== "") sink.session(raw.id, typeof raw.file === "string" ? raw.file : undefined); return;
      case "usage": {
        const n = (k: string): number => typeof raw[k] === "number" && Number.isFinite(raw[k]) && (raw[k] as number) >= 0 ? raw[k] as number : 0;
        sink.usage({ input_tokens: n("input_tokens"), output_tokens: n("output_tokens"), cache_read_tokens: n("cache_read_tokens"), thinking_tokens: n("thinking_tokens") },
          typeof raw.cost_usd === "number" ? raw.cost_usd : undefined);
        return;
      }
    }
  }
  private endSteers(): void {
    for (const steer of this.steers.values()) steer("uncertain");
    this.steers.clear();
  }
  exit(reason: string): void {
    this.closedReason ??= reason;
    this.phase = "closed";
    this.greeting.resolve(reason);
    this.endSteers();
    for (const turn of this.turns.splice(0)) turn.done.resolve({ status: "error", error: reason, response: turn.response });
  }
}

export async function startForAgentProtocol(spec: Spec, ctx: WireContext, interrupted: AbortSignal): Promise<Wire> {
  const env = launchEnv(spec, {
    FOR_AGENT_PROTOCOL_VERSION: "1", FOR_AGENT_PROTOCOL_THREAD: ctx.thread, FOR_AGENT_PROTOCOL_MODEL: ctx.model, FOR_AGENT_PROTOCOL_PRESET: ctx.preset,
    ...(ctx.reasoning !== undefined && { FOR_AGENT_PROTOCOL_REASONING: ctx.reasoning }),
    ...(ctx.session_id !== undefined && { FOR_AGENT_PROTOCOL_SESSION: ctx.session_id }),
    ...(ctx.session_file !== undefined && { FOR_AGENT_PROTOCOL_SESSION_FILE: ctx.session_file }),
  });
  let conversation!: ForAgentProtocolConversation;
  const proc = spawnLines(spec.argv, ctx.cwd, env, line => conversation.line(line),
    (code, stderr) => conversation.exit(`the harness exited with code ${code} before the turn settled${stderr ? `: ${stderr}` : ""}`));
  conversation = new ForAgentProtocolConversation(line => proc.write(line));
  const stopped = new Promise<string>(resolve => interrupted.addEventListener("abort", () => resolve("interrupted"), { once: true }));
  const failed = await Promise.race([conversation.ready, stopped, Bun.sleep(30_000).then(() => "The agent did not answer hello within 30 s.")]);
  if (failed !== null) { await proc.stop(); throw new Error(failed); }
  return {
    turn: (turnId, message, sink) => conversation.prompt(turnId, message, sink),
    abort: () => conversation.abort(),
    steer: message => conversation.steer(message),
    stop: () => proc.stop(),
  };
}
