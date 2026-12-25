import { expect, test } from "bun:test"
import { act } from "react"
import { PluginsProvider } from "./plugin-ui"
import { setupReactDom } from "./test-support/react-dom"
import { Workers } from "./Workers"
import {
  period,
  target as roomTarget,
  wire,
} from "./worker-room-client.test-support"

const dom = setupReactDom()
const original = globalThis.fetch
const provider = { plugin: "order-ledger", revision: "2" }
const target = { plugin: "order-intake", revision: "1" }
const item = {
  ...target,
  name: "Order intake",
  version: "1",
  enabled: true,
  digest: "a".repeat(64),
  placement: { id: "group-1", peers: [provider.plugin], health: "asleep" },
  route: {
    path: "/worker-hooks/v1/alice/order-intake/orders",
    secured: true,
    binding: "LEDGER",
    operation: "record",
    providers: [provider],
    grant: { provider, id: "grant-1" },
  },
}

async function mount(
  overview: unknown,
  run: (
    el: HTMLDivElement,
    click: (label: string) => Promise<void>,
    requests: string[],
  ) => Promise<void>,
  fr = false,
  refusal?: "rejected" | "ambiguous",
) {
  const { createRoot } = await dom
  const el = document.createElement("div")
  document.body.appendChild(el)
  const root = createRoot(el)
  const socket = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket
  const confirm = window.confirm
  const requests: string[] = []
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url)
    requests.push(path)
    if (path === "/api/plugins/installed") return Response.json({ plugins: [] })
    if (path !== "/api/worker-pilot") return Response.json({}, { status: 404 })
    if (!init?.body) return Response.json(overview)
    const body = JSON.parse(String(init.body))
    requests.push(JSON.stringify(body))
    switch (body.action.op) {
      case "receipts":
        return Response.json({
          deliveries: [{ receipt: "test-receipt", at: Date.now() }],
        })
      case "rotate":
        return Response.json({ secret: "disclosed-once" })
      case "rollback":
      case "activate":
        if (refusal === "rejected")
          return Response.json({ error: "stale" }, { status: 409 })
        if (refusal === "ambiguous") throw Error("lost reply")
        return Response.json({ state: "running" })
      case "progress":
        return Response.json({ state: "completed" })
      default:
        return Response.json({})
    }
  }) as typeof fetch
  window.confirm = () => true
  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="alice">
          <Workers fr={fr} onSites={() => {}} />
        </PluginsProvider>,
      ),
    )
    await act(async () => {
      await Bun.sleep(30)
    })
    await run(
      el,
      async (label) => {
        const btn = Array.from(el.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === label,
        )
        if (!btn) throw Error(`No button ${label}`)
        await act(async () => {
          btn.click()
          await Bun.sleep(
            label === "Activer la version vérifiée" ||
              label.startsWith("Revenir à")
              ? 260
              : 20,
          )
        })
      },
      requests,
    )
    expect(requests.filter((s) => s.startsWith("/worker-hooks/"))).toEqual([])
  } finally {
    await act(async () => root.unmount())
    el.remove()
    globalThis.WebSocket = socket
    window.confirm = confirm
    globalThis.fetch = original
  }
}

test("Worker-only account can inspect receipts and safely rotate without a page server or order probe", async () => {
  await mount(
    { installed: [item], staged: [] },
    async (el, click, requests) => {
      expect(requests).not.toContain("/api/pages")
      expect(requests.filter((r) => r === "/api/worker-pilot")).toHaveLength(1)
      expect(el.textContent).toContain("Shared with order-ledger")
      expect(el.textContent).toContain("Idle")
      expect(
        el.querySelector('[data-ob-ui-protected="true"]')?.textContent,
      ).toContain(item.route.path)
      await click("View receipts")
      expect(el.textContent).toContain("test-receipt")
      window.confirm = () => false
      await click("Rotate secret")
      expect(requests.some((r) => r.includes('"rotate"'))).toBeFalse()
      window.confirm = () => true
      await click("Rotate secret")
      expect(requests).toContain(
        JSON.stringify({
          confirmed: true,
          action: { op: "rotate", target, connection: "group-1" },
        }),
      )
      expect(
        el.querySelector<HTMLInputElement>("[data-ob-secret] input")?.value,
      ).toBe("disclosed-once")
      await click("Dismiss")
      expect(el.querySelector("[data-ob-secret]")).toBeNull()
      await click("Revoke access")
      expect(requests).toContain(
        JSON.stringify({
          confirmed: true,
          action: { op: "revoke", target, grant: "grant-1" },
        }),
      )
    },
  )
})

