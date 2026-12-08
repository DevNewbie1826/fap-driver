# for-agent-protocol-driver

A thin For Agent Protocol host with one universal ACP driver. A caller creates a thread on an agent, sends it messages, waits on a receipt and reads the answer. The same calls work for every agent below. Four of them attach through ACP with one spec file each and no per-agent code. Aside, which has no ACP, goes through one small converter that speaks the For Agent Protocol wire.

| Agent | Spec | Launches | Wire |
|---|---|---|---|
| Claude Code (`claude`) | [agents/claude.json](agents/claude.json) | `claude-agent-acp` | ACP |
| Codex (`codex`) | [agents/codex.json](agents/codex.json) | `codex-acp` | ACP |
| OpenCode (`opencode`) | [agents/opencode.json](agents/opencode.json) | `opencode acp` | ACP |
| Antigravity (`agy`, 1.5 or newer) | [agents/agy.json](agents/agy.json) | `agy --mode=default acp` | ACP |
| Aside (`aside`) | [agents/aside.json](agents/aside.json) | `bun agents/aside-for-agent-protocol.ts` (wraps `aside exec --json`) | For Agent Protocol |

It needs [Bun](https://bun.sh) 1.4 or newer and no packages at run time.

## Run it

```sh
git clone https://github.com/DevNewbie1826/for-agent-protocol-driver && cd for-agent-protocol-driver
bun src/cli.ts call harnesses            # which agents this machine can run, and why not
# opencode "probe_failed" with "Database is not empty..."? Apply the opencode note under "Each agent" first.
echo '{"harness":"opencode","prompt":"Reply with: pong"}' | bun src/cli.ts call thread_create -
```

The create answers the thread and, under `prompt`, the turn's receipt. Run `prompt.watch_command`: it prints one line per event and exits after `idle`. Then read the turn:

```sh
echo '{"thread":"opencode-1a2b3c4d","wait_ms":120000}' | bun src/cli.ts call thread_read -
```

From code:

```ts
import { connect } from "./src/sdk.ts"
const forAgentProtocol = connect()
const made = await forAgentProtocol.thread_create({ harness: "agy", prompt: "Summarize README.md" })
const read = await forAgentProtocol.thread_read({ thread: made.thread.thread, wait_ms: 120_000 })
console.log(read.turn.status, read.turn.response)
await forAgentProtocol.thread_close({ thread: made.thread.thread })
```

### Each agent

- **opencode**: install OpenCode and configure a provider for it as usual. `bun src/cli.ts call harnesses` shows it available once `opencode acp` answers `initialize`. If it reads `probe_failed` with `probe_error` "Database is not empty and has no session table", leave OpenCode's database alone. Give it a fresh data folder, the same one on every call (the agent inherits the call's environment), and ask the probe again:

  ```sh
  export XDG_DATA_HOME=$(mktemp -d)
  export OPENCODE_DB=opencode.db   # a relative name lands in the fresh folder, past any OPENCODE_DB override, a .env one included
  bun src/cli.ts call harnesses '{"refresh":true}'   # opencode now reads "available": true
  ```

  A fresh data folder holds none of OpenCode's saved logins. Configure the provider in OpenCode's config file, with its key from an environment variable, or run `opencode auth login` with the same `XDG_DATA_HOME`.
- **agy**: Antigravity CLI 1.5 or newer, signed in once (`agy` interactively). A thread on an agent that isn't signed in ends its turn `error` with `error_kind: "auth_required"`.

  Several agy accounts: agy keeps its sign-in under `$HOME/.gemini`, so give each account its own home folder, sign it in there once (`HOME=~/.agy-accounts/work agy`), and add one spec per account under `~/.config/for-agent-protocol-driver/drivers/` that copies [agents/agy.json](agents/agy.json) with its own `id` and `env.HOME`. A spec's `env` value may start with `~` (expanded to the host's home), so the file holds no machine's own paths; to also expand `${NAME}` in `env` values, add `"x_for_agent_protocol_driver": { "expand_env": true }` (resolved against the spec's own `env` first and then the host's environment, with a self-reference reading the host's value and an unset variable left as written). A thread then picks the account by harness, `{"harness":"agy-work","prompt":"..."}`:

  ```json
  { "for-agent-protocol": 1, "id": "agy-work", "label": "Antigravity CLI (work)", "wire": "acp",
    "command": ["agy", "--mode=default", "acp", "--disable-telemetry", "--log-file", "/dev/null"],
    "env": { "AGY_CLI_DISABLE_AUTO_UPDATE": "1", "HOME": "~/.agy-accounts/work" },
    "acp": { "versions": [1], "reasoning": ["low", "medium", "high", "xhigh"] } }
  ```
