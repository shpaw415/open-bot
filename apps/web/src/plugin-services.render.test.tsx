import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { PluginServices } from "./plugin-services"
import type { InstalledPluginInfo } from "./plugin-ui"

const register = !GlobalRegistrator.isRegistered
if (register) GlobalRegistrator.register({ url: "http://localhost/" })
const env = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const original = env.IS_REACT_ACT_ENVIRONMENT
env.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  env.IS_REACT_ACT_ENVIRONMENT = original
  if (register) GlobalRegistrator.unregister()
})

test("a selection needs explicit approval and revocation uses the displayed grant", async () => {
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const originalFetch = globalThis.fetch
  const writes: unknown[] = []
  const item = {
    consumer: "invoice",
    version: "1.0.0",
    binding: "LEDGER",
    interface: "ledger.v1",
    methods: [
      {
        name: "quote",
        input: { cents: "number" },
        output: { total: "number" },
      },
    ],
    choices: [{ id: "accounting", version: "3.0.0", revision: "abc" }],
  }
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toBe("/api/plugins/services")
    if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)))
    return Response.json({
      imports: [
        {
          ...item,
          current:
            writes.length === 1
              ? { id: "grant1", active: true, provider: "accounting" }
              : null,
        },
      ],
    })
  }) as typeof fetch
  const button = (text: string) =>
    Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes(text),
    )!
  try {
    await act(async () =>
      root.render(
        <PluginServices
          plugin={
            {
              pluginId: "invoice",
              serviceConsumer: true,
            } as InstalledPluginInfo
          }
          fr={false}
        />,
      ),
    )
    await act(async () => button("Refresh").click())
    expect(host.textContent).toContain("quote(cents number) → total number")
    expect(button("Authorize").disabled).toBe(true)
    const select = host.querySelector("select")!
    await act(async () => {
      select.value = "abc"
      select.dispatchEvent(new window.Event("change", { bubbles: true }))
    })
    expect(writes).toHaveLength(0)
    expect(host.textContent).toContain("invoice can send")
    await act(async () => button("Authorize").click())
    expect(writes).toEqual([
      {
        consumer: "invoice",
        binding: "LEDGER",
        provider: "accounting",
        revision: "abc",
        current: null,
      },
    ])
    expect(host.textContent).toContain("Current provider · accounting")
    await act(async () => button("Revoke").click())
    expect(writes[1]).toEqual({
      consumer: "invoice",
      binding: "LEDGER",
      provider: null,
      revision: null,
      current: "grant1",
    })
    expect(host.textContent).toContain("Current provider · None")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = originalFetch
  }
})
