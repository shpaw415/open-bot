// Build examples/chat-renderers first. Run with playwright-core on NODE_PATH.
const { chromium } = require("playwright-core")
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const { readFileSync } = require("node:fs")
const source = "examples/chat-renderers/"
const read = (file) => readFileSync(source + file, "utf8")
const manifest = JSON.parse(read("open-bot.plugin.json"))
const app = execFileSync(
  "bun",
  [
    "build",
    "apps/web/scripts/chat-renderers-fixture.tsx",
    "--target",
    "browser",
    "--minify",
    "--production",
  ],
  { maxBuffer: 8000000 },
)
const plugin = {
  id: "install",
  pluginId: manifest.id,
  enabled: true,
  frameRevision: "rev",
  manifest,
}
const blocks =
  '~~~Mermaid\ngraph LR\n A-->B\n~~~\n\n~~~openui\nroot = Checklist("Launch", ["Test", "Ship"])\n~~~'
async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH,
  })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(8000)
    page.on("pageerror", (err) => console.error(err))
    page.on("console", (msg) => {
      if (msg.type() === "error") console.error(msg.text().slice(0, 400))
    })
    let socket
    await page.routeWebSocket("**/*", (ws) => {
      socket = ws
    })
    let requests = 0
    await page.route("**/*", (route) => {
      const { pathname, search } = new URL(route.request().url())
      if (pathname === "/")
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><body><script src="/app.js"></script>',
        })
      if (pathname === "/app.js")
        return route.fulfill({
          contentType: "application/javascript",
          body: app,
        })
      if (pathname === "/api/plugins/installed")
        return route.fulfill({ json: { plugins: [plugin] } })
      const renderer = manifest.chat.renderers.find(
        (r) =>
          pathname ===
          "/api/plugins/installed/chat-previews/chat-renderers/" + r.id,
      )
      if (!renderer || search !== "?revision=rev") return route.abort()
      requests++
      return route.fulfill({
        json: {
          html: read(renderer.entry),
          scripts: renderer.scripts.map(read),
        },
      })
    })
    await page.goto("https://chat.test/")
    await page.addStyleTag({ path: "apps/web/src/app.css" })
    const show = (...args) =>
      page.evaluate((args) => window.show(...args), args)
    const controls = page.locator(".ob-renderer-bar button")
    await show(blocks)
    await page.waitForSelector("pre")
    assert.equal(await controls.count(), 0)
    await show(blocks, true)
    await controls.nth(1).waitFor()
    await controls.first().evaluate((el) => el.click())
    assert.equal(requests, 0)
    await controls.first().click()
    const diagram = page.frameLocator('iframe[title$="mermaid"]')
    await diagram.locator("svg").waitFor()
    const frame = page.locator("iframe").first()
    assert.equal(await frame.getAttribute("sandbox"), "allow-scripts")
    assert.equal(await frame.getAttribute("inert"), "")
    assert.equal((await frame.getAttribute("srcdoc")).includes("A-->B"), false)
    assert((await frame.boundingBox()).width > 450)
    await controls.nth(1).click()
    const checklist = page.frameLocator('iframe[title$="openui"]')
    await checklist.getByText("Ship").click()
    const doc = diagram.locator("html")
    const svg = await diagram.locator("svg").first().elementHandle()
    await doc.evaluate((el) => {
      if (el.dataset.obTheme !== "light") throw Error("Missing initial theme")
      window.openbotRenderer.onTheme(({ mode, tokens }) => {
        el.dataset.themeChange = mode + tokens.surface
      })
    })
    await show(blocks, true, "chat", "dark")
    await diagram.locator('html[data-theme-change^="dark"]').waitFor()
    await checklist.locator('html[data-ob-theme="dark"]').waitFor()
    assert.equal(await svg.evaluate((el) => el.isConnected), true)
    assert(await checklist.getByRole("checkbox").last().isChecked())
    assert.equal(requests, 2)
    await show(
      blocks.replace("A-->B", "A-->C").replace("Launch", "Release"),
      false,
    )
    await diagram.getByText("C", { exact: true }).first().waitFor()
    await checklist.getByText("Release").waitFor()
    assert(await checklist.getByRole("checkbox").last().isChecked())
    assert.equal(requests, 2)
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("iframe")).every(
        (f) => f.offsetHeight >= 48 && f.offsetHeight !== 240,
      ),
    )
    await page.setViewportSize({ width: 375, height: 780 })
    await page.waitForFunction(() => document.body.scrollWidth <= 375)
    await controls.first().click()
    await page.waitForFunction(
      () => document.querySelectorAll("iframe").length === 1,
    )
    await show(blocks, false, "different-thread")
    await page.waitForFunction(
      () => document.querySelectorAll("iframe").length === 0,
    )
    await show("~~~mermaid\ngraph LR\n A-->B\n~~~", false, "different-thread")
    await controls.first().click()
    await diagram.locator("svg").waitFor()
    plugin.frameRevision = "replaced"
    socket.send(JSON.stringify({ type: "plugins.changed" }))
    await page.waitForFunction(
      () => document.querySelectorAll("iframe").length === 0,
    )
    assert.equal(requests, 3)
    plugin.frameRevision = "rev"
    const refresh = page.waitForResponse((res) =>
      res.url().endsWith("/api/plugins/installed"),
    )
    socket.send(JSON.stringify({ type: "plugins.changed" }))
    await refresh
    await show("~~~mermaid\ninvalid\n~~~", false, "different-thread")
    await controls.first().click()
    await page.getByText("Preview unavailable").waitFor()
    assert.equal((await page.locator("pre").textContent()).trim(), "invalid")
    console.log(
      "Mermaid, OpenUI, consent, streaming, resize, revocation and source fallback passed",
    )
  } finally {
    await browser.close()
  }
}
run().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
