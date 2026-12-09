import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import {
  PREVIEW_KEEP_ALIVE_MS,
  PREVIEW_STATE_HEADER,
  previewPowerAfter,
  usePreviewPower,
} from "./PreviewView"

/**
 * The frame token slides only while the tab is visible, and the keep-alive
 * is the dashboard's one way to learn that the desktop went to sleep under
 * the open preview (#182). It must never be the thing that keeps a desktop
 * up: a hidden tab sends nothing.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms = 20) {
  await act(async () => {
    await sleep(ms)
  })
}

// The keep-alive's minute is fired by the test, never waited for: the
// hook's interval callbacks are recorded, and only its own.
const intervals = new Map<number, () => void>()
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const globals = globalThis as unknown as {
  setInterval: (callback: () => void) => number
  clearInterval: (id: number) => void
  fetch: (input: unknown, init?: RequestInit) => Promise<Response>
}
let nextId = 1

// The visibility the hook reads; happy-dom's own getter stays underneath.
let visibility: "visible" | "hidden" = "visible"

const realFetch = globalThis.fetch
const heads: string[] = []
let answers: Response[] = []

function Probe({ src }: { src: string }) {
  const { power, wake } = usePreviewPower(src)
  return (
    <>
      <span data-testid="power">{power}</span>
      <button type="button" onClick={wake}>
        wake
      </button>
    </>
  )
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  globals.setInterval = (callback: () => void) => {
    const id = nextId++
    intervals.set(id, callback)
    return id
  }
  globals.clearInterval = (id: number) => {
    intervals.delete(id)
  }
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  })
  heads.length = 0
  answers = []
  globals.fetch = async (input: unknown, init?: RequestInit) => {
    heads.push(`${init?.method ?? "GET"} ${String(input)}`)
    return answers.shift() ?? new Response(null, { status: 200 })
  }
  host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
  visibility = "visible"
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  host.remove()
  globals.setInterval = realSetInterval as never
  globals.clearInterval = realClearInterval as never
  globals.fetch = realFetch as never
  intervals.clear()
  Reflect.deleteProperty(document, "visibilityState")
})

async function render(src: string) {
  await act(async () => {
    root.render(<Probe src={src} />)
  })
  await flush()
}

const power = () => host.querySelector("[data-testid=power]")?.textContent

async function fire() {
  for (const callback of [...intervals.values()])
    await act(async () => {
      callback()
    })
  await flush()
}

const asleep = () =>
  new Response(null, {
    status: 503,
    headers: { [PREVIEW_STATE_HEADER]: "asleep" },
  })

describe("usePreviewPower", () => {
  test("a visible tab probes at once and once a minute", async () => {
    expect(PREVIEW_KEEP_ALIVE_MS).toBe(60_000)
    await render("/api/preview/frame/a/")
    // One probe right away: the token is touched and the state learned.
    expect(heads).toEqual(["HEAD /api/preview/frame/a/"])
    expect(intervals.size).toBe(1)
    expect(power()).toBe("awake")
    await fire()
    expect(heads).toHaveLength(2)
    expect(power()).toBe("awake")
  })

  test("the asleep header is the state; the wake click is held until a new frame", async () => {
    await render("/api/preview/frame/a/")
    answers = [asleep()]
    await fire()
    expect(power()).toBe("asleep")
    // The person's click: "waking" survives the probes of the old frame.
    await act(async () => {
      host.querySelector("button")?.click()
    })
    expect(power()).toBe("waking")
    answers = [asleep()]
    await fire()
    expect(power()).toBe("waking")
    // The owner's fresh mint: a new frame URL is a desktop that is up.
    await render("/api/preview/frame/b/")
    expect(power()).toBe("awake")
    expect(heads.at(-1)).toBe("HEAD /api/preview/frame/b/")
  })

  test("a token that expired while the tab was hidden asks for a reload", async () => {
    await render("/api/preview/frame/a/")
    answers = [new Response("preview expired", { status: 401 })]
    await fire()
    expect(power()).toBe("expired")
    // The reload is the same click: a fresh mint, "waking" until it lands.
    await act(async () => {
      host.querySelector("button")?.click()
    })
    expect(power()).toBe("waking")
    answers = [new Response("preview expired", { status: 401 })]
    await fire()
    expect(power()).toBe("waking")
    await render("/api/preview/frame/b/")
    expect(power()).toBe("awake")
  })

  test("a starting desktop reads as waking, and nothing is offered to click", async () => {
    await render("/api/preview/frame/a/")
    answers = [
      new Response(null, {
        status: 503,
        headers: { [PREVIEW_STATE_HEADER]: "starting" },
      }),
    ]
    await fire()
    expect(power()).toBe("waking")
    answers = [new Response(null, { status: 503 })]
    await fire()
    expect(power()).toBe("awake")
  })

  test("one answer, read on its own", () => {
    const state = (value: string, status = 503) =>
      new Response(null, { status, headers: { [PREVIEW_STATE_HEADER]: value } })
    expect(
      previewPowerAfter(new Response(null, { status: 200 }), "asleep"),
    ).toBe("awake")
    expect(previewPowerAfter(state("asleep"), "awake")).toBe("asleep")
    expect(previewPowerAfter(state("asleep"), "waking")).toBe("waking")
    expect(previewPowerAfter(state("starting"), "asleep")).toBe("waking")
    expect(
      previewPowerAfter(new Response(null, { status: 401 }), "awake"),
    ).toBe("expired")
    expect(
      previewPowerAfter(new Response(null, { status: 401 }), "waking"),
    ).toBe("waking")
    expect(
      previewPowerAfter(new Response(null, { status: 502 }), "expired"),
    ).toBe("awake")
  })

  test("a hidden tab sends nothing, and one probe when it comes back", async () => {
    visibility = "hidden"
    await render("/api/preview/frame/a/")
    expect(heads).toEqual([])
    await fire()
    await fire()
    expect(heads).toEqual([])
    visibility = "visible"
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    await flush()
    expect(heads).toEqual(["HEAD /api/preview/frame/a/"])
  })

  test("closing the preview stops the keep-alive", async () => {
    await render("/api/preview/frame/a/")
    expect(intervals.size).toBe(1)
    await act(async () => {
      root.render(null)
    })
    expect(intervals.size).toBe(0)
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    await flush()
    expect(heads).toHaveLength(1)
  })

  test("an unreachable control plane changes nothing", async () => {
    await render("/api/preview/frame/a/")
    globals.fetch = async () => {
      throw new Error("offline")
    }
    await fire()
    expect(power()).toBe("awake")
  })
})
