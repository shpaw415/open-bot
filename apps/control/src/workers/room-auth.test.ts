import { Database } from "bun:sqlite"
import { expect, setSystemTime, spyOn, test } from "bun:test"
import { randomToken, sha256 } from "../passwords"
import { fixture, required, setup, user } from "./fixtures.test-support"
import { roomAuth } from "./room-auth"

const origin = "https://pilot.example.test"
const path = "/api/worker-pilot/rooms/live-room/demo"
const proxyIp = "127.0.0.1"

function upgrade(
  token: string,
  overrides: Record<string, string> = {},
  route = path,
) {
  return new Request(origin + route, {
    headers: {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
      "sec-websocket-protocol": "openbot.rooms.v1",
      "x-original-uri": route,
      "x-forwarded-proto": "https",
      origin,
      host: "pilot.example.test",
      cookie: `theme=light; ob_session=${token}; lang=en`,
      ...overrides,
    },
  })
}

function authorized(h: ReturnType<typeof setup>) {
  const { db, service } = h
  const token = randomToken()
  const session = {
    id: "session",
    userId: user,
    tokenHash: sha256(token),
    expiresAt: Date.now() + 60000,
  }
  db.createSession(session)
  const pilot = {
    owner: user,
    origin,
    proxyIp,
    service,
    objects: true,
    sockets: true,
  } as const
  return {
    pilot,
    token,
    session,
    authorize: (req = upgrade(token)) => roomAuth(db, pilot, req, proxyIp),
  }
}

async function grant(h: ReturnType<typeof setup>, plugin = "live-room") {
  const row = await h.service.activate(fixture(h.db, plugin).stage())
  const scope = {
    user,
    actor: user,
    room: "demo",
    plugin,
    revision: required(row.frameRevision),
  }
  const period = h.db.objects.grant(scope, true)
  return { scope, period }
}

test("the room handshake requires an exact upgrade from the configured proxy with one owner session", async () => {
  const h = setup()
  try {
    const { token, authorize, pilot } = authorized(h)
    expect(() => authorize()).toThrow()
    const { scope, period } = await grant(h)
    const access = authorize()
    expect(access.scope).toEqual(scope)
    expect(access.period).toBe(period)
    expect(access.session).toBe(sha256(token))
    expect(() => roomAuth(h.db, pilot, upgrade(token), "127.0.0.2")).toThrow()
    expect(() =>
      roomAuth(h.db, { ...pilot, sockets: undefined }, upgrade(token), proxyIp),
    ).toThrow()
    expect(() =>
      authorize(new Request(upgrade(token), { method: "POST" })),
    ).toThrow()
    for (const headers of [
      { cookie: "" },
      { cookie: "ob_session=unknown" },
      { cookie: `ob_session=${token}; ob_session=${token}` },
      { cookie: `ob_session=${token}; lang=en, ob_session=duplicate` },
      { "transfer-encoding": "chunked" },
      { "content-length": "1" },
      { origin: "" },
      { origin: "https://other.example.test" },
      { host: "other.example.test" },
      { authorization: "Bearer desktop-token" },
      { "x-open-bot-desktop-handle": "desktop" },
      { "x-open-bot-worker-secret": "secret" },
      { "x-open-bot-event-id": "event" },
      { "x-forwarded-proto": "http" },
      { "x-original-uri": path.replace("/demo", "/other/../demo") },
      { connection: "close" },
      { upgrade: "" },
      { "sec-websocket-version": "8" },
      { "sec-websocket-key": "invalid" },
      { "sec-websocket-protocol": "openbot.rooms.v2" },
      { "sec-websocket-protocol": "openbot.rooms.v1, extra" },
    ] as Record<string, string>[])
      expect(() => authorize(upgrade(token, headers))).toThrow()
    for (const route of [
      `${path}?`,
      `${path}?token=secret`,
      `${path}#fragment`,
      `${path}/`,
      path.replace("demo", "%64emo"),
      path.replace("demo", "sibling"),
      path.replace("demo", "other/../demo"),
      path.replace("demo", "a".repeat(65)),
    ])
      expect(() => authorize(upgrade(token, {}, route))).toThrow()
    await grant(h, "room-counter")
    expect(() =>
      authorize(upgrade(token, {}, path.replace("live-room", "room-counter"))),
    ).toThrow()
  } finally {
    await h.close()
  }
})

