import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { dirtyForms } from "./dirty-form"

const ownsDom = !GlobalRegistrator.isRegistered
if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister()
})

async function render({
  locked = false,
  team = locked,
  fr = locked,
  provider = "brave",
  availability = () => "available",
  put,
}: {
  locked?: boolean
  team?: boolean
  fr?: boolean
  provider?: string
  availability?: () => string
  put?: () => Promise<Response>
} = {}) {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { WebSearchProvider } = await import("./WebSearchProvider")
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const original = globalThis.fetch
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const writes: object[] = []
  globalThis.fetch = (async (url, init) => {
    if (String(url) === "/api/web-search/settings?check=managed")
      return Response.json({ managed: availability() })
    if (String(url) !== "/api/web-search/settings") throw Error()
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (init?.method === "PUT") {
      writes.push(body)
      if (put) return put()
    }
    return Response.json({
      provider: body.provider ?? provider,
      editable: !locked,
      team,
      hasKey: !["off", "open-bot-ai"].includes(body.provider ?? provider),
      accountId: body.accountId,
      gatewayId: body.gatewayId,
    })
  }) as typeof fetch
  await act(async () => root.render(<WebSearchProvider fr={fr} />))
  const button = (label: string) => {
    const el = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === label,
    )
    if (!el) throw Error(`Missing button: ${label}`)
    return el
  }
  const saveButton = () =>
    button(fr ? "Enregistrer le fournisseur" : "Save search provider")
  return {
    host,
    writes,
    saveButton,
    async click(label: string) {
      await act(async () => button(label).click())
    },
    async select(value: string) {
      const el = host.querySelector("select")
      if (!el) throw Error("Missing provider picker")
      el.value = value
      await act(async () => {
        el.dispatchEvent(new Event("change", { bubbles: true }))
      })
    },
    async fill(index: number, value: string) {
      const el = host.querySelectorAll("input")[index]
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(el, value)
      await act(async () => {
        el.dispatchEvent(new Event("input", { bubbles: true }))
      })
    },
    async refresh() {
      await act(async () => {
        window.dispatchEvent(new Event("ob-managed-ai-change"))
      })
    },
    async save() {
      await act(async () => saveButton().click())
    },
    async close() {
      await act(async () => root.unmount())
      host.remove()
      globalThis.fetch = original
      globals.IS_REACT_ACT_ENVIRONMENT = previous
    },
  }
}

test("search picker clears secrets across providers, validates Cloudflare fields, saves and resets", async () => {
  const view = await render()
  const { host } = view
  try {
    expect([...host.querySelectorAll("option")].map((o) => o.value)).toEqual([
      "open-bot-ai",
      "brave",
      "cloudflare",
      "tavily",
      "exa",
      "off",
    ])
    expect(host.querySelector("input")?.type).toBe("password")
    await view.fill(0, "old-key")
    await view.select("cloudflare")
    expect(host.querySelectorAll("input")).toHaveLength(3)
    expect(host.querySelectorAll("input")[2].value).toBe("")
    expect(view.saveButton().disabled).toBeTrue()
    expect(host.textContent).toContain("removes the previous search key")
    const accountId = "a".repeat(32)
    await view.fill(0, accountId)
    await view.fill(1, "search")
    await view.fill(2, "token")
    await view.save()
    expect(view.writes).toEqual([
      {
        team: false,
        provider: "cloudflare",
        apiKey: "token",
        accountId,
        gatewayId: "search",
      },
    ])
    expect(host.querySelectorAll("input")[2].value).toBe("")
    expect(host.textContent).toContain("Search provider saved")
    await view.fill(1, "another")
    expect(view.saveButton().disabled).toBeTrue()
    await view.fill(2, "new-token")
    expect(view.saveButton().disabled).toBeFalse()
    await view.click("Cancel")
    expect(host.querySelectorAll("input")[1].value).toBe("search")
    expect(host.querySelectorAll("input")[2].value).toBe("")
    expect(dirtyForms.hasDirty()).toBeFalse()
    await view.select("open-bot-ai")
    expect(host.querySelector("input")).toBeNull()
    await view.save()
    expect(view.writes[1]).toEqual({ team: false, provider: "open-bot-ai" })
  } finally {
    await view.close()
  }
})

