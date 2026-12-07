#!/usr/bin/env bun
// A For Agent Protocol agent whose turn runs until it is steered with "finish" or aborted, so tests need no timing.
import { signal } from "./signal.ts";
const emit = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
let turn: { id: string; steers: string[] } | undefined;
let held: string | undefined, refuse = false;
for await (const line of console) {
  if (!line.trim()) continue;
  const f = JSON.parse(line);
  if (f.type === "hello") emit({ type: "ready", id: f.id });
  if (f.type === "prompt") { turn = { id: f.turn_id, steers: [] }; emit({ type: "ack", id: f.id, status: "active" }); emit({ type: "tool_start", id: "w", name: "wait" }); }
  if (f.type === "steer") {
    // "late": the turn ends before the steer is answered, as a slow steer command makes it.
    // "hold": the ack is held until "finish", past the host's wait, as a slow steer command makes it.
    if (turn && (f.message === "hold" || f.message === "holdno")) {
      held = f.id; refuse = f.message === "holdno";
      if (process.env.BLOCK_SIGNAL) await signal(process.env.BLOCK_SIGNAL, "held");
      continue;
    }
    if (held && f.message === "finish") { emit({ type: "ack", id: held, status: "applied" }); turn?.steers.push("hold"); held = undefined; }
    if (turn && f.message === "late") { emit({ type: "turn_ended", status: "success", response: "ended first" }); turn = undefined; }
    emit({ type: "ack", id: f.id, status: turn || f.message === "late" ? "applied" : "not_applied" });
    if (turn && f.message === "finish") { emit({ type: "turn_ended", status: "success", response: `done after ${turn.steers.join(",") || "no steers"}` }); turn = undefined; }
    else turn?.steers.push(f.message);
  }
  // "holdno": the held steer is refused only when the turn is aborted, after the host stopped waiting.
  if (f.type === "abort" && held && refuse) { emit({ type: "ack", id: held, status: "not_applied" }); held = undefined; }
  if (f.type === "abort" && turn) { emit({ type: "turn_ended", status: "interrupted" }); turn = undefined; }
}
export {};