test("live access follows the pinned session identity and expiry without keeping raw cookies", async () => {
  const h = setup()
  try {
    const { authorize, session, token } = authorized(h)
    await grant(h)
    const access = authorize()
    expect(JSON.stringify(access)).not.toContain(token)
    h.db.deleteSession(session.id)
    expect(access.check).toThrow()
    h.db.createSession({ ...session, id: "replacement" })
    expect(access.check).toThrow()
    const replaced = authorize()
    setSystemTime(session.expiresAt)
    expect(replaced.check).toThrow()
    expect(() => authorize()).toThrow()
  } finally {
    setSystemTime()
    await h.close()
  }
})

test("rechecks bind active authority and continuous membership independently of alarm cancellation", async () => {
  const h = setup()
  const raw = new Database(h.path)
  try {
    const { authorize } = authorized(h)
    const { scope } = await grant(h)
    const first = authorize()
    h.db.objects.cancel(scope)
    first.check()
    h.db.objects.revoke(scope)
    expect(first.check).toThrow()
    expect(() => authorize()).toThrow()
    h.db.objects.grant(scope, true)
    expect(first.check).toThrow()
    const second = authorize()
    raw.run("UPDATE worker_deployments SET authority=?", [crypto.randomUUID()])
    expect(second.check).toThrow()
    const third = authorize()
    await h.service.disable(scope)
    expect(third.check).toThrow()
    expect(() => authorize()).toThrow()
  } finally {
    raw.close()
    await h.close()
  }
})

test("the admission budget runs after membership but before loading a reviewed bundle", async () => {
  const h = setup()
  try {
    const { pilot, token } = authorized(h)
    const { scope, period } = await grant(h)
    const bundle = spyOn(h.db.workers, "bundle")
    const calls: unknown[] = []
    try {
      const denied = (value: string) =>
        roomAuth(
          h.db,
          pilot,
          upgrade(value),
          proxyIp,
          (session, target, grant) => {
            calls.push([session, target, grant])
            return false
          },
        )
      expect(() => denied("unknown")).toThrow()
      expect(calls).toHaveLength(0)
      expect(() => denied(token)).toThrow()
      expect(calls).toEqual([[sha256(token), scope, period]])
      expect(bundle).not.toHaveBeenCalled()
    } finally {
      bundle.mockRestore()
    }
  } finally {
    await h.close()
  }
})

test("changing between counter and socket roles needs fresh approval at the current revision", async () => {
  const h = setup()
  try {
    const { authorize } = authorized(h)
    async function plain() {
      const reviewed = fixture(h.db, "room-counter", undefined, user, (raw) =>
        JSON.stringify({ ...JSON.parse(raw), id: "live-room" }),
      )
      const row = await h.service.activate(reviewed.stage())
      h.db.objects.grant(
        {
          user,
          actor: user,
          room: "demo",
          plugin: "live-room",
          revision: required(row.frameRevision),
        },
        true,
      )
    }
    await plain()
    expect(() => authorize()).toThrow()
    const upgrade = await h.service.activate(fixture(h.db, "live-room").stage())
    expect(() => authorize()).toThrow()
    h.db.objects.grant(
      {
        user,
        actor: user,
        room: "demo",
        plugin: "live-room",
        revision: required(upgrade.frameRevision),
      },
      true,
    )
    const access = authorize()
    expect(access.scope.revision).toBe(required(upgrade.frameRevision))
    await plain()
    expect(access.check).toThrow()
    expect(() => authorize()).toThrow()
  } finally {
    await h.close()
  }
})
