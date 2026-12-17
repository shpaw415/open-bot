import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type CdpSocket, resolveChildFrame } from "./cdp"
import { flagsFrom } from "./chrome"
import {
  classifyConsoleFrame,
  enableRecorderDomains,
  type FrameTracking,
  handleEvent,
  mergeNetworkEvent,
  type NetMap,
  readBodyResult,
  readConsoleWindow,
  readNetwork,
  serveBodyRequest,
  writeBodyRequest,
} from "./devtools"
import { syncMedia } from "./media"
import { parsePageAction, parseReadFlags, stripLeadingFrameFlag } from "./page"
import { PageSession } from "./page-state"

describe("nav --frame CLI parsing", () => {
  test("stripLeadingFrameFlag preserves literal --frame and empty string for type", () => {
    expect(stripLeadingFrameFlag(["n3", "--frame"])).toEqual({
      frame: false,
      rest: ["n3", "--frame"],
    })
    expect(stripLeadingFrameFlag(["--frame", "n3", ""])).toEqual({
      frame: true,
      rest: ["n3", ""],
    })
    expect(stripLeadingFrameFlag(["--frame=/_frame/", "n3", "hi"])).toEqual({
      frame: true,
      match: "/_frame/",
      rest: ["n3", "hi"],
    })
    const stripped = stripLeadingFrameFlag(["--frame", "n3", ""])
    expect(parsePageAction("type", stripped.rest)).toEqual({
      kind: "type",
      targetId: "n3",
      text: "",
    })
  })

  test("parseReadFlags supports --frame and --frame=MATCH while keeping defaults unchanged", () => {
    expect(parseReadFlags([])).toEqual({ selector: null, name: null })
    expect(parseReadFlags(["--frame"])).toEqual({
      selector: null,
      name: null,
      frame: true,
    })
    expect(parseReadFlags(["--frame=_frame", "--selector", "h1"])).toEqual({
      selector: "h1",
      name: null,
      frame: true,
      frameMatch: "_frame",
    })
  })

  test("flagsFrom treats --frame as boolean while preserving --frame=MATCH and --text VALUE", () => {
    expect(flagsFrom(["eval", "--frame", "document.title"])).toEqual({
      positional: ["eval", "document.title"],
      flags: { frame: true },
    })
    expect(flagsFrom(["eval", "--frame=_frame", "document.title"])).toEqual({
      positional: ["eval", "document.title"],
      flags: { frame: "_frame" },
    })
    expect(flagsFrom(["dialog", "leave", "--text", "yes"])).toEqual({
      positional: ["dialog", "leave"],
      flags: { text: "yes" },
    })
    expect(flagsFrom(["closetab", "--last", "2"])).toEqual({
      positional: ["closetab", "2"],
      flags: { last: true },
    })
  })
})

