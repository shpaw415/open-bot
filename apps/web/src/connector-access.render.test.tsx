import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { ConnectorAccess } from "./ConnectorAccess"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "https://dashboard.test/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")

const chat = {
  id: "instance/chat",
  binding: "chat-binding",
  kind: "chat",
  execution: "inference",
  destination: "Instance · Demo",
}
const desktop = {
  ...chat,
  id: "desktop/default",
  binding: "desk",
  execution: "desktop",
}
const consumer = { plugin: "notes", revision: "notes:1", scopes: ["chat"] }
const catalog = { models: [chat, desktop], consumers: [consumer], grants: [] }
const grant = {
  id: "first",
  plugin: consumer.plugin,
  model: chat.id,
  mode: chat.execution,
  calls: 3,
  tokens: 29,
  expires: Date.now() + 60000,
}

const host = document.createElement("div")
let root: ReturnType<typeof createRoot>
const mockRequests = () =>
  spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"))
let request: ReturnType<typeof mockRequests>
beforeEach(() => {
  request = mockRequests()
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  request.mockRestore()
  await act(async () => root.unmount())
  host.remove()
})
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

function button(label: string) {
  const match = Array.from(host.querySelectorAll("button")).find(
    (b) => b.textContent === label,
  )
  if (!match) throw new Error(`Missing button ${label}`)
  return match
}
const click = (label: string) => act(async () => button(label).click())
const render = (fr = false) =>
  act(async () => root.render(<ConnectorAccess fr={fr} />))
const respond = (data: object) =>
  request.mockResolvedValueOnce(Response.json(data))
const select = (field: HTMLSelectElement, value: string) =>
  act(async () => {
    field.value = value
    field.dispatchEvent(new Event("change", { bubbles: true }))
  })

test("access loads on demand, supports retry and keeps existing grants revocable without models", async () => {
  await render(true)
  expect(request).not.toHaveBeenCalled()
  expect(host.querySelector("h2")?.textContent).toBe("Accès aux modèles IA")
  expect(host.textContent).toContain("facturées")
  expect(host.querySelector("fieldset")).toBeNull()
  request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  await click("Gérer les accès")
  expect(host.querySelector('[role="alert"]')).not.toBeNull()

  respond({
    models: [],
    consumers: [],
    grants: [grant],
    desktopAvailable: false,
  })
  await click("Gérer les accès")
  expect(request).toHaveBeenCalledWith("/api/providers/grants", {
    cache: "no-store",
  })
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(host.textContent).toContain("Catalogue du bureau indisponible")
  expect(host.textContent).toContain("Aucun modèle disponible")
  expect(host.querySelectorAll("select")[1]?.disabled).toBe(true)
  expect(button("Autoriser").disabled).toBe(true)
  expect(host.querySelector("li")?.textContent).toContain(
    "3 appels · 29 jetons · Expiration",
  )
  expect(host.querySelector("time")?.dateTime).toBe(
    new Date(grant.expires).toISOString(),
  )
  respond({ ok: true })
  respond(catalog)
  await click("Révoquer")
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({
    action: "revoke",
    id: grant.id,
  })
  expect(host.querySelector("li")).toBeNull()
})

