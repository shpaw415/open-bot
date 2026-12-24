import type { Db, User } from "@open-bot/db"
import { AUTH_BODY_MAX, readBoundedJson } from "./body-limit"
import { HttpError } from "./http-error"
import { randomToken, sha256, verifyPassword } from "./passwords"
import {
  generateRecoveryCodes,
  generateTotpSecret,
  looksLikeRecoveryCode,
  normalizeRecoveryCode,
  otpauthUri,
  verifyTotp,
} from "./totp"
import {
  authenticationOptions,
  type CredentialJson,
  newChallenge,
  registrationOptions,
  type VerifiedRegistration,
  verifyAuthentication,
  verifyRegistration,
} from "./webauthn"

// Two-factor authentication (opt-in per user): TOTP authenticator codes
// and/or WebAuthn passkeys as a second step after the password, with
// one-time recovery codes as the fallback. Login never mints a session
// until a pending-login challenge is satisfied; pending challenges and
// WebAuthn ceremony challenges live in memory (single control-plane
// process, 5-minute TTL — a restart just means signing in again).
//
// All /api/auth/2fa/* management routes are session-cookie only and every
// mutation re-checks the account password; the desktop agent's LLM token
// can neither enroll nor remove a factor.

export type TwoFactorMethod = "totp" | "passkey"

export const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000
export const PENDING_LOGIN_MAX_ATTEMPTS = 5
const PASSKEY_NAME_MAX = 60

export type RpInfo = { rpId: string; origin: string }

export type TwoFactorDeps = {
  sessionCurrent?: (req: Request, userId: string) => boolean
  /** Mints the real session (server.ts sessionResponse). */
  finishLogin: (req: Request, url: URL, user: User) => Response
  /** Shared login rate limiter (server.ts). */
  limited: (req: Request, email: string) => boolean
  noteFailure: (req: Request, email: string) => void
  /** WebAuthn relying-party identity for this request's origin. */
  rpFor: (req: Request, url: URL) => RpInfo
}

type PendingLogin = {
  userId: string
  expiresAt: number
  attempts: number
  passkeyChallenge: string | null
}

const pendingLogins = new Map<string, PendingLogin>()
const registrationCeremonies = new Map<
  string,
  { challenge: string; expiresAt: number }
>()

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    return await readBoundedJson(req, AUTH_BODY_MAX)
  } catch (error) {
    if (error instanceof HttpError) throw error
    return {}
  }
}

export function isTwoFactorLoginPath(pathname: string): boolean {
  return (
    pathname === "/api/auth/2fa/verify" ||
    pathname === "/api/auth/2fa/passkey/options" ||
    pathname === "/api/auth/2fa/passkey/verify"
  )
}

export function isTwoFactorPath(pathname: string): boolean {
  return pathname === "/api/auth/2fa" || pathname.startsWith("/api/auth/2fa/")
}

export function twoFactorMethods(db: Db, userId: string): TwoFactorMethod[] {
  const methods: TwoFactorMethod[] = []
  const totp = db.getTotp(userId)
  if (totp?.confirmedAt != null) methods.push("totp")
  if (db.listPasskeys(userId).length > 0) methods.push("passkey")
  return methods
}

export function twoFactorEnabled(db: Db, userId: string): boolean {
  return twoFactorMethods(db, userId).length > 0
}

/**
 * Starts the second step of a password-verified login. Returns the
 * opaque challenge token for the client (only its hash is kept), or null
 * when the user has no second factor and may be signed in directly.
 */
export function startPendingLogin(
  db: Db,
  userId: string,
): { challenge: string; methods: TwoFactorMethod[] } | null {
  const methods = twoFactorMethods(db, userId)
  if (methods.length === 0) return null
  sweepPending()
  const challenge = randomToken()
  pendingLogins.set(sha256(challenge), {
    userId,
    expiresAt: Date.now() + PENDING_LOGIN_TTL_MS,
    attempts: 0,
    passkeyChallenge: null,
  })
  return { challenge, methods }
}

