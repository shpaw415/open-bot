// Wire contract shared by the control plane and the browser's SQLite worker.
// Content versions cover the entire trimmed message, including edits/parts.
export type SyncRequest = {
  digest?: string
  orderDigest?: string
  known?: [string, string][]
  want?: string[]
  /** Ephemeral snapshot handle, valid only for want batches. */
  backfill?: string
  limit?: number
}

// Dashboard continuations arrive as ordinary user messages. Keep their
// agent-facing text shared so control can recognize a handback or resume.
export const SCREEN_DONE_PROMPT =
  "Done on the screen. You have the desktop again."
export const RESUME_PROMPT =
  "The connection dropped mid-reply and the response was cut off. Please continue from where you left off."

export type ScreenOutcomeKind = "done" | "later"

export type ScreenOutcomeSync = {
  stamp: string
  kind: ScreenOutcomeKind
}

export type SyncReply = {
  digest: string
  unchanged?: boolean
  needsManifest?: boolean
  order?: [string, boolean][]
  orderDigest?: string
  remaining?: string[]
  backfill?: string
  updates?: { id: string; version: string; message: unknown }[]
  pending?: boolean
  screenOutcome?: ScreenOutcomeSync | null
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, canonical(child)]),
    )
  }
  return value
}

// The control server and the browser worker must hash the same JSON bytes.
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value))
}

export async function contentVersion(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value))
  const hash = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
}
