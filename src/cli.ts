#!/usr/bin/env bun
import { eventLine, follow } from "./events.ts";
import { call } from "./ops.ts";
import { runRunner } from "./runner.ts";

const USAGE = `usage:
  for-agent-protocol-driver call <op> [params-json | -]  params as an argument, or "-" to read them from stdin; none means {}
  for-agent-protocol-driver watch <thread> [--from <turn>] one line per event, exits after idle
  for-agent-protocol-driver events <thread> [--from-turn <turn>] [--from-seq <n>] [--replay] [--until-idle]`;

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string): string | undefined => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };

async function threadId(selector: string | undefined): Promise<string> {
  const read = await call("thread_read", { thread: selector, all_scope: true, limit: 1 });
  if (read.kind === "error") { process.stderr.write(`${read.error.code}: ${read.error.message}\n`); process.exit(1); }
  return (read.thread as { thread: string }).thread;
}

switch (cmd) {
  case "call": {
    const op = args[0];
    if (!op) { console.error(USAGE); process.exit(2); }
    // stdin is read only when asked for with "-": a caller may leave it open, and a bare call must not wait on it.
    const text = args[1] === "-" ? await Bun.stdin.text() : args[1] ?? "{}";
    let params: Record<string, unknown>;
    try { params = JSON.parse(text.trim() || "{}"); } catch { console.error("params must be JSON"); process.exit(2); }
    const result = await call(op, params);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.kind === "ok" ? 0 : 1);
  }
  case "watch": {
    const id = await threadId(args[0]);
    for await (const e of follow(id, { from_turn: flag("--from"), until_idle: !args.includes("--follow") })) {
      const line = eventLine(e);
      if (line) console.log(line);
    }
    process.exit(0);
  }
  case "events": {
    const id = await threadId(args[0]);
    const fromSeq = flag("--from-seq");
    for await (const e of follow(id, { from_turn: flag("--from-turn"), ...(fromSeq !== undefined && { from_seq: Number(fromSeq) }),
      replay: args.includes("--replay"), until_idle: args.includes("--until-idle") })) console.log(JSON.stringify(e));
    process.exit(0);
  }
  case "runner": await runRunner(args[0]!); process.exit(0);
  default: console.error(USAGE); process.exit(2);
}
