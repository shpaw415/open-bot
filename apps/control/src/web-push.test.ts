import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { browserKeyApproval } from "../../../packages/message-sync/plugin-key"
import type { NotifyChannel } from "../../../packages/notify-policy"
import { EventHub } from "./events"
import { patchNotifyPolicy } from "./notify-policy"
import {
  notifyChannelForEvent,
  pickFreshReply,
  PushNotifier,
  pushPayloadFromEvent,
} from "./push-notify"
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
  const keyInfo = new Uint8Array(
    14 + uaPublicRaw.length + asPublicRaw.length + 1,
  )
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
    cek.buffer.slice(
      cek.byteOffset,
      cek.byteOffset + cek.byteLength,
    ) as ArrayBuffer,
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
  test("push previews never repeat a key challenge or guess an absent screen parent", () => {
    const time = "2026-12-19T18:10:52.178Z"
    const parent = (text: string) => ({
      info: { id: "parent", role: "user" },
      parts: [{ type: "text", text }],
    })
    const key = parent(browserKeyApproval("sr_a1", time))
    const text = "Sign in ![screen](open-bot://screen)"
    const reply = {
      info: { id: "reply", role: "assistant", parentID: "parent", time: { completed: 1000 } },
      parts: [{ type: "text", text }],
    }
    const pick = (...messages: unknown[]) => pickFreshReply(messages, 1000, "ses_x")
    expect(pick(key, reply)).toBeNull()
    expect(pick({ ...reply, keyApprovalParent: "parent" })).toBeNull()
    const split = { ...reply, parts: ["Sign in ![screen](open-bot:", "//screen)"].map(text => ({ type: "text", text })) }
    expect(pick(key, split)).toBeNull()
    expect(pick({ ...split, keyApprovalParent: "parent" })).toBeNull()
    expect(pick(split)?.text).toBe("Open the conversation to view this reply.")
    const bare = { ...reply, parts: ["Sign in", "open-bot:", "//screen"].map(text => ({ type: "text", text })) }
    expect(pick(key, bare)).toBeNull()
    expect(pick(bare)?.text).toBe("Open the conversation to view this reply.")
    expect(pick(reply)?.text).toBe("Open the conversation to view this reply.")
    expect(pick(parent("Ordinary login"), reply)?.text).toBe(text)
    expect(pick(key, { ...reply, parts: [{ type: "text", text: "Saved" }] })?.text).toBe("Saved")
  })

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
  test("every noticed event names its policy channel; the test push names none", () => {
    const expected: Record<string, NotifyChannel> = {
      "security.notice": "security",
      "plugin.notice": "plugin",
      "hardware.notice": "hardware",
      "subscription.notice": "subscription",
      "permission.notice": "permission",
      "question.reminder": "reminder",
      "questions.changed": "question",
      "cron.notices": "cron",
      "reset.request": "reset",
      "plugin.trustRequest": "trust",
    }
    for (const [type, channel] of Object.entries(expected)) {
      expect(notifyChannelForEvent(type)).toBe(channel)
    }
    expect(notifyChannelForEvent("session.idle")).toBeNull()
    expect(notifyChannelForEvent("notify.policy")).toBeNull()
    // The policy's own echo never becomes a push.
    expect(
      pushPayloadFromEvent({ type: "notify.policy", properties: {} }),
    ).toBeNull()
    expect(
      pushPayloadFromEvent({
        type: "cron.notices",
        properties: { id: "c1", jobName: "Daily", summary: "OK" },
      })?.channel,
    ).toBe("cron")
  })

  test("the policy gates Web Push: a muted type is never sent, and a conversation rule overrides its type", async () => {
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
    // Sends are concurrent: compare as a set, the order of arrival is not the subject.
    const sent = async () => {
      const out: string[] = []
      for (const body of pushed) {
        const plain = await decryptAes128Gcm(
          body,
          ua.keyPair.privateKey,
          ua.rawPub,
          ua.auth,
        )
        out.push(
          (JSON.parse(new TextDecoder().decode(plain)) as { id: string }).id,
        )
      }
      return out.sort()
    }
    const question = (id: string, threadId: string) => ({
      type: "questions.changed",
      properties: { created: { id, title: "Go on?", threadId } },
    })

    // The default: a request for an answer pushes.
    notifier.observeEmitted("u1", question("q_default", "ses_plain"))
    await Bun.sleep(50)
    expect(await sent()).toEqual(["question:q_default"])

    // Agent requests muted everywhere: neither conversation is pushed, and
    // the other kinds are untouched.
    patchNotifyPolicy(db, "u1", { types: { question: false } })
    notifier.observeEmitted("u1", question("q_a", "ses_a"))
    notifier.observeEmitted("u1", question("q_b", "ses_b"))
    notifier.observeEmitted("u1", {
      type: "cron.notices",
      properties: { id: "c_still", jobName: "Daily", summary: "OK" },
    })
    await Bun.sleep(50)
    expect(await sent()).toEqual(["cron:c_still", "question:q_default"])

    // One conversation is allowed back on.
    patchNotifyPolicy(db, "u1", { threads: { ses_a: "allow" } })
    notifier.observeEmitted("u1", question("q_a2", "ses_a"))
    notifier.observeEmitted("u1", question("q_b2", "ses_b"))
    await Bun.sleep(50)
    expect(await sent()).toEqual([
      "cron:c_still",
      "question:q_a2",
      "question:q_default",
    ])

    // Requests allowed again, that conversation muted for everything it emits.
    patchNotifyPolicy(db, "u1", {
      types: { question: null },
      threads: { ses_a: "mute" },
    })
    notifier.observeEmitted("u1", question("q_a3", "ses_a"))
    notifier.observeEmitted("u1", {
      type: "question.reminder",
      properties: { id: "q_old", title: "Go on?", threadId: "ses_a" },
    })
    notifier.observeEmitted("u1", {
      type: "cron.notices",
      properties: {
        id: "c_there",
        jobName: "Daily",
        deliverySessionId: "ses_a",
      },
    })
    notifier.observeEmitted("u1", question("q_b3", "ses_b"))
    // A kind with no conversation is not touched by a conversation rule.
    notifier.observeEmitted("u1", {
      type: "security.notice",
      properties: { findingId: 9, severity: "high", title: "x" },
    })
    await Bun.sleep(50)
    expect(await sent()).toEqual([
      "cron:c_still",
      "question:q_a2",
      "question:q_b3",
      "question:q_default",
      "security:9",
    ])
  })

  test("a reply push follows the policy: a muted turn is never fetched, and a conversation can be allowed back", async () => {
    const db = tempDb()
    const ua = await generateUaKeys()
    upsertPushSubscription(db, "u1", {
      endpoint: "https://fcm.googleapis.com/fcm/send/u1",
      keys: ua.keys,
    })
    const now = Date.now()
    const pushed: Uint8Array[] = []
    const fetched: string[] = []
    const notifier = new PushNotifier(
      db,
      async () => ({ base: "http://opencode.local", auth: "Basic x" }),
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith("https://fcm.googleapis.com/")) {
          pushed.push(new Uint8Array(init?.body as ArrayBuffer))
          return new Response(null, { status: 201 })
        }
        fetched.push(url)
        const id = url.match(/\/session\/(ses_[a-z]+)/)?.[1] ?? ""
        // The user mutes this conversation while its reply is being read.
        if (url.endsWith(`/session/${id}`) && id === "ses_flip")
          patchNotifyPolicy(db, "u1", { threads: { ses_flip: "mute" } })
        if (url.includes("/message")) {
          return Response.json([
            {
              info: {
                id: `msg_${id}`,
                role: "assistant",
                time: { created: now, completed: now + 10 },
              },
              parts: [{ type: "text", text: "prêt" }],
            },
          ])
        }
        return Response.json({ id, title: "Mon projet" })
      }) as typeof fetch,
      { resolveDns: fakeGlobalDns },
    )
    const finish = (id: string) => {
      notifier.observeUpstream("u1", {
        type: "session.status",
        properties: { sessionID: id, status: { type: "busy" } },
      })
      notifier.observeUpstream("u1", {
        type: "session.idle",
        properties: { sessionID: id },
      })
    }
    const sent = async () => {
      const out: string[] = []
      for (const body of pushed) {
        const plain = await decryptAes128Gcm(
          body,
          ua.keyPair.privateKey,
          ua.rawPub,
          ua.auth,
        )
        out.push(
          (JSON.parse(new TextDecoder().decode(plain)) as { sessionId: string })
            .sessionId,
        )
      }
      return out
    }

    finish("ses_plain")
    await Bun.sleep(80)
    expect(await sent()).toEqual(["ses_plain"])

    // Replies muted everywhere: a finished turn costs no fetch at all.
    patchNotifyPolicy(db, "u1", { types: { reply: false } })
    let before = fetched.length
    finish("ses_muted")
    await Bun.sleep(50)
    expect(fetched.length).toBe(before)
    expect(await sent()).toEqual(["ses_plain"])

    // One conversation is allowed back on, with a message id of its own.
    patchNotifyPolicy(db, "u1", { threads: { ses_watch: "allow" } })
    finish("ses_watch")
    await Bun.sleep(80)
    expect(await sent()).toEqual(["ses_plain", "ses_watch"])

    // Replies allowed again, one noisy conversation muted.
    patchNotifyPolicy(db, "u1", {
      types: { reply: null },
      threads: { ses_watch: null, ses_noisy: "mute" },
    })
    before = fetched.length
    finish("ses_noisy")
    await Bun.sleep(50)
    expect(fetched.length).toBe(before)
    expect(await sent()).toEqual(["ses_plain", "ses_watch"])

    // Muted while its reply was being read: the check before sending holds.
    finish("ses_flip")
    await Bun.sleep(80)
    expect(fetched.filter((url) => url.includes("ses_flip"))).toHaveLength(2)
    expect(await sent()).toEqual(["ses_plain", "ses_watch"])
  })
})

