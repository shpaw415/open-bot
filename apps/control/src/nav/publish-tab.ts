// Runs as a long-lived desktop CLI, never in the control plane. No credentials
// enter Chrome. The plugin receives only the selected audio/video payloads.
import { readFileSync, statSync } from "node:fs"
import {
  boundCdpPort,
  type CdpSocket,
  connectCdpSocket,
  evaluate,
  screenHeld,
} from "./cdp"
import { isTabId, protectedTabs } from "./share-tabs"

const [thread, tabId, receiverId, plugin, sound, ...extra] =
  process.argv.slice(2)
const audio = sound === "--audio"
const token = process.env.OPEN_BOT_LLM_TOKEN
const base = process.env.OPEN_BOT_CONTROL_URL || "http://open-bot:8787"
const ticket = process.env.OB_COMMAND_TICKET
const endpoint = `${base}/api/tab-stream/publish`
const nonce = crypto.randomUUID()
let running = true

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("unavailable")
}

async function post(fields: Record<string, unknown>) {
  const res = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(4000),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(fields),
  })
  check(res.ok)
  return (await res.json()) as { key?: string; attached?: boolean }
}

function stamp(file: string) {
  const info = statSync(file, { throwIfNoEntry: false, bigint: true })
  return info && `${String(info.ino)}:${info.ctimeNs}`
}

// Uses the verified receiver in the foreground agent's original share.
// Bound both bytes and count while a control request is in flight.
const bridge = `(async () => {
  const expected = "${nonce}"
  const stream = window.share?.stream
  const video = stream?.getVideoTracks()[0]
  if (window.__obPublish || !video || video.getSettings().displaySurface !== "browser" ||
      stream.getVideoTracks().length !== 1 || stream.getAudioTracks().length !== ${Number(audio)})
    return false
  function current() {
    return share.stream === stream && video.getCaptureHandle()?.handle === expected &&
      stream.getTracks().every(t => t.readyState === "live")
  }
  for (let i = 0; i < 30 && !current(); ++i) await new Promise(r => setTimeout(r, 50))
  if (!current()) return false
  const chunks = []
  let bytes = 0, encoder, watchdog, draw, picture, frames, paint
  function stop() {
    clearTimeout(watchdog)
    clearInterval(draw)
    if (picture) picture.srcObject = null
    if (frames) for (const t of frames.getVideoTracks()) t.stop()
    if (encoder?.state === "recording") encoder.stop()
    chunks.length = 0
    share.stop()
    delete window.__obPublish
  }
  function refresh() {
    clearTimeout(watchdog)
    watchdog = setTimeout(stop, 7500)
  }
  video.addEventListener("capturehandlechange", () => { if (!current()) stop() })
  async function poll(attached) {
    if (!current()) { stop(); return false }
    refresh()
    if (attached && !encoder) {
      // Chrome can emit just one video frame for a quiet tab. Normalize the
      // cadence so MSE has a continuous timeline alongside the audio.
      picture = document.createElement("video")
      picture.srcObject = stream
      picture.muted = true
      await picture.play()
      if (!current() || !picture.videoWidth) return false
      const canvas = document.createElement("canvas")
      const scale = Math.min(1, 1920/picture.videoWidth, 1080/picture.videoHeight)
      canvas.width = Math.round(picture.videoWidth*scale)
      canvas.height = Math.round(picture.videoHeight*scale)
      const ctx = canvas.getContext("2d", {alpha:false})
      paint = () => {
        if (!current()) return stop()
        ctx.drawImage(picture,0,0,canvas.width,canvas.height)
      }
      paint()
      frames = canvas.captureStream(20)
      for (const track of stream.getAudioTracks()) frames.addTrack(track)
      draw = setInterval(paint,50)
      encoder = new MediaRecorder(frames, {
        mimeType: 'video/webm;codecs=vp8${audio ? ",opus" : ""}',
        videoBitsPerSecond: 1500000, audioBitsPerSecond: 96000
      })
      encoder.ondataavailable = ({data}) => {
        if (!data.size) return
        if (!current() || chunks.length >= 24 || data.size > 1050000 || (bytes += data.size) > 3000000)
          return stop()
        chunks.push(data)
      }
      encoder.onerror = stop
      encoder.start(300)
    }
    // Background tabs throttle ordinary timers. Refresh the captured
    // canvas on each publisher read as well, including video-only shares.
    if (paint) paint()
    const chunk = chunks.shift()
    if (!chunk) return ""
    bytes -= chunk.size
    const data = new Uint8Array(await chunk.arrayBuffer())
    let binary = ""
    for (let i=0; i<data.length; i+=16384) binary += String.fromCharCode(...data.subarray(i,i+16384))
    return current() ? btoa(binary) : false
  }
  refresh()
  window.__obPublish = { poll, stop, nonce: expected }
  return true
})()`

