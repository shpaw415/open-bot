import { afterEach, beforeEach, expect, test } from "bun:test"
import { act } from "react"
import type { Root } from "react-dom/client"
import type { Me } from "./api"
import { PaneNavContext } from "./back-nav"
import { ConversationsProvider } from "./conversations"
import {
  emptyNotifyPolicy,
  loadNotifyPolicy,
  type NotifyPolicy,
  resetNotifyPolicyStore,
} from "./notify-policy"
import { PluginsProvider } from "./plugin-ui"
import { setupReactDom } from "./test-support/react-dom"
import { Workspace } from "./Workspace"

/**
 * A conversation's ⋯ menu is the second place its notification rule is set
 * (Config → Notifications is the first): the menu states the rule, offers the
 * three states, and each choice writes exactly that conversation's rule.
 */

const reactDomPromise = setupReactDom()

const ME: Me = {
  id: "u-thread-notify",
  email: "tester@localhost",
  role: "user",
  desktop: "running",
  language: "fr",
  model: { providerID: "openai", modelID: "gpt-5", thinkingEffort: "" },
} as Me

const realWebSocket = globalThis.WebSocket
const realFetch = globalThis.fetch
const realMatchMedia = globalThis.matchMedia

let policy: NotifyPolicy
let puts: unknown[]

function installFakes() {
  policy = emptyNotifyPolicy()
  puts = []
  globalThis.WebSocket = class {
    static OPEN = 1
    static CONNECTING = 0
    static CLOSED = 3
    readyState = 1
    bufferedAmount = 0
    onopen: (() => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onclose: (() => void) | null = null
    onerror: (() => void) | null = null
    send() {}
    close() {
      this.readyState = 3
    }
  } as unknown as typeof WebSocket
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
    if (path === "/api/notifications/policy") {
      if (method === "GET") return okJson(policy)
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {}
      puts.push(body)
      for (const [id, rule] of Object.entries(body.threads ?? {})) {
        const threads = { ...policy.threads }
        if (rule === null) delete threads[id]
        else threads[id] = rule as "allow" | "mute"
        policy = { ...policy, threads }
      }
      return okJson(policy)
    }
    if (path === "/api/desktop") return okJson({ phase: "running" })
    if (path === "/api/opencode/session" && method === "GET")
      return okJson([
        {
          id: "ses_existing_1",
          title: "Ancienne conversation",
          time: { created: 1_700_000_000_000, updated: 1_700_000_000_000 },
        },
      ])
    if (path === "/api/opencode/session/status") return okJson({})
    if (path === "/api/personas")
      return okJson({
        personas: [
          {
            id: "assistant",
            name: "Assistant",
            instruction: "",
            builtin: true,
          },
        ],
      })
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
    if (path.includes("/message"))
      return okJson({ messages: [], hasMore: false, total: 0 })
    if (path.includes("/queue")) return okJson({ items: [] })
    return okJson({})
  }) as typeof fetch
}

async function settle(ms = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

/** The clickable item of a menu, by its primary text, wherever it portaled. */
function menuItem(primary: string): HTMLElement {
  const found = Array.from(
    document.body.querySelectorAll<HTMLElement>(
      '[role="button"], button, li, div',
    ),
  ).find(
    (element) =>
      element.textContent?.trim().startsWith(primary) &&
      !element.querySelector('[role="button"], button, li'),
  )
  if (!found) throw new Error(`no menu item "${primary}"`)
  return found
}

let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(async () => {
  localStorage.clear()
  resetNotifyPolicyStore()
  installFakes()
  await loadNotifyPolicy(ME.id)
})

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount())
    root = null
  }
  container?.remove()
  container = null
  globalThis.WebSocket = realWebSocket
  globalThis.fetch = realFetch
  ;(globalThis as unknown as { matchMedia: unknown }).matchMedia =
    realMatchMedia
  resetNotifyPolicyStore()
})

test("a conversation's ⋯ menu states its notification rule and each choice writes it", async () => {
  const { createRoot } = await reactDomPromise
  container = document.createElement("div")
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container!)
    root.render(
      <PaneNavContext.Provider
        value={{
          pathname: "/chat",
          search: "",
          active: true,
          pushSearch: () => true,
          backOr: () => {},
        }}
      >
        <ConversationsProvider identity={ME.id}>
          <PluginsProvider active={false} identity={ME.id}>
            <Workspace
              me={ME}
              tab="chat"
              onTab={() => {}}
              blankChatRef={{ current: true }}
            />
          </PluginsProvider>
        </ConversationsProvider>
      </PaneNavContext.Provider>,
    )
  })
  await settle(120)

  const actions = () =>
    container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Actions pour Ancienne conversation"]',
    )
  expect(actions()).not.toBeNull()
  const openActions = async () => {
    await act(async () => {
      actions()?.click()
    })
    await settle(10)
  }
  // No rule yet: the entry says the type rules apply.
  await openActions()
  expect(menuItem("Notifications natives…").textContent).toContain(
    "Suivent les règles par type",
  )
  await act(async () => {
    menuItem("Notifications natives…").click()
  })
  await settle(10)
  expect(menuItem("Comme les règles par type")).toBeTruthy()
  expect(menuItem("Toujours notifier")).toBeTruthy()
  expect(menuItem("Ne jamais notifier")).toBeTruthy()

  await act(async () => {
    menuItem("Ne jamais notifier").click()
  })
  await settle(20)
  expect(puts).toEqual([{ threads: { ses_existing_1: "mute" } }])
  expect(policy.threads).toEqual({ ses_existing_1: "mute" })

  // The entry states the new rule.
  await openActions()
  expect(menuItem("Notifications natives…").textContent).toContain(
    "Coupées pour cette conversation",
  )
  // Back to the type rules: the rule is removed, not set to a third value.
  await act(async () => {
    menuItem("Notifications natives…").click()
  })
  await settle(10)
  await act(async () => {
    menuItem("Comme les règles par type").click()
  })
  await settle(20)
  expect(puts[1]).toEqual({ threads: { ses_existing_1: null } })
  expect(policy.threads).toEqual({})
})
