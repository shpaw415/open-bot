import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { dirtyForms } from "./dirty-form"

const ownDom = !GlobalRegistrator.isRegistered
if (ownDom) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
const { TeamTab } = await import("./admin/TeamTab")
afterAll(async () => {
  if (ownDom) await GlobalRegistrator.unregister()
})

async function fixture(check: (writes: unknown[]) => Promise<void>) {
  const original = globalThis.fetch
  const writes: unknown[] = []
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const settings = {
    mediaSnapshotCapMb: 1024,
    mediaSnapshotUsedBytes: 0,
    mediaVaultCapMb: 3072,
    mediaVaultUsedBytes: 0,
    desktopDiskMaxGb: 0,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.body) writes.push(JSON.parse(String(init.body)))
    if (String(input).endsWith("/settings"))
      return Response.json({
        ...settings,
        ...(init?.body ? JSON.parse(String(init.body)) : {}),
      })
    if (String(input).endsWith("/quotas"))
      return Response.json({ default: null, behavior: "block", users: [] })
    if (String(input).endsWith("/keys"))
      return Response.json({ keys: [{ slug: "one", hasKey: true }] })
    return Response.json({
      config: { mode: "personal", providers: {} },
      keys: [],
      catalog: ["one", "two"].map((id) => ({
        id,
        label: id,
        usedBy: [],
        fields: [{ id: "apiKey", label: "Key", secret: true }],
      })),
    })
  }) as typeof fetch
  try {
    await act(async () =>
      root.render(
        <TeamTab
          adminBusy={false}
          onFactoryReset={async () => {
            throw new Error("Unexpected reset")
          }}
        />,
      ),
    )
    await check(writes)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = original
  }
}
async function expand(name: string) {
  const panel = [...document.querySelectorAll("details")].find((el) =>
    el.querySelector("summary")?.textContent?.startsWith(name),
  )
  if (!panel) throw new Error(name)
  await act(async () => {
    panel.open = true
    panel.dispatchEvent(new Event("toggle"))
  })
  return [...panel.querySelectorAll("input")]
}
function button(text: string) {
  const el = [...document.querySelectorAll("button")].find(
    (node) => node.textContent === text,
  )
  if (!el) throw new Error(text)
  return el
}
async function edit(input: HTMLInputElement | undefined, value: string) {
  if (!input) throw new Error("Missing input")
  await act(async () => {
    // React may have loaded before happy-dom in the combined Bun suite.
    const key = Object.keys(input).find((k) => k.startsWith("__reactProps$"))
    if (!key) throw new Error("Missing React input props")
    input.value = value
    const props = Reflect.get(input, key)
    props.onChange({ currentTarget: input, target: input })
  })
}
test("saving one shared key sends its own credential and preserves unrelated drafts", () =>
  fixture(async (writes) => {
    await expand("Shared keys")
    const [one] = await expand("one"),
      [two] = await expand("two")
    await edit(one, "example-a")
    await edit(two, "example-b")
    expect(dirtyForms.hasDirty()).toBe(true)
    expect(button("Import my keys and settings").disabled).toBe(true)
    await act(async () => button("Save one key").click())
    expect(writes).toEqual([{ slug: "one", apiKey: "example-a" }])
    expect(one?.value).toBe("")
    expect(two?.value).toBe("example-b")
    await act(async () => button("Cancel").click())
    expect(dirtyForms.hasDirty()).toBe(false)
  }))
test("storage rejects tiny sizes and requires confirmation before clearing, preserving other drafts", () =>
  fixture(async (writes) => {
    const [snapshots, vault] = await expand("Host storage")
    await edit(vault, "6")
    await edit(snapshots, "0.0001")
    await act(async () => button("Save Chat snapshots").click())
    expect(writes).toEqual([])
    await edit(snapshots, "0")
    await act(async () => button("Save Chat snapshots").click())
    expect(writes).toEqual([])
    await act(async () => button("Disable and clear").click())
    expect(writes).toEqual([{ mediaSnapshotCapMb: 0 }])
    expect(vault?.value).toBe("6")
  }))
