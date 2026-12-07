---
name: for-agent-protocol
description: Hand work to a coding agent (Claude Code, Codex, OpenCode, Antigravity agy, Aside) in the background through the for-agent-protocol-driver For Agent Protocol host, then wait for and read its answer. Use when asked to delegate a task to another agent, run an agent in the background, "ask agy/codex/claude/opencode/aside to ...", start/steer/interrupt/close an agent thread, or check which agents this machine can run.
---

# for-agent-protocol: run coding agents through the for-agent-protocol-driver host

for-agent-protocol-driver is a small [For Agent Protocol](https://github.com/sisyphuslabs/f%61p) host. You create a **thread** on an agent (a **harness**), send it messages, and wait on a **receipt** until the turn ends. Then you read the answer. The calls are the same for every agent.

## Setup

- Install [Bun](https://bun.sh) 1.4 or newer. Nothing else is needed.
- `FOR_AGENT_PROTOCOL` below is the root of the for-agent-protocol-driver repository, two folders above this file:

```sh
FOR_AGENT_PROTOCOL=/path/to/for-agent-protocol-driver
bun "$FOR_AGENT_PROTOCOL/src/cli.ts" call harnesses
```

- Every call prints one JSON answer. The exit code is `0` when it answers `{"kind":"ok",...}` and `1` when it answers `{"kind":"error","error":{"code","message","next_action?","details?"}}`.
- Pass parameters as one JSON object: as the argument after the op (`call thread_read '{"thread":"summary"}'`), or on stdin with `-` as that argument (`echo '{...}' | bun "$FOR_AGENT_PROTOCOL/src/cli.ts" call thread_read -`). With no argument the call takes `{}` and never reads stdin.
- Run every call **from the same folder**. A thread belongs to the folder (workspace) it was created in. From another folder a call answers `scope_denied` unless you pass `"all_scope": true`. Set `FOR_AGENT_PROTOCOL_DRIVER_WORKSPACE=<folder>` to pin the workspace.
- Thread state lives in `~/.local/state/for-agent-protocol-driver` unless `FOR_AGENT_PROTOCOL_DRIVER_STATE=<folder>` names another. That covers threads, events, results and cached agent probes. Set it for every call of a job (`export FOR_AGENT_PROTOCOL_DRIVER_STATE=...`): a call without it looks in the default folder and won't find the threads.

## Choose a harness

`harnesses` lists every agent the host knows. Use a row only when it reads `"available": true`. `available` means the agent's program was found and, for an ACP agent, it answered its last `initialize` probe. It does **not** check sign-in, so an available agent can still fail its first turn with `error_kind: "auth_required"` (see Signing in).

When a row is unavailable, each surface's `reason` says why and its `next_action` says what to do. Common reasons: `binary_not_found` (install the agent) and `probe_failed` (read `probe_error`). The probe answer is cached; pass `{"refresh":true}` after fixing the cause.

OpenCode with `probe_error` "Database is not empty and has no session table": its local database is in a state `opencode acp` can't open. Leave that database alone and give OpenCode a fresh data folder for these calls. Use the same value on every call, because the agent inherits the call's environment:

```sh
export XDG_DATA_HOME=$(mktemp -d)
export OPENCODE_DB=opencode.db   # a relative name lands in the fresh folder, past any OPENCODE_DB override, a .env one included
bun "$FOR_AGENT_PROTOCOL/src/cli.ts" call harnesses '{"refresh":true}'   # opencode now reads "available": true
```

A fresh data folder holds none of OpenCode's saved logins. Configure the provider in OpenCode's config file, with its key from an environment variable, or run `opencode auth login` with the same `XDG_DATA_HOME`.

| harness | agent | needs on this machine |
|---|---|---|
| `claude` | Claude Code over ACP | `claude-agent-acp` on `PATH`, Claude Code signed in |
| `codex` | Codex over ACP | `codex-acp` on `PATH`, Codex signed in |
| `opencode` | OpenCode over ACP | `opencode` on `PATH`, a provider configured |
| `agy` | Antigravity CLI over ACP | `agy` 1.5 or newer, signed in; offers only `full-access` (see Permission levels) |
| `aside` | Aside browser agent | the Aside app and `aside` CLI, signed in |

Each row's `capabilities` says what it takes:
- `presets`: the permission levels it offers.
- `steer`: whether a message can go into a running turn.
- `resume`: whether a later turn continues the same conversation.

### Signing in

The host never signs an agent in. Do it once per machine with the agent's own login, then send again:

| harness | sign in with |
|---|---|
| `claude` | `claude` (it opens a browser login on first run), or `claude auth login`, or set `ANTHROPIC_API_KEY` |
| `codex` | `codex login` (browser), `codex login --device-auth` on a machine without a browser, or `printenv OPENAI_API_KEY \| codex login --with-api-key` |
| `opencode` | `opencode auth login`, or a provider with its key in OpenCode's config |
| `agy` | a person runs `agy` once and signs in with Google (a personal or Google Cloud account). The account may also need a one-time verification; until then every answer is the text "Verification Required". Without a person, use a Gemini API key instead: put `{"modelProvider":"gemini"}` in `~/.gemini/antigravity-cli/settings.json` and set `GEMINI_API_KEY` in the environment of every call. The key alone, without that setting, still answers `auth_required` |
| `aside` | `aside login`, confirmed in the Aside app (Settings > Account > Devices) |

Browser and OAuth logins need a person. An agent running headless can't complete them by itself, so ask the user to sign the agent in, or use an API-key method where the agent offers one.

## Choose a model and thinking level

Run `harnesses` and read each row's `capabilities` (`presets`, `reasoning`, `models`).

- `model`: `capabilities.models` reads `"free"`: the host passes `model` through. On an ACP harness, when the agent does not list that model, the first turn ends `error` with `error_kind: "model_not_found"`, and `turn.error` names the models the agent takes, so a call with a wrong model shows the valid ones (other wires pass `model` to the agent as is).
- `reasoning`: `thread_create` takes `reasoning`, a thinking level. `capabilities.reasoning` lists the levels that harness takes; an empty list means it takes none. A level not listed is refused with `unsupported`, `details.reason: "reasoning_unsupported"` and `details.supported` (the list). On an ACP harness, the host sets the agent's thought-level option to that value when the session opens.

```sh
echo '{"harness":"agy","name":"summary","model":"<a model the agent lists>","reasoning":"low","prompt":"Summarize README.md."}' |
  bun "$FOR_AGENT_PROTOCOL/src/cli.ts" call thread_create -
```

## Hand skills to the agent

`thread_create` takes `skills`, a list of absolute paths, each a `SKILL.md` file or a folder holding a readable `SKILL.md`. Each path must be absolute, exist, be readable and point to a `SKILL.md` file or a folder with one; otherwise the create is refused with `invalid_arguments` and a message naming the path and why.

The host copies nothing and adds no per-harness folders: it puts one short instruction once, at the start of the first turn that reaches the agent (the create's `prompt`, or the first `thread_send` when the create has no prompt), telling the agent to read those files first and follow them (for a folder, its `SKILL.md` and the files it points to), with the paths listed. It works the same for every harness. The agent must be able to read those paths, so they must be on the agent's machine; over ACP, the host also serves reads of those paths outside the thread's folder.

`thread_read` and `thread_list` show the thread's `skills` list and `handed_skills`, its count.

```sh
echo '{"harness":"agy","name":"review","skills":["/abs/path/to/SKILL.md","/abs/path/to/skill-folder"],"prompt":"Review the diff."}' |
  bun "$FOR_AGENT_PROTOCOL/src/cli.ts" call thread_create -
```

## Hand a job to an agent and read the result

```sh
# 1. Create a thread with the first prompt. The answer's "prompt" is the turn's receipt.
echo '{"harness":"agy","name":"summary","prompt":"Summarize README.md in three bullet points."}' |
  bun "$FOR_AGENT_PROTOCOL/src/cli.ts" call thread_create -

# 2. Wait for the turn to end: run the receipt's watch_command (prompt.watch_command).
#    It prints one line per event and exits after "idle". Run it in the background if you have other work.
#    Lines: turn_started, tool, assistant, request, turn_ended <turn> <status> <answer or error>, idle

# 3. Read the answer.
echo '{"thread":"summary"}' | bun "$FOR_AGENT_PROTOCOL/src/cli.ts" call thread_read -
```

Instead of step 2, you can block in one call: `{"thread":"summary","wait_ms":600000}` waits up to 10 minutes for the turns to end, then reads. The answer's `wait.ended` says whether they did.

In the read:
- `turn.status` is the newest turn's status: `success`, `error`, `interrupted`, `canceled` or `lost`. While it runs it is `queued` or `running`.
- `turn.response` is the agent's answer, and `turn.error` says what went wrong. Some agents write file references as markdown links, such as `[README.md](file:///abs/path/README.md)` from agy. Strip or rewrite them if you need plain text.
- `items` holds the transcript.

To follow up, send another message. It answers a new receipt; wait on it the same way before you read or close. On an agent with `resume: true` the next turn continues the same conversation, even after the agent process has stopped.

```sh
echo '{"thread":"summary","message":"Now list the open questions."}' | bun "$FOR_AGENT_PROTOCOL/src/cli.ts" call thread_send -
```

When you are done, close the thread. Check `closed` in the answer, not only the exit code. While a turn is still running, a plain close answers `"closed": false, "reason": "turn_running"`. Then wait for the turn first, pass `"graceful": true` to let it finish, or pass `"force": true` to stop it.

```sh
echo '{"thread":"summary"}' | bun "$FOR_AGENT_PROTOCOL/src/cli.ts" call thread_close -
```

## The calls

| op | what it does | main parameters |
|---|---|---|
| `harnesses` | List agents and what each offers | `refresh` (ask each agent again) |
| `thread_create` | Start a thread, and its first turn when `prompt` is given | `harness` (required), `prompt`, `name`, `cwd`, `model`, `reasoning`, `skills`, `permission_preset`, `requests`, `idempotency_key` |
| `thread_send` | Send a message: a new turn, a follow-up queued behind the running turn, or a steer into it | `thread`, `message`, `delivery` (`auto`, `follow_up` or `steer`), `expected_turn_id`, `idempotency_key` |
| `thread_read` | Read the thread, its transcript and newest turn | `thread`, `wait_ms` (1 to 600000), `limit`, `view` (`messages` or `full`) |
| `thread_list` | List threads of this workspace | `state`, a list of `running`, `idle`, `archived` (default `["running","idle"]`; pass `["archived"]` to find closed threads), `all_scope` |
| `thread_interrupt` | Stop the running turn (it ends `interrupted`) | `thread`, `turn_id` |
| `thread_close` | Stop the agent and archive the thread | `thread`, `graceful`, `force`, `wait_ms` |
| `request_answer` | Answer an agent's permission request | `thread`, `request_id`, `option_id` |

- `thread` takes the thread id, its `name`, 8 or more leading characters of the id, or a receipt's `address`.
- An unknown parameter is refused with `invalid_arguments`. A parameter this host doesn't offer, such as `fork_from` or `content`, is refused with `unsupported` and a `details.reason`.

## Receipts

`thread_create` (under `prompt`) and `thread_send` answer a receipt:
- `turn_id`
- `delivery`: `new_turn`, `follow_up`, `steer`, or `uncertain` (a steer that may or may not have reached the turn)
- `result_path`: the turn's `result.json`, written once when the turn ends
- `events_path`
- `watch_command`
- `address`

Wait on `watch_command`, not on a sleep loop: it still prints the turn when armed after the turn ended. It is a shell command that starts with an environment assignment (`FOR_AGENT_PROTOCOL_DRIVER_STATE='...' bun ...`). Run it through a shell: `sh -c "$watch_command"`, and for a time limit `timeout 600 sh -c "$watch_command"`. Passed straight to `timeout` or `exec`, it exits 127. Or skip it and block with `thread_read` and `wait_ms`. A queued turn dropped before it started (by a forced close) never runs, so its watch prints only `idle`. Read its `result_path`, or `thread_read`, which says `canceled`.

A steer that is still unsettled after 10 s answers `{"delivery":"steer","status":"pending","receipt_path":...}`. The file at `receipt_path` later says where it went. Do not resend it.

## Permission levels

`permission_preset` sets how much an agent may do without asking. You can only pick a preset the harness lists in `capabilities.presets`. Any other is refused with `unsupported` and `details.supported`. A harness that lists only `full-access`, such as agy, can't be run restricted: a create without a preset runs `full-access`, and `"read-only"` is refused. Give such an agent only jobs you would let it do with full access.

| preset | the host allows without asking |
|---|---|
| `full-access` | commands, file changes and other permissions (the default when offered) |
| `accept-edits` | file changes only |
| `auto`, `read-only` | nothing; every request is declined |

By default the preset answers each permission request at once. To answer them yourself:
1. Create the thread with `"requests":"wait"`, which waits for an answer, or `"requests":{"answer_ms":60000}`, after which the preset answers.
2. Each pending request appears in `thread_read` under `requests` and as a `request` line in the watch.
3. Answer it: `{"thread":"summary","request_id":"r001-t0001","option_id":"<one of its options>"}` to `request_answer`.

## When something fails

Act on `error.next_action` when it is present.

| you see | meaning | do |
|---|---|---|
| `invalid_arguments` | a parameter is missing, mistyped or unknown (`details.accepted` lists the names) | fix the call |
| `harness_unavailable` | the agent's program isn't installed, or its first answer failed | install it; check `harnesses` |
| `unsupported` | the harness lacks that preset, steer, surface or parameter (`details.supported`, `details.reason`) | choose what it lists, e.g. `delivery: "follow_up"` instead of a steer |
| `not_found`, `ambiguous_target` | the `thread` value matched nothing, or several threads | use `thread_list`, or the whole id |
| `scope_denied` | the thread was created from another folder | run from that folder, or pass `"all_scope": true` |
| `name_conflict` | a live thread already has that name | choose another name |
| `idempotency_conflict` | the key was used with other arguments | use a new key |
| `closed` | the thread is archived. Its name is freed at close, so address it by its id; a name answers `not_found` | create a new thread |
| `message_too_large` | over 32768 bytes | put the text in a file and name the file |
| turn `error` with `error_kind: "auth_required"` | the agent isn't signed in on this machine (even though `harnesses` shows it available) | sign it in (see Signing in), then send again |
| turn `error` with `harness_status` | the agent stopped early (`refusal`, `max_tokens`, ...) | read `turn.error`; rephrase or split the task |
| turn `lost` | the host's background runner died mid-turn | send the message again |

A turn that is stuck can be stopped with `thread_interrupt`. `thread_close` with `"force":true` stops it and drops any queued turns.
