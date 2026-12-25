import { expect, test } from "bun:test"
import { fixture, fleetFixture } from "./fixture.test-support"
import { type DesktopNode, desktopFleet } from "./fleet"
import { type Assignment, binding } from "./protocol"

function nodeFor(row: Assignment, port = 2222) {
  const { owner, node, generation } = row
  return {
    node,
    address: "127.0.0.1",
    port,
    user: "node",
    knownHosts: `/${node}/known`,
    grants: [
      {
        owner,
        generation,
        digest: binding(row),
        lifecycle: `/${generation}/supervisor`,
        services: {
          chat: `/${generation}/chat`,
          screen: `/${generation}/screen`,
          memory: `/${generation}/memory`,
        },
      },
    ],
  }
}

test("inventory rejects mismatched grants, missing dependencies and non-dedicated keys", () => {
  const { store, placement, second, close } = fleetFixture()
  try {
    const first = nodeFor(placement)
    const other = nodeFor(second, 2223)
    const grant = first.grants[0]
    const { chat, screen, memory } = grant.services
    function reject(...nodes: DesktopNode[]) {
      expect(() => desktopFleet(store, nodes, () => "unused")).toThrow(
        "Desktop supervisor unavailable",
      )
    }
    reject(first, first)
    reject(first, { ...other, port: first.port })
    reject(first, { ...other, knownHosts: first.knownHosts })
    reject(
      { ...first, address: "::1" },
      { ...other, port: first.port, address: "0:0:0:0:0:0:0:1" },
    )
    reject({ ...first, grants: [] })
    for (const address of [
      "example.org",
      "0.0.0.0",
      "::",
      "0:0:0:0:0:0:0:0",
      "fe80::1%eth0",
      "::ffff:127.0.0.1",
      "0:0:0:0:0:FFFF:7f00:1",
      [first.address] as unknown as string,
    ])
      reject({ ...first, address })
    reject({ ...first, user: "-F" })
    reject({ ...first, port: 0 })
    reject({ ...first, grants: [grant, grant] })
    reject({ ...first, node: other.node })
    for (const override of [
      { owner: "bob" },
      { generation: "missing" },
      { digest: binding(second) },
      { lifecycle: chat },
      { lifecycle: first.knownHosts },
      { lifecycle: "/keys/../other" },
      { lifecycle: "relative" },
      { lifecycle: other.grants[0].services.screen },
      { services: { chat, screen } },
      { services: { chat, memory } },
      { services: { screen, memory } },
      { services: { chat, screen, memory, files: memory } },
      { services: { chat, screen, memory, unknown: "/extra" } },
    ])
      reject({ ...first, grants: [{ ...grant, ...override }] }, other)
  } finally {
    close()
  }
})

test("no reservation authorizes itself and revocation survives reconciliation", async () => {
  const { store, placement, second, close } = fleetFixture()
  const { coordinator, generationFor, revoke } = desktopFleet(
    store,
    [nodeFor(placement)],
    () => "unused",
  )
  try {
    expect(generationFor("bob")).toBeNull()
    await expect(coordinator.stop(second)).rejects.toThrow()
    expect(store.activeByGeneration(second.generation)?.desired).toBe("running")
    expect(generationFor("alice")).toBe("wake1")
    expect(revoke(binding(second))).toBe(false)
    const queued = coordinator.ensure(placement)
    expect(revoke(binding(placement))).toBe(true)
    expect(revoke(binding(placement))).toBe(false)
    expect(generationFor("alice")).toBeNull()
    await expect(queued).rejects.toThrow()
    await expect(coordinator.ensure(placement)).rejects.toThrow()
    expect(await coordinator.reconcile()).toMatchObject({
      ready: 0,
      unresolved: 2,
    })
  } finally {
    await coordinator.shutdown()
    close()
  }
})

test("separate assignments can share a host, never a grant or a replacement generation", async () => {
  const { store, request, placement, close } = fixture()
  try {
    const bob = store.reserve(
      {
        ...request,
        owner: "bob",
        workload: "bob",
        generation: "wake2",
        volumes: ["bob-home", "bob-local"],
      },
      ["node"],
    ).placement
    const first = nodeFor(placement)
    const other = nodeFor(bob).grants[0]
    const { chat, screen } = other.services
    expect(() =>
      desktopFleet(store, [{ ...first, grants: [other] }], () => "unused"),
    ).toThrow()
    const { coordinator, generationFor } = desktopFleet(
      store,
      [
        {
          ...first,
          grants: [...first.grants, { ...other, services: { chat, screen } }],
        },
      ],
      () => "unused",
    )
    expect(generationFor("bob")).toBe("wake2")
    store.desktopIntent(placement, "sleeping")
    expect(generationFor("alice")).toBe("wake1")
    store.stop("node", "wake1")
    expect(generationFor("alice")).toBeNull()
    store.stopped("node", "wake1")
    store.removed("node", "wake1")
    const next = store.reserve({ ...request, generation: "wake3" }, [
      "node",
    ]).placement
    expect(generationFor("alice")).toBeNull()
    expect(() => coordinator.status(next)).toThrow()
    expect(generationFor("bob")).toBe("wake2")
    await coordinator.shutdown()
    expect(generationFor("bob")).toBeNull()
  } finally {
    close()
  }
})