- **claude**: install the ACP adapter, `npm i -g @agentclientprotocol/claude-agent-acp`, with Claude Code signed in. Presets: `full-access` (mode `default`, the host answers every permission request), `accept-edits` (`acceptEdits`), `read-only` (`plan`).
- **codex**: install the ACP adapter, `npm i -g @agentclientprotocol/codex-acp`, with Codex signed in. Preset: `full-access` (mode `agent-full-access`). `reasoning` sets its `reasoning_effort` (`low` to `ultra`; a model may take fewer). The older `@zed-industries/codex-acp` offers no such mode, so its turns end `error` with `error_kind: "mode_not_found"`.
- **aside**: run the host on the Mac where the Aside app is signed in, with `aside` on `PATH`. The converter starts `aside exec --json` per turn and continues the session with `aside session resume`. Interrupt maps to `aside session stop`, and a steer to `aside session steer` once the session id is known (from a resumed turn). Aside prints nothing until its final answer, so a turn shows only its final text. It offers the `full-access` preset only, the one the converter can enforce.
- **your own agent**: put a spec file `<id>.json` in `~/.config/for-agent-protocol-driver/drivers/` (or the folder `FOR_AGENT_PROTOCOL_DRIVER_DRIVERS` names). A word in `command` starting with `./` or `../` is resolved against the spec's folder. A bridge on the For Agent Protocol wire can name the agent it drives and the presets it really enforces in this host's own block, `"x_for_agent_protocol_driver": { "binary": "aside", "presets": ["full-access"] }`: `harnesses` then finds that binary, not the bridge. [examples/echo.json](examples/echo.json) attaches the For Agent Protocol minimal echo agent:

```sh
FOR_AGENT_PROTOCOL_DRIVER_DRIVERS=$PWD/examples bun src/cli.ts call thread_create '{"harness":"echo","prompt":"hi"}'
```

### For agents

[skills/for-agent-protocol/SKILL.md](skills/for-agent-protocol/SKILL.md) is a skill that teaches any coding agent to use this host. It covers handing a job to another agent, waiting on the receipt, reading the answer, permissions and failures.

## What it implements

