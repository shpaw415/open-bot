import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { PluginDelivery, SetupCard, SetupProgress } from "./PluginDelivery"
import { trustedClick } from "./test-trusted"

const globals = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const previous = globals.IS_REACT_ACT_ENVIRONMENT
globals.IS_REACT_ACT_ENVIRONMENT = true
const local = !GlobalRegistrator.isRegistered
if (local) GlobalRegistrator.register({ url: "https://dashboard.test" })
afterAll(() => {
  globals.IS_REACT_ACT_ENVIRONMENT = previous
  if (local) GlobalRegistrator.unregister()
})

function mount() {
  const desc = Object.getOwnPropertyDescriptor(window, "isSecureContext")
  const fetch = globalThis.fetch
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const secure = (value: boolean) =>
    Object.defineProperty(window, "isSecureContext", {
      value,
      configurable: true,
    })
  secure(true)
  return {
    el,
    root,
    secure,
    button(label: string) {
      const match = [...el.querySelectorAll("button")].find(
        (b) => b.textContent === label,
      )
      if (!match) throw new Error(`Button missing: ${label}`)
      return match
    },
    async cleanup() {
      await act(async () => root.unmount())
      el.remove()
      globalThis.fetch = fetch
      if (desc) Object.defineProperty(window, "isSecureContext", desc)
      else Reflect.deleteProperty(window, "isSecureContext")
    },
  }
}

test("the private check groups its waiting status and outcome with the chat approval actions", async () => {
  const { el, root, button, cleanup } = mount()
  const outcome =
    "A new line can be saved as DXF and reopened with its geometry intact."
  const waiting = { plugin: "cadcraft", state: "pending", code: "owner" }
  const card = {
    run: "r",
    id: "i",
    plugin: "cadcraft",
    input: "check/editor-view",
    kind: "owner",
    outcome,
    expires: Date.now() + 60000,
  }
  const sent: unknown[] = []
  try {
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      if (init.method === "POST") sent.push(JSON.parse(String(init.body)))
      return Response.json({
        card: sent.length ? null : card,
        progress: sent.length
          ? []
          : [
              waiting,
              {
                plugin: "inventory",
                state: "failed",
                code: "outcome_failed",
                failures: ["boundary"],
              },
            ],
      })
    }) as typeof globalThis.fetch
    await act(async () =>
      root.render(
        <PluginDelivery
          fr
          sessionId="ses_1"
          subscribe={() => () => {}}
          reconnects={0}
        />,
      ),
    )
    const form = el.querySelector("form.ob-question[data-ob-ui-protected=true]")
    if (!form) throw new Error("Missing protected setup form")
    const title = form.querySelector("h3")
    if (!title?.id) throw new Error("Missing setup heading")
    expect(form.getAttribute("aria-labelledby")).toBe(title.id)
    expect(title.textContent).toContain("Configuration privée")
    expect(title.textContent).toContain("cadcraft · check/editor-view")
    expect(el.textContent?.match(/cadcraft/g)).toHaveLength(1)
    expect(form.querySelector("output")?.textContent).toBe(
      "En attente de votre réponse",
    )
    expect(form.querySelector("q")?.textContent).toBe(outcome)
    expect(el.querySelector(".ob-setup-progress")?.textContent).toContain(
      "inventory · Vérification échouée · boundary",
    )
    const actions = [...form.querySelectorAll("footer button[type=button]")]
    expect(actions.map((b) => b.textContent)).toEqual(["Refuser", "Confirmer"])
    expect(button("Refuser").classList.contains("MUI_Button_outlined")).toBe(
      true,
    )
    expect(button("Confirmer").classList.contains("MUI_Button_contained")).toBe(
      true,
    )
    await act(async () => trustedClick(button("Confirmer")))
    expect(sent).toMatchObject([
      { id: "i", run: "r", session: "ses_1", approve: true },
    ])
    expect(el.textContent).toBe("")
  } finally {
    await cleanup()
  }
})

test("protected setup displays all sharing plugins and requires a secure owner click", async () => {
  const { el, root, secure, button, cleanup } = mount()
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
    secure(false)
    await act(async () => root.render(card))
    expect(el.querySelector("input")).toBeNull()
    expect(el.querySelector("button")).toBeNull()
    expect(el.querySelector("[role=alert]")?.textContent).toContain(
      "secure dashboard",
    )
    secure(true)
    await act(async () => root.render(null))
    await act(async () => root.render(card))
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      sent.push(init)
      return Response.json({ state: "accepted" })
    }) as typeof globalThis.fetch
    expect(el.textContent).toContain("tracker, weather")
    expect(el.querySelector("[data-ob-ui-protected=true]")).toBeTruthy()
    const input = el.querySelector<HTMLInputElement>('input[type="password"]')
    if (!input) throw new Error("Missing credential field")
    await act(async () => trustedClick(button("Confirm")))
    expect(sent).toHaveLength(0)
    input.value = "synthetic-test-key"
    await act(async () => button("Confirm").click())
    await act(async () => button("Decline").click())
    expect(sent).toHaveLength(0)
    await act(async () => trustedClick(button("Confirm")))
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
    await act(async () => trustedClick(button("Decline")))
    expect(JSON.parse(String(sent[1]?.body))).toEqual({
      id: "i",
      run: "r",
      session: "ses_1",
      approve: false,
    })
  } finally {
    await cleanup()
  }
})

test("failed cases and exhausted continuations stay visible without an open prompt", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server")
  const html = renderToStaticMarkup(
    <SetupProgress
      fr={false}
      progress={[
        {
          plugin: "inventory",
          state: "failed",
          code: "outcome_failed",
          failures: ["boundary"],
        },
        { plugin: "connector", state: "blocked", code: "no_progress" },
      ]}
    />,
  )
  expect(html).toContain("Verification failed")
  expect(html).toContain("boundary")
  expect(html).toContain("Setup blocked")
  expect(html).toContain("no progress")
})