describe("CDP resolveChildFrame & PageSession isolation", () => {
  test("resolveChildFrame registers listener before setAutoAttach and prefers OOPIF sessionId over frameTree entry", async () => {
    const listeners = new Set<(msg: unknown) => void>()
    const calls: { method: string; sessionId?: string }[] = []
    const socket: CdpSocket = {
      onEvent(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      async call(method, _params, opts) {
        calls.push({ method, sessionId: opts?.sessionId })
        if (method === "Target.setAutoAttach") {
          for (const fn of listeners) {
            fn({
              method: "Target.attachedToTarget",
              params: {
                sessionId: "sid-oopif",
                targetInfo: {
                  type: "iframe",
                  targetId: "frame-1",
                  url: "http://127.0.0.1:4123/api/pages/_frame/tok/",
                  title: "Plugin",
                },
              },
            })
          }
          return {}
        }
        if (method === "Page.getFrameTree") {
          if (opts?.sessionId === "sid-oopif") {
            return {
              frameTree: {
                frame: {
                  id: "frame-1",
                  url: "http://127.0.0.1:4123/api/pages/_frame/tok/",
                },
              },
            }
          }
          return {
            frameTree: {
              frame: { id: "main", url: "http://127.0.0.1:4123/shell/" },
              childFrames: [
                {
                  frame: {
                    id: "frame-1",
                    url: "http://127.0.0.1:4123/api/pages/_frame/tok/",
                  },
                },
              ],
            },
          }
        }
        if (method === "Runtime.enable" && opts?.sessionId === "sid-oopif") {
          for (const fn of listeners) {
            fn({
              method: "Runtime.executionContextCreated",
              sessionId: "sid-oopif",
              params: {
                context: {
                  id: 7,
                  auxData: { frameId: "frame-1", isDefault: true },
                },
              },
            })
          }
        }
        return {}
      },
      close() {},
    }

    const resolved = await resolveChildFrame(socket, "/_frame/")
    expect(resolved).toEqual({
      frameId: "frame-1",
      url: "http://127.0.0.1:4123/api/pages/_frame/tok/",
      sessionId: "sid-oopif",
      contextId: 7,
    })
    expect(calls.some((c) => c.method === "Runtime.enable" && c.sessionId === "sid-oopif")).toBe(true)
  })

  test("PageSession routes calls on OOPIF sessionId, ignores foreign session events, and reloads via location.reload()", async () => {
    const calls: { method: string; params?: Record<string, unknown>; sessionId?: string }[] = []
    let loader = "L1"
    const listeners = new Set<(msg: unknown) => void>()
    const socket: CdpSocket = {
      onEvent(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      async call(method, params, opts) {
        calls.push({ method, params, sessionId: opts?.sessionId })
        if (method === "Inspector.enable") throw new Error("not supported on iframe")
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "f1", loaderId: loader, url: "http://127.0.0.1/api/pages/_frame/tok/" },
            },
          }
        }
        if (method === "Runtime.evaluate" && params?.expression === "location.reload()") {
          loader = "L2"
          for (const fn of listeners) {
            // Foreign root event must be ignored.
            fn({
              method: "Page.frameNavigated",
              params: { frame: { id: "main", loaderId: "M9", url: "http://root/" } },
            })
            fn({
              method: "Page.lifecycleEvent",
              sessionId: "sid-1",
              params: { frameId: "f1", loaderId: "L2", name: "load" },
            })
          }
          return { result: { value: undefined } }
        }
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: {
                observation: {
                  url: "http://127.0.0.1/api/pages/_frame/tok/",
                  title: "T",
                  readyState: "complete",
                  hasRoot: true,
                  hasBody: true,
                  contentType: "text/html",
                },
                value: { url: "http://127.0.0.1/api/pages/_frame/tok/", title: "T", readyState: "complete" },
              },
            },
          }
        }
        return {}
      },
      close() {},
    }

    const session = new PageSession(
      socket,
      { targetId: "t1", browserEpoch: "e1" },
      () => null,
      "",
      Date.now(),
      { frameId: "f1", url: "http://127.0.0.1/api/pages/_frame/tok/", sessionId: "sid-1" },
    )
    const receipt = await session.reload("({url:location.href})", Date.now() + 3000)
    expect(receipt.navigation?.outcome).toBe("ready")
    expect(calls.every((c) => c.sessionId === "sid-1")).toBe(true)
    expect(calls.some((c) => c.method === "Page.reload")).toBe(false)
    expect(calls.some((c) => c.method === "Runtime.evaluate" && c.params?.expression === "location.reload()")).toBe(true)
  })
})

