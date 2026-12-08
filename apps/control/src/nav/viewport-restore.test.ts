import { describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  restoreRequestStale,
  shapeRestoreRequest,
  shapeRestoreResult,
  VIEWPORT_RESTORE_MAX_AGE_MS,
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

describe("restore handshake shapes", () => {
  test("a request needs a well-formed nonce", () => {
    expect(shapeRestoreRequest({ nonce: "abc12345" })).toEqual({
      nonce: "abc12345",
    })
    expect(shapeRestoreRequest({ nonce: "short" })).toBeNull()
    expect(shapeRestoreRequest({ nonce: "has spaces in it" })).toBeNull()
    expect(shapeRestoreRequest(null)).toBeNull()
    expect(shapeRestoreRequest("abc12345")).toBeNull()
    expect(shapeRestoreRequest(["abc12345"])).toBeNull()
  })

  test("a request carries when it was written and the tab that was captured", () => {
    expect(
      shapeRestoreRequest({
        nonce: "abc12345",
        at: 1_700_000_000_000,
        targetId: "TARGET_A",
      }),
    ).toEqual({
      nonce: "abc12345",
      at: 1_700_000_000_000,
      targetId: "TARGET_A",
    })
    // junk fields are dropped, never guessed
    expect(
      shapeRestoreRequest({
        nonce: "abc12345",
        at: "soon",
        targetId: 42,
      }),
    ).toEqual({ nonce: "abc12345" })
    expect(shapeRestoreRequest({ nonce: "abc12345", targetId: "" })).toEqual({
      nonce: "abc12345",
    })
  })

  test("a request goes stale once its capture has certainly stopped waiting", () => {
    const now = 1_700_000_000_000
    const fresh = { nonce: "abc12345", at: now - 1_000 }
    expect(restoreRequestStale(fresh, now)).toBe(false)
    expect(
      restoreRequestStale(fresh, now + VIEWPORT_RESTORE_MAX_AGE_MS + 1),
    ).toBe(true)
    // an unstamped request (an older capture tool) is never called stale
    expect(restoreRequestStale({ nonce: "abc12345" }, now + 1e9)).toBe(false)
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
    const pending = requestViewportRestore(dir, {
      targetId: "TARGET_A",
      timeoutMs: 2_000,
    })
    // the recorder consumes the request on its poll and answers the nonce
    let request: Awaited<ReturnType<typeof readRestoreRequest>> = null
    for (let i = 0; i < 20 && !request; i += 1) {
      await Bun.sleep(25)
      request = readRestoreRequest(dir)
    }
    if (!request) throw new Error("recorder never saw the request")
    expect(request.nonce).toHaveLength(24)
    expect(request.targetId).toBe("TARGET_A")
    expect(typeof request.at).toBe("number")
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
    const pending = requestViewportRestore(dir, { timeoutMs: 300 })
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
    const result = await requestViewportRestore(dir, { timeoutMs: 250 })
    expect(result).toBeNull()
    // and takes its request with it: a recorder that comes up later must
    // not heal on behalf of a capture that already left
    expect(readdirSync(dir)).toHaveLength(0)
  })

  test("a stale request is dropped, never applied by a late recorder", async () => {
    const dir = scratch()
    writeFileSync(
      restoreRequestFile(dir),
      JSON.stringify({
        nonce: "abc12345",
        at: Date.now() - VIEWPORT_RESTORE_MAX_AGE_MS - 1,
      }),
    )
    let ran = 0
    const served = await serveViewportRestore(dir, async () => {
      ran += 1
      return "320|700|2|1|"
    })
    expect(served).toBe(false)
    expect(ran).toBe(0)
    expect(readdirSync(dir)).toHaveLength(0)
  })

  test("the recorder's callback receives the captured tab", async () => {
    const dir = scratch()
    writeFileSync(
      restoreRequestFile(dir),
      JSON.stringify({ nonce: "abc12345", at: Date.now(), targetId: "T1" }),
    )
    let seen: unknown = null
    await serveViewportRestore(dir, async (request) => {
      seen = request
      return "x"
    })
    expect(seen).toMatchObject({ nonce: "abc12345", targetId: "T1" })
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
