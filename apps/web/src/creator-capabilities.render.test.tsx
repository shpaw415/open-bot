import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { CreatorCapabilities } from "./CreatorCapabilities"
import { DashboardTextProvider } from "./dashboard-language"
import type { EventStream } from "./hooks"

const local = !GlobalRegistrator.isRegistered
if (local) GlobalRegistrator.register({ url: "https://dashboard.test" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(() => {
  if (local) GlobalRegistrator.unregister()
})
const stock = { id: "id-stock", slug: "stock", expires: Date.now() + 120000 }
const planner = { ...stock, id: "id-planner", slug: "planner" }

async function setup() {
  const listeners = new Set<Parameters<EventStream["subscribe"]>[0]>()
  const subscribe: EventStream["subscribe"] = (fn) => {
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  }
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  const save = globalThis.fetch
  const requests: string[] = []
  const state = {
    links: [stock],
    edit: false,
    partial: false,
    proof: "token",
    revision: "first",
    removed: false,
    code: 200,
    granted: true,
    installed: undefined as Promise<Response> | undefined,
    view: undefined as Promise<Response> | undefined,
  }
  function response(plugin = "stock") {
    const access = state.edit ? { "projects.edit": 1 } : { "projects.read": 1 }
    return Response.json({
      proof: state.proof,
      snapshot: "abc",
      checked: Date.now(),
      facts: {
        plugin,
        access,
        effects: { agentTools: 1 },
        revisions: { agentTools: state.revision },
        features: { database: 1 },
        incoming:
          state.partial || state.removed
            ? []
            : [
                {
                  intent: "data.import",
                  accepts: [{ format: "text/csv" }],
                  produces: [],
                },
              ],
        outgoing: state.partial ? [] : ["data.edit"],
        partial: state.partial,
      },
    })
  }
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const q = new URL(path, window.location.href).searchParams
    expect(init.cache).toBe("no-store")
    requests.push(path)
    if (q.has("installed"))
      return (
        state.installed ??
        Response.json({
          installed: {
            plugin: q.get("installed"),
            enabled: true,
            frame: "frame",
            version: "1.0.0",
            install: "instance",
            providers: [{ name: "pricing", active: state.granted }],
            services: [],
          },
        })
      )
    if (!q.has("draft")) return Response.json({ drafts: state.links })
    if (state.code !== 200) return new Response("", { status: state.code })
    return (
      state.view ??
      response(q.get("draft") === "id-stock" ? "stock" : "planner")
    )
  }) as unknown as typeof fetch
  const render = async (base = "en", live = true) => {
    await act(async () =>
      root.render(
        <DashboardTextProvider base={base} pack={null}>
          <CreatorCapabilities
            account="me"
            session="ses_current"
            subscribe={subscribe}
            reconnects={0}
            live={live}
            desktop={false}
          />
        </DashboardTextProvider>,
      ),
    )
  }
  async function emit(type: string, properties: object = {}) {
    await act(async () => {
      for (const fn of listeners) fn({ type, properties })
    })
  }
  await render()
  return {
    el,
    render,
    emit,
    state,
    requests,
    response,
    click: () =>
      act(async () => {
        el.querySelector<HTMLButtonElement>(".ob-cap-trigger")?.click()
      }),
    cleanup: async () => {
      await act(async () => root.unmount())
      el.remove()
      globalThis.fetch = save
    },
  }
}

test("one click before install, update same-count access, suppress stale claims and recover in French", async () => {
  const f = await setup()
  try {
    expect(f.el.textContent).toContain("1 intent found · 1 permission")
    await f.click()
    expect(
      f.el.querySelector('[role="dialog"][data-ob-ui-protected="true"]'),
    ).toBeTruthy()
    expect(f.el.textContent).toContain("data.import")
    expect(f.el.textContent).toContain("text/csv")
    expect(f.el.textContent).toContain("Asks other apps to")
    expect(f.el.textContent).toContain("List personal projects")
    f.state.edit = true
    const length = f.requests.length
    await f.emit("session.idle", { sessionID: "ses_elsewhere" })
    expect(f.requests.length).toBe(length)
    await f.emit("session.idle", { sessionID: "ses_current" })
    expect(f.el.textContent).toContain("Access changed")
    expect(f.el.textContent).toContain("AddedRename personal projects")
    expect(f.el.textContent).toContain("RemovedList personal projects")
    f.state.code = 422
    await f.emit("session.idle", { sessionID: "ses_current" })
    expect(f.el.textContent).toContain("Incomplete draft")
    expect(f.el.textContent).toContain("Last read")
    expect(f.el.textContent).not.toContain("Removed")
    expect(f.el.textContent).not.toContain("Active")
    f.state.code = 200
    await f.render("fr")
    await f.emit("session.idle", { sessionID: "ses_current" })
    expect(f.el.textContent).toContain("Renommer les projets personnels")
    expect(f.el.textContent).toContain("Accès modifié")
    f.state.code = 410
    await f.emit("session.idle", { sessionID: "ses_current" })
    expect(f.el.textContent).not.toContain("Renommer")
  } finally {
    await f.cleanup()
  }
})

