// The call surface (spec: protocol/schema.mdx). Every op answers { kind: "ok", ... } or { kind: "error", error }.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, openSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { control, socketPath } from "./runner.ts";
import { binaryIdentity, loadSpecs, presetsOf, type Spec } from "./specs.ts";
import {
  PRESETS, addTurn, allThreads, appendEvent, eventsPath, now, readEvents, readJson, readResult, readThread, readTurn,
  resultPath, runnerHolder, runnerLockPath, stateDir, tryLock, threadDir, turnIds, withThreadLock, writeJson, writeThread, writeTurn,
  type Preset, type RequestsSetting, type ThreadRecord,
} from "./state.ts";
import { granted, probeAcp } from "./wire/acp.ts";

type Params = Record<string, any>;
export type Result = { kind: "ok"; [key: string]: unknown } | { kind: "error"; error: { code: string; message: string; next_action?: string; details?: Record<string, unknown> } };
const ok = (fields: Record<string, unknown>): Result => ({ kind: "ok", ...fields });
const fail = (code: string, message: string, next_action?: string, details?: Record<string, unknown>): Result =>
  ({ kind: "error", error: { code, message, ...(next_action !== undefined && { next_action }), ...(details !== undefined && { details }) } });

const REASONING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const MAX_MESSAGE = 32768;
const CLI = join(import.meta.dir, "cli.ts");
const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
export const workspace = (): string => realpathSync(process.env.FOR_AGENT_PROTOCOL_DRIVER_WORKSPACE ?? process.cwd());

/** Refuses a parameter the op doesn't take, and one this host leaves out (spec: schema.mdx, How to read this page). */
function checkParams(params: Params, accepted: string[], leftOut: string[] = []): Result | null {
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || accepted.includes(key)) continue;
    if (leftOut.includes(key)) return fail("unsupported", `This host does not offer ${key}.`, undefined, { reason: `${key}_unsupported` });
    return fail("invalid_arguments", `Unknown parameter ${key}.`, undefined, { accepted });
  }
  return null;
}
function waitMs(value: unknown, field = "wait_ms"): Result | null {
  if (value === undefined || value === null) return null;
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 600000 ? null
    : fail("invalid_arguments", `${field} must be an integer from 1 to 600000.`);
}

