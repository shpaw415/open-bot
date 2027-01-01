// Serve as a module in a private, agent-owned loopback receiver. No signaling,
// storage or network transport. Keep the stream here when a viewer reconnects.
export function createTabShare() {
  let current = null
  let state = "idle"

  function finish(attempt, reason) {
    if (!attempt || current !== attempt) return
    current = null
    state = reason
    attempt.events.abort()
    for (const track of attempt.tracks ?? []) track.stop()
    if (attempt.video) attempt.video.srcObject = null
    attempt.context?.close().catch(() => {})
  }

  function live(attempt) {
    if (!attempt || current !== attempt || !attempt.tracks) return false
    // MediaStreamTrack.stop() does not dispatch an ended event.
    if (attempt.tracks.some((track) => track.readyState !== "live")) {
      finish(attempt, "ended")
      return false
    }
    return true
  }

  // Called directly from the receiver's Start button. Never retry the picker
  // here: cancellation, user stop and an unclassified loss are terminal.
  async function start({ audio = false } = {}) {
    if (
      window.top !== window ||
      !window.isSecureContext ||
      !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)
    )
      throw new Error("Use the managed desktop's top-level loopback receiver.")
    if (typeof audio !== "boolean")
      throw new Error("Expected an audio boolean.")
    if (current) {
      if (live(current) && current.audio === audio) return current.stream
      throw new Error(
        "Share already pending or active. Check it before continuing.",
      )
    }
    if (state !== "idle") throw new Error("This share has finished.")
    const attempt = { audio, events: new AbortController() }
    current = attempt
    state = "choosing"
    const options = { once: true, signal: attempt.events.signal }
    window.addEventListener(
      "pagehide",
      () => finish(attempt, "stopped"),
      options,
    )
    try {
      if (audio) {
        attempt.context = new AudioContext()
        attempt.context.resume().catch(() => {})
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: "browser" },
        audio,
        selfBrowserSurface: "exclude",
        surfaceSwitching: "exclude",
        monitorTypeSurfaces: "exclude",
        systemAudio: "exclude",
      })
      if (current !== attempt) {
        for (const track of stream.getTracks()) track.stop()
        throw new Error("Share stopped while choosing.")
      }
      attempt.stream = stream
      attempt.tracks = stream.getTracks()
      const [picture] = stream.getVideoTracks()
      if (
        stream.getVideoTracks().length !== 1 ||
        picture.getSettings().displaySurface !== "browser" ||
        stream.getAudioTracks().length !== Number(audio) ||
        !live(attempt)
      )
        throw new Error(
          "Expected one live browser tab with the requested audio setting.",
        )
      for (const track of attempt.tracks)
        track.addEventListener("ended", () => finish(attempt, "ended"), options)
      stream.addEventListener(
        "removetrack",
        () => finish(attempt, "ended"),
        options,
      )
      stream.addEventListener(
        "addtrack",
        () => finish(attempt, "ended"),
        options,
      )
      const video = document.createElement("video")
      attempt.video = video
      video.muted = true
      video.srcObject = stream
      video.play().catch(() => {}) // A blocked preview cannot pass check().
      if (audio) {
        attempt.analyser = attempt.context.createAnalyser()
        attempt.context
          .createMediaStreamSource(stream)
          .connect(attempt.analyser)
      }
      state = "live"
      return stream
    } catch (error) {
      finish(attempt, "failed")
      throw error
    }
  }

  // Sample afresh on each check. A still slide or quiet passage can be
  // healthy, so inconclusive signal evidence never initiates another share.
  async function check() {
    const attempt = current
    if (!live(attempt)) return { state, verified: false }
    const { video, analyser, tracks } = attempt
    const samples = analyser && new Float32Array(analyser.fftSize)
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 16
    const ctx = canvas.getContext("2d", { willReadFrequently: true })
    let previous
    let visible = false
    let changing = false
    let sound = false
    const until = performance.now() + 3000
    while (live(attempt) && performance.now() < until) {
      if (ctx && video.readyState >= 2) {
        ctx.drawImage(video, 0, 0, 16, 16)
        const pixels = ctx.getImageData(0, 0, 16, 16).data
        for (let i = 0; i < pixels.length; i++) {
          if (i % 4 === 3) continue
          if (pixels[i] > 16) visible = true
          if (previous && Math.abs(pixels[i] - previous[i]) > 8) changing = true
        }
        previous = pixels
      }
      if (analyser) {
        analyser.getFloatTimeDomainData(samples)
        if (samples.some((value) => Math.abs(value) > 0.001)) sound = true
      }
      if (visible && changing && (!attempt.audio || sound)) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!live(attempt)) return { state: "interrupted", verified: false }
    const enabled = tracks.every((track) => track.enabled && !track.muted)
    return {
      state,
      visible,
      changing,
      audioRequested: attempt.audio,
      sound,
      verified: enabled && visible && changing && (!attempt.audio || sound),
    }
  }

  return {
    start,
    check,
    get state() {
      if (state === "live") live(current)
      return state
    },
    get stream() {
      return live(current) ? current.stream : null
    },
    stop() {
      finish(current, "stopped")
    },
  }
}
