import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { describe, expect, mock, test } from "bun:test"
import { act, StrictMode } from "react"
import { createRoot, type Root } from "react-dom/client"

// The proximity watch needs a layout engine; happy-dom has none. Media is
// near at once unless a test holds it back (the leak of mock.module across
// files keeps every other suite on the "near" default).
const held = new Set<() => void>()
let hold = false
mock.module("./near-viewport", () => ({
  watchNear: (_element: Element, onNear: () => void) => {
    if (hold) held.add(onNear)
    else onNear()
    return () => {}
  },
}))

import {
  DeferredMedia,
  MediaImage,
  type MediaScope,
  MediaScopeProvider,
} from "./MediaDownload"

/**
 * The open thread's media scope: what may start loading, when, at what
 * size, and what a failed snapshot reports. A chat with many images used
 * to request every one at open — twice, live then snapshot.
 */

const LIVE = "/api/workspace/image?path=%2Fhome%2Fagent%2Fworkspace%2Fa.png"
const SNAP = "/api/workspace/snapshot/id-1/a.png"
const THUMB = "/api/workspace/snapshot/id-1/thumb.webp"

const scopeOf = (patch: Partial<MediaScope> = {}): MediaScope => ({
  ready: true,
  sizeOf: () => null,
  thumbOf: () => null,
  reportBroken: () => {},
  ...patch,
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms = 30) {
  await act(async () => {
    await sleep(ms)
  })
}

async function mount(node: React.ReactNode) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  let root: Root | null = null
  await act(async () => {
    root = createRoot(container)
    root.render(<StrictMode>{node}</StrictMode>)
  })
  await flush(10)
  return {
    container,
    async rerender(next: React.ReactNode) {
      await act(async () => root?.render(<StrictMode>{next}</StrictMode>))
      await flush(10)
    },
    async unmount() {
      await act(async () => root?.unmount())
      container.remove()
    },
  }
}

function fire(el: HTMLElement, type: "load" | "error") {
  return act(async () => {
    el.dispatchEvent(new window.Event(type, { bubbles: false }))
  })
}

function natural(img: HTMLElement, width: number, height: number) {
  Object.defineProperty(img, "naturalWidth", {
    value: width,
    configurable: true,
  })
  Object.defineProperty(img, "naturalHeight", {
    value: height,
    configurable: true,
  })
}

const image = (container: HTMLElement) =>
  container.querySelector("img.ob-media-tap") as HTMLImageElement

