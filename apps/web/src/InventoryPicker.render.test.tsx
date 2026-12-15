import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { InventoryPicker, useInventory } from "./InventoryPicker"
import { api } from "./api"

const ownDom = !GlobalRegistrator.isRegistered
if (ownDom) GlobalRegistrator.register({ url: "http://localhost/" })
const previous = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT")
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previous)
  if (ownDom) await GlobalRegistrator.unregister()
})

const response = {
  source: "saved" as const,
  status: "cached" as const,
  hasAccountId: true,
  updatedAt: Date.now() - 3600000,
  models: [{ id: "saved" }],
}

test("a saved vault change replaces the inventory and a revoked session clears it", async () => {
  const root = createRoot(document.createElement("div"))
  const original = globalThis.fetch
  let rotated = false
  let revoked = false
  let inventory!: ReturnType<typeof useInventory>
  function Probe() {
    inventory = useInventory("personal", "image", "openai")
    return null
  }
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/keys") {
      rotated = true
      return Response.json({ ok: true })
    }
    if (revoked) return Response.json({ error: "unauthorized" }, { status: 401 })
    return Response.json(rotated ? { ...response, models: [{ id: "new" }] } : response)
  }) as typeof fetch
  try {
    await act(async () => root.render(<Probe />))
    expect(inventory.models).toEqual(response.models)
    await act(async () => { await api("/api/keys", { method: "PUT" }) })
    expect(inventory.models).toEqual([{ id: "new" }])
    revoked = true
    await act(async () => inventory.refresh())
    expect(inventory).toMatchObject({ models: [], source: "none", status: "failed" })
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
  }
})

test("late scope replies are ignored; only manual refresh bypasses cache", async () => {
  const root = createRoot(document.createElement("div"))
  const original = globalThis.fetch
  const urls: string[] = []
  const late = Promise.withResolvers<Response>()
  globalThis.fetch = (async (url: string) => {
    urls.push(url)
    if (urls.length === 1) return late.promise
    if (url.includes("refresh=1")) throw Error("offline")
    return Response.json(response)
  }) as typeof fetch
  let inventory!: ReturnType<typeof useInventory>
  function Probe({ team = false, enabled = true }) {
    inventory = useInventory(team ? "team" : "personal", "tts", "a&b", enabled)
    return null
  }
  try {
    await act(async () => root.render(<Probe />))
    expect(inventory.loading).toBe(true)
    await act(async () => root.render(<Probe team />))
    await act(async () => late.resolve(Response.json({ ...response, models: [] })))
    expect(inventory).toMatchObject(response)
    await act(async () => { window.dispatchEvent(new Event("focus")) })
    await act(async () => inventory.refresh())
    expect(inventory.status).toBe("failed")
    expect(inventory.models).toEqual(response.models)
    await act(async () => root.render(<Probe enabled={false} />))
    await act(async () => inventory.refresh())
    expect(inventory.models).toEqual([])
    const team = "/api/model-inventory?scope=team&kind=tts&provider=a%26b"
    expect(urls).toEqual([team.replace("team", "personal"), team, team, `${team}&refresh=1`])
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
  }
})

test("duplicate names select by ID, provider changes reset both modes", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const changes: string[] = []
  const models = ["ab", "a", "a"].map(id => ({ id, name: "Studio" }))
  const inventory = { ...response, models, loading: false, refresh: () => {} }
  const render = (provider: string) => act(async () => root.render(
    <InventoryPicker key={provider} inventory={inventory} value="ab" options={[]} label="Model"
      allowCustom onChange={id => changes.push(id)} />,
  ))
  const open = () => act(async () => host.querySelector<HTMLButtonElement>("[aria-expanded]")!.click())
  try {
    await render("one")
    await open()
    const rows = host.querySelectorAll<HTMLButtonElement>("[aria-current]")
    expect([...rows].map(row => row.querySelector("code")?.textContent)).toEqual(["ab", "a"])
    await act(async () => rows[1].click())
    expect(changes).toEqual(["a"])
    expect(document.activeElement === host.querySelector("select")).toBe(true)
    await open()
    const input = host.querySelector("input")!
    input.value = "a"
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })) })
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    expect(changes).toEqual(["a", "a"])
    await open()
    await render("two")
    expect(host.querySelector("input")).toBeNull()
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Custom")!.click())
    expect(host.querySelector("input")?.value).toBe("ab")
    await render("three")
    expect(host.querySelector("select")?.value).toBe("ab")
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})

test("filtering and refresh preserve selection; custom entry is explicit", async () => {
  const host = document.createElement("div")
  const root = createRoot(host)
  const changes: string[] = []
  const models = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}` }))
  let refreshed = false
  const props = {
    label: "Voice", value: "saved", allowCustom: true,
    options: [{ id: "blocked", label: "Blocked" }],
    onChange: (v: string) => changes.push(v),
  }
  const inventory = {
    ...response, loading: false, refresh: () => { refreshed = true },
    models: [...models, { id: "blocked", unsupported: true }],
  }
  try {
    await act(async () => root.render(<InventoryPicker {...props} inventory={inventory} />))
    expect(host.textContent).toContain("1 unsupported hidden")
    expect(host.textContent).toContain("stale")
    expect(host.querySelector('[value="blocked"]')).toBeNull()
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click())
    const filter = host.querySelector("input")!
    filter.value = "M11"
    await act(async () => { filter.dispatchEvent(new Event("input", { bubbles: true })) })
    expect(host.querySelectorAll("button[aria-current]")).toHaveLength(1)
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label^=Refresh]")!.click())
    expect(refreshed).toBe(true)
    await act(async () => root.render(<InventoryPicker {...props} inventory={{ ...inventory, models: [] }} />))
    expect(host.querySelector("select")!.value).toBe("saved")
    expect(host.textContent).toContain("No matches")
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Custom")!.click())
    expect(changes).toEqual([])
    const input = host.querySelector("input")!
    input.value = "new-id"
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })) })
    expect(changes).toEqual(["new-id"])
  } finally {
    await act(async () => root.unmount())
  }
})
