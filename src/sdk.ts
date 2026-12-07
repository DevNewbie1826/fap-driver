import { follow, type FollowOptions } from "./events.ts";
import { call, OPS, type Result } from "./ops.ts";
import { allThreads } from "./state.ts";

type Params = Record<string, unknown>;
type Op = (params?: Params) => Promise<Result & Record<string, any>>;
export interface Client {
  harnesses: Op; thread_create: Op; thread_send: Op; thread_read: Op; thread_list: Op;
  thread_interrupt: Op; thread_close: Op; request_answer: Op;
  call(op: string, params?: Params): Promise<Result & Record<string, any>>;
  events(options: FollowOptions & { thread: string; all_scope?: boolean }): AsyncGenerator<Record<string, unknown>>;
}

/** A client of the host on this machine. Threads live in FOR_AGENT_PROTOCOL_DRIVER_STATE; calls run in this process,
 * and each thread's turns run in its own background runner. */
export function connect(): Client {
  const client: Record<string, unknown> = { call: (op: string, params: Params = {}) => call(op, params) };
  for (const op of Object.keys(OPS)) client[op] = (params: Params = {}) => call(op, params);
  client.events = async function* (options: FollowOptions & { thread: string; all_scope?: boolean }) {
    const read = await call("thread_read", { thread: options.thread, all_scope: options.all_scope, limit: 1 });
    if (read.kind === "error") throw Object.assign(new Error(read.error.message), read.error);
    const id = (read.thread as { thread: string }).thread;
    if (!allThreads().some(t => t.thread === id)) throw new Error(`No thread ${id}.`);
    yield* follow(id, options);
  };
  return client as unknown as Client;
}
