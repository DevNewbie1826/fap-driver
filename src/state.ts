// Where the host keeps threads: <state>/threads/<id>/{thread.json, events.ndjson, turns/<turn>/{turn.json,result.json}, runner.json}
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Absolute, so every path the host hands out (receipts, result files) means the same file to every process.
export const stateDir = (): string => resolve(process.env.FOR_AGENT_PROTOCOL_DRIVER_STATE ?? join(homedir(), ".local", "state", "for-agent-protocol-driver"));
export const threadsDir = (): string => join(stateDir(), "threads");
export const threadDir = (id: string): string => join(threadsDir(), id);
export const eventsPath = (id: string): string => join(threadDir(id), "events.ndjson");
export const turnDir = (id: string, turn: string): string => join(threadDir(id), "turns", turn);
export const resultPath = (id: string, turn: string): string => join(turnDir(id, turn), "result.json");

export type Preset = "full-access" | "auto" | "accept-edits" | "read-only";
export const PRESETS: readonly Preset[] = ["full-access", "auto", "accept-edits", "read-only"];
export type RequestsSetting = "preset" | "wait" | { answer_ms: number };

export interface ThreadRecord {
  thread: string; name: string; harness: string; surface: string; spec_path: string; spec_hash: string;
  cwd: string; workspace: string; model: string; reasoning?: string; permission_preset: Preset;
  requests: RequestsSetting; skills?: string[]; skills_sent?: boolean; archived: boolean; session_id?: string; session_file?: string;
  created_at: string; updated_at: string;
}
export type TurnStatus = "queued" | "running" | "success" | "error" | "canceled" | "interrupted" | "lost";
export interface TurnRecord { turn_id: string; message: string; summary?: string; status: TurnStatus; created_at: string; started_at?: string }
export interface Usage { input_tokens: number; output_tokens: number; thinking_tokens: number; cache_read_tokens: number; total_tokens: number }
export interface TurnResult {
  turn_id: string; status: TurnStatus; response: string; error?: string; error_kind?: string; harness_status?: string;
  usage?: Usage; cost_usd?: number; duration_seconds: number; failures: { count: number; since_last_edit: number };
}

export const now = (): string => new Date().toISOString();
export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
export function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export const readThread = (id: string): ThreadRecord => readJson<ThreadRecord>(join(threadDir(id), "thread.json"));
export function writeThread(record: ThreadRecord): void {
  record.updated_at = now();
  writeJson(join(threadDir(record.thread), "thread.json"), record);
}
export function allThreads(): ThreadRecord[] {
  if (!existsSync(threadsDir())) return [];
  return readdirSync(threadsDir()).filter(id => existsSync(join(threadDir(id), "thread.json"))).map(readThread);
}

export function turnIds(id: string): string[] {
  const dir = join(threadDir(id), "turns");
  return existsSync(dir) ? readdirSync(dir).filter(t => /^t\d{4,}$/.test(t)).sort() : [];
}
export const readTurn = (id: string, turn: string): TurnRecord => readJson<TurnRecord>(join(turnDir(id, turn), "turn.json"));
export const writeTurn = (id: string, turn: TurnRecord): void => writeJson(join(turnDir(id, turn.turn_id), "turn.json"), turn);
export const readResult = (id: string, turn: string): TurnResult | null =>
  existsSync(resultPath(id, turn)) ? readJson<TurnResult>(resultPath(id, turn)) : null;
export function addTurn(id: string, message: string, summary?: string): TurnRecord {
  const turn_id = `t${String(turnIds(id).length + 1).padStart(4, "0")}`;
  mkdirSync(turnDir(id, turn_id), { recursive: true });
  const turn: TurnRecord = { turn_id, message, ...(summary !== undefined && { summary }), status: "queued", created_at: now() };
  writeTurn(id, turn);
  return turn;
}

/** One event per line, numbered by `seq`. Only the runner that holds the thread, or a host call that
 * found no live runner, appends, so numbering never races. */
export function appendEvent(id: string, event: Record<string, unknown>): Record<string, unknown> {
  const stored = { seq: readEvents(id).length + 1, ...event, at: now() };
  appendFileSync(eventsPath(id), `${JSON.stringify(stored)}\n`);
  return stored;
}
export function readEvents(id: string): Record<string, unknown>[] {
  if (!existsSync(eventsPath(id))) return [];
  return readFileSync(eventsPath(id), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** An exclusive file lock holding its owner's pid; a lock whose owner died is taken over. The lock appears
 * whole through link(), so a reader never sees it empty and mistakes a live owner for a dead one. */
export function tryLock(path: string, body: Record<string, unknown> = {}, pid = process.pid): boolean {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, JSON.stringify({ pid, ...body }));
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(tmp, path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (lockHolder(path) !== null) return false;
        rmSync(path, { force: true });
      }
    }
    return false;
  } finally { rmSync(tmp, { force: true }); }
}
export function lockHolder(path: string): Record<string, unknown> & { pid: number } | null {
  let held: { pid: number };
  try { held = readJson<{ pid: number }>(path); } catch { return null; }
  return typeof held.pid === "number" && alive(held.pid) ? held : null;
}

export async function withThreadLock<T>(id: string, fn: () => T | Promise<T>): Promise<T> {
  const path = join(threadDir(id), "thread.lock");
  const deadline = Date.now() + 10_000;
  while (!tryLock(path)) {
    if (Date.now() > deadline) throw new Error(`Thread ${id} stayed locked for 10 s.`);
    await Bun.sleep(5);
  }
  try { return await fn(); } finally { rmSync(path, { force: true }); }
}

export const runnerLockPath = (id: string): string => join(threadDir(id), "runner.json");
export const runnerHolder = (id: string) => lockHolder(runnerLockPath(id)) as (ReturnType<typeof lockHolder> & { sock?: string }) | null;
