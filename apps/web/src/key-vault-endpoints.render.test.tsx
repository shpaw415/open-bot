import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Endpoints } from "./Endpoints"
import { KeyVault } from "./KeyVault"
import { PluginsProvider } from "./plugin-ui"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

function button(label: string) {
  const el = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === label,
  )
  if (!el) throw new Error(`Missing ${label}`)
  return el
}
async function click(label: string) {
  await act(async () => button(label).click())
}
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    const key = Object.keys(input).find((k) => k.startsWith("__reactProps$"))
    if (!key) throw new Error("Missing input props")
    input.value = value
    Reflect.get(input, key).onChange({ currentTarget: input, target: input })
  })
}
test("vault save only sends the selected draft and preserves the other after refresh", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const original = globalThis.fetch
  const writes: unknown[] = []
  globalThis.fetch = (async (_, init) => {
    if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)))
    return Response.json({
      catalog: ["one", "two"].map((id) => ({
        id,
        label: id,
        usedBy: [],
        fields: [{ id: "apiKey", secret: true, label: "Key" }],
      })),
    })
  }) as typeof fetch
  try {
    await act(async () => root.render(<KeyVault />))
    const fields = host.querySelectorAll<HTMLInputElement>(
      'input[type="password"]',
    )
    await type(fields[0], "first")
    await type(fields[1], "second")
    await click("Save")
    expect(writes).toEqual([{ slug: "one", apiKey: "first" }])
    expect(fields[0].value).toBe("")
    expect(fields[1].value).toBe("second")
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    host.remove()
  }
})
test("blank replacement, cancelled removal and cancelled test never issue requests", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const original = globalThis.fetch
  const confirm = window.confirm
  const socket = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket
  const warnings: string[] = []
  const calls: string[] = []
  let allow = false
  window.confirm = (message) => {
    warnings.push(String(message))
    return allow
  }
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/installed"))
      return Response.json({
        plugins: [
          {
            name: "Demo",
            pluginId: "demo",
            enabled: true,
            manifest: { dashboard: { pages: { public: true } } },
          },
        ],
      })
    if (String(url).endsWith("/pages"))
      return Response.json({ pages: [], desktop: "running" })
    if (init?.method === "POST") calls.push(String(init.body))
    if (String(url).endsWith("/hooks/demo")) calls.push("test")
    return Response.json({ enabled: true, secured: true, path: "/hooks/demo" })
  }) as typeof fetch
  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="demo">
          <Endpoints />
        </PluginsProvider>,
      ),
    )
    expect(button("Replace").disabled).toBe(true)
    await type(host.querySelectorAll("input")[1], "   ")
    expect(button("Replace").disabled).toBe(true)
    await click("Remove")
    await click("Test")
    expect(warnings[0]).toContain("Anyone")
    expect(warnings[1]).toContain("trigger plugin actions")
    expect(calls).toEqual([])
    allow = true
    await click("Test")
    await click("Remove")
    expect(calls).toEqual(["test", JSON.stringify({ secret: "" })])
  } finally {
    window.confirm = confirm
    globalThis.WebSocket = socket
    globalThis.fetch = original
    await act(async () => root.unmount())
    host.remove()
  }
})
