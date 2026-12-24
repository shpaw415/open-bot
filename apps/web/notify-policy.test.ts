import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import {
  acceptNotifyPolicy,
  loadNotifyPolicy,
  NOTIFY_POLICY_EVENT,
  nativeAllowed,
  readNotifyPolicy,
  refreshNotifyPolicy,
  resetNotifyPolicyStore,
  setNotifyType,
  setThreadRule,
  subscribeNotifyPolicy,
  threadRule,
  typeRule,
} from "./src/notify-policy"

const CACHE_PREFIX = "ob-notify-policy:"

function memoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key)
    },
    setItem: (key, value) => {
      map.set(key, value)
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type Call = {
  method: string
  path: string
  body: unknown
  answer: ReturnType<typeof deferred<Response>>
}

let calls: Call[] = []
function installFetch() {
  calls = []
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      answer: deferred<Response>(),
    }
    calls.push(call)
    return call.answer.promise
  }) as typeof fetch
}
const puts = () => calls.filter((call) => call.method === "PUT")
const gets = () => calls.filter((call) => call.method === "GET")
const respond = (call: Call, body: unknown) =>
  call.answer.resolve(Response.json(body))

/** A window that can carry `storage` events — nothing more is needed here. */
const fakeWindow = new EventTarget()

const globals = globalThis as Record<string, unknown>
// This file owns its globals (see notify-sound.test.ts): restored on the way out.
const replaced = Object.fromEntries(
  ["window", "localStorage", "fetch"].map((key) => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key),
  ]),
)
globals.localStorage = memoryStorage()
globals.window = fakeWindow

beforeEach(() => {
  localStorage.clear()
  resetNotifyPolicyStore()
  installFetch()
})

afterAll(() => {
  resetNotifyPolicyStore()
  for (const [key, descriptor] of Object.entries(replaced)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete globals[key]
  }
})