describe("delivery lifecycle", () => {
  const endpoint = "https://push.example/device-private"
  const payload = {
    kind: "test",
    id: "id",
    tag: "tag",
    title: "title",
    body: "",
  } as const

  test("a transfer during DNS stops dispatch and transport failures retain no endpoint", async () => {
    const db = tempDb()
    const { keys } = await generateUaKeys()
    upsertPushSubscription(db, "a", { endpoint, keys })
    let calls = 0
    const fetchImpl = (async (_url: RequestInfo | URL): Promise<Response> => {
      calls++
      throw Error(`failed to reach ${endpoint}`)
    }) as typeof fetch
    const outcome = await sendWebPushToUser(db, "a", payload, {
      resolveDns: async () => {
        upsertPushSubscription(db, "b", { endpoint, keys })
        return fakeGlobalDns()
      },
      fetchImpl,
    })
    expect(outcome).toEqual({ sent: 0, failed: 1, pruned: 0 })
    expect(calls).toBe(0)
    const failure = await sendWebPush(
      { endpoint, keys },
      await getOrCreateVapidKeys(db),
      payload,
      {
        resolveDns: fakeGlobalDns,
        fetchImpl,
      },
    )
    expect(calls).toBe(1)
    expect(failure).toEqual({ ok: false })
  })

  test("late 410s only prune unchanged registrations in a mixed delivery", async () => {
    const db = tempDb()
    const { keys } = await generateUaKeys()
    for (const path of ["gone", "renewed", "ok"])
      upsertPushSubscription(db, "a", { endpoint: endpoint + path, keys }, 100)
    const outcome = await sendWebPushToUser(db, "a", payload, {
      resolveDns: fakeGlobalDns,
      fetchImpl: (async (url: RequestInfo | URL) => {
        if (String(url).endsWith("renewed"))
          upsertPushSubscription(db, "a", { endpoint: String(url), keys }, 100)
        return new Response(null, {
          status: String(url).endsWith("ok") ? 201 : 410,
        })
      }) as typeof fetch,
    })
    expect(outcome).toEqual({ sent: 1, failed: 2, pruned: 1 })
    expect(listPushSubscriptions(db, "a").map((row) => row.endpoint)).toEqual([
      `${endpoint}renewed`,
      `${endpoint}ok`,
    ])
    upsertPushSubscription(db, "b", { endpoint: `${endpoint}renewed`, keys })
    expect(listPushSubscriptions(db, "a").map((row) => row.endpoint)).toEqual([
      `${endpoint}ok`,
    ])
  })

  test("the push deadline includes a DNS resolver that never returns", async () => {
    const db = tempDb()
    const { keys } = await generateUaKeys()
    const vapid = await getOrCreateVapidKeys(db)
    const deadline = new AbortController()
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
      deadline.signal,
    )
    let calls = 0
    try {
      const result = await sendWebPush({ endpoint, keys }, vapid, payload, {
        resolveDns: () => {
          deadline.abort()
          return new Promise<string[]>(() => {})
        },
        fetchImpl: (async (_url: RequestInfo | URL) => {
          calls++
          return new Response()
        }) as typeof fetch,
      })
      expect(timeout).toHaveBeenCalledWith(10_000)
      expect(result.ok).toBe(false)
      expect(calls).toBe(0)
    } finally {
      timeout.mockRestore()
    }
  })

  test("streaming skips all reads and checks live subscriptions when the turn ends", () => {
    const db = tempDb()
    const keys = { auth: "placeholder", p256dh: "placeholder" }
    upsertPushSubscription(db, "a", { endpoint, keys })
    const reads = spyOn(db, "getSetting")
    const clock = spyOn(Date, "now").mockReturnValue(100)
    let resolves = 0
    try {
      const notifier = new PushNotifier(db, async () => {
        resolves++
        return null
      })
      const delta = {
        type: "message.part.updated",
        properties: { part: { sessionID: "s" } },
      }
      for (const user of ["a", "b"]) {
        for (let i = 0; i < 10_000; i++) {
          notifier.observeUpstream(user, delta)
          notifier.observeEmitted(user, { type: "plugins.changed" })
        }
      }
      expect(reads).not.toHaveBeenCalled()
      notifier.observeUpstream("b", {
        type: "session.idle",
        properties: { sessionID: "s" },
      })
      expect(resolves).toBe(0)
      notifier.observeUpstream("b", delta)
      upsertPushSubscription(db, "b", { endpoint: `${endpoint}b`, keys })
      notifier.observeUpstream("b", {
        type: "session.idle",
        properties: { sessionID: "s" },
      })
      expect(resolves).toBe(1)
      clock.mockReturnValue(100 + 2 * 60 * 60 * 1000 + 1)
      notifier.observeUpstream("a", {
        type: "session.idle",
        properties: { sessionID: "s" },
      })
      expect(resolves).toBe(1)
    } finally {
      clock.mockRestore()
      reads.mockRestore()
    }
  })

  test("deletes, errors and desktop stops abort only the matching pending replies", async () => {
    const db = tempDb()
    const keys = { auth: "placeholder", p256dh: "placeholder" }
    upsertPushSubscription(db, "a", { endpoint, keys })
    upsertPushSubscription(db, "b", { endpoint: `${endpoint}b`, keys })
    const signals: AbortSignal[] = []
    const gate = Promise.withResolvers<void>()
    const notifier = new PushNotifier(
      db,
      async () => null,
      (async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal)
        await gate.promise
        return Response.json({ id: "unrelated" })
      }) as typeof fetch,
      { resolveDns: fakeGlobalDns },
    )
    for (const [user, sessionID] of [
      ["a", "deleted"],
      ["a", "error"],
      ["a", "stop"],
      ["b", "deleted"],
    ] as const) {
      notifier.observeUpstream(user, {
        type: "message.part.updated",
        properties: { sessionID },
      })
      notifier.observeUpstream(
        user,
        { type: "session.idle", properties: { sessionID } },
        { base: "https://desktop.example", auth: "placeholder" },
      )
    }
    notifier.observeUpstream("a", {
      type: "session.deleted",
      properties: { info: { id: "deleted" } },
    })
    notifier.observeUpstream("a", {
      type: "session.error",
      properties: { sessionID: "error" },
    })
    expect(signals.map((signal) => signal.aborted)).toEqual([
      true,
      true,
      false,
      false,
    ])
    notifier.clearUser("a")
    expect(signals.map((signal) => signal.aborted)).toEqual([
      true,
      true,
      true,
      false,
    ])
    gate.resolve()
    await Bun.sleep(0)
    expect(signals).toHaveLength(4)
  })

  test("only a matching session and matching reply can start browser delivery", async () => {
    const db = tempDb()
    const { keys } = await generateUaKeys()
    upsertPushSubscription(db, "a", { endpoint, keys })
    const paths: string[] = []
    const notifier = new PushNotifier(
      db,
      async () => null,
      (async (url: RequestInfo | URL) => {
        const path = new URL(String(url)).pathname
        paths.push(path)
        if (path === "/session/missing")
          return Response.json({ title: "No ID" })
        if (path === "/session/other") return Response.json({ id: "unrelated" })
        if (path === "/session/check") return Response.json({ id: "check" })
        return Response.json([
          {
            info: {
              id: "message",
              role: "assistant",
              sessionID: "unrelated",
              time: { completed: Date.now() },
            },
            parts: [{ type: "text", text: "other thread" }],
          },
        ])
      }) as typeof fetch,
      { resolveDns: fakeGlobalDns },
    )
    for (const sessionID of ["missing", "other", "check"]) {
      notifier.observeUpstream("a", {
        type: "message.part.updated",
        properties: { sessionID },
      })
      notifier.observeUpstream(
        "a",
        { type: "session.idle", properties: { sessionID } },
        { base: "https://desktop.example", auth: "placeholder" },
      )
    }
    await Bun.sleep(0)
    expect(paths).toEqual([
      "/session/missing",
      "/session/other",
      "/session/check",
      "/session/check/message",
    ])
    expect(db.getSetting("web_push_vapid")).toBeNull()
  })
})

