import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { resetTeamModeCache } from "./team"

const ownsDom = !GlobalRegistrator.isRegistered
if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
const { createRoot } = await import("react-dom/client")
const { ImageProvider } = await import("./ImageProvider")
const { DashboardTextProvider } = await import("./dashboard-language")
const { Watchdog } = await import("./Watchdog")
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister()
})

const config = {
  provider: "first",
  enabled: true,
  stopOnHigh: false,
  accountId: "saved-account",
  baseUrl: "https://saved.test",
  model: "saved-model",
  hasKey: true,
  keySource: "setup",
}
const click = async (element: HTMLElement) => {
  await act(async () => element.click())
}
async function pick(id: string) {
  await click(
    [
      ...document.querySelectorAll<HTMLInputElement>(
        'input[aria-haspopup="listbox"]',
      ),
    ].at(-1)!,
  )
  await click(
    document.querySelector<HTMLElement>(`[role="option"][e-value="${id}"]`)!,
  )
}
const input = (selector: string) =>
  document.querySelector<HTMLInputElement>(selector)!
const values = () => [...document.querySelectorAll("input")].map((i) => i.value)
async function edit(key: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(key, value)
    key.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

for (const kind of ["image", "watchdog"]) {
  test(`${kind}: selected vault validation and provider draft isolation`, async () => {
    const providers = ["first", "second", "third"].map((id) => ({
      id,
      label: id,
      models: [{ id: "builtin", label: "Built-in choice" }],
      defaultModel: "live-model",
      allowCustomModel: true,
      fields: [
        "accountId",
        "apiKey",
        ...(kind === "watchdog" ? ["baseUrl"] : []),
      ].map((key) => ({
        key,
        label: key === "apiKey" ? "API key" : key,
        placeholder: key,
        required: key !== "baseUrl",
        secret: key === "apiKey",
      })),
    }))
    const writes: unknown[] = []
    const original = globalThis.fetch
    const socket = globalThis.WebSocket
    Object.assign(globalThis, {
      WebSocket: class extends EventTarget {
        close() {}
      },
    })
    globalThis.fetch = (async (url, init) => {
      const { pathname, searchParams } = new URL(
        String(url),
        "http://localhost",
      )
      if (init?.method === "PUT") {
        writes.push(JSON.parse(String(init.body)))
        return Response.json({}, { status: writes.length === 2 ? 400 : 200 })
      }
      if (
        pathname === "/api/model-inventory" &&
        searchParams.get("kind") === kind &&
        searchParams.get("scope") === "personal"
      ) {
        const id = searchParams.get("provider")
        return Response.json({
          status: "live",
          models: [{ id: writes.some(w => (w as typeof config).provider) ? "replacement-model" : "live-model" }, { id: config.model, deprecated: true }],
          updatedAt: null,
          source: id === "first" ? "saved" : "vault",
          hasVaultKey: id === "first" ? true : undefined,
          hasAccountId: id === "second",
        })
      }
      return Response.json({
        team: { mode: "personal", lockModelPicker: false, lockWatchdog: false },
        providers,
        ...config,
        config,
        findings: [],
      })
    }) as typeof fetch
    const container = document.body.appendChild(document.createElement("div"))
    const root = createRoot(container)
    try {
      resetTeamModeCache()
      const render = (base: string) => act(async () =>
        root.render(
          <DashboardTextProvider base={base}>
            {kind === "image" ? <ImageProvider /> : <Watchdog />}
          </DashboardTextProvider>,
        ),
      )
      await render("en")
      expect(container.textContent).toContain("Provider list")
      const override = () => [...container.querySelectorAll("label")]
        .find(label => label.textContent === "Override API key")!.querySelector("input")!
      expect(container.textContent).toContain("saved local key")
      const hint = "Save credentials to refresh models"
      for (const [field, value] of [
        ["accountId", config.accountId],
        ...(kind === "watchdog" ? [["baseUrl", config.baseUrl]] : []),
      ]) {
        const control = input(`[placeholder="${field}"]`)
        await edit(control, `${value}/other`)
        expect(input('[placeholder="••••••••"]').disabled).toBe(true)
        expect(container.textContent).toContain(hint)
        expect(container.textContent).not.toContain("Deprecated")
        expect(container.querySelector("select")?.value).toBe(config.model)
        expect(container.querySelector("select")?.textContent).toContain("Built-in choice")
        expect(container.querySelector("select")?.textContent).not.toContain("live-model")
        expect(container.querySelector<HTMLButtonElement>('[aria-label="Refresh Model inventory"]')?.disabled).toBe(true)
        await edit(control, value)
        expect(container.textContent).toContain("Deprecated")
      }
      await click(override())
      await edit(input('[type="password"]'), "discard-me")
      await click(override())
      expect(container.textContent).not.toContain(hint)
      await click(override())
      expect(input('[type="password"]').value).toBe("")
      await edit(input('[type="password"]'), "draft-secret")
      await render("fr")
      expect(container.textContent).toContain("Clé API")
      expect(input('[type="password"]').value).toBe("draft-secret")
      await render("en")
      expect(input('[type="password"]').value).toBe("draft-secret")
      expect(writes).toHaveLength(0)
      expect(container.textContent).toContain(hint)
      if (kind === "watchdog") {
        const [enabled, stop] = container.querySelectorAll<HTMLInputElement>(
          'input[type="checkbox"]',
        )
        await click(enabled!)
        await click(stop!)
        expect(writes).toEqual([{ enabled: false }, { stopOnHigh: true }])
        expect(enabled!.checked).toBe(false)
        expect(stop!.checked).toBe(false)
        expect(values()).toContain("draft-secret")
      }
      await pick("second")
      expect(override().checked).toBe(false)
      expect(container.textContent).toContain("Using the vault key")
      expect(input('[placeholder="accountId"]').disabled).toBe(true)
      await click(override())
      expect(input('[placeholder="accountId"]').disabled).toBe(false)
      expect(container.textContent).not.toContain(hint)
      expect(values()).not.toContain("draft-secret")
      expect(values()).not.toContain(config.accountId)
      expect(values()).not.toContain(config.baseUrl)
      expect(container.textContent).not.toContain("Required:")
      await pick("third")
      expect(container.textContent).toContain("Required: accountId")
      expect(input('[placeholder="accountId"]').disabled).toBe(false)
      await edit(input('[placeholder="accountId"]'), "new-account")
      expect(input('[placeholder="••••••••"]').disabled).toBe(true)
      await pick("first")
      expect(values()).toContain(config.accountId)
      if (kind === "watchdog") expect(values()).toContain(config.baseUrl)
      expect(container.querySelector("select")?.value).toBe(config.model)
      await click(override())
      expect(input('[type="password"]').value).toBe("")
      await edit(input('[type="password"]'), "replacement")
      await click([...container.querySelectorAll("button")].find(b => b.textContent?.startsWith("Save"))!)
      expect(container.textContent).not.toContain(hint)
      expect(container.querySelector("select")?.textContent).toContain("replacement-model")
    } finally {
      act(() => root.unmount())
      container.remove()
      resetTeamModeCache()
      globalThis.fetch = original
      globalThis.WebSocket = socket
    }
  })
}