test("plugin grants disclose the destination and respect revision, scopes, self-exclusion and lifetime", async () => {
  await render(true)
  respond({
    ...catalog,
    consumers: [
      consumer,
      { plugin: "images", revision: "images:1", scopes: ["media"] },
    ],
    models: [
      chat,
      desktop,
      { ...chat, binding: "self", plugin: consumer.plugin },
      { ...chat, binding: "embed", kind: "embedding" },
      { ...chat, binding: "sandbox", execution: "sandbox" },
    ],
  })
  await click("Gérer les accès")
  const [app, model, duration] = host.querySelectorAll("select")
  expect(
    Array.from(
      host.querySelectorAll("label"),
      (l) => l.firstChild?.textContent,
    ),
  ).toEqual(["Application", "Modèle", "Durée"])
  await select(app, "images:1")
  expect(host.textContent).toContain("Aucun modèle compatible")
  expect(model.disabled).toBe(true)
  await select(app, consumer.revision)
  expect(Array.from(model.options, (option) => option.value)).toEqual([
    "",
    chat.binding,
  ])
  await select(model, chat.binding)
  expect(host.querySelector("fieldset code")?.textContent).toBe(
    chat.destination,
  )
  expect(Array.from(duration.options, (option) => option.value)).toEqual([
    "5",
    "15",
    "60",
    "1440",
  ])
  await select(duration, "1440")
  respond({ model: chat.id })
  respond({ ...catalog, grants: [grant] })
  await click("Autoriser")
  const [url, init] = request.mock.calls[1]
  expect(url).toBe("/api/providers/grants")
  expect(init?.method).toBe("POST")
  expect(JSON.parse(String(init?.body))).toEqual({
    action: "grant",
    plugin: consumer.plugin,
    revision: consumer.revision,
    binding: chat.binding,
    minutes: 1440,
    confirmDesktop: false,
  })
  expect(host.querySelector("output")?.textContent).toBe("Accès accordé")
  expect(document.activeElement).toBe(host.querySelector("output"))
  expect(host.querySelector("dd")?.textContent).toBe(chat.id)
  expect(host.textContent).not.toContain("Masquer")
  expect(button("Autoriser").disabled).toBe(true)
})

test("changing selections or losing a binding clears desktop consent and a stale plugin cannot become an external key", async () => {
  await render()
  respond(catalog)
  await click("Manage access")
  const [app, model, duration] = host.querySelectorAll("select")
  const confirm = () =>
    host.querySelector<HTMLInputElement>('input[type="checkbox"]')
  await select(model, desktop.binding)
  await act(async () => confirm()?.click())
  expect(button("Grant access").disabled).toBe(false)
  await select(model, chat.binding)
  await select(duration, "60")
  await select(model, desktop.binding)
  expect(duration.value).toBe("15")
  expect(confirm()?.checked).toBe(false)
  await act(async () => confirm()?.click())
  respond({ ...catalog, models: [chat] })
  await click("Refresh")
  respond(catalog)
  await click("Refresh")
  expect(model.value).toBe("")
  expect(confirm()).toBeNull()
  expect(button("Grant access").disabled).toBe(true)

  await select(app, consumer.revision)
  await select(model, chat.binding)
  respond({ ...catalog, consumers: [{ ...consumer, revision: "notes:2" }] })
  await click("Refresh")
  expect(app.value).toBe(consumer.revision)
  expect(app.selectedOptions[0].disabled).toBe(true)
  expect(host.textContent).toContain("Choose an application again")
  expect(button("Grant access").disabled).toBe(true)
  await select(app, "")
  expect(model.value).toBe("")
  expect(model.disabled).toBe(false)
  expect(request.mock.calls.every(([, init]) => !init?.body)).toBe(true)
})

test("the one-time key survives a failed follow-up refresh and Hide removes it from the DOM", async () => {
  await render()
  respond(catalog)
  await click("Manage access")
  await select(host.querySelectorAll("select")[1], chat.binding)
  const pending = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(pending.promise)
  request.mockResolvedValueOnce(new Response(null, { status: 503 }))
  await click("Grant access")
  expect(host.querySelector("fieldset")?.disabled).toBe(true)
  expect(button("Loading…").disabled).toBe(true)
  expect(button("Grant access").disabled).toBe(true)
  const other = document.createElement("button")
  host.after(other)
  other.focus()
  await act(async () =>
    pending.resolve(Response.json({ model: chat.id, token: "secret-once" })),
  )
  expect(document.activeElement).toBe(other)
  other.remove()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not refresh",
  )
  expect(host.textContent).toContain("shown only once")
  expect(Array.from(host.querySelectorAll("dd"), (d) => d.textContent)).toEqual(
    [chat.id, `${location.origin}/api/ai/v1`, "secret-once"],
  )
  await click("Hide")
  expect(host.innerHTML).not.toContain("secret-once")
  expect(host.querySelector("dd")?.textContent).toBe(chat.id)
  respond(catalog)
  await click("Refresh")
  expect(host.querySelector("dl")).toBeNull()
})
