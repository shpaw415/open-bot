import { afterEach, expect, test } from "bun:test"
import { createTabShare } from "./seed/skills/desktop/tab-share.js"

// Exercise the receiver's failure paths without a desktop or real devices.
const originals = new Map<string, PropertyDescriptor | undefined>()
function mockGlobal(key: string, value: unknown) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  Object.defineProperty(globalThis, key, { configurable: true, value })
}
afterEach(() => {
  for (const [key, original] of originals) {
    if (original) Object.defineProperty(globalThis, key, original)
    else Reflect.deleteProperty(globalThis, key)
  }
  originals.clear()
})

class Track extends EventTarget {
  readyState = "live"
  enabled = true
  muted = false
  constructor(readonly surface = "browser") {
    super()
  }
  stop() {
    this.readyState = "ended"
  }
  getSettings() {
    return { displaySurface: this.surface }
  }
}

function stream(video: Track, sound?: Track) {
  return Object.assign(new EventTarget(), {
    getVideoTracks: () => [video],
    getAudioTracks: () => (sound ? [sound] : []),
    getTracks: () => (sound ? [video, sound] : [video]),
  })
}

function receiver(picker: () => Promise<unknown>) {
  const page = Object.assign(new EventTarget(), {
    isSecureContext: true,
    top: {},
  })
  page.top = page
  const origin = { hostname: "127.0.0.1" }
  mockGlobal("window", page)
  mockGlobal("location", origin)
  mockGlobal("navigator", { mediaDevices: { getDisplayMedia: picker } })
  mockGlobal("document", { createElement: () => ({ play: async () => {} }) })
  let closed = 0
  mockGlobal(
    "AudioContext",
    class {
      async resume() {}
      async close() {
        closed++
      }
      createAnalyser() {
        return {}
      }
      createMediaStreamSource() {
        return { connect() {} }
      }
    },
  )
  return { page, origin, closed: () => closed, share: createTabShare() }
}

test("a frame or remote page cannot start capture", async () => {
  let requests = 0
  const { page, origin, share } = receiver(async () => requests++)
  page.top = {}
  await expect(share.start()).rejects.toThrow("loopback")
  page.top = page
  origin.hostname = "example.org"
  await expect(share.start()).rejects.toThrow("loopback")
  expect(requests).toBe(0)
})

test.each([
  ["monitor", true, true],
  ["window", false, false],
  ["browser", true, false],
  ["browser", false, true],
] as const)(
  "rejects %s with requested audio %s and received audio %s",
  async (surface, audio, received) => {
    const video = new Track(surface)
    const sound = received ? new Track() : undefined
    const { share, closed } = receiver(async () => stream(video, sound))
    await expect(share.start({ audio })).rejects.toThrow(
      "Expected one live browser tab",
    )
    expect(video.readyState).toBe("ended")
    if (sound) expect(sound.readyState).toBe("ended")
    expect(share.stream).toBeNull()
    expect(closed()).toBe(Number(audio))
  },
)

test("a late picker result after stop is discarded and cannot open another chooser", async () => {
  const video = new Track()
  let requests = 0
  const { share } = receiver(async () => {
    requests++
    return stream(video)
  })
  const pending = share.start()
  const duplicate = share.start()
  share.stop()
  await expect(duplicate).rejects.toThrow("pending")
  await expect(pending).rejects.toThrow("stopped")
  expect(share.stream).toBeNull()
  expect(video.readyState).toBe("ended")
  await expect(share.start()).rejects.toThrow("finished")
  expect(requests).toBe(1)
})

test.each(["ended", "pagehide", "direct"])(
  "releases both tracks and the audio context on %s",
  async (reason) => {
    const video = new Track()
    const sound = new Track()
    const { share, page, closed } = receiver(async () => stream(video, sound))
    await share.start({ audio: true })
    if (reason === "ended") sound.dispatchEvent(new Event("ended"))
    else if (reason === "direct") video.stop()
    else page.dispatchEvent(new Event("pagehide"))
    expect(share.stream).toBeNull()
    expect(video.readyState).toBe("ended")
    expect(sound.readyState).toBe("ended")
    expect((await share.check()).verified).toBe(false)
    expect(closed()).toBe(1)
  },
)
