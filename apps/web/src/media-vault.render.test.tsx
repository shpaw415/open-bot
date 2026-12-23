import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { PaneNavContext } from "./back-nav"
import { MediaVault } from "./MediaVault"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})
test("late album response cannot replace a retried deep link; original deletion resets on cancel", async () => {
  const orig = globalThis.fetch
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const writes: string[] = []
  const changes: unknown[] = []
  const slow = Promise.withResolvers<Response>()
  let retry = false
  globalThis.fetch = (async (input, init) => {
    if (init?.method === "DELETE") {
      writes.push(String(input))
      return Response.json({ sourceDeleted: 0, warnings: [] })
    }
    if (String(input).includes("/slow/")) return slow.promise
    if (!retry) return Response.json({ error: "offline" }, { status: 503 })
    return Response.json({
      album: { id: "demo", name: "Demo" },
      items: writes.length
        ? []
        : [
            {
              id: "doc",
              albumId: "demo",
              kind: "file",
              name: "doc.pdf",
              title: "Doc",
              mime: "application/pdf",
              createdAt: 1,
              bytes: 256,
              url: "/doc",
              sourcePath: "/home/agent/doc.pdf",
            },
          ],
    })
  }) as typeof fetch
  const render = async (search: string) =>
    act(async () =>
      root.render(
        <PaneNavContext.Provider
          value={{
            active: true,
            pathname: "/media",
            search,
            pushSearch: (patch) => {
              changes.push(patch)
              return true
            },
            backOr: () => {},
          }}
        >
          <MediaVault />
        </PaneNavContext.Provider>,
      ),
    )
  const click = async (label: string) =>
    act(async () => {
      const btn = [...document.querySelectorAll("button")].find(
        (b) =>
          b.textContent?.trim() === label ||
          b.getAttribute("aria-label") === label,
      )
      if (!btn) throw Error(label)
      btn.click()
    })
  try {
    await render("?album=slow")
    await render("?album=demo&item=doc")
    expect(changes).toEqual([])
    expect(host.querySelector("[data-dashboard-ready]")).toBeNull()
    retry = true
    await click("Réessayer")
    await act(async () =>
      slow.resolve(Response.json({ album: { id: "slow" }, items: [] })),
    )
    expect(host.querySelector("[data-dashboard-ready]")).toBeTruthy()
    expect(host.querySelector(".mv-view")?.textContent).toContain("doc.pdf")
    await click("Supprimer doc.pdf")
    const check = () =>
      document.querySelector<HTMLInputElement>("input[type=checkbox]")
    await act(async () => check()?.click())
    expect(check()?.checked).toBe(true)
    await click("Annuler")
    await click("Supprimer doc.pdf")
    expect(check()?.checked).toBe(false)
    await click("Supprimer du coffre")
    expect(writes).toEqual(["/api/media/items/doc"])
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = orig
  }
})
