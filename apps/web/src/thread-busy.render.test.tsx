import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterEach, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { type DelegationWatch, delegatedBusySince } from "./delegations"
import type { SandboxThreadInfo } from "./sandbox"
import {
  applySessionStatusEvent,
  computeThreadBusySince,
  formatBusyElapsed,
  formatBusyElapsedFull,
  mergeSessionStatusSnapshot,
  normalizeServerSince,
  removeSessionStatus,
  type SessionStatus,
  ThreadBusyIndicator,
} from "./thread-busy"

if (!globalThis.document) GlobalRegistrator.register()
;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe("formatBusyElapsed", () => {
  test("formats seconds, minutes with zero-padded seconds, and hours with zero-padded minutes", () => {
    expect(formatBusyElapsed(0)).toBe("0s")
    expect(formatBusyElapsed(999)).toBe("0s")
    expect(formatBusyElapsed(5_000)).toBe("5s")
    expect(formatBusyElapsed(59_999)).toBe("59s")
    expect(formatBusyElapsed(60_000)).toBe("1m 00s")
    expect(formatBusyElapsed(129_400)).toBe("2m 09s")
    expect(formatBusyElapsed(3_599_000)).toBe("59m 59s")
    expect(formatBusyElapsed(3_600_000)).toBe("1h 00m")
    expect(formatBusyElapsed(8_100_000)).toBe("2h 15m")
    expect(formatBusyElapsed(90_180_000)).toBe("25h 03m")
  })

  test("clamps negative durations to 0s and returns empty for null/invalid", () => {
    expect(formatBusyElapsed(-5_000)).toBe("0s")
    expect(formatBusyElapsed(null)).toBe("")
    expect(formatBusyElapsed(undefined)).toBe("")
    expect(formatBusyElapsed(Number.NaN)).toBe("")
  })
})

describe("formatBusyElapsedFull", () => {
  test("floors sub-second remainder and matches timeline duration wording", () => {
    expect(formatBusyElapsedFull(0)).toBe("0 s")
    expect(formatBusyElapsedFull(134_900)).toBe("2 min 14 s")
    expect(formatBusyElapsedFull(3_900_000)).toBe("1 h 5 min")
    expect(formatBusyElapsedFull(null)).toBe("")
  })
})

