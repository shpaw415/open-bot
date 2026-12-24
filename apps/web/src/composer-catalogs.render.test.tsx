import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, expect, jest, test } from "bun:test"
import { act } from "react"
import { useComposerCatalogs } from "./composer-catalogs"
import type { EventStream } from "./hooks"

const registered = !GlobalRegistrator.isRegistered
if (registered) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(() => {
  if (registered) GlobalRegistrator.unregister()
})
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")

test("composer catalogs survive thread switches, bound retries and refresh on changes and reconnect", async () => {
  const root = createRoot(document.createElement("div"))
  const original = globalThis.fetch
  let listener: Parameters<EventStream["subscribe"]>[0] | undefined
  const subscribe: EventStream["subscribe"] = fn => {
    listener = fn
    return () => { listener = undefined }
  }
  let result!: ReturnType<typeof useComposerCatalogs>
  let account: string | null = "a"
  let reconnects = 0
  let modelReads = 0
  let cronReads = 0
  let available = false
  function Probe({ loading }: { loading: boolean }) {
    result = useComposerCatalogs(account, loading, { subscribe, reconnects })
    return null
  }
  const render = (loading = false) => act(async () => root.render(<Probe loading={loading} />))
  const advance = (ms: number) => act(async () => { jest.advanceTimersByTime(ms) })
  jest.useFakeTimers()
  globalThis.fetch = (async (path: string) => {
    if (path === "/api/cron") {
      cronReads++
      return Response.json([{ id: account }])
    }
    if (path !== "/api/models?passive=1") throw new Error("unexpected request")
    modelReads++
    return Response.json({ models: available ? [{ providerID: "p", modelID: account }] : [] })
  }) as typeof fetch
  try {
    await render(true)
    await advance(2000)
    expect([modelReads, cronReads]).toEqual([0, 0])
    await render()
    await advance(1500)
    expect([modelReads, cronReads]).toEqual([1, 1])
    await render(true)
    await render()
    await advance(2000)
    expect([modelReads, cronReads]).toEqual([1, 1])
    for (const ms of [3000, 10_000, 20_000, 120_000]) await advance(ms)
    expect([modelReads, cronReads]).toEqual([4, 1])
    expect(result.modelsError).toBe("no-accounts")
    available = true
    await act(async () => { listener?.({ type: "models.changed" }) })
    expect(result.models[0].modelID).toBe("a")
    await act(async () => { listener?.({ type: "cron.changed" }) })
    await advance(300)
    expect([modelReads, cronReads]).toEqual([5, 2])
    reconnects++
    await render()
    expect([modelReads, cronReads]).toEqual([6, 3])
    account = null
    await render()
    await advance(60_000)
    expect(result.models).toEqual([])
    expect(result.cronJobs).toEqual([])
    expect([modelReads, cronReads]).toEqual([6, 3])
    account = "b"
    await render()
    await advance(1500)
    expect(result.models[0].modelID).toBe("b")
    expect(result.cronJobs[0].id).toBe("b")
  } finally {
    await act(async () => root.unmount())
    jest.useRealTimers()
    globalThis.fetch = original
  }
})
