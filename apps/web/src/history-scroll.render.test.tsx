import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { act, useState } from "react"
import type { Root } from "react-dom/client"
import { QuestionsProvider } from "./AgentQuestions"
import type { Me } from "./api"
import { PaneNavContext } from "./back-nav"
import { ConversationsProvider } from "./conversations"
import { PluginsProvider } from "./plugin-ui"
import { setupReactDom } from "./test-support/react-dom"
import { Workspace } from "./Workspace"

const reactDomPromise = setupReactDom()

const ME: Me = {
  id: "u-history-scroll",
  email: "tester@localhost",
  role: "user",
  desktop: "running",
  language: "fr",
  model: { providerID: "openai", modelID: "gpt-5", thinkingEffort: "" },
} as Me

const NOW = Date.now() - 22 * 3_600_000
const SESSIONS = [
  "Première conversation",
  "Deuxième conversation très longue",
].map((title, index) => ({
  id: `ses_${index}`,
  title,
  time: { created: NOW - index * 3_600_000, updated: NOW - index * 1_800_000 },
}))
const DIRS = [{ id: "dir_a", name: "Dossier", createdAt: NOW }]

const realWebSocket = globalThis.WebSocket
const realFetch = globalThis.fetch
const realMatchMedia = globalThis.matchMedia

function installFakes() {
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = class {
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
    close() {}
  }
  ;(globalThis as unknown as { matchMedia: unknown }).matchMedia = () => ({
    matches: false,
    media: "",
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })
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
    if (path === "/api/opencode/session" && method === "GET")
      return okJson(SESSIONS)
    if (path === "/api/opencode/session/status") return okJson({})
    if (path === "/api/personas")
      return okJson({
        personas: [{ id: "creator", name: "Open-bot Plugin Creator" }],
      })
    if (path === "/api/personas/threads")
      return okJson({ threads: [{ sessionId: "ses_0", personaId: "creator" }] })
    if (path === "/api/thread-dirs") return okJson({ dirs: DIRS })
    if (path === "/api/thread-dirs/assignments")
      return okJson({ threads: [{ sessionId: "ses_0", dirId: "dir_a" }] })
    if (path === "/api/models") return okJson({ models: [] })
    if (path === "/api/thread-model")
      return okJson({ model: ME.model, thread: null })
    if (path.includes("/message"))
      return okJson({ messages: [], hasMore: false, total: 0 })
    if (path.includes("/queue")) return okJson({ items: [] })
    return okJson({})
  }) as typeof fetch
}

function Harness() {
  const [search, setSearch] = useState("")
  return (
    <PaneNavContext.Provider
      value={{
        pathname: "/chat",
        search,
        active: true,
        pushSearch: () => {
          setSearch("")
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
              blankChatRef={{ current: true }}
            />
          </QuestionsProvider>
        </PluginsProvider>
      </ConversationsProvider>
    </PaneNavContext.Provider>
  )
}

/** The body of the balanced `{ … }` block that follows `opening`. */
function blockAfter(source: string, opening: string, from = 0): string {
  const start = source.indexOf(opening, from)
  if (start < 0) return ""
  const open = source.indexOf("{", start)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++
    else if (source[i] === "}" && --depth === 0)
      return source.slice(open + 1, i)
  }
  return ""
}

/** The declarations of the rule one of whose selectors is `selector`. */
function ruleBody(css: string, selector: string): string {
  const at = css.indexOf(selector)
  if (at < 0) return ""
  const open = css.indexOf("{", at)
  // Between the selector and its block there may only be more selectors.
  if (/[{};]/.test(css.slice(at + selector.length, open))) return ""
  return blockAfter(css, "{", open)
}

describe("history list scroll box", () => {
  const css = readFileSync(join(import.meta.dir, "app.css"), "utf8")

  test("revealing the menu shortens the context without wrapping the time", () => {
    const subtitle = ruleBody(css, ".ob-thread-subtitle")
    expect(subtitle).toMatch(/display:\s*flex\b/)
    expect(subtitle).toMatch(/white-space:\s*nowrap\b/)
    const context = ruleBody(css, ".ob-thread-context")
    expect(context).toMatch(/overflow:\s*hidden\b/)
    expect(context).toMatch(/text-overflow:\s*ellipsis\b/)
  })

  test("the folder actions' reveal stays clipped, so the buttons never pass the header's edge", () => {
    let found = 0
    for (
      let at = css.indexOf("@media (hover: hover)");
      at >= 0;
      at = css.indexOf("@media (hover: hover)", at + 1)
    ) {
      const body = blockAfter(css, "@media (hover: hover)", at)
      if (!body.includes(".ob-folder-actions")) continue
      found++
      expect(ruleBody(body, ".ob-folder-actions")).toMatch(
        /overflow:\s*hidden\b/,
      )
      expect(ruleBody(body, ".ob-folder-actions")).toMatch(
        /transition:[^;]*max-width/,
      )
      const expanded = ruleBody(
        body,
        ".ob-folder-header:hover .ob-folder-actions",
      )
      expect(expanded).toMatch(/max-width:\s*80px/)
      expect(expanded).toMatch(/opacity:\s*1/)
      expect(expanded).not.toMatch(/overflow:\s*visible/)
    }
    expect(found).toBe(1)
  })

  describe("rendered by the workspace", () => {
    let root: Root | null = null
    let container: HTMLDivElement | null = null

    beforeEach(() => {
      localStorage.clear()
      installFakes()
    })

    afterEach(async () => {
      if (root) {
        await act(async () => root?.unmount())
        root = null
      }
      container?.remove()
      container = null
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket =
        realWebSocket
      globalThis.fetch = realFetch
      ;(globalThis as unknown as { matchMedia: unknown }).matchMedia =
        realMatchMedia
    })

    test("clips horizontally and keeps the time outside the truncated label", async () => {
      const { createRoot } = await reactDomPromise
      container = document.createElement("div")
      document.body.appendChild(container)
      const workspace = createRoot(container)
      root = workspace
      await act(async () => {
        workspace.render(<Harness />)
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120))
      })

      const panel = container.querySelector<HTMLElement>(".ob-history-panel")
      assert(panel, "Expected the history panel")
      const scroller = Array.from(panel.children).find(
        (child) => (child as HTMLElement).style.overflowY !== "",
      ) as HTMLElement | undefined
      assert(scroller, "Expected a vertical scroller in the history panel")
      expect(scroller.style.overflowY).toBe("auto")
      expect(scroller.style.overflowX).toBe("clip")
      expect(scroller.style.overflow).toBe("")
      expect(scroller.querySelector("ul.MUI_List_Root")).not.toBeNull()
      expect(scroller.querySelector(".ob-folder-actions")).not.toBeNull()
      const subtitle = scroller.querySelector(
        ".ob-folder-items .ob-thread-subtitle",
      )
      assert(subtitle)
      expect(subtitle.querySelector(".ob-thread-context")?.textContent).toBe(
        "Open-bot Plugin Creator",
      )
      expect(subtitle.lastElementChild?.textContent).toContain(
        "il y a 22 heures",
      )
    })
  })
})
