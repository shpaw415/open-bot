import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { act, useState } from "react"
import type { Root } from "react-dom/client"
import { QuestionsProvider } from "./AgentQuestions"
import { type Me } from "./api"
import { PaneNavContext, patchSearch } from "./back-nav"
import { ConversationsProvider } from "./conversations"
import { PluginsProvider } from "./plugin-ui"
import { setupReactDom } from "./test-support/react-dom"
import {
  resetThreadDraftClientsForTest,
  startThreadDraftSync,
  threadDraftClient,
} from "./thread-draft-sync"
import { Workspace } from "./Workspace"

const reactDomPromise = setupReactDom()

const ME: Me = {
  id: "u-draft-ui",
  email: "tester@localhost",
  role: "user",
  desktop: "running",
  language: "fr",
  model: { providerID: "openai", modelID: "gpt-5", thinkingEffort: "" },
} as Me

type FakeWsInstance = {
  url: string
  readyState: number
  sent: { type: string; properties: Record<string, unknown> }[]
  onopen: (() => void) | null
  onmessage: ((ev: { data: string }) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
  send: (data: string) => void
  close: () => void
  emitServer: (frame: { type: string; properties?: unknown }) => void
}

const sockets: FakeWsInstance[] = []
const realWebSocket = globalThis.WebSocket
const realFetch = globalThis.fetch
const realMatchMedia = globalThis.matchMedia

function installFakeWebSocket() {
  sockets.length = 0
  class FakeWebSocket {
    static OPEN = 1
    static CONNECTING = 0
    static CLOSED = 3
    readyState = 1
    bufferedAmount = 0
    sent: { type: string; properties: Record<string, unknown> }[] = []
    onopen: (() => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onclose: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor(readonly url: string) {
      sockets.push(this as unknown as FakeWsInstance)
      queueMicrotask(() => {
        if (this.readyState === 1) this.onopen?.()
      })
    }
    send(raw: string) {
      this.sent.push(JSON.parse(raw))
    }
    close() {
      this.readyState = 3
      this.onclose?.()
    }
    emitServer(frame: { type: string; properties?: unknown }) {
      this.onmessage?.({ data: JSON.stringify(frame) })
    }
  }
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket
}

function installFakeFetch() {
  const sessionCreateBodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString()
    const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0]
    const method = (init?.method ?? "GET").toUpperCase()
    const okJson = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    if (path === "/api/desktop") return okJson({ phase: "running" })
    if (path === "/api/opencode/session" && method === "GET") {
      return okJson([
        {
          id: "ses_existing_1",
          title: "Ancienne conversation",
          time: { created: 1_700_000_000_000, updated: 1_700_000_000_000 },
        },
      ])
    }
    if (path === "/api/opencode/session" && method === "POST") {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      sessionCreateBodies.push(body)
      return okJson({ id: "ses_created_99" })
    }
    if (path === "/api/opencode/session/status") return okJson({})
    if (path === "/api/personas") {
      return okJson({
        personas: [
          {
            id: "assistant",
            name: "Assistant",
            instruction: "",
            builtin: true,
          },
          {
            id: "coder",
            name: "Coder",
            instruction: "Write clean code",
            builtin: false,
          },
        ],
      })
    }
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
    if (path.includes("/prompt_async")) return okJson({ ok: true })
    if (path.includes("/message"))
      return okJson({ messages: [], hasMore: false, total: 0 })
    if (path.includes("/queue")) return okJson({ items: [] })
    return okJson({})
  }) as typeof fetch
  return { sessionCreateBodies }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function flush(ms = 40) {
  await act(async () => {
    await sleep(ms)
  })
}

function setInputValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  const proto = Object.getPrototypeOf(el)
  const desc = Object.getOwnPropertyDescriptor(proto, "value")
  desc?.set?.call(el, value)
  el.dispatchEvent(new Event("input", { bubbles: true }))
  el.dispatchEvent(new Event("change", { bubbles: true }))
}

