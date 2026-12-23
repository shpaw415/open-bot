// From the repository root with Playwright on NODE_PATH. Chrome supplies fake
// hardware. The sandbox, getUserMedia, user clicks and WebRTC are real.
const { chromium } = require("playwright")
const { execFileSync } = require("node:child_process")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ob-media-"))
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }))
const web = path.resolve("apps/web")
const framePath = "/api/pages/_frame/abcdefghijklmnopqrstuvwxyz/"
const entry = path.join(tmp, "shell.js")
fs.writeFileSync(
  entry,
  `
import { createElement } from "${web}/node_modules/react/index.js"
import { createRoot } from "${web}/node_modules/react-dom/client.js"
import "${web}/src/app.css"
import { PluginTabView } from "${web}/src/plugin-tabs.tsx"
const tab = {key:"test:app", pluginId:"test", pluginName:"Test", tabId:"app", title:"Test", kind:"app"}
createRoot(document.querySelector("main")).render(createElement(PluginTabView, {tab}))
`,
)
execFileSync("bun", [
  "build",
  entry,
  "--outdir",
  path.join(tmp, "dist"),
  "--target",
  "browser",
  "--production",
])
const shim = execFileSync(
  "bun",
  [
    "-e",
    `import { FRAME_STORAGE_SHIM } from "./apps/control/src/plugin-frame-proxy.ts"; console.log(FRAME_STORAGE_SHIM)`,
  ],
  { encoding: "utf8" },
)

async function freshFrame(page) {
  await page.reload()
  const frame = await (
    await page.locator("iframe").elementHandle()
  ).contentFrame()
  await frame.waitForURL("**/api/pages/_frame/**")
  return frame
}

// #486: a live, unmuted track can receive RTP while Web Audio gets only
// zeros. The plugin must hear Chrome's fake microphone without a preview.
async function verifyMicrophone(page) {
  const frame = await freshFrame(page)
  // An app can be the content of the topmost modal itself.
  await page.locator("main").evaluate((el) => {
    el.setAttribute("role", "dialog")
    el.setAttribute("aria-modal", "true")
  })
  await frame.evaluate(() => {
    navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
      window.mic = stream
    })
  })
  await frame.waitForFunction(() => window.mic)
  const peak = await frame.evaluate(async () => {
    const ctx = new AudioContext({ sampleRate: 48000 })
    try {
      // Keep the deadline even if a browser suspends the context.
      void ctx.resume()
      const source = ctx.createMediaStreamSource(mic)
      const analyser = ctx.createAnalyser()
      source.connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      const deadline = performance.now() + 5000
      let peak = 0
      while (performance.now() < deadline && peak < 0.01) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        analyser.getFloatTimeDomainData(samples)
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample))
      }
      return peak
    } finally {
      mic.getAudioTracks()[0].stop()
      await ctx.close()
    }
  })
  assert.ok(peak >= 0.01, `Silent relayed microphone (Web Audio peak ${peak})`)

  // Stopping just the microphone must detach its muted player immediately.
  await frame.evaluate(() => {
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      window.player = this
      window.mutedAtPlay = this.muted
      return play.call(this)
    }
    navigator.mediaDevices
      .getUserMedia({ audio: true, video: true })
      .then((stream) => {
        window.combined = stream
      })
  })
  await frame.waitForFunction(() => window.combined)
  assert.ok(
    await frame.evaluate(() => {
      const [audio] = combined.getAudioTracks()
      const [video] = combined.getVideoTracks()
      const isolated =
        mutedAtPlay &&
        player.srcObject.getTracks().length === 1 &&
        player.srcObject.getAudioTracks()[0] === audio
      audio.stop()
      const detached =
        player.paused &&
        player.srcObject === null &&
        video.readyState === "live"
      video.stop()
      return isolated && detached
    }),
    "Expected muted audio-only playout to stop independently of video",
  )
  console.log(
    "PASS microphone samples in Web Audio and independent playout cleanup",
  )
}

