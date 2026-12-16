import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import type { Root } from "react-dom/client"
import { AppHeader } from "./AppHeader"
import { CronView } from "./CronView"
import { Personalities } from "./Personalities"
import { SandboxProfiles } from "./SandboxProfiles"

const ownDom = !GlobalRegistrator.isRegistered
if (ownDom) GlobalRegistrator.register({ url: "http://localhost/" })
const { createRoot } = await import("react-dom/client")
const socket = globalThis.WebSocket
afterAll(async () => {
  if (ownDom) await GlobalRegistrator.unregister()
})

const me = {
  id: "wake-test", email: "test@example.org", role: "user", language: "fr",
} as const
const wake = "Démarrer l’environnement"
const real = globalThis.fetch
let root: Root
let host: HTMLDivElement
let calls: string[]
let running: boolean
let failStart: boolean
let failRead: boolean

beforeEach(() => {
  globalThis.WebSocket = class { close() {} } as unknown as typeof WebSocket
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  calls = []
  running = failStart = failRead = false
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    calls.push(path)
    const failed = () => Response.json({ error: "offline" }, { status: 502 })
    switch (path) {
      case "/api/desktop/start":
        if (failStart) return failed()
        running = true
        return Response.json({ phase: "running" })
      case "/api/desktop":
        return Response.json({ phase: running ? "running" : "sleeping" })
      case "/api/opencode/session?passive=1":
        return running ? Response.json([{ id: "s", title: "Recovered thread" }])
          : Response.json({ error: "desktop_asleep" }, { status: 503 })
      case "/api/personas/skill-catalog":
        if (failRead) return failed()
        return Response.json(running ? { skills: [{ name: "live-skill" }] } : { live: false })
      case "/api/cron":
        return Response.json([{
          id: "job", name: "Example", kind: "every", everySeconds: 3600,
          enabled: true, message: "Run", providerId: "saved", modelId: "old",
          createdAt: Date.now(), nextRunAt: Date.now() + 3600000, runKind: "prompt",
        }])
      case "/api/models":
        return failRead ? failed() : Response.json({ models: [{ providerID: "other", modelID: "new" }] })
      default:
        return Response.json({ profiles: [], personas: [], projects: [] })
    }
  }) as typeof fetch
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  globalThis.fetch = real
  globalThis.WebSocket = socket
  history.replaceState(null, "", "/")
})

async function click(text: string) {
  const button = [...document.querySelectorAll("button")].find((el) => el.textContent?.includes(text))
  if (!button) throw new Error(`Missing button: ${text}: ${document.body.textContent?.slice(0,400)}`)
  await act(async () => button.click())
}

test("search retries a failed wake before reloading passive sessions", async () => {
  const noop = () => {}
  await act(async () => root.render(<AppHeader me={me} mobile={false} pageContext="Chat"
    themeMode="dark" onToggleTheme={noop} onToggleNav={noop} appTabs={[]}
    onOpenThread={noop} onNewThread={noop} go={noop} onLogout={noop} />))
  await act(async () => host.querySelector("input")?.focus())
  expect(calls).not.toContain("/api/desktop/start")
  failStart = true
  await click(wake)
  expect(document.body.textContent).toContain("Impossible de démarrer")
  expect(calls.filter((path) => path.includes("passive"))).toHaveLength(1)
  failStart = false
  await click("Réessayer")
  expect(calls.filter((path) => path.includes("passive"))).toHaveLength(2)
  expect(document.body.textContent).not.toContain("Impossible de démarrer")
})

test("cron loads models only for the editor and retains a missing saved choice", async () => {
  await act(async () => root.render(<CronView me={me} />))
  expect(calls).not.toContain("/api/desktop")
  await click("Modifier")
  if (!document.body.textContent?.includes(wake)) await click("Options avancées")
  expect(calls).not.toContain("/api/models")
  failRead = true
  await click(wake)
  const selected = () => [...document.querySelectorAll("input")].some((el) => el.value === "saved/old")
  expect(selected()).toBe(true)
  failRead = false
  await click("Réessayer")
  expect(calls.filter((path) => path === "/api/models")).toHaveLength(2)
  expect(selected()).toBe(true)
})

for (const [label, Editor] of [["Add personality", Personalities], ["Nouveau profil", SandboxProfiles]] as const) {
  test(`${label}: manual scope survives an unavailable catalog and retry`, async () => {
    await act(async () => root.render(<Editor />))
    expect(calls).not.toContain("/api/personas/skill-catalog")
    await click(label)
    const manual = () => document.querySelector<HTMLInputElement>('input[placeholder="research"]')
    const field = manual()
    if (!field) throw new Error("Missing manual entry")
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "draft-skill")
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
    failRead = true
    await click(wake)
    expect(manual()?.value).toBe("draft-skill")
    expect(document.querySelector('input[placeholder="stock"]')).not.toBeNull()
    failRead = false
    await click("Réessayer")
    expect(document.body.textContent).toContain("live-skill")
    expect(manual()?.value).toBe("draft-skill")
  })
}
