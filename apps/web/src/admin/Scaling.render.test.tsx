import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { ScalingView } from "../../../control/src/nodes/scaling-view"

const own = !GlobalRegistrator.isRegistered
if (own)
  GlobalRegistrator.register({ url: "http://127.0.0.1/admin?tab=scaling" })
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})
const { createRoot } = await import("react-dom/client")
const { flushSync } = await import("react-dom")
const { Admin } = await import("../Admin")

const status: ScalingView = {
  paused: false,
  busy: false,
  phase: "draining",
  result: "kept",
  reading: {
    validForMs: 10000,
    hosts: 2,
    minAvailableMiB: 1024,
    waiting: {
      desktop: { count: 1, oldestMs: 500 },
      worker: { count: 2, oldestMs: 80 },
      sandbox: { count: 0, oldestMs: 0 },
    },
    blocked: {
      quota: 1,
      policy: 0,
      database: 1,
      provider: 0,
      storage: 0,
      other: 0,
    },
    costs: {
      currency: "CAD",
      accrued: "49.000000",
      budget: "100.000000",
      projected: "101.000000",
      withCapacity: "110.000000",
      alert: "projected",
    },
  },
}
async function until(ok: () => boolean) {
  for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(5)
  expect(ok()).toBeTrue()
}

function mount(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
) {
  const previous = globalThis.fetch
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    handler(String(url), init)) as typeof fetch
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const render = (enabled: boolean) =>
    flushSync(() => root.render(<Admin meId="test" scalingPilot={enabled} />))
  const pause = () =>
    Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Pause automation",
    )
  const has = (s: string) => !!host.textContent?.includes(s)
  return {
    render,
    pause,
    has,
    close() {
      root.unmount()
      host.remove()
      globalThis.fetch = previous
    },
  }
}
test("admin Scaling appears only on the pilot and shows aggregate waits and spend alerts", async () => {
  const calls: string[] = []
  const ui = mount(async (url) => {
    calls.push(url)
    return Response.json(
      url.endsWith("/scaling") ? status : { users: [], invites: [] },
    )
  })
  try {
    ui.render(true)
    await until(() => ui.has("101.000000"))
    expect(ui.has("Oldest wait 80 ms")).toBeTrue()
    expect(ui.has("quota 1")).toBeTrue()
    expect(ui.has("Projected charges reached the budget")).toBeTrue()
    expect(ui.has("Managed VM · draining")).toBeTrue()
    expect(calls).toEqual(["/api/admin/scaling"])
    ui.render(false)
    expect(ui.has("Scaling")).toBeFalse()
    expect(ui.has("101.000000")).toBeFalse()
  } finally {
    ui.close()
  }
})

test("a delayed read cannot undo a pause receipt and the dashboard never offers resume", async () => {
  const first = Promise.withResolvers<Response>()
  const calls: [string, RequestInit | undefined][] = []
  const paused = { ...status, paused: true, reading: null }
  const ui = mount(async (url, init) => {
    calls.push([url, init])
    return calls.length === 1 ? first.promise : Response.json(paused)
  })
  try {
    ui.render(true)
    await until(() => calls.length === 1)
    flushSync(() => ui.pause()?.click())
    await until(() => ui.has("Paused") && calls.length >= 3)
    expect(calls[1]).toMatchObject([
      "/api/admin/scaling/pause",
      { method: "POST", headers: { "x-open-bot-scaling": "pause" } },
    ])
    expect(calls[0][1]?.signal?.aborted).toBeTrue()
    first.resolve(Response.json(status))
    await Bun.sleep(25)
    expect(ui.pause()?.disabled).toBeTrue()
    expect(ui.has("101.000000")).toBeFalse()
  } finally {
    ui.close()
  }
})

test("costs disappear when the server reading expires between polls", async () => {
  const ui = mount(async () =>
    Response.json({
      ...status,
      reading: { ...status.reading, validForMs: 150 },
    }),
  )
  try {
    ui.render(true)
    await until(() => ui.has("101.000000"))
    await until(() => ui.has("No fresh queue"))
    expect(ui.has("101.000000")).toBeFalse()
  } finally {
    ui.close()
  }
})

test("a successful HTML fallback or malformed reading never reports enabled", async () => {
  for (const body of [
    new Response("<html>Offline</html>"),
    Response.json({ ...status, reading: { ...status.reading, waiting: {} } }),
    Response.json({ ...status, reading: { ...status.reading, costs: {} } }),
  ]) {
    const ui = mount(async () => body)
    try {
      ui.render(true)
      await until(() => ui.has("Scaling status unavailable"))
      expect(ui.has("Enabled")).toBeFalse()
      expect(ui.has("101.000000")).toBeFalse()
    } finally {
      ui.close()
    }
  }
})
