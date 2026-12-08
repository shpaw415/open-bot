// Does a clipped capture from a SECOND CDP session wedge an emulation that
// another socket holds — and does the capture tool's restore handshake put
// it back? Runs a disposable Chrome on this host (skips with exit 0 when
// none is installed) and uses the real nav/viewport-restore.ts on both
// sides, so the file protocol is exercised end to end, not re-implemented.
//
//   bun scripts/verify-viewport-wedge.ts            # headless=new
//   bun scripts/verify-viewport-wedge.ts --headful  # needs a DISPLAY
//
// Exit 0 when every step measured what this file says it should; 1 when a
// step did not (a Chrome that stops wedging is worth knowing about too: the
// handshake would then be unnecessary).
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  requestViewportRestore,
  serveViewportRestore,
} from "../apps/control/src/nav/viewport-restore"

const CHROMES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium",
]
const chromePath = CHROMES.find((path) => existsSync(path))
if (!chromePath) {
  console.log("no Chrome/Chromium on this host — nothing to verify here")
  process.exit(0)
}
const headful = process.argv.includes("--headful")

type Socket = {
  call: (method: string, params?: unknown) => Promise<unknown>
  close: () => void
}
function open(url: string): Promise<Socket> {
  const ws = new WebSocket(url)
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >()
  let id = 0
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      result?: unknown
      error?: { message: string }
    }
    const waiter = pending.get(message.id ?? -1)
    if (!waiter) return
    pending.delete(message.id ?? -1)
    if (message.error) waiter.reject(new Error(message.error.message))
    else waiter.resolve(message.result)
  })
  const call = (method: string, params: unknown = {}) =>
    new Promise<unknown>((resolve, reject) => {
      const next = ++id
      pending.set(next, { resolve, reject })
      ws.send(JSON.stringify({ id: next, method, params }))
    })
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () =>
      resolve({ call, close: () => ws.close() }),
    )
    ws.addEventListener("error", reject)
  })
}

const FACTS =
  "({cw:document.documentElement.clientWidth,iw:innerWidth,ih:innerHeight,dpr:devicePixelRatio})"
type Facts = { cw: number; iw: number; ih: number; dpr: number }
const measure = async (socket: Socket): Promise<Facts> => {
  const result = (await socket.call("Runtime.evaluate", {
    expression: FACTS,
    returnByValue: true,
  })) as { result: { value: Facts } }
  return result.result.value
}

let failed = false
function step(name: string, got: unknown, ok: boolean, expected: string) {
  console.log(
    `${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(got)}${ok ? "" : ` — expected ${expected}`}`,
  )
  if (!ok) failed = true
}

const profile = mkdtempSync(join(tmpdir(), "ob-wedge-"))
const chrome = Bun.spawn(
  [
    chromePath,
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-sandbox",
    "--window-size=900,900",
    ...(headful ? [] : ["--headless=new"]),
    "about:blank",
  ],
  { stdout: "ignore", stderr: "ignore" },
)
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    return new Response(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;font:16px sans-serif}div{height:240px;border-bottom:1px solid #ccc}</style></head><body>${"<div>block</div>".repeat(12)}</body></html>`,
      { headers: { "content-type": "text/html; charset=utf-8" } },
    )
  },
})
let recorder: Socket | null = null
let sweeper: ReturnType<typeof setInterval> | undefined
try {
  const portFile = join(profile, "DevToolsActivePort")
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await Bun.sleep(100)
  const port = readFileSync(portFile, "utf8").split("\n")[0]
  const targets = (await (
    await fetch(`http://127.0.0.1:${port}/json/list`)
  ).json()) as { type: string; webSocketDebuggerUrl: string }[]
  const page = targets.find((target) => target.type === "page")
  if (!page) throw new Error("no page target")

  // The recorder's socket: the one that owns the emulation.
  recorder = await open(page.webSocketDebuggerUrl)
  await recorder.call("Page.enable")
  await recorder.call("Page.navigate", {
    url: `http://127.0.0.1:${site.port}/`,
  })
  await Bun.sleep(800)
  const override = {
    width: 320,
    height: 700,
    deviceScaleFactor: 2,
    mobile: true,
  }
  await recorder.call("Emulation.setDeviceMetricsOverride", override)
  await Bun.sleep(300)
  const held = await measure(recorder)
  step(
    "the recorder holds a 320x700 dpr-2 emulation",
    held,
    held.cw === 320 && held.iw === 320 && held.dpr === 2,
    "cw 320, iw 320, dpr 2",
  )

  // The capture tool's fresh socket: enable, clipped shot, gone.
  const capturer = await open(page.webSocketDebuggerUrl)
  await capturer.call("Page.enable")
  await capturer.call("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    clip: { x: 0, y: 0, width: 320, height: 700, scale: 2 },
  })
  capturer.close()
  await Bun.sleep(200)
  const wedged = await measure(recorder)
  step(
    "a clipped capture from a second session wedges the emulation (#303)",
    wedged,
    wedged.cw === 305 && wedged.dpr === 1,
    "cw 305 (a 15 px classic scrollbar), dpr 1",
  )

  // A plain re-assert of the same override is a no-op: it heals nothing.
  await recorder.call("Emulation.setDeviceMetricsOverride", override)
  await Bun.sleep(200)
  const reasserted = await measure(recorder)
  step(
    "a plain re-assert of the override does not heal it",
    reasserted,
    reasserted.cw === 305 && reasserted.dpr === 1,
    "still cw 305, dpr 1",
  )

  // The handshake, with the real module on both sides and a recorder loop
  // like the screen's (clear, then re-apply on the socket that owns it).
  const dir = mkdtempSync(join(tmpdir(), "ob-wedge-devtools-"))
  sweeper = setInterval(() => {
    void serveViewportRestore(dir, async () => {
      await recorder?.call("Emulation.clearDeviceMetricsOverride")
      await recorder?.call("Emulation.setDeviceMetricsOverride", override)
      return "320|700|2|1|"
    })
  }, 250)
  const result = await requestViewportRestore(dir)
  step(
    "the capture side got the recorder's answer",
    result,
    result?.ok === true && result.signature === "320|700|2|1|",
    "ok with the re-applied signature",
  )
  await Bun.sleep(200)
  const healed = await measure(recorder)
  step(
    "the handshake puts the viewport back",
    healed,
    healed.cw === 320 &&
      healed.iw === 320 &&
      healed.ih === 700 &&
      healed.dpr === 2,
    "cw 320, iw 320, ih 700, dpr 2",
  )

  // With nobody serving, the capture side gives up and leaves no request.
  clearInterval(sweeper)
  sweeper = undefined
  const unanswered = await requestViewportRestore(dir, {
    timeoutMs: 600,
  })
  step(
    "no recorder answer is unverified, never a claimed restore",
    unanswered,
    unanswered === null,
    "null",
  )
  step(
    "a timed-out request is not left on disk",
    existsSync(join(dir, "viewport-restore.json")),
    !existsSync(join(dir, "viewport-restore.json")),
    "no viewport-restore.json",
  )
} catch (error) {
  console.error(
    `verify-viewport-wedge: ${error instanceof Error ? error.message : String(error)}`,
  )
  failed = true
} finally {
  if (sweeper) clearInterval(sweeper)
  recorder?.close()
  chrome.kill()
  site.stop(true)
}
console.log(`mode: ${headful ? "headful" : "headless=new"}`)
process.exit(failed ? 1 : 0)
