import { beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { hashPassword, sha256 } from "./passwords"
import { normalizeRecoveryCode, totpCode } from "./totp"
import {
  handleTwoFactor,
  handleTwoFactorLogin,
  startPendingLogin,
  type TwoFactorDeps,
  twoFactorEnabled,
  twoFactorMethods,
} from "./two-factor"
import {
  FIXTURE_ORIGIN,
  FIXTURE_RP_ID,
  makeAuthenticationCredential,
  makeFixtureCredential,
  makeRegistrationCredential,
} from "./webauthn-fixture"

const PASSWORD = "correct horse battery"

let db: Db
let user: User
let other: User

function makeUser(email: string): User {
  const row: User = {
    id: crypto.randomUUID(),
    email,
    passwordHash: hashPassword(PASSWORD),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  }
  db.createUser(row)
  return row
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "ob-2fa-"))
  db = openDatabase(join(dir, "test.sqlite"))
  user = makeUser("a@example.com")
  other = makeUser("b@example.com")
})

const deps: TwoFactorDeps = {
  finishLogin: (_req, _url, finished) =>
    Response.json({ ok: true, email: finished.email }),
  limited: () => false,
  noteFailure: () => {},
  rpFor: () => ({ rpId: FIXTURE_RP_ID, origin: FIXTURE_ORIGIN }),
}

