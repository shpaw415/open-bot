import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { browserKeyApproval } from "../../../../packages/message-sync/plugin-key"
import {
  lastHandoffStamp,
  resolveScreenOutcome,
  SCREEN_DONE_PROMPT,
  screenHoldActions,
  transcriptBubbles,
} from "../chat-view"
import {
  type ControlOptions,
  ControlRegistry,
  ScreenControl,
} from "./control-store"

const root = "ses_root"
const path = `desktop/view/websockify?token=${root}`
const sessionId = "ses_child"
const options: ControlOptions = {
  account: "a",
  sessionId,
  enabled: true,
  active: true,
  fr: false,
  origin: "chat",
  stamp: "a",
}

function pending() {
  let finish = (_: unknown) => {}
  const response = new Promise((resolve) => {
    finish = resolve
  })
  return { response, finish }
}

function fixture(overrides: Partial<ControlOptions> = {}) {
  const calls: string[] = []
  const returned: [boolean, string, string][] = []
  const server = {
    now: 0,
    held: false,
    read: undefined as Promise<unknown> | undefined,
    open: undefined as Promise<unknown> | undefined,
    take: undefined as Promise<unknown> | undefined,
    release: undefined as Promise<unknown> | undefined,
  }
  const registry = new ControlRegistry(
    async (url, init) => {
      const body = JSON.parse(String(init.body ?? "{}"))
      if (url.endsWith("/abort")) {
        calls.push(url)
        return {}
      }
      if (url.endsWith("/screen")) {
        calls.push(`screen ${body.sessionId}`)
        return server.open ?? { sessionId: root, path, held: server.held }
      }
      if (init.method === "GET") {
        calls.push(`check ${url.split("=")[1]}`)
        return server.read ?? { sessionId: root, held: server.held }
      }
      calls.push(`${init.method} ${body.sessionId}`)
      if (init.method === "POST" && server.take) return server.take
      if (init.method === "DELETE" && server.release) return server.release
      server.held = init.method === "POST"
      return { sessionId: root, path, held: server.held }
    },
    () => server.now,
  )
  const config = {
    ...options,
    onReturned: (...args: [boolean, string, string]) => {
      returned.push(args)
    },
    ...overrides,
  }
  const screen = new ScreenControl(registry, config)
  screen.mount()
  return { screen, registry, server, calls, config, returned }
}
async function settle() {
  for (let i = 0; i < 28; i++) await Promise.resolve()
}

beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

