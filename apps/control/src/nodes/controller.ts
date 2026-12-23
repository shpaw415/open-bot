import type { Db } from "@open-bot/db"
import {
  type Action,
  binding,
  command,
  parseReply,
  type State,
  unavailable,
} from "./protocol"

export type Exchange = (request: string) => Promise<string>

// One controller per instance. SSH credentials and the matching grant are
// selected by trusted local configuration, never by the desktop or a URL.
export function desktopSupervisor(
  store: Db["placement"],
  resolve: (node: string, digest: string) => Exchange,
) {
  const pending = new Map<string, { action: Action; job: Promise<State> }>()
  function current(generation: string) {
    const row = store.activeByGeneration(generation)
    if (!row || row.kind !== "desktop") throw unavailable()
    return row
  }

  async function run(generation: string, action: Action) {
    const row = current(generation)
    if (action === "wake" && row.desired !== "running") throw unavailable()
    const request = command(row, action)
    const exchange = resolve(row.node, request.binding)
    const state = parseReply(request.line, await exchange(request.line))
    const latest = current(generation)
    if (binding(latest) !== request.binding || latest.desired !== row.desired)
      throw unavailable()

    // Inspect can reveal drift but cannot prove that the stop fence was
    // installed. Even an acknowledged stop retains all storage and capacity.
    if (action === "stop" && state === "stopped")
      store.stopped(row.node, generation)
    else store.observe(row.node, generation, row.desired, state)
    if (
      (action === "wake" && state !== "running") ||
      (action === "stop" && state !== "stopped")
    )
      throw unavailable()
    return state
  }
  async function send(generation: string, action: Action) {
    const row = current(generation)
    if (action === "stop") store.stop(row.node, generation)
    if (action === "wake" && row.desired !== "running") throw unavailable()

    // Serialize all exchanges per generation. Only adjacent requests may
    // coalesce. A queued stop immediately invalidates earlier wake replies.
    const tail = pending.get(generation)
    if (tail?.action === action) return tail.job
    const job = Promise.resolve(tail?.job)
      .catch(() => {})
      .then(() => run(generation, action))
    pending.set(generation, { action, job })
    try {
      return await job
    } finally {
      if (pending.get(generation)?.job === job) pending.delete(generation)
    }
  }
  return {
    wake: (generation: string) => send(generation, "wake"),
    stop: (generation: string) => send(generation, "stop"),
    inspect: (generation: string) => send(generation, "inspect"),
  }
}
