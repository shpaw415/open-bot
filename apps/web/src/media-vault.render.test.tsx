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

test("denied or deleted albums no longer expose stale previews, links or confirmations", async () => {
  const saved = globalThis.fetch
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const next = Promise.withResolvers<Response>()
  const deleted = Promise.withResolvers<Response>()
  let status = 200
  const view = async (visible = true) =>
    act(async () =>
      root.render(
        <PaneNavContext.Provider
          value={{
            active: true,
            pathname: "/media",
            search: "?album=demo&item=report",
            pushSearch: () => true,
            backOr() {},
          }}
        >
          <MediaVault visible={visible} />
        </PaneNavContext.Provider>,
      ),
    )
  let signal: AbortSignal | null | undefined
  globalThis.fetch = (async (_, init) => {
    signal = init?.signal
    if (status === 0) return next.promise
    if (status === -1) return deleted.promise
    if (status !== 200)
      return Response.json({ error: "unavailable" }, { status })
    return Response.json({
      album: { id: "demo", name: "Old album" },
      items: [
        {
          id: "report",
          albumId: "demo",
          name: "private.txt",
          kind: "file",
          url: "/private",
          title: "Private report",
          sourcePath: "/home/agent/private.txt",
          mime: "text/plain",
          bytes: 3,
          createdAt: 1,
        },
      ],
    })
  }) as typeof fetch
  const click = async (name: string) =>
    act(async () => {
      const button = [...document.querySelectorAll("button")].find(
        (b) =>
          b.textContent?.trim() === name ||
          b.getAttribute("aria-label") === name,
      )
      if (!button) throw Error(name)
      button.click()
    })
  try {
    for (const code of [403, 401, 404]) {
      status = 200
      await view()
      expect(host.querySelector(".mv-view")).toBeTruthy()
      await click("Supprimer private.txt")
      expect(document.body.textContent).toContain("/home/agent/private.txt")
      status = code
      await click("Actualiser")
      expect(host.querySelector("a[download]")).toBeNull()
      expect(document.body.textContent).not.toContain("private.txt")
      expect(document.body.textContent).not.toContain("Old album")
      await view(false)
    }
    status = 200
    await view()
    await click("Supprimer private.txt")
    status = 403
    await click("Supprimer du coffre")
    expect(document.body.textContent).not.toContain("private.txt")
    expect(host.querySelector("a[download]")).toBeNull()
    await view(false)
    status = 200
    await view()
    await click("Supprimer private.txt")
    status = -1
    await click("Supprimer du coffre")
    status = 401
    await click("Actualiser")
    await act(async () =>
      deleted.resolve(Response.json({ sourceDeleted: 0, warnings: [] })),
    )
    expect(document.body.textContent).not.toContain("private.txt")
    await view(false)
    status = 0
    await view()
    await view(false)
    expect(signal?.aborted).toBe(true)
  } finally {
    next.resolve(Response.json({}))
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = saved
  }
})

test("media import bursts refresh once, preserve counts and retire a pending refresh when hidden", async () => {
  const saved = globalThis.fetch
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const slow = Promise.withResolvers<void>()
  let reads = 0
  let emit: ((message: { type: string }) => void) | undefined
  const view = async (visible = true) =>
    act(async () =>
      root.render(
        <PaneNavContext.Provider
          value={{
            active: true,
            pathname: "/media",
            search: "?album=demo",
            pushSearch: () => true,
            backOr() {},
          }}
        >
          <MediaVault
            visible={visible}
            subscribe={(fn) => {
              emit = fn
              return () => {
                emit = undefined
              }
            }}
          />
        </PaneNavContext.Provider>,
      ),
    )
  globalThis.fetch = (async (_input) => {
    reads++
    if (reads === 2) await slow.promise
    return Response.json({
      album: { id: "demo", name: "Test" },
      items: ["file", "video", "model3d", "image", "file"].map((kind, i) => ({
        kind,
        id: String(i),
        url: "/test",
        title: "Test",
        name: "Test",
        bytes: 0,
        createdAt: i,
      })),
    })
  }) as typeof fetch
  try {
    await view()
    expect(host.textContent).toContain("Tout · 5")
    expect(host.textContent).toContain("Fichiers · 2")
    const refresh = () => emit?.({ type: "media.changed" })
    for (let i = 0; i < 20; i++) await act(async () => refresh())
    await act(async () => {
      await Bun.sleep(150)
    })
    expect(reads).toBe(2)
    await act(async () => refresh())
    await act(async () => {
      await Bun.sleep(150)
    })
    expect(reads).toBe(2)
    await act(async () => slow.resolve())
    expect(reads).toBe(3)
    await act(async () => refresh())
    await view(false)
    await act(async () => {
      await Bun.sleep(150)
    })
    expect(reads).toBe(3)
    expect(emit).toBeUndefined()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = saved
  }
})
