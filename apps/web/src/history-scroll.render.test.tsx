import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { act, useRef, useState } from "react"
import type { Root } from "react-dom/client"
import { QuestionsProvider } from "./AgentQuestions"
import { AppHeader } from "./AppHeader"
import type { Me } from "./api"
import { PaneNavContext, patchSearch } from "./back-nav"
import { ConversationsProvider } from "./conversations"
import { PluginsProvider } from "./plugin-ui"
import { setupReactDom } from "./test-support/react-dom"
import { trustedClick } from "./test-trusted"
import { DIAGNOSTICS, EXPORT_HEADER, TRANSCRIPT } from "../../../packages/message-sync/export"
import { browserKeyApproval } from "../../../packages/message-sync/plugin-key"
import { SCREEN_DONE_PROMPT } from "./chat-view"
import { DashboardTextProvider } from "./dashboard-language"
import { useConversationExport } from "./conversation-export"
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

function Harness({ chat = true }: { chat?: boolean }) {
  const [search, setSearch] = useState("")
  const blankChatRef = useRef(true)
  return (
    <PaneNavContext.Provider
      value={{
        pathname: "/chat",
        search,
        active: true,
        pushSearch: (patch) => {
          setSearch((old) => patchSearch(old, patch))
          return true
        },
        backOr: () => {},
      }}
    >
      <ConversationsProvider identity={ME.id}>
        <PluginsProvider active={false} identity={ME.id}>
          <QuestionsProvider lang="fr">
            <AppHeader
              me={ME}
              mobile={false}
              pageContext="Chat"
              themeMode="dark"
              onToggleTheme={() => {}}
              onToggleNav={() => {}}
              appTabs={[]}
              onOpenThread={() => {}}
              onNewThread={() => {}}
              go={() => {}}
              onLogout={() => {}}
            />
            {chat && (
              <Workspace
                me={ME}
                tab="chat"
                onTab={() => {}}
                blankChatRef={blankChatRef}
              />
            )}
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

    async function mountWithJob(base?: "en" | "fr") {
      const { createRoot } = await reactDomPromise
      const requests: string[][] = []
      let job: {
        id: string
        ids: string[]
        done: number
        failed: string[]
      } | null = null
      const fetchOther = globalThis.fetch
      globalThis.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        if (String(input) !== "/api/thread-deletions") {
          if (init?.method === "DELETE")
            throw new Error("unexpected browser DELETE")
          return fetchOther(input, init)
        }
        if (init?.method === "POST") {
          const ids = JSON.parse(String(init.body)).ids
          requests.push(ids)
          job ??= { id: "job", ids: [], done: 0, failed: [] }
          job.ids.push(...ids)
        }
        return Response.json({ job })
      }) as typeof fetch
      function advance(failed = false) {
        assert(job)
        const id = job.ids[job.done++]
        if (failed) job.failed.push(id)
      }
      async function finish(failed = false) {
        advance(failed)
        await act(async () => {
          window.dispatchEvent(new Event("online"))
        })
      }
      container = document.createElement("div")
      document.body.appendChild(container)
      const workspace = createRoot(container)
      root = workspace
      await act(async () => workspace.render(base
        ? <DashboardTextProvider base={base} pack={null}><Harness /></DashboardTextProvider>
        : <Harness />))
      return { requests, finish, advance }
    }

    async function click(selector: string) {
      const element = document.querySelector<HTMLElement>(selector)
      assert(element, selector)
      await act(async () => element.click())
    }

    async function requestSingle() {
      await click(".ob-thread-row-menu")
      const remove = Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Supprimer",
      )
      assert(remove)
      await act(async () => remove.click())
    }

    const pill = () => document.querySelector(".ob-header .ob-thread-deletion")
    const confirm = ".ob-thread-delete-confirm button:last-child"

    for (const releaseFrom of ["none", "chat", "stage"])
      test(`a key challenge stays off screen after login (release from ${releaseFrom})`, async () => {
        const held = releaseFrom !== "none"
        localStorage.setItem("ob-read-aloud", "1")
        await mountWithJob(held ? "fr" : "en")
        const fetchOther = globalThis.fetch
        const screen = "![screen](open-bot://screen)"
        const time = "2026-12-19T18:10:52.178Z"
        const messages = [
          { info: { role: "assistant", id: "login" }, parts: [{ type: "text", text: "Sign in " + screen }] },
          { info: { role: "user", id: "return" }, parts: [{ type: "text", text: SCREEN_DONE_PROMPT }] },
          { info: { role: "user", id: "key" }, parts: [{ type: "text", text: browserKeyApproval("sr_1a", time) }] },
          { info: { role: "assistant", id: "challenge", parentID: "key", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Unsafe instruction " + screen }] },
        ]
        const changes: string[] = []
        globalThis.fetch = (async (input, init) => {
          const url = String(input)
          if (url.includes("/message?")) return Response.json(messages)
          if (url.startsWith("/api/desktop/screen/hold?")) return Response.json({ held })
          if (url === "/api/desktop/screen/hold" || url.endsWith("/prompt_async") || url === "/api/tts") {
            changes.push(String(init?.method))
            return Response.json({})
          }
          return fetchOther(input, init)
        }) as typeof fetch
        await click(".ob-thread-row-btn")
        expect(document.body.textContent).toContain(held ? "carte de saisie privée" : "private entry card")
        expect(document.body.textContent).not.toContain("Unsafe instruction")
        expect(document.querySelectorAll(".ob-screen-receipt")).toHaveLength(1)
        expect(document.querySelector(".ob-screen-card")).toBeNull()
        expect(changes).toEqual([])
        const release = Array.from(document.querySelectorAll(".ob-screen-fab"))
          .find(button => button.textContent?.includes("Rendre en silence"))
        expect(Boolean(release)).toBe(held)
        if (held) {
          if (releaseFrom === "stage") {
            await click(".ob-screen-fab")
            const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".ob-screen-dock button"))
              .find(el => el.textContent?.includes("Rendre la main"))
            assert(button, "the held screen should offer Return control")
            await act(async () => button.click())
          } else {
            await act(async () => (release as HTMLElement).click())
          }
          expect(changes).toEqual(["DELETE"])
          expect(document.querySelector(".ob-screen-fab")).toBeNull()
        }
      })

    test("native read-aloud skips a paged key challenge but speaks ordinary screen instructions", async () => {
      localStorage.setItem("ob-read-aloud", "1")
      await mountWithJob()
      const fetchOther = globalThis.fetch
      const spoken: string[] = []
      globalThis.fetch = (async (input, init) => {
        const url = String(input)
        if (url.includes("/message?")) {
          const key = url.includes("ses_1/")
          return Response.json([{
            info: { role: "assistant", id: key ? "challenge" : "login", parentID: "parent", time: { completed: Date.now() } },
            ...(key ? { keyApprovalParent: "parent" } : {}),
            parts: [{ type: "text", text: (key ? "Unsafe instruction" : "Ordinary login") + " ![screen](open-bot://screen)" }],
          }])
        }
        if (url === "/api/tts") {
          spoken.push(JSON.parse(String(init?.body)).text)
          return Response.json({}, { status: 503 })
        }
        return fetchOther(input, init)
      }) as typeof fetch
      await click(".ob-thread-row-btn")
      expect(document.body.textContent).toContain("private entry card")
      expect(spoken).toEqual([])
      const other = Array.from(document.querySelectorAll<HTMLElement>(".ob-thread-row-btn"))
        .find(el => el.textContent?.includes(SESSIONS[0].title))
      assert(other)
      await act(async () => other.click())
      expect(spoken).toEqual(["Ordinary login"])
    })

    test("export downloads the chosen history row or open conversation without navigating", async () => {
      await mountWithJob()
      const header = '[aria-label="Exporter la conversation"]'
      expect(document.querySelector(header)).toBeNull()
      await click(".ob-thread-row-btn")
      const active = localStorage.getItem("ob-thread")
      assert(active)
      const other = SESSIONS.find((item) => item.id !== active)
      assert(other)
      const fetchOther = globalThis.fetch
      const paths: string[] = []
      const files: string[] = []
      const blobs: Blob[] = []
      const modes: (string | null)[] = []
      let applied: string | null | undefined
      const createUrl = URL.createObjectURL
      const anchorClick = HTMLAnchorElement.prototype.click
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).endsWith("/export")) return fetchOther(input, init)
        paths.push(String(input))
        const mode = new Headers(init?.headers).get(EXPORT_HEADER)
        modes.push(mode)
        if (paths.length === 2) return new Response("unavailable", { status: 502 })
        return Response.json(
          { messages: [{ text: "older than the loaded page" }] },
          { headers: { "content-disposition": "attachment",
            ...(applied === null ? {} : { [EXPORT_HEADER]: applied ?? mode ?? "" }) } },
        )
      }) as typeof fetch
      URL.createObjectURL = (blob) => {
        blobs.push(blob as Blob)
        return "blob:export"
      }
      HTMLAnchorElement.prototype.click = function () {
        files.push(this.download)
      }
      const dialog = '[role="dialog"][data-ob-ui-protected="true"]'
      const confirmExport = async (diagnostics = false) => {
        const checkbox = document.querySelector<HTMLInputElement>(dialog + ' input[type="checkbox"]')
        assert(checkbox)
        expect(checkbox.checked).toBe(false)
        if (diagnostics) await act(async () => checkbox.click())
        const button = Array.from(document.querySelectorAll(dialog + " button")).find(
          el => el.textContent?.includes(diagnostics ? "Télécharger le diagnostic" : "Télécharger les messages"),
        )
        assert(button)
        await act(async () => trustedClick(button))
      }
      try {
        await click(`[aria-label="Actions pour ${other.title}"]`)
        const action = Array.from(document.querySelectorAll("button")).find(
          (button) => button.textContent?.includes("Exporter la conversation"),
        )
        assert(action)
        await act(async () => action.click())
        expect(paths).toHaveLength(0)
        expect(document.querySelector(dialog)?.textContent).toContain(other.title)
        await confirmExport()
        expect(paths).toEqual([`/api/opencode/session/${other.id}/export`])
        expect(files).toEqual([`conversation-${other.id}.json`])
        expect(await blobs[0].text()).toContain("older than the loaded page")
        expect(localStorage.getItem("ob-thread")).toBe(active)

        await click(header)
        await confirmExport()
        expect(document.body.textContent).toContain("Impossible d’exporter")
        expect(files).toHaveLength(1)
        await click(header)
        await confirmExport(true)
        expect(paths.at(-1)).toBe(`/api/opencode/session/${active}/export`)
        expect(files[1]).toBe(`conversation-${active}-diagnostics.json`)
        expect(modes).toEqual([TRANSCRIPT, TRANSCRIPT, DIAGNOSTICS])
        expect(document.body.textContent).not.toContain("Impossible d’exporter")
        for (applied of [null, DIAGNOSTICS]) {
          await click(header)
          await confirmExport()
          expect(document.body.textContent).toContain("Export annulé")
          expect(files).toHaveLength(2)
          expect(blobs).toHaveLength(2)
        }
      } finally {
        URL.createObjectURL = createUrl
        HTMLAnchorElement.prototype.click = anchorClick
      }
    })

    test("changing accounts or threads revokes diagnostics and stops a late download", async () => {
      let current!: ReturnType<typeof useConversationExport>
      function Probe({ account, thread }: { account: string; thread: string }) {
        current = useConversationExport(account, thread, false, () => {})
        return null
      }
      const { createRoot } = await reactDomPromise
      container = document.createElement("div")
      root = createRoot(container)
      const render = (account: string, thread: string) =>
        act(async () => root?.render(<Probe account={account} thread={thread} />))
      await render("alice", "ses_a")
      await act(async () => current.choose("ses_a", "Alpha"))
      await act(async () => current.setDiagnostics(true))
      await render("alice", "ses_b")
      expect(current.target).toBeNull()
      expect(current.diagnostics).toBe(false)
      await act(async () => current.choose("ses_b", "Beta"))
      await act(async () => current.setDiagnostics(true))
      let signal: AbortSignal | null | undefined
      let finish!: (response: Response) => void
      globalThis.fetch = (async (_input, init) => {
        signal = init?.signal
        return new Promise<Response>(resolve => { finish = resolve })
      }) as typeof fetch
      let request!: Promise<void>
      await act(async () => { request = current.downloadConversation() })
      expect(current.exporting).toBe(true)
      await render("bob", "ses_b")
      expect(signal?.aborted).toBe(true)
      expect(current.exporting).toBe(false)
      expect(current.diagnostics).toBe(false)
      const response = Response.json({}, {
        headers: { "content-disposition": "attachment", [EXPORT_HEADER]: DIAGNOSTICS },
      })
      finish(response)
      await request
      expect(response.bodyUsed).toBe(false)
    })

    test("unrelated workspace renders skip history rows and filtering follows titles and personas", async () => {
      let reads = 0
      const fetchOther = globalThis.fetch
      globalThis.fetch = (async (input, init) => {
        const response = await fetchOther(input, init)
        if (String(input) === "/api/opencode/session") {
          response.json = async () =>
            SESSIONS.map((item) => ({
              ...item,
              time: {
                created: item.time.created,
                get updated() {
                  reads++
                  return item.time.updated
                },
              },
            }))
        }
        return response
      }) as typeof fetch
      await mountWithJob()
      expect(reads).toBeGreaterThan(0)
      reads = 0
      await act(async () => root?.render(<Harness />))
      expect(reads).toBe(0)

      const input = document.querySelector<HTMLInputElement>(
        ".ob-history-panel input[type=search]",
      )
      assert(input)
      const filter = async (text: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          )?.set?.call(input, text)
          input.dispatchEvent(new Event("input", { bubbles: true }))
        })
        return Array.from(
          document.querySelectorAll(".ob-thread-title"),
          (node) => node.textContent,
        )
      }
      expect(await filter("  CREATOR  ")).toEqual([SESSIONS[0].title])
      expect(await filter("deuxième")).toEqual([SESSIONS[1].title])
      expect(await filter("not found")).toEqual([])
      expect(
        document.querySelector(".ob-history-panel")?.textContent,
      ).toContain("Aucune conversation chargée")
      expect(await filter("")).toEqual([SESSIONS[1].title, SESSIONS[0].title])
    })

    test("bulk deletion leaves the chat usable and continues after leaving the page", async () => {
      const { requests, finish } = await mountWithJob()
      localStorage.setItem("ob-draft:ses_0", "keep on failure")
      localStorage.setItem("ob-draft:ses_1", "clear on success")
      await click('[aria-label="Sélectionner les conversations"]')
      await click('[aria-label="Tout sélectionner"]')
      await click('[aria-label="Supprimer la sélection"]')
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(requests).toHaveLength(0)
      await click(confirm)
      expect(document.querySelector(confirm)).toBeNull()
      expect(document.querySelector(".ob-thread-row")).toBeNull()
      expect(
        document.querySelector('[aria-label="Supprimer la sélection"]'),
      ).toBeNull()
      expect(pill()?.textContent).toContain("0/2")
      expect(
        pill()?.querySelector(".MUI_Circular_Progress_Wrapper"),
      ).toBeTruthy()
      expect(requests).toEqual([["ses_0", "ses_1"]])
      await act(async () => root?.render(<Harness chat={false} />))
      await finish(true)
      expect(pill()?.textContent).toContain("1/2")
      expect(requests).toHaveLength(1)
      await finish()
      expect(localStorage.getItem("ob-draft:ses_0")).toBe("keep on failure")
      expect(localStorage.getItem("ob-draft:ses_1")).toBeNull()
      expect(pill()?.textContent).toContain("1 échec")
      await click(".ob-thread-deletion button")
      expect(pill()).toBeNull()
      await act(async () => root?.render(null))
      await act(async () => root?.render(<Harness />))
      expect(pill()).toBeNull()
      expect(document.querySelectorAll(".ob-thread-row")).toHaveLength(1)
      expect(document.querySelector(".ob-thread-title")?.textContent).toBe(
        SESSIONS[0].title,
      )
    })

    test("polling picks up completion without a visibility or navigation event", async () => {
      const { requests, advance } = await mountWithJob()
      await requestSingle()
      await click(confirm)
      expect(pill()?.textContent).toContain("0/1")
      advance()
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 600))
      })
      expect(pill()).toBeNull()
      expect(requests).toHaveLength(1)
    })

    test("single deletion can be canceled and completion never resets another chat", async () => {
      const { requests, finish } = await mountWithJob()
      await click(".ob-thread-row-btn")
      const first = localStorage.getItem("ob-thread")
      assert(first)
      await requestSingle()
      await click(".ob-thread-delete-confirm button:first-of-type")
      expect(requests).toHaveLength(0)
      await requestSingle()
      await click(confirm)
      expect(requests).toEqual([[first]])
      expect(pill()?.textContent).toContain("0/1")
      expect(document.querySelector(".is-menu-open")).toBeNull()
      await click(".ob-thread-row-btn")
      const second = localStorage.getItem("ob-thread")
      assert(second && second !== first)
      await finish()
      expect(pill()).toBeNull()
      expect(localStorage.getItem("ob-thread")).toBe(second)
    })

    test("another delete joins the running queue and clears only the deleted active chat", async () => {
      const { requests, finish } = await mountWithJob()
      await requestSingle()
      await click(confirm)
      await click(".ob-thread-row-btn")
      await requestSingle()
      await click(confirm)
      expect(pill()?.textContent).toContain("0/2")
      expect(requests).toHaveLength(2)
      expect(requests[1]).not.toEqual(requests[0])
      await finish()
      expect(pill()?.textContent).toContain("1/2")
      await finish()
      expect(pill()).toBeNull()
      expect(localStorage.getItem("ob-thread")).toBeNull()
    })

    test("a fresh dashboard resumes progress without resubmitting and reconciles offline results", async () => {
      const { requests, advance } = await mountWithJob()
      localStorage.setItem("ob-draft:ses_0", "first")
      localStorage.setItem("ob-draft:ses_1", "second")
      await click('[aria-label="Sélectionner les conversations"]')
      await click('[aria-label="Tout sélectionner"]')
      await click('[aria-label="Supprimer la sélection"]')
      await click(confirm)
      await act(async () => root?.render(null))
      advance()
      await act(async () => root?.render(<Harness />))
      expect(pill()?.textContent).toContain("1/2")
      expect(localStorage.getItem("ob-draft:ses_0")).toBeNull()
      expect(localStorage.getItem("ob-draft:ses_1")).toBe("second")
      await act(async () => root?.render(null))
      advance()
      await act(async () => root?.render(<Harness />))
      expect(pill()).toBeNull()
      expect(localStorage.getItem("ob-draft:ses_1")).toBeNull()
      expect(requests).toEqual([["ses_0", "ses_1"]])
      expect(document.querySelector(".ob-thread-row")).toBeNull()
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
