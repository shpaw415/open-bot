import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
const { TeamTab } = await import("./admin/TeamTab")
afterAll(async () => { if (own) await GlobalRegistrator.unregister() })

test("Team polls a background apply and retries saved settings without posting credentials", async () => {
  const original = globalThis.fetch
  const socket = globalThis.WebSocket
  Object.assign(globalThis, {WebSocket: class extends EventTarget { close() {} }})
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  const writes: unknown[] = []
  const counts = {applied:0, pending:0, unchanged:0, failed:0, applying:false}
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith("/team/apply")) {
      if (init?.method === "POST") writes.push(init.body ?? null)
      return Response.json({receipt:{...counts, pending:writes.length ? 0 : 1, applied:writes.length}})
    }
    return Response.json({config:{mode:"team", providers:{}}, keys:[], catalog:[], users:[], receipt:{...counts, applying:true}})
  }) as typeof fetch
  try {
    await act(async () => root.render(<TeamTab adminBusy={false} onFactoryReset={async () => {}} />))
    expect(document.body.textContent).toContain("Applying desktop changes")
    await act(async () => { await Bun.sleep(2150) })
    expect(document.body.textContent).toContain("1 pending")
    const retry = [...document.querySelectorAll("button")].find(b => b.textContent === "Retry apply")
    await act(async () => retry!.click())
    expect(writes).toEqual([null])
    expect(document.body.textContent).toContain("1 applied")
    expect(document.body.textContent).not.toContain("Retry apply")
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = original
    globalThis.WebSocket = socket
  }
})
