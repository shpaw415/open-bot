import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import type { Root } from "react-dom/client"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
const { createRoot } = await import("react-dom/client")
mock.module("./companion-session", () => ({ startCompanion() {} }))
const session = await import("./companion-session")
const { Companion } = await import("./Companion")
const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previous = globals.IS_REACT_ACT_ENVIRONMENT
const original = globalThis.fetch
const offer = {
  available: true,
  billing: "payg",
  creditsPerMinute: 3,
  maxDurationSeconds: 300,
  personality: "Laya",
  language: "en",
  voice: "Ara",
}
const controls = { stop: mock(), mute: mock(), interrupt: mock() }
const start = mock((_options: Parameters<typeof session.startCompanion>[0]) => controls)
const openThread = mock((_id: string) => {})
let root: Root, host: HTMLDivElement
const render = (thread = "first", account = "fixture", fr = false) =>
  act(() => root.render(<Companion account={account} fr={fr} thread={thread} onOpenThread={openThread}/>))
const open = (detail: object = {}) => act(async () => {
  window.dispatchEvent(new CustomEvent("ob-companion-open", { detail }))
})
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>(".ob-companion button")]
  .find(b => (b.getAttribute("aria-label") || b.textContent) === name)!
// happy-dom doesn't implement trusted user input. Model the browser's flag only in this fixture.
const click = (name: string) => act(() => {
  const event = new MouseEvent("click", { bubbles: true })
  Object.defineProperty(event, "isTrusted", { value: true })
  button(name).dispatchEvent(event)
})
const checkboxes = () => [...document.querySelectorAll<HTMLInputElement>(".ob-companion input[type=checkbox]")]
const respond = (data: object) => { globalThis.fetch = (async () => Response.json(data)) as unknown as typeof fetch }

beforeEach(async () => {
  globals.IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  respond(offer)
  for (const fn of [start, openThread, ...Object.values(controls)]) fn.mockClear()
  spyOn(session, "startCompanion").mockImplementation(start)
  await render()
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  localStorage.removeItem("ob-companion-launcher:fixture")
  globals.IS_REACT_ACT_ENVIRONMENT = previous
  globalThis.fetch = original
  mock.restore()
})
afterAll(async () => { if (own) await GlobalRegistrator.unregister() })

test("plugin calls isolate tools and threads, keep timer outside button, and only forward safe state events", async () => {
  const resolve = mock(), reject = mock(), emit = mock(), busy = mock(), leave = mock()
  window.addEventListener("ob-companion-leave-demo", leave, { once: true })
  await open({ pluginId: "notes", instructions: "<iframe>", maxDurationSeconds: 90, resolve, reject, emit,
    threadId: "other", tools: true, share: true, autoStart: true })
  expect(document.querySelector("dialog[open]")?.textContent).toContain("notes")
  expect(document.body.textContent).toContain("xAI")
  expect(document.body.textContent).toContain("6 credits max")
  expect(document.querySelector("dialog iframe")).toBeNull()
  // Plugin call ONLY shows the transcript-sharing checkbox — never thread read or tools.
  expect(checkboxes().map(box => box.checked)).toEqual([false])
  await open({ reject: busy })
  expect(busy).toHaveBeenCalledTimes(1)
  await act(() => button("Start live call").click())
  expect(start).not.toHaveBeenCalled()
  expect(leave).not.toHaveBeenCalled()
  await click("Start live call")
  expect(leave).toHaveBeenCalledTimes(1)
  expect(start).toHaveBeenCalledTimes(1)
  const options = start.mock.calls[0][0]
  expect(options).toMatchObject({ tools: false, pluginId: "notes", maxDurationSeconds: 90, instructions: "<iframe>" })
  expect(options.threadId).toBeUndefined()
  expect(await options.confirm("write", "secret")).toBe(false)
  expect(resolve).not.toHaveBeenCalled()
  // Accessibility: timer is never nested inside a button.
  expect(document.querySelector("button [role=timer]")).toBeNull()
  expect(document.querySelector(".cp-dock [role=timer]")).not.toBeNull()
  await act(() => {
    options.emit("ready")
    options.emit("ready")
    options.emit("speaking", "secret")
    options.emit("task", { taskId: "private", status: "done", text: "secret" })
    options.emit("audioLevel", 0.5)
    options.emit("transcript", { role: "assistant", text: "private answer" })
    options.emit("newEvent", "secret")
  })
  expect(resolve).toHaveBeenCalledTimes(1)
  expect(emit.mock.calls).toEqual([["ready"], ["speaking"]])
  await click("Transcript")
  expect(document.querySelector('[role="log"]')?.textContent).toContain("Laya")
  expect(document.querySelector('[role="log"]')?.textContent).toContain("private answer")
  await click("Interrupt")
  await click("Minimize call")
  await click("Mute")
  resolve.mock.calls[0][0].mute(false)
  expect(controls.mute.mock.calls).toEqual([[true]])
  expect(controls.interrupt).toHaveBeenCalledTimes(1)
  await click("Hang up")
  options.emit("listening")
  expect(controls.stop).toHaveBeenCalledTimes(1)
  expect(emit.mock.calls.at(-1)).toEqual(["ended"])
  expect(reject).not.toHaveBeenCalled()
})