test("French deployment approval uses a distinct activation receipt and shows a Worker empty state", async () => {
  await mount(
    {
      installed: [],
      staged: [
        {
          plugin: "order-intake",
          version: "2",
          digest: "reviewed",
          id: "frozen",
          parent: null,
        },
      ],
    },
    async (el, click, requests) => {
      expect(el.textContent).toContain("Aucun Worker installé")
      await click("Activer la version vérifiée")
      const commands = requests
        .filter((s) => s.startsWith("{"))
        .map((s) => JSON.parse(s).action)
      expect(commands.map((c) => c.op)).toEqual(["activate", "progress"])
      expect(commands[1].operationId).toBe(commands[0].operationId)
      expect(commands[0].candidate.id).toBe("frozen")
    },
    true,
  )
})

for (const outcome of ["rejected", "ambiguous"] as const)
  test(`activation recovery when the response is ${outcome}`, async () => {
    await mount(
      {
        installed: [],
        staged: [
          {
            plugin: "order-intake",
            version: "2",
            digest: "reviewed",
            id: "frozen",
            parent: null,
          },
        ],
      },
      async (el, click, requests) => {
        await click("Activer la version vérifiée")
        expect(el.textContent?.includes("Vérifier l’état")).toBe(
          outcome === "ambiguous",
        )
        await click(outcome === "ambiguous" ? "Vérifier l’état" : "Actualiser")
        const commands = requests
          .filter((s) => s.startsWith("{"))
          .map((s) => JSON.parse(s).action)
        expect(commands.filter((c) => c.op === "activate")).toHaveLength(1)
        if (outcome === "ambiguous")
          expect(commands[1].operationId).toBe(commands[0].operationId)
        expect(el.textContent).not.toContain("Activation en cours")
        expect(el.textContent).toContain("Activer la version vérifiée")
      },
      true,
      outcome,
    )
  })

test("a legacy endpoint response cannot enable Worker actions", async () => {
  await mount(
    { enabled: true, path: "/hooks/demo" },
    async (el, _, requests) => {
      expect(requests).not.toContain("/api/pages")
      expect(el.textContent).toContain("Worker status unavailable")
      expect(el.textContent).not.toContain("Rotate secret")
      expect(requests.some((r) => r.includes('"confirmed"'))).toBe(false)
    },
  )
})

test("room approvals, alarm cancellation and revocation use the displayed room and revision", async () => {
  const roomTarget = { plugin: "room-counter", revision: "v2" }
  const rooms = [
    { room: "green", period: null, approval: "revoked", status: "paused" },
    {
      room: "red",
      period: "active",
      approval: "current",
      status: "scheduled",
      due: Date.now(),
      alarms: true,
    },
    {
      room: "blue",
      period: "failed",
      approval: "retry",
      status: "failed",
      attempts: 5,
      alarms: true,
    },
  ]
  await mount(
    {
      installed: [
        {
          ...roomTarget,
          name: "Room counter",
          version: "1",
          enabled: true,
          digest: "a".repeat(64),
          rooms,
        },
      ],
      staged: [],
    },
    async (el, click, requests) => {
      expect(el.textContent).toContain("rooms.v1")
      expect(el.textContent).toContain("Alarm paused")
      expect(el.textContent).toContain("Alarm failed")
      expect(el.textContent).toContain("Attempts 5")
      expect(el.textContent).not.toContain("Use dedicated process")
      window.confirm = () => false
      await click("Authorize room and alarm")
      expect(requests.some((s) => s.includes("grantRoom"))).toBeFalse()
      window.confirm = () => true
      await click("Authorize room and alarm")
      await click("Cancel alarm")
      await click("Revoke room access")
      await click("Renew access and alarm")
      expect(
        requests
          .filter((r) => r.startsWith("{"))
          .map((r) => JSON.parse(r).action),
      ).toEqual([
        {
          op: "grantRoom",
          target: roomTarget,
          room: "green",
          approval: "revoked",
          period: null,
          alarms: true,
        },
        {
          op: "cancelAlarm",
          target: roomTarget,
          room: "green",
          approval: "revoked",
          period: null,
        },
        { op: "revokeRoom", target: roomTarget, room: "red", period: "active" },
        {
          op: "grantRoom",
          target: roomTarget,
          room: "blue",
          approval: "retry",
          period: "failed",
          alarms: true,
        },
      ])
    },
  )
})

