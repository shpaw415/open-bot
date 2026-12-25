import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act, StrictMode, useEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import {
  type ControlOptions,
  ControlRecovery,
  type MobileControl,
  useMobileControl,
} from "./control"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "https://test.invalid/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

let root: Root
let container: HTMLDivElement
let active: MobileControl
const realFetch = globalThis.fetch
const calls: string[] = []
let blocked: (() => void) | null
let holdResponse: Promise<void> | undefined

function Stage({ config }: { config: ControlOptions }) {
  const control = useMobileControl(config)
  active = control
  const take = control.take
  useEffect(() => {
    if (config.origin === "attention") take()
  }, [config.origin, take])
  return <output>{control.status}</output>
}

const config: ControlOptions = {
  account: "one",
  sessionId: "first",
  active: true,
  enabled: true,
  origin: "attention",
  fr: false,
}
async function render(options: ControlOptions, show = true) {
  await act(async () => {
    root.render(
      <StrictMode>
        <ControlRecovery account={options.account} fr={options.fr} />
        {show && <Stage config={options} />}
      </StrictMode>,
    )
  })
}

beforeEach(() => {
  calls.length = 0
  blocked = null
  holdResponse = undefined
  const held = new Set<string>()
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const id =
      init.method === "GET"
        ? url.split("=")[1]
        : JSON.parse(String(init.body ?? "{}")).sessionId
    const event = url.endsWith("/screen")
      ? "OPEN"
      : url.endsWith("/abort")
        ? "ABORT"
        : init.method
    calls.push(`${event} ${id}`)
    if (event === "POST") {
      await holdResponse
      held.add(id)
    }
    if (event === "DELETE") held.delete(id)
    return Response.json({
      sessionId: id,
      held: held.has(id),
      path: `desktop/view/websockify?token=${id}`,
    })
  }) as typeof fetch
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.fetch = realFetch
})

test("StrictMode acquires attention once, blur locks immediately and Resume rechecks without POST", async () => {
  await render(config)
  expect(calls).toEqual(["OPEN first", "GET first", "POST first"])
  expect(active.canSend()).toBe(true)
  let locked = 0
  active.onLock(() => locked++)
  await act(async () => {
    window.dispatchEvent(new Event("blur"))
  })
  expect(locked).toBe(1)
  expect(active.canSend()).toBe(false)
  await act(async () => active.resume())
  expect(active.canSend()).toBe(true)
  await act(async () => {
    expect(await active.close()).toBe(true)
  })
  expect(calls.slice(3)).toEqual(["OPEN first", "GET first", "DELETE first"])
  expect(active.canSend()).toBe(false)
})

test("same-account Desktop thread change returns just the old root and invalidates old callbacks", async () => {
  const options: ControlOptions = { ...config, origin: "desktop" }
  await render(options)
  await act(async () => active.take())
  const old = active
  await render({ ...options, sessionId: "second" })
  expect(calls.filter((x) => x.startsWith("DELETE"))).toEqual(["DELETE first"])
  expect(active.path).toEndWith("token=second")
  expect(old.canSend()).toBe(false)
  expect(await old.release()).toBe(false)
  expect(active.canSend()).toBe(false)
})

test("a late write leaves an account-local notice after unmount and requires explicit recovery", async () => {
  holdResponse = new Promise<void>((resolve) => {
    blocked = resolve
  })
  const owner = { ...config, account: "pending" }
  await render(owner)
  await render(owner, false)
  await act(async () => {
    blocked?.()
  })
  expect(container.textContent).toContain("Check again")
  expect(calls.filter((x) => x.startsWith("DELETE"))).toEqual([])
  await render({ ...owner, account: "elsewhere" }, false)
  expect(container.textContent).toBe("")
  await render(owner, false)
  await act(async () => container.querySelector("button")?.click())
  expect(container.textContent).toContain("Return control")
  expect(calls.filter((x) => x.startsWith("DELETE"))).toEqual([])
})
