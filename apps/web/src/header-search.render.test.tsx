import { afterEach, expect, test } from "bun:test"
import { act } from "react"
import { modelEvents } from "./model-events.fixture"
import { setupReactDom } from "./test-support/react-dom"

const { createRoot } = await setupReactDom()
const { AppHeader } = await import("./AppHeader")
const { takePendingProject } = await import("./open-project")
const originalFetch = globalThis.fetch
const sessions = "/api/opencode/session?passive=1"
const projects = "/api/projects"
let dispose: () => Promise<void>
afterEach(async () => {
  await dispose()
  globalThis.fetch = originalFetch
  history.replaceState(null, "", "/")
})

async function fixture() {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const events = modelEvents()
  const opened: string[] = []
  const calls: {
    path: string
    signal?: AbortSignal | null
    reply: (res: Response) => void
  }[] = []
  dispose = async () => {
    await act(async () => root.unmount())
    host.remove()
    events.restore()
  }
  globalThis.fetch = (async (input, options) => {
    const path = String(input)
    if (![sessions, projects, "/api/desktop"].includes(path))
      return Response.json({})
    const request = Promise.withResolvers<Response>()
    calls.push({ path, signal: options?.signal, reply: request.resolve })
    // Even a fetch that ignores abort must not install a late response.
    return request.promise
  }) as typeof fetch
  const render = (id: string, mobile = false) =>
    act(async () =>
      root.render(
        <AppHeader
          me={{ id, email: "test@example.org", role: "admin", language: "fr" }}
          pageContext="Chat"
          mobile={mobile}
          themeMode="dark"
          onToggleTheme={() => {}}
          onToggleNav={() => {}}
          appTabs={[]}
          onOpenThread={(id) => opened.push(id)}
          onNewThread={() => opened.push("new")}
          go={(path) => opened.push(path)}
          onLogout={() => {}}
        />,
      ),
    )
  const input = () => {
    const field = host.querySelector<HTMLInputElement>('input[role="combobox"]')
    if (!field) throw Error("missing search box")
    return field
  }
  const query = (value: string) =>
    act(async () => {
      const field = input()
      field.focus()
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(field, value)
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
  const key = (key: string) =>
    act(async () => {
      input().dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true }),
      )
    })
  const reply = (path: string, body: unknown, status = 200, index = -1) =>
    act(async () => {
      const call = calls.filter((call) => call.path === path).at(index)
      if (!call) throw Error(`missing request for ${path}`)
      call.reply(Response.json(body, { status }))
    })
  const titles = () =>
    [...host.querySelectorAll(".ob-search-row-title")].map(
      (node) => node.textContent,
    )
  await render("alice")
  expect(calls).toHaveLength(0)
  return { host, input, render, calls, reply, query, key, opened, titles }
}

test("password manager results protect both the row and keyboard selection", async () => {
  const f = await fixture()
  await f.query("bitwarden")
  expect(f.titles()).toEqual(["Gestionnaire de mots de passe"])
  expect(f.host.querySelector('[role="option"]')?.getAttribute("data-ob-ui-protected")).toBe("true")
  expect(f.input().getAttribute("data-ob-ui-protected")).toBe("true")
  await f.key("Enter")
  expect(f.opened).toEqual([])
})

test("projects load despite a stalled desktop, then selection sticks to the same project", async () => {
  const f = await fixture()
  await f.query("quartz")
  await f.reply(projects, {
    projects: [{ id: "proj", name: "Quartz project" }],
  })
  expect(f.titles()).toEqual(["Quartz project"])
  await f.key("ArrowDown")
  await f.reply(sessions, [{ id: "thread", title: "Quartz thread" }])
  expect(f.titles()).toEqual(["Quartz thread", "Quartz project"])
  await f.key("Enter")
  expect(f.opened).toEqual(["/projects"])
  expect(takePendingProject()).toBe("proj")
})

test("closing search aborts reads and a new opening ignores both old responses", async () => {
  const f = await fixture()
  await f.query("quartz")
  await f.key("Escape")
  await f.key("Escape")
  expect(f.calls.map((call) => call.signal?.aborted)).toEqual([true, true])
  await f.query("quartz")
  expect(f.calls).toHaveLength(4)
  await f.reply(sessions, [{ id: "live", title: "Quartz live" }])
  await f.reply(projects, { projects: [] })
  await f.reply(sessions, [{ id: "old", title: "Quartz old" }], 200, 0)
  await f.reply(
    projects,
    { projects: [{ id: "expired", name: "Quartz expired" }] },
    200,
    0,
  )
  expect(f.titles()).toEqual(["Quartz live"])
})

test("a closed list cannot navigate with Enter and Ctrl+K reopens an already focused field", async () => {
  const f = await fixture()
  await act(async () => f.input().focus())
  await f.key("Escape")
  await f.key("Enter")
  expect(f.opened).toEqual([])
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { ctrlKey: true, key: "k" }),
    )
  })
  expect(f.input().getAttribute("aria-expanded")).toBe("true")
})

