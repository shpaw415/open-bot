import { describe, expect, test } from "bun:test"
import {
  captureReceipt,
  captureTransform,
  clipShifted,
  FACTS_EXPRESSION,
  factsDrifted,
  pickCaptureTarget,
  pngSize,
  scaledClip,
  scrollbarWidth,
  shapeFacts,
  shotSize,
  shouldReshoot,
  visualViewport,
} from "./xshot"

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

describe("screenshot resolution", () => {
  test("accepts a scale or a size", () => {
    expect(shotSize("2")).toEqual({ width: null, height: null, scale: 2 })
    expect(shotSize("2x")).toEqual({ width: null, height: null, scale: 2 })
    expect(shotSize("2560x1600")).toEqual({
      width: 2560,
      height: 1600,
      scale: 1,
    })
  })

  test("rejects a blurry upscale request", () => {
    expect(() => shotSize("4")).toThrow()
    expect(() => shotSize("100x100")).toThrow()
    expect(() => shotSize("sharp")).toThrow()
    // #47: the rejection names the real limits instead of implying only
    // "2" and 2560x1600 exist.
    expect(() => shotSize("320x1900")).toThrow("640")
    expect(() => shotSize("320x1900")).toThrow("480")
    expect(() => shotSize("sharp")).toThrow("WxH")
  })
})

describe("capture transform", () => {
  test("pngSize reads the IHDR dimensions and rejects non-PNG bytes", () => {
    expect(pngSize(pngHeader(3840, 2400))).toEqual({
      width: 3840,
      height: 2400,
    })
    expect(pngSize(new Uint8Array(24))).toBeNull()
    expect(pngSize(pngHeader(10, 10).slice(0, 12))).toBeNull()
  })

  test("factor is measured from the PNG, and the CSS offset scales by dpr", () => {
    // 2x clip-scale shot under 3x page zoom: PNG = css * 2 * 3, and the
    // window origin the page reports (CSS px) must land in device px.
    const transform = captureTransform({
      pngWidth: 1920,
      pngHeight: 1200,
      cssWidth: 320,
      cssHeight: 200,
      dpr: 3,
      oxCss: 4,
      oyCss: 125,
    })
    expect(transform.factor).toBe(6)
    expect(transform.yFactor).toBe(6)
    expect(transform.ox).toBe(12)
    expect(transform.oy).toBe(375)
    expect(transform.dpr).toBe(3)
  })

  test("at dpr 1 the transform is the plain ratio and offset", () => {
    const transform = captureTransform({
      pngWidth: 3822,
      pngHeight: 2148,
      cssWidth: 1911,
      cssHeight: 1074,
      dpr: 1,
      oxCss: 4,
      oyCss: 125,
    })
    expect(transform.factor).toBe(2)
    expect(transform.ox).toBe(4)
    expect(transform.oy).toBe(125)
  })

  test("reshoots only an identical capture on a still-painting page (#67)", () => {
    expect(shouldReshoot("abc", "abc", true)).toBe(true)
    // A static page legitimately captures identical bytes — no reshoot.
    expect(shouldReshoot("abc", "abc", false)).toBe(false)
    expect(shouldReshoot("abc", "def", true)).toBe(false)
    expect(shouldReshoot("", "", true)).toBe(false)
  })
})

