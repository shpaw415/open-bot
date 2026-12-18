import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { hashPassword } from "./passwords"
import { createServer } from "./server"
import { toBase64Url } from "./web-push"

const EMAIL_A = "push-a@example.com"
const EMAIL_B = "push-b@example.com"
const PASSWORD = "correct horse battery"

let dir: string
let db: Db
let base: string
let server: ReturnType<typeof createServer>

process.env.PORT = "0"

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ob-push-server-"))
  db = openDatabase(join(dir, "test.sqlite"))
  for (const email of [EMAIL_A, EMAIL_B]) {
    const u: User = {
      id: crypto.randomUUID(),
      email,
      passwordHash: hashPassword(PASSWORD),
      role: "user",
      createdAt: Date.now(),
      mustChangePassword: false,
      disabled: false,
      marketplaceApiKey: null,
    }
    db.createUser(u)
  }
  server = createServer(db, {} as never, "127.0.0.1", {
    emit() {},
  } as never)
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

async function loginCookie(email: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  })
  expect(res.status).toBe(200)
  const match = (res.headers.get("set-cookie") ?? "").match(/ob_session=[^;]+/)
  if (!match) throw new Error("missing session cookie")
  return match[0]
}

async function sampleSubscription(endpoint: string) {
  const kp = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )
  const rawPub = new Uint8Array(
    await crypto.subtle.exportKey("raw", kp.publicKey),
  )
  const auth = crypto.getRandomValues(new Uint8Array(16))
  return {
    endpoint,
    keys: {
      p256dh: toBase64Url(rawPub),
      auth: toBase64Url(auth),
    },
  }
}

describe("Web Push HTTP API", () => {
  test("enforces auth, CSRF, JSON validation, cross-user endpoint transfer, and /api/push/test rate limiting", async () => {
    const unauth = await fetch(`${base}/api/push/config`)
    expect(unauth.status).toBe(401)

    const cookieA = await loginCookie(EMAIL_A)
    const cookieB = await loginCookie(EMAIL_B)

    const cfgRes = await fetch(`${base}/api/push/config`, {
      headers: { cookie: cookieA },
    })
    expect(cfgRes.status).toBe(200)
    const cfg = (await cfgRes.json()) as { publicKey: string; count: number }
    expect(cfg.publicKey.length).toBeGreaterThan(60)
    expect(cfg.count).toBe(0)

    const sub = await sampleSubscription(
      "https://fcm.googleapis.com/fcm/send/e2e-shared",
    )

    // Cross-site POST is blocked by CSRF check
    const crossSite = await fetch(`${base}/api/push/subscribe`, {
      method: "POST",
      headers: {
        cookie: cookieA,
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify(sub),
    })
    expect(crossSite.status).toBe(403)

    // Malformed JSON returns 400 (never 500)
    const badJson = await fetch(`${base}/api/push/subscribe`, {
      method: "POST",
      headers: {
        cookie: cookieA,
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        origin: base,
      },
      body: "{not json",
    })
    expect(badJson.status).toBe(400)

    // User A subscribes
    const subA = await fetch(`${base}/api/push/subscribe`, {
      method: "POST",
      headers: {
        cookie: cookieA,
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        origin: base,
      },
      body: JSON.stringify(sub),
    })
    expect(subA.status).toBe(200)
    expect(await subA.json()).toEqual({ ok: true, count: 1 })

    // User B subscribes with the SAME browser endpoint -> User A's count drops to 0
    const subB = await fetch(`${base}/api/push/subscribe`, {
      method: "POST",
      headers: {
        cookie: cookieB,
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        origin: base,
      },
      body: JSON.stringify(sub),
    })
    expect(subB.status).toBe(200)
    expect(await subB.json()).toEqual({ ok: true, count: 1 })

    const cfgA = (await (
      await fetch(`${base}/api/push/config`, { headers: { cookie: cookieA } })
    ).json()) as { count: number }
    expect(cfgA.count).toBe(0)

    // /api/push/test returns redacted summary (no raw results/errors) and enforces 5/min rate limit
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/push/test`, {
        method: "POST",
        headers: {
          cookie: cookieA,
          "content-type": "application/json",
          "sec-fetch-site": "same-origin",
          origin: base,
        },
        body: JSON.stringify({}),
      })
      expect(r.status).toBe(200)
      const body = (await r.json()) as Record<string, unknown>
      expect(body).toEqual({ sent: 0, failed: 0, pruned: 0 })
      expect("results" in body).toBe(false)
    }
    const limited = await fetch(`${base}/api/push/test`, {
      method: "POST",
      headers: {
        cookie: cookieA,
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        origin: base,
      },
      body: JSON.stringify({}),
    })
    expect(limited.status).toBe(429)

    // Unsubscribe removes User B's device
    const unsubRes = await fetch(`${base}/api/push/unsubscribe`, {
      method: "POST",
      headers: {
        cookie: cookieB,
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        origin: base,
      },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    })
    expect(unsubRes.status).toBe(200)
    expect(await unsubRes.json()).toEqual({ ok: true, count: 0 })
  })
})
