import { leaseLine, type Renew } from "./node-lease"
import { unavailable } from "./protocol"
import { sandboxSnapshot } from "./sandbox-grant"
import { dockerCLI, dockerEnv } from "./supervisor"

function connect(id: string, hash: string) {
  return Bun.spawn(
    [...dockerCLI, "exec", "-i", id, "bun", "/opt/open-bot/turn.ts", hash],
    {
      env: dockerEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 45000,
      killSignal: "SIGKILL",
    },
  )
}

// The node sends no guest text or session IDs to control. The two markers
// request the preapproved call and acknowledge the local daemon response.
export function sandboxTurn(id: string, requestHash: string) {
  let child: ReturnType<typeof connect> | undefined
  let state:
    | "initial"
    | "ready"
    | "waiting"
    | "requested"
    | "delivered"
    | "confirmed"
    | "failed" = "initial"
  async function run(request: string) {
    const peer = connect(id, requestHash)
    child = peer
    const reader = peer.stdout.getReader()
    await peer.stdin.write(`${request}\n`)
    await peer.stdin.flush()
    if ((await leaseLine(reader)) !== "request") throw unavailable()
    state = "requested"
    const marker = await leaseLine(reader)
    if (
      marker !== "confirmed" ||
      !delivered() ||
      !(await reader.read()).done ||
      (await peer.exited) !== 0
    )
      throw unavailable()
    state = "confirmed"
  }
  function requested() {
    return state === "requested"
  }
  function delivered() {
    return state === "delivered"
  }
  return {
    close() {
      child?.kill("SIGKILL")
    },
    async renew(ask: Renew) {
      if (state === "initial") {
        state = "ready"
        return ask("running")
      }
      if (state === "ready") {
        let request = ""
        if (
          !(await ask("turn", (data) => {
            request = data
          }))
        )
          return false
        const snapshot = sandboxSnapshot(
          Buffer.from(request, "base64").toString("utf8"),
        )
        if (snapshot.payload !== request || snapshot.inputHash !== requestHash)
          throw unavailable()
        state = "waiting"
        void run(request).catch(() => {
          state = "failed"
        })
        return true
      }
      if (state === "requested") {
        let result = ""
        if (
          !(await ask("completion", (data) => {
            result = data
          }))
        )
          return false
        // A malformed or lost confirmation can fail the reader while the
        // controller is answering. Never move a failed turn back to delivered.
        if (!requested()) return true
        if (result !== "wait") {
          if (
            !child ||
            sandboxSnapshot(Buffer.from(result, "base64").toString("utf8"))
              .payload !== result
          )
            throw unavailable()
          state = "delivered"
          await child.stdin.write(`${result}\n`)
          await child.stdin.end()
        }
        return true
      }
      if (state === "confirmed" || state === "failed") {
        if (await ask(state)) throw unavailable()
        return false
      }
      return ask("running")
    },
  }
}