test("French team admins can recheck, cancel edits and explicitly save a shared key", async () => {
  let status = "disconnected"
  const view = await render({
    team: true,
    fr: true,
    provider: "open-bot-ai",
    availability: () => status,
  })
  const { host } = view
  try {
    const picker = host.querySelector("select")
    expect(picker?.closest('[data-ob-ui-protected="true"]')).toBeTruthy()
    expect(picker?.closest("label")?.textContent).toContain(
      "Fournisseur de recherche",
    )
    expect(host.textContent).toContain("Pour toute l’équipe")
    expect(host.textContent).toContain("Des frais peuvent s’appliquer")
    expect(host.textContent).toContain("Open-bot AI est déconnecté")
    expect(view.saveButton().disabled).toBeTrue()
    status = "available"
    await view.click("Vérifier à nouveau")
    expect(host.textContent).toContain("La recherche Web est offerte")
    expect(view.saveButton().disabled).toBeTrue()
    await view.select("exa")
    expect(host.querySelector("input")?.autocomplete).toBe("new-password")
    await view.fill(0, "discard")
    expect(dirtyForms.hasDirty()).toBeTrue()
    await view.click("Annuler")
    expect(picker?.value).toBe("open-bot-ai")
    expect(host.textContent).toContain("La recherche Web est offerte")
    expect(dirtyForms.hasDirty()).toBeFalse()
    await view.select("exa")
    expect(host.querySelector("input")?.value).toBe("")
    expect(view.writes).toHaveLength(0)
    await view.fill(0, " new-key ")
    await view.save()
    expect(view.writes).toEqual([
      { team: true, provider: "exa", apiKey: "new-key" },
    ])
    expect(host.querySelector("input")?.value).toBe("")
    expect(host.textContent).toContain("Fournisseur enregistré")
    expect(dirtyForms.hasDirty()).toBeFalse()
  } finally {
    await view.close()
  }
})

test("team members see the shared selection in French without edit controls", async () => {
  const view = await render({ locked: true })
  try {
    expect(view.host.textContent).toContain(
      "Brave Search · Géré par votre équipe",
    )
    expect(view.host.querySelector("input,button,select")).toBeNull()
  } finally {
    await view.close()
  }
})

test("a missing managed service cannot replace a working key and pairing changes refresh availability", async () => {
  let status = "disconnected"
  const view = await render({ availability: () => status })
  try {
    await view.select("open-bot-ai")
    expect(view.host.textContent).toContain("is disconnected")
    expect(view.saveButton().disabled).toBeTrue()
    status = "disabled"
    await view.refresh()
    expect(view.host.textContent).toContain("services are disabled")
    expect(view.saveButton().disabled).toBeTrue()
    expect(view.writes).toHaveLength(0)
    status = "available"
    await view.refresh()
    expect(view.saveButton().disabled).toBeFalse()
    await view.save()
    expect(view.writes).toEqual([{ provider: "open-bot-ai", team: false }])
  } finally {
    await view.close()
  }
})

test("members see unavailable managed service without editing shared settings", async () => {
  const view = await render({
    locked: true,
    provider: "open-bot-ai",
    availability: () => "unsupported",
  })
  try {
    expect(view.host.textContent).toContain("ne propose pas la recherche Web")
    expect(view.host.textContent).toContain("administrateur")
    expect(view.host.querySelector("select,input")).toBeNull()
    expect(view.host.querySelectorAll("button")).toHaveLength(1)
    await view.click("Vérifier à nouveau")
    expect(view.writes).toHaveLength(0)
  } finally {
    await view.close()
  }
})

test("a failed save unlocks the editor and keeps changes until cancelled", async () => {
  const { act } = await import("react")
  const pending = Promise.withResolvers<Response>()
  const view = await render({ put: () => pending.promise })
  try {
    await view.fill(0, "replacement")
    await view.save()
    expect(view.host.textContent).toContain("Saving…")
    expect(
      view.host.querySelector(":is(select, input, button):enabled"),
    ).toBeNull()
    await act(async () =>
      pending.resolve(Response.json({ error: "failed" }, { status: 500 })),
    )
    expect(view.host.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not save",
    )
    expect(view.saveButton().disabled).toBeFalse()
    expect(dirtyForms.hasDirty()).toBeTrue()
    await view.click("Cancel")
    expect(view.host.querySelector('[role="alert"]')).toBeNull()
    expect(view.host.querySelector("input")?.value).toBe("")
    expect(dirtyForms.hasDirty()).toBeFalse()
  } finally {
    await view.close()
  }
})

test("a managed availability conflict requires a fresh check before retrying", async () => {
  const view = await render({
    put: async () =>
      Response.json({ error: "managed_unavailable" }, { status: 409 }),
  })
  try {
    await view.select("open-bot-ai")
    await view.save()
    expect(view.host.textContent).toContain("Could not verify")
    expect(view.saveButton().disabled).toBeTrue()
    await view.click("Check again")
    expect(view.saveButton().disabled).toBeFalse()
    expect(view.writes).toHaveLength(1)
  } finally {
    await view.close()
  }
})