function req(path: string, method: string, body?: unknown): Request {
  return new Request(`http://dashboard.example.com${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function manage(request: Request, actor: User = user): Promise<Response> {
  const handled = await handleTwoFactor(
    request,
    new URL(request.url),
    db,
    actor,
    deps,
  )
  if (!handled) throw new Error("route not handled")
  return handled
}

async function loginStep(request: Request): Promise<Response> {
  const handled = await handleTwoFactorLogin(
    request,
    new URL(request.url),
    db,
    deps,
  )
  if (!handled) throw new Error("route not handled")
  return handled
}

async function enrollTotp(actor: User = user): Promise<string[]> {
  const setupRes = await manage(
    req("/api/auth/2fa/totp/setup", "POST", { password: PASSWORD }),
    actor,
  )
  expect(setupRes.status).toBe(200)
  const setup = (await setupRes.json()) as { secret: string }
  const code = totpCode(setup.secret)
  if (!code) throw new Error("no code")
  const confirmRes = await manage(
    req("/api/auth/2fa/totp/confirm", "POST", { code }),
    actor,
  )
  expect(confirmRes.status).toBe(200)
  const confirmed = (await confirmRes.json()) as {
    recoveryCodes: string[]
  }
  return confirmed.recoveryCodes
}

describe("TOTP enrollment", () => {
  test("setup requires the account password", async () => {
    const res = await manage(
      req("/api/auth/2fa/totp/setup", "POST", { password: "wrong" }),
    )
    expect(res.status).toBe(401)
    expect(db.getTotp(user.id)).toBeNull()
  })

  test("an unconfirmed secret does not gate login", async () => {
    await manage(
      req("/api/auth/2fa/totp/setup", "POST", { password: PASSWORD }),
    )
    expect(twoFactorEnabled(db, user.id)).toBe(false)
    expect(startPendingLogin(db, user.id)).toBeNull()
  })

  test("confirm enables 2FA and mints 10 recovery codes", async () => {
    const codes = await enrollTotp()
    expect(codes.length).toBe(10)
    expect(twoFactorMethods(db, user.id)).toEqual(["totp"])
    expect(db.recoveryCodesRemaining(user.id)).toBe(10)
    // Codes are stored hashed, never in plain text.
    expect(
      db.useRecoveryCode(user.id, sha256(normalizeRecoveryCode(codes[0]))),
    ).toBe(true)
  })

  test("confirm refuses a wrong code and stays pending", async () => {
    await manage(
      req("/api/auth/2fa/totp/setup", "POST", { password: PASSWORD }),
    )
    const res = await manage(
      req("/api/auth/2fa/totp/confirm", "POST", { code: "000000" }),
    )
    expect(res.status).toBe(401)
    expect(db.getTotp(user.id)?.confirmedAt).toBeNull()
  })

  test("status reports factors without leaking the secret", async () => {
    await enrollTotp()
    const res = await manage(req("/api/auth/2fa", "GET"))
    const body = (await res.json()) as Record<string, unknown>
    expect(body.enabled).toBe(true)
    expect(body.totpEnabled).toBe(true)
    expect(body.recoveryCodesRemaining).toBe(10)
    expect(JSON.stringify(body)).not.toContain(db.getTotp(user.id)?.secret)
  })
})

describe("login second step", () => {
  test("a correct code finishes the login exactly once", async () => {
    await enrollTotp()
    const secret = db.getTotp(user.id)?.secret
    if (!secret) throw new Error("no secret")
    // The enrollment code's step is spent; step into the next window by
    // resetting the replay marker the way a later login would see it.
    db.setTotpLastStep(user.id, -1)
    const pending = startPendingLogin(db, user.id)
    if (!pending) throw new Error("no pending login")
    const code = totpCode(secret)
    const res = await loginStep(
      req("/api/auth/2fa/verify", "POST", {
        challenge: pending.challenge,
        code,
      }),
    )
    expect(res.status).toBe(200)
    // The consumed challenge cannot be traded twice.
    const replay = await loginStep(
      req("/api/auth/2fa/verify", "POST", {
        challenge: pending.challenge,
        code,
      }),
    )
    expect(replay.status).toBe(401)
  })

  test("the same TOTP code cannot be replayed on a fresh login", async () => {
    await enrollTotp()
    const secret = db.getTotp(user.id)?.secret
    if (!secret) throw new Error("no secret")
    db.setTotpLastStep(user.id, -1)
    const code = totpCode(secret)
    const first = startPendingLogin(db, user.id)
    if (!first || !code) throw new Error("setup failed")
    const okRes = await loginStep(
      req("/api/auth/2fa/verify", "POST", {
        challenge: first.challenge,
        code,
      }),
    )
    expect(okRes.status).toBe(200)
    const second = startPendingLogin(db, user.id)
    if (!second) throw new Error("no pending login")
    const replayRes = await loginStep(
      req("/api/auth/2fa/verify", "POST", {
        challenge: second.challenge,
        code,
      }),
    )
    expect(replayRes.status).toBe(401)
  })

  test("a recovery code works once, then never again", async () => {
    const codes = await enrollTotp()
    const first = startPendingLogin(db, user.id)
    if (!first) throw new Error("no pending login")
    const res = await loginStep(
      req("/api/auth/2fa/verify", "POST", {
        challenge: first.challenge,
        code: codes[0].toLowerCase(),
      }),
    )
    expect(res.status).toBe(200)
    expect(db.recoveryCodesRemaining(user.id)).toBe(9)
    const second = startPendingLogin(db, user.id)
    if (!second) throw new Error("no pending login")
    const again = await loginStep(
      req("/api/auth/2fa/verify", "POST", {
        challenge: second.challenge,
        code: codes[0],
      }),
    )
    expect(again.status).toBe(401)
  })

  test("five wrong codes kill the pending challenge", async () => {
    await enrollTotp()
    const pending = startPendingLogin(db, user.id)
    if (!pending) throw new Error("no pending login")
    for (let i = 0; i < 4; i++) {
      const res = await loginStep(
        req("/api/auth/2fa/verify", "POST", {
          challenge: pending.challenge,
          code: "000000",
        }),
      )
      expect(res.status).toBe(401)
    }
    const fifth = await loginStep(
      req("/api/auth/2fa/verify", "POST", {
        challenge: pending.challenge,
        code: "000000",
      }),
    )
    expect(fifth.status).toBe(429)
    const dead = await loginStep(
      req("/api/auth/2fa/verify", "POST", {
        challenge: pending.challenge,
        code: "000000",
      }),
    )
    expect(dead.status).toBe(401)
    expect(((await dead.json()) as { reason?: string }).reason).toBe(
      "challenge_expired",
    )
  })

  test("an unknown challenge is refused", async () => {
    const res = await loginStep(
      req("/api/auth/2fa/verify", "POST", {
        challenge: "deadbeef",
        code: "123456",
      }),
    )
    expect(res.status).toBe(401)
  })
})

describe("passkeys", () => {
  async function enrollPasskey(actor: User = user) {
    const credential = makeFixtureCredential()
    const optionsRes = await manage(
      req("/api/auth/2fa/passkey/register/options", "POST", {
        password: PASSWORD,
      }),
      actor,
    )
    expect(optionsRes.status).toBe(200)
    const { options } = (await optionsRes.json()) as {
      options: { challenge: string }
    }
    const verifyRes = await manage(
      req("/api/auth/2fa/passkey/register/verify", "POST", {
        name: "Test key",
        credential: makeRegistrationCredential({
          credential,
          challenge: options.challenge,
        }),
      }),
      actor,
    )
    return { credential, verifyRes }
  }

  test("first passkey enables 2FA and mints recovery codes", async () => {
    const { verifyRes } = await enrollPasskey()
    expect(verifyRes.status).toBe(200)
    const body = (await verifyRes.json()) as { recoveryCodes?: string[] }
    expect(body.recoveryCodes?.length).toBe(10)
    expect(twoFactorMethods(db, user.id)).toEqual(["passkey"])
  })

  test("passkey answers the login second step", async () => {
    const { credential } = await enrollPasskey()
    const pending = startPendingLogin(db, user.id)
    if (!pending) throw new Error("no pending login")
    expect(pending.methods).toEqual(["passkey"])
    const optionsRes = await loginStep(
      req("/api/auth/2fa/passkey/options", "POST", {
        challenge: pending.challenge,
      }),
    )
    const { options } = (await optionsRes.json()) as {
      options: { challenge: string }
    }
    const verifyRes = await loginStep(
      req("/api/auth/2fa/passkey/verify", "POST", {
        challenge: pending.challenge,
        credential: makeAuthenticationCredential({
          credential,
          challenge: options.challenge,
          counter: 2,
        }),
      }),
    )
    expect(verifyRes.status).toBe(200)
    expect(db.listPasskeys(user.id)[0]?.counter).toBe(2)
    expect(db.listPasskeys(user.id)[0]?.lastUsedAt).not.toBeNull()
  })

  test("another user's passkey cannot answer this login", async () => {
    await enrollPasskey(user)
    const { credential: foreign } = await enrollPasskey(other)
    const pending = startPendingLogin(db, user.id)
    if (!pending) throw new Error("no pending login")
    const optionsRes = await loginStep(
      req("/api/auth/2fa/passkey/options", "POST", {
        challenge: pending.challenge,
      }),
    )
    const { options } = (await optionsRes.json()) as {
      options: { challenge: string }
    }
    const res = await loginStep(
      req("/api/auth/2fa/passkey/verify", "POST", {
        challenge: pending.challenge,
        credential: makeAuthenticationCredential({
          credential: foreign,
          challenge: options.challenge,
          counter: 5,
        }),
      }),
    )
    expect(res.status).toBe(401)
  })

  test("deleting the last factor turns 2FA fully off", async () => {
    await enrollPasskey()
    const passkey = db.listPasskeys(user.id)[0]
    const res = await manage(
      req(`/api/auth/2fa/passkeys/${passkey?.id}`, "DELETE", {
        password: PASSWORD,
      }),
    )
    expect(res.status).toBe(200)
    expect(twoFactorEnabled(db, user.id)).toBe(false)
    expect(db.recoveryCodesRemaining(user.id)).toBe(0)
    expect(startPendingLogin(db, user.id)).toBeNull()
  })

  test("deleting a passkey requires the password", async () => {
    await enrollPasskey()
    const passkey = db.listPasskeys(user.id)[0]
    const res = await manage(
      req(`/api/auth/2fa/passkeys/${passkey?.id}`, "DELETE", {
        password: "wrong",
      }),
    )
    expect(res.status).toBe(401)
    expect(db.listPasskeys(user.id).length).toBe(1)
  })
})

describe("disable and regenerate", () => {
  test("disabling TOTP with password + code removes the gate", async () => {
    await enrollTotp()
    const secret = db.getTotp(user.id)?.secret
    if (!secret) throw new Error("no secret")
    db.setTotpLastStep(user.id, -1)
    const res = await manage(
      req("/api/auth/2fa/totp/disable", "POST", {
        password: PASSWORD,
        code: totpCode(secret),
      }),
    )
    expect(res.status).toBe(200)
    expect(twoFactorEnabled(db, user.id)).toBe(false)
    expect(db.recoveryCodesRemaining(user.id)).toBe(0)
  })

  test("regenerating recovery codes invalidates the old set", async () => {
    const old = await enrollTotp()
    const res = await manage(
      req("/api/auth/2fa/recovery/regenerate", "POST", {
        password: PASSWORD,
      }),
    )
    expect(res.status).toBe(200)
    const fresh = ((await res.json()) as { recoveryCodes: string[] })
      .recoveryCodes
    expect(fresh.length).toBe(10)
    expect(
      db.useRecoveryCode(user.id, sha256(normalizeRecoveryCode(old[0]))),
    ).toBe(false)
    expect(
      db.useRecoveryCode(user.id, sha256(normalizeRecoveryCode(fresh[0]))),
    ).toBe(true)
  })

  test("deleteUser wipes every factor", async () => {
    await enrollTotp()
    db.deleteUser(user.id)
    expect(db.getTotp(user.id)).toBeNull()
    expect(db.recoveryCodesRemaining(user.id)).toBe(0)
    expect(db.listPasskeys(user.id)).toEqual([])
  })
})
