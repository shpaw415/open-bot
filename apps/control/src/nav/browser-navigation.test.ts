import { expect, test } from "bun:test"
import { navigate, newTab } from "./chrome"

test("an uncommitted new target stays loading and is never reported as the requested URL", async () => {
  let created = 0,
    navigated = 0,
    evaluations = 0,
    closed = 0
  const server = Bun.serve({
    port: 0,
    fetch(req, server) {
      const path = new URL(req.url).pathname
      if (path === "/ws" && server.upgrade(req)) return
      if (path === "/json/version")
        return Response.json({
          webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/test-epoch`,
        })
      if (path === "/json/new") {
        created++
        return Response.json({
          id: "new-target",
          url: "about:blank",
          webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/ws`,
        })
      }
      if (path.startsWith("/json/close")) closed++
      return new Response("not found", { status: 404 })
    },
    websocket: {
      open() {},
      close() {},
      message(ws, message) {
        const call = JSON.parse(String(message)) as {
          id: number
          method: string
        }
        let result: unknown = {}
        if (call.method === "Page.navigate") {
          navigated++
          result = { frameId: "main", loaderId: "not-committed" }
        }
        if (call.method === "Page.getFrameTree")
          result = {
            frameTree: {
              frame: { id: "main", loaderId: "blank", url: "about:blank" },
            },
          }
        if (call.method === "Runtime.evaluate") evaluations++
        ws.send(JSON.stringify({ id: call.id, result }))
      },
    },
  })
  try {
    const receipt = await newTab(
      Number(server.port),
      undefined,
      "https://requested.test/private?token=SYNTHETIC",
      Date.now() + 250,
    )
    expect(receipt.url).toBe("about:blank")
    expect(receipt.navigation).toMatchObject({
      outcome: "loading",
      dispatch: "acknowledged",
      requestedUrl: "https://requested.test/private",
    })
    expect(created).toBe(1)
    expect(navigated).toBe(1)
    expect(evaluations).toBe(0)
    expect(closed).toBe(0)
  } finally {
    server.stop(true)
  }
})

test("a lost new-target observation is unknown and does not create another target", async () => {
  let created = 0
  const server = Bun.serve({
    port: 0,
    fetch() {
      created++
      return Response.json({
        id: "acknowledged-target",
        url: "about:blank",
        webSocketDebuggerUrl: "ws://127.0.0.1:1/unreachable",
      })
    },
  })
  try {
    const receipt = await newTab(
      Number(server.port),
      undefined,
      "https://requested.test/",
      Date.now() + 500,
    )
    expect(receipt.url).toBe("about:blank")
    expect(receipt.navigation).toMatchObject({
      outcome: "unknown",
      targetId: "acknowledged-target",
      code: "new_target_observation_unavailable",
    })
    expect(created).toBe(1)
  } finally {
    server.stop(true)
  }
})

test("a failed target-list read is not proof that all page targets are gone", async () => {
  let created = 0
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/json/new") created++
      return Response.json([], { status: 503 })
    },
  })
  try {
    await expect(
      navigate(Number(server.port), undefined, "https://requested.test/"),
    ).rejects.toThrow("page target list unavailable (HTTP 503)")
    expect(created).toBe(0)
  } finally {
    server.stop(true)
  }
})
