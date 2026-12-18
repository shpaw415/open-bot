import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { EventHub } from "./events"
import { PushNotifier, pushPayloadFromEvent } from "./push-notify"
import {
  createVapidAuthorization,
  deleteUserPushSubscriptions,
  encryptWebPushPayload,
  fromBase64Url,
  getOrCreateVapidKeys,
  listPushSubscriptions,
  removePushSubscription,
  sendWebPush,
  sendWebPushToUser,
  toBase64Url,
  upsertPushSubscription,
  validatePushEndpoint,
  validatePushSubscriptionAsync,
  validatePushSubscriptionInput,
} from "./web-push"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "ob-webpush-"))
  dirs.push(dir)
  return openDatabase(join(dir, "test.sqlite"))
}

const fakeGlobalDns = async () => ["142.250.72.10"]

async function generateUaKeys() {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )
  const rawPub = new Uint8Array(
    await crypto.subtle.exportKey("raw", keyPair.publicKey),
  )
  const auth = crypto.getRandomValues(new Uint8Array(16))
  return {
    keyPair,
    rawPub,
    auth,
    keys: {
      p256dh: toBase64Url(rawPub),
      auth: toBase64Url(auth),
    },
  }
}

async function hmacSha256(
  key: Uint8Array,
  data: Uint8Array,
): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    "raw",
    key.buffer.slice(
      key.byteOffset,
      key.byteOffset + key.byteLength,
    ) as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      k,
      data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength,
      ) as ArrayBuffer,
    ),
  )
}

/** Independent RFC 8291 / RFC 8188 decryptor. */
async function decryptAes128Gcm(
  body: Uint8Array,
  uaPrivateKey: CryptoKey,
  uaPublicRaw: Uint8Array,
  authSecret: Uint8Array,
): Promise<Uint8Array> {
  const salt = body.slice(0, 16)
  const idlen = body[20]!
  const asPublicRaw = body.slice(21, 21 + idlen)
  const ciphertext = body.slice(21 + idlen)

  const asPubKey = await crypto.subtle.importKey(
    "raw",
    asPublicRaw.buffer.slice(
      asPublicRaw.byteOffset,
      asPublicRaw.byteOffset + asPublicRaw.byteLength,
    ) as ArrayBuffer,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  )
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: asPubKey },
      uaPrivateKey,
      256,
    ),
  )
  const enc = new TextEncoder()
  const prkKey = await hmacSha256(authSecret, ecdhSecret)
  const keyInfo = new Uint8Array(14 + uaPublicRaw.length + asPublicRaw.length + 1)
  keyInfo.set(enc.encode("WebPush: info\0"), 0)
  keyInfo.set(uaPublicRaw, 14)
  keyInfo.set(asPublicRaw, 14 + uaPublicRaw.length)
  keyInfo[keyInfo.length - 1] = 1
  const ikm = await hmacSha256(prkKey, keyInfo)

  const prk = await hmacSha256(salt, ikm)
  const cekInfo = new Uint8Array([
    ...enc.encode("Content-Encoding: aes128gcm\0"),
    1,
  ])
  const cek = (await hmacSha256(prk, cekInfo)).slice(0, 16)
  const nonceInfo = new Uint8Array([
    ...enc.encode("Content-Encoding: nonce\0"),
    1,
  ])
  const nonce = (await hmacSha256(prk, nonceInfo)).slice(0, 12)

  const aesKey = await crypto.subtle.importKey(
    "raw",
    cek.buffer.slice(cek.byteOffset, cek.byteOffset + cek.byteLength) as ArrayBuffer,
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  )
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: nonce.buffer.slice(
          nonce.byteOffset,
          nonce.byteOffset + nonce.byteLength,
        ) as ArrayBuffer,
      },
      aesKey,
      ciphertext.buffer.slice(
        ciphertext.byteOffset,
        ciphertext.byteOffset + ciphertext.byteLength,
      ) as ArrayBuffer,
    ),
  )
  let end = plain.length - 1
  while (end >= 0 && plain[end] === 0) end--
  expect(plain[end]).toBe(0x02)
  return plain.slice(0, end)
}

