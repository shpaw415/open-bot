import { GlobalRegistrator } from "@happy-dom/global-registrator"

// Only unregister a DOM this file registered: bun orders test files by size,
// and a DOM left registered fails the server-rendering file after this one.
const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { SecretCard } from "./SecretDock"

// The dock refuses its input outside a secure top-level context; localhost in
// happy-dom is not reported secure, so the test pins the secure path. The
// override stays configurable and is restored, so a later file can swap it.
const secureContext = Object.getOwnPropertyDescriptor(window, "isSecureContext")
Object.defineProperty(window, "isSecureContext", {
  value: true,
  configurable: true,
})

/**
 * A plugin.store request renders a card that names the plugin surface it
 * writes into and never pretends to be an API dispatch — the submit button
 * says the value is saved into the plugin's own configuration.
 */

const roots: { root: Root; container: HTMLElement }[] = []
const mount = async (element: React.ReactNode) => {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(element)
  })
  return container
}

afterEach(() => {
  for (const { root, container } of roots) {
    act(() => root.unmount())
    container.remove()
  }
  roots.length = 0
  document.body.innerHTML = ""
})

afterAll(() => {
  if (secureContext)
    Object.defineProperty(window, "isSecureContext", secureContext)
  if (registeredHere) GlobalRegistrator.unregister()
})

const pluginCard = {
  id: "sr_1",
  sessionId: "ses_1",
  label: "Weather Pro · vault key",
  action: "Save API key for Weather Pro (weather-key)",
  url: "plugin/weather-pro/weather-key",
  method: "POST",
  status: "pending",
  expiresAt: Date.now() + 600000,
  plugin: {
    target: {
      pluginId: "weather-pro",
      pluginName: "Weather Pro",
      kind: "vault" as const,
      key: "weather-key",
    },
  },
}
const apiCard = {
  id: "sr_2",
  sessionId: "ses_1",
  label: "API: inventory / READ_KEY",
  action: "Send application token once",
  url: "https://inventory.example.org/api",
  method: "GET",
  status: "pending",
  expiresAt: Date.now() + 600000,
  vault: {
    mode: "use" as const,
    slot: { target: "api/inventory/READ_KEY" },
  },
}

test("application automation validates scope and resets consent and token between requests", async () => {
  const bodies: unknown[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({})
  }) as typeof fetch
  const render = (id: string) => (
    <SecretCard
      refresh={() => {}}
      dismiss={() => {}}
      card={{
        ...apiCard,
        id,
        vault: {
          mode: "store",
          slot: {
            ...apiCard.vault.slot,
            binding: {
              destination: apiCard.url,
              method: "GET",
              expiresAt: apiCard.expiresAt,
              automation: { parameters: ["old"], fields: [] },
            },
          },
        },
      }}
    />
  )
  try {
    const view = await mount(render("first"))
    const input = (name: string) =>
      view.querySelector<HTMLInputElement>(`[name=${name}]`)!
    const token = () =>
      view.querySelector<HTMLInputElement>("input[type=password]")!
    const submit = () =>
      act(async () => {
        view
          .querySelector("form")!
          .dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
          )
      })
    expect(input("automatic").checked).toBe(false)
    await act(async () => input("automatic").click())
    expect(view.textContent).toContain("All desktop processes")
    await act(async () => input("untilRevoked").click())
    token().value = "synthetic"
    input("parameters").value = "city, units"
    for (const bad of [
      "current.*",
      "a.b.c.d.e.f.g",
      Array(33).fill("a").join(","),
    ]) {
      input("fields").value = bad
      await submit()
      expect(view.querySelector("[role=alert]")).toBeTruthy()
    }
    input("fields").value = "current.temp_c"
    await submit()
    expect(bodies).toEqual([
      {
        sessionId: "ses_1",
        token: "synthetic",
        automation: {
          parameters: ["city", "units"],
          fields: ["current.temp_c"],
          maxUses: 1,
          untilRevoked: true,
        },
      },
    ])
    token().value = "stale"
    await act(async () => roots[0].root.render(render("second")))
    expect(token().value).toBe("")
    expect(input("automatic").checked).toBe(false)
    token().value = "manual"
    await submit()
    expect(bodies[1]).toEqual({ sessionId: "ses_1", token: "manual" })
  } finally {
    globalThis.fetch = original
  }
})

describe("SecretDock plugin card", () => {
  test("names the plugin surface and the save button", async () => {
    const view = await mount(
      <SecretCard card={pluginCard} refresh={() => {}} dismiss={() => {}} />,
    )
    expect(view.textContent).toContain("Saving into:")
    expect(view.textContent).toContain("weather-pro · vault key weather-key")
    expect(view.textContent).toContain("the agent never sees the value")
    const input = view.querySelector("input")
    expect(input?.getAttribute("aria-label")).toBe("Weather Pro · vault key")
    expect(view.textContent?.includes("Approve redeploy")).toBe(false)
  })
  test("API cards keep their dispatch wording", async () => {
    const view = await mount(
      <SecretCard card={apiCard} refresh={() => {}} dismiss={() => {}} />,
    )
    expect(view.textContent).toContain("GET https://inventory.example.org/api")
    expect(view.textContent).toContain("Use api/inventory/READ_KEY once")
    expect(view.textContent).not.toContain("Save to plugin")
  })
  test("submit posts the token once to the plugin card", async () => {
    const bodies: unknown[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(
        JSON.stringify({ ...pluginCard, status: "accepted" }),
        {
          status: 200,
        },
      )
    }) as typeof fetch
    try {
      const view = await mount(
        <SecretCard card={pluginCard} refresh={() => {}} dismiss={() => {}} />,
      )
      const input = view.querySelector("input")
      expect(input).not.toBeNull()
      await act(async () => {
        if (input) input.value = "synthetic_plugin_value"
      })
      const form = view.querySelector("form")
      expect(form).not.toBeNull()
      await act(async () => {
        form?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        )
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(bodies).toEqual([
        { sessionId: "ses_1", token: "synthetic_plugin_value" },
      ])
      // The dock never reflects the token anywhere in its own DOM.
      expect(view.textContent).not.toContain("synthetic_plugin_value")
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