describe("media scope", () => {
  test("a live URL waits for the thread's manifest; a snapshot loads at once", async () => {
    const scope = scopeOf({ ready: false })
    const view = await mount(
      <MediaScopeProvider value={scope}>
        <MediaImage src={LIVE} />
      </MediaScopeProvider>,
    )
    try {
      expect(
        image(view.container)
          .getAttribute("src")
          ?.startsWith("data:image/svg+xml"),
      ).toBe(true)
      await view.rerender(
        <MediaScopeProvider value={scopeOf({ ready: true })}>
          <MediaImage src={LIVE} />
        </MediaScopeProvider>,
      )
      expect(image(view.container).getAttribute("src")).toBe(LIVE)
      await view.rerender(
        <MediaScopeProvider value={scopeOf({ ready: false })}>
          <MediaImage src={SNAP} />
        </MediaScopeProvider>,
      )
      expect(image(view.container).getAttribute("src")).toBe(SNAP)
    } finally {
      await view.unmount()
    }
  })

  test("media that has not come near keeps a stand-in of its size", async () => {
    hold = true
    held.clear()
    const view = await mount(
      <MediaScopeProvider
        value={scopeOf({ sizeOf: () => ({ width: 1920, height: 1200 }) })}
      >
        <MediaImage src={SNAP} alt="shot" />
        <DeferredMedia src={SNAP}>
          {/* biome-ignore lint/a11y/useMediaCaption: a stand-in for the deferred media, never played */}
          <video src={SNAP} />
        </DeferredMedia>
      </MediaScopeProvider>,
    )
    try {
      const img = image(view.container)
      expect(img.getAttribute("src")?.startsWith("data:image/svg+xml")).toBe(
        true,
      )
      expect(img.getAttribute("width")).toBe("1920")
      expect(img.getAttribute("height")).toBe("1200")
      expect(img.alt).toBe("shot")
      expect(view.container.querySelector("video")).toBeNull()
      // StrictMode runs each effect twice; both watchers are waiting.
      expect(held.size).toBe(4)
      await act(async () => {
        for (const near of held) near()
      })
      await flush()
      expect(image(view.container).getAttribute("src")).toBe(SNAP)
      expect(view.container.querySelector("video")).not.toBeNull()
    } finally {
      hold = false
      held.clear()
      await view.unmount()
    }
  })

  test("an image of unknown size stays unseen until it has loaded", async () => {
    const view = await mount(
      <MediaScopeProvider value={scopeOf()}>
        <MediaImage src={SNAP} />
      </MediaScopeProvider>,
    )
    try {
      const img = image(view.container)
      expect(img.className).toContain("ob-media-unseen")
      expect(img.getAttribute("width")).toBe("960")
      expect(img.getAttribute("height")).toBe("600")
      natural(img, 1024, 768)
      await fire(img, "load")
      expect(image(view.container).className).not.toContain("ob-media-unseen")
      expect(image(view.container).getAttribute("width")).toBe("1024")
      expect(image(view.container).getAttribute("height")).toBe("768")
      expect(view.container.querySelector(".ob-media-loading")).toBeNull()
    } finally {
      await view.unmount()
    }
    const sized = await mount(
      <MediaScopeProvider
        value={scopeOf({
          sizeOf: (src) => (src === SNAP ? { width: 640, height: 480 } : null),
        })}
      >
        <MediaImage src={SNAP} />
      </MediaScopeProvider>,
    )
    try {
      expect(image(sized.container).className).not.toContain("ob-media-unseen")
      expect(image(sized.container).getAttribute("width")).toBe("640")
    } finally {
      await sized.unmount()
    }
  })

  test("chat shows the thumbnail; download and lightbox keep the original", async () => {
    history.replaceState(null, "", "/chat?thread=s1")
    const view = await mount(
      <MediaScopeProvider
        value={scopeOf({ thumbOf: (src) => (src === SNAP ? THUMB : null) })}
      >
        <MediaImage src={SNAP} alt="shot" />
      </MediaScopeProvider>,
    )
    try {
      expect(image(view.container).getAttribute("src")).toBe(THUMB)
      expect(
        view.container
          .querySelector<HTMLAnchorElement>("a.ob-dl-btn")
          ?.getAttribute("href"),
      ).toBe(SNAP)
      await act(async () => {
        image(view.container).dispatchEvent(
          new window.MouseEvent("click", { bubbles: true }),
        )
      })
      await flush()
      // happy-dom never loads images, so the viewer may already show its
      // error state; either way it asked for the original, never the
      // thumbnail.
      const light = document.body.querySelector(".ob-lightbox")
      expect(light).toBeTruthy()
      expect(light?.innerHTML).toContain(SNAP)
      expect(light?.innerHTML).not.toContain("thumb.webp")
      history.replaceState(null, "", "/")
    } finally {
      await view.unmount()
    }
  })

  test("a failed thumbnail falls back to the original; a failed original is reported", async () => {
    const broken: string[] = []
    const view = await mount(
      <MediaScopeProvider
        value={scopeOf({
          thumbOf: () => THUMB,
          reportBroken: (src) => broken.push(src),
        })}
      >
        <MediaImage src={SNAP} />
      </MediaScopeProvider>,
    )
    try {
      await fire(image(view.container), "error")
      expect(image(view.container).getAttribute("src")).toBe(SNAP)
      expect(broken).toEqual([])
      await fire(image(view.container), "error")
      expect(
        view.container.querySelector(".ob-media-broken")?.textContent,
      ).toContain("could not be loaded")
      expect(broken).toEqual([SNAP])
    } finally {
      await view.unmount()
    }
  })

  test("a failed live image is broken, not reported as a pruned snapshot", async () => {
    const broken: string[] = []
    const view = await mount(
      <MediaScopeProvider
        value={scopeOf({ reportBroken: (src) => broken.push(src) })}
      >
        <MediaImage src={LIVE} alt="gone" />
      </MediaScopeProvider>,
    )
    try {
      await fire(image(view.container), "error")
      expect(
        view.container.querySelector(".ob-media-broken")?.textContent,
      ).toContain("gone")
      expect(broken).toEqual([])
      // A replaced source is a new image, not a failed one.
      await view.rerender(
        <MediaScopeProvider value={scopeOf()}>
          <MediaImage src={SNAP} />
        </MediaScopeProvider>,
      )
      expect(view.container.querySelector(".ob-media-broken")).toBeNull()
      expect(image(view.container).getAttribute("src")).toBe(SNAP)
    } finally {
      await view.unmount()
    }
  })
})