describe("mobile viewer hold lifecycle", () => {
  test("resolve child first, require two observations, coalesce take and return exactly once", async () => {
    const { screen, calls, returned } = fixture()
    screen.take()
    screen.take()
    expect(screen.canSend()).toBe(false)
    await settle()
    expect(calls).toEqual([
      "screen ses_child",
      "check ses_child",
      "POST ses_child",
      "/api/opencode/session/ses_child/abort",
    ])
    expect(screen.snapshot().path).toBe(path)
    expect(screen.canSend()).toBe(true)
    screen.onLock(() => {
      calls.push("neutral")
    })
    const first = screen.release(true)
    expect(screen.canSend()).toBe(false)
    expect(screen.release(false)).toBe(first)
    expect(await first).toBe(true)
    expect(calls.slice(-2)).toEqual(["neutral", "DELETE ses_root"])
    expect(returned).toEqual([[true, "a", "chat"]])
    expect(screen.canSend()).toBe(false)
  })

  test("inactive card only checks the hold, Take opens the same target and Back preserves a resumable hold", async () => {
    const { screen, calls, config } = fixture({ active: false })
    await settle()
    expect(calls).toEqual(["check ses_child"])
    screen.take()
    screen.update({ ...config, active: true })
    await settle()
    expect(screen.canSend()).toBe(true)
    expect(await screen.close()).toBe(false)
    expect(screen.snapshot().held).toBe(true)
    expect(screen.canSend()).toBe(false)
    screen.update(config)
    screen.update({ ...config, active: true })
    await settle()
    expect(screen.canSend()).toBe(false)
    screen.resume()
    await settle()
    expect(screen.canSend()).toBe(true)
    expect(calls.filter((x) => x.startsWith("POST"))).toHaveLength(1)
  })

  test("a held key challenge resumed on Desktop returns silently after an earlier login", async () => {
    const marker = "![screen](open-bot://screen)"
    const text = (text: string) => [{ type: "text", text }]
    const bubbles = transcriptBubbles([
      { info: { role: "assistant", id: "login" }, parts: text(marker) },
      { info: { role: "user", id: "done" }, parts: text(SCREEN_DONE_PROMPT) },
      { info: { role: "user", id: "key" }, parts: text(browserKeyApproval("sr_a", new Date().toISOString())) },
      { info: { role: "assistant", id: "challenge", parentID: "key" }, parts: text(marker) },
    ], [])
    const stamp = lastHandoffStamp(bubbles)
    expect(stamp).toBe("id:login")
    const outcome = resolveScreenOutcome({ bubbles, index: 0, lastHandoff: 0, stored: null })
    expect(outcome).toBe("done")
    const { screen, calls, config, returned } = fixture({ stamp })
    screen.take()
    await settle()
    await screen.close()
    screen.update({ ...config, active: false })
    screen.update({ ...config, origin: "desktop" })
    await settle()
    screen.resume()
    await settle()
    const state = screen.snapshot()
    expect(state).toMatchObject({ origin: "chat", held: true, driving: true })
    const inputs = { bubbles, lastHandoff: 0, outcome, held: state.held, fromChat: state.origin === "chat" }
    const policy = screenHoldActions(inputs)
    expect(policy).toEqual({ detachedHold: true, notifyOnReturn: false })
    expect(screenHoldActions({ ...inputs, bubbles: bubbles.slice(0, 1), outcome: "none" }).notifyOnReturn).toBe(true)
    expect(await screen.release(policy.notifyOnReturn)).toBe(true)
    expect(calls.filter(call => call.startsWith("DELETE"))).toEqual(["DELETE ses_root"])
    expect(returned).toEqual([[false, "id:login", "chat"]])
  })

  test("a stale release never notifies a newer chat marker", async () => {
    const { screen, server, config, returned } = fixture()
    screen.take()
    await settle()
    const deferred = pending()
    server.release = deferred.response
    const first = screen.release(true)
    screen.update({ ...config, stamp: "new" })
    deferred.finish({ sessionId: root, held: false })
    expect(await first).toBe(true)
    expect(returned).toHaveLength(0)
  })

  test("attention preempts local input but cannot steal or release a hold for the same root", async () => {
    const { screen, calls, registry } = fixture()
    screen.take()
    await settle()
    const other = new ScreenControl(registry, {
      ...options,
      sessionId: "second",
      origin: "attention",
    })
    other.mount()
    expect(screen.canSend()).toBe(false)
    other.take()
    await settle()
    expect(other.canSend()).toBe(false)
    expect(await other.close()).toBe(false)
    expect(await other.release()).toBe(false)
    other.unmount()
    expect(calls.filter((x) => /POST|DELETE/.test(x))).toEqual([
      "POST ses_child",
    ])
    screen.resume()
    await settle()
    expect(screen.canSend()).toBe(true)
  })

  test("two child threads racing to one root do not both mutate a hold", async () => {
    const { screen, calls, registry, server } = fixture()
    const deferred = pending()
    server.take = deferred.response
    screen.take()
    await settle()
    const other = new ScreenControl(registry, {
      ...options,
      sessionId: "second",
    })
    other.mount()
    other.take()
    await settle()
    expect(calls.filter((x) => x.startsWith("POST"))).toEqual([
      "POST ses_child",
    ])
    server.held = true
    deferred.finish({ sessionId: root, path, held: true })
    await settle()
    expect(registry.snapshot()).toHaveLength(1)
    expect(screen.canSend() || other.canSend()).toBe(false)
    expect(calls.filter((x) => /POST|DELETE/.test(x))).toEqual([
      "POST ses_child",
    ])
  })

  test("a pre-existing hold needs explicit Resume and cannot complete an attention question", async () => {
    const { screen, server, calls } = fixture({ origin: "attention" })
    server.held = true
    screen.take()
    await settle()
    expect(screen.snapshot().held).toBe(true)
    expect(screen.snapshot().origin).toBe("restored")
    expect(screen.canSend()).toBe(false)
    screen.resume()
    await settle()
    expect(screen.canSend()).toBe(true)
    expect(await screen.close()).toBe(false)
    expect(calls.filter((x) => /POST|DELETE/.test(x))).toEqual([])
  })

  test("close before the hold probe resolves cannot acquire or return control", async () => {
    const { screen, server, calls } = fixture({ origin: "attention" })
    const pendingRead = pending()
    server.read = pendingRead.response
    screen.take()
    await settle()
    expect(await screen.close()).toBe(false)
    pendingRead.finish({ sessionId: root, held: true })
    await settle()
    expect(calls.filter((x) => /POST|DELETE/.test(x))).toEqual([])
  })

  test("late hold after unmount creates a recovery notice, only explicit confirmed return clears it", async () => {
    const { screen, registry, server, calls } = fixture({ origin: "attention" })
    const deferred = pending()
    server.take = deferred.response
    screen.take()
    await settle()
    expect(await screen.close()).toBe(false)
    screen.unmount()
    server.held = true
    deferred.finish({ sessionId: root, path, held: true })
    await settle()
    expect(registry.snapshot()[0]?.result).toBe("unknown")
    await registry.recover(registry.snapshot()[0], "check")
    expect(registry.snapshot()[0].result).toBe("held")
    expect(calls.filter((x) => x.startsWith("DELETE"))).toHaveLength(0)
    await registry.recover(registry.snapshot()[0], "return")
    expect(registry.snapshot()).toHaveLength(0)
    expect(calls.at(-1)).toBe("DELETE ses_root")
  })

  test("attention and Desktop close a confirmed acquisition silently", async () => {
    for (const origin of ["attention", "desktop"] as const) {
      const { screen, returned, calls, config } = fixture({ origin })
      screen.take()
      await settle()
      if (origin === "attention") expect(await screen.close()).toBe(true)
      else screen.update({ ...config, origin: "chat", active: false })
      await settle()
      expect(calls.at(-1)).toBe("DELETE ses_root")
      expect(returned).toEqual([[false, "a", origin]])
    }
  })

  test("failed return is locked, never reports done and supports checked recovery", async () => {
    const { screen, registry, server, returned } = fixture()
    screen.take()
    await settle()
    server.release = Promise.resolve({ sessionId: "other", held: false })
    expect(await screen.release(true)).toBe(false)
    expect(screen.canSend()).toBe(false)
    expect(returned).toEqual([])
    expect(registry.snapshot()).toHaveLength(1)
    server.held = false
    await registry.recover(registry.snapshot()[0], "check")
    expect(registry.snapshot()[0].result).toBe("free")
    await registry.recover(registry.snapshot()[0], "dismiss")
    expect(screen.snapshot().status).toBe("free")
    expect(returned).toEqual([])
  })

  test("stale poll, stalled timers and a late positive after release never unlock input", async () => {
    const { screen, server, calls } = fixture()
    let neutral = 0
    screen.onLock(() => {
      neutral++
    })
    screen.take()
    await settle()
    const deferred = pending()
    server.read = deferred.response
    server.now = 15_000
    jest.advanceTimersByTime(15_000)
    await settle()
    expect(calls.filter((x) => x.startsWith("check"))).toHaveLength(2)
    server.now = 20_001
    expect(screen.canSend()).toBe(false)
    expect(neutral).toBe(1)
    await screen.release(false)
    deferred.finish({ sessionId: root, held: true })
    await settle()
    expect(screen.canSend()).toBe(false)
    expect(neutral).toBe(1)
  })

  test("renew from request start, suspend on a negative probe, and never replay input", async () => {
    const { screen, server } = fixture()
    screen.take()
    await settle()
    server.now = 15_000
    jest.advanceTimersByTime(15_000)
    await settle()
    expect(screen.canSend()).toBe(true)
    server.held = false
    server.now = 30_000
    jest.advanceTimersByTime(15_000)
    await settle()
    expect(screen.canSend()).toBe(false)
    expect(screen.snapshot().held).toBe(true)
  })

  test("a root mismatch or malformed path never unlocks a viewer", async () => {
    for (const reply of [
      {
        sessionId: root,
        path: "desktop/view/websockify?token=other",
        held: false,
      },
      {
        sessionId: "other",
        path: "desktop/view/websockify?token=other",
        held: false,
      },
    ]) {
      const { screen, server, calls } = fixture()
      server.open = Promise.resolve(reply)
      screen.take()
      await settle()
      expect(screen.snapshot().error).toBeTruthy()
      expect(screen.canSend()).toBe(false)
      expect(calls.filter((x) => /POST|DELETE/.test(x))).toHaveLength(0)
    }
  })
})