describe("devtools OOPIF keys, frame filtering, and media propagation", () => {
  test("mergeNetworkEvent keeps bare keys for main and composite keys for OOPIF; readNetwork/readConsoleWindow filter by frame", () => {
    const map: NetMap = new Map()
    mergeNetworkEvent(map, "Network.requestWillBeSent", {
      requestId: "1.1",
      request: { method: "GET", url: "http://127.0.0.1/shell/" },
    })
    mergeNetworkEvent(
      map,
      "Network.requestWillBeSent",
      {
        requestId: "1.1",
        request: { method: "GET", url: "http://127.0.0.1/api/pages/_frame/tok/api/items" },
      },
      "sid-1",
      "child",
    )
    expect(map.has("1.1")).toBe(true)
    expect(map.has("sid-1:1.1")).toBe(true)

    const dir = mkdtempSync(join(tmpdir(), "ob-devtools-frame-"))
    try {
      const file = join(dir, "events.jsonl")
      writeFileSync(
        file,
        [
          JSON.stringify({ ts: 1000, kind: "console", frame: "main", level: "error", text: "shell err", url: "http://127.0.0.1/shell/" }),
          JSON.stringify({ ts: 1001, kind: "console", frame: "child", level: "error", text: "plugin err", url: "http://127.0.0.1/api/pages/_frame/tok/" }),
          JSON.stringify({ ts: 1000, kind: "request", id: "1.1", frame: "main", method: "GET", url: "http://127.0.0.1/shell/events", type: "Fetch", status: 200 }),
          JSON.stringify({ ts: 1001, kind: "request", id: "1.1", sessionId: "sid-1", frame: "child", method: "GET", url: "http://127.0.0.1/api/pages/_frame/tok/api/items", type: "Fetch", status: 200 }),
        ].join("\n") + "\n",
      )
      const childConsole = readConsoleWindow(file, "error", 10, { frame: "child" })
      expect(childConsole.rows).toHaveLength(1)
      expect(childConsole.rows[0]?.text).toBe("plugin err")

      const childNet = readNetwork(file, "", 10, "child")
      expect(childNet).toHaveLength(1)
      expect(childNet[0]?.url).toContain("/api/items")
      expect(childNet[0]?.sessionId).toBe("sid-1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("syncMedia propagates Emulation.setEmulatedMedia to attached OOPIF childSessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-media-oopif-"))
    try {
      writeFileSync(
        join(dir, "media.json"),
        JSON.stringify({ id: "m1", target: "t1", epoch: "e1", scheme: "dark" }),
      )
      const emulated: (string | undefined)[] = []
      const socket: CdpSocket = {
        async call(method, _params, opts) {
          if (method === "Emulation.setEmulatedMedia") {
            emulated.push(opts?.sessionId)
            return {}
          }
          if (method === "Runtime.evaluate") return { result: { value: "dark" } }
          return {}
        },
        close() {},
      }
      const next = await syncMedia(socket, dir, "t1", "e1", "", ["sid-1", "sid-2"])
      expect(next).toBe("m1")
      expect(emulated).toEqual([undefined, "sid-1", "sid-2"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("same-process child iframe fails closed when contextId is missing (never runs in main frame)", async () => {
    const socket: CdpSocket = {
      onEvent: () => () => {},
      async call(method) {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main", url: "http://127.0.0.1/shell/" },
              childFrames: [{ frame: { id: "child-1", url: "http://127.0.0.1/api/pages/_frame/tok/" } }],
            },
          }
        }
        return {}
      },
      close() {},
    }
    await expect(
      resolveChildFrame(socket, "/_frame/", Date.now() + 150),
    ).rejects.toThrow("child iframe execution context unavailable")

    const evalCalls: Record<string, unknown>[] = []
    const sessionSocket: CdpSocket = {
      onEvent: () => () => {},
      async call(method, params) {
        if (method === "Runtime.evaluate") evalCalls.push(params ?? {})
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main", loaderId: "M1", url: "http://127.0.0.1/shell/" },
              childFrames: [{ frame: { id: "child-1", loaderId: "C1", url: "http://127.0.0.1/api/pages/_frame/tok/" } }],
            },
          }
        }
        return {}
      },
      close() {},
    }
    const session = new PageSession(
      sessionSocket,
      { targetId: "t1", browserEpoch: "e1" },
      () => null,
      "",
      Date.now(),
      { frameId: "child-1", url: "http://127.0.0.1/api/pages/_frame/tok/" },
    )
    await expect(
      session.evalOnce("document.title", Date.now() + 150),
    ).rejects.toThrow()
    expect(evalCalls).toHaveLength(0)

    const reloadReceipt = await session.reload("({url:location.href})", Date.now() + 150)
    expect(reloadReceipt.navigation?.outcome).toBe("unknown")
    expect(evalCalls).toHaveLength(0)
  })

  test("devtools classifies pre-existing child iframe contexts & Runtime.exceptionThrown accurately, prevents cross-session snapshot collision, and avoids duplicate autoAttach listeners", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-devtools-edge-"))
    try {
      const file = join(dir, "events.jsonl")
      const open: NetMap = new Map()
      const snapshots = new Map<string, { body: string; base64: boolean }>()
      const tracking: FrameTracking = {
        mainFrameId: "",
        childSessions: new Set(),
        contextFrames: new Map(),
      }
      // Execution context arrives BEFORE mainFrameId is learned (Bug 4a).
      handleEvent(
        open,
        file,
        {
          method: "Runtime.executionContextCreated",
          params: { context: { id: 42, auxData: { frameId: "child-1", isDefault: true } } },
        },
        snapshots,
        () => null,
        tracking,
      )
      tracking.mainFrameId = "main-frame"
      // Runtime.exceptionThrown carries executionContextId under exceptionDetails (Bug 4b).
      expect(
        classifyConsoleFrame(
          undefined,
          "Runtime.exceptionThrown",
          { exceptionDetails: { executionContextId: 42, text: "Uncaught Boom" } },
          tracking,
        ),
      ).toBe("child")

      // Cross-session snapshot non-collision (Bug 4c): main frame has "r1", OOPIF "sid-1" does NOT.
      snapshots.set("r1", { body: "MAIN_SECRET", base64: false })
      writeBodyRequest(dir, { nonce: "n1", requestId: "r1", sessionId: "sid-1" })
      const failingSocket: CdpSocket = {
        async call() {
          throw new Error("No resource with given identifier found")
        },
        close() {},
      }
      await serveBodyRequest(failingSocket, dir, snapshots)
      const bodyRes = readBodyResult(dir, "n1")
      expect(bodyRes?.ok).toBe(false)

      // enableRecorderDomains retry does not leak duplicate socket.onEvent listeners (Bug 4d).
      let listenerCount = 0
      const retrySocket: CdpSocket = {
        onEvent() {
          listenerCount++
          return () => {
            listenerCount--
          }
        },
        async call(method) {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "main-frame", url: "http://127.0.0.1/" } } }
          }
          return {}
        },
        close() {},
      }
      await enableRecorderDomains(retrySocket, { targetId: "t1", browserEpoch: "e1" }, () => null, tracking, dir)
      const afterFirst = listenerCount
      await enableRecorderDomains(retrySocket, { targetId: "t1", browserEpoch: "e1" }, () => null, tracking, dir)
      expect(listenerCount).toBe(afterFirst)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("ob-page type-secret explicitly refuses --frame", () => {
    const res = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "page.ts"),
      "9224",
      "test-session",
      "type-secret",
      "--frame",
      "n1",
      "--origin",
      "https://example.test",
    ])
    expect(res.exitCode).toBe(1)
    expect(res.stderr.toString()).toContain("type-secret does not support --frame")
  })
})