test("owner explicitly joins a live room, sees confirmed counts and disconnects a chosen client", async () => {
  const other = crypto.randomUUID()
  const room = {
    room: "blue",
    period,
    alarms: true,
    live: { connections: [{ id: other, backlog: 32 }] },
  }
  const status = {
    ...roomTarget,
    name: "Live room",
    socket: true,
    enabled: true,
    digest: "a".repeat(64),
    rooms: [room],
  }
  const { Socket, sockets } = wire()
  await mount(
    { installed: [status], staged: [] },
    async (el, click, requests) => {
      globalThis.WebSocket = Socket
      expect(el.textContent).toContain("WebSocket")
      expect(el.textContent).toContain("32 bytes queued")
      expect(sockets).toHaveLength(0)
      await click("Join room")
      const first = sockets[0]
      expect(el.textContent).not.toContain("Add 1")
      await act(async () => first.connect())
      expect(el.textContent).toContain("Live count 7")
      await click("Add 1")
      expect(el.textContent).toContain("Increment unconfirmed")
      const command = first.sent[1]
      if (command.type !== "increment") throw Error("expected increment")
      await act(async () => {
        first.receive({
          type: "receipt",
          eventId: command.eventId,
          sequence: 3,
        })
        first.batch(3, 8)
      })
      expect(el.textContent).toContain("Live count 8")
      expect(el.textContent).not.toContain("Increment unconfirmed")
      window.confirm = () => false
      await click("Disconnect client")
      expect(requests.some((s) => s.includes("disconnectRoom"))).toBeFalse()
      window.confirm = () => true
      await click("Disconnect client")
      expect(
        requests
          .filter((r) => r.startsWith("{"))
          .map((r) => JSON.parse(r).action),
      ).toEqual([
        {
          op: "disconnectRoom",
          target: roomTarget,
          period,
          room: "blue",
          connection: other,
        },
      ])
      expect(sockets).toHaveLength(1)
      expect(el.textContent).toContain("Live count 8")
      room.period = crypto.randomUUID()
      await click("Refresh")
      expect(first.readyState).toBe(3)
      expect(el.textContent).not.toContain("Live count 8")
      expect(el.textContent).toContain("Join room")
      await click("Join room")
    },
  )
  expect(sockets[1].readyState).toBe(3)
})

test("French activation and grant confirmations disclose owner WebSocket access", async () => {
  const candidate = {
    ...roomTarget,
    id: "staged",
    version: "2",
    digest: "d",
    namespace: "rooms.v1",
    socket: true,
  }
  const status = {
    ...roomTarget,
    socket: true,
    name: "Live room",
    enabled: true,
    digest: "d",
    rooms: [{ room: "blue", approval: "revoked", period: null }],
  }
  await mount(
    { installed: [status], staged: [candidate] },
    async (_el, click, requests) => {
      const prompts: string[] = []
      window.confirm = (message) => {
        prompts.push(String(message))
        return false
      }
      await click("Activer la version vérifiée")
      await click("Autoriser le salon et l’alarme")
      expect(prompts).toHaveLength(2)
      for (const p of prompts) expect(p).toContain("WebSocket")
      expect(requests.some((s) => s.startsWith("{"))).toBeFalse()
    },
    true,
  )
})