test("controller key rotation preserves visible comparisons and rebases only opaque revisions", async () => {
  const f = await setup()
  try {
    await f.click()
    await f.render("en", false)
    f.state.proof = "second-controller"
    f.state.revision = "same-tools-new-key"
    await f.render("en", true)
    expect(f.el.textContent).not.toContain("Access changed")
    f.state.revision = "different-tools-same-key"
    await f.emit("session.idle", { sessionID: "ses_current" })
    expect(f.el.textContent).toContain("Access changed")
    expect(f.el.textContent).toContain("ChangedChange agent tool access")
    await f.render("en", false)
    f.state.proof = "third-controller"
    f.state.revision = "new-key"
    f.state.edit = true
    await f.render("en", true)
    expect(f.el.textContent).toContain("AddedRename personal projects")
    expect(f.el.textContent).not.toContain("ChangedChange agent tool access")
  } finally {
    await f.cleanup()
  }
})

test("malformed source retains the last complete scan through close and recovery, with current access", async () => {
  const f = await setup()
  try {
    await f.click()
    f.state.partial = true
    f.state.edit = true
    await f.emit("session.idle", { sessionID: "ses_current" })
    expect(f.el.textContent).toContain("Partial results")
    expect(f.el.textContent).toContain("Rename personal projects")
    const history = () => f.el.querySelector(".ob-cap-history")
    expect(history()?.textContent).toMatch(/Last complete intent scan · \d/)
    expect(history()?.textContent).toContain("text/csv")
    expect(history()?.textContent).toContain("Asks other apps to")
    expect(f.el.textContent).not.toContain("Receives · Import")
    await act(async () => {
      f.el
        .querySelector<HTMLButtonElement>(".ob-cap-action:last-child")
        ?.click()
    })
    expect(f.el.querySelector('[role="dialog"]')).toBeNull()
    await f.click()
    expect(history()?.textContent).toContain("data.import")
    f.state.partial = false
    f.state.removed = true
    await f.emit("session.idle", { sessionID: "ses_current" })
    expect(history()).toBeNull()
    expect(f.el.textContent).toContain("RemovedReceives · Import")
    expect(f.el.textContent).not.toContain("Access changed")
  } finally {
    await f.cleanup()
  }
})

test("new links keep the selection, late responses cannot replace another draft, unlinked chats do not scan", async () => {
  const f = await setup()
  try {
    await f.click()
    f.state.links = [planner, stock]
    await f.emit("plugin.creator.changed", { session: "ses_current" })
    const select = f.el.querySelector("select")
    if (!select) throw Error("Missing draft selector")
    expect(select.value).toBe(stock.id)
    let resolve!: (r: Response) => void
    f.state.view = new Promise<Response>((r) => {
      resolve = r
    })
    await f.emit("session.idle", { sessionID: "ses_current" })
    f.state.view = undefined
    await act(async () => {
      select.value = planner.id
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await act(async () => resolve(f.response()))
    expect(f.el.querySelector("h2")?.textContent).toContain("planner")
    f.state.links = []
    await f.emit("plugin.creator.changed", { session: "ses_current" })
    expect(f.el.textContent).toBe("")
    const done = f.requests.length
    await f.emit("session.idle", { sessionID: "ses_current" })
    expect(f.requests.length).toBe(done)
  } finally {
    await f.cleanup()
  }
})

test("revocation and disconnect clear installed evidence before a late response, without rescanning", async () => {
  const f = await setup()
  try {
    await f.click()
    expect(f.el.textContent).toContain("Active")
    const scans = () =>
      f.requests.filter((p) => !p.includes("installed=")).length
    const n = scans()
    let resolve!: (r: Response) => void
    f.state.installed = new Promise<Response>((r) => {
      resolve = r
    })
    await f.emit("plugin.grants.changed")
    expect(f.el.textContent).toContain("Authorizations unknown")
    f.state.installed = undefined
    f.state.granted = false
    await f.emit("plugins.changed")
    await act(async () => resolve(Response.json({ installed: null })))
    expect(f.el.textContent).toContain("Inactive")
    expect(scans()).toBe(n)
    await f.render("en", false)
    expect(f.el.textContent).not.toContain("Inactive")
    await f.render("en", true)
    expect(f.el.textContent).toContain("Inactive")
    f.state.installed = Promise.resolve(new Response(null, { status: 403 }))
    await f.emit("plugin.grants.changed")
    expect(f.el.textContent).not.toContain("List personal projects")
    expect(f.el.textContent).toContain("Link unavailable")
  } finally {
    await f.cleanup()
  }
})