function Harness({
  initialSearch = "",
  blankRef,
}: {
  initialSearch?: string
  blankRef: { current: boolean }
}) {
  const [search, setSearch] = useState(initialSearch)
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
            <Workspace
              me={ME}
              tab="chat"
              onTab={() => {}}
              blankChatRef={blankRef}
            />
          </QuestionsProvider>
        </PluginsProvider>
      </ConversationsProvider>
    </PaneNavContext.Provider>
  )
}

describe("Workspace thread drafts — page navigation, resume, and WS live updates", () => {
  let root: Root | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    localStorage.clear()
    resetThreadDraftClientsForTest()
    installFakeWebSocket()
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
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = realWebSocket
    globalThis.fetch = realFetch
    ;(globalThis as unknown as { matchMedia: unknown }).matchMedia =
      realMatchMedia
  })

  for (const path of ["pending", "direct", "busy fallback", "queue"] as const) {
    test(`a plugin plan keeps the draft and file and focuses the card via ${path}`, async () => {
      const { createRoot } = await reactDomPromise
      installFakeFetch()
      const fallback = globalThis.fetch
      const threadId = "ses_existing_1"
      const attempts: string[] = []
      let pending = path === "pending"
      const card = {
        id: "q_stock", source: "thread", threadId, label: "Inventory",
        createdAt: Date.now(), expiresAt: Date.now() + 60_000,
        spec: {
          kind: "decision", title: "Inventory", question: "", options: [],
          context: "Private stock tracker", recommended: null,
          pluginPlan: { plugin: "stock", effort: "medium", version: 1 },
        },
      }
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === "/api/questions" || url === "/api/questions/claim")
          return Response.json({
            questions: pending ? [card] : [
              { ...card, id: "other", threadId: "ses_elsewhere" },
              { ...card, id: "display", source: "display", spec: { ...card.spec, pluginPlan: undefined } },
            ], claimed: [],
          })
        const queue = url === `/api/thread-queue/${threadId}`
        if (queue && init?.method !== "POST")
          return Response.json({ items: path === "queue" ? [{
            id: "queued", text: "earlier", sessionId: threadId, files: [], createdAt: Date.now(),
          }] : [] })
        if ((queue || url.endsWith("/prompt_async")) && init?.method === "POST") {
          attempts.push(queue ? "queue" : "direct")
          const busy = !queue && path === "busy fallback"
          pending = !busy
          return Response.json({ code: busy ? "thread_busy" : "question_pending" }, { status: 409 })
        }
        return fallback(input, init)
      }) as typeof fetch
      startThreadDraftSync(ME.id)
      container = document.createElement("div")
      document.body.appendChild(container)
      await act(async () => {
        root = createRoot(container!)
        root.render(<Harness initialSearch={`?thread=${threadId}`} blankRef={{ current: false }} />)
      })
      await flush(120)
      const composer = container.querySelector<HTMLTextAreaElement>(".ob-composer textarea")!
      const draft = "Start development"
      await act(async () => {
        setInputValue(composer, draft)
        const file = container!.querySelector<HTMLInputElement>('.ob-composer input[type="file"]')!
        Object.defineProperty(file, "files", { configurable: true, value: [
          new File(["sample"], "draft.csv", { type: "text/csv" }),
        ] })
        file.dispatchEvent(new Event("change", { bubbles: true }))
      })
      await flush(100)
      expect(container.textContent).toContain("draft.csv")
      const enter = () => composer.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", bubbles: true, cancelable: true,
      }))
      await act(async () => { enter() })
      await flush(120)
      expect(attempts).toEqual(path === "pending" ? []
        : path === "busy fallback" ? ["direct", "queue"] : [path])
      expect(container.textContent).toContain("Voir le plan avant de continuer")
      expect(document.activeElement?.closest(".ob-thread-questions")).toBeTruthy()
      expect(composer.value).toBe(draft)
      expect(container.textContent).toContain("draft.csv")
      const count = attempts.length
      await act(async () => { enter() })
      expect(attempts).toHaveLength(count)
    })
  }

  test("preserves persona and typed draft across page change (unmount/remount) and thread switch", async () => {
    const { createRoot } = await reactDomPromise
    installFakeFetch()
    startThreadDraftSync(ME.id)

    container = document.createElement("div")
    document.body.appendChild(container)
    const blankRef = { current: true }

    await act(async () => {
      root = createRoot(container!)
      root.render(<Harness blankRef={blankRef} />)
    })
    await flush(80)

    // Open Options du fil and pick the "Coder" persona
    const optionsBtn = container.querySelector<HTMLButtonElement>(
      ".ob-context-bar button",
    )
    expect(optionsBtn).not.toBeNull()
    await act(async () => {
      optionsBtn?.click()
    })
    await flush(30)

    const personaSelect = container.querySelector<HTMLSelectElement>(
      "#ob-blank-persona",
    )
    expect(personaSelect).not.toBeNull()
    await act(async () => {
      setInputValue(personaSelect!, "coder")
    })
    await flush(30)

    // Close Options dialog
    const doneBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Terminé"),
    )
    await act(async () => {
      doneBtn?.click()
    })
    await flush(20)

    // Type draft text in composer
    const composer = container.querySelector<HTMLTextAreaElement>(
      "textarea",
    )
    expect(composer).not.toBeNull()
    await act(async () => {
      setInputValue(composer!, "Refactor sync engine cleanly")
    })
    await flush(30)

    // Verify WS pushed drafts.upsert with personaId "coder"
    const wsUpserts = sockets.flatMap((s) =>
      s.sent.filter((f) => f.type === "drafts.upsert"),
    )
    expect(wsUpserts.length).toBeGreaterThan(0)
    expect(
      (wsUpserts[0]?.properties.draft as { personaId: string }).personaId,
    ).toBe("coder")

    // Verify sidebar shows "Brouillons" section with the draft and Coder persona
    const draftsSection = container.querySelector(
      '[data-testid="ob-drafts-section"]',
    )
    expect(draftsSection?.textContent).toContain("Refactor sync engine cleanly")
    expect(draftsSection?.textContent).toContain("Coder")

    // Simulate navigating away to another page (unmount Workspace completely)
    // and returning to bare /chat (blankRef reset as on nav bar click)
    await act(async () => {
      root?.unmount()
      root = null
    })
    await flush(20)

    const returnedBlankRef = { current: false }
    await act(async () => {
      root = createRoot(container!)
      root.render(<Harness blankRef={returnedBlankRef} />)
    })
    await flush(80)

    // Persona and text MUST be restored automatically after returning to /chat!
    const restoredContext = container.querySelector(".ob-context-bar")
    expect(restoredContext?.textContent).toContain("Coder")
    const restoredComposer =
      container.querySelector<HTMLTextAreaElement>("textarea")
    expect(restoredComposer?.value).toBe("Refactor sync engine cleanly")

    // Switch to existing thread, then click the draft row in sidebar to resume
    const existingRow = Array.from(container.querySelectorAll("button")).find(
      (el) => el.textContent?.includes("Ancienne conversation"),
    )
    expect(existingRow).not.toBeNull()
    await act(async () => {
      existingRow?.click()
    })
    await flush(40)

    const draftRow = container.querySelector<HTMLButtonElement>(
      '.ob-draft-row button.ob-thread-row-btn',
    )
    expect(draftRow).not.toBeNull()
    await act(async () => {
      draftRow?.click()
    })
    await flush(40)

    // Resuming from sidebar preserves Coder persona AND text (never resets!)
    expect(container.querySelector(".ob-context-bar")?.textContent).toContain(
      "Coder",
    )
    expect(
      container.querySelector<HTMLTextAreaElement>("textarea")?.value,
    ).toBe("Refactor sync engine cleanly")

    // Live WebSocket update from another device updates sidebar + open draft immediately!
    const saved = threadDraftClient(ME.id).list()[0]
    expect(saved?.id).toBeTruthy()
    const liveWs = sockets.at(-1)
    expect(liveWs).toBeDefined()
    // First ack the local draft so it is clean on this tab
    const lastUpsert = liveWs?.sent
      .filter((f) => f.type === "drafts.upsert")
      .at(-1)
    await act(async () => {
      liveWs?.emitServer({
        type: "drafts.ack",
        properties: {
          requestId: lastUpsert?.properties.requestId ?? "ack-1",
          id: saved!.id,
          tabId: "tab_this",
          draft: { ...saved, version: 2 },
        },
      })
      liveWs?.emitServer({
        type: "drafts.updated",
        properties: {
          originTabId: "tab_other_device",
          draft: {
            id: saved!.id,
            text: "Updated from laptop",
            personaId: "coder",
            dirId: "",
            projectId: "",
            unlimitedSteps: true,
            sandboxProfile: "",
            modelKey: "",
            effort: "",
            version: 5,
            createdAt: Date.now(),
            updatedAt: Date.now() + 1000,
          },
        },
      })
    })
    await flush(30)
    expect(
      container.querySelector<HTMLTextAreaElement>("textarea")?.value,
    ).toBe("Updated from laptop")
    expect(container.querySelector(".ob-context-bar")?.textContent).toContain(
      "Sans limite",
    )

    // Discard draft removes it from sidebar
    const discardBtn = container.querySelector<HTMLButtonElement>(
      ".ob-draft-row .ob-thread-row-menu",
    )
    expect(discardBtn).not.toBeNull()
    await act(async () => {
      discardBtn?.click()
    })
    await flush(30)
    expect(
      container.querySelector('[data-testid="ob-drafts-section"]'),
    ).toBeNull()
  })

  test("remote delete while editing resets persona/options/text and avoids resurrecting dead draft ID", async () => {
    const { createRoot } = await reactDomPromise
    installFakeFetch()
    const client = startThreadDraftSync(ME.id)
    client.upsertLocal(
      "d_remote_del1",
      { personaId: "coder", text: "Active on two tabs", unlimitedSteps: true },
      { immediate: true },
    )

    container = document.createElement("div")
    document.body.appendChild(container)
    const blankRef = { current: true }
    await act(async () => {
      root = createRoot(container!)
      root.render(
        <Harness initialSearch="?draft=d_remote_del1" blankRef={blankRef} />,
      )
    })
    await flush(80)

    expect(container.querySelector(".ob-context-bar")?.textContent).toContain(
      "Coder",
    )
    expect(container.querySelector(".ob-context-bar")?.textContent).toContain(
      "Sans limite",
    )

    // Another tab sends/deletes d_remote_del1 over WebSocket
    const liveWs = sockets.at(-1)
    await act(async () => {
      liveWs?.emitServer({
        type: "drafts.deleted",
        properties: {
          originTabId: "tab_other",
          id: "d_remote_del1",
          version: 2,
          deletedAt: Date.now(),
        },
      })
    })
    await flush(40)

    // Options, text, and sidebar row all reset cleanly!
    expect(container.querySelector(".ob-context-bar")?.textContent).not.toContain(
      "Coder",
    )
    expect(container.querySelector(".ob-context-bar")?.textContent).not.toContain(
      "Sans limite",
    )
    expect(
      container.querySelector<HTMLTextAreaElement>("textarea")?.value,
    ).toBe("")
    expect(
      container.querySelector('[data-testid="ob-drafts-section"]'),
    ).toBeNull()

    // Typing after remote delete writes under a BRAND NEW draft ID, never d_remote_del1
    const composer = container.querySelector<HTMLTextAreaElement>("textarea")!
    await act(async () => {
      setInputValue(composer, "Fresh draft after remote delete")
    })
    await flush(30)
    const remaining = client.list()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.id).not.toBe("d_remote_del1")
  })

  test("sleeping desktop still exposes restored draft persona and options", async () => {
    const { createRoot } = await reactDomPromise
    installFakeFetch()
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.replace(/^https?:\/\/[^/]+/, "").split("?")[0] === "/api/desktop") {
        return new Response(JSON.stringify({ phase: "sleeping" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return origFetch(input, init)
    }) as typeof fetch

    const client = startThreadDraftSync(ME.id)
    client.upsertLocal(
      "d_sleep_1234",
      { personaId: "coder", text: "Wait for desktop" },
      { immediate: true },
    )

    const sleepingMe: Me = { ...ME, desktop: "sleeping" }
    container = document.createElement("div")
    document.body.appendChild(container)
    const blankRef = { current: true }
    await act(async () => {
      root = createRoot(container!)
      root.render(
        <PaneNavContext.Provider
          value={{
            pathname: "/chat",
            search: "?draft=d_sleep_1234",
            active: true,
            pushSearch: () => true,
            backOr: () => {},
          }}
        >
          <ConversationsProvider identity={sleepingMe.id}>
            <PluginsProvider active={false} identity={sleepingMe.id}>
              <QuestionsProvider lang="fr">
                <Workspace
                  me={sleepingMe}
                  tab="chat"
                  onTab={() => {}}
                  blankChatRef={blankRef}
                />
              </QuestionsProvider>
            </PluginsProvider>
          </ConversationsProvider>
        </PaneNavContext.Provider>,
      )
    })
    await flush(60)

    expect(container.querySelector(".ob-context-bar")).not.toBeNull()
    expect(
      container.querySelector<HTMLTextAreaElement>("textarea")?.value,
    ).toBe("Wait for desktop")
  })

  test("typing -> backspacing to empty -> typing again keeps saving cleanly both before and after server sync", async () => {
    const { createRoot } = await reactDomPromise
    installFakeFetch()
    const client = startThreadDraftSync(ME.id)

    container = document.createElement("div")
    document.body.appendChild(container)
    const blankRef = { current: true }
    await act(async () => {
      root = createRoot(container!)
      root.render(<Harness blankRef={blankRef} />)
    })
    await flush(80)

    const composer = container.querySelector<HTMLTextAreaElement>("textarea")!
    expect(composer).not.toBeNull()

    // Case 1: Before WS push (within debounce) — type -> backspace to empty -> type again
    await act(async () => {
      setInputValue(composer, "a")
    })
    await act(async () => {
      setInputValue(composer, "")
    })
    expect(client.list()).toHaveLength(0)
    await act(async () => {
      setInputValue(composer, "Saved after pre-sync backspace")
    })
    await flush(30)
    expect(client.list()).toHaveLength(1)
    expect(client.list()[0]?.text).toBe("Saved after pre-sync backspace")

    // Case 2: After server ack — flush to server, ack, backspace to empty, then type again!
    const firstId = client.list()[0]!.id
    client.flush(firstId)
    const liveWs = sockets.at(-1)
    const upsertFrame = liveWs?.sent
      .filter((f) => f.type === "drafts.upsert")
      .at(-1)
    await act(async () => {
      liveWs?.emitServer({
        type: "drafts.ack",
        properties: {
          requestId: upsertFrame?.properties.requestId ?? "ack-r1",
          id: firstId,
          tabId: "tab_r1",
          draft: { ...client.list()[0]!, version: 1 },
        },
      })
    })
    await act(async () => {
      setInputValue(composer, "")
    })
    await flush(20)
    expect(client.isConsumed(firstId)).toBe(true)

    // Typing again rotates seamlessly to a fresh draft ID without losing the composer!
    await act(async () => {
      setInputValue(composer, "Saved after post-sync backspace")
    })
    await flush(30)
    const afterList = client.list()
    expect(afterList).toHaveLength(1)
    expect(afterList[0]?.id).not.toBe(firstId)
    expect(afterList[0]?.text).toBe("Saved after post-sync backspace")
    expect(
      container.querySelector('[data-testid="ob-drafts-section"]')?.textContent,
    ).toContain("Saved after post-sync backspace")
  })
})