// A slow subresource can keep the document interactive after Start is usable.
async function verifyEarlyCapture(page) {
  let releaseImage
  const waiting = new Promise((resolve) => { releaseImage = resolve })
  await page.route("**/slow.png", async (route) => {
    await waiting
    await route.abort()
  }, { times: 1 })
  await page.route((url) => url.pathname === framePath, (route) =>
    route.fulfill({ contentType: "text/html", body: shim + '<img src="/slow.png">' }),
    { times: 1 },
  )
  await page.reload({ waitUntil: "domcontentloaded" })
  const frame = await (await page.locator("iframe").elementHandle()).contentFrame()
  await frame.waitForURL("**/api/pages/_frame/**", { waitUntil: "domcontentloaded" })
  await page.evaluate(() => {
    window.requests = 0
    window.addEventListener("message", ({ data }) => {
      if (data?.type === "media-request") window.requests++
    })
  })
  try {
    assert.equal(await frame.evaluate(async () => {
      const timer = window.setTimeout
      window.setTimeout = (fn, ms, ...args) => {
        if (ms === 12000) window.expireAck = fn
        return timer(fn, ms, ...args)
      }
      navigator.mediaDevices.getUserMedia({ video: true }).then(
        (stream) => { window.camera = stream },
        (error) => { window.failure = error.message },
      )
      window.expireAck?.()
      await Promise.resolve()
      return window.failure || document.readyState
    }), "interactive")
    assert.equal(await page.evaluate(() => requests), 0)
  } finally {
    releaseImage()
  }
  await frame.waitForFunction(() => window.camera || window.failure)
  assert.equal(await frame.evaluate(() => window.failure), undefined)
  await frame.evaluate(() => camera.getTracks().forEach((track) => track.stop()))
  assert.equal(await page.evaluate(() => requests), 1)
  console.log("PASS slow iframe load preserves the request and sends it once")
}

// Run the actual Plugin Creator examples in a fresh tab with no saved choices.
async function verifyCreatorExamples(page) {
  const guide = fs.readFileSync(
    "images/opencode/seed/skills/plugin-creator/media-capture.md",
    "utf8",
  )
  const html = guide.match(/```html\n([\s\S]*?)```/)[1]
  const code = guide.match(/```ts\n([\s\S]*?)```/)[1]
  const source = path.join(tmp, "app.ts")
  fs.writeFileSync(source, code)
  const script = execFileSync("bun", ["build", source, "--target", "browser"])
  await page.route(
    (url) => url.pathname === framePath,
    (route) =>
      route.fulfill({
        contentType: "text/html",
        body: shim + html + '<script type="module">' + script + "</script>",
      }),
  )
  const app = await freshFrame(page)
  await page.evaluate(() => {
    const devices = navigator.mediaDevices
    const capture = devices.getUserMedia.bind(devices)
    devices.getUserMedia = async (options) => {
      const stream = await capture(options)
      window.tracks = stream.getTracks()
      return stream
    }
    devices.getDisplayMedia = () => devices.getUserMedia({ video: true })
  })
  for (const [button, kinds] of [
    ["camera", ["video"]],
    ["mic", ["audio"]],
    ["both", ["audio", "video"]],
    ["screen", ["video"]],
  ]) {
    await app.locator("#" + button).click()
    if (button === "screen")
      await page.getByRole("button", { name: "Choose source…" }).click()
    await app.getByRole("status").filter({ hasText: "active" }).waitFor()
    assert.deepEqual(
      await page.evaluate(() => tracks.map((t) => t.kind).sort()),
      kinds,
    )
    if (kinds.includes("video")) {
      await app.waitForFunction(() => {
        const video = document.querySelector("video")
        return video.videoWidth > 0 && video.muted && !video.paused
      })
    } else {
      assert.ok(await app.locator("video").isHidden())
    }
    await app.locator("#stop").click()
    await page.waitForFunction(() =>
      tracks.every((t) => t.readyState === "ended"),
    )
  }
  await app.locator("#screen").click()
  await page.getByRole("button", { name: "Deny", exact: true }).click()
  await app.getByRole("status").filter({ hasText: "didn't start" }).waitFor()
  assert.ok(await app.locator("#camera").isEnabled())
  assert.ok(await app.locator("#stop").isDisabled())
  console.log("PASS Plugin Creator examples, track cleanup and denial recovery")
}

