import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { PRESETS, type Preset } from "./state.ts";

export interface AcpPreset { config?: Record<string, string | boolean>; mode?: string; args?: string[] }
export interface Spec {
  "for-agent-protocol": 1; id: string; label: string; wire: "for-agent-protocol" | "acp"; command: string[];
  default_model?: string; steer?: boolean; resume?: boolean; usage?: "tokens" | "tokens+cost" | "none";
  env?: Record<string, string>;
  acp?: { versions?: (1 | 2)[]; presets?: Partial<Record<Preset, AcpPreset>>; reasoning?: string[]; fs?: boolean };
  /** This host's own block: for a bridge on the For Agent Protocol wire, the agent binary it drives (looked up for discovery,
   * since the command names only the bridge) and the presets the bridge really enforces; `expand_env` opts into `${NAME}` expansion in `env`. */
  x_for_agent_protocol_driver?: { binary?: string; presets?: Preset[]; expand_env?: boolean };
  /** Filled by the loader: the command with `./` and `../` words resolved against the spec's folder and the program found. */
  argv: string[]; binary: string | null; path: string; hash: string; origin: "builtin" | "external";
}
export interface Rejected { path: string; reason: string }

export const builtinDir = (): string => join(import.meta.dir, "..", "agents");
export const externalDir = (): string => process.env.FOR_AGENT_PROTOCOL_DRIVER_DRIVERS ?? join(homedir(), ".config", "for-agent-protocol-driver", "drivers");
const INTERPRETERS = new Set(["bun", "node", "deno", "python3", "python", "sh", "bash"]);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");
const isStringMap = (v: unknown): v is Record<string, string> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every(x => typeof x === "string");

/** The reason a spec is refused, naming the field at fault (spec: spec-files.mdx, Fields), or null. */
function problem(raw: Record<string, unknown>): string | null {
  if (raw["for-agent-protocol"] !== 1) return "for-agent-protocol: must be 1";
  if (typeof raw.id !== "string" || !/^[a-z][a-z0-9-]{1,31}$/.test(raw.id)) return "id: must be 2 to 32 of a-z 0-9 -, starting with a letter";
  if (typeof raw.label !== "string" || raw.label === "") return "label: must be a non-empty string";
  // This host serves the For Agent Protocol and ACP wires; the terminal bridge is left out (spec: schema.mdx, What a host must offer).
  if (raw.wire !== "for-agent-protocol" && raw.wire !== "acp") return `wire: must be for-agent-protocol or acp (this host does not serve ${JSON.stringify(raw.wire)})`;
  if (!isStrings(raw.command) || raw.command.length === 0 || raw.command[0] === "") return "command: must be a non-empty list of strings";
  if (raw.default_model !== undefined && typeof raw.default_model !== "string") return "default_model: must be a string";
  for (const key of ["steer", "resume"]) if (raw[key] !== undefined && typeof raw[key] !== "boolean") return `${key}: must be true or false`;
  if (raw.usage !== undefined && !["tokens", "tokens+cost", "none"].includes(raw.usage as string)) return "usage: must be tokens, tokens+cost or none";
  if (raw.env !== undefined && !isStringMap(raw.env)) return "env: must be an object of strings";
  if (raw.x_for_agent_protocol_driver !== undefined) {
    const x = raw.x_for_agent_protocol_driver as Record<string, unknown>;
    if (typeof x !== "object" || x === null) return "x_for_agent_protocol_driver: must be an object";
    if (x.binary !== undefined && (typeof x.binary !== "string" || x.binary === "")) return "x_for_agent_protocol_driver.binary: must be a non-empty string";
    if (x.presets !== undefined && (!Array.isArray(x.presets) || x.presets.length === 0 || !x.presets.every(p => PRESETS.includes(p as Preset))))
      return "x_for_agent_protocol_driver.presets: must list presets";
    if (x.expand_env !== undefined && typeof x.expand_env !== "boolean")
      return "x_for_agent_protocol_driver.expand_env: must be true or false";
  }
  if (raw.acp === undefined) return null;
  if (raw.wire !== "acp") return "acp: only for wire acp";
  const acp = raw.acp as Record<string, unknown>;
  if (typeof acp !== "object" || acp === null) return "acp: must be an object";
  if (acp.versions !== undefined && (!Array.isArray(acp.versions) || acp.versions.length === 0 || !acp.versions.every(v => v === 1 || v === 2))) return "acp.versions: must list 1 and/or 2";
  if (acp.reasoning !== undefined && !isStrings(acp.reasoning)) return "acp.reasoning: must be a list of strings";
  if (acp.fs !== undefined && typeof acp.fs !== "boolean") return "acp.fs: must be true or false";
  if (acp.presets !== undefined) {
    if (typeof acp.presets !== "object" || acp.presets === null) return "acp.presets: must be an object";
    for (const [name, preset] of Object.entries(acp.presets)) {
      if (!PRESETS.includes(name as Preset)) return `acp.presets.${name}: not a preset`;
      const p = preset as Record<string, unknown>;
      if (p.mode !== undefined && typeof p.mode !== "string") return `acp.presets.${name}.mode: must be a string`;
      if (p.args !== undefined && !isStrings(p.args)) return `acp.presets.${name}.args: must be a list of strings`;
      if (p.config !== undefined && (typeof p.config !== "object" || p.config === null)) return `acp.presets.${name}.config: must be an object`;
    }
  }
  return null;
}

