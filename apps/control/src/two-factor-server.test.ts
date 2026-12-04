import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { hashPassword } from "./passwords"
import { createServer } from "./server"
import { totpCode } from "./totp"

// End-to-end through the real HTTP server: password login, TOTP
// enrollment over the session cookie, then a fresh login that must stop
// at the second step. This pins the server.ts wiring (no session cookie
// before the factor checks out, LLM token shut out of management).

const EMAIL = "e2e@example.com"
const PASSWORD = "correct horse battery"

let db: Db
let user: User
let base: string

process.env.PORT = "0"
let server: ReturnType<typeof createServer>

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "ob-2fa-server-"))
  db = openDatabase(join(dir, "test.sqlite"))
  user = {
    id: crypto.randomUUID(),
    email: EMAIL,
    passwordHash: hashPassword(PASSWORD),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  }
  db.createUser(user)
  server = createServer(db, {} as never, "127.0.0.1", {
    emit() {},
  } as never)
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

async function call(
  path: string,
  init: {
    method?: string
    body?: unknown
    cookie?: string
    token?: string
  } = {},
) {
  return fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(init.cookie ? { cookie: init.cookie } : {}),
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
}

function sessionCookie(res: Response): string {
  const cookie = res.headers.get("set-cookie") ?? ""
  const match = cookie.match(/ob_session=[^;]+/)
  if (!match) throw new Error("no session cookie")
  return match[0]
}

async function login() {
  return call("/api/auth/login", {
    method: "POST",
    body: { email: EMAIL, password: PASSWORD },
  })
}

describe("2FA over HTTP", () => {
  test("enroll over the session cookie, then login requires the code", async () => {
    // No factor yet: plain password login mints a session directly.
    const first = await login()
    expect(first.status).toBe(200)
    const cookie = sessionCookie(first)
    expect(((await first.json()) as { email: string }).email).toBe(EMAIL)

    // Enroll TOTP with that cookie.
    const setup = await call("/api/auth/2fa/totp/setup", {
      method: "POST",
      cookie,
      body: { password: PASSWORD },
    })
    expect(setup.status).toBe(200)
    const { secret } = (await setup.json()) as { secret: string }
    const confirm = await call("/api/auth/2fa/totp/confirm", {
      method: "POST",
      cookie,
      body: { code: totpCode(secret) },
    })
    expect(confirm.status).toBe(200)
    const { recoveryCodes } = (await confirm.json()) as {
      recoveryCodes: string[]
    }
    expect(recoveryCodes.length).toBe(10)

    // Management is shut to the desktop agent's LLM token.
    const llmToken = db.desktop(user.id)?.llmToken
    expect(llmToken).toBeTruthy()
    const agentTry = await call("/api/auth/2fa", { token: llmToken ?? "" })
    expect(agentTry.status).toBe(401)

    await call("/api/auth/logout", { method: "POST", cookie })

    // Fresh login: correct password, but no session — only a challenge.
    const gated = await login()
    expect(gated.status).toBe(200)
    expect(gated.headers.get("set-cookie")).toBeNull()
    const pending = (await gated.json()) as {
      twoFactorRequired: boolean
      challenge: string
      methods: string[]
    }
    expect(pending.twoFactorRequired).toBe(true)
    expect(pending.methods).toEqual(["totp"])

    // A wrong code is refused; a recovery code completes the login.
    const wrong = await call("/api/auth/2fa/verify", {
      method: "POST",
      body: { challenge: pending.challenge, code: "000000" },
    })
    expect(wrong.status).toBe(401)
    const recovered = await call("/api/auth/2fa/verify", {
      method: "POST",
      body: { challenge: pending.challenge, code: recoveryCodes[0] },
    })
    expect(recovered.status).toBe(200)
    const cookie2 = sessionCookie(recovered)
    const status = await call("/api/auth/2fa", { cookie: cookie2 })
    const statusBody = (await status.json()) as {
      enabled: boolean
      recoveryCodesRemaining: number
    }
    expect(statusBody.enabled).toBe(true)
    expect(statusBody.recoveryCodesRemaining).toBe(9)

    // And the authenticator code itself completes a later login
    // (replay marker reset = the next 30 s window, without waiting).
    await call("/api/auth/logout", { method: "POST", cookie: cookie2 })
    db.setTotpLastStep(user.id, -1)
    const gated2 = await login()
    const pending2 = (await gated2.json()) as { challenge: string }
    const finished = await call("/api/auth/2fa/verify", {
      method: "POST",
      body: { challenge: pending2.challenge, code: totpCode(secret) },
    })
    expect(finished.status).toBe(200)
    expect(sessionCookie(finished)).toContain("ob_session=")
  })

  test("a bad password still fails before any challenge exists", async () => {
    const res = await call("/api/auth/login", {
      method: "POST",
      body: { email: EMAIL, password: "wrong password" },
    })
    expect(res.status).toBe(401)
    const body = (await res.json()) as { challenge?: string }
    expect(body.challenge).toBeUndefined()
  })
})
