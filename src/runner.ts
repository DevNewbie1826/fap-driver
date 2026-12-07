// The runner: one background process per thread. It takes queued turns in order, keeps one agent process
// while turns keep coming, and exits when the queue is empty (spec: overview.mdx, Lifecycles).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadSpecs } from "./specs.ts";
import {
  addTurn, appendEvent, now, readThread, readTurn, runnerHolder, runnerLockPath, threadDir, tryLock, turnIds, withThreadLock,
  writeJson, writeThread, writeTurn, resultPath, type TurnRecord, type TurnResult, type Usage,
} from "./state.ts";
import { startAcp } from "./wire/acp.ts";
import { startForAgentProtocol } from "./wire/for-agent-protocol.ts";
import { presetAllows, WireError, type Outcome, type PermissionAnswer, type PermissionAsk, type PermissionOption, type TurnSink, type Wire } from "./wire/wire.ts";

export const socketPath = (id: string): string =>
  join(tmpdir(), `for-agent-protocol-driver-${createHash("sha256").update(threadDir(id)).digest("hex").slice(0, 16)}.sock`);

export function skillsPrefixed(skills: string[] | undefined, first: boolean, message: string): string {
  if (!first || !skills?.length) return message;
  const list = skills.map(path => `- ${path}`).join("\n");
  return `Before you start, read these skill files and follow them (for a folder, read its SKILL.md and the files it points to):\n${list}\n\n${message}`;
}

/** One JSON request to the thread's runner, one JSON reply. Null when no runner holds the thread;
 * `{ timed_out: true }` when one does but did not reply within `waitMs`, so it may still act on the request. */
export async function control(id: string, request: Record<string, unknown>, waitMs = 15_000): Promise<Record<string, any> | null> {
  const holder = runnerHolder(id);
  if (!holder?.sock) return null;
  const reply = Promise.withResolvers<Record<string, any> | null>();
  let buffer = "";
  try {
    await Bun.connect({
      unix: String(holder.sock),
      socket: {
        open(s) { s.write(`${JSON.stringify(request)}\n`); },
        data(s, chunk) {
          buffer += chunk.toString();
          if (buffer.includes("\n")) { reply.resolve(JSON.parse(buffer.slice(0, buffer.indexOf("\n")))); s.end(); }
        },
        close() { reply.resolve(null); },
        error() { reply.resolve(null); },
      },
    });
  } catch { return null; }
  return Promise.race([reply.promise, Bun.sleep(waitMs).then(() => ({ timed_out: true }))]);
}

/** Chooses the preset's answer among the agent's options: allow picks the first allow_once, never allow_always;
 * decline picks reject_once, then any reject, then cancels (spec: acp-wire.mdx, Permissions). */
function presetAnswer(options: PermissionOption[], allow: boolean): PermissionAnswer {
  const pick = allow ? options.find(o => o.option_kind === "allow_once")
    : options.find(o => o.option_kind === "reject_once") ?? options.find(o => o.option_kind.startsWith("reject"));
  if (pick) return { option_id: pick.option_id };
  return allow ? presetAnswer(options, false) : { cancelled: true };
}

interface Pending { ask: PermissionAsk; settle: (answer: PermissionAnswer, outcome: string, actor: string) => void }

