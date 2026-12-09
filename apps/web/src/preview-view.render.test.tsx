import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import {
  PREVIEW_KEEP_ALIVE_MS,
  PreviewOverlay,
  PreviewPane,
  type PreviewPower,
} from "./PreviewView"

/**
 * The preview pane says when the desktop went to sleep under the open
 * preview (#182). Only the embed's own navigation may wake it, so a page
 * whose backend slept offers the click that loads the preview again —
 * never a silent dead frame.
 */

const noop = () => {}

function pane(power: PreviewPower) {
  return renderToStaticMarkup(
    <PreviewPane
      src="/api/preview/frame/t/"
      width={520}
      paneRef={{ current: null }}
      onClose={noop}
      onFullscreen={noop}
      onDrag={noop}
      power={power}
      onWake={noop}
    />,
  )
}

describe("PreviewPane — desktop power note", () => {
  test("awake shows the plain bar", () => {
    const html = pane("awake")
    expect(html).not.toContain("ob-preview-state")
    expect(html).not.toContain("Desktop asleep")
    expect(html).not.toContain(">Wake<")
    expect(html).toContain("Full screen")
  })

  test("asleep names it, as a status, and offers the wake", () => {
    const html = pane("asleep")
    expect(html).toContain('role="status"')
    expect(html).toContain("Desktop asleep")
    expect(html).toContain(">Wake<")
    // The frame stays: a static page is still worth reading.
    expect(html).toContain("<iframe")
  })

  test("waking says so and takes no second click", () => {
    const html = pane("waking")
    expect(html).toContain("Waking the desktop…")
    expect(html).not.toContain(">Wake<")
  })

  test("an expired token asks for a reload, not a wake", () => {
    const html = pane("expired")
    expect(html).toContain("Preview expired")
    expect(html).toContain(">Reload<")
    expect(html).not.toContain(">Wake<")
    expect(html).not.toContain("Desktop asleep")
  })

  test("defaults to awake", () => {
    const html = renderToStaticMarkup(
      <PreviewPane
        src="/api/preview/frame/t/"
        width={520}
        paneRef={{ current: null }}
        onClose={noop}
        onFullscreen={noop}
        onDrag={noop}
      />,
    )
    expect(html).not.toContain("ob-preview-state")
  })
})

describe("PreviewOverlay — desktop power note", () => {
  const overlay = (power: PreviewPower) =>
    renderToStaticMarkup(
      <PreviewOverlay
        src="/api/preview/frame/t/"
        onClose={noop}
        power={power}
        onWake={noop}
      />,
    )

  test("asleep offers the wake on the full-screen view too", () => {
    const html = overlay("asleep")
    expect(html).toContain("Desktop asleep")
    expect(html).toContain(">Wake<")
    expect(html).toContain("ob-preview-state")
  })

  test("awake and waking stay quiet about a click", () => {
    expect(overlay("awake")).not.toContain("ob-preview-state")
    expect(overlay("waking")).toContain("Waking the desktop…")
    expect(overlay("waking")).not.toContain(">Wake<")
  })
})

describe("preview keep-alive cadence", () => {
  test("slides the token about ten times inside its ten-minute life", () => {
    expect(PREVIEW_KEEP_ALIVE_MS).toBe(60_000)
  })
})
