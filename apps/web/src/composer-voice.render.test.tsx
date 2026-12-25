import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { act, useState } from "react"
import type { Root } from "react-dom/client"
import { QuestionsProvider } from "./AgentQuestions"
import { type Me } from "./api"
import { PaneNavContext, patchSearch } from "./back-nav"
import { ConversationsProvider } from "./conversations"
import { PluginsProvider } from "./plugin-ui"
import { setupReactDom } from "./test-support/react-dom"
import { resetThreadDraftClientsForTest } from "./thread-draft-sync"
import { DashboardContext, type DashboardCoordinator } from "./dashboard-host"
import type { DashboardChat, DashboardOperation } from "./dashboard-chat"
import { Workspace } from "./Workspace"

const reactDomPromise = setupReactDom()

const ME: Me = {
  id: "u-voice-ui",
  email: "tester@localhost",
  role: "user",
  desktop: "running",
  language: "fr",
  model: { providerID: "openai", modelID: "gpt-5", thinkingEffort: "" },
} as Me

const realWebSocket = globalThis.WebSocket
const realFetch = globalThis.fetch
const realMatchMedia = globalThis.matchMedia
const realMediaRecorder = Object.getOwnPropertyDescriptor(
  globalThis,
  "MediaRecorder",
)
const realMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices",
)
const realPerformanceNow = performance.now.bind(performance)

type FakeRecorderInstance = EventTarget & {
  state: "inactive" | "recording"
  startCalls: number
  stopCalls: number
  stop(): void
}

const recorders: FakeRecorderInstance[] = []
let track: { kind: string; readyState: string; stop(): void; onended: (() => void) | null }
let trackStopCount = 0
let sttRequests = 0
let sttResponseText = "bonjour le monde"
let nowOffset = 0
let reviewed = false
let approval = ""
let providerValid = true
const chats = new Set<DashboardChat>()
const host = { chats, check() {} } as unknown as DashboardCoordinator

function installFakes() {
  recorders.length = 0
  chats.clear()
  reviewed = false
  providerValid = true
  approval = ""
  trackStopCount = 0
  sttRequests = 0
  sttResponseText = "bonjour le monde"
  nowOffset = 0

  performance.now = () => realPerformanceNow() + nowOffset

  class FakeWebSocket {
    static OPEN = 1
    static CONNECTING = 0
    static CLOSED = 3
    readyState = 1
    bufferedAmount = 0
    onopen: (() => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onclose: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor(readonly url: string) {
      queueMicrotask(() => {
        if (this.readyState === 1) this.onopen?.()
      })
    }
    send() {}
    close() {
      this.readyState = 3
      this.onclose?.()
    }
  }
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket

  class FakeMediaRecorder extends EventTarget {
    static isTypeSupported = () => true
    state: "inactive" | "recording" = "inactive"
    startCalls = 0
    stopCalls = 0
    constructor(_stream: MediaStream, _opts?: MediaRecorderOptions) {
      super()
      recorders.push(this)
    }
    start() {
      this.state = "recording"
      this.startCalls++
    }
    stop() {
      if (this.state === "inactive") return
      this.state = "inactive"
      this.stopCalls++
      const dataEvent = new Event("dataavailable") as Event & { data: Blob }
      dataEvent.data = new Blob(["audio-bytes"], { type: "audio/webm" })
      this.dispatchEvent(dataEvent)
      this.dispatchEvent(new Event("stop"))
    }
  }
  Object.defineProperty(globalThis, "MediaRecorder", {
    configurable: true,
    writable: true,
    value: FakeMediaRecorder,
  })

  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => {
        const audio = {
          kind: "audio", readyState: "live", onended: null,
          stop() { trackStopCount++; this.readyState = "ended" },
        }
        track = audio
        return { getTracks: () => [audio] } as unknown as MediaStream
      },
    },
  })

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString()
    const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0]
    const okJson = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    if (path === "/api/desktop") return okJson({ phase: "running" })
    if (path === "/api/voice") return okJson({ sttStreaming: "off" })
    if (path === "/api/stt" && (init?.method ?? "GET").toUpperCase() === "POST") {
      sttRequests++
      approval = new Headers(init?.headers).get("x-ob-speech-approval") ?? ""
      return okJson({ text: sttResponseText })
    }
    if (path === "/api/dashboard-actions") return okJson({ok:providerValid})
    if (path === "/api/opencode/session") return okJson(reviewed ? [{ id:"ses_test", title:"Example", time:{ updated: Date.now() } }] : [])
    if (path === "/api/opencode/session/ses_test/message") return okJson([])
    if (path === "/api/opencode/session/status") return okJson({})
    if (path === "/api/personas") return okJson({ personas: [] })
    if (path === "/api/personas/threads") return okJson({ threads: [] })
    if (path === "/api/thread-dirs") return okJson({ dirs: [] })
    if (path === "/api/thread-dirs/assignments") return okJson({ threads: [] })
    if (path === "/api/delegations") return okJson({ watches: [] })
    if (path === "/api/councils") return okJson({ councils: [] })
    if (path === "/api/sandbox-threads") return okJson({ threads: [] })
    if (path === "/api/sandbox-profiles") return okJson({ profiles: [] })
    if (path === "/api/viking/projects")
      return okJson({ shared: false, projects: [] })
    if (path === "/api/viking/thread-projects") return okJson({ threads: [] })
    if (path === "/api/models") return okJson({ models: [] })
    if (path === "/api/thread-model")
      return okJson({ model: ME.model, thread: null })
    if (path === "/api/projects") return okJson({ projects: [] })
    if (path === "/api/plugins/installed") return okJson({ plugins: [] })
    if (path === "/api/agent-questions") return okJson({ questions: [] })
    if (path === "/api/subscription-usage") return okJson({ items: [] })
    return okJson({})
  }) as typeof fetch
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function flush(ms = 40) {
  await act(async () => {
    await sleep(ms)
  })
}

