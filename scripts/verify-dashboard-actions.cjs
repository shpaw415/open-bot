// Run with Bun 1.5.0 on PATH and Playwright on NODE_PATH. Use the production
// bundle and injected SDK, but intercept all network and simulate speech.
const { chromium } = require("playwright")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const assert = require("node:assert/strict")
const dir = fs.mkdtempSync(
  require("node:path").join(require("node:os").tmpdir(), "ob-actions-"),
)
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }))
execFileSync(
  "bun",
  [
    "build",
    "index.html",
    "--outdir",
    dir,
    "--target",
    "browser",
    "--splitting",
    "--minify",
    "--production",
  ],
  { cwd: "apps/web" },
)
const manifest = require("../examples/voice-tools/open-bot.plugin.json")
const plugin = {
  manifest,
  id: "installed",
  frameRevision: "version",
  name: manifest.name,
  pluginId: manifest.id,
  version: manifest.version,
  enabled: true,
  permissions: [],
}
const app = execFileSync(
  "bun",
  [
    "-e",
    `
import { pluginFrameBridge } from "./apps/control/src/plugin-frame-bridge"
import { buildReact } from "./packages/plugin-build/src"
import m from "./examples/voice-tools/open-bot.plugin.json"
const files=await Promise.all(m.files.map(async f=>({...f,content:await Bun.file("examples/voice-tools/"+f.source).text()})))
console.log(buildReact(files,"index.html").replace("<head>",()=>"<head>"+pluginFrameBridge({db:false})))
`,
  ],
  { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
)
const session = {
  id: "ses_example",
  title: "Sample conversation",
  time: { updated: Date.now() },
}
const bodies = {
  "/api/me": {
    id: "owner",
    role: "user",
    language: "en",
    desktop: "running",
    email: "owner@local.invalid",
    model: { providerID: "local", modelID: "sample" },
  },
  "/api/plugins/installed": { plugins: [plugin] },
  "/api/desktop": { phase: "running" },
  "/api/pages/frame": { frameUrl: "/api/pages/_frame/testtoken/" },
  "/api/voice": { sttStreaming: "off" },
  "/api/opencode/session": [session],
  "/api/opencode/session/ses_example/message": [
    {
      info: {
        id: "msg_example",
        role: "assistant",
        time: { created: Date.now() - 2000, completed: Date.now() - 1000 },
      },
      parts: [{ type: "text", text: "Read this sentence." }],
    },
  ],
  "/api/thread-dirs": { dirs: [] },
  "/api/agent-questions": { questions: [] },
  "/api/models": { models: [] },
  "/api/personas": { personas: [] },
  "/api/projects": { projects: [] },
  "/api/viking/projects": { projects: [], shared: false },
}
;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
  })
  const page = await browser.newPage({ viewport: { width: 1550, height: 900 } })
  page.setDefaultTimeout(8000)
  const errors = [],
    speech = []
  page.on("pageerror", (e) => errors.push(e.message))
  try {
    await page.routeWebSocket("**/*", () => {})
    await page.route("**/*", (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname
      if (path.startsWith("/api/pages/_frame/"))
        return route.fulfill({ contentType: "text/html", body: app })
      if (path === "/api/dashboard-actions") {
        const review = req.postDataJSON()
        return route.fulfill({
          json:
            review.op === "review"
              ? {
                  token: "test-token",
                  scope: "personal",
                  provider: review.action.startsWith("chat.")
                    ? "Fake provider"
                    : "",
                }
              : { ok: true },
        })
      }
      if (path === "/api/tts" || path === "/api/stt") {
        speech.push([path, req.headers()["x-ob-speech-approval"]])
        if (path === "/api/stt")
          return route.fulfill({ json: { text: "A sample draft" } })
        const wav = Buffer.alloc(1644)
        wav.write("RIFF")
        wav.writeUInt32LE(wav.length - 8, 4)
        wav.write("WAVEfmt ", 8)
        wav.writeUInt32LE(16, 16)
        wav.writeUInt16LE(1, 20)
        wav.writeUInt16LE(1, 22)
        wav.writeUInt32LE(8000, 24)
        wav.writeUInt32LE(16000, 28)
        wav.writeUInt16LE(2, 32)
        wav.writeUInt16LE(16, 34)
        wav.write("data", 36)
        wav.writeUInt32LE(1600, 40)
        return route.fulfill({ contentType: "audio/wav", body: wav })
      }
      if (path.startsWith("/api/"))
        return route.fulfill({ json: bodies[path] || {} })
      if (req.resourceType() === "document")
        return route.fulfill({ path: dir + "/index.html" })
      if (/^\/[\w.-]+$/.test(path) && fs.existsSync(dir + path))
        return route.fulfill({ path: dir + path })
      return route.fulfill({ status: 404 })
    })
    await page.goto("https://actions.test/voice-tools:tools")
    const frame = page.frameLocator("iframe").first()
    const click = (name) =>
      frame.getByRole("button", { name, exact: true }).click()
    const approval = page.getByRole("dialog")
    const allow = () =>
      approval.getByRole("button", { name: "Allow", exact: true }).click()
    await click("Choose chat")
    await approval.locator("select").selectOption("ses_example")
    await allow()
    await page
      .getByText("Read this sentence.", { exact: true })
      .first()
      .waitFor()
    await click("Read latest reply")
    await approval.getByRole("button", { name: "Cancel", exact: true }).click()
    assert.deepEqual(speech, [])
    await click("Read latest reply")
    const [spoken] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/tts")),
      allow(),
    ])
    assert.ok(spoken.ok())
    assert.deepEqual(spoken.request().postDataJSON(), {
      text: "Read this sentence.",
    })
    await click("Dictate")
    await allow()
    await page.waitForTimeout(850)
    const [transcribed] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/stt")),
      click("Finish dictation"),
    ])
    assert.ok(transcribed.ok())
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("textarea")).some(
        (el) => el.value === "A sample draft",
      ),
    )
    assert.deepEqual(speech, [
      ["/api/tts", "test-token"],
      ["/api/stt", "test-token"],
    ])
    assert.ok(
      !(await frame.locator("body").innerText()).includes("A sample draft"),
    )
    await frame.locator("textarea").fill("one more line")
    await click("Review text")
    await allow()
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("textarea")).some((el) =>
        el.value.includes("one more line"),
      ),
    )
    await click("Read new replies for 10 minutes")
    await allow()
    await click("End automatic reading")
    await frame.getByText("Done.", { exact: true }).waitFor()
    assert.equal(speech.length, 2)
    // The voice controls must still work from the chat itself on phones,
    // even with no app document present or access to message middleware.
    await page.setViewportSize({ width: 390, height: 844 })
    bodies["/api/me"].language = "fr"
    await page.goto("https://actions.test/chat?thread=ses_example")
    const nativeRead = page.getByRole("button", {
      name: /Lire cette réponse à voix haute.*Voice Tools/,
    })
    await nativeRead.waitFor()
    await nativeRead.evaluate((el) => el.click())
    assert.equal(await approval.count(), 0)
    await nativeRead.click()
    await approval.getByRole("button", { name: "Annuler", exact: true }).click()
    const nativeDictate = page.getByRole("button", {
      name: /Dicter dans ce brouillon.*Voice Tools/,
    })
    await nativeDictate.focus()
    await page.keyboard.press("Enter")
    await approval.getByRole("button", { name: "Annuler", exact: true }).click()
    assert.equal(speech.length, 2)
    await nativeRead.click()
    const [nativeSpoken] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/tts")),
      approval.getByRole("button", { name: "Autoriser", exact: true }).click(),
    ])
    assert.ok(nativeSpoken.ok())
    assert.deepEqual(nativeSpoken.request().postDataJSON(), {
      text: "Read this sentence.",
    })
    assert.equal(
      nativeSpoken.request().headers()["x-ob-speech-approval"],
      "test-token",
    )
    assert.ok(
      await page
        .locator(".ob-composer-row")
        .first()
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      "composer overflow",
    )
    assert.deepEqual(errors, [])
    console.log(
      "PASS reviewed Chat navigation, denied & approved playback, dictation, append and temporary auto-read",
    )
  } catch (e) {
    console.error(
      errors,
      await page
        .locator("body")
        .innerText()
        .then((t) => t.slice(-800)),
    )
    for (const f of page.frames().slice(1))
      console.error(
        await f
          .locator("body")
          .innerText({ timeout: 500 })
          .catch(() => ""),
      )
    throw e
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
