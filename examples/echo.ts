#!/usr/bin/env bun
// A complete For Agent Protocol agent: frames in on stdin, frames out on stdout, logs on stderr.
const emit = (frame: object): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

// Resume the conversation the previous process named, or start a new one.
const session = process.env["FOR_AGENT_PROTOCOL_SESSION"] ?? crypto.randomUUID()

type Turn = { readonly steers: string[]; readonly stop: () => void; aborted: boolean }
let active: Turn | undefined

const run = async (id: string, message: string): Promise<void> => {
  const { promise: stopped, resolve: stop } = Promise.withResolvers<void>()
  const turn: Turn = { steers: [], stop, aborted: false }
  active = turn
  emit({ type: "ack", id, status: "active" })
  emit({ type: "session", id: session })

  // The work. A real agent calls its model and tools here. This one waits half a second,
  // so a steer or an abort has a running turn to land in.
  await Promise.race([Bun.sleep(500), stopped])

  active = undefined
  if (turn.aborted) {
    emit({ type: "turn_ended", status: "interrupted" })
    return
  }
  const text = `echo: ${message}${turn.steers.map((steer) => ` steer: ${steer}`).join("")}`
  emit({ type: "assistant", text })
  emit({ type: "usage", input_tokens: 10, output_tokens: 5 })
  emit({ type: "turn_ended", status: "success", response: text })
}

for await (const line of console) {
  if (line.trim() === "") continue
  const frame = JSON.parse(line)
  switch (frame.type) {
    case "hello":
      emit({ type: "ready", id: frame.id })
      break
    case "prompt":
      void run(frame.id, frame.message)
      break
    case "steer": {
      const turn = active
      if (turn !== undefined) turn.steers.push(frame.message)
      emit({ type: "ack", id: frame.id, status: turn === undefined ? "not_applied" : "applied" })
      break
    }
    case "abort":
      if (active !== undefined) {
        active.aborted = true
        active.stop()
      }
      break
    default:
      emit({ type: "notice", text: `unknown frame ${line}` })
  }
}
