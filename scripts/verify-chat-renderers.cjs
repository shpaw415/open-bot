// Build examples/chat-renderers first. Run with playwright-core on NODE_PATH.
const { chromium } = require("playwright-core")
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const source = "examples/chat-renderers/"
const read = (file) => readFileSync(source + file, "utf8")
const manifest = JSON.parse(read("open-bot.plugin.json"))
const assets = new Map()
const out = mkdtempSync(join(tmpdir(), "ob-chat-renderers-"))
try {
  execFileSync("bun", [
    "build",
    "apps/web/scripts/chat-renderers-fixture.tsx",
    "--target",
    "browser",
    "--minify",
    "--production",
    "--splitting",
    "--outdir",
    out,
  ])
  for (const file of readdirSync(out))
    assets.set(`/${file}`, readFileSync(join(out, file)))
} finally {
  rmSync(out, { force: true, recursive: true })
}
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
    const page = await browser.newPage({
      permissions: ["clipboard-read", "clipboard-write"],
    })
    page.setDefaultTimeout(8000)
    const errors = []
    page.on("pageerror", (err) => errors.push(err.message))
    page.on("console", (msg) => {
      if (msg.type() === "error") console.error(msg.text().slice(0, 400))
    })
    let socket
    await page.routeWebSocket("**/*", (ws) => {
      socket = ws
    })
    let requests = 0
    let installed = false
    let openuiLoads = 0
    let unavailable = false
    const unexpected = []
    await page.route("**/*", (route) => {
      const { origin, pathname, search } = new URL(route.request().url())
      if (origin !== "https://chat.test") {
        unexpected.push(origin)
        return route.abort()
      }
      if (pathname === "/")
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><link rel="stylesheet" href="/chat-renderers-fixture.css"><body><script type="module" src="/chat-renderers-fixture.js"></script>',
        })
      if (pathname.startsWith("/OpenUIBlock-")) {
        openuiLoads++
        if (unavailable)
          return route.fulfill({
            contentType: "application/javascript",
            body: 'throw new Error("Preview module unavailable")',
          })
      }
      if (assets.has(pathname))
        return route.fulfill({
          contentType: pathname.endsWith(".css")
            ? "text/css"
            : "application/javascript",
          body: assets.get(pathname),
        })
      if (pathname === "/api/plugins/installed")
        return route.fulfill({ json: { plugins: installed ? [plugin] : [] } })
      const renderer = manifest.chat.renderers.find(
        (r) =>
          pathname ===
          `/api/plugins/installed/chat-previews/chat-renderers/${r.id}`,
      )
      if (!renderer || search !== "?revision=rev") {
        unexpected.push(pathname)
        return route.abort()
      }
      requests++
      return route.fulfill({
        json: {
          html: read(renderer.entry),
          scripts: renderer.scripts.map(read),
        },
      })
    })
    await page.goto("https://chat.test/")
    const show = (...args) =>
      page.evaluate((args) => window.show(...args), args)
    const controls = page.locator(".ob-renderer-bar button")
    const local = page.locator(".ob-openui")
    const input = local.getByRole("checkbox").first()
    const program = [
      "root = Stack([note, chart, table, tasks])",
      'note = Card("Release", "<img src=https://example.org/x>")',
      'chart = BarChart("Checks", ["Passed", "Pending"], [8, 2])',
      'table = Table("Durations", ["Suite", "Seconds"], [["Web", 9], ["Kit", 5]])',
      'tasks = Checklist("Launch", ["Run checks", "Review changes"])',
    ].join("\n")
    const code = `\`\`\`OpenUI\n${program}\n\`\`\``
    await show(code)
    await page.locator("pre").waitFor()
    assert.equal(await local.count(), 0)
    assert.equal(await controls.count(), 0)
    await show(`Streaming\n\n${code}`, true)
    await page.getByText("Streaming", { exact: true }).waitFor()
    assert.equal(await local.count(), 0)
    await show(`Stopped\n\n${code.slice(0, -4)}`, false)
    await page.getByText("Stopped", { exact: true }).waitFor()
    await show(`Oversize\n\n~~~openui\n${program.padEnd(16385)}\n~~~`, false)
    await page.getByText("Oversize", { exact: true }).waitFor()
    assert.equal(openuiLoads, 0)
    await show(code, false)
    await input.waitFor()
    assert.equal(openuiLoads, 1)
    assert.equal(await controls.count(), 0)
    assert.equal(await local.getAttribute("data-ob-ui-protected"), "true")
    assert.equal(await local.locator("img, a, iframe, form").count(), 0)
    assert.equal(
      await local.locator("p").textContent(),
      "<img src=https://example.org/x>",
    )
    assert.equal(await local.getByRole("columnheader").count(), 2)
    assert.deepEqual(await local.locator("dd").allTextContents(), ["8", "2"])
    const background = () =>
      local.evaluate((el) => getComputedStyle(el).backgroundColor)
    const light = await background()
    await input.press("Space")
    assert(await input.isChecked())
    assert.equal(await local.locator("progress").getAttribute("value"), "1")
    await show(code, false, "chat", "dark", true)
    await local.getByText("Code source").waitFor()
    assert.notEqual(await background(), light)
    assert(await input.isChecked())
    await local.locator("summary").click()
    await local.locator(".ob-code-copy").click()
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      program,
    )
    await page.setViewportSize({ width: 320, height: 740 })
    assert(await page.evaluate(() => document.body.scrollWidth <= 320))
    for (const args of [
      [code, false, "next"],
      [code, false, "next", "light", false, "another"],
      [code, false, "next", "light", false, "another", "owner"],
      [
        code.replace("Launch", "Review"),
        false,
        "next",
        "light",
        false,
        "another",
        "owner",
      ],
    ]) {
      await show(...args)
      await page.waitForFunction(
        () => document.querySelector(".ob-openui input")?.checked === false,
      )
      await input.check()
    }
    await show('~~~openui-lang\nroot = Card("Title", "Body")\n~~~', false)
    await local.getByText("Body", { exact: true }).waitFor()
    await show(`${code}\n\n${code}`, false)
    await local.nth(1).waitFor()
    await input.check()
    assert.equal(
      await local.nth(1).getByRole("checkbox").first().isChecked(),
      false,
    )
    await show('~~~openui\nroot = Card("Title", "Body") ignored\n~~~', false)
    await page.locator("pre").filter({ hasText: "ignored" }).waitFor()
    assert.equal(await local.count(), 0)
    assert.equal(requests, 0)
    assert.deepEqual(unexpected, [])
    unavailable = true
    await page.reload()
    const chunk = page.waitForResponse((res) =>
      res.url().includes("/OpenUIBlock-"),
    )
    await show(code, false)
    await chunk
    await page.locator("pre").waitFor()
    assert.equal(await page.locator("pre").textContent(), `${program}\n`)
    assert.equal(await local.count(), 0)
    unavailable = false
    await page.setViewportSize({ width: 1280, height: 800 })
    installed = true
    await page.reload()
    await show(blocks, false)
    await controls.nth(1).waitFor()
    await local.getByRole("checkbox", { name: "Ship" }).waitFor()
    await controls.nth(1).evaluate((el) => el.click())
    assert.equal(requests, 0)
    await show(blocks, true)
    await local.waitFor({ state: "detached" })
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
    assert.equal(await local.count(), 0)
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
    await controls.nth(1).click()
    await local.getByRole("checkbox", { name: "Ship" }).waitFor()
    assert.equal(await page.locator("iframe").count(), 0)
    await controls.nth(1).click()
    await checklist.getByText("Ship").waitFor()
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
    assert.equal(requests, 4)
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
    assert.deepEqual(errors, [])
    assert.deepEqual(unexpected, [])
    console.log(
      "Built-in OpenUI, copy, local state, Mermaid, consent, streaming, resize, revocation and source fallback passed",
    )
  } finally {
    await browser.close()
  }
}
run().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