describe("scaled clip (#126)", () => {
  // Page.captureScreenshot clip x/y are DOCUMENT coordinates: at
  // scrollY 2400 a (0,0) clip captured blank surface, while anchoring
  // at the visual viewport's page offset captured the visible page.
  const scrolled = {
    layoutViewport: {
      pageX: 12,
      pageY: 2400,
      clientWidth: 980,
      clientHeight: 2144,
    },
    cssLayoutViewport: {
      pageX: 0,
      pageY: 2400,
      clientWidth: 980,
      clientHeight: 2144,
    },
    cssVisualViewport: {
      pageX: 12,
      pageY: 2400,
      clientWidth: 320,
      clientHeight: 700,
    },
  }

  test("visualViewport prefers the css visual viewport over layout", () => {
    expect(visualViewport(scrolled)).toEqual({
      x: 12,
      y: 2400,
      width: 320,
      height: 700,
    })
  })

  test("visualViewport falls back to layout, then throws on junk", () => {
    expect(
      visualViewport({
        cssLayoutViewport: {
          pageX: 0,
          pageY: 50,
          clientWidth: 800,
          clientHeight: 600,
        },
      }),
    ).toEqual({ x: 0, y: 50, width: 800, height: 600 })
    expect(() => visualViewport({})).toThrow("no page size")
  })

  test("scaledClip anchors at the visual page offset with the scale", () => {
    expect(scaledClip(scrolled, 2)).toEqual({
      x: 12,
      y: 2400,
      width: 320,
      height: 700,
      scale: 2,
    })
  })

  test("scaledClip converts CSS to DIP document space under browser zoom", () => {
    // Live zoom-200 metrics: css visual 948x537 at pageY 2400, DIP
    // layout 1896x1074. The CSS-space clip captured blank; the
    // DIP-scaled rect captured the visible page.
    const zoomed = {
      layoutViewport: {
        pageX: 0,
        pageY: 4800,
        clientWidth: 1896,
        clientHeight: 1074,
      },
      cssLayoutViewport: {
        pageX: 0,
        pageY: 2400,
        clientWidth: 948,
        clientHeight: 537,
      },
      cssVisualViewport: {
        pageX: 0,
        pageY: 2400,
        clientWidth: 948,
        clientHeight: 537,
      },
    }
    expect(scaledClip(zoomed, 2)).toEqual({
      x: 0,
      y: 4800,
      width: 1896,
      height: 1074,
      scale: 2,
    })
    // The CSS view (transform denominators) stays in CSS pixels.
    expect(visualViewport(zoomed)).toEqual({
      x: 0,
      y: 2400,
      width: 948,
      height: 537,
    })
  })

  test("clipShifted spots the zoom+emulation DIP flip after a shot", () => {
    // First read in that state reports DIP==CSS; after one capture the
    // layout origin flips to real DIP (2400 -> 4800). The stale clip
    // must read as shifted; a stable clip must not.
    const stale = {
      layoutViewport: {
        pageX: 0,
        pageY: 2400,
        clientWidth: 320,
        clientHeight: 700,
      },
      cssLayoutViewport: {
        pageX: 0,
        pageY: 2400,
        clientWidth: 320,
        clientHeight: 700,
      },
      cssVisualViewport: {
        pageX: 0,
        pageY: 2400,
        clientWidth: 320,
        clientHeight: 700,
      },
    }
    const fresh = {
      ...stale,
      layoutViewport: {
        pageX: 0,
        pageY: 4800,
        clientWidth: 320,
        clientHeight: 700,
      },
    }
    expect(scaledClip(stale, 2).y).toBe(2400)
    expect(scaledClip(fresh, 2).y).toBe(4800)
    expect(clipShifted(scaledClip(stale, 2), scaledClip(fresh, 2))).toBe(true)
    expect(clipShifted(scaledClip(fresh, 2), scaledClip(fresh, 2))).toBe(false)
  })
})

describe("stale frame recovery (#67)", () => {
  test("settle expression waits two animation frames", async () => {
    const { FRAME_SETTLE_EXPRESSION } = await import("./xshot")
    expect(FRAME_SETTLE_EXPRESSION).toContain("requestAnimationFrame")
    expect(
      FRAME_SETTLE_EXPRESSION.match(/requestAnimationFrame/g),
    ).toHaveLength(2)
  })
})

// Measured by `bun scripts/verify-viewport-wedge.ts` on Chrome 154 (a
// development host, headless=new) with one socket holding `viewport
// 320x700` mobile: a clipped capture from a second socket leaves the page at
// clientWidth 305 (the 15 px classic scrollbar #303 reports) and dpr 1,
// where it measured 320 / dpr 2 before — and it stays that way past the
// capture. Not yet exercised on a desktop.
const BEFORE = shapeFacts({
  innerWidth: 320,
  innerHeight: 700,
  clientWidth: 320,
  visualWidth: 320,
  visualHeight: 700,
  scale: 1,
  dpr: 2,
})
const WEDGED = shapeFacts({
  innerWidth: 320,
  innerHeight: 700,
  clientWidth: 305,
  visualWidth: 305,
  visualHeight: 700,
  scale: 1,
  dpr: 1,
})

