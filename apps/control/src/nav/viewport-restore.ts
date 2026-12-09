// Viewport restore handshake — the fs half of the protocol declared in
// viewport.ts. Imported by BOTH the screen's DevTools recorder (which holds
// the emulation override on its long-lived socket) and the capture tool
// (xshot.ts), so the two never disagree about file names or shapes.
//
// Why it exists (#303 / #209): a clipped Page.captureScreenshot from a second
// CDP session wedges Chromium's emulation target-wide (classic scrollbar,
// shrunken layout, dpr reset) and the state outlives the capturing socket.
// The capture tool cannot heal it itself — an override set on its own socket
// dies with that socket and takes the recorder's with it — so it asks the
// recorder, which clears and re-applies the desired spec on the socket that
// owns it. Mirrors the recorder's body-request nonce protocol.
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  restoreRequestStale,
  shapeRestoreRequest,
  shapeRestoreResult,
  VIEWPORT_RESTORE_FILE,
  VIEWPORT_RESTORE_TIMEOUT_MS,
  type ViewportRestoreRequest,
  type ViewportRestoreResult,
  viewportRestoreResultFile,
} from "./viewport"

export function restoreRequestFile(dir: string) {
  return join(dir, VIEWPORT_RESTORE_FILE)
}

export function readRestoreRequest(dir: string) {
  let raw = ""
  try {
    raw = readFileSync(restoreRequestFile(dir), "utf8")
  } catch {
    return null
  }
  // A request is consumed on read: it is single-shot, and a malformed or
  // hand-edited blob must never make the recorder loop on it.
  try {
    unlinkSync(restoreRequestFile(dir))
  } catch {}
  try {
    return shapeRestoreRequest(JSON.parse(raw))
  } catch {
    return null
  }
}

export function writeRestoreResult(dir: string, result: ViewportRestoreResult) {
  try {
    writeFileSync(
      join(dir, viewportRestoreResultFile(result.nonce)),
      JSON.stringify({ ...result, at: Date.now() }),
    )
  } catch {}
}

function readRestoreResult(dir: string, nonce: string) {
  const path = join(dir, viewportRestoreResultFile(nonce))
  try {
    const shaped = shapeRestoreResult(
      JSON.parse(readFileSync(path, "utf8")),
      nonce,
    )
    if (shaped) unlinkSync(path)
    return shaped
  } catch {
    return null
  }
}

// Recorder side: poll once for a pending request and, when one is there,
// run `restore` (the clear-then-reapply on the recorder's own socket) and
// answer it. A stale request — its capture gave up long ago — is dropped,
// never applied. Never throws into the recorder's loop.
export async function serveViewportRestore(
  dir: string,
  restore: (request: ViewportRestoreRequest) => Promise<string>,
  now: number = Date.now(),
): Promise<boolean> {
  const request = readRestoreRequest(dir)
  // The read already consumed it: a stale one is simply not answered.
  if (!request || restoreRequestStale(request, now)) return false
  let result: ViewportRestoreResult
  try {
    result = {
      nonce: request.nonce,
      ok: true,
      signature: await restore(request),
    }
  } catch (error) {
    result = {
      nonce: request.nonce,
      ok: false,
      signature: "",
      reason: (error instanceof Error ? error.message : "restore failed").slice(
        0,
        200,
      ),
    }
  }
  writeRestoreResult(dir, result)
  return true
}

// Capture side: ask the recorder to restore, and wait for its answer. The
// caller keeps its socket open until this resolves, so the override is never
// left to a socket that is about to close. Resolves null when no recorder
// answers in time — "unverified", never a claimed success.
export async function requestViewportRestore(
  dir: string,
  options: { targetId?: string | null; timeoutMs?: number } = {},
): Promise<ViewportRestoreResult | null> {
  const nonce = crypto.randomUUID().replace(/-/g, "").slice(0, 24)
  const path = restoreRequestFile(dir)
  const timeoutMs = options.timeoutMs ?? VIEWPORT_RESTORE_TIMEOUT_MS
  try {
    writeFileSync(
      path,
      JSON.stringify({
        nonce,
        at: Date.now(),
        ...(options.targetId ? { targetId: options.targetId } : {}),
      }),
    )
  } catch {
    return null
  }
  const deadline = Date.now() + timeoutMs
  try {
    for (;;) {
      const result = readRestoreResult(dir, nonce)
      if (result) return result
      if (Date.now() >= deadline) return null
      await Bun.sleep(100)
    }
  } finally {
    // A request nobody answered must not wait on disk for a recorder that
    // comes up later and heals on behalf of a capture that already left.
    try {
      unlinkSync(path)
    } catch {}
  }
}

// Sweeps stale result files so a recorder that answered after the capture
// tool gave up cannot accumulate one file per capture. Result rows carry an
// `at` stamp for exactly this purpose.
export function sweepRestoreResults(dir: string, maxAgeMs = 60_000) {
  const now = Date.now()
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith("viewport-restored-")) continue
    const path = join(dir, name)
    try {
      const row = JSON.parse(readFileSync(path, "utf8")) as { at?: unknown }
      const at = typeof row.at === "number" ? row.at : 0
      if (now - at > maxAgeMs) unlinkSync(path)
    } catch {
      try {
        unlinkSync(path)
      } catch {}
    }
  }
}
