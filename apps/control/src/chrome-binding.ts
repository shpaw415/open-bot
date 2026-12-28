import type { ChromeBinding, Db } from "@open-bot/db"
import { HttpError } from "./http-error"

export const helper = "/opt/open-bot/chrome-profile.sh"
export function enabled(owner: string) {
  const flag = process.env.OPEN_BOT_CHROME_PROFILES
  return (
    flag === "1" || (!!flag && flag !== "0" && flag.split(",").includes(owner))
  )
}

export function refuse(code = "stale_binding"): never {
  throw new HttpError(
    409,
    "Chrome profile is not available for this action.",
    code,
  )
}

export function profileEpoch(db: Db, owner: string, thread: string) {
  return db.chrome?.binding(owner, thread)?.epoch ?? ""
}

export function assertLocal(db: Db, owner: string) {
  // Only a local desktop can prove writer exclusion with the image's flock.
  if (
    !enabled(owner) ||
    db.placement.active().some((p) => p.kind === "desktop" && p.owner === owner)
  )
    refuse("update_required")
}

export function viewerAllowed(
  db: Db,
  owner: string,
  thread: string,
  epoch: string | null,
  login: string | null,
) {
  const b = db.chrome?.binding(owner, thread)
  if (!b) return epoch === null
  return (
    enabled(owner) &&
    b.epoch === epoch &&
    (b.phase === "live" || (b.phase === "login" && login === b.operationId))
  )
}

export function dormant(db: Db, owner: string, thread: string) {
  const b = db.chrome?.binding(owner, thread)
  if (b?.phase === "live")
    db.chrome.bind({
      ...b,
      phase: "idle",
      generation: b.generation + 1,
      epoch: crypto.randomUUID(),
    })
}

export function launchArgs(db: Db, b: ChromeBinding, login?: string) {
  const profile = db.chrome.profile(b.userId, b.selected)
  if (
    b.selected !== "default" &&
    (!profile ||
      (profile.state !== "ready" &&
        !(login && ["review", "pending"].includes(profile.state))))
  )
    refuse("needs_review")
  return [
    b.selected,
    profile?.nonce ?? "none",
    b.epoch,
    ...(login ? [login] : []),
  ]
}

// Called inside the restore transaction after writers stop. A home archive
// may predate a sign-out, even when its directory nonce still matches.
export function pauseRestoredProfiles(db: Db, owner: string) {
  for (const p of db.chrome.list(owner)) {
    if (p.state !== "deleting")
      db.chrome.update({ ...p, state: "review", checkedAt: null })
  }
  for (const b of db.chrome.bindings(owner)) {
    db.chrome.bind({
      ...b,
      selected: "paused",
      phase: "paused",
      epoch: crypto.randomUUID(),
      generation: b.generation + 1,
      operationId: null,
    })
    db.clearThreadScreen(owner, b.sessionId)
  }
  for (const op of db.chrome.unfinished())
    if (op.userId === owner) db.chrome.mark(owner, op.id, "failed")
}
