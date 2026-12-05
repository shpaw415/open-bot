import { expect, test } from "bun:test"
import {
  actionExitCode,
  executeBrowserAction,
  normalizeActionObservation,
  unobservedAction,
} from "./action-observation"
import { connectCdp } from "./cdp"
import { runNav } from "./loop"

const action = { kind: "click" as const, targetId: "n1" }
const inconclusive = {
  ...unobservedAction(action),
  dispatch: "acknowledged" as const,
  coverage: "bounded" as const,
  reason: "no_observed_change" as const,
}

test("action receipt boundary excludes arbitrary page data and impossible success", () => {
  const raw = {
    ...inconclusive,
    reason: "SYNTHETIC-SECRET",
    nextAction: "retry",
    value: "SECRET",
    changes: ["content", "SECRET", "content"],
    targetId: "SECRET",
  }
  const receipt = normalizeActionObservation(raw, action)
  expect(receipt.changes).toEqual(["content"])
  expect(receipt.nextAction).toBe("inspect")
  expect(JSON.stringify(receipt)).not.toContain("SECRET")
  expect(
    normalizeActionObservation(
      { ...raw, dispatch: "unknown", verification: "observed_change" },
      action,
    ).dispatch,
  ).toBe("unknown")
  expect(actionExitCode(receipt)).toBe(2)
  expect(actionExitCode(unobservedAction(action, true, "covered"))).toBe(1)
  expect(
    actionExitCode(
      normalizeActionObservation(
        {
          ...inconclusive,
          verification: "observed_change",
          changes: ["target_aria"],
        },
        action,
      ),
    ),
  ).toBe(0)
})

test("lost action acknowledgement never invokes the supplied mutation twice", async () => {
  let effects = 0
  const receipt = await executeBrowserAction(action, async () => {
    effects++
    throw new Error("context destroyed: SECRET")
  })
  expect(effects).toBe(1)
  expect(receipt.dispatch).toBe("unknown")
  expect(actionExitCode(receipt)).toBe(2)
  expect(JSON.stringify(receipt)).not.toContain("SECRET")
})

test("actual CDP driver issues one evaluate for inconclusive and context-loss outcomes", async () => {
  let mutations = 0
  let loseReply = false
  const server = Bun.serve({
    port: 0,
    fetch(req, server) {
      const path = new URL(req.url).pathname
      if (path === "/json/list")
        return Response.json([
          {
            type: "page",
            id: "target",
            url: "https://fixture.test",
            webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/socket`,
          },
        ])
      if (path === "/json/version")
        return Response.json({
          webSocketDebuggerUrl: "ws://127.0.0.1/devtools/browser/fixture",
        })
      if (server.upgrade(req)) return
      return new Response("missing", { status: 404 })
    },
    websocket: {
      message(ws, message) {
        const call = JSON.parse(String(message))
        let result: unknown = {}
        if (call.method === "Page.getFrameTree")
          result = {
            frameTree: { frame: { id: "frame", url: "https://fixture.test" } },
          }
        if (call.method === "Runtime.evaluate") {
          mutations++
          if (loseReply) {
            ws.send(
              JSON.stringify({
                id: call.id,
                error: { message: "Execution context was destroyed" },
              }),
            )
            return
          }
          result = { result: { value: inconclusive } }
        }
        ws.send(JSON.stringify({ id: call.id, result }))
      },
    },
  })
  const driver = await connectCdp(Number(server.port))
  try {
    expect((await driver.act(action))?.dispatch).toBe("acknowledged")
    expect(mutations).toBe(1)
    loseReply = true
    expect((await driver.act(action))?.dispatch).toBe("unknown")
    expect(mutations).toBe(2)
  } finally {
    driver.close()
    server.stop(true)
  }
})

test("System1 stops after an inconclusive issued action without a second decision or native fallback", async () => {
  let decisions = 0
  let mutations = 0
  const result = await runNav({
    goal: "activate control",
    maxSteps: 4,
    ask: async () => {
      decisions++
      return {
        operation: "CLICK",
        confidence: 1,
        target: "1",
        textValue: null,
        quote: null,
        needsUser: 0,
      }
    },
    driver: {
      probe: async () => ({
        url: "https://fixture.test",
        title: "Fixture",
        text: "Fixture",
        canScrollDown: false,
        canScrollUp: false,
        elements: [
          {
            targetId: "n1",
            role: "button",
            label: "Activate",
            value: "",
            editable: false,
            actionable: true,
          },
        ],
      }),
      act: async () => {
        mutations++
        return inconclusive
      },
    },
  })
  expect(mutations).toBe(1)
  expect(decisions).toBe(1)
  expect(result.status).toBe("blocked")
  expect(result.action?.dispatch).toBe("acknowledged")
  expect(result.fallback).toBeUndefined()
})

test("a failed post-action probe retains acknowledged evidence without native fallback", async () => {
  let probes = 0
  let mutations = 0
  const verified = normalizeActionObservation(
    {
      ...inconclusive,
      verification: "observed_change",
      changes: ["target_aria"],
    },
    action,
  )
  const result = await runNav({
    goal: "activate control",
    ask: async () => ({
      operation: "CLICK",
      confidence: 1,
      target: "1",
      textValue: null,
      quote: null,
      needsUser: 0,
    }),
    driver: {
      probe: async () => {
        if (probes++) throw Error("post-action renderer lost")
        return {
          url: "https://fixture.test",
          title: "Fixture",
          text: "Fixture",
          canScrollDown: false,
          canScrollUp: false,
          elements: [
            {
              targetId: "n1",
              role: "button",
              label: "Activate",
              value: "",
              editable: false,
              actionable: true,
            },
          ],
        }
      },
      act: async () => {
        mutations++
        return verified
      },
    },
  })
  expect(mutations).toBe(1)
  expect(result.action?.verification).toBe("observed_change")
  expect(result.action?.nextAction).toBe("inspect")
  expect(result.fallback).toBeUndefined()
})
