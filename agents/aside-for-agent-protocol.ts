// `aside exec --json` silences its own stderr and prints nothing until the run ends, so the
// session id arrives in the final JSON; steering therefore needs a resumed session.

type Json = Record<string, unknown>;

const text = (value: unknown): value is string => typeof value === "string";
const record = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;

const model = process.env.FOR_AGENT_PROTOCOL_MODEL && process.env.FOR_AGENT_PROTOCOL_MODEL !== "default" ? ["-m", process.env.FOR_AGENT_PROTOCOL_MODEL] : [];
const effort = process.env.FOR_AGENT_PROTOCOL_REASONING ? ["--effort", process.env.FOR_AGENT_PROTOCOL_REASONING] : [];
const permission = process.env.FOR_AGENT_PROTOCOL_PRESET === "full-access" ? ["--permission", "full-access"] : [];
const ignored = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;

const send = (frame: Json): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

let sessionId: string | undefined = process.env.FOR_AGENT_PROTOCOL_SESSION || undefined;
let resumeNoted = false;

interface Turn {
  id: string;
  aborted: boolean;
  stdout: string;
  stderr: string;
  child?: Bun.Subprocess;
  finished: Promise<void>;
}
let turn: Turn | undefined;

function interrupt(t: Turn): void {
  t.aborted = true;
  send({ type: "turn_ended", turn_id: t.id, status: "interrupted", response: "" });
  if (sessionId) {
    try {
      Bun.spawn(["aside", "session", "stop", sessionId, "--json"], ignored);
    } catch {}
  }
  stopChild(t.child);
}

function endTurn(t: Turn, status: string, response: string, error: string): void {
  if (turn !== t) return;
  turn = undefined;
  send({ type: "turn_ended", turn_id: t.id, status, response, ...(error && { error }) });
}

function finish(t: Turn, code: number): void {
  if (t.aborted) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(t.stdout.trim());
  } catch {
    parsed = undefined;
  }
  const result = record(parsed);
  const session = record(result?.session);
  const found = session && text(session.id) ? session.id : undefined;
  if (found && found !== sessionId) {
    sessionId = found;
    send({ type: "session", turn_id: t.id, id: found });
  }
  const answer = result && text(result.answer) ? result.answer : "";
  const outcome = result && text(result.outcome) ? result.outcome : "";
  if (code === 0 && outcome === "completed") {
    if (answer) send({ type: "assistant", turn_id: t.id, text: answer });
    endTurn(t, "success", answer, "");
    return;
  }
  const stated = result && text(result.error) && result.error ? result.error : "";
  const stderrTail = t.stderr.trim().split("\n").pop()?.trim() ?? "";
  const error = stated || stderrTail || (result ? `aside reported ${outcome || "no outcome"}` : `aside exited with code ${code}`);
  endTurn(t, "error", "", error);
}

function stopChild(child: Bun.Subprocess | undefined): void {
  if (!child) return;
  try {
    child.kill("SIGTERM"); // aside's SIGTERM handler aborts its session too
  } catch {}
  setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  }, 2000).unref();
}

function start(turnId: string, message: string): void {
  let finishTurn!: () => void;
  const finished = new Promise<void>(resolve => (finishTurn = resolve));
  const t: Turn = { id: turnId, aborted: false, stdout: "", stderr: "", finished };
  turn = t;
  if (sessionId) {
    send({ type: "session", turn_id: turnId, id: sessionId });
    if (!resumeNoted && (permission.length || model.length || effort.length)) {
      resumeNoted = true;
      send({ type: "notice", turn_id: turnId, text: "aside keeps the model and permission of a resumed session." });
    }
  }
  const argv = sessionId
    ? ["aside", "session", "resume", sessionId, "--json", "--", message]
    : ["aside", "exec", "--json", ...permission, ...model, ...effort, "--", message];
  let child: Bun.Subprocess;
  try {
    child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    endTurn(t, "error", "", `could not start aside: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  t.child = child;
  const drain = (stream: ReadableStream<Uint8Array> | number | undefined) =>
    stream instanceof ReadableStream ? new Response(stream).text() : Promise.resolve("");
  void (async () => {
    const [stdout, stderr] = await Promise.all([drain(child.stdout), drain(child.stderr)]);
    t.stdout = stdout;
    t.stderr = stderr.slice(-4000);
    finish(t, await child.exited);
    finishTurn();
  })();
}

function abort(): void {
  const t = turn;
  if (!t) return;
  turn = undefined;
  interrupt(t);
}

async function steer(frameId: string, message: string): Promise<void> {
  let code = 1;
  if (turn && sessionId) {
    try {
      code = await Bun.spawn(["aside", "session", "steer", sessionId, "--", message], ignored).exited;
    } catch {}
  }
  send({ type: "ack", id: frameId, status: code === 0 ? "applied" : "not_applied" });
}

async function shutdown(): Promise<void> {
  const t = turn;
  turn = undefined;
  if (t && t.child && t.child.exitCode !== null) {
    await t.finished;
    process.exit(0);
  }
  if (t) {
    interrupt(t);
    if (t.child) await Promise.race([t.child.exited, Bun.sleep(2000)]);
  }
  process.exit(0);
}

async function main(): Promise<void> {
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    buffer += decoder.decode(value, { stream: true });
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = record(frame);
      if (!msg || !text(msg.type)) continue;
      const id = text(msg.id) ? msg.id : "";
      if (msg.type === "hello") send({ type: "ready", id });
      else if (msg.type === "prompt") {
        if (turn) send({ type: "ack", id, status: "rejected", reason: "A turn is already running." });
        else {
          send({ type: "ack", id, status: "active" });
          start(text(msg.turn_id) ? msg.turn_id : "", text(msg.message) ? msg.message : "");
        }
      } else if (msg.type === "steer") await steer(id, text(msg.message) ? msg.message : "");
      else if (msg.type === "abort") abort();
    }
  }
  await shutdown();
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
