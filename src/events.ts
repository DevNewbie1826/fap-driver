import { watch, type FSWatcher } from "node:fs";
import { reconcile } from "./ops.ts";
import { eventsPath, readEvents, readTurn, runnerHolder, turnIds } from "./state.ts";

export interface FollowOptions { from_turn?: string; from_seq?: number; replay?: boolean; until_idle?: boolean; signal?: AbortSignal }
type Event = Record<string, unknown>;

/** Kept in events.ndjson but not yielded to a caller (spec: receipts.mdx, Event shapes). */
const QUIET = new Set(["thinking", "usage", "notice"]);
const busy = (id: string): boolean => turnIds(id).some(t => ["queued", "running"].includes(readTurn(id, t).status));

export async function* follow(id: string, options: FollowOptions = {}): AsyncGenerator<Event> {
  const existing = new Set(turnIds(id));
  const open = new Set([...existing].filter(t => ["queued", "running"].includes(readTurn(id, t).status)));
  const wanted = (e: Event): boolean => {
    if (options.replay) return true;
    if (options.from_seq !== undefined) return (e.seq as number) >= options.from_seq;
    if (options.from_turn !== undefined) return String(e.turn_id) >= options.from_turn;
    return open.has(String(e.turn_id)) || !existing.has(String(e.turn_id));
  };
  let seen = 0;
  const changed = { wake: () => {} };
  // With the user's inotify instances used up, watch() throws EMFILE (or ENOSPC); the one-second re-read below still follows the file.
  let watcher: FSWatcher | undefined;
  try { watcher = watch(eventsPath(id), () => changed.wake()); }
  catch (error) { if (!(["EMFILE", "ENOSPC"] as unknown[]).includes((error as NodeJS.ErrnoException).code)) throw error; }
  try {
    for (;;) {
      await reconcile(id);
      const idle = !busy(id) && !runnerHolder(id);
      const events = readEvents(id);
      for (const e of events.slice(seen)) if (!QUIET.has(String(e.kind)) && wanted(e)) yield e;
      seen = events.length;
      if (options.until_idle && idle && readEvents(id).length === seen) { yield { kind: "idle" }; return; }
      if (options.signal?.aborted) return;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 1000);
        changed.wake = () => { clearTimeout(timer); resolve(); };
        options.signal?.addEventListener("abort", () => changed.wake(), { once: true });
      });
    }
  } finally { watcher?.close(); }
}

const fold = (text: string): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 200 ? `${one.slice(0, 200)} [cut ${one.length - 200} chars]` : one;
};
/** The one-line form `watch` prints (spec: receipts.mdx, What watch prints). */
export function eventLine(e: Event): string | null {
  const t = String(e.turn_id ?? "");
  switch (e.kind) {
    case "turn_started": return `turn_started ${t} ${e.model}`;
    case "tool": return `tool ${t} ${e.name}`;
    case "assistant": return `assistant ${t} ${fold(String(e.text))}`;
    case "steered": return `steered ${t} ${e.steer_id}`;
    case "request": return `request ${t} ${e.request_id} ${fold(String(e.title))}`;
    case "turn_ended": return `turn_ended ${t} ${e.status} ${fold(String(e.error ?? e.response ?? ""))}`.trimEnd();
    case "idle": return "idle";
    default: return null;
  }
}