test("hardware push and dashboard agree on each owner's tag and destination across languages", async () => {
  const { noticeFromHardwareEvent } = await import("../../web/src/notices")
  const { nativeNoticeTag } = await import("../../web/src/notify")
  const { translator } = await import("../../web/src/translate")
  const tags = new Set<string>()
  for (const ownerId of ["one", "two"]) {
    const owner = ownerId + "@example.org"
    const properties = { title: "Desktop disk limit reached", percent: 100, admin: true, ownerId, owner }
    for (const lang of ["fr", "en"] as const) {
      const notice = noticeFromHardwareEvent(properties, "fixture", translator(lang))
      const push = pushPayloadFromEvent({ type:"hardware.notice", properties }, 1000, lang)!.payload
      expect(push.title).toBe(notice.title)
      expect(push.title).toContain(owner)
      if (lang === "fr") expect(push.title).toContain("Limite de disque")
      expect(push.href).toBe("/admin?tab=team")
      expect(push.url).toBe(notice.href)
      expect(push.tag).toBe(nativeNoticeTag(notice))
      expect(push.tag).not.toContain(owner)
      tags.add(push.tag)
    }
  }
  expect(tags.size).toBe(2)
  const properties = {title:"Desktop memory pressure", percent:92}
  const ram = pushPayloadFromEvent({type:"hardware.notice", properties})!.payload
  expect(ram.tag).toBe("ob-hardware:Desktop memory pressure:92")
  expect(ram.href).toBe("/config/hardware")
})
