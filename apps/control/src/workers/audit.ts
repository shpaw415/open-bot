import { AsyncLocalStorage } from "node:async_hooks"
import { RoomEventConflict } from "@open-bot/db"
import { digest } from "./placement"

// Fixed host fields only. Never retain request headers, bodies, event IDs,
// guest messages, credentials or the raw grant handle.
type Entry = {
  id: string
  at: number
  trigger: "owner" | "order" | "room"
  operation?: string
  deployment?: string
  provider?: string
  grant?: string
  depth: number
  queueMs: number
  status: number
}
const context = new AsyncLocalStorage<Entry>()

export function auditOwner(operation: string, revision?: string) {
  const entry = context.getStore()
  if (
    !entry ||
    ![
      "disconnectRoom",
      "grantRoom",
      "revokeRoom",
      "cancelAlarm",
      "increment",
      "replay",
      "activate",
      "progress",
      "bind",
      "revoke",
      "receipts",
      "share",
      "dedicate",
      "disconnect",
      "rotate",
      "clear",
      "disable",
      "resume",
    ].includes(operation)
  )
    return
  entry.operation = operation
  if (revision) entry.deployment = digest(revision)
}

export function auditBinding(source: string, provider: string, grant: string) {
  const entry = context.getStore()
  if (entry) {
    entry.deployment = digest(source)
    entry.provider = digest(provider)
    entry.grant = digest(grant)
  }
}

export function auditDispatch(depth: number) {
  const entry = context.getStore()
  if (entry) entry.depth = depth
}

// The pump can run under another request's async context.
export function queued() {
  const entry = context.getStore()
  const start = performance.now()
  return () => {
    if (entry) entry.queueMs += performance.now() - start
  }
}

export function workerAudit() {
  const history: Entry[] = []
  async function trace<T>(
    trigger: Entry["trigger"],
    run: () => Promise<T>,
    status: (value: T) => number,
  ) {
    const entry: Entry = {
      id: crypto.randomUUID(),
      at: Date.now(),
      trigger,
      depth: 0,
      queueMs: 0,
      status: 500,
    }
    try {
      const value = await context.run(entry, run)
      entry.status = status(value)
      return value
    } catch (error) {
      if (trigger === "room")
        entry.status = error instanceof RoomEventConflict ? 409 : 503
      throw error
    } finally {
      if (history.length === 256) history.shift()
      history.push({ ...entry })
    }
  }
  return {
    record(owner: boolean, run: () => Promise<Response>) {
      return trace(
        owner ? "owner" : "order",
        run,
        (response) => response.status,
      )
    },
    room<T>(revision: string, run: () => Promise<T>) {
      return trace(
        "room",
        () => {
          auditOwner("increment", revision)
          return run()
        },
        () => 200,
      )
    },
    recent: () => history.map((e) => ({ ...e })),
  }
}
