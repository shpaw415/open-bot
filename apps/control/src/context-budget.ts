import type { ContextBudget } from "../../../packages/message-sync/compaction"

type Settings = { auto: boolean; reserved?: number }

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
}

// Only project the two compaction fields. A config response can include secrets.
export async function compactionSettings(
  base: string,
  headers: HeadersInit,
): Promise<Settings | undefined> {
  try {
    const response = await fetch(base + "/config", {
      headers,
      signal: AbortSignal.timeout(2500),
    })
    if (!response.ok) return
    const config = await response.json()
    if (!config || typeof config !== "object" || Array.isArray(config)) return
    const value = config.compaction === undefined ? {} : config.compaction
    if (!value || typeof value !== "object" || Array.isArray(value)) return
    const { auto = true, reserved } = value
    if (
      typeof auto !== "boolean" ||
      (reserved !== undefined && !count(reserved))
    )
      return
    return { auto, reserved }
  } catch {
    return undefined
  }
}

// OpenCode 1.19.6 session/overflow.ts and provider/transform.ts. Both managed
// images use the default output cap. Recheck this with the runtime fixture on upgrades.
export function contextBudget(
  limit: unknown,
  settings: Settings | undefined,
  estimated: boolean,
): ContextBudget | undefined {
  if (!settings || !limit || typeof limit !== "object") return
  const { context, input, output } = limit as Record<string, unknown>
  if (
    !count(context) ||
    !context ||
    !count(output) ||
    (input !== undefined && !count(input))
  )
    return
  const maxOutput = Math.min(output || 32000, 32000)
  const usable = input
    ? input - (settings.reserved ?? Math.min(20000, maxOutput))
    : context - maxOutput
  if (usable <= 0) return
  return { context, usable, auto: settings.auto, estimated }
}
