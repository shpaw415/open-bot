import { expect, test } from "bun:test"
import type { CdpSocket } from "./cdp"
import { PageSession } from "./page-state"

const binding = { targetId: "target", browserEpoch: "epoch" }
function fixture() {
  const calls: string[] = []
  let listener: (raw: unknown) => void = () => {}
  let frame = { id: "main", loaderId: "old", url: "https://fixture.test/old" }
  let evaluateCount = 0
  const emit = (method: string, params: Record<string, unknown>) =>
    listener({ method, params })
  const socket: CdpSocket = {
    onEvent(fn) {
      listener = fn
      return () => {
        listener = () => {}
      }
    },
    async call(method) {
      calls.push(method)
      if (method === "Page.getFrameTree") return { frameTree: { frame } }
      if (method === "Runtime.evaluate") {
        evaluateCount++
        return {
          result: {
            value: {
              observation: {
                ...frame,
                title: "Ready",
                readyState: "complete",
                hasRoot: true,
                hasBody: true,
                contentType: "text/html",
              },
              value: { url: frame.url, title: "Ready", text: "fixture" },
            },
          },
        }
      }
      if (method === "Page.navigate") {
        setTimeout(() => {
          frame = {
            ...frame,
            loaderId: "new",
            url: "https://fixture.test/new?opaque=secret",
          }
          emit("Page.frameNavigated", { frame })
          emit("Page.lifecycleEvent", {
            frameId: "main",
            loaderId: "new",
            name: "DOMContentLoaded",
          })
        }, 20)
        return { frameId: "main", loaderId: "new" }
      }
      return {}
    },
    close() {},
  }
  const session = new PageSession(socket, binding)
  return { session, socket, emit, calls, evaluations: () => evaluateCount }
}

test("navigation waits for the destination loader and dispatches once", async () => {
  const f = fixture()
  try {
    const state = await f.session.navigate(
      "https://fixture.test/new?opaque=secret",
      "({title:document.title})",
      Date.now() + 1000,
    )
    expect(state.url).toBe("https://fixture.test/new")
    expect(state.navigation).toMatchObject({
      outcome: "ready",
      dispatch: "acknowledged",
      loaderId: "new",
      requestedUrl: "https://fixture.test/new",
    })
    expect(f.calls.filter((method) => method === "Page.navigate")).toHaveLength(
      1,
    )
    expect(f.evaluations()).toBe(1)
    expect(JSON.stringify(state)).not.toContain("secret")
  } finally {
    f.session.close()
  }
})

test("a failed navigation never substitutes the requested URL", async () => {
  const f = fixture()
  const original = f.socket.call
  f.socket.call = async (method, params, options) =>
    method === "Page.navigate"
      ? { errorText: "net::ERR_CERT_AUTHORITY_INVALID", frameId: "main" }
      : original(method, params, options)
  try {
    const state = await f.session.navigate(
      "https://destination.test/",
      "({})",
      Date.now() + 1000,
    )
    expect(state.url).toBe("https://fixture.test/old")
    expect(state.navigation).toMatchObject({
      outcome: "failed",
      code: "navigation_failed",
    })
    expect(f.evaluations()).toBe(0)
  } finally {
    f.session.close()
  }
})

test("a reload dialog returns promptly without reloading twice or closing the target", async () => {
  const f = fixture()
  const original = f.socket.call
  f.socket.call = (method, params, options) => {
    if (method !== "Page.reload") return original(method, params, options)
    f.calls.push(method)
    f.emit("Page.javascriptDialogOpening", {
      type: "beforeunload",
      hasBrowserHandler: true,
      message: "SYNTHETIC-SECRET",
    })
    return new Promise(() => {})
  }
  try {
    const state = await f.session.reload("({})", Date.now() + 1000)
    expect(state.navigation).toMatchObject({
      outcome: "blocked_dialog",
      dispatch: "unknown",
      dialog: { type: "beforeunload", hasBrowserHandler: true },
    })
    expect(f.calls.filter((method) => method === "Page.reload")).toHaveLength(1)
    expect(f.calls).not.toContain("Page.close")
    expect(JSON.stringify(state)).not.toContain("SYNTHETIC-SECRET")
  } finally {
    f.session.close()
  }
})

test("an ambiguous reload timeout is unknown, not a renderer crash or another reload", async () => {
  const f = fixture()
  const original = f.socket.call
  f.socket.call = async (method, params, options) => {
    if (method !== "Page.reload") return original(method, params, options)
    f.calls.push(method)
    throw new Error("cdp call timed out: Page.reload")
  }
  try {
    const state = await f.session.reload("({})", Date.now() + 1000)
    expect(state.navigation).toMatchObject({
      outcome: "unknown",
      dispatch: "unknown",
    })
    expect(f.calls.filter((method) => method === "Page.reload")).toHaveLength(1)
    expect(f.evaluations()).toBe(0)
  } finally {
    f.session.close()
  }
})

test("authored eval executes once even when its context disappears", async () => {
  const f = fixture()
  const original = f.socket.call
  let executions = 0
  f.socket.call = async (method, params, options) => {
    if (method !== "Runtime.evaluate") return original(method, params, options)
    executions++
    throw new Error("Execution context was destroyed")
  }
  try {
    await expect(
      f.session.evalOnce("sideEffect()", Date.now() + 1000),
    ).rejects.toMatchObject({
      receipt: {
        navigation: { outcome: "unknown", code: "execution_context_changed" },
      },
    })
    expect(executions).toBe(1)
  } finally {
    f.session.close()
  }
})

test("positive crash evidence is distinguished from an ambiguous call timeout", async () => {
  const f = fixture()
  const original = f.socket.call
  f.socket.call = async (method, params, options) => {
    if (method !== "Page.navigate") return original(method, params, options)
    f.emit("Inspector.targetCrashed", {})
    throw new Error("target crashed")
  }
  try {
    const receipt = await f.session.navigate(
      "https://fixture.test/new",
      "({})",
      Date.now() + 1000,
    )
    expect(receipt.navigation).toMatchObject({
      outcome: "failed",
      dispatch: "unknown",
      code: "target_crashed",
    })
  } finally {
    f.session.close()
  }
})