test("French host opt-ins pin thread, queue concurrent confirmations, auto-compact on tour start and link waiting tasks", async () => {
  await render("pinned", "fixture", true)
  const abort = new AbortController()
  await open({ signal: abort.signal, maxDurationSeconds: 1200 })
  expect(document.body.textContent).toContain("15 crédits max.")
  expect(checkboxes().map(box => box.checked)).toEqual([false, false])
  await act(() => { for (const box of checkboxes()) box.click() })
  await render("different", "fixture", true)
  await click("Démarrer l’appel")
  const options = start.mock.calls[0][0]
  expect(options).toMatchObject({ threadId: "pinned", tools: true, maxDurationSeconds: 300 })

  let first!: Promise<boolean>
  let second!: Promise<boolean>
  await act(() => {
    options.emit("ready")
    options.emit("task", { taskId: "t1", threadId: "ses_wait", status: "waiting", text: "En attente" })
    first = options.confirm("Tâche 1", "Ajouter une note")
    second = options.confirm("Tâche 2", "Supprimer")
  })
  // Waiting task offers direct jump-to-thread link.
  expect(button("Ouvrir le fil")).toBeDefined()
  await click("Ouvrir le fil")
  expect(openThread).toHaveBeenCalledWith("ses_wait")

  // Concurrent confirmations resolve sequentially (FIFO) and reset focus onto Deny on #2.
  expect(document.querySelector("dialog")?.textContent).toContain("Ajouter une note")
  button("Autoriser une fois").focus()
  await click("Autoriser une fois")
  expect(await first).toBe(true)
  expect(document.querySelector("dialog")?.textContent).toContain("Supprimer")
  expect(document.activeElement).not.toBe(button("Autoriser une fois"))
  await act(() => abort.abort())
  expect(await second).toBe(false)
  expect(controls.stop).toHaveBeenCalledTimes(1)
  expect(document.querySelector(".cp-dock")).toBeNull()

  // Mid-call tour.started automatically compacts the Dock, AND manual expand still works while the tour card is mounted.
  await open()
  await click("Démarrer l’appel")
  expect(document.querySelector(".cp-dock")?.getAttribute("data-compact")).toBe("false")
  const tourHost = document.createElement("div")
  tourHost.className = "ob-tour"
  const tourCard = document.createElement("div")
  tourCard.className = "tour-card"
  tourHost.append(tourCard)
  document.body.append(tourHost)
  try {
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ob-companion-tour", { detail: { type: "tour.started" } }))
      await Promise.resolve()
    })
    expect(document.querySelector(".cp-dock")?.getAttribute("data-compact")).toBe("true")
    await click("Agrandir l’appel")
    await act(async () => { await Promise.resolve() })
    expect(document.querySelector(".cp-dock")?.getAttribute("data-compact")).toBe("false")
  } finally {
    tourHost.remove()
  }

  // Realtime errors localize into French and offer Retry.
  await act(() => {
    start.mock.calls[1][0].emit("error", "Voice setup timed out.")
  })
  expect(document.querySelector("[role=alert]")?.textContent).toContain("Délai de connexion vocale dépassé")
  expect(button("Réessayer")).toBeDefined()
})

test("plugin transcript opt-in shares only finalized lines without leaking private fields", async () => {
  const emit = mock(), resolve = mock()
  await open({ pluginId: "notes", emit, resolve })
  await act(() => checkboxes()[0].click())
  await click("Start live call")
  const options = start.mock.calls[0][0]
  await act(() => {
    options.emit("ready")
    options.emit("transcript", { role: "user", text: "Bonjour", threadId: "private" })
  })
  expect(emit.mock.calls.at(-1)).toEqual(["transcript", { role: "user", text: "Bonjour" }])
})

test("unavailable fallback survives bridge rejection and opens the recording without live voice", async () => {
  const controller = new AbortController(), reject = mock(() => controller.abort()), demo = mock()
  respond({ available: false, reason: "insufficient_credits" })
  window.addEventListener("ob-tour", demo, { once: true })
  await open({ pluginId: "notes", signal: controller.signal, reject })
  expect(reject).toHaveBeenCalledTimes(1)
  expect(button("Start live call")).toBeUndefined()
  await click("Recorded demo")
  expect(demo.mock.calls[0][0].detail.id).toBe("openbot.floating-voice")
  expect(start).not.toHaveBeenCalled()
})

test("shortcut is account-local and never remembers consent; account change stops a connecting call", async () => {
  const reject = mock(), resolve = mock()
  respond({ ...offer, billing: "subscription" })
  await open({ reject })
  expect(document.body.textContent).toContain("Included in your subscription")
  await act(() => {
    const select = document.querySelector<HTMLSelectElement>(".cp-launch-choice select")!
    select.value = "left"
    select.dispatchEvent(new Event("change", { bubbles: true }))
    checkboxes()[0].click()
  })
  await click("Cancel")
  expect(reject).toHaveBeenCalledTimes(1)
  await render("other", "someone-else")
  expect(button("Open voice assistant")).toBeUndefined()
  await render()
  await click("Open voice assistant")
  expect(checkboxes().map(box => box.checked)).toEqual([false, false])
  await click("Cancel")
  await open({ reject, resolve })
  await click("Start live call")
  await render("other", "someone-else")
  start.mock.calls[0][0].emit("ready")
  expect(reject).toHaveBeenCalledTimes(2)
  expect(resolve).not.toHaveBeenCalled()
  expect(controls.stop).toHaveBeenCalledTimes(1)
})