/** Lets every queued microtask (the write chain) run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("notification policy store", () => {
  test("no policy allows every alert; an accepted policy decides per type and per conversation", () => {
    expect(readNotifyPolicy()).toEqual({ types: {}, threads: {} })
    expect(nativeAllowed("reply", "ses_1")).toBe(true)
    expect(
      acceptNotifyPolicy({
        types: { reply: false },
        threads: { ses_a: "allow" },
      }),
    ).toBe(true)
    expect(nativeAllowed("reply", "ses_1")).toBe(false)
    expect(nativeAllowed("reply", "ses_a")).toBe(true)
    expect(nativeAllowed("question", "ses_1")).toBe(true)
    expect(typeRule("reply")).toBe(false)
    expect(typeRule("question")).toBeNull()
    expect(threadRule("ses_a")).toBe("allow")
    expect(threadRule("ses_1")).toBeNull()
    // Anything that is not a rule is dropped, never thrown on.
    acceptNotifyPolicy({ types: { reply: "nope" }, threads: [] })
    expect(readNotifyPolicy()).toEqual({ types: {}, threads: {} })
    expect(nativeAllowed("reply")).toBe(true)
  })

  test("signing on answers from the account's cache at once, then from the server", async () => {
    localStorage.setItem(
      `${CACHE_PREFIX}u1`,
      JSON.stringify({ types: { plugin: false } }),
    )
    localStorage.setItem(`${CACHE_PREFIX}u_old`, JSON.stringify({ types: {} }))
    let notified = 0
    const unsubscribe = subscribeNotifyPolicy(() => {
      notified += 1
    })
    const loading = loadNotifyPolicy("u1")
    // Before any request answers: the cached copy already decides.
    expect(nativeAllowed("plugin")).toBe(false)
    expect(gets().map((call) => call.path)).toEqual([
      "/api/notifications/policy",
    ])
    respond(gets()[0]!, { types: {}, threads: { ses_1: "mute" } })
    await loading
    // The server's copy replaces it, is cached, and the other account's is gone.
    expect(readNotifyPolicy()).toEqual({
      types: {},
      threads: { ses_1: "mute" },
    })
    expect(nativeAllowed("plugin")).toBe(true)
    expect(nativeAllowed("reply", "ses_1")).toBe(false)
    expect(localStorage.getItem(`${CACHE_PREFIX}u1`)).toBe(
      JSON.stringify({ types: {}, threads: { ses_1: "mute" } }),
    )
    expect(localStorage.getItem(`${CACHE_PREFIX}u_old`)).toBeNull()
    expect(notified).toBe(2)
    unsubscribe()
    // Offline: the copy in hand keeps applying.
    globalThis.fetch = (async () => {
      throw new Error("offline")
    }) as typeof fetch
    await loadNotifyPolicy("u1")
    expect(readNotifyPolicy()).toEqual({
      types: {},
      threads: { ses_1: "mute" },
    })
  })

  test("a switch applies at once and writes through; allowing clears the rule again", async () => {
    const denied = setNotifyType("reply", false)
    expect(nativeAllowed("reply")).toBe(false)
    await flush()
    expect(puts()).toHaveLength(1)
    expect(puts()[0]!.body).toEqual({ types: { reply: false } })
    respond(puts()[0]!, { types: { reply: false }, threads: {} })
    expect(await denied).toEqual({ types: { reply: false }, threads: {} })
    // Not signed on to an account: nothing is cached.
    expect(localStorage.getItem(`${CACHE_PREFIX}u1`)).toBeNull()

    const allowed = setNotifyType("reply", true)
    expect(nativeAllowed("reply")).toBe(true)
    await flush()
    expect(puts()[1]!.body).toEqual({ types: { reply: null } })
    respond(puts()[1]!, { types: {}, threads: {} })
    await allowed
    expect(readNotifyPolicy()).toEqual({ types: {}, threads: {} })

    const muted = setThreadRule("ses_noisy", "mute")
    expect(threadRule("ses_noisy")).toBe("mute")
    await flush()
    expect(puts()[2]!.body).toEqual({ threads: { ses_noisy: "mute" } })
    respond(puts()[2]!, { types: {}, threads: { ses_noisy: "mute" } })
    await muted
    const inherited = setThreadRule("ses_noisy", null)
    expect(threadRule("ses_noisy")).toBeNull()
    await flush()
    expect(puts()[3]!.body).toEqual({ threads: { ses_noisy: null } })
    respond(puts()[3]!, { types: {}, threads: {} })
    await inherited
  })

  test("two quick switches land in order, and the first answer never un-paints the second", async () => {
    const first = setNotifyType("reply", false)
    const second = setNotifyType("cron", false)
    // Optimistic at once, both.
    expect(nativeAllowed("reply")).toBe(false)
    expect(nativeAllowed("cron")).toBe(false)
    await flush()
    // One request in flight at a time: the second write waits for the first.
    expect(puts()).toHaveLength(1)
    // The first answer is the server before the second write…
    respond(puts()[0]!, { types: { reply: false }, threads: {} })
    await first
    // …so it is not painted: the second switch stays off.
    expect(nativeAllowed("cron")).toBe(false)
    expect(nativeAllowed("reply")).toBe(false)
    await flush()
    // The queued write goes out once the chain is free.
    expect(puts()).toHaveLength(2)
    expect(puts()[1]!.body).toEqual({ types: { cron: false } })
    respond(puts()[1]!, { types: { cron: false, reply: false }, threads: {} })
    await second
    expect(readNotifyPolicy()).toEqual({
      types: { cron: false, reply: false },
      threads: {},
    })
  })

  test("a refused edit re-reads the server, and with the server unreachable falls back to the last confirmed copy", async () => {
    const loading = loadNotifyPolicy("u1")
    respond(gets()[0]!, { types: { plugin: false }, threads: {} })
    await loading
    expect(nativeAllowed("plugin")).toBe(false)

    const denied = setNotifyType("reply", false)
    expect(nativeAllowed("reply")).toBe(false)
    // The hub echoes the previous state while the edit is in flight.
    expect(acceptNotifyPolicy({ types: { plugin: false }, threads: {} })).toBe(
      false,
    )
    await flush()
    puts()[0]!.answer.resolve(
      Response.json(
        { error: "too many conversation rules (200 max)" },
        { status: 400 },
      ),
    )
    await flush()
    // The re-read went out; the server still holds the previous state.
    expect(gets()).toHaveLength(2)
    respond(gets()[1]!, { types: { plugin: false }, threads: {} })
    await expect(denied).rejects.toThrow("too many conversation rules")
    // The switch returned to what the server holds, and the dropped echo
    // needs no second read: the re-read is fresher than it.
    expect(nativeAllowed("reply")).toBe(true)
    expect(nativeAllowed("plugin")).toBe(false)
    await flush()
    expect(gets()).toHaveLength(2)

    // Server gone altogether: the last confirmed copy returns.
    const again = setNotifyType("reply", false)
    await flush()
    puts()[1]!.answer.reject(new Error("offline"))
    await flush()
    expect(gets()).toHaveLength(3)
    gets()[2]!.answer.reject(new Error("offline"))
    await expect(again).rejects.toThrow("offline")
    expect(nativeAllowed("reply")).toBe(true)
    expect(nativeAllowed("plugin")).toBe(false)
  })

  test("the hub's echo of an edit is superseded by the edit's own answer; one arriving mid-flight is re-read after", async () => {
    const signingOn = loadNotifyPolicy("u1")
    respond(gets()[0]!, { types: {}, threads: {} })
    await signingOn
    const edit = setNotifyType("reply", false)
    // The echo reaches this tab before the HTTP answer: older than it.
    expect(acceptNotifyPolicy({ types: { reply: false }, threads: {} })).toBe(
      false,
    )
    await flush()
    respond(puts()[0]!, { types: { reply: false }, threads: {} })
    await edit
    await flush()
    expect(gets()).toHaveLength(1)
    expect(nativeAllowed("reply")).toBe(false)

    // An earlier echo of this tab, arriving while a later edit is in flight:
    // the answer carries its rule already.
    const older = setNotifyType("cron", false)
    expect(acceptNotifyPolicy({ types: { reply: false }, threads: {} })).toBe(
      false,
    )
    await flush()
    respond(puts()[1]!, { types: { reply: false, cron: false }, threads: {} })
    await older
    await flush()
    expect(gets()).toHaveLength(1)

    // Another device changes a different rule while an edit is in flight, and
    // the answer predates it: the rule is read back once the edits land.
    const next = setNotifyType("plugin", false)
    expect(
      acceptNotifyPolicy({
        types: { reply: false, cron: false },
        threads: { ses_x: "mute" },
      }),
    ).toBe(false)
    expect(threadRule("ses_x")).toBeNull()
    await flush()
    respond(puts()[2]!, {
      types: { reply: false, cron: false, plugin: false },
      threads: {},
    })
    await next
    await flush()
    expect(gets()).toHaveLength(2)
    respond(gets()[1]!, {
      types: { reply: false, cron: false, plugin: false },
      threads: { ses_x: "mute" },
    })
    await flush()
    expect(threadRule("ses_x")).toBe("mute")
    expect(nativeAllowed("plugin")).toBe(false)
  })

  test("an echo removing a confirmed thread override during a write is reconciled", async () => {
    const loading = loadNotifyPolicy("u1")
    const threads = { watched: "allow" }
    respond(gets()[0], { types: { reply: false }, threads })
    await loading
    const edit = setNotifyType("cron", false)
    await flush()
    const types = { reply: false, cron: false }
    acceptNotifyPolicy({ types, threads: {} })
    respond(puts()[0], { types, threads })
    await edit
    expect(gets()).toHaveLength(2)
    respond(gets()[1], { types, threads: {} })
    await flush()
    expect(nativeAllowed("reply", "watched")).toBe(false)
  })

  test("a policy echoed on the hub is applied when nothing is in flight", async () => {
    expect(NOTIFY_POLICY_EVENT).toBe("notify.policy")
    acceptNotifyPolicy({ threads: { ses_1: "mute" } })
    expect(nativeAllowed("reply", "ses_1")).toBe(false)
    const signingOn = loadNotifyPolicy("u1")
    respond(gets()[0]!, { threads: { ses_1: "mute" } })
    await signingOn
    // Another tab of this browser, sockets down: the shared cache speaks —
    // a whole policy, so the earlier conversation rule is replaced.
    const shared = JSON.stringify({ types: {}, threads: { ses_2: "mute" } })
    localStorage.setItem(`${CACHE_PREFIX}u1`, shared)
    // Not this account's key: ignored.
    fakeWindow.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: `${CACHE_PREFIX}someone_else`,
        newValue: shared,
      }),
    )
    expect(nativeAllowed("reply", "ses_2")).toBe(true)
    fakeWindow.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: `${CACHE_PREFIX}u1`,
        newValue: shared,
      }),
    )
    expect(nativeAllowed("reply", "ses_2")).toBe(false)
    expect(nativeAllowed("reply", "ses_1")).toBe(true)
  })

  test("changing accounts cancels queued edits and lets the next policy take effect immediately", async () => {
    const start = loadNotifyPolicy("u1")
    respond(gets()[0], {})
    await start
    const first = setNotifyType("security", false)
    const queued = setThreadRule("private", "mute")
    const edits = Promise.allSettled([first, queued])
    await flush()
    expect(puts()).toHaveLength(1)
    const switching = loadNotifyPolicy("u2")
    respond(gets()[1], { types: { cron: false } })
    await switching
    const before = nativeAllowed("cron")
    respond(puts()[0], { types: { security: false } })
    await flush()
    expect(puts()).toHaveLength(1)
    expect(before).toBe(false)
    expect((await edits).map((r) => r.status)).toEqual(["rejected", "rejected"])
    expect(gets()).toHaveLength(2)
    expect(readNotifyPolicy()).toEqual({ types: { cron: false }, threads: {} })
  })

  test("a failed edit's recovery read cannot repaint or cache another account's rules", async () => {
    const start = loadNotifyPolicy("u1")
    respond(gets()[0], {})
    await start
    const first = setThreadRule("private", "mute").catch(() => {})
    await flush()
    puts()[0].answer.reject(new Error("offline"))
    await flush()
    expect(gets()).toHaveLength(2)
    const switching = loadNotifyPolicy("u2")
    respond(gets()[2], { types: { security: false } })
    await switching
    respond(gets()[1], { threads: { private: "mute" } })
    await first
    const expected = { types: { security: false }, threads: {} }
    expect(readNotifyPolicy()).toEqual(expected)
    expect(localStorage.getItem(`${CACHE_PREFIX}u2`)).toBe(JSON.stringify(expected))
  })

  test("signing back into the same account never reuses the old request", async () => {
    const oldRead = loadNotifyPolicy("u1")
    resetNotifyPolicyStore()
    const nextRead = loadNotifyPolicy("u1")
    expect(gets()).toHaveLength(2)
    respond(gets()[1], { types: { cron: false } })
    await nextRead
    respond(gets()[0], { threads: { old: "mute" } })
    await oldRead
    expect(readNotifyPolicy()).toEqual({ types: { cron: false }, threads: {} })
  })

  test("overlapping reads share a request and cannot override a newer echo or edit", async () => {
    const start = loadNotifyPolicy("u1")
    await flush()
    const refresh = refreshNotifyPolicy()
    expect(gets()).toHaveLength(1)
    acceptNotifyPolicy({ types: { reply: false } })
    respond(gets()[0], {})
    await Promise.all([start, refresh])
    expect(nativeAllowed("reply")).toBe(false)
    const stale = refreshNotifyPolicy()
    const edit = setNotifyType("plugin", false)
    await flush()
    respond(puts()[0], { types: { plugin: false } })
    await edit
    respond(gets()[1], {})
    await stale
    expect(nativeAllowed("plugin")).toBe(false)
  })
})
