import { expect, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { sha256 } from "../passwords"
import * as threads from "../threads"
import { createServer } from "../server"
import { passwordRequests } from "./requests"
import { encode, rsa, unpack, type Ticket } from "./protocol"
import {
  prepareSave,
  prepareSend,
} from "../../../web/src/password-manager/vault"

test("the control listener separates browser and desktop, rechecks the initiating token, and cancels a disconnected caller", async () => {
  const db = openDatabase(":memory:")
  db.createUser({
    id: "u",
    email: "u@example.test",
    passwordHash: "unused",
    role: "user",
    disabled: false,
    mustChangePassword: false,
    createdAt: 1,
  })
  const credentials = {
    opencodePassword: "fixture",
    llmToken: "agent",
    vikingKey: "fixture",
  }
  db.ensureDesktop({
    ...credentials,
    userId: "u",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  db.createSession({
    id: "s",
    userId: "u",
    tokenHash: sha256("fixture"),
    expiresAt: Date.now() + 60000,
  })
  const ordinary = spyOn(threads, "relayTargetError").mockResolvedValue({
    base: "unused",
    headers: {},
  })
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    { emit() {} } as never,
    { port: 0, idleTimeout: 1 },
  )
  const base = server.url.origin + "/api/passwords/"
  const browser = (action: string, value?: unknown) =>
    fetch(base + action, {
      method: value ? "POST" : "GET",
      headers: {
        cookie: "ob_session=fixture",
        origin: server.url.origin,
        "sec-fetch-site": "same-origin",
        "x-open-bot-passwords": "1",
        "content-type": "application/json",
      },
      body: value ? JSON.stringify(value) : undefined,
    })
  async function pending(required = true) {
    for (let i = 0; i < 150; i++) {
      const response = await browser("pending")
      const ticket = (await response.json()).ticket as Ticket | null
      if (Boolean(ticket) === required) return ticket!
      await Bun.sleep(10)
    }
    throw new Error("Pending state not reached")
  }
  try {
    const origin = "https://example.test",
      sessionId = "ses_fixture"
    const entry = { origin, username: "alice", password: "test item" }
    const saved = await prepareSave("u", [entry], null, "only test master")
    expect((await browser("vault", saved.payload)).status).toBe(200)
    expect(
      (
        await fetch(base + "vault", {
          headers: { authorization: "Bearer agent" },
        })
      ).status,
    ).toBe(403)
    expect((await fetch(base + "vault")).status).toBe(401)
    const keys = await crypto.subtle.generateKey(
      {
        ...rsa,
        modulusLength: 3072,
        publicExponent: new Uint8Array([1, 0, 1]),
      },
      false,
      ["encrypt", "decrypt"],
    )
    const recipient = encode(
      await crypto.subtle.exportKey("spki", keys.publicKey),
    )
    const request = (signal?: AbortSignal) =>
      fetch(base + "request", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer agent",
        },
        signal,
        body: JSON.stringify({ sessionId, origin, recipient }),
      })
    const stop = new AbortController()
    const first = request(stop.signal).catch(() => null)
    await pending()
    stop.abort()
    await first
    expect(await pending(false)).toBeNull()
    const waiting = request()
    const ticket = await pending()
    await Bun.sleep(1300)
    const release = await prepareSend(saved.vault, ticket, entry)
    expect((await browser("send", release)).status).toBe(200)
    expect(
      await unpack(keys.privateKey, ticket, await (await waiting).json()),
    ).toEqual({ username: entry.username, password: entry.password })
    const last = request()
    const next = await pending()
    const stale = await prepareSend(saved.vault, next, entry)
    db.rotateDesktopTokens("u", { ...credentials, llmToken: "rotated" })
    expect((await browser("send", stale)).ok).toBe(false)
    expect(await pending(false)).toBeNull()
    expect((await last).status).toBe(410)
  } finally {
    passwordRequests.clear()
    ordinary.mockRestore()
    await server.stop(true)
    db.close()
  }
}, 25000)
