import type { Preset, Usage } from "../state.ts";

export type ApprovalKind = "command" | "file_change" | "permission";
export interface PermissionOption { option_id: string; name: string; option_kind: string }
export interface PermissionAsk { title: string; approval_kind: ApprovalKind; options: PermissionOption[]; subject?: Record<string, unknown> }
export type PermissionAnswer = { option_id: string } | { cancelled: true };

/** What a wire reports while a turn runs; the runner turns it into stored events and the turn's result. */
export interface TurnSink {
  text(chunk: string): void;
  thinking(text: string): void;
  notice(text: string): void;
  toolStart(id: string, name: string, input: unknown): void;
  toolEnd(id: string, output: string, failed: boolean): void;
  usage(usage: Partial<Usage>, cost_usd?: number): void;
  session(id: string, file?: string): void;
  /** The agent answered this turn's prompt, so the prompt reached it. */
  delivered(): void;
  /** `withdrawn` fires when the agent withdraws the request; it then resolves `cancelled`. */
  permission(ask: PermissionAsk, withdrawn?: AbortSignal): Promise<PermissionAnswer>;
}

export interface Outcome {
  status: "success" | "error" | "interrupted" | "canceled";
  response?: string; error?: string; error_kind?: string; harness_status?: string; next_action?: string;
}

export interface WireContext {
  thread: string; cwd: string; model: string; reasoning?: string; preset: Preset;
  skills?: string[]; session_id?: string; session_file?: string;
}

export type Steering = "applied" | "not_applied" | "uncertain";

export class WireError extends Error {
  constructor(message: string, readonly kind?: string, readonly next_action?: string) { super(message); }
}

export interface Wire {
  /** The agent's own session id once the wire knows it, for the next runner to resume. */
  readonly session?: string;
  /** Set when the wire could not continue the earlier session and opened a fresh one. */
  readonly notice?: string;
  turn(turnId: string, message: string, sink: TurnSink): Promise<Outcome>;
  abort(): void;
  /** `uncertain`: the turn ended before the agent answered, so the steer may or may not have reached it. */
  steer(message: string): Promise<Steering>;
  stop(): Promise<void>;
}

/** The preset's own answer to a request, by approval kind (spec: requests.mdx, Who may allow what). */
export const presetAllows = (preset: Preset, kind: ApprovalKind): boolean =>
  preset === "full-access" || (preset === "accept-edits" && kind === "file_change");