describe("clock-skew normalization and status tracking helpers", () => {
  test("normalizeServerSince compensates when client clock is ahead or behind server", () => {
    // Server says turn started 5s before serverNow.
    // Client clock is 30s ahead of server.
    const clientAhead = normalizeServerSince(
      100_000,
      105_000,
      undefined,
      135_000,
    )
    expect(135_000 - clientAhead).toBe(5_000)

    // Client clock is 30s behind server.
    const clientBehind = normalizeServerSince(
      100_000,
      105_000,
      undefined,
      75_000,
    )
    expect(75_000 - clientBehind).toBe(5_000)
  })

  test("normalizeServerSince absorbs small RTT jitter (<1.5s) but applies large corrections", () => {
    // Poll 2 arrives 400ms slower: keep existingSince so seconds do not tick backward.
    expect(normalizeServerSince(100_000, 114_600, 100_000, 115_000)).toBe(
      100_000,
    )
    // Authoritative cold-seed 2 minutes earlier supersedes local fallback.
    expect(normalizeServerSince(100_000, 220_000, 215_000, 220_000)).toBe(
      100_000,
    )
  })

  test("applySessionStatusEvent prefers server since, keeps existing across retry, strips serverNow, and clears on idle", () => {
    let state: Record<string, SessionStatus> = {}
    state = applySessionStatusEvent(state, "s1", { type: "busy" }, 10_000)
    expect(state.s1).toEqual({ type: "busy", since: 10_000 })

    // Retry without `since` keeps the existing start timestamp.
    state = applySessionStatusEvent(state, "s1", { type: "retry" }, 20_000)
    expect(state.s1).toEqual({ type: "retry", since: 10_000 })

    // Authoritative server `since` + `serverNow` normalizes onto client clock.
    state = applySessionStatusEvent(
      state,
      "s1",
      { type: "busy", since: 500_000, serverNow: 520_000 },
      25_000,
    )
    expect(state.s1).toEqual({ type: "busy", since: 5_000 })
    expect("serverNow" in state.s1!).toBe(false)

    // Idle removes `since`.
    state = applySessionStatusEvent(state, "s1", { type: "idle" }, 30_000)
    expect(state.s1).toEqual({ type: "idle" })
    expect("since" in state.s1!).toBe(false)
  })

  test("removeSessionStatus deletes tracked entry and keeps identity when absent", () => {
    const initial: Record<string, SessionStatus> = {
      s1: { type: "busy", since: 1_000 },
      s2: { type: "idle" },
    }
    expect(removeSessionStatus(initial, "missing")).toBe(initial)
    const after = removeSessionStatus(initial, "s1")
    expect(after).toEqual({ s2: { type: "idle" } })
  })

  test("mergeSessionStatusSnapshot preserves newer SSE events, drops deleted sessions, and normalizes sandbox runningSince", () => {
    const current: Record<string, SessionStatus> = {
      live: { type: "busy", since: 12_000 },
      kept: { type: "busy", since: 8_000 },
    }
    // `deleted` was removed from `current` at 52_000 (>= startedAt 45_000).
    const events = new Map<string, number>([
      ["live", 50_000],
      ["deleted", 52_000],
    ])
    const sandboxThreads: SandboxThreadInfo[] = [
      {
        sessionId: "sbx1",
        sandboxId: "b1",
        title: "Sandbox",
        profile: "safe",
        network: "off",
        bash: false,
        state: "running",
        running: true,
        // Server clock is +100s ahead of client; running for 30s on server.
        runningSince: 130_000,
        createdAt: 1_000,
        expiresAt: 999_000,
        lastActiveAt: 40_000,
      },
    ]

    const merged = mergeSessionStatusSnapshot(
      current,
      {
        live: { type: "idle" },
        kept: { type: "busy" },
        deleted: { type: "busy", since: 1_000, serverNow: 160_000 },
        authoritative: { type: "busy", since: 104_000, serverNow: 160_000 },
      },
      events,
      45_000,
      sandboxThreads,
      new Set(["sbx1"]),
      160_000,
      60_000,
    )

    // SSE event at 50_000 >= startedAt 45_000 wins over stale poll.
    expect(merged.live).toEqual({ type: "busy", since: 12_000 })
    // Deleted session is NOT resurrected by an older in-flight poll.
    expect("deleted" in merged).toBe(false)
    // Existing since preserved when snapshot omits it.
    expect(merged.kept).toEqual({ type: "busy", since: 8_000 })
    // Server since normalized with serverNow (60_000 - (160_000 - 104_000) = 4_000).
    expect(merged.authoritative).toEqual({ type: "busy", since: 4_000 })
    // Sandbox runningSince normalized with sandboxServerNow (60_000 - 30_000 = 30_000).
    expect(merged.sbx1).toEqual({ type: "busy", since: 30_000 })
  })
})

describe("delegatedBusySince and computeThreadBusySince", () => {
  test("lifts earliest hidden worker since through nested councils and ignores visible subjects", () => {
    const watches: DelegationWatch[] = [
      { kind: "council", creator: "chat", subject: "lead", councilId: "c1" },
      { kind: "council", creator: "lead", subject: "w1", councilId: "c2" },
      { kind: "council", creator: "lead", subject: "w2", councilId: "c2" },
      { kind: "persona", creator: "chat2", subject: "vis", councilId: null },
    ]
    const statuses: Record<string, SessionStatus> = {
      w1: { type: "busy", since: 20_000 },
      w2: { type: "busy", since: 10_000 },
      vis: { type: "busy", since: 5_000 },
    }
    const sessions = [{ id: "chat" }, { id: "chat2" }, { id: "vis" }]
    const busy = computeThreadBusySince(sessions, statuses, watches)

    expect(busy.get("chat")).toBe(10_000)
    expect(busy.has("chat2")).toBe(false)
    expect(busy.get("vis")).toBe(5_000)
  })

  test("keeps the earlier timestamp when both coordinator and hidden worker are busy", () => {
    const watches: DelegationWatch[] = [
      { kind: "council", creator: "chat", subject: "w1", councilId: "c1" },
    ]
    const busy = computeThreadBusySince(
      [{ id: "chat" }],
      {
        chat: { type: "busy", since: 15_000 },
        w1: { type: "busy", since: 9_000 },
      },
      watches,
    )
    expect(busy.get("chat")).toBe(9_000)
  })

  test("terminates cleanly on cyclic hidden watches and upgrades unknown timestamps", () => {
    const watches: DelegationWatch[] = [
      { kind: "council", creator: "chat", subject: "a", councilId: "c1" },
      { kind: "council", creator: "a", subject: "b", councilId: "c1" },
      { kind: "council", creator: "b", subject: "a", councilId: "c1" },
    ]
    const busyMap = delegatedBusySince(
      watches,
      (id) => id === "a" || id === "b",
      (id) => (id === "b" ? 7_000 : undefined),
      new Set(["chat"]),
    )
    expect(busyMap.get("chat")).toBe(7_000)
  })
})