function sweepPending() {
  const now = Date.now()
  for (const [key, pending] of pendingLogins) {
    if (pending.expiresAt < now) pendingLogins.delete(key)
  }
  for (const [key, ceremony] of registrationCeremonies) {
    if (ceremony.expiresAt < now) registrationCeremonies.delete(key)
  }
}

function takePending(
  challenge: string,
): { key: string; pending: PendingLogin } | null {
  if (!challenge) return null
  const key = sha256(challenge)
  const pending = pendingLogins.get(key)
  if (!pending) return null
  if (pending.expiresAt < Date.now()) {
    pendingLogins.delete(key)
    return null
  }
  return { key, pending }
}

/** Test hook: live pending-login count. */
export function pendingLoginCount(): number {
  sweepPending()
  return pendingLogins.size
}

function failAttempt(
  req: Request,
  deps: TwoFactorDeps,
  key: string,
  pending: PendingLogin,
  email: string,
): Response {
  pending.attempts += 1
  deps.noteFailure(req, email)
  if (pending.attempts >= PENDING_LOGIN_MAX_ATTEMPTS) {
    pendingLogins.delete(key)
    return json(
      {
        error: "too many attempts — sign in again",
        reason: "challenge_expired",
      },
      429,
    )
  }
  return json({ error: "invalid code" }, 401)
}

/** Verifies a TOTP code (replay-safe) or a recovery code for the user. */
export function verifyCode(db: Db, userId: string, code: string): boolean {
  const clean = code.trim()
  const totp = db.getTotp(userId)
  if (totp?.confirmedAt != null && /^\d{6}$/.test(clean.replace(/\s/g, ""))) {
    const step = verifyTotp(totp.secret, clean)
    if (step !== null && step > totp.lastUsedStep) {
      db.setTotpLastStep(userId, step)
      return true
    }
    return false
  }
  if (looksLikeRecoveryCode(clean)) {
    return db.useRecoveryCode(userId, sha256(normalizeRecoveryCode(clean)))
  }
  return false
}

function freshRecoveryCodes(db: Db, userId: string): string[] {
  const codes = generateRecoveryCodes()
  db.replaceRecoveryCodes(
    userId,
    codes.map((code) => sha256(normalizeRecoveryCode(code))),
  )
  return codes
}

/**
 * Public (pre-session) second-step routes. The pending-login challenge —
 * issued only after a correct password — is the only credential here.
 */
export async function handleTwoFactorLogin(
  req: Request,
  url: URL,
  db: Db,
  deps: TwoFactorDeps,
): Promise<Response | null> {
  if (!isTwoFactorLoginPath(url.pathname) || req.method !== "POST") {
    return null
  }
  const body = await readBody(req)
  const found = takePending(String(body.challenge ?? ""))
  if (!found) {
    return json(
      { error: "sign-in expired — start again", reason: "challenge_expired" },
      401,
    )
  }
  const { key, pending } = found
  const user = db.userById(pending.userId)
  if (!user || user.disabled) {
    pendingLogins.delete(key)
    return json({ error: "invalid login" }, 401)
  }
  if (deps.limited(req, user.email)) {
    return json({ error: "too many login attempts" }, 429)
  }

  if (url.pathname === "/api/auth/2fa/verify") {
    if (!verifyCode(db, user.id, String(body.code ?? ""))) {
      return failAttempt(req, deps, key, pending, user.email)
    }
    pendingLogins.delete(key)
    return deps.finishLogin(req, url, user)
  }

  const passkeys = db.listPasskeys(user.id)
  if (passkeys.length === 0) {
    return json({ error: "no passkey registered" }, 400)
  }
  const rp = deps.rpFor(req, url)

  if (url.pathname === "/api/auth/2fa/passkey/options") {
    const challenge = newChallenge()
    pending.passkeyChallenge = challenge
    return json({
      options: authenticationOptions({
        rpId: rp.rpId,
        challenge,
        allow: passkeys.map((passkey) => ({
          id: passkey.id,
          transports: passkey.transports,
        })),
      }),
    })
  }

  // /api/auth/2fa/passkey/verify
  const credential = (body.credential ?? {}) as CredentialJson
  const passkey =
    typeof credential.id === "string" ? db.passkeyById(credential.id) : null
  if (!passkey || passkey.userId !== user.id || !pending.passkeyChallenge) {
    return failAttempt(req, deps, key, pending, user.email)
  }
  try {
    const result = verifyAuthentication({
      credential,
      expectedChallenge: pending.passkeyChallenge,
      expectedOrigins: [rp.origin],
      expectedRpId: rp.rpId,
      storedPublicKey: passkey.publicKey,
      storedCounter: passkey.counter,
    })
    db.updatePasskeyUse(passkey.id, result.counter)
  } catch {
    return failAttempt(req, deps, key, pending, user.email)
  }
  pendingLogins.delete(key)
  return deps.finishLogin(req, url, user)
}