test("a negative check on attention blocks any automatic return, even if another viewer takes the screen", async () => {
  jest.useFakeTimers()
  const { screen, registry, server, calls } = fixture({ origin: "attention" })
  screen.take()
  await settle()
  server.now = 15_000
  server.held = false
  jest.advanceTimersByTime(15_000)
  await settle()
  expect(screen.snapshot().status).toBe("unknown")
  expect(registry.snapshot()).toHaveLength(1)
  server.held = true
  expect(await screen.close()).toBe(false)
  expect(calls.filter((x) => x.startsWith("DELETE"))).toHaveLength(0)
})

test("a pending Desktop take cannot arm a chat overlay after a tab switch", async () => {
  const { screen, registry, config, server, calls } = fixture({
    origin: "desktop",
  })
  const delayed = pending()
  server.take = delayed.response
  screen.take()
  await settle()
  screen.update({ ...config, origin: "chat", active: true })
  delayed.finish({ sessionId: root, path, held: true })
  await settle()
  expect(screen.canSend()).toBe(false)
  expect(registry.snapshot()).toHaveLength(1)
  expect(calls.filter((x) => x.startsWith("DELETE"))).toHaveLength(0)
})

test("a replacement chat handoff invalidates even an ABA stamp change before the pending POST", async () => {
  const delayed = pending()
  let taken = 0
  const { screen, config, calls, server, registry } = fixture({
    onTaken: () => taken++,
  })
  server.read = delayed.response
  screen.take()
  await settle()
  expect(calls).toEqual(["screen ses_child", "check ses_child"])
  screen.update({ ...config, stamp: "new" })
  screen.update(config)
  delayed.finish({ sessionId: root, held: false })
  await settle()
  expect(calls).toEqual(["screen ses_child", "check ses_child"])
  expect(screen.canSend()).toBe(false)
  expect(screen.snapshot().busy).toBe(false)
  expect(taken).toBe(0)
  expect(registry.snapshot()).toEqual([])
})

