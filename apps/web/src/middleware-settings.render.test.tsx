import { afterAll, expect, spyOn, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MiddlewareSettings } from "./middleware-settings"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

async function change(field: HTMLSelectElement | HTMLInputElement, value: string) {
  await act(async () => {
    field.value = value
    field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }))
  })
}

test("middleware saves explicit scoped consent and preserves other drafts across refresh and PUT", async () => {
  const host = document.createElement("div")
  const root = createRoot(host)
  const plugins = ["one", "two"].map(pluginId => ({
    pluginId, installId: `install-${pluginId}`, digest: "current", name: pluginId, enabled: true,
    permissions: { read: true, modify: true, events: ["beforeSend"] },
    settings: { enabled: false, scope: "all", target: "", failure: "block", priority: 50 },
    last: { event: "beforeSend", action: "allow", ms: 23, at: Date.now() },
  }))
  const writes: unknown[] = []
  const mock = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
    if (String(url).endsWith("/api/thread-dirs")) return Response.json({ dirs: [{ id: "d1", name: "Work" }] })
    if (!String(url).endsWith("/api/message-middleware")) throw Error("unexpected request")
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body))
      writes.push(body)
      if (writes.length === 1) return Response.json({ error: "conflict" }, { status: 409 })
      plugins[0]!.settings = body.settings
    }
    return Response.json({ plugins })
  }) as typeof fetch)
  try {
    await act(async () => root.render(<MiddlewareSettings active />))
    const one = host.querySelectorAll("fieldset")[0]!
    const two = host.querySelectorAll("fieldset")[1]!
    const toggle = one.querySelector("input")!
    const save = one.querySelector("button")!
    expect(toggle.checked).toBe(false)
    expect(one.textContent).toContain("read message content")
    expect(one.textContent).toContain("modify messages")
    expect(one.textContent).not.toContain("cancel messages")
    expect(one.textContent).toContain("beforeSend · allow · 23 ms")
    await act(async () => toggle.click())
    await change(one.querySelector("select")!, "folder")
    expect(save.disabled).toBe(true)
    expect(one.querySelector("datalist option")?.getAttribute("value")).toBe("d1")
    await change(one.querySelector<HTMLInputElement>("input[list]")!, "d1")
    await change(one.querySelectorAll("select")[1]!, "skip")
    const priority = one.querySelector<HTMLInputElement>('input[type="number"]')!
    for (const bad of ["101", "-1", "1.5", ""]) {
      await change(priority, bad)
      expect(save.disabled).toBe(true)
    }
    await change(priority, "0")
    await change(two.querySelector<HTMLInputElement>('input[type="number"]')!, "100")
    await act(async () => root.render(<MiddlewareSettings active={false} />))
    await act(async () => root.render(<MiddlewareSettings active />))
    expect(writes).toHaveLength(0)
    await act(async () => save.click())
    expect(one.querySelector('[role="alert"]')).not.toBeNull()
    expect(toggle.checked).toBe(true)
    await act(async () => save.click())
    expect(writes[1]).toEqual({ pluginId: "one", installId: "install-one", digest: "current",
      settings: { enabled: true, scope: "folder", target: "d1", failure: "skip", priority: 0 } })
    expect(one.textContent).toContain("Saved")
    expect(two.textContent).toContain("Unsaved changes")
    expect(two.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe("100")
  } finally {
    mock.mockRestore()
    await act(async () => root.unmount())
  }
})