/** Session-only management routes: status, TOTP enrollment, passkeys. */
export async function handleTwoFactor(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  deps: TwoFactorDeps,
): Promise<Response | null> {
  if (!isTwoFactorPath(url.pathname)) return null
  const path = url.pathname

  if (path === "/api/auth/2fa" && req.method === "GET") {
    const totp = db.getTotp(user.id)
    return json({
      enabled: twoFactorEnabled(db, user.id),
      totpEnabled: totp?.confirmedAt != null,
      totpPending: Boolean(totp && totp.confirmedAt == null),
      recoveryCodesRemaining: db.recoveryCodesRemaining(user.id),
      passkeys: db.listPasskeys(user.id).map((passkey) => ({
        id: passkey.id,
        name: passkey.name,
        transports: passkey.transports,
        backedUp: passkey.backedUp,
        createdAt: passkey.createdAt,
        lastUsedAt: passkey.lastUsedAt,
      })),
    })
  }

  const passkeyDelete = path.match(/^\/api\/auth\/2fa\/passkeys\/(.+)$/)
  const body =
    req.method === "POST" || req.method === "DELETE" ? await readBody(req) : {}
  const passwordOk = async () => {
    if (!(await verifyPassword(String(body.password ?? ""), user.passwordHash))) return false
    const current = db.userById(user.id)
    return current && !current.disabled && current.passwordHash === user.passwordHash &&
      deps.sessionCurrent?.(req, user.id) !== false
  }
  const passwordDenied = () => json({ error: "invalid password" }, 401)

  if (path === "/api/auth/2fa/totp/setup" && req.method === "POST") {
    if (!(await passwordOk())) return passwordDenied()
    const existing = db.getTotp(user.id)
    if (existing?.confirmedAt != null) {
      return json({ error: "two-factor already enabled" }, 409)
    }
    const secret = generateTotpSecret()
    db.setTotpPending(user.id, secret)
    return json({ secret, otpauthUri: otpauthUri(secret, user.email) })
  }

  if (path === "/api/auth/2fa/totp/confirm" && req.method === "POST") {
    const totp = db.getTotp(user.id)
    if (!totp || totp.confirmedAt != null) {
      return json({ error: "no pending setup" }, 400)
    }
    const step = verifyTotp(totp.secret, String(body.code ?? ""))
    if (step === null) return json({ error: "invalid code" }, 401)
    db.confirmTotp(user.id, step)
    return json({ recoveryCodes: freshRecoveryCodes(db, user.id) })
  }

  if (path === "/api/auth/2fa/totp/disable" && req.method === "POST") {
    if (!(await passwordOk())) return passwordDenied()
    const totp = db.getTotp(user.id)
    if (totp?.confirmedAt == null) {
      // Cancelling a pending (unconfirmed) setup needs no code.
      if (totp) db.deleteTotp(user.id)
      return json({ ok: true })
    }
    if (!verifyCode(db, user.id, String(body.code ?? ""))) {
      return json({ error: "invalid code" }, 401)
    }
    db.deleteTotp(user.id)
    if (db.listPasskeys(user.id).length === 0) db.deleteRecoveryCodes(user.id)
    return json({ ok: true })
  }

  if (path === "/api/auth/2fa/recovery/regenerate" && req.method === "POST") {
    if (!(await passwordOk())) return passwordDenied()
    if (!twoFactorEnabled(db, user.id)) {
      return json({ error: "two-factor is not enabled" }, 400)
    }
    return json({ recoveryCodes: freshRecoveryCodes(db, user.id) })
  }

  if (
    path === "/api/auth/2fa/passkey/register/options" &&
    req.method === "POST"
  ) {
    if (!(await passwordOk())) return passwordDenied()
    sweepPending()
    const challenge = newChallenge()
    registrationCeremonies.set(user.id, {
      challenge,
      expiresAt: Date.now() + PENDING_LOGIN_TTL_MS,
    })
    const rp = deps.rpFor(req, url)
    return json({
      options: registrationOptions({
        rpId: rp.rpId,
        rpName: "open-bot",
        userId: user.id,
        userName: user.email,
        challenge,
        excludeCredentialIds: db
          .listPasskeys(user.id)
          .map((passkey) => passkey.id),
      }),
    })
  }

  if (
    path === "/api/auth/2fa/passkey/register/verify" &&
    req.method === "POST"
  ) {
    const ceremony = registrationCeremonies.get(user.id)
    registrationCeremonies.delete(user.id)
    if (!ceremony || ceremony.expiresAt < Date.now()) {
      return json({ error: "registration expired — start again" }, 400)
    }
    const wasEnabled = twoFactorEnabled(db, user.id)
    const rp = deps.rpFor(req, url)
    let verified: VerifiedRegistration
    try {
      verified = verifyRegistration({
        credential: (body.credential ?? {}) as CredentialJson,
        expectedChallenge: ceremony.challenge,
        expectedOrigins: [rp.origin],
        expectedRpId: rp.rpId,
      })
    } catch (error) {
      return json(
        {
          error:
            error instanceof Error
              ? `passkey registration failed: ${error.message}`
              : "passkey registration failed",
        },
        400,
      )
    }
    if (db.passkeyById(verified.credentialId)) {
      return json({ error: "passkey already registered" }, 409)
    }
    const name =
      String(body.name ?? "")
        .trim()
        .slice(0, PASSKEY_NAME_MAX) || "Passkey"
    db.addPasskey({
      id: verified.credentialId,
      userId: user.id,
      name,
      publicKey: verified.publicKey,
      counter: verified.counter,
      transports: verified.transports,
      backedUp: verified.backedUp,
      createdAt: Date.now(),
      lastUsedAt: null,
    })
    // The first factor ever enrolled also mints the recovery codes, so a
    // passkey-only user still has a way back in.
    const recoveryCodes =
      !wasEnabled && db.recoveryCodesRemaining(user.id) === 0
        ? freshRecoveryCodes(db, user.id)
        : undefined
    return json({
      ok: true,
      passkey: { id: verified.credentialId, name },
      ...(recoveryCodes ? { recoveryCodes } : {}),
    })
  }

  if (passkeyDelete && req.method === "DELETE") {
    if (!(await passwordOk())) return passwordDenied()
    const id = decodeURIComponent(passkeyDelete[1] ?? "")
    if (!db.deletePasskey(user.id, id)) {
      return json({ error: "passkey not found" }, 404)
    }
    if (!twoFactorEnabled(db, user.id)) db.deleteRecoveryCodes(user.id)
    return json({ ok: true })
  }

  return json({ error: "not found" }, 404)
}
