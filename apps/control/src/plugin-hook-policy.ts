import type { PluginHookEvent } from "@open-bot/plugin-kit"

const DAILY_CAP = 20
const MAX_CONCURRENT_PER_EVENT = 2
const DAY_MS = 24 * 60 * 60 * 1000

const runsByPlugin = new Map<string, number[]>()
const inFlight = new Map<string, number>()

function dailyAllowed(key: string): boolean {
  const now = Date.now()
  const recent = (runsByPlugin.get(key) ?? []).filter(
    (time) => now - time < DAY_MS,
  )
  runsByPlugin.set(key, recent)
  if (recent.length >= DAILY_CAP) return false
  recent.push(now)
  return true
}

export function hookMayWake(event: PluginHookEvent) {
  return event === "user.login" || event === "user.online"
}

// Charge before preparation. Local and assigned dispatches share the same
// process limits, including failed attempts and concurrent cold starts.
export function reserveHookRun(
  userId: string,
  pluginId: string,
  event: PluginHookEvent,
) {
  const key = JSON.stringify([userId, pluginId, event])
  if ((inFlight.get(key) ?? 0) >= MAX_CONCURRENT_PER_EVENT) return null
  if (!dailyAllowed(JSON.stringify([userId, pluginId]))) {
    console.error(
      `plugin ${pluginId} hook daily cap (${DAILY_CAP}) reached — skipping ${event}`,
    )
    return null
  }
  inFlight.set(key, (inFlight.get(key) ?? 0) + 1)
  return () => {
    const remaining = (inFlight.get(key) ?? 1) - 1
    if (remaining) inFlight.set(key, remaining)
    else inFlight.delete(key)
  }
}