function findProgram(word: string): string | null {
  if (isAbsolute(word)) return existsSync(word) ? word : null;
  return Bun.which(word);
}

export function loadSpecs(): { specs: Spec[]; rejected: Rejected[] } {
  const byId = new Map<string, Spec>();
  const rejected: Rejected[] = [];
  for (const [dir, origin] of [[builtinDir(), "builtin"], [externalDir(), "external"]] as const) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter(f => f.endsWith(".json")).sort()) {
      const path = join(dir, file);
      const text = readFileSync(path, "utf8");
      let raw: Record<string, unknown>;
      try { raw = JSON.parse(text) as Record<string, unknown>; } catch (error) { rejected.push({ path, reason: `For Agent Protocol spec: not JSON: ${(error as Error).message}` }); continue; }
      const why = problem(raw);
      if (why === null && raw.id !== basename(file, ".json")) { rejected.push({ path, reason: "For Agent Protocol spec: id: must match the file name" }); continue; }
      if (why !== null) { rejected.push({ path, reason: `For Agent Protocol spec: ${why}` }); continue; }
      const command = (raw.command as string[]).map(word => word.startsWith("./") || word.startsWith("../") ? resolve(dirname(path), word) : word);
      const program = findProgram(command[0]!);
      const script = command[1];
      const agent = (raw.x_for_agent_protocol_driver as Spec["x_for_agent_protocol_driver"])?.binary;
      const bridge = !program ? null
        : INTERPRETERS.has(basename(command[0]!)) && script !== undefined && isAbsolute(script) ? (existsSync(script) ? script : null) : program;
      const binary = bridge && agent !== undefined ? findProgram(agent) : bridge;
      byId.set(raw.id as string, { ...(raw as unknown as Spec), argv: program ? [program, ...command.slice(1)] : command, binary, path, origin,
        hash: createHash("sha256").update(text).digest("hex") });
    }
  }
  return { specs: [...byId.values()], rejected };
}

/** The identity a probe answer is kept under: the spec text and the binary's file (spec: acp-wire.mdx, The probe). */
export function binaryIdentity(spec: Spec): string {
  const stat = spec.binary ? statSync(spec.binary) : null;
  return createHash("sha256").update(`${spec.hash}\0${spec.binary}\0${stat?.size}\0${stat?.mtimeMs}`).digest("hex").slice(0, 32);
}

export const presetsOf = (spec: Spec): Preset[] =>
  spec.wire === "for-agent-protocol" ? [...(spec.x_for_agent_protocol_driver?.presets ?? PRESETS)] : spec.acp?.presets ? PRESETS.filter(p => spec.acp!.presets![p] !== undefined) : ["full-access"];