describe("ThreadBusyIndicator — rendered contract", () => {
  test("renders compact elapsed duration beside the spinner with accessible tooltip", () => {
    const now = 200_000
    const html = renderToStaticMarkup(
      <ThreadBusyIndicator since={now - 134_000} now={now} />,
    )
    expect(html).toContain("ob-thread-busy")
    expect(html).toContain("ob-thread-elapsed")
    expect(html).toContain("2m 14s")
    expect(html).toContain('title="En cours depuis 2 min 14 s"')
    expect(html).toContain("ob-sr-only")
    expect(html).toContain("En cours depuis 2 min 14 s")
    expect(html).toContain("MUI_Circular_Progress_Wrapper")
  })

  test("renders only the spinner and generic label when since is unknown", () => {
    const html = renderToStaticMarkup(<ThreadBusyIndicator now={200_000} />)
    expect(html).toContain("ob-thread-busy")
    expect(html).not.toContain("ob-thread-elapsed")
    expect(html).toContain('title="En cours"')
    expect(html).toContain("MUI_Circular_Progress_Wrapper")
  })

  test("supports compact folder mode with primitive busyCount prop", () => {
    const now = 200_000
    const html = renderToStaticMarkup(
      <ThreadBusyIndicator
        since={now - 65_000}
        now={now}
        showElapsed={false}
        busyCount={2}
      />,
    )
    expect(html).toContain("ob-thread-busy-compact")
    expect(html).not.toContain("ob-thread-elapsed")
    expect(html).toContain(
      'title="2 conversations en cours · depuis 1 min 5 s"',
    )
  })
})

describe("ThreadBusyIndicator — live shared clock and visibility lifecycle", () => {
  const roots: Root[] = []
  const origDateNow = Date.now
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval

  afterEach(async () => {
    while (roots.length) {
      const root = roots.pop()!
      await act(async () => root.unmount())
    }
    document.body.innerHTML = ""
    Object.defineProperty(document, "hidden", {
      value: false,
      configurable: true,
    })
    Date.now = origDateNow
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
  })

  test("shares one interval across indicators, pauses when hidden or inactive, and tears down on unmount", async () => {
    let fakeNow = 1_000_000
    Date.now = () => fakeNow

    let nextTimerId = 1
    const activeTimers = new Map<number, () => void>()
    globalThis.setInterval = ((cb: () => void) => {
      const id = nextTimerId++
      activeTimers.set(id, cb)
      return id as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      activeTimers.delete(id as unknown as number)
    }) as typeof clearInterval

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    // Two visible busy rows share ONE single interval.
    await act(async () => {
      root.render(
        <div>
          <ThreadBusyIndicator since={fakeNow - 5_000} />
          <ThreadBusyIndicator since={fakeNow - 65_000} />
        </div>,
      )
    })
    expect(activeTimers.size).toBe(1)
    expect(
      [...host.querySelectorAll(".ob-thread-elapsed")].map((el) => el.textContent),
    ).toEqual(["5s", "1m 05s"])

    // Advance 3 seconds and fire the shared interval tick.
    fakeNow += 3_000
    await act(async () => {
      for (const cb of [...activeTimers.values()]) cb()
    })
    expect(
      [...host.querySelectorAll(".ob-thread-elapsed")].map((el) => el.textContent),
    ).toEqual(["8s", "1m 08s"])

    // Hiding the browser tab stops the interval.
    Object.defineProperty(document, "hidden", {
      value: true,
      configurable: true,
    })
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(activeTimers.size).toBe(0)

    // Returning 10 seconds later immediately updates the UI and restarts the interval.
    fakeNow += 10_000
    Object.defineProperty(document, "hidden", {
      value: false,
      configurable: true,
    })
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(activeTimers.size).toBe(1)
    expect(
      [...host.querySelectorAll(".ob-thread-elapsed")].map((el) => el.textContent),
    ).toEqual(["18s", "1m 18s"])

    // Pausing via active={false} (e.g. collapsed mobile drawer) tears down the interval.
    await act(async () => {
      root.render(<ThreadBusyIndicator since={fakeNow - 18_000} active={false} />)
    })
    expect(activeTimers.size).toBe(0)

    // Re-activating resumes the shared clock immediately.
    fakeNow += 4_000
    await act(async () => {
      root.render(<ThreadBusyIndicator since={fakeNow - 22_000} active={true} />)
    })
    expect(activeTimers.size).toBe(1)
    expect(host.querySelector(".ob-thread-elapsed")?.textContent).toBe("22s")

    // Unmounting tears down the interval completely.
    await act(async () => {
      root.unmount()
    })
    roots.pop()
    expect(activeTimers.size).toBe(0)
  })
})