describe("web-push crypto and validation", () => {
  test("matches the official RFC 8291 Appendix A test vector byte-for-byte", async () => {
    // Official RFC 8291 Appendix A values
    const uaPublic =
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
    const authSecret = "BTBZMqHH6r4Tts7J_aSIgg"
    const asPublicRaw = fromBase64Url(
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    )
    const asPrivateD = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"
    const salt = fromBase64Url("DGv6ra1nlYgDCS1FRnbzlw")
    const expectedBase64Url =
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"

    const asJwk: JsonWebKey = {
      kty: "EC",
      crv: "P-256",
      x: toBase64Url(asPublicRaw.slice(1, 33)),
      y: toBase64Url(asPublicRaw.slice(33, 65)),
      d: asPrivateD,
    }
    const asPrivateKey = await crypto.subtle.importKey(
      "jwk",
      asJwk,
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )
    const asPublicKey = await crypto.subtle.importKey(
      "raw",
      asPublicRaw.buffer.slice(
        asPublicRaw.byteOffset,
        asPublicRaw.byteOffset + asPublicRaw.byteLength,
      ) as ArrayBuffer,
      { name: "ECDH", namedCurve: "P-256" },
      true,
      [],
    )

    const encrypted = await encryptWebPushPayload(
      new TextEncoder().encode("When I grow up, I want to be a watermelon"),
      { p256dh: uaPublic, auth: authSecret },
      {
        salt,
        localKeyPair: { privateKey: asPrivateKey, publicKey: asPublicKey },
        recordSize: 4096,
      },
    )
    expect(toBase64Url(encrypted)).toBe(expectedBase64Url)
  })

  test("encrypts RFC 8291 aes128gcm payload that round-trips cleanly", async () => {
    const ua = await generateUaKeys()
    const payloadObj = {
      id: "msg_1",
      tag: "ob-reply:msg_1",
      kind: "reply",
      title: "Mon fil",
      body: "Voici la réponse avec accents éàü 🚀",
      url: "/chat?thread=ses_1",
    }
    const raw = new TextEncoder().encode(JSON.stringify(payloadObj))
    const encrypted = await encryptWebPushPayload(raw, ua.keys)
    expect(encrypted.length).toBeGreaterThan(86 + raw.length)
    expect(encrypted[20]).toBe(65)
    expect(encrypted[21]).toBe(0x04)

    const decrypted = await decryptAes128Gcm(
      encrypted,
      ua.keyPair.privateKey,
      ua.rawPub,
      ua.auth,
    )
    expect(JSON.parse(new TextDecoder().decode(decrypted))).toEqual(payloadObj)
  })

  test("VAPID keys are concurrency-safe on cold start and produce verifiable ES256 JWTs", async () => {
    const db = tempDb()
    const [a, b, c] = await Promise.all([
      getOrCreateVapidKeys(db),
      getOrCreateVapidKeys(db),
      getOrCreateVapidKeys(db),
    ])
    expect(a.publicKey).toBe(b.publicKey)
    expect(b.publicKey).toBe(c.publicKey)
    const pubBytes = fromBase64Url(a.publicKey)
    expect(pubBytes.length).toBe(65)
    expect(pubBytes[0]).toBe(0x04)

    const authHeader = await createVapidAuthorization(
      "https://fcm.googleapis.com/fcm/send/abc123",
      a,
      1_700_000_000_000,
    )
    const match = authHeader.match(/^vapid t=([^,]+), k=(.+)$/)
    expect(match).not.toBeNull()
    expect(match![2]).toBe(a.publicKey)

    const [h, p, s] = match![1]!.split(".")
    const header = JSON.parse(new TextDecoder().decode(fromBase64Url(h!)))
    const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(p!)))
    expect(header).toEqual({ typ: "JWT", alg: "ES256" })
    expect(claims.aud).toBe("https://fcm.googleapis.com")
    expect(claims.exp).toBe(1_700_000_000 + 12 * 3600)

    const sigBytes = fromBase64Url(s!)
    expect(sigBytes.length).toBe(64)
    const verifyKey = await crypto.subtle.importKey(
      "raw",
      pubBytes.buffer.slice(
        pubBytes.byteOffset,
        pubBytes.byteOffset + pubBytes.byteLength,
      ) as ArrayBuffer,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    )
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verifyKey,
      sigBytes.buffer.slice(
        sigBytes.byteOffset,
        sigBytes.byteOffset + sigBytes.byteLength,
      ) as ArrayBuffer,
      new TextEncoder().encode(`${h}.${p}`),
    )
    expect(verified).toBe(true)
  })

  test("blocks SSRF bypasses (IPv4-mapped IPv6, link-local, single-label, non-443, DNS, redirects) and invalid P-256 points", async () => {
    expect(
      validatePushEndpoint(
        "https://updates.push.services.mozilla.com/wpush/v2/abc",
      ),
    ).toBe("https://updates.push.services.mozilla.com/wpush/v2/abc")
    expect(
      validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc"),
    ).toBe("https://fcm.googleapis.com/fcm/send/abc")
    expect(validatePushEndpoint("https://web.push.apple.com/QBSxyz")).toBe(
      "https://web.push.apple.com/QBSxyz",
    )
    expect(
      validatePushEndpoint("https://wns2-bl2p.notify.windows.com/w/?token=1"),
    ).toBe("https://wns2-bl2p.notify.windows.com/w/?token=1")

    const badUrls = [
      "http://fcm.googleapis.com/x",
      "https://fcm.googleapis.com:8443/x",
      "https://localhost/push",
      "https://opencode/push",
      "https://viking/push",
      "https://127.0.0.1/push",
      "https://10.0.0.5/push",
      "https://172.17.0.2/push",
      "https://192.168.1.2/push",
      "https://169.254.169.254/latest",
      "https://198.18.0.1/push",
      "https://224.0.0.1/push",
      "https://[::1]/push",
      "https://[::127.0.0.1]/push",
      "https://[::169.254.169.254]/push",
      "https://[::ffff:127.0.0.1]/push",
      "https://[::ffff:7f00:1]/push",
      "https://[::ffff:0:127.0.0.1]/push",
      "https://[fc00::1]/push",
      "https://[fd12::1]/push",
      "https://[fe80::1]/push",
      "https://[fe90::1]/push",
      "https://[ff02::1]/push",
      "https://user:pass@fcm.googleapis.com/x",
    ]
    for (const url of badUrls) {
      expect(() => validatePushEndpoint(url)).toThrow()
    }

    const ua = await generateUaKeys()
    const parsed = validatePushSubscriptionInput({
      endpoint: "https://fcm.googleapis.com/fcm/send/sub1",
      keys: ua.keys,
    })
    expect(parsed.endpoint).toBe("https://fcm.googleapis.com/fcm/send/sub1")

    // Invalid elliptic-curve point (65 bytes starting with 0x04, but all zeros -> not on P-256)
    const bogusPub = new Uint8Array(65)
    bogusPub[0] = 0x04
    await expect(
      validatePushSubscriptionAsync({
        endpoint: "https://fcm.googleapis.com/fcm/send/sub1",
        keys: { p256dh: toBase64Url(bogusPub), auth: ua.keys.auth },
      }),
    ).rejects.toThrow()

    // DNS resolving to private IP blocks outbound fetch completely
    const db = tempDb()
    const vapid = await getOrCreateVapidKeys(db)
    let called = false
    const dnsBlocked = await sendWebPush(
      { endpoint: "https://rebind.example.com/push", keys: ua.keys },
      vapid,
      {
        id: "t1",
        tag: "ob-test:t1",
        kind: "test",
        title: "Test",
        body: "",
      },
      {
        resolveDns: async () => ["127.0.0.1"],
        fetchImpl: (async () => {
          called = true
          return new Response(null, { status: 201 })
        }) as unknown as typeof fetch,
      },
    )
    expect(dnsBlocked.ok).toBe(false)
    expect(called).toBe(false)

    // Outbound fetch sets redirect: "error"
    let seenRedirect: RequestRedirect | undefined
    await sendWebPush(
      { endpoint: "https://fcm.googleapis.com/fcm/send/ok", keys: ua.keys },
      vapid,
      {
        id: "t2",
        tag: "ob-test:t2",
        kind: "test",
        title: "Test",
        body: "",
      },
      {
        resolveDns: fakeGlobalDns,
        fetchImpl: (async (_u: RequestInfo | URL, init?: RequestInit) => {
          seenRedirect = init?.redirect
          return new Response(null, { status: 201 })
        }) as typeof fetch,
      },
    )
    expect(seenRedirect).toBe("error")
  })

  test("enforces global endpoint ownership (no cross-user leak on shared browsers) and prunes 410", async () => {
    const db = tempDb()
    const ua1 = await generateUaKeys()
    const ua2 = await generateUaKeys()
    const sharedEndpoint = "https://fcm.googleapis.com/fcm/send/shared-browser"

    // User A subscribes on shared browser
    upsertPushSubscription(db, "userA", {
      endpoint: sharedEndpoint,
      keys: ua1.keys,
    })
    expect(listPushSubscriptions(db, "userA")).toHaveLength(1)

    // User B signs into the same browser and subscribes with the same endpoint ->
    // ownership transfers atomically away from User A.
    upsertPushSubscription(db, "userB", {
      endpoint: sharedEndpoint,
      keys: ua1.keys,
    })
    expect(listPushSubscriptions(db, "userA")).toHaveLength(0)
    expect(listPushSubscriptions(db, "userB")).toHaveLength(1)

    // Also add a dead endpoint to User B and verify 410 pruning
    upsertPushSubscription(db, "userB", {
      endpoint: "https://fcm.googleapis.com/fcm/send/gone",
      keys: ua2.keys,
    })
    const summary = await sendWebPushToUser(
      db,
      "userB",
      {
        id: "n1",
        tag: "ob-reply:n1",
        kind: "reply",
        title: "Hello",
        body: "World",
        url: "/chat?thread=s1",
      },
      {
        resolveDns: fakeGlobalDns,
        fetchImpl: (async (input: RequestInfo | URL) =>
          new Response(null, {
            status: String(input).endsWith("/gone") ? 410 : 201,
          })) as typeof fetch,
      },
    )
    expect(summary.sent).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.pruned).toBe(1)
    expect(listPushSubscriptions(db, "userB").map((s) => s.endpoint)).toEqual([
      sharedEndpoint,
    ])

    removePushSubscription(db, "userB", sharedEndpoint)
    expect(listPushSubscriptions(db, "userB")).toHaveLength(0)

    upsertPushSubscription(db, "userB", {
      endpoint: "https://fcm.googleapis.com/fcm/send/cleanup",
      keys: ua1.keys,
    })
    deleteUserPushSubscriptions(db, "userB")
    expect(listPushSubscriptions(db, "userB")).toHaveLength(0)
  })
})