test("the overview counts actual deployments separately from staged bundles", async () => {
  await mount(
    {
      installed: [
        item,
        {
          ...provider,
          name: "Ledger",
          version: "1",
          enabled: false,
          digest: "d",
        },
      ],
      staged: [{ ...target, id: "staged", version: "2", digest: "e" }],
    },
    async (el) => {
      expect(
        [...el.querySelectorAll("dl > div")].map((row) => row.textContent),
      ).toEqual(["Installed2", "Enabled1", "Paused1", "Ready to activate1"])
      expect(el.textContent).toContain("SQLite provider")
      expect(el.textContent).not.toContain("Cold starts")
    },
  )
})

test("losing owner access removes prior operation details and controls", async () => {
  const staged = [{ ...target, id: "staged", version: "2", digest: "e" }]
  await mount({ installed: [item], staged }, async (el, click) => {
    const get = globalThis.fetch
    let operation = ""
    globalThis.fetch = (async (input, init) => {
      if (!init?.body) return get(input, init)
      operation = JSON.parse(String(init.body)).action.operationId
      return Response.json({ state: "unknown" })
    }) as typeof fetch
    await click("Activate reviewed bundle")
    expect(operation).toBeTruthy()
    expect(el.textContent).toContain(operation)
    globalThis.fetch = (async (_input) =>
      Response.json({}, { status: 404 })) as typeof fetch
    await click("Refresh")
    expect(el.textContent).toContain("Worker management is unavailable")
    expect(el.textContent).not.toContain(operation)
    expect(el.textContent).not.toContain("Rotate secret")
  })
})

test("Workers warns about an interrupted promotion after reload", async () => {
  const id = crypto.randomUUID()
  await mount(
    { installed: [item], staged: [], latest: { id, state: "unknown" } },
    async (el, _, requests) => {
      expect(el.textContent).toContain("Interrupted")
      expect(el.textContent).toContain(id)
      expect(requests.some((r) => r.includes('"activate"'))).toBeFalse()
    },
  )
})

test("rollback, discard and permanent removal submit only confirmed versions", async () => {
  const previous = {
    plugin: item.plugin,
    id: "previous",
    parent: item.revision,
    digest: "9".repeat(64),
    version: "0.8.0",
  }
  const pending = {
    id: "pending",
    digest: "c".repeat(64),
    plugin: "pending-worker",
  }
  const paused = { ...item, enabled: false, placement: undefined }
  await mount(
    {
      installed: [paused],
      staged: [],
      previous: [previous],
      discardable: [pending],
    },
    async (el, click, requests) => {
      expect(
        el.querySelector("[data-ob-ui-protected] input[name=council]"),
      ).toBeTruthy()
      window.confirm = () => false
      await click("Supprimer le Worker")
      expect(requests.some((r) => r.includes('"remove"'))).toBeFalse()
      window.confirm = () => true
      await click("Supprimer la version préparée")
      await click("Revenir à v0.8.0")
      await click("Supprimer le Worker")
      const actions = requests
        .filter((r) => r.startsWith("{"))
        .map((r) => JSON.parse(r).action)
      expect(actions[0]).toEqual({ op: "discard", candidate: pending })
      expect(actions[1]).toMatchObject({ op: "rollback", candidate: previous })
      expect(actions.at(-1)).toEqual({
        op: "remove",
        target,
        digest: item.digest,
      })
    },
    true,
  )
})