The core every For Agent Protocol host must offer (the specification's `docs/protocol/schema.mdx`, "What a host must offer"):

- `harnesses`, `thread_create`, `thread_send`, `thread_read`, `thread_list`, `thread_interrupt`, `thread_close`, and `request_answer`, which the ACP wire needs. Every call answers `{ kind: "ok", ... }` or `{ kind: "error", error: { code, message, next_action?, details? } }`.
- Receipts with `result_path`, `events_path` and `watch_command`, and idempotency keys on create and send.
- Follow-ups queue behind the running turn and run one at a time. `delivery: "auto"` steers where the harness lists `steer: true`.
- The permission presets each spec maps. The preset answers an agent's permission request at once by default, picking `allow_once` and never `allow_always`. With `requests: "wait"` or `{ answer_ms }` a caller answers it through `request_answer`. Each request is logged as a `request` and `request_resolved` pair.
- `model` and `reasoning` on `thread_create`, described by each `harnesses` row's `capabilities` (`presets`, `reasoning`, `models`). `capabilities.models` reads `"free"` and `model` passes through; on an ACP harness, an unlisted model ends the first turn `error` with `error_kind: "model_not_found"` and `turn.error` naming the models the agent takes (other wires pass `model` to the agent as is). `reasoning` must be in `capabilities.reasoning` (empty means none; any other value is refused with `unsupported`, `details.reason: "reasoning_unsupported"` and `details.supported`), and on ACP sets the agent's thought-level option when the session opens.
- `skills` on `thread_create`, a list of absolute, existing, readable paths, each a `SKILL.md` file or a folder holding a readable `SKILL.md` on the agent's machine (otherwise refused with `invalid_arguments` naming the path and why). The host copies nothing and adds no per-harness folders: for every harness, it puts one short instruction once, at the start of the first turn that reaches the agent (the create's `prompt`, or the first `thread_send` when there is none), listing the paths for the agent to read first and follow (for a folder, its `SKILL.md` and the files it points to). Over ACP, the host also serves reads of those paths outside the thread's folder. `thread_read` and `thread_list` show `skills` and `handed_skills`.
- The For Agent Protocol wire (`hello`/`prompt`/`steer`/`abort`, a `session` frame resumes the next process) and the ACP wire, version 1. On ACP the host probes `initialize`; opens, resumes or loads sessions; sets the preset's mode and config options and the model; and maps `session/update` to events. It maps stop reasons to turn statuses, sends `session/cancel` on interrupt and `session/close` on stop, and serves `fs/read_text_file` and `fs/write_text_file` inside the thread's folder. An interrupt while a session opens withdraws the host's request with `$/cancel_request`, and a request the agent withdraws resolves `cancelled` and is answered `-32800`.

State lives in `~/.local/state/for-agent-protocol-driver` (`FOR_AGENT_PROTOCOL_DRIVER_STATE`): `threads/<id>/thread.json`, `events.ndjson` and `turns/<turn>/result.json`. Each thread runs its turns in a background runner (`src/runner.ts`) that exits when the queue is empty. A thread is seen only from its workspace, the folder `FOR_AGENT_PROTOCOL_DRIVER_WORKSPACE` names or else the current folder, unless a call passes `all_scope: true`.

A thread keeps the hash of its harness's spec file. Editing that file, or updating to a version that changes it, makes the harness's open threads answer `driver_changed`, so finish or close them before updating.

### Left out, and answered as such

Kept thin on purpose. Every part below is refused with `unsupported` and a `details.reason` or `details.op`, never ignored:

- The optional ops (`thread_retract`, `thread_set_model`, `thread_rename`, `models`, `sessions`, `account_login`, `fleet`, `devices` and the rest), other machines (links), and the terminal wire (a spec with `wire: "terminal"` is listed under `rejected`).
- `thread_create` fields beyond the basics (`content`, `alias`, `fork_from`, `json_schema`, `mcp_servers`, `add_dirs`, `system_prompt`, `checks` and so on).
- ACP v2: a spec that lists version 2 gets an `acp-v2` surface marked `available: false` (`acp_v2_unsupported`). ACP terminals (the host doesn't declare `terminal`), elicitation, steering an ACP agent, and events vocabulary 2 (the stream is vocabulary 1, plus the `request` pair).

Where the spec disagrees with itself, this host picks one reading:

- A frame that arrives after its turn ended is dropped, as `events.mdx` "Rules of the stream" and `overview.mdx` say, not carried into the next turn as `prompt-turn.mdx` "Ending a turn" says.
- `wire` takes `for-agent-protocol` and `acp`, the two values `spec-files.mdx` lists (this host spells the first one out in full). `errors.mdx` names only the first one and `terminal`.

## Tests

```sh
bun test
```

The tests drive the host through the SDK against a stand-in ACP agent ([test/fixtures/fake-acp.ts](test/fixtures/fake-acp.ts)) and a stand-in For Agent Protocol agent. They cover session resume, an interrupt during a slow `session/load`, withdrawn requests, receipt addresses, the v2 surface, bridge discovery, permission presets and `request_answer`, file reads inside the root, interrupt, follow-up and steer, close, `watch_command`, and the refusals.

## License

Parts are adapted from [ovis](https://github.com/ovis-sh/ovis) (MIT) and the For Agent Protocol examples by Sisyphus Labs (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
