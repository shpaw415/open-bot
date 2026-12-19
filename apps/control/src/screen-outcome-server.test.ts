import { expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { sha256 } from "./passwords"
import { createServer } from "./server"

test("screen outcome HTTP routes persist per user, enforce CSRF, and broadcast live updates", async () => {
  const db = openDatabase(":memory:")
  const events: Array<{ userId: string; event: unknown }> = []
  const hub = {
    emit(userId: string, event: unknown) {
      events.push({ userId, event })
    },
  }
  const server = createServer(db, {} as never, "127.0.0.1", hub as never, {
    port: 0,
  })
  const origin = `http://127.0.0.1:${server.port}`
  const url = `${origin}/api/desktop/screen/outcome`
  try {
    for (const id of ["u1", "u2"]) {
      db.createUser({
        id,
        email: `${id}@example.com`,
        passwordHash: "unused",
        createdAt: 1,
        mustChangePassword: false,
        role: "user",
        disabled: false,
        marketplaceApiKey: null,
      })
      db.createSession({
        id: `tok_${id}`,
        userId: id,
        tokenHash: sha256(`tok_${id}`),
        expiresAt: Date.now() + 60_000,
      })
    }

    // Unauthenticated rejected.
    expect((await fetch(`${url}?sessionId=ses_1`)).status).toBe(401)

    // Cross-origin cookie mutation rejected by CSRF guard.
    const csrfRes = await fetch(url, {
      method: "PUT",
      headers: {
        cookie: "ob_session=tok_u1",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "ses_1",
        stamp: "id:m1",
        kind: "later",
      }),
    })
    expect(csrfRes.status).toBe(403)

    // Validation errors return 400.
    const badRes = await fetch(url, {
      method: "PUT",
      headers: {
        cookie: "ob_session=tok_u1",
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sessionId: "ses_1", stamp: "id:m1", kind: "nope" }),
    })
    expect(badRes.status).toBe(400)

    // Save + read + user isolation + event broadcast.
    const putRes = await fetch(url, {
      method: "PUT",
      headers: {
        cookie: "ob_session=tok_u1",
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "ses_1",
        stamp: "id:m1",
        kind: "later",
      }),
    })
    expect(putRes.status).toBe(200)
    expect(await putRes.json()).toEqual({
      sessionId: "ses_1",
      outcome: { stamp: "id:m1", kind: "later" },
    })

    const getU1 = await fetch(`${url}?sessionId=ses_1`, {
      headers: { cookie: "ob_session=tok_u1" },
    })
    expect(await getU1.json()).toEqual({
      sessionId: "ses_1",
      outcome: { stamp: "id:m1", kind: "later" },
    })

    const getU2 = await fetch(`${url}?sessionId=ses_1`, {
      headers: { cookie: "ob_session=tok_u2" },
    })
    expect(await getU2.json()).toEqual({
      sessionId: "ses_1",
      outcome: null,
    })

    // Delete clears DB and emits null outcome.
    const delRes = await fetch(url, {
      method: "DELETE",
      headers: {
        cookie: "ob_session=tok_u1",
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sessionId: "ses_1" }),
    })
    expect(delRes.status).toBe(200)
    expect(await delRes.json()).toEqual({ sessionId: "ses_1", outcome: null })
    expect(db.threadScreenOutcome("u1", "ses_1")).toBeNull()

    expect(events).toEqual([
      {
        userId: "u1",
        event: {
          type: "screen.outcome",
          properties: {
            sessionID: "ses_1",
            outcome: { stamp: "id:m1", kind: "later" },
          },
        },
      },
      {
        userId: "u1",
        event: {
          type: "screen.outcome",
          properties: {
            sessionID: "ses_1",
            outcome: null,
          },
        },
      },
    ])
  } finally {
    server.stop(true)
  }
})
