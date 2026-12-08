import { homedir } from "node:os";
import type { Spec } from "./specs.ts";

const expandTilde = (value: string, home: string): string =>
  value.replace(/^~(?=\/|$)/, () => home);

/** Expand a leading `~` (the host's home) and `${NAME}` (from `lookup`) in one pass; an unset variable stays as written. */
export const expandEnv = (
  value: string,
  lookup: (name: string) => string | undefined = (name) => (Object.hasOwn(process.env, name) ? process.env[name] : undefined),
  home: string = (Object.hasOwn(process.env, "HOME") ? process.env.HOME : undefined) || homedir(),
): string =>
  value.replace(/^~(?=\/|$)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string | undefined) =>
    name === undefined ? home : (lookup(name) ?? whole));

/** The agent sees the host's environment, the spec's extra `env`, then the host's FOR_AGENT_PROTOCOL_* values; no other FOR_AGENT_PROTOCOL_* leaks in. */
export function launchEnv(spec: Pick<Spec, "env" | "x_for_agent_protocol_driver">, host: Record<string, string>): Record<string, string> {
  const base = new Map<string, string>();
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("FOR_AGENT_PROTOCOL_")) base.set(key, value);
  }
  const specEntries = new Map<string, string>();
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (!key.startsWith("FOR_AGENT_PROTOCOL_")) specEntries.set(key, value);
  }
  const home = base.get("HOME") || homedir();
  const expandVars = spec.x_for_agent_protocol_driver?.expand_env === true;
  const resolved = new Map<string, string>();

  if (expandVars) {
    const resolving = new Set<string>();
    const resolveKey = (name: string): string | undefined => {
      if (resolved.has(name)) return resolved.get(name);
      const raw = specEntries.get(name);
      if (raw === undefined || resolving.has(name)) return base.get(name);
      resolving.add(name);
      const value = expandEnv(raw, resolveKey, home);
      resolving.delete(name);
      resolved.set(name, value);
      return value;
    };
    for (const key of specEntries.keys()) resolveKey(key);
  } else {
    for (const [key, value] of specEntries) resolved.set(key, expandTilde(value, home));
  }

  const env: Record<string, string> = {};
  for (const [key, value] of base) env[key] = value;
  for (const [key, value] of resolved) env[key] = value;
  return Object.assign(env, host);
}

export interface LineProcess { write(line: string): void; stop(): Promise<void>; readonly pid: number }

export function spawnLines(argv: string[], cwd: string, env: Record<string, string>, onLine: (line: string) => void,
  onExit: (code: number | null, stderr: string) => void): LineProcess {
  const proc = Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let stderr = "";
  const drainErr = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-4096);
  })();
  const drainOut = (async () => {
    const decoder = new TextDecoder();
    let tail = "";
    for await (const chunk of proc.stdout) {
      const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
      tail = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) onLine(line);
    }
    if (tail.trim()) onLine(tail);
  })();
  const closed = (async () => {
    const code = await proc.exited;
    await Promise.race([Promise.all([drainOut, drainErr]), Bun.sleep(1000)]);
    onExit(code, stderr.trim());
  })();
  let stopping: Promise<void> | undefined;
  return {
    pid: proc.pid,
    write(line) { proc.stdin.write(line); proc.stdin.flush(); },
    stop() {
      stopping ??= (async () => {
        try { await proc.stdin.end(); } catch { /* already closed */ }
        const timer = setTimeout(() => proc.kill("SIGKILL"), 3000);
        await closed;
        clearTimeout(timer);
      })();
      return stopping;
    },
  };
}