test("a late successful POST for a superseded handoff cannot abort, notify, or grant input to chat or attention", async () => {
  const delayed = pending()
  let taken = 0
  const { screen, config, calls, server, registry, returned } = fixture({
    onTaken: () => taken++,
  })
  server.take = delayed.response
  screen.take()
  await settle()
  expect(calls.at(-1)).toBe("POST ses_child")
  screen.update({ ...config, stamp: "new" })
  server.held = true
  delayed.finish({ sessionId: root, path, held: true })
  await settle()
  expect(screen.canSend()).toBe(false)
  expect(screen.snapshot().status).toBe("unknown")
  expect(registry.snapshot()).toHaveLength(1)
  expect(await screen.release(true)).toBe(false)
  const attention = new ScreenControl(registry, {
    ...config,
    origin: "attention",
  })
  attention.mount()
  attention.take()
  await settle()
  expect(attention.canSend()).toBe(false)
  expect(await attention.close()).toBe(false)
  expect(await attention.release(false)).toBe(false)
  expect(taken).toBe(0)
  expect(returned).toEqual([])
  expect(calls.filter((x) => /POST|DELETE|abort/.test(x))).toEqual([
    "POST ses_child",
  ])
  expect(registry.snapshot()).toHaveLength(1)
  attention.unmount()
  await registry.recover(registry.snapshot()[0], "check")
  expect(registry.snapshot()[0].result).toBe("held")
  await registry.recover(registry.snapshot()[0], "return")
  expect(registry.snapshot()).toEqual([])
  expect(calls.at(-1)).toBe("DELETE ses_root")
  expect(returned).toEqual([])
})

test("a profile switch replaces only the current root viewer without granting input", async () => {
  const { screen, server } = fixture()
  const current = path + "&epoch=" + crypto.randomUUID()
  server.open = Promise.resolve({ sessionId: root, path: current, held: false })
  await settle()
  expect(screen.snapshot().path).toBe(current)
  screen.profileChanged("ses_other", path, "")
  screen.profileChanged(root, current + "&login=q", "")
  expect(screen.snapshot().path).toBe(current)
  const next = path + "&epoch=" + crypto.randomUUID()
  screen.profileChanged(root, next, "")
  expect(screen.snapshot().path).toBe(next)
  expect(screen.canSend()).toBe(false)
  screen.profileChanged(root, "", "Select a profile")
  expect(screen.snapshot().path).toBe("")
  expect(screen.snapshot().error).toBe("Select a profile")
  screen.unmount()
})