class TurnLog implements TurnSink {
  private buffer = "";
  response = "";
  failures = 0;
  reached = false;
  usageTotals?: Usage;
  cost?: number;
  private readonly names = new Map<string, string>();
  private requestSeq = 0;
  constructor(private readonly id: string, private readonly turnId: string, private readonly pending: Map<string, Pending>) {}
  private event(kind: string, fields: Record<string, unknown> = {}): void { appendEvent(this.id, { turn_id: this.turnId, kind, ...fields }); }
  flush(): void { if (this.buffer) { this.event("assistant", { text: this.buffer }); this.buffer = ""; } }
  text(chunk: string): void { this.buffer += chunk; this.response += chunk; }
  thinking(text: string): void { this.event("thinking", { text }); }
  notice(text: string): void { this.event("notice", { text }); }
  delivered(): void { this.reached = true; }
  toolStart(id: string, name: string, input: unknown): void {
    this.flush();
    this.names.set(id, name);
    this.event("tool", { tool_call_id: id, name, content: JSON.stringify(input ?? null) });
  }
  toolEnd(id: string, output: string, failed: boolean): void {
    if (failed) this.failures++;
    this.event("tool", { tool_call_id: id, name: this.names.get(id) ?? "tool", content: output, ...(failed && { failed: true }) });
  }
  usage(u: Partial<Usage>, cost_usd?: number): void {
    const t = { input_tokens: u.input_tokens ?? 0, output_tokens: u.output_tokens ?? 0, thinking_tokens: u.thinking_tokens ?? 0, cache_read_tokens: u.cache_read_tokens ?? 0 };
    this.usageTotals = { ...t, total_tokens: t.input_tokens + t.output_tokens + t.thinking_tokens + t.cache_read_tokens };
    if (cost_usd !== undefined) this.cost = cost_usd;
    this.event("usage", { ...this.usageTotals, ...(cost_usd !== undefined && { cost_usd }) });
  }
  session(sessionId: string, file?: string): void {
    void withThreadLock(this.id, () => {
      const t = readThread(this.id);
      t.session_id = sessionId;
      if (file !== undefined) t.session_file = file; else delete t.session_file;
      writeThread(t);
    });
  }
  permission(ask: PermissionAsk, withdrawn?: AbortSignal): Promise<PermissionAnswer> {
    const thread = readThread(this.id);
    const request_id = `r${String(++this.requestSeq).padStart(3, "0")}-${this.turnId}`;
    const fallback = presetAnswer(ask.options, presetAllows(thread.permission_preset, ask.approval_kind));
    const setting = thread.requests;
    const window = setting === "preset" ? 0 : setting === "wait" ? null : setting.answer_ms;
    this.event("request", { v: 2, request_id, request_kind: "permission", approval_kind: ask.approval_kind, title: ask.title,
      ...(ask.subject && { subject: ask.subject }), options: ask.options, blocking: true,
      ...(window !== null && { deadline: new Date(Date.now() + window).toISOString(), fallback: { actor: "preset", preset: thread.permission_preset, answer: fallback } }) });
    const resolved = (answer: PermissionAnswer, outcome: string, actor: string) =>
      this.event("request_resolved", { v: 2, request_id, outcome, answer, by: { actor } });
    if (window === 0) { resolved(fallback, "auto", "preset"); return Promise.resolve(fallback); }
    const done = Promise.withResolvers<PermissionAnswer>();
    const timer = window === null ? undefined : setTimeout(() => entry.settle(fallback, "timed_out", "preset"), window);
    const entry: Pending = {
      ask,
      settle: (answer, outcome, actor) => {
        if (!this.pending.delete(request_id)) return;
        clearTimeout(timer);
        resolved(answer, outcome, actor);
        done.resolve(answer);
      },
    };
    this.pending.set(request_id, entry);
    withdrawn?.addEventListener("abort", () => entry.settle({ cancelled: true }, "cancelled", "agent"), { once: true });
    return done.promise;
  }
}