test("switching accounts discards the query and all active source requests", async () => {
  const f = await fixture()
  await f.query("private query")
  await f.render("bob")
  expect(f.input().value).toBe("")
  expect(f.calls.map((call) => call.signal?.aborted)).toEqual([true, true])
  expect(f.titles()).toEqual([])
})

test("a later opening starts without cached titles, projects or management grants", async () => {
  const f = await fixture()
  await f.query("quartz")
  await f.reply(sessions, [{ id: "thread", title: "Quartz thread" }])
  await f.reply(projects, {
    projects: [{ id: "p", name: "Quartz project", path: "private" }],
    canCreateShared: true,
  })
  expect(f.titles()).toEqual(["Quartz thread", "Quartz project"])
  await f.key("Escape")
  await f.key("Escape")
  await f.query("quartz")
  expect(f.titles()).toEqual([])
  await f.query("openviking")
  expect(f.titles()).toEqual([])
  await f.reply(sessions, {}, 401)
  await f.reply(projects, {}, 403)
  await f.query("quartz")
  expect(f.titles()).toEqual([])
})

test("search filters hidden and malformed rows and does not wake a desktop on open", async () => {
  const f = await fixture()
  await f.query("quartz")
  await f.reply(sessions, [
    null,
    { id: "x", title: 123 },
    { id: "t", title: "Quartz visible" },
    { id: "a", title: "worker: Quartz" },
    { id: "b", title: "cron-run: Quartz" },
    { id: "c", title: "Quartz hidden", parentID: "t" },
  ])
  await f.reply(projects, { projects: [{ id: "p", name: "Quartz project" }] })
  expect(f.titles()).toEqual(["Quartz visible", "Quartz project"])
  expect(f.calls.map((call) => call.path).sort()).toEqual(
    [sessions, projects].sort(),
  )
  await f.key("Enter")
  expect(f.opened).toEqual(["t"])
})

test("a session denial clears the other source and closes the palette", async () => {
  const f = await fixture()
  await f.query("quartz")
  await f.reply(projects, { projects: [{ id: "p", name: "Quartz available" }] })
  expect(f.titles()).toEqual(["Quartz available"])
  await f.reply(sessions, { error: "unauthorized" }, 401)
  expect(f.titles()).toEqual([])
  expect(f.input().value).toBe("")
  expect(f.input().getAttribute("aria-expanded")).toBe("false")
})

test("Enter while composing a search term never opens a result", async () => {
  const f = await fixture()
  await f.query("quartz")
  await f.reply(sessions, [{ id: "thread", title: "Quartz thread" }])
  await act(async () => {
    f.input().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
      }),
    )
  })
  expect(f.opened).toEqual([])
  await f.key("Enter")
  expect(f.opened).toEqual(["thread"])
})

test("mobile can retry just the failed source, and close during a shared wake", async () => {
  const f = await fixture()
  await f.render("alice", true)
  const click = (selector: string) =>
    act(async () => {
      const button = f.host.querySelector<HTMLButtonElement>(selector)
      if (!button) throw Error(`missing ${selector}`)
      button.click()
    })
  await click('button[aria-label="Recherche"]')
  await f.query("quartz")
  await f.reply(sessions, { error: "offline" }, 502)
  await f.reply(projects, { projects: [{ id: "p", name: "Quartz available" }] })
  expect(f.titles()).toEqual(["Quartz available"])
  await click('[role="listbox"] button:not([role=option])')
  expect(f.calls.map((call) => call.path)).toEqual([
    sessions,
    projects,
    sessions,
  ])
  await f.reply(sessions, { error: "desktop_asleep" }, 503)
  await click('[role="listbox"] button:not([role=option])')
  await click('button[aria-label="Fermer la recherche"]')
  await f.reply("/api/desktop", { phase: "running" })
  expect(f.calls.map((call) => call.path)).toEqual([
    sessions,
    projects,
    sessions,
    "/api/desktop",
  ])
  expect(f.host.querySelector('[role="dialog"]')).toBeNull()
})

for (const status of [401, 403]) {
  test(`a ${status} while waking drops the selected project before Enter`, async () => {
    const f = await fixture()
    await f.query("quartz")
    await f.reply(projects, { projects: [{ id: "p", name: "Quartz project" }] })
    await f.reply(sessions, { error: "desktop_asleep" }, 503)
    await f.key("ArrowDown")
    const button = f.host.querySelector<HTMLButtonElement>(
      '[role="listbox"] button:not([role=option])',
    )
    if (!button) throw Error("missing wake action")
    await act(async () => button.click())
    await f.reply("/api/desktop", { error: "denied" }, status)
    await f.key("Enter")
    expect(f.opened).toEqual([])
    expect(f.titles()).toEqual([])
    expect(f.input().getAttribute("aria-expanded")).toBe("false")
    expect(f.calls.map((call) => call.path)).toEqual([
      sessions,
      projects,
      "/api/desktop",
    ])
  })
}