async function verify() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
    args: ["--use-fake-device-for-media-stream"],
  })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(18000)
    const errors = []
    page.on("pageerror", (err) => errors.push(err))
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url())
      if (url.pathname === "/")
        return route.fulfill({
          contentType: "text/html",
          body: '<link rel="stylesheet" href="/shell.css"><main style="height:100vh"></main><script type="module" src="/shell.js"></script>',
        })
      if (url.pathname === "/shell.css")
        return route.fulfill({ path: path.join(tmp, "dist/shell.css") })
      if (url.pathname === "/shell.js")
        return route.fulfill({ path: path.join(tmp, "dist/shell.js") })
      if (url.pathname === "/api/pages/frame")
        return route.fulfill({ json: { frameUrl: framePath, isolated: false } })
      if (url.pathname === framePath)
        return route.fulfill({ contentType: "text/html", body: shim })
      return route.fulfill({ json: {} })
    })
    await page.goto("https://dashboard.invalid/")
    const frame = await page
      .locator("iframe")
      .elementHandle()
      .then((element) => element.contentFrame())
    await frame.waitForURL("**/api/pages/_frame/**")
    assert.equal(await frame.evaluate(() => origin), "null")
    await page.evaluate(() => {
      window.sources = []
      const capture = navigator.mediaDevices.getUserMedia.bind(
        navigator.mediaDevices,
      )
      let blocked = true
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        if (blocked) {
          blocked = false
          throw new DOMException("denied", "NotAllowedError")
        }
        window.requested = constraints
        const stream = await capture(constraints)
        window.sources.push(...stream.getTracks())
        return stream
      }
    })
    await page.locator("iframe").focus()
    await frame.evaluate(() => {
      navigator.mediaDevices
        .getUserMedia({ audio: true, video: { width: { ideal: 320 } } })
        .then(
          (stream) => {
            window.received = stream
          },
          (error) => {
            window.failure = error.message
          },
        )
    })
    const prompt = page.getByRole("dialog", {
      name: "Test Allow access to your camera and microphone?",
    })
    await prompt.waitFor()
    assert.ok(await prompt.evaluate((el) => document.activeElement === el))
    for (const [width, height] of [
      [280, 215],
      [320, 480],
      [960, 600],
    ]) {
      await page.setViewportSize({ width, height })
      const fits = await prompt.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.scrollHeight <= el.clientHeight &&
          Array.from(el.querySelectorAll("button")).every(
            (button) => button.offsetHeight >= 44,
          ),
      )
      assert.ok(fits, `Device permission should fit ${width}×${height}`)
    }
    await page.keyboard.press("Tab")
    assert.equal(
      await page.evaluate(() => document.activeElement.textContent),
      "Deny",
    )
    await page.keyboard.press("Tab")
    assert.equal(
      await page.evaluate(() => document.activeElement.textContent),
      "Allow",
    )
    await page.keyboard.press("Enter")
    // Simulate fixing site permissions while the original request is pending.
    await page.context().grantPermissions(["camera", "microphone"])
    await page.getByRole("button", { name: "Retry" }).click()
    await frame.waitForFunction(() => window.received || window.failure)
    assert.equal(await frame.evaluate(() => window.failure), undefined)
    assert.equal(await page.evaluate(() => requested.video.width.ideal), 320)
    assert.equal(await frame.evaluate(() => received.getTracks().length), 2)
    await frame.evaluate(() => received.getVideoTracks()[0].stop())
    await page.waitForFunction(
      () => sources.find((t) => t.kind === "video").readyState === "ended",
    )
    assert.equal(
      await page.evaluate(
        () => sources.find((t) => t.kind === "audio").readyState,
      ),
      "live",
    )
    await frame.evaluate(() => received.getAudioTracks()[0].stop())
    await page.waitForFunction(() =>
      sources.every((t) => t.readyState === "ended"),
    )
    console.log(
      "PASS permission retry without a second Allow, constraints, WebRTC and independent track release",
    )

    // Advance just the shim's consent timer. Expiry must dismiss the host
    // prompt as well as reject the request, without opening the source.
    await page.context().clearPermissions()
    await frame.evaluate(() => {
      const timer = window.setTimeout
      window.setTimeout = (fn, ms, ...args) => {
        if (ms === 120000) window.expire = fn
        return timer(fn, ms, ...args)
      }
      navigator.mediaDevices.getUserMedia({ audio: true }).catch((e) => {
        window.expired = e.name
      })
    })
    await page.getByRole("button", { name: "Allow", exact: true }).waitFor()
    await frame.waitForFunction(() => !!window.expire)
    await frame.evaluate(() => expire())
    await page
      .getByRole("button", { name: "Allow", exact: true })
      .waitFor({ state: "hidden" })
    assert.equal(await frame.evaluate(() => window.expired), "NotAllowedError")
    assert.equal(await page.evaluate(() => sources.length), 2)
    console.log("PASS timeout cancels the outstanding prompt")

    // Reject the offer in the actual recipient before an answer can exist.
    await page.context().grantPermissions(["camera", "microphone"])
    await frame.evaluate(() => {
      const original = RTCPeerConnection.prototype.setRemoteDescription
      RTCPeerConnection.prototype.setRemoteDescription = async () => {
        RTCPeerConnection.prototype.setRemoteDescription = original
        throw new Error("test offer rejection")
      }
      navigator.mediaDevices.getUserMedia({ video: true }).catch((e) => {
        window.rejected = e.message
      })
    })
    await frame.waitForFunction(() => window.rejected)
    assert.match(
      await frame.evaluate(() => window.rejected),
      /test offer rejection/,
    )
    await page.waitForFunction(
      () =>
        sources.length === 3 && sources.every((t) => t.readyState === "ended"),
    )
    console.log("PASS rejected offer stops the host camera")

    // Use a fake display source to avoid any system picker or screen contents.
    await page.evaluate(() => {
      navigator.mediaDevices.getDisplayMedia = async (options) => {
        window.display = {
          options,
          activated: navigator.userActivation.isActive,
        }
        return navigator.mediaDevices.getUserMedia({ video: true })
      }
    })
    await frame.evaluate(() => {
      navigator.mediaDevices.getDisplayMedia({ video: true }).then((s) => {
        window.shared = s
      })
    })
    await page.getByRole("button", { name: "Choose source…" }).click()
    await frame.waitForFunction(() => window.shared)
    assert.equal(
      await page.evaluate(() => display.activated && display.options.video),
      true,
    )
    await frame.evaluate(() => shared.getTracks()[0].stop())
    await page.waitForFunction(
      () =>
        sources.length === 4 && sources.every((t) => t.readyState === "ended"),
    )
    console.log("PASS screen capture uses MediaDevices with user activation")

    // A silent receiver cannot be relied on to cancel its own request.
    await page.evaluate(() => {
      const timer = window.setTimeout
      window.setTimeout = (fn, ms, ...args) => {
        if (ms === 15000) window.abortRelay = fn
        return timer(fn, ms, ...args)
      }
    })
    await frame.evaluate(() => {
      RTCPeerConnection.prototype.setRemoteDescription = () => {
        window.offered = true
        return new Promise(() => {})
      }
      navigator.mediaDevices.getUserMedia({ video: true }).catch((e) => {
        window.aborted = e.name
      })
    })
    await frame.waitForFunction(() => window.offered)
    await page.evaluate(() => abortRelay())
    await frame.waitForFunction(() => window.aborted)
    assert.equal(
      await page.evaluate(
        () =>
          sources.length === 5 &&
          sources.every((t) => t.readyState === "ended"),
      ),
      true,
    )
    console.log("PASS host watchdog stops an unanswered offer")
    await verifyMicrophone(page)
    await verifyEarlyCapture(page)
    await verifyCreatorExamples(page)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}
verify().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
