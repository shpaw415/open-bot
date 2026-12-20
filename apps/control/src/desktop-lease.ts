import type { Db } from "@open-bot/db"
import { HttpError } from "./http-error"
import { randomToken } from "./passwords"

export const desktopModeEnabled = () =>
  process.env.OPEN_BOT_DESKTOP_MODE === "1"
const LEASE_MS = 120_000

export type DesktopOwner = { userId: string; sessionHash: string }
export type DesktopBinding = DesktopOwner & {
  pluginId: string
  revision: string
}

const roots = new Map<string, DesktopLease>()
// Keep a bounded, short-lived reason for a rejected renewal. No frame
// credentials survive retirement and an expired handle can never be revived.
const retired = new Map<
  string,
  { owner: DesktopOwner; expired: boolean; until: number }
>()
let sweeper: ReturnType<typeof setInterval> | undefined

export function sweepDesktopLeases(now = Date.now()) {
  for (const root of roots.values()) {
    if (root.valid(now)) {
      for (const child of root.children) child.valid(now)
    }
  }
  for (const [handle, entry] of retired) {
    if (entry.until <= now) retired.delete(handle)
  }
  if (!roots.size && !retired.size && sweeper) {
    clearInterval(sweeper)
    sweeper = undefined
  }
}

export function leaseFor(handle: string, owner: DesktopOwner) {
  const lease = roots.get(handle)
  const tombstone = retired.get(handle)
  const binding = lease?.binding ?? tombstone?.owner
  if (
    binding &&
    (binding.userId !== owner.userId ||
      binding.sessionHash !== owner.sessionHash)
  ) {
    return { denied: true }
  }
  if (lease?.valid()) return { lease }
  return { expired: retired.get(handle)?.expired === true }
}

// A dashboard bridge call must retain its initiating window, even if another
// tab replaced the ambient cookie. Repeat the check when queued work runs.
export function desktopRequestCheck(
  req: Request,
  userId: string,
  sessionHash: string | undefined,
  pluginId: string | null,
) {
  const handle = req.headers.get("x-open-bot-desktop-handle")
  if (handle === null) return
  const check = () => {
    const lease = sessionHash && leaseFor(handle, { userId, sessionHash }).lease
    if (!lease || !pluginId || lease.binding.pluginId !== pluginId)
      throw new HttpError(403, "Desktop window no longer authorized", "desktop_revoked")
  }
  check()
  return check
}

// Only the authenticated shell receives the root handle. Child document
// grants share their parent's deadline and never get a renewal capability.
export class DesktopLease {
  readonly abort = new AbortController()
  readonly children = new Set<DesktopLease>()
  readonly handle = randomToken()
  proof: string | undefined
  private deadline = Date.now() + LEASE_MS

  constructor(
    private db: Db,
    readonly binding: DesktopBinding,
    private parent?: DesktopLease,
  ) {
    if (parent) parent.children.add(this)
    else {
      this.proof = randomToken()
      roots.set(this.handle, this)
      if (!sweeper) {
        sweeper = setInterval(sweepDesktopLeases, 5_000)
        sweeper.unref()
      }
    }
  }

  get expiresAt(): number {
    return this.parent?.expiresAt ?? this.deadline
  }

  valid(now = Date.now()): boolean {
    if (this.abort.signal.aborted) return false
    const { userId, sessionHash, pluginId, revision } = this.binding
    try {
      if (
        desktopModeEnabled() &&
        this.expiresAt > now &&
        (!this.parent || this.parent.valid(now)) &&
        this.db.desktopFrameAuthorized(
          userId,
          sessionHash,
          pluginId,
          revision,
          now,
        )
      )
        return true
    } catch {
      // A removed account or closed database never authorizes a grant.
    }
    this.retire(now >= this.expiresAt, now)
    return false
  }

  renew() {
    if (this.parent || !this.valid()) return false
    this.deadline = Date.now() + LEASE_MS
    return true
  }

  retire(expired = false, now = Date.now()) {
    if (this.abort.signal.aborted) return
    if (this.parent) this.parent.children.delete(this)
    else {
      roots.delete(this.handle)
      const { userId, sessionHash } = this.binding
      retired.set(this.handle, {
        owner: { userId, sessionHash },
        expired,
        until: now + LEASE_MS,
      })
      if (retired.size > 2000) {
        const oldest = retired.keys().next().value
        if (oldest) retired.delete(oldest)
      }
    }
    this.proof = undefined
    this.abort.abort()
    for (const child of this.children) child.retire(expired)
  }
}
