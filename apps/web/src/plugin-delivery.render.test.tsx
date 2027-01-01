import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { SetupCard } from "./PluginDelivery"
import { trustedClick } from "./test-trusted"

const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previous = globals.IS_REACT_ACT_ENVIRONMENT
globals.IS_REACT_ACT_ENVIRONMENT = true
const local = !GlobalRegistrator.isRegistered
if (local) GlobalRegistrator.register({ url: "https://dashboard.test" })
afterAll(() => {
  globals.IS_REACT_ACT_ENVIRONMENT = previous
  if (local) GlobalRegistrator.unregister()
})
test("protected setup displays all sharing plugins and requires a secure owner click", async () => {
  const desc = Object.getOwnPropertyDescriptor(window, "isSecureContext")
  const fetch = globalThis.fetch
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const sent: RequestInit[] = []
  const card = (
    <SetupCard
      fr={false}
      sessionId="ses_1"
      done={() => {}}
      card={{
        run: "r",
        id: "i",
        plugin: "tracker",
        input: "vault/key",
        kind: "vault",
        shared: true,
        consumers: ["tracker", "weather"],
        expires: Date.now() + 60000,
      }}
    />
  )
  try {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true })
    await act(async () => root.render(card))
    expect(el.querySelector("input")).toBeNull()
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true })
    await act(async () => root.render(null))
    await act(async () => root.render(card))
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      sent.push(init)
      return Response.json({ state: "accepted" })
    }) as typeof globalThis.fetch
    expect(el.textContent).toContain("tracker, weather")
    expect(el.querySelector("[data-ob-ui-protected=true]")).toBeTruthy()
    const input = el.querySelector<HTMLInputElement>('input[type="password"]')!
    input.value = "synthetic-test-key"
    const button = el.querySelector("button")!
    await act(async () => button.click())
    expect(sent).toHaveLength(0)
    await act(async () => trustedClick(button))
    expect(sent).toHaveLength(1)
    expect(sent[0]?.headers).toMatchObject({ "x-open-bot-setup": "1" })
    expect(JSON.parse(String(sent[0]?.body))).toMatchObject({
      id: "i",
      run: "r",
      session: "ses_1",
      approve: true,
      secret: "synthetic-test-key",
    })
    expect(input.value).toBe("")
    expect(el.textContent).not.toContain("synthetic-test-key")
  } finally {
    await act(async () => root.unmount())
    el.remove()
    globalThis.fetch = fetch
    if (desc) Object.defineProperty(window, "isSecureContext", desc)
    else Reflect.deleteProperty(window, "isSecureContext")
  }
})

test("failed cases and exhausted continuations stay visible without an open prompt", async () => {
  const { SetupProgress } = await import("./PluginDelivery")
  const { renderToStaticMarkup } = await import("react-dom/server")
  const html = renderToStaticMarkup(
    <SetupProgress
      fr={false}
      progress={[
        { plugin: "inventory", state: "failed", code: "outcome_failed", failures: ["boundary"] },
        { plugin: "connector", state: "blocked", code: "no_progress" },
      ]}
    />,
  )
  expect(html).toContain("Verification failed")
  expect(html).toContain("boundary")
  expect(html).toContain("Setup blocked")
  expect(html).toContain("no progress")
})
