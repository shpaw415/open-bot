import { expect, test } from "bun:test"
import { TabStreams } from "./tab-stream"

const scope = {
  user: "owner",
  thread: "ses_1",
  plugin: "player",
  install: "i",
  revision: "r",
}
const source = { tabId: "A".repeat(32), audio: true }
const open = { op: "join", source: "tab", audio: true }
test("takeover during a publisher probe cancels authorization even after handback", async () => {
  const { streams, view } = setup()
  const probe = Promise.withResolvers<boolean>()
  const admission = streams.admit(
    scope,
    source,
    () => true,
    () => probe.promise,
  )
  streams.end(scope.user, scope.thread)
  probe.resolve(true)
  expect((await admission).status).toBe(403)
  expect(view(open).status).toBe(403)
})

test("a viewer joining too late or a failed authority lookup expires the share", async () => {
  const { streams, begin, view, tick, publish } = setup()
  const pub = await begin().json()
  for (let i = 0; i < 24; i++) {
    tick(5000)
    expect(publish(pub.key, { op: "poll" }).ok).toBe(true)
  }
  tick(1)
  expect(view(open).ok).toBe(false)
  let ok = true
  expect(
    streams.begin(scope, source, () => {
      if (!ok) throw new Error("offline")
      return true
    }).ok,
  ).toBe(true)
  ok = false
  streams.sweep()
  expect(view(open).ok).toBe(false)
})

function setup() {
  let now = 0
  let publishOK = true
  let viewOK = true
  const streams = new TabStreams(() => now)
  const begin = () => streams.begin(scope, source, () => publishOK)
  const publish = (key: string, fields: Record<string, unknown>) =>
    streams.publish(scope.user, { ...fields, key })
  const view = (
    fields: Record<string, unknown>,
    opts: Partial<typeof scope> = {},
    session = "login",
    frame = "frame",
  ) => streams.view({ ...scope, ...opts }, session, frame, fields, () => viewOK)
  return {
    begin,
    publish,
    view,
    streams,
    tick: (ms: number) => {
      now += ms
    },
    revoke: (side: string) => {
      if (side === "agent") publishOK = false
      else viewOK = false
    },
  }
}

test("viewer joins only a live exact app grant, including audio and optional Chrome ID", async () => {
  const { begin, publish, view, tick } = setup()
  expect(view(open).status).toBe(403)
  const { key } = await begin().json()
  expect(begin().status).toBe(403)
  expect(publish(key, { op: "chunk", seq: 0, chunk: "AA==" }).status).toBe(403)
  for (const name of Object.keys(scope))
    expect(view(open, { [name]: "other" }).status).toBe(403)
  for (const bad of [
    { source: "window" },
    { audio: false },
    { audio: 1 },
    { tabId: "B".repeat(32) },
    { tabId: null },
  ])
    expect(view({ ...open, ...bad }).status).toBe(403)
  for (let i = 0; i < 5; i++) {
    tick(5000)
    expect(await publish(key, { op: "poll" }).json()).toEqual({
      attached: false,
    })
  }
  const viewer = await view({ ...open, ...source }).json()
  expect(viewer.key).toBeTruthy()
  expect(view(open).status).toBe(403)
  expect(await publish(key, { op: "poll" }).json()).toEqual({ attached: true })
  expect(publish(viewer.key, { op: "stop" }).status).toBe(403)
  const pull = { ...viewer, op: "pull", seq: 0 }
  expect(view(pull, {}, "other").status).toBe(403)
  expect(view(pull, {}, "login", "other").status).toBe(403)
  expect(view(pull).status).toBe(204)
  expect(view({ ...viewer, op: "stop" }).ok).toBe(true)
  expect(publish(key, { op: "poll" }).status).toBe(403)
})

test("lost replies replay one segment without skipping, rejoining or reusing an old grant", async () => {
  const { begin, publish, view } = setup()
  const { key } = await begin().json()
  const viewer = await view(open).json()
  const get = (seq: number) => view({ ...viewer, op: "pull", seq })
  const put = (seq: number, chunk: string) =>
    publish(key, { op: "chunk", seq, chunk })
  for (const bad of ["", "!!!@", "====", "a".repeat(1400004)])
    expect(put(0, bad).ok).toBe(false)
  expect(put(1, "YWJj").ok).toBe(false)
  expect(put(0, "YWJj").ok).toBe(true)
  expect(put(1, "ZA==").ok).toBe(true)
  expect(get(2).ok).toBe(false)
  expect(get(0).headers.get("cache-control")).toBe("no-store")
  expect(await get(0).text()).toBe("abc")
  expect(await get(0).text()).toBe("abc")
  expect(await get(1).text()).toBe("d")
  expect(get(0).ok).toBe(false)
  expect(get(2).status).toBe(204)
  expect(publish(key, { op: "stop" }).ok).toBe(true)
  expect(begin().ok).toBe(true)
  expect(get(2).ok).toBe(false)
  expect(publish(key, { op: "poll" }).ok).toBe(false)
})

test("expiry, takeover, revocation and backlog discard queued bytes and reject a late upload", async () => {
  for (const reason of [
    "agent",
    "viewer",
    "hold",
    "expire",
    "bytes",
    "count",
  ]) {
    const { streams, begin, publish, view, tick, revoke } = setup()
    const { key } = await begin().json()
    const viewer = await view(open).json()
    const put = (seq: number, chunk = "YWJj") =>
      publish(key, { op: "chunk", seq, chunk })
    expect(put(0).ok).toBe(true)
    if (reason === "hold") streams.end(scope.user, scope.thread)
    else if (reason === "expire") tick(9000)
    else if (reason === "bytes") {
      for (let i = 1; i <= 4; i++) put(i, "a".repeat(1100000))
    } else if (reason === "count") {
      for (let i = 1; i <= 32; i++) put(i)
    } else revoke(reason)
    expect(view({ ...viewer, op: "pull", seq: 0 }).status).toBe(403)
    expect(put(1).status).toBe(403)
  }
})
