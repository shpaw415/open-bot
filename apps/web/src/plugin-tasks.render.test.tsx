import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import type { Root } from "react-dom/client"
import { Processes } from "./Processes"

const ownDom = !GlobalRegistrator.isRegistered
if (ownDom) GlobalRegistrator.register({ url: "http://localhost/" })
const { createRoot } = await import("react-dom/client")
const original = { fetch, WebSocket, confirm: window.confirm }
let host: HTMLDivElement
let root: Root
let calls: string[]
let desktop: string
let failed: boolean
const app = { pluginId: "demo", name: "Demo", enabled: true, running: true, starting: false, alwaysOn: true, tabs: [] }
const page = "/api/plugins/installed/demo/page"
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, WebSocket: class { close() {} } })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  calls = []
  desktop = "sleeping"
  failed = false
  window.confirm = () => false
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    calls.push(`${init?.method ?? "GET"} ${path}`)
    if (path === "/api/pages") return Response.json({ desktop, pages: [app,
      { ...app, pluginId: "off", name: "Off", enabled: false },
      { ...app, pluginId: "boot", name: "Boot", starting: true, alwaysOn: false },
    ] })
    if (path === "/api/desktop") return Response.json({ phase: desktop })
    if (path === "/api/processes?passive=1") return desktop === "running" ? Response.json({ processes: [] }) : Response.json({ error: "sleeping" }, { status: 503 })
    if (path === page) return Response.json({ ...app, desktop, pid: 89, port: 4741 })
    if (path === `${page}/restart`) {
      if (failed) return Response.json({ error: "spawn failed" }, { status: 502 })
      desktop = "running"
      return Response.json({ ok: true })
    }
    throw new Error(path)
  }) as typeof fetch
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  globalThis.fetch = original.fetch
  globalThis.WebSocket = original.WebSocket
  window.confirm = original.confirm
})
afterAll(async () => { if (ownDom) await GlobalRegistrator.unregister() })

function button(name: string) {
  const found = Array.from(host.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)
  if (!found) throw new Error(`Missing ${name}`)
  return found
}
const click = (name: string) => act(async () => button(name).click())

test("mount, refresh, history and cancelled restart stay passive while asleep", async () => {
  await act(async () => root.render(<Processes />))
  expect(host.textContent).toContain("Bureau en veille")
  expect(host.textContent).toContain("Toujours actif")
  expect(button("Redémarrer Off").disabled).toBe(true)
  await click("Redémarrer Demo")
  await click("Historique")
  await click("Actualiser")
  expect(new Set(calls)).toEqual(new Set(["GET /api/pages", "GET /api/processes?passive=1", "GET /api/desktop"]))
})

test("confirmed restart refreshes lifecycle, details are lazy, failed POST is not replayed", async () => {
  await act(async () => root.render(<Processes />))
  window.confirm = () => true
  await click("Redémarrer Demo")
  expect(host.textContent).toContain("En service")
  expect(button("Redémarrer Boot").disabled).toBe(true)
  expect(calls).not.toContain(`GET ${page}`)
  await click("Détails de Demo")
  expect(host.textContent).toContain("PID déclaré : 89 · Port : 4741")
  expect(host.textContent).toContain("non mesurés")
  failed = true
  await click("Redémarrer Demo")
  expect(host.textContent).toContain("spawn failed")
  expect(calls.filter((call) => call.startsWith("POST"))).toEqual(Array(2).fill(`POST ${page}/restart`))
})