export async function runRunner(id: string): Promise<void> {
  const sock = socketPath(id);
  if (runnerHolder(id)?.pid !== process.pid && !tryLock(runnerLockPath(id), { sock })) return;
  let current: { turnId: string; wire?: Wire; stop: AbortController } | undefined;
  const pending = new Map<string, Pending>();
  const cancelPending = () => { for (const p of [...pending.values()]) p.settle({ cancelled: true }, "cancelled", "agent"); };

  const handle = async (req: Record<string, any>): Promise<Record<string, unknown>> => {
    switch (req.op) {
      case "interrupt":
        if (!current || (req.turn_id && req.turn_id !== current.turnId)) return { interrupted: false };
        current.stop.abort();
        cancelPending();
        current.wire?.abort();
        return { interrupted: true, turn_id: current.turnId };
      case "steer": {
        // The runner alone decides where a steer ends up and writes its receipt, so a caller that stopped
        // waiting (a `pending` answer) never queues the message a second time (spec: steering.mdx).
        const turnId = current?.turnId;
        const status = current?.wire ? await current.wire.steer(String(req.message)) : "not_applied";
        let settled: Record<string, unknown>;
        if (status === "not_applied") {
          // A thread closed while the steer waited takes no follow-up: the steer fails instead.
          const turn = await withThreadLock(id, () => readThread(id).archived ? null : addTurn(id, String(req.message), req.summary));
          settled = turn ? { thread: id, turn_id: turn.turn_id, delivery: "follow_up" }
            : { thread: id, delivery: "steer", status: "failed", reason: "The thread was closed before the steer could be queued." };
        } else {
          if (status === "applied") appendEvent(id, { turn_id: turnId, kind: "steered", steer_id: String(req.steer_id) });
          settled = { thread: id, turn_id: turnId, delivery: status === "applied" ? "steer" : "uncertain" };
        }
        mkdirSync(dirname(String(req.receipt_path)), { recursive: true });
        writeJson(String(req.receipt_path), settled);
        return settled;
      }
      case "pending":
        return { requests: [...pending.entries()].map(([request_id, p]) => ({ request_id, request_kind: "permission", title: p.ask.title, approval_kind: p.ask.approval_kind, options: p.ask.options })) };
      case "answer": {
        const p = pending.get(String(req.request_id));
        if (!p) return { error: "not_pending" };
        if (req.option_id !== undefined && !p.ask.options.some(o => o.option_id === req.option_id)) return { error: "unknown_option" };
        p.settle(req.option_id !== undefined ? { option_id: String(req.option_id) } : { cancelled: true }, "answered", "user");
        return { outcome: "answered" };
      }
      default: return { error: "unknown_op" };
    }
  };
  if (existsSync(sock)) rmSync(sock);
  const server = Bun.listen<{ buffer: string }>({
    unix: sock,
    socket: {
      open(s) { s.data = { buffer: "" }; },
      data(s, chunk) {
        s.data.buffer += chunk.toString();
        const at = s.data.buffer.indexOf("\n");
        if (at < 0) return;
        const line = s.data.buffer.slice(0, at);
        void handle(JSON.parse(line)).then(reply => { s.write(`${JSON.stringify(reply)}\n`); s.end(); });
      },
    },
  });

  let wire: Wire | undefined;
  const runTurn = async (turn: TurnRecord): Promise<void> => {
    const thread = readThread(id);
    const started = Date.now();
    appendEvent(id, { turn_id: turn.turn_id, kind: "turn_started", model: thread.model });
    const log = new TurnLog(id, turn.turn_id, pending);
    const first = !readThread(id).skills_sent;
    let outcome: Outcome;
    current = { turnId: turn.turn_id, stop: new AbortController() };
    try {
      const spec = loadSpecs().specs.find(s => s.id === thread.harness);
      if (!spec || spec.hash !== thread.spec_hash) throw new WireError(`The spec file of harness ${thread.harness} changed or vanished since the thread was created.`, "driver_changed");
      if (!wire) {
        const ctx = { thread: id, cwd: thread.cwd, model: thread.model, preset: thread.permission_preset, reasoning: thread.reasoning, skills: thread.skills, session_id: thread.session_id, session_file: thread.session_file };
        wire = await (spec.wire === "acp" ? startAcp : startForAgentProtocol)(spec, ctx, current.stop.signal);
        if (wire.notice) log.notice(wire.notice);
        if (wire.session) log.session(wire.session);
      }
      if (current.stop.signal.aborted) throw new WireError("interrupted", "interrupted");
      current.wire = wire;
      outcome = await wire.turn(turn.turn_id, skillsPrefixed(thread.skills, first, turn.message), log);
    } catch (error) {
      outcome = current.stop.signal.aborted ? { status: "interrupted" }
        : { status: "error", error: (error as Error).message, ...(error instanceof WireError && { error_kind: error.kind, next_action: error.next_action }) };
    }
    if (first && thread.skills?.length && log.reached) writeThread({ ...readThread(id), skills_sent: true });
    current = undefined;
    cancelPending();
    log.flush();
    if (outcome.status === "error" && wire) { await wire.stop(); wire = undefined; }
    const response = outcome.response ?? log.response;
    const result: TurnResult = {
      turn_id: turn.turn_id, status: outcome.status, response,
      ...(outcome.error !== undefined && { error: outcome.error }), ...(outcome.error_kind !== undefined && { error_kind: outcome.error_kind }),
      ...(outcome.harness_status !== undefined && { harness_status: outcome.harness_status }),
      ...(log.usageTotals && { usage: log.usageTotals }), ...(log.cost !== undefined && { cost_usd: log.cost }),
      duration_seconds: (Date.now() - started) / 1000, failures: { count: log.failures, since_last_edit: log.failures },
    };
    writeJson(resultPath(id, turn.turn_id), outcome.next_action ? { ...result, next_action: outcome.next_action } : result);
    await withThreadLock(id, () => writeTurn(id, { ...readTurn(id, turn.turn_id), status: outcome.status }));
    appendEvent(id, { turn_id: turn.turn_id, kind: "turn_ended", status: outcome.status, response, ...(outcome.error !== undefined && { error: outcome.error }) });
  };

  const takeNext = () => withThreadLock(id, () => {
    const archived = readThread(id).archived;
    for (const turnId of turnIds(id)) {
      const turn = readTurn(id, turnId);
      if (turn.status !== "queued") continue;
      if (archived) { writeTurn(id, { ...turn, status: "canceled" }); continue; }
      const running = { ...turn, status: "running" as const, started_at: now() };
      writeTurn(id, running);
      return running;
    }
    return null;
  });

  try {
    for (;;) {
      const next = await takeNext();
      if (next) { await runTurn(next); continue; }
      if (wire) { await wire.stop(); wire = undefined; continue; }
      const done = await withThreadLock(id, () => {
        if (turnIds(id).some(t => readTurn(id, t).status === "queued") && !readThread(id).archived) return false;
        rmSync(runnerLockPath(id), { force: true });
        return true;
      });
      if (done) break;
    }
  } finally {
    server.stop(true);
    rmSync(sock, { force: true });
  }
}
