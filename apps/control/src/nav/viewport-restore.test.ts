import { describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CAPTURE_VIEWPORT_EXPRESSION,
  type CaptureViewport,
  emulationDrift,
  shapeCaptureViewport,
  shapeRestoreRequest,
  shapeRestoreResult,
  viewportRestoreResultFile,
} from "./viewport"
import {
  readRestoreRequest,
  requestViewportRestore,
  restoreRequestFile,
  serveViewportRestore,
  sweepRestoreResults,
  writeRestoreResult,
} from "./viewport-restore"

// Live-observed numbers (Chrome 154, recorder holding `viewport 320x700`
// mobile, xshot capturing on a fresh socket): the clipped capture wedges the
// emulation to a 15 px classic scrollbar and dpr 1, and it outlives the
// capturing socket.
const WEDGED_PROBE = {
  innerWidth: 320,
  innerHeight: 700,
  clientWidth: 305,
  visualWidth: 305,
  visualHeight: 700,
  scale: 1,
  dpr: 1,
}
const WHOLE_PROBE = {
  ...WEDGED_PROBE,
  clientWidth: 320,
  visualWidth: 320,
  dpr: 2,
}

describe("capture viewport facts (#303/#209)", () => {
  test("shapeCaptureViewport derives the scrollbar width from the two widths", () => {
    const facts = shapeCaptureViewport(WEDGED_PROBE)
    expect(facts.clientWidth).toBe(305)
    expect(facts.scrollbarWidth).toBe(15)
    expect(facts.dpr).toBe(1)
    expect(shapeCaptureViewport(WHOLE_PROBE).scrollbarWidth).toBe(0)
  })

  test("unreadable probe fields read as 0, never a guess", () => {
    const facts = shapeCaptureViewport({ innerWidth: "320" })
    expect(facts).toEqual({
      innerWidth: 0,
      innerHeight: 0,
      clientWidth: 0,
      visualWidth: 0,
      visualHeight: 0,
      scale: 1,
      scrollbarWidth: 0,
      dpr: 0,
    })
    expect(shapeCaptureViewport(null).innerWidth).toBe(0)
  })

  test("emulationDrift sees the wedge: scrollbar, layout width, dpr", () => {
    const whole: CaptureViewport = shapeCaptureViewport(WHOLE_PROBE)
    const wedged: CaptureViewport = shapeCaptureViewport(WEDGED_PROBE)
    expect(emulationDrift(whole, wedged)).toBe(true)
    expect(emulationDrift(whole, whole)).toBe(false)
    // A dpr-only wedge (the --desktop case keeps its 15 px scrollbar).
    expect(emulationDrift(whole, { ...whole, dpr: 1 })).toBe(true)
    // The visual viewport scaling (pinch) is not a layout change.
    expect(
      emulationDrift(whole, { ...whole, visualWidth: 160, scale: 0.5 }),
    ).toBe(false)
  })

  test("the probe expression reads the facts the receipt prints", () => {
    expect(CAPTURE_VIEWPORT_EXPRESSION).toContain(
      "clientWidth:document.documentElement.clientWidth",
    )
    expect(CAPTURE_VIEWPORT_EXPRESSION).toContain("visualViewport.scale")
    expect(CAPTURE_VIEWPORT_EXPRESSION).toContain("devicePixelRatio")
  })
})

describe("restore handshake shapes", () => {
  test("a request needs a well-formed nonce", () => {
    expect(shapeRestoreRequest({ nonce: "abc12345" })).toEqual({
      nonce: "abc12345",
    })
    expect(shapeRestoreRequest({ nonce: "short" })).toBeNull()
    expect(shapeRestoreRequest({ nonce: "has spaces in it" })).toBeNull()
    expect(shapeRestoreRequest(null)).toBeNull()
    expect(shapeRestoreRequest("abc12345")).toBeNull()
  })

  test("a result must echo the nonce and carry a boolean", () => {
    expect(
      shapeRestoreResult(
        { nonce: "abc12345", ok: true, signature: "320|700|2|1|" },
        "abc12345",
      ),
    ).toEqual({ nonce: "abc12345", ok: true, signature: "320|700|2|1|" })
    // Another capture's answer is not ours.
    expect(
      shapeRestoreResult({ nonce: "other", ok: true }, "abc12345"),
    ).toBeNull()
    expect(
      shapeRestoreResult({ nonce: "abc12345", ok: "yes" }, "abc12345"),
    ).toBeNull()
    expect(
      shapeRestoreResult(
        { nonce: "abc12345", ok: false, signature: "", reason: "boom" },
        "abc12345",
      )?.reason,
    ).toBe("boom")
  })

  test("result files are nonce-keyed so concurrent captures cannot collide", () => {
    expect(viewportRestoreResultFile("abc12345")).toBe(
      "viewport-restored-abc12345.json",
    )
    expect(viewportRestoreResultFile("abc12345")).not.toBe(
      viewportRestoreResultFile("abc12346"),
    )
  })
})