interface Probe { at: number; init?: Record<string, any>; error?: string; version: string | null }
async function probe(spec: Spec, refresh: boolean): Promise<Probe> {
  const path = join(stateDir(), "probes", `${spec.id}-${binaryIdentity(spec)}.json`);
  if (!refresh && existsSync(path)) return readJson<Probe>(path);
  let version: string | null = null;
  if (spec.binary && spec.binary !== spec.argv[1]) {
    try {
      const p = Bun.spawn([spec.binary, "--version"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
      const timer = setTimeout(() => p.kill(), 5000);
      const text = await new Response(p.stdout).text();
      clearTimeout(timer);
      version = text.trim().split("\n")[0] || null;
    } catch { version = null; }
  }
  const result: Probe = { at: Date.now(), version };
  if (spec.wire === "acp") {
    try { result.init = await probeAcp(spec, homedir()); } catch (error) { result.error = (error as Error).message; }
  }
  mkdirSync(join(stateDir(), "probes"), { recursive: true });
  writeJson(path, result);
  return result;
}

interface Row { spec: Spec; available: boolean; reason?: string; surface: string; capabilities: Record<string, unknown>; probe: Probe }
async function harnessRow(spec: Spec, refresh: boolean): Promise<Row> {
  const surface = spec.wire === "acp" ? "acp-v1" : "default";
  if (!spec.binary) return { spec, surface, available: false, reason: "binary_not_found", capabilities: capabilities(spec), probe: { at: 0, version: null } };
  if (spec.wire === "acp" && spec.acp?.versions && !spec.acp.versions.includes(1))
    return { spec, surface, available: false, reason: "acp_v2_unsupported", capabilities: capabilities(spec), probe: { at: 0, version: null } };
  const p = await probe(spec, refresh);
  if (spec.wire === "acp" && (!p.init || p.init.protocolVersion !== 1))
    return { spec, surface, available: false, reason: "probe_failed", capabilities: capabilities(spec), probe: p };
  return { spec, surface, available: true, capabilities: capabilities(spec, p.init), probe: p };
}
const V1_ONLY = "This host speaks ACP version 1 only: list 1 in the spec's acp.versions and create on surface acp-v1.";
/** OpenCode's message when `opencode acp` can't open its local database (README.md, "Each agent"). */
const OPENCODE_DB_ERROR = "Database is not empty and has no session table";
const FRESH_DATA = "Leave the agent's database alone and give it a fresh data folder, the same on every call: export XDG_DATA_HOME=$(mktemp -d) OPENCODE_DB=opencode.db, then harnesses({ refresh: true })";
const ANSI_CSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;
const stripAnsi = (text: string): string => text.replace(ANSI_CSI, "");
const nextAction = (row: Row): string =>
  row.reason === "acp_v2_unsupported" ? V1_ONLY
    : row.reason === "probe_failed" && stripAnsi(row.probe.error ?? "").includes(OPENCODE_DB_ERROR) ? FRESH_DATA
    : "Install the agent, then harnesses({ refresh: true })";
function capabilities(spec: Spec, init?: Record<string, any>): Record<string, unknown> {
  const acp = spec.wire === "acp";
  return {
    steer: !acp && spec.steer === true, resume: acp ? (init ? granted(init).resume : false) : spec.resume === true, fork: false,
    usage: spec.usage ?? "tokens", presets: presetsOf(spec), reasoning: acp ? spec.acp?.reasoning ?? [] : REASONING,
    models: "free", placement: "local", ...(acp && { content: [] }),
  };
}
function rowView(row: Row): Record<string, unknown> {
  const { spec, probe: p } = row;
  const init = p.init;
  const surface = {
    id: row.surface, label: spec.label, available: row.available,
    ...(row.reason && { reason: row.reason, next_action: nextAction(row) }),
    capabilities: row.capabilities, binary: spec.binary, version: p.version,
    ...(init && { acp: { version: init.protocolVersion ?? null, surface_version: "v1",
      ...(init.agentInfo && { agent: { name: init.agentInfo.name, version: init.agentInfo.version } }),
      granted: granted(init),
      auth_methods: (init.authMethods ?? []).map((m: any) => ({ id: m.id, name: m.name, ...(m.type && { type: m.type }) })),
      initialize: init } }),
    ...(p.error && { probe_error: stripAnsi(p.error) }),
  };
  // Each listed ACP version is a surface, in the spec's order; this host speaks version 1 only, so a v2 surface
  // is listed and marked unusable rather than left out (spec: acp-wire.mdx, Choosing a version).
  const v2 = { id: "acp-v2", label: spec.label, available: false, reason: "acp_v2_unsupported",
    next_action: V1_ONLY, capabilities: row.capabilities, binary: spec.binary };
  const versions = spec.acp?.versions ?? [1];
  const surfaces = spec.wire !== "acp" ? [surface]
    : versions.includes(1) ? versions.map(v => v === 1 ? surface : v2).filter((s, i, all) => all.indexOf(s) === i) : [v2];
  return { id: spec.id, label: spec.label, origin: spec.origin, capabilities: row.capabilities, default_model: spec.default_model ?? "default",
    binary: spec.binary, version: p.version, available: row.available, route: "local", surfaces };
}

async function harnesses(params: Params): Promise<Result> {
  const bad = checkParams(params, ["account", "refresh"]);
  if (bad) return bad;
  const { specs, rejected } = loadSpecs();
  const rows = await Promise.all(specs.map(spec => harnessRow(spec, params.refresh === true)));
  return ok({ device: "local", harnesses: rows.map(rowView), rejected });
}

function threadStatus(t: ThreadRecord): "running" | "idle" | "archived" {
  if (t.archived) return "archived";
  if (runnerHolder(t.thread)) return "running";
  return turnIds(t.thread).some(id => ["queued", "running"].includes(readTurn(t.thread, id).status)) ? "running" : "idle";
}
function turnView(id: string, turnId: string): Record<string, unknown> {
  const turn = readTurn(id, turnId);
  const result = readResult(id, turnId);
  return {
    turn_id: turnId, status: result?.status ?? turn.status, result_path: resultPath(id, turnId), events_path: eventsPath(id),
    ...(turn.summary !== undefined && { summary: turn.summary }),
    ...(result && { response: result.response, ...(result.error !== undefined && { error: result.error }),
      ...(result.error_kind !== undefined && { error_kind: result.error_kind }),
      ...(result.harness_status !== undefined && { harness_status: result.harness_status }), ...(result.usage && { usage: result.usage }),
      ...(result.cost_usd !== undefined && { cost_usd: result.cost_usd }), duration_seconds: result.duration_seconds, failures: result.failures }),
  };
}
function view(t: ThreadRecord): Record<string, unknown> {
  const turns = turnIds(t.thread);
  const last = turns.at(-1);
  return {
    thread: t.thread, name: t.name, harness: t.harness, surface: t.surface, status: threadStatus(t), cwd: t.cwd, model: t.model,
    ...(t.reasoning !== undefined && { reasoning: t.reasoning }), permission_preset: t.permission_preset,
    ...(t.requests !== "preset" && { requests: t.requests }), skills: t.skills ?? [], handed_skills: t.skills?.length ?? 0, memory_dirs: [],
    ...(t.session_id !== undefined && { session_id: t.session_id }),
    turns: turns.length, queued: turns.filter(id => readTurn(t.thread, id).status === "queued").length,
    ...(last && { last_turn: turnView(t.thread, last) }), created_at: t.created_at, updated_at: t.updated_at,
  };
}
const address = (id: string): string => `${hostname()}/${id}`;
function receipt(id: string, turnId: string, delivery: string): Record<string, unknown> {
  return {
    thread: id, turn_id: turnId, delivery, result_path: resultPath(id, turnId), events_path: eventsPath(id),
    watch_command: `FOR_AGENT_PROTOCOL_DRIVER_STATE=${quote(stateDir())} bun ${quote(CLI)} watch ${id} --from ${turnId}`, address: address(id),
  };
}

/** Called under the thread lock with no live runner. The lock is written for the child at once, so no other
 * call starts a second runner while this one boots. */
function spawnRunner(id: string): void {
  const log = openSync(join(threadDir(id), "runner.log"), "a");
  const child = spawn(process.execPath, [CLI, "runner", id], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
  if (child.pid !== undefined) tryLock(runnerLockPath(id), { sock: socketPath(id) }, child.pid);
}
/** A runner that died mid-turn leaves that turn `lost`; queued turns get a new runner (spec: receipts.mdx, When a watch ends). */
export async function reconcile(id: string): Promise<void> {
  if (runnerHolder(id)) return;
  if (!turnIds(id).some(t => ["queued", "running"].includes(readTurn(id, t).status))) return;
  await withThreadLock(id, () => {
    if (runnerHolder(id)) return;
    for (const turnId of turnIds(id)) {
      const turn = readTurn(id, turnId);
      if (turn.status !== "running") continue;
      const error = "The runner died before the turn ended.";
      writeJson(resultPath(id, turnId), { turn_id: turnId, status: "lost", response: "", error, duration_seconds: 0, failures: { count: 0, since_last_edit: 0 } });
      writeTurn(id, { ...turn, status: "lost" });
      appendEvent(id, { turn_id: turnId, kind: "turn_ended", status: "lost", response: "", error });
    }
    if (!readThread(id).archived && turnIds(id).some(t => readTurn(id, t).status === "queued")) spawnRunner(id);
  });
}

function resolveThread(selector: unknown, allScope: unknown): ThreadRecord | Result {
  if (typeof selector !== "string" || selector === "") return fail("invalid_arguments", "thread is required.");
  const threads = allThreads();
  if (selector.includes("/")) {
    // A qualified address names this machine and a whole id, as every receipt's `address` does.
    const [device, whole] = [selector.slice(0, selector.indexOf("/")), selector.slice(selector.indexOf("/") + 1)];
    if (device !== hostname()) return fail("unsupported", "This host reaches no other machine.", undefined, { reason: "no_link" });
    if (!threads.some(t => t.thread === whole)) return fail("not_found", `${selector} is not a whole thread id on this machine.`, "thread_list()", { reason: "not_a_whole_id" });
    return resolveThread(whole, allScope);
  }
  let matches = threads.filter(t => t.thread === selector);
  if (matches.length === 0) matches = threads.filter(t => !t.archived && t.name === selector);
  if (matches.length === 0 && selector.length >= 8) matches = threads.filter(t => t.thread.startsWith(selector));
  if (matches.length === 0) return fail("not_found", `No thread matches ${selector}.`, "thread_list()");
  if (matches.length > 1) return fail("ambiguous_target", `${selector} matches ${matches.length} threads.`, "Use the whole thread id.", { matches: matches.map(t => t.thread) });
  const t = matches[0]!;
  if (allScope !== true && t.workspace !== workspace()) return fail("scope_denied", `Thread ${t.thread} belongs to workspace ${t.workspace}.`, "Pass all_scope: true.");
  return t;
}
const readable = (path: string): boolean => { try { accessSync(path, constants.R_OK); return true; } catch { return false; } };
const isResult = (v: unknown): v is Result => typeof v === "object" && v !== null && "kind" in v;

/** A repeat with the same key and arguments answers the first call (spec: receipts.mdx, Idempotency). */
async function keyed(op: string, params: Params, run: () => Promise<Result>): Promise<Result> {
  if (typeof params.idempotency_key !== "string") return run();
  const dir = join(stateDir(), "idempotency");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${createHash("sha256").update(`${op}\0${params.idempotency_key}`).digest("hex")}.json`);
  const args = createHash("sha256").update(JSON.stringify(Object.entries(params).sort())).digest("hex");
  try { writeFileSync(path, JSON.stringify({ args, pid: process.pid }), { flag: "wx" }); }
  catch {
    const stored = readJson<{ args: string; answer?: Result }>(path);
    if (stored.args !== args) return fail("idempotency_conflict", "The key was used before with other arguments.", "Use a new key, or repeat the original arguments.");
    return stored.answer ?? fail("idempotency_conflict", "The first call with this key is still running.", "Retry once that call has returned.");
  }
  const answer = await run();
  if (answer.kind === "error") rmSync(path, { force: true });
  else writeJson(path, { args, answer });
  return answer;
}

const CREATE = ["harness", "prompt", "name", "cwd", "model", "idempotency_key", "surface", "reasoning", "permission_preset", "requests", "skills"];
const CREATE_LEFT_OUT = ["content", "alias", "fork_from", "add_dirs", "extra_args", "handover", "memory", "parent", "origin",
  "json_schema", "writes", "checks", "config", "session", "client", "mcp_servers", "system_prompt"];

async function threadCreate(params: Params): Promise<Result> {
  const bad = checkParams(params, CREATE, CREATE_LEFT_OUT);
  if (bad) return bad;
  const { specs } = loadSpecs();
  const spec = specs.find(s => s.id === params.harness);
  if (!spec) return fail("invalid_arguments", params.harness === undefined ? "harness is required." : `Unknown harness ${params.harness}.`, "harnesses()", { harnesses: specs.map(s => s.id) });
  if (params.prompt !== undefined && typeof params.prompt !== "string") return fail("invalid_arguments", "prompt must be a string.");
  if (typeof params.prompt === "string" && Buffer.byteLength(params.prompt) > MAX_MESSAGE) return fail("message_too_large", "The prompt is over 32768 bytes.", "Put the text in a file and name the file.");
  return keyed("thread_create", params, async () => {
    const row = await harnessRow(spec, false);
    if (params.surface === "acp-v2" || row.reason === "acp_v2_unsupported")
      return fail("unsupported", `Harness ${spec.id} has no usable surface acp-v2.`, V1_ONLY, { reason: "acp_v2_unsupported", supported: row.available ? [row.surface] : [] });
    if (!row.available) return fail("harness_unavailable", `Harness ${spec.id} is not available: ${row.reason}.`, nextAction(row), { reason: row.reason });
    if (params.surface !== undefined && params.surface !== row.surface) return fail("unsupported", `Harness ${spec.id} has no surface ${params.surface}.`, undefined, { supported: [row.surface] });
    const presets = row.capabilities.presets as Preset[];
    const preset: Preset = params.permission_preset ?? (presets.includes("full-access") ? "full-access" : presets[0]!);
    if (!PRESETS.includes(preset)) return fail("invalid_arguments", `permission_preset must be one of ${PRESETS.join(", ")}.`);
    if (!presets.includes(preset)) return fail("unsupported", `Harness ${spec.id} does not offer preset ${preset}.`, undefined, { supported: presets });
    const levels = row.capabilities.reasoning as string[];
    if (params.reasoning !== undefined && !levels.includes(params.reasoning)) return fail("unsupported", `Harness ${spec.id} does not take reasoning ${params.reasoning}.`, undefined, { reason: "reasoning_unsupported", supported: levels });
    const rawSkills: unknown = params.skills;
    if (rawSkills !== undefined && (!Array.isArray(rawSkills) || !rawSkills.every((p): p is string => typeof p === "string")))
      return fail("invalid_arguments", "skills must be a list of absolute paths.");
    const skills: string[] = rawSkills ?? [];
    for (const path of skills) {
      if (!isAbsolute(path)) return fail("invalid_arguments", `skills: ${path} is not an absolute path.`, undefined, { path, reason: "not_absolute" });
      if (!existsSync(path)) return fail("invalid_arguments", `skills: ${path} does not exist.`, undefined, { path, reason: "not_found" });
      if (!readable(path)) return fail("invalid_arguments", `skills: ${path} is not readable.`, undefined, { path, reason: "not_readable" });
      if (statSync(path).isDirectory()) {
        const skillMd = join(path, "SKILL.md");
        if (!existsSync(skillMd) || !statSync(skillMd).isFile() || !readable(skillMd)) return fail("invalid_arguments", `skills: ${path} is a folder without a readable SKILL.md.`, undefined, { path, reason: "no_skill_md" });
      } else if (basename(path) !== "SKILL.md") {
        return fail("invalid_arguments", `skills: ${path} is not a SKILL.md file.`, undefined, { path, reason: "not_skill_md" });
      }
    }
    const requests: RequestsSetting = params.requests ?? "preset";
    if (!(requests === "preset" || requests === "wait" || (typeof requests === "object" && Number.isInteger(requests.answer_ms) && requests.answer_ms >= 1 && requests.answer_ms <= 3600000 && Object.keys(requests).length === 1)))
      return fail("invalid_arguments", "requests must be preset, wait or { answer_ms } with answer_ms from 1 to 3600000.");
    const cwd = resolve(workspace(), params.cwd ?? ".");
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return fail("invalid_arguments", `cwd ${cwd} is not a folder.`);
    const id = Bun.randomUUIDv7();
    const name = params.name ?? `${spec.id}-${id.slice(-8)}`;
    if (typeof name !== "string" || name === "") return fail("invalid_arguments", "name must be a non-empty string.");
    if (allThreads().some(t => !t.archived && t.name === name)) return fail("name_conflict", `A live thread already holds the name ${name}.`, "Pick another name.");
    mkdirSync(join(threadDir(id), "turns"), { recursive: true });
    writeFileSync(eventsPath(id), "");
    const record: ThreadRecord = {
      thread: id, name, harness: spec.id, surface: row.surface, spec_path: spec.path, spec_hash: spec.hash, cwd: realpathSync(cwd), workspace: workspace(),
      model: params.model ?? spec.default_model ?? "default", ...(params.reasoning !== undefined && { reasoning: params.reasoning }),
      permission_preset: preset, requests, ...(skills.length > 0 && { skills }), archived: false, created_at: now(), updated_at: now(),
    };
    writeThread(record);
    if (params.prompt === undefined) return ok({ thread: view(record) });
    const turn = await withThreadLock(id, () => addTurn(id, params.prompt));
    spawnRunner(id);
    return ok({ thread: view(readThread(id)), prompt: receipt(id, turn.turn_id, "new_turn") });
  });
}

async function threadSend(params: Params): Promise<Result> {
  const bad = checkParams(params, ["thread", "all_scope", "message", "delivery", "expected_turn_id", "summary", "idempotency_key"], ["content", "mcp_values"]);
  if (bad) return bad;
  if (typeof params.message !== "string") return fail("invalid_arguments", "message is required.");
  if (Buffer.byteLength(params.message) > MAX_MESSAGE) return fail("message_too_large", "The message is over 32768 bytes.", "Put the text in a file and name the file.");
  const delivery = params.delivery ?? "auto";
  if (!["auto", "steer", "follow_up"].includes(delivery)) return fail("invalid_arguments", "delivery must be auto, steer or follow_up.");
  const t = resolveThread(params.thread, params.all_scope);
  if (isResult(t)) return t;
  return keyed("thread_send", { ...params, thread: t.thread }, async () => {
    if (t.archived) return fail("closed", `Thread ${t.thread} is closed.`, "thread_create()");
    const spec = loadSpecs().specs.find(s => s.id === t.harness);
    if (!spec || spec.hash !== t.spec_hash) return fail("driver_changed", `The spec file of harness ${t.harness} changed or vanished since the thread was created.`, "Restore the file or create a new thread.");
    await reconcile(t.thread);
    const running = turnIds(t.thread).find(id => readTurn(t.thread, id).status === "running");
    if (params.expected_turn_id !== undefined && params.expected_turn_id !== running)
      return fail("expected_turn_mismatch", `Turn ${params.expected_turn_id} is not the running turn.`, "thread_read()", { running: running ?? null });
    const canSteer = spec.wire === "for-agent-protocol" && spec.steer === true;
    if (delivery === "steer" && !canSteer) return fail("unsupported", `Harness ${t.harness} does not take a steer.`, "Send with delivery: \"follow_up\".", { reason: "steer_unsupported" });
    if (running && canSteer && delivery !== "follow_up") {
      const steer_id = `s-${Bun.randomUUIDv7()}`;
      const receipt_path = join(threadDir(t.thread), "steers", `${steer_id}.json`);
      const reply = await control(t.thread, { op: "steer", message: params.message, summary: params.summary, steer_id, receipt_path }, 10_000);
      if (reply?.timed_out) return ok({ address: address(t.thread), thread: t.thread, delivery: "steer", status: "pending", receipt_path });
      if (reply?.status === "failed") return ok({ address: address(t.thread), thread: t.thread, delivery: "steer", status: "failed", reason: reply.reason, receipt_path });
      if (reply?.delivery) return ok(receipt(t.thread, String(reply.turn_id), String(reply.delivery)));
    }
    const { turn, busy } = await withThreadLock(t.thread, () => {
      const busy = turnIds(t.thread).some(id => ["queued", "running"].includes(readTurn(t.thread, id).status));
      return { turn: addTurn(t.thread, params.message, params.summary), busy };
    });
    if (!runnerHolder(t.thread)) await reconcile(t.thread);
    return ok(receipt(t.thread, turn.turn_id, delivery === "auto" && !busy ? "new_turn" : "follow_up"));
  });
}

function items(id: string, fullView: boolean): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const e of readEvents(id)) {
    const base = { seq: e.seq, turn_id: e.turn_id };
    if (e.kind === "turn_started") out.push({ ...base, role: "user", content: readTurn(id, String(e.turn_id)).message });
    else if (e.kind === "assistant") out.push({ ...base, role: "assistant", content: e.text });
    else if (e.kind === "tool") out.push({ ...base, role: "tool", name: e.name, content: fullView ? e.content : String(e.name) });
  }
  return out;
}

async function threadRead(params: Params): Promise<Result> {
  const bad = checkParams(params, ["thread", "all_scope", "cursor", "max_bytes", "wait_ms", "limit", "view"]) ?? waitMs(params.wait_ms);
  if (bad) return bad;
  if (params.max_bytes !== undefined && !(Number.isInteger(params.max_bytes) && params.max_bytes >= 1 && params.max_bytes <= 1048576)) return fail("invalid_arguments", "max_bytes must be an integer from 1 to 1048576.");
  if (params.limit !== undefined && !(Number.isInteger(params.limit) && params.limit >= 1 && params.limit <= 200)) return fail("invalid_arguments", "limit must be an integer from 1 to 200.");
  if (params.view !== undefined && !["messages", "full"].includes(params.view)) return fail("invalid_arguments", "view must be messages or full.");
  const t = resolveThread(params.thread, params.all_scope);
  if (isResult(t)) return t;
  const id = t.thread;
  let wait: Record<string, unknown> | undefined;
  if (params.wait_ms !== undefined) {
    const start = Date.now();
    const busy = () => turnIds(id).some(x => ["queued", "running"].includes(readTurn(id, x).status));
    await reconcile(id);
    while (busy() && Date.now() - start < params.wait_ms) { await Bun.sleep(100); await reconcile(id); }
    wait = { waited_ms: Date.now() - start, ended: !busy() };
  } else await reconcile(id);
  let all = items(id, params.view === "full");
  if (typeof params.cursor === "string") {
    const before = Number(params.cursor.replace(/^seq:/, ""));
    if (!Number.isInteger(before)) return fail("cursor_stale", "The cursor doesn't point into the transcript.", "Read again without the cursor.");
    all = all.filter(i => (i.seq as number) < before);
  }
  const maxBytes = params.max_bytes ?? 131072, limit = params.limit ?? 60;
  const picked: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const item of all.toReversed()) {
    const size = Buffer.byteLength(JSON.stringify(item));
    if (picked.length >= limit || (bytes + size > maxBytes && picked.length > 0)) break;
    picked.unshift(item);
    bytes += size;
  }
  const truncated = picked.length < all.length;
  const last = turnIds(id).at(-1);
  const pending = await control(id, { op: "pending" });
  return ok({
    address: address(id), thread: view(readThread(id)), items: picked, truncated,
    ...(truncated && picked[0] && { next_cursor: `seq:${picked[0].seq}` }), ...(last && { turn: turnView(id, last) }),
    ...(pending?.requests?.length && { requests: pending.requests }), ...(wait && { wait }),
  });
}

async function threadList(params: Params): Promise<Result> {
  const bad = checkParams(params, ["all_scope", "state"]);
  if (bad) return bad;
  const states: string[] = params.state ?? ["running", "idle"];
  if (!Array.isArray(states) || !states.every(s => ["running", "idle", "archived"].includes(s))) return fail("invalid_arguments", "state must list running, idle or archived.");
  const here = workspace();
  const threads = allThreads().filter(t => params.all_scope === true || t.workspace === here).map(view).filter(v => states.includes(v.status as string));
  return ok({ threads, scope: params.all_scope === true ? "all" : "workspace" });
}

async function threadInterrupt(params: Params): Promise<Result> {
  const bad = checkParams(params, ["thread", "all_scope", "turn_id"]);
  if (bad) return bad;
  const t = resolveThread(params.thread, params.all_scope);
  if (isResult(t)) return t;
  const reply = await control(t.thread, { op: "interrupt", ...(params.turn_id !== undefined && { turn_id: params.turn_id }) });
  if (!reply?.interrupted) return ok({ thread: t.thread, interrupted: false, reason: "no_running_turn" });
  return ok({ thread: t.thread, interrupted: true, turn_id: reply.turn_id });
}

async function threadClose(params: Params): Promise<Result> {
  const bad = checkParams(params, ["thread", "all_scope", "force", "graceful", "wait_ms"]) ?? waitMs(params.wait_ms);
  if (bad) return bad;
  const t = resolveThread(params.thread, params.all_scope);
  if (isResult(t)) return t;
  const id = t.thread;
  if (t.archived) return ok({ thread: id, closed: true, reason: "already_closed" });
  await reconcile(id);
  const running = () => turnIds(id).some(x => readTurn(id, x).status === "running");
  if (running() && params.graceful === true && params.force !== true) {
    const deadline = Date.now() + (params.wait_ms ?? 30000);
    while (running() && Date.now() < deadline) { await Bun.sleep(100); await reconcile(id); }
  }
  if (running() && params.force !== true) return ok({ thread: id, closed: false, reason: "turn_running" });
  const canceled = await withThreadLock(id, () => {
    const dropped: string[] = [];
    for (const turnId of turnIds(id)) {
      const turn = readTurn(id, turnId);
      if (turn.status !== "queued") continue;
      writeTurn(id, { ...turn, status: "canceled" });
      writeJson(resultPath(id, turnId), { turn_id: turnId, status: "canceled", response: "", duration_seconds: 0, failures: { count: 0, since_last_edit: 0 } });
      dropped.push(turnId);
    }
    const record = readThread(id);
    record.archived = true;
    writeThread(record);
    return dropped;
  });
  if (running()) await control(id, { op: "interrupt" });
  const deadline = Date.now() + 15000;
  while (runnerHolder(id) && Date.now() < deadline) await Bun.sleep(100);
  await reconcile(id);
  return ok({ thread: id, closed: true, reason: "closed", canceled_turns: canceled });
}

async function requestAnswer(params: Params): Promise<Result> {
  const bad = checkParams(params, ["thread", "all_scope", "request_id", "option_id", "answer", "comment"]);
  if (bad) return bad;
  if (typeof params.request_id !== "string") return fail("invalid_arguments", "request_id is required.");
  const t = resolveThread(params.thread, params.all_scope);
  if (isResult(t)) return t;
  const reply = await control(t.thread, { op: "answer", request_id: params.request_id, option_id: params.option_id });
  if (reply?.outcome === "answered") return ok({ thread: t.thread, request_id: params.request_id, outcome: "answered" });
  if (reply?.error === "unknown_option") return fail("invalid_arguments", `Request ${params.request_id} has no option ${params.option_id}.`);
  const resolved = readEvents(t.thread).find(e => e.kind === "request_resolved" && e.request_id === params.request_id);
  if (resolved) return fail("already_answered", `Request ${params.request_id} was resolved already.`, undefined, { outcome: resolved.outcome });
  if (readEvents(t.thread).some(e => e.kind === "request" && e.request_id === params.request_id))
    return fail("approval_unavailable", `No runner holds request ${params.request_id} now.`);
  return fail("not_found", `No request ${params.request_id} on thread ${t.thread}.`, "thread_read()");
}

export const OPS: Record<string, (params: Params) => Promise<Result>> = {
  harnesses, thread_create: threadCreate, thread_send: threadSend, thread_read: threadRead, thread_list: threadList,
  thread_interrupt: threadInterrupt, thread_close: threadClose, request_answer: requestAnswer,
};

const STRINGS = ["harness", "prompt", "name", "cwd", "model", "idempotency_key", "surface", "reasoning", "permission_preset", "thread",
  "message", "delivery", "expected_turn_id", "summary", "turn_id", "request_id", "option_id", "comment", "cursor", "view"];
const BOOLEANS = ["all_scope", "force", "graceful", "refresh", "account"];

export async function call(op: string, params: Params = {}): Promise<Result> {
  const fn = OPS[op];
  if (!fn) return fail("unsupported", `This host does not offer ${op}.`, undefined, { op, ops: Object.keys(OPS) });
  if (typeof params !== "object" || params === null || Array.isArray(params)) return fail("invalid_arguments", "Parameters must be an object.");
  // A parameter given as null counts as left out (spec: schema.mdx, How to read this page).
  const given = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== null && v !== undefined));
  for (const [key, value] of Object.entries(given)) {
    if (STRINGS.includes(key) && typeof value !== "string") return fail("invalid_arguments", `${key} must be a string.`);
    if (BOOLEANS.includes(key) && typeof value !== "boolean") return fail("invalid_arguments", `${key} must be true or false.`);
  }
  return fn(given);
}