describe("screenshot-time facts (#303/#209)", () => {
  test("the probe reads clientWidth and dpr beside the visual viewport", () => {
    expect(FACTS_EXPRESSION).toContain(
      "clientWidth:document.documentElement.clientWidth",
    )
    expect(FACTS_EXPRESSION).toContain("devicePixelRatio")
    expect(FACTS_EXPRESSION).toContain("visualViewport.width")
  })

  test("shapeFacts reports the 15 px wedge and derives the scrollbar", () => {
    expect(BEFORE.clientWidth).toBe(320)
    expect(scrollbarWidth(BEFORE)).toBe(0)
    expect(WEDGED.clientWidth).toBe(305)
    expect(scrollbarWidth(WEDGED)).toBe(15)
    expect(WEDGED.dpr).toBe(1)
    // unreadable => 0, never invented
    expect(shapeFacts(undefined).innerWidth).toBe(0)
    expect(shapeFacts({ innerWidth: 320 }).scale).toBe(1)
  })

  test("factsDrifted catches the wedge and ignores pinch scaling", () => {
    expect(factsDrifted(BEFORE, WEDGED)).toBe(true)
    expect(factsDrifted(BEFORE, BEFORE)).toBe(false)
    // --desktop: the 15 px scrollbar pre-exists, only the dpr moved
    expect(factsDrifted(BEFORE, { ...BEFORE, dpr: 1 })).toBe(true)
    expect(
      factsDrifted(BEFORE, { ...BEFORE, visualWidth: 160, scale: 0.5 }),
    ).toBe(false)
  })

  test("a restored capture prints the after-restore viewport and the cause", () => {
    const { line, notes } = captureReceipt({
      clip: { x: 0, y: 0, width: 320, height: 700, scale: 2 },
      before: BEFORE,
      wedged: WEDGED,
      after: BEFORE,
      restore: { state: "restored", signature: "320|700|2|1|" },
    })
    const facts = JSON.parse(line.slice("facts ".length))
    expect(facts.clip).toEqual({
      x: 0,
      y: 0,
      width: 320,
      height: 700,
      scale: 2,
    })
    expect(facts.viewport).toMatchObject({
      innerWidth: 320,
      clientWidth: 320,
      dpr: 2,
    })
    expect(facts.scrollbar).toEqual({ width: 0 })
    expect(facts.restore).toEqual({
      state: "restored",
      signature: "320|700|2|1|",
    })
    expect(notes.join("\n")).toContain(
      "clientWidth 305 px, scrollbar 15 px, dpr 1",
    )
    expect(notes.join("\n")).toContain(
      "clientWidth 320, dpr 2, as before the capture",
    )
    // a restored capture is not a warning
    expect(notes.some((n) => n.startsWith("warning"))).toBe(false)
  })

  test("an unrestorable wedge is a loud warning naming the fix", () => {
    const { line, notes } = captureReceipt({
      clip: { x: 0, y: 0, width: 305, height: 700, scale: 2 },
      before: BEFORE,
      wedged: WEDGED,
      after: WEDGED,
      restore: { state: "unverified", reason: "no recorder answered" },
    })
    const facts = JSON.parse(line.slice("facts ".length))
    expect(facts.viewport.clientWidth).toBe(305)
    expect(facts.restore.state).toBe("unverified")
    expect(notes.join("\n")).toContain(
      "was not confirmed restored: no recorder answered",
    )
    expect(notes.join("\n")).toContain("ob-chrome viewport")
  })

  test("an unreadable page prints no viewport and says so", () => {
    // A blocked or navigating page must never read as a 0 px viewport (and
    // so never as a wedge that calls for a restore).
    const { line, notes } = captureReceipt({
      clip: { x: 0, y: 0, width: 320, height: 700, scale: 2 },
      before: null,
      wedged: null,
      after: null,
      restore: { state: "not-needed" },
    })
    const facts = JSON.parse(line.slice("facts ".length))
    expect(facts.viewport).toBeNull()
    expect(facts.scrollbar).toBeNull()
    expect(notes.join("\n")).toContain("could not be measured at capture time")
    // an unconfirmed restore with nothing measured does not invent a change
    const { notes: unsure } = captureReceipt({
      clip: null,
      before: null,
      wedged: null,
      after: BEFORE,
      restore: { state: "unverified", reason: "x" },
    })
    expect(unsure.join("\n")).toContain(
      "may have been disturbed and was not confirmed restored: x",
    )
    expect(unsure.join("\n")).not.toContain("changed the emulated viewport")
  })

  test("a legitimate pre-existing scrollbar is in the facts, not a warning (#209)", () => {
    // --desktop 1366 wide: 1351 is the layout, 15 px is the scrollbar, and
    // the PNG is 2702 because 1351 x 2 — the facts line says so, once,
    // without a note on every capture of a scrollable page.
    const desktop = { ...BEFORE, innerWidth: 1366, clientWidth: 1351 }
    const { line, notes } = captureReceipt({
      clip: { x: 0, y: 0, width: 1351, height: 700, scale: 2 },
      before: desktop,
      wedged: desktop,
      after: desktop,
      restore: { state: "not-needed" },
    })
    const facts = JSON.parse(line.slice("facts ".length))
    expect(facts.viewport.clientWidth).toBe(1351)
    expect(facts.scrollbar).toEqual({ width: 15 })
    expect(facts.restore).toEqual({ state: "not-needed" })
    expect(notes).toEqual([])
  })

  test("the capture picks the tab the recorder binds to", () => {
    const blank = {
      id: "B",
      url: "about:blank",
      webSocketDebuggerUrl: "ws://b",
    }
    const page = {
      id: "P",
      url: "http://x.test/",
      webSocketDebuggerUrl: "ws://p",
    }
    const other = {
      id: "O",
      url: "http://y.test/",
      webSocketDebuggerUrl: "ws://o",
    }
    // the recorded active tab wins while it lives
    expect(pickCaptureTarget([blank, page, other], "O")?.id).toBe("O")
    // a dead active id falls back to the first page that is not about:blank
    expect(pickCaptureTarget([blank, page, other], "GONE")?.id).toBe("P")
    expect(pickCaptureTarget([blank, page, other], "")?.id).toBe("P")
    expect(pickCaptureTarget([blank], "")?.id).toBe("B")
    expect(pickCaptureTarget([], "")).toBeNull()
  })

  test("a resized (WxH) capture prints no clip and no restore", () => {
    const { line } = captureReceipt({
      clip: null,
      before: BEFORE,
      wedged: BEFORE,
      after: BEFORE,
      restore: { state: "not-needed" },
    })
    const facts = JSON.parse(line.slice("facts ".length))
    expect(facts.clip).toBeNull()
  })
})