test("an SDK grant confirms the actual route, host verifier, destination and revisions", async () => {
  const provider = { plugin: "station-log", revision: "p2" }
  const route = {
    path: "/worker-hooks/v1/alice/sensor-hook/readings",
    secret: "SENSOR_TOKEN",
    secured: true,
    binding: "LOG",
    operation: "observe",
    interface: "telemetry.v1",
    tables: { "station-log": "observations" },
    providers: [provider],
  }
  const target = { plugin: "sensor-hook", revision: "s1" }
  await mount(
    {
      installed: [{ ...item, ...target, placement: undefined, route }],
      staged: [],
    },
    async (el, click, requests) => {
      expect(el.textContent).toContain("SENSOR_TOKEN")
      let message = ""
      window.confirm = (question) => {
        message = String(question)
        return true
      }
      await click("Authorize station-log")
      for (const part of [
        route.path,
        "SENSOR_TOKEN",
        "Verification only",
        "LOG",
        "telemetry.v1.observe",
        "database.receipt",
        "observations",
        "s1",
        "p2",
      ])
        expect(message).toContain(part)
      expect(requests.find((r) => r.includes('"bind"'))).toContain(
        '"table":"observations"',
      )
    },
  )
})

test("occupancy migration discloses the peak, revision and separate method and alarm grants", async () => {
  const target = { plugin: "occupancy", revision: "new-revision" }
  await mount(
    {
      installed: [
        {
          ...target,
          name: "Occupancy",
          version: "1",
          digest: "c".repeat(64),
          enabled: true,
          roomVersion: 2,
          socket: true,
          rooms: [
            {
              room: "blue",
              version: 1,
              period: null,
              approval: "prior",
              alarms: false,
              status: "paused",
            },
          ],
        },
      ],
      staged: [],
    },
    async (el, click, requests) => {
      expect(el.textContent).toContain("rooms.v1 → rooms.v2")
      const boxes = el.querySelectorAll<HTMLInputElement>("fieldset input")
      expect(boxes.length).toBe(2)
      expect([...boxes].every((b) => !b.checked)).toBeTrue()
      await act(async () => boxes[0].click())
      let detail = ""
      window.confirm = (msg) => {
        detail = String(msg)
        return true
      }
      await click("Migrate and authorize room")
      for (const part of [
        "Migrate permanently",
        "join over WebSocket",
        "dedicated Worker",
        "new-revision",
        "Allow decrement",
        "Pause alarms",
        "blue",
      ])
        expect(detail).toContain(part)
      expect(
        requests
          .filter((s) => s.startsWith("{"))
          .map((s) => JSON.parse(s).action),
      ).toEqual([
        {
          op: "grantRoom",
          room: "blue",
          target,
          version: 2,
          from: 1,
          period: null,
          approval: "prior",
          decrement: true,
          alarms: false,
        },
      ])
    },
  )
})

test("owner sees quota, unknown memory and confirms the exact group drain", async () => {
  const operations = {
    alerts: ["quota"],
    calls: 7,
    starts: 2,
    failures: 0,
    maxQueueMs: 38,
    refusals: {
      calls: 0,
      starts: 1,
      queue: 0,
      site: 0,
      http: 0,
      sockets: 0,
      storage: 0,
    },
    queued: 0,
    reservations: 1,
    reservedMiB: 512,
    workingBytes: null,
    cleanupFailed: 0,
    limits: { calls: 1024, starts: 64, queued: 24, reservations: 2 },
    groups: 1,
    draining: 0,
    sockets: 0,
    backlogBytes: 0,
    storage: {
      bundleBytes: 3000,
      ledgerBytes: 510000,
      rooms: 1,
      entries: 1,
      failedAlarms: 0,
    },
  }

  await mount(
    { operations, installed: [item], staged: [], unavailable: 0 },
    async (el, click, requests) => {
      expect(el.textContent).toContain("Une limite a été atteinte")
      expect(el.textContent).toContain("Mémoire utilisée indisponible")
      expect(el.textContent).toContain("Démarrages à froid 2/64")
      let prompt = ""
      window.confirm = (message) => {
        prompt = String(message)
        return true
      }
      await click("Arrêter après les appels")
      expect(prompt).toContain(provider.plugin)
      expect(requests).toContain(
        JSON.stringify({
          confirmed: true,
          action: { op: "drain", target, connection: item.placement.id },
        }),
      )
    },
    true,
  )
})