function Harness() {
  const [search, setSearch] = useState(reviewed ? "?thread=ses_test" : "")
  return (
    <PaneNavContext.Provider
      value={{
        pathname: "/chat",
        search,
        active: true,
        pushSearch: (patch) => {
          setSearch((cur) => patchSearch(cur, patch))
          return true
        },
        backOr: () => {},
      }}
    >
      <ConversationsProvider identity={ME.id}>
        <PluginsProvider active={false} identity={ME.id}>
          <QuestionsProvider lang="fr">
            <DashboardContext.Provider value={host}>
            <Workspace
              me={ME}
              tab="chat"
              onTab={() => {}}
              blankChatRef={{ current: !reviewed }}
            />
            </DashboardContext.Provider>
          </QuestionsProvider>
        </PluginsProvider>
      </ConversationsProvider>
    </PaneNavContext.Provider>
  )
}

describe("Chat composer click-to-talk and Space-to-stop", () => {
  let root: Root | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    localStorage.clear()
    resetThreadDraftClientsForTest()
    installFakes()
    ;(globalThis as unknown as { matchMedia: unknown }).matchMedia = () => ({
      matches: false,
      media: "",
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })
  })

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount())
      root = null
    }
    container?.remove()
    container = null
    resetThreadDraftClientsForTest()
    performance.now = realPerformanceNow
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = realWebSocket
    globalThis.fetch = realFetch
    ;(globalThis as unknown as { matchMedia: unknown }).matchMedia =
      realMatchMedia
    if (realMediaRecorder) {
      Object.defineProperty(globalThis, "MediaRecorder", realMediaRecorder)
    } else {
      Reflect.deleteProperty(globalThis, "MediaRecorder")
    }
    if (realMediaDevices) {
      Object.defineProperty(navigator, "mediaDevices", realMediaDevices)
    } else {
      Reflect.deleteProperty(navigator, "mediaDevices")
    }
  })

  async function mountWorkspace() {
    const { createRoot } = await reactDomPromise
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(<Harness />)
    })
    await flush(60)
    const mic = () =>
      container?.querySelector<HTMLButtonElement>(
        'button[aria-label="Cliquer pour parler"], button[aria-label="Cliquer ou appuyer sur Espace pour arrêter"]',
      ) ?? null
    const input = () =>
      container?.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Message"]',
      ) ?? null
    return { mic, input }
  }

  test("reviewed inserts bind the draft version and never send. Reviewed dictation uses its token once", async () => {
    reviewed = true
    const {input} = await mountWorkspace()
    expect(chats.size).toBe(1)
    const [chat] = chats
    const signal = new AbortController().signal
    const insert = chat.prepare({action:"chat.insertDraft", text:"prefix"})
    await act(async () => { await insert.start(signal, "token").done })
    expect(input()?.value).toBe("prefix")
    expect(insert.valid()).toBe(false)
    expect(() => insert.start(signal, "token")).toThrow("stale_context")
    let op!: DashboardOperation
    await act(async () => {
      op = chat.prepare({action:"chat.dictate"}).start(signal, "approved")
    })
    expect(recorders).toHaveLength(1)
    nowOffset += 900
    await act(async () => { op.stop(); op.stop(); await op.done })
    expect(sttRequests).toBe(1)
    expect(approval).toBe("approved")
    expect(input()?.value).toBe("prefix bonjour le monde")
    expect(trackStopCount).toBe(1)
  })

  test("editing during reviewed capture preserves the draft and requires a trusted second review", async () => {
    reviewed = true
    const {input} = await mountWorkspace()
    const [chat] = chats
    let op!: DashboardOperation
    await act(async () => {
      op = chat.prepare({action:"chat.dictate"}).start(new AbortController().signal, "approved")
    })
    await act(async () => {
      const field = input()!
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "typing")
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
    nowOffset += 900
    await act(async () => { op.stop() })
    await flush()
    const review = document.querySelector('[role="dialog"][data-ob-ui-protected="true"]')
    expect(review?.textContent).toContain("bonjour le monde")
    const buttons = review!.querySelectorAll("button")
    await act(async () => { buttons[buttons.length-1]?.click() })
    expect(review?.isConnected).toBe(true)
    await act(async () => { buttons[0]?.click(); await op.done })
    expect(input()?.value).toBe("typing")
  })

  test("late permission after cancellation cannot start recording", async () => {
    reviewed = true
    await mountWorkspace()
    const [chat] = chats
    const controller = new AbortController()
    await act(async () => {
      const op = chat.prepare({action:"chat.dictate"}).start(controller.signal, "approved")
      controller.abort()
      await op.done
    })
    expect(trackStopCount).toBe(1)
    expect(recorders).toHaveLength(0)
    expect(sttRequests).toBe(0)
  })

  test("revoking the provider approval prevents draft insertion", async () => {
    reviewed = true
    const {input} = await mountWorkspace()
    const [chat] = chats
    let op!: DashboardOperation
    await act(async () => {
      op = chat.prepare({action:"chat.dictate"}).start(new AbortController().signal, "approved")
    })
    nowOffset += 900
    providerValid = false
    await act(async () => { op.stop(); await op.done })
    expect(input()?.value).toBe("")
    expect(trackStopCount).toBe(1)
  })

  for (const failure of ["track ended", "stop before ended event", "recorder error", "unexpected stop", "pagehide"]) {
    test(`${failure} discards the take without uploading and permits a new recording`, async () => {
      const { mic, input } = await mountWorkspace()
      await act(async () => { mic()?.click() })
      nowOffset += 900
      const first = recorders[0]
      await act(async () => {
        if (failure === "track ended") track.onended?.()
        else if (failure === "stop before ended event") {
          track.readyState = "ended"
          mic()?.click()
        }
        else if (failure === "recorder error") first.dispatchEvent(new Event("error"))
        else if (failure === "unexpected stop") first.stop()
        else window.dispatchEvent(new Event("pagehide"))
      })
      expect(sttRequests).toBe(0)
      expect(input()?.value).toBe("")
      expect(first.stopCalls).toBe(1)
      expect(trackStopCount).toBe(1)
      expect(track.onended).toBeNull()
      await act(async () => { mic()?.click() })
      await act(async () => { first.dispatchEvent(new Event("stop")) })
      expect(recorders[1]?.state).toBe("recording")
      expect(sttRequests).toBe(0)
    })
  }

  for (const fault of ["throws", "stalls"]) {
    test(`recorder.stop that ${fault} releases the microphone and cannot submit late data`, async () => {
      const { mic } = await mountWorkspace()
      jest.useFakeTimers()
      try {
        await act(async () => { mic()?.click() })
        const first = recorders[0]
        first.stop = () => {
          first.stopCalls++
          if (fault === "throws") throw Error("recorder unavailable")
          first.state = "inactive"
        }
        await act(async () => { jest.advanceTimersByTime(900); mic()?.click() })
        expect(first.stopCalls).toBe(1)
        expect(trackStopCount).toBe(1)
        if (fault === "stalls") await act(async () => { jest.advanceTimersByTime(5000) })
        await act(async () => { mic()?.click() })
        expect(recorders[1]?.state).toBe("recording")
        await act(async () => {
          first.dispatchEvent(new Event("stop"))
          window.dispatchEvent(new Event("pagehide"))
        })
        expect(trackStopCount).toBe(2)
        expect(sttRequests).toBe(0)
      } finally {
        jest.useRealTimers()
      }
    })
  }

  test("a batch upload deadline prevents a late transcript and unblocks the next recording", async () => {
    const { mic, input } = await mountWorkspace()
    await act(async () => { mic()?.click() })
    nowOffset += 900
    const deadline = new AbortController()
    const timer = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
    const fetch = globalThis.fetch
    const late = Promise.withResolvers<Response>()
    let upload: AbortSignal | null | undefined
    globalThis.fetch = (async (path: RequestInfo | URL, init?: RequestInit) => {
      if (path !== "/api/stt") return fetch(path, init)
      upload = init?.signal
      return late.promise
    }) as typeof globalThis.fetch
    try {
      await act(async () => { mic()?.click() })
      expect(timer).toHaveBeenCalledWith(120_000)
      expect(upload?.aborted).toBe(false)
      await act(async () => {
        deadline.abort(new DOMException("Timeout", "TimeoutError"))
        late.resolve(Response.json({ text: "too late" }))
      })
      expect(upload?.aborted).toBe(true)
      expect(input()?.value).toBe("")
      await act(async () => { mic()?.click() })
      expect(recorders[1]?.state).toBe("recording")
    } finally {
      timer.mockRestore()
    }
  })

  test("pagehide cancels the in-flight approval and discards its late response", async () => {
    reviewed = true
    const { input } = await mountWorkspace()
    const [chat] = chats
    const fetch = globalThis.fetch
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let signal: AbortSignal | null | undefined
    globalThis.fetch = (async (path: RequestInfo | URL, init?: RequestInit) => {
      if (path === "/api/dashboard-actions") {
        signal = init?.signal
        await pending
      }
      return fetch(path, init)
    }) as typeof globalThis.fetch
    let op!: DashboardOperation
    await act(async () => {
      op = chat.prepare({action:"chat.dictate"}).start(new AbortController().signal, "approved")
    })
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"))
      release()
    })
    expect(signal?.aborted).toBe(true)
    await op.done
    expect(trackStopCount).toBe(1)
    expect(recorders).toBeEmpty()
    expect(sttRequests).toBe(0)
    expect(input()?.value).toBe("")
  })

  test("click once starts recording and stays recording across pointerup; click again stops and transcribes", async () => {
    const { mic, input } = await mountWorkspace()
    const btn = mic()
    expect(btn).not.toBeNull()
    expect(btn?.getAttribute("aria-pressed")).toBe("false")

    // Clicking once starts recording — releasing the pointer does NOT stop it.
    await act(async () => {
      btn?.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0 }),
      )
      btn?.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, isPrimary: true, button: 0 }),
      )
      btn?.click()
    })
    await flush(40)

    expect(recorders).toHaveLength(1)
    expect(recorders[0]?.state).toBe("recording")
    expect(mic()?.getAttribute("aria-pressed")).toBe("true")
    expect(container?.textContent).toContain("Espace pour arrêter")

    // Advance clock past accidental double-click floor and click again to stop.
    nowOffset += 900
    await act(async () => {
      mic()?.click()
    })
    await flush(60)

    expect(recorders[0]?.stopCalls).toBe(1)
    expect(trackStopCount).toBe(1)
    expect(sttRequests).toBe(1)
    expect(mic()?.getAttribute("aria-pressed")).toBe("false")
    expect(input()?.value).toBe("bonjour le monde")
  })

  test("pressing Space stops an active recording, prevents default on keydown/keyup, and transcribes", async () => {
    const { mic, input } = await mountWorkspace()
    sttResponseText = "arrêt par espace"

    // Focus textarea first, then click mic — startRecording blurs textarea so
    // Space immediately stops recording instead of typing into the field.
    await act(async () => {
      input()?.focus()
      mic()?.focus()
      mic()?.click()
    })
    await flush(40)

    expect(recorders).toHaveLength(1)
    expect(recorders[0]?.state).toBe("recording")

    nowOffset += 800
    const down = new KeyboardEvent("keydown", {
      key: " ",
      code: "Space",
      bubbles: true,
      cancelable: true,
    })
    const up = new KeyboardEvent("keyup", {
      key: " ",
      code: "Space",
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      mic()?.dispatchEvent(down)
    })
    await act(async () => {
      mic()?.dispatchEvent(up)
    })
    await flush(60)

    expect(down.defaultPrevented).toBe(true)
    expect(up.defaultPrevented).toBe(true)
    expect(recorders).toHaveLength(1)
    expect(recorders[0]?.stopCalls).toBe(1)
    expect(sttRequests).toBe(1)
    expect(mic()?.getAttribute("aria-pressed")).toBe("false")
    expect(input()?.value).toBe("arrêt par espace")
  })

  test("pressing Space while actively typing in the message textarea does not hijack Space", async () => {
    const { mic, input } = await mountWorkspace()

    await act(async () => {
      mic()?.click()
    })
    await flush(40)
    expect(recorders[0]?.state).toBe("recording")

    // User explicitly clicks back into the textarea to edit their draft.
    const field = input()
    expect(field).not.toBeNull()
    nowOffset += 800
    const down = new KeyboardEvent("keydown", {
      key: " ",
      code: "Space",
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      field?.focus()
      field?.dispatchEvent(down)
    })
    await flush(30)

    expect(down.defaultPrevented).toBe(false)
    expect(recorders[0]?.state).toBe("recording")
    expect(sttRequests).toBe(0)
  })

  test("stopping immediately (< 250ms) cancels silently without calling /api/stt or restarting on Space keyup", async () => {
    const { mic } = await mountWorkspace()

    await act(async () => {
      mic()?.focus()
      mic()?.click()
    })
    await flush(40)
    expect(recorders[0]?.state).toBe("recording")

    const down = new KeyboardEvent("keydown", {
      key: " ",
      code: "Space",
      bubbles: true,
      cancelable: true,
    })
    const up = new KeyboardEvent("keyup", {
      key: " ",
      code: "Space",
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      mic()?.dispatchEvent(down)
    })
    await act(async () => {
      mic()?.dispatchEvent(up)
    })
    await flush(40)

    expect(down.defaultPrevented).toBe(true)
    expect(up.defaultPrevented).toBe(true)
    expect(recorders).toHaveLength(1)
    expect(recorders[0]?.stopCalls).toBe(1)
    expect(sttRequests).toBe(0)
    expect(mic()?.getAttribute("aria-pressed")).toBe("false")
    expect(container?.textContent).not.toContain("hold the mic")
  })
})
