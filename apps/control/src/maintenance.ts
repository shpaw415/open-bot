import { names } from "./env"
import { docker } from "./shell"

// This snapshot is only a prefilter. Recheck actual state immediately before
// a lifecycle change. A failed listing must never mean "all desktops down".
export async function desktopInventory(run = docker) {
  const output = await run(
    [
      "ps",
      "-a",
      "--filter",
      "name=^/ob-oc-",
      "--format",
      "{{.Names}} {{.State}}",
    ],
    undefined,
    15_000,
  )
  const states = new Map<string, string>()
  for (const line of output.trim().split("\n")) {
    const [name, state] = line.split(" ")
    if (name && state) states.set(name, state)
  }
  return (userId: string) => states.get(names(userId).opencode)
}

// Slow probes never overlap the same sweep. A failed account does not
// prevent later ones being visited, and retries back off to five minutes.
export function accountSweep(
  work: (userId: string) => Promise<void>,
  report: (error: unknown) => void = console.error,
) {
  const failures = new Map<string, { after: number; delay: number }>()
  let busy = false
  return async (accounts: { userId: string }[]) => {
    if (busy) return
    busy = true
    try {
      const pending = new Set(accounts.map((row) => row.userId))
      for (const id of failures.keys())
        if (!pending.has(id)) failures.delete(id)
      const queue = pending.values()
      async function drain() {
        for (const id of queue) {
          const failure = failures.get(id)
          if (failure && failure.after > Date.now()) continue
          try {
            await work(id)
            failures.delete(id)
          } catch (error) {
            const delay = Math.min((failure?.delay ?? 30_000) * 2, 300_000)
            failures.set(id, { after: Date.now() + delay, delay })
            report(error)
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(4, pending.size) }, drain),
      )
    } finally {
      busy = false
    }
  }
}