async function main() {
  check(
    /^[\w-]{1,128}$/.test(thread) &&
      isTabId(tabId) &&
      isTabId(receiverId) &&
      /^[a-z0-9][a-z0-9-]{1,62}$/.test(plugin) &&
      (!sound || audio) &&
      !extra.length &&
      token &&
      ticket,
  )
  const port = boundCdpPort(thread, 0)
  const dir = "/home/agent/.open-bot"
  const release = `${dir}/vnc/${thread}.hold-ended`
  const reservation = `${dir}/devtools/${thread}/share-tabs.json`
  const commandPath = `/run/open-bot/screens/.commands/${thread}.ticket`
  const before = stamp(release)
  const initial = stamp(reservation)
  const valid = () =>
    !screenHeld(thread) &&
    before === stamp(release) &&
    initial === stamp(reservation) &&
    boundCdpPort(thread, 0) === port &&
    `${thread} ${readFileSync(commandPath, "utf8").trim()}` === ticket
  check(initial && valid())
  const pair = await protectedTabs(port, thread)
  check(pair?.sourceId === tabId && pair.receiverId === receiverId)
  let source: CdpSocket | undefined,
    receiver: CdpSocket | undefined,
    contextId: number | undefined
  let key: string | undefined
  try {
    source = await connectCdpSocket(port, tabId)
    receiver = await connectCdpSocket(port, receiverId)
    check(
      source.targetId === tabId && receiver.targetId === receiverId && valid(),
    )
    check(receiver.targetUrl && source.targetUrl)
    const sourceUrl = new URL(source.targetUrl)
    check(
      sourceUrl.protocol === "https:" ||
        (sourceUrl.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(sourceUrl.hostname)),
    )
    const url = new URL(receiver.targetUrl)
    check(
      url.protocol === "http:" &&
        url.hostname === "127.0.0.1" &&
        url.port &&
        /^\/[a-f0-9-]{36}\/$/.test(url.pathname) &&
        !url.search &&
        !url.hash &&
        !url.username &&
        !url.password,
    )
    check(
      (await evaluate(
        receiver,
        `location.href === ${JSON.stringify(url.href)} && !window.__obPublish && window.share?.state === "live"`,
      )) === true,
    )
    for (const socket of [source, receiver]) {
      socket.onEvent?.((raw) => {
        const e = raw as {
          method: string
          params?: { frame?: { parentId?: string } }
        }
        if (
          (e.method === "Page.frameNavigated" && !e.params?.frame?.parentId) ||
          e.method === "Page.navigatedWithinDocument" ||
          e.method === "Inspector.detached"
        )
          running = false
      })
      await socket.call("Page.enable")
    }
    const { frameTree } = (await source.call("Page.getFrameTree")) as {
      frameTree: { frame: { id: string } }
    }
    const isolated = (await source.call("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
    })) as { executionContextId: number }
    contextId = isolated.executionContextId
    check(running && valid())
    // Only the chosen source can expose this random handle to the receiver.
    await evaluate(
      source,
      `navigator.mediaDevices.setCaptureHandleConfig({
      handle:"${nonce}", permittedOrigins:[${JSON.stringify(url.origin)}]})`,
      { contextId },
    )
    check((await evaluate(receiver, bridge)) === true && running && valid())
    const reply = await post({ op: "begin", thread, tabId, plugin, audio })
    key = reply.key
    check(key)
    console.log(JSON.stringify({ publishing: true, plugin, tabId, audio }))
    let attached = false
    let seq = 0
    while (running && valid()) {
      const chunk = await evaluate(
        receiver,
        `window.__obPublish?.nonce === "${nonce}" && __obPublish.poll(${attached})`,
      )
      check(running && valid() && typeof chunk === "string")
      const status = await post(
        chunk ? { op: "chunk", key, seq: seq++, chunk } : { op: "poll", key },
      )
      attached = status.attached === true
      await Bun.sleep(attached ? 110 : 350)
    }
  } finally {
    if (key) void post({ op: "stop", key }).catch(() => {})
    try {
      if (valid()) {
        await receiver
          ?.call("Runtime.evaluate", {
            expression: `if (window.__obPublish?.nonce === "${nonce}") __obPublish.stop()`,
          })
          .catch(() => {})
        if (source && contextId && valid())
          await evaluate(
            source,
            "navigator.mediaDevices.setCaptureHandleConfig({})",
            { contextId },
          ).catch(() => {})
      }
    } finally {
      source?.close()
      receiver?.close()
    }
  }
}

process.on("SIGTERM", () => {
  running = false
})
process.on("SIGINT", () => {
  running = false
})
main().catch(() => {
  console.error(
    "Managed share unavailable or ended. Check the exact protected tabs, selected source, audio and plugin permission. Do not automatically recapture.",
  )
  process.exitCode = 1
})