describe("PushNotifier event & reply dispatch", () => {
  test("ignores bare cron.notices, matches client tags, and maps guard/question events", () => {
    // Bare cron.notices (no id) must NOT synthesize a fake notification
    expect(pushPayloadFromEvent({ type: "cron.notices" })).toBeNull()
    expect(
      pushPayloadFromEvent({
        type: "cron.notices",
        properties: { viewed: true },
      }),
    ).toBeNull()
    const cron = pushPayloadFromEvent({
      type: "cron.notices",
      properties: {
        id: "c1",
        jobName: "Veille",
        summary: "3 articles",
        deliverySessionId: "ses_c",
      },
    })
    expect(cron?.payload).toMatchObject({
      tag: "ob-cron:c1",
      title: "Veille",
      body: "3 articles",
      url: "/chat?thread=ses_c",
    })

    // Plugin/hardware/permission tags preserve raw heading for exact parity with notices.ts
    const pluginNotice = pushPayloadFromEvent({
      type: "plugin.notice",
      properties: {
        pluginId: "p1",
        name: "Stock",
        title: "Line 1\nLine 2",
        body: "Done",
      },
    })
    expect(pluginNotice?.payload.tag).toBe("ob-plugin-notice:p1:Line 1\nLine 2")

    // Plugin trust request links to /config/plugins?tab=policies
    const trust = pushPayloadFromEvent({
      type: "plugin.trustRequest",
      properties: { id: "tr1", pluginName: "Demo" },
    })
    expect(trust?.payload.url).toBe("/config/plugins?tab=policies")

    // Language support
    const qEn = pushPayloadFromEvent(
      {
        type: "questions.changed",
        properties: {
          created: { id: "q1", title: "Confirm send", threadId: "ses_1" },
        },
      },
      1000,
      "en",
    )
    expect(qEn?.payload.title).toContain("Your answer is needed")
  })

  test("EventHub.emit pushes when offline and suppresses push when user is actively watching", async () => {
    const db = tempDb()
    const ua = await generateUaKeys()
    upsertPushSubscription(db, "u1", {
      endpoint: "https://fcm.googleapis.com/fcm/send/u1",
      keys: ua.keys,
    })
    const pushed: Uint8Array[] = []
    const notifier = new PushNotifier(
      db,
      async () => null,
      (async (_url: RequestInfo | URL, init?: RequestInit) => {
        pushed.push(new Uint8Array(init?.body as ArrayBuffer))
        return new Response(null, { status: 201 })
      }) as typeof fetch,
      { resolveDns: fakeGlobalDns },
    )
    const hub = new EventHub(
      async () => null,
      undefined,
      undefined,
      undefined,
      (userId, event) => notifier.observeEmitted(userId, event),
    )
    notifier.setPresenceLookup(hub)

    // No sockets connected -> push fires
    hub.emit("u1", {
      type: "cron.notices",
      properties: { id: "c_offline", jobName: "Daily", summary: "OK" },
    })
    await Bun.sleep(50)
    expect(pushed).toHaveLength(1)

    // Attach a focused socket -> cron push is suppressed (in-page dialog handles it)
    const ws = { send() {} }
    hub.attach(ws, "u1")
    hub.updatePresence("u1", ws, {
      visible: true,
      focused: true,
      tab: "chat",
      sessionId: "ses_1",
    })
    hub.emit("u1", {
      type: "cron.notices",
      properties: { id: "c_focused", jobName: "Daily", summary: "OK" },
    })
    await Bun.sleep(50)
    expect(pushed).toHaveLength(1)

    // Blur window -> push fires again
    hub.updatePresence("u1", ws, {
      visible: true,
      focused: false,
      tab: "chat",
      sessionId: "ses_1",
    })
    hub.emit("u1", {
      type: "cron.notices",
      properties: { id: "c_blurred", jobName: "Daily", summary: "OK" },
    })
    await Bun.sleep(50)
    expect(pushed).toHaveLength(2)

    hub.forget("u1")
  })

  test("fails closed if /session/:id metadata fetch fails and skips active focused chat", async () => {
    const db = tempDb()
    const ua = await generateUaKeys()
    upsertPushSubscription(db, "u1", {
      endpoint: "https://fcm.googleapis.com/fcm/send/u1",
      keys: ua.keys,
    })
    const now = Date.now()
    const pushed: Uint8Array[] = []
    let msgFetched = false
    const notifier = new PushNotifier(
      db,
      async () => ({ base: "http://opencode.local", auth: "Basic x" }),
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === "http://opencode.local/session/ses_err") {
          return new Response("down", { status: 502 })
        }
        if (url === "http://opencode.local/session/ses_user") {
          return Response.json({ id: "ses_user", title: "Mon projet" })
        }
        if (url.includes("/session/ses_err/message")) {
          msgFetched = true
          return Response.json([])
        }
        if (url.includes("/session/ses_user/message")) {
          return Response.json([
            {
              info: {
                id: "msg_42",
                role: "assistant",
                time: { created: now + 10, completed: now + 100 },
              },
              parts: [{ type: "text", text: "Tout est prêt !" }],
            },
          ])
        }
        if (url.startsWith("https://fcm.googleapis.com/")) {
          pushed.push(new Uint8Array(init?.body as ArrayBuffer))
          return new Response(null, { status: 201 })
        }
        return new Response("not found", { status: 404 })
      }) as typeof fetch,
      { resolveDns: fakeGlobalDns },
    )

    // Session metadata 502 -> must fail closed and never fetch messages or push
    notifier.observeUpstream("u1", {
      type: "session.status",
      properties: { sessionID: "ses_err", status: { type: "busy" } },
    })
    notifier.observeUpstream("u1", {
      type: "session.idle",
      properties: { sessionID: "ses_err" },
    })
    await Bun.sleep(50)
    expect(msgFetched).toBe(false)
    expect(pushed).toHaveLength(0)

    // Normal user session pushes once across session.status:idle + session.idle
    notifier.observeUpstream("u1", {
      type: "session.status",
      properties: { sessionID: "ses_user", status: { type: "busy" } },
    })
    notifier.observeUpstream("u1", {
      type: "session.status",
      properties: { sessionID: "ses_user", status: { type: "idle" } },
    })
    notifier.observeUpstream("u1", {
      type: "session.idle",
      properties: { sessionID: "ses_user" },
    })
    await Bun.sleep(80)
    expect(pushed).toHaveLength(1)
    const decrypted = await decryptAes128Gcm(
      pushed[0]!,
      ua.keyPair.privateKey,
      ua.rawPub,
      ua.auth,
    )
    expect(JSON.parse(new TextDecoder().decode(decrypted))).toMatchObject({
      id: "msg_42",
      tag: "ob-reply:msg_42",
      title: "Mon projet",
      body: "Tout est prêt !",
      url: "/chat?thread=ses_user",
    })
  })
})
