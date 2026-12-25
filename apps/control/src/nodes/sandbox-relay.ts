import { leaseLine, type Renew } from "./node-lease"
import { unavailable } from "./protocol"
import { sandboxSnapshot } from "./sandbox-grant"
import { dockerCLI, dockerEnv } from "./supervisor"

// Keep the listener in the container's network namespace. Only fixed
// markers are read from this untrusted process. The node chooses the hash.
export async function sandboxRelay(id: string, requestHash: string) {
  const child = Bun.spawn(
    [
      ...dockerCLI,
      "exec",
      "-i",
      id,
      "bun",
      "/opt/open-bot/completion.ts",
      requestHash,
    ],
    {
      env: dockerEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 125000,
      killSignal: "SIGKILL",
    },
  )
  const reader = child.stdout.getReader()
  const close = () => {
    child.kill("SIGKILL")
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (
      (await Promise.race([
        leaseLine(reader),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(unavailable()), 5000)
        }),
      ])) !== "ready"
    )
      throw unavailable()
  } catch {
    close()
    throw unavailable()
  } finally {
    clearTimeout(timer)
  }
  let pending = false
  let failed = false
  void leaseLine(reader)
    .then((line) => {
      if (line !== "request") throw unavailable()
      pending = true
    })
    .catch(() => {
      failed = true
    })
  const renew = completionRenewals(
    () => {
      if (failed || child.exitCode !== null) throw unavailable()
      return pending
    },
    async (response) => {
      pending = false
      await child.stdin.write(response)
      await child.stdin.end()
    },
  )
  return { close, renew }
}

// A guest may already be waiting when the daemon becomes healthy. Confirm
// running placement with control before forwarding even that first request.
export function completionRenewals(
  pending: () => boolean,
  deliver: (data: string) => Promise<void>,
) {
  let announced = false
  return async (ask: Renew) => {
    if (!pending() || !announced) {
      announced = await ask("running")
      return announced
    }
    let response = ""
    if (
      !(await ask("completion", (value) => {
        response = value
      }))
    )
      return false
    if (response !== "wait") {
      if (
        sandboxSnapshot(Buffer.from(response, "base64").toString("utf8"))
          .payload !== response
      )
        throw unavailable()
      await deliver(response)
    }
    return true
  }
}
