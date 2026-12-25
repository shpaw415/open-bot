import type { Db, User } from "@open-bot/db"
import { hashPassword, randomToken } from "./passwords"
import { twoFactorEnabled } from "./two-factor"

export const bootstrapEmail = "admin@localhost"
export const bootstrapPending = "bootstrap:pending"
const lifetime = 15 * 60_000

// Only a brand-new installation gets this marker. A normal admin forced
// to reset their password must never become eligible for local issuance.
function pendingAdmin(db: Db) {
  const user = db.userByEmail(bootstrapEmail)
  if (
    !user ||
    !user.mustChangePassword ||
    user.disabled ||
    user.role !== "admin" ||
    !user.passwordHash.startsWith("bootstrap:") ||
    twoFactorEnabled(db, user.id)
  )
    return null
  return user
}

// Called by the local terminal command, never by an HTTP handler. No
// recoverable copy of the password is stored. Reissue also revokes any
// session stuck between the first login and credential replacement.
export function issueBootstrap(db: Db) {
  const password = randomToken()
  const hash = hashPassword(password)
  return db.atomic(() => {
    const user = pendingAdmin(db)
    if (!user) return null
    db.deleteUserSessions(user.id)
    db.setPendingPasswordHash(
      user.id,
      `bootstrap:${Date.now() + lifetime}:${hash}`,
    )
    return password
  })
}

// Only the dashboard login route may unwrap a bootstrap credential.
export function bootstrapLoginHash(stored: string, now = Date.now()) {
  if (!stored.startsWith("bootstrap:")) return stored
  const match = /^bootstrap:(\d{13}):([a-f0-9]{32}:[a-f0-9]{64})$/.exec(stored)
  return match && Number(match[1]) > now ? match[2] : ""
}

// Verification may have yielded to another login or an operator reissue.
// Recheck the exact hash and expiry under the same write lock as session creation.
export function consumeBootstrap<T>(db: Db, verified: User, login: () => T) {
  return db.atomic(() => {
    const current = pendingAdmin(db)
    if (
      !current ||
      current.id !== verified.id ||
      current.passwordHash !== verified.passwordHash ||
      !bootstrapLoginHash(current.passwordHash)
    )
      return null
    db.setPendingPasswordHash(current.id, bootstrapPending)
    return login()
  })
}