describe("restore handshake files", () => {
  function scratch() {
    return mkdtempSync(join(tmpdir(), "viewport-restore-"))
  }

  test("a request is consumed on read, once, and malformed blobs are dropped", () => {
    const dir = scratch()
    writeFileSync(
      restoreRequestFile(dir),
      JSON.stringify({ nonce: "abc12345" }),
    )
    expect(readRestoreRequest(dir)).toEqual({ nonce: "abc12345" })
    // gone
    expect(readRestoreRequest(dir)).toBeNull()
    writeFileSync(restoreRequestFile(dir), "{not json")
    expect(readRestoreRequest(dir)).toBeNull()
    expect(readdirSync(dir)).toHaveLength(0)
  })

  test("serveViewportRestore runs the restore and answers with its signature", async () => {
    const dir = scratch()
    writeFileSync(
      restoreRequestFile(dir),
      JSON.stringify({ nonce: "abc12345" }),
    )
    let ran = 0
    const served = await serveViewportRestore(dir, async () => {
      ran += 1
      return "320|700|2|1|"
    })
    expect(served).toBe(true)
    expect(ran).toBe(1)
    const result = JSON.parse(
      readFileSync(join(dir, "viewport-restored-abc12345.json"), "utf8"),
    )
    expect(result).toMatchObject({
      nonce: "abc12345",
      ok: true,
      signature: "320|700|2|1|",
    })
    expect(typeof result.at).toBe("number")
  })

  test("a failing restore answers ok:false with the reason, never throws", async () => {
    const dir = scratch()
    writeFileSync(
      restoreRequestFile(dir),
      JSON.stringify({ nonce: "abc12345" }),
    )
    const served = await serveViewportRestore(dir, async () => {
      throw new Error("cdp connection closed")
    })
    expect(served).toBe(true)
    const result = JSON.parse(
      readFileSync(join(dir, "viewport-restored-abc12345.json"), "utf8"),
    )
    expect(result.ok).toBe(false)
    expect(result.reason).toBe("cdp connection closed")
  })

  test("no request means no work", async () => {
    const dir = scratch()
    let ran = 0
    expect(
      await serveViewportRestore(dir, async () => {
        ran += 1
        return "x"
      }),
    ).toBe(false)
    expect(ran).toBe(0)
  })

  test("requestViewportRestore waits for the recorder's own answer", async () => {
    const dir = scratch()
    const pending = requestViewportRestore(dir, 2_000)
    // the recorder consumes the request on its poll and answers the nonce
    let request: { nonce: string } | null = null
    for (let i = 0; i < 20 && !request; i += 1) {
      await Bun.sleep(25)
      request = readRestoreRequest(dir)
    }
    if (!request) throw new Error("recorder never saw the request")
    expect(request.nonce).toHaveLength(24)
    writeRestoreResult(dir, {
      nonce: request.nonce,
      ok: true,
      signature: "320|700|2|1|",
    })
    const result = await pending
    expect(result).toEqual({
      nonce: request.nonce,
      ok: true,
      signature: "320|700|2|1|",
    })
    // request and answer are both consumed
    expect(readdirSync(dir)).toHaveLength(0)
  })

  test("another capture's answer never satisfies the wait", async () => {
    const dir = scratch()
    const pending = requestViewportRestore(dir, 300)
    await Bun.sleep(50)
    writeRestoreResult(dir, {
      nonce: "someoneelse00",
      ok: true,
      signature: "x",
    })
    expect(await pending).toBeNull()
  })

  test("requestViewportRestore resolves null when no recorder answers", async () => {
    const dir = scratch()
    const result = await requestViewportRestore(dir, 250)
    expect(result).toBeNull()
  })

  test("sweepRestoreResults drops only stale answers", () => {
    const dir = scratch()
    writeFileSync(
      join(dir, "viewport-restored-stale000.json"),
      JSON.stringify({ nonce: "stale000", ok: true, at: Date.now() - 120_000 }),
    )
    writeFileSync(
      join(dir, "viewport-restored-fresh000.json"),
      JSON.stringify({ nonce: "fresh000", ok: true, at: Date.now() }),
    )
    writeFileSync(join(dir, "events.jsonl"), "{}")
    sweepRestoreResults(dir)
    expect(readdirSync(dir).sort()).toEqual([
      "events.jsonl",
      "viewport-restored-fresh000.json",
    ])
  })
})
