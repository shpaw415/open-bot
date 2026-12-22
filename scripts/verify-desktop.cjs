const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  pw = require("playwright")
const name = process.argv[2] || "chromium"
// Run from the repo root with Playwright on NODE_PATH. All requests are
// intercepted. This exercises the production dashboard, Stock and the injected bridge.
// DESKTOP_CYCLES=100 also exercises repeated grant retirement and storage cleanup.
const { execFileSync } = require("node:child_process")
const path = require("node:path")
const build = fs.mkdtempSync(
  path.join(require("node:os").tmpdir(), "open-bot-desk-"),
)
process.on("exit", () => fs.rmSync(build, { recursive: true, force: true }))
execFileSync(
  "bun",
  [
    "build",
    "index.html",
    "--outdir",
    build,
    "--target",
    "browser",
    "--splitting",
    "--minify",
    "--production",
  ],
  { cwd: "apps/web" },
)
const bridge = execFileSync(
  "bun",
  [
    "-e",
    `import { pluginFrameBridge } from './apps/control/src/plugin-frame-bridge.ts'; console.log(pluginFrameBridge({desktopProof:'PILOTPROOF',db:false}))`,
  ],
  { encoding: "utf8" },
)
const source = "examples/stock-dashboard/server/"
const app = execFileSync(
  "bun",
  ["build", `${source}app.ts`, "--target", "browser", "--format", "iife"],
  { encoding: "utf8" },
)
const html = fs
  .readFileSync(`${source}index.html`, "utf8")
  .replace(
    '<script type="module" src="./app.ts"></script>',
    () => `<script>${app}</script>`,
  )
const me = {
  email: "test@local.invalid",
  id: "tester",
  role: "admin",
  language: "en",
  desktopModeV1: true,
  desktop: "running",
}
const tab = { id: "stock", title: "Stock", kind: "app", path: "/" }
const stock = {
  name: "Stock",
  id: "inst-1",
  frameRevision: "rev-1",
  pluginId: "inventory",
  version: "1.0.0",
  permissions: [],
  enabled: true,
  manifest: {
    name: "Stock",
    dashboard: { pages: { entry: "server.ts" }, tabs: [tab] },
  },
}
const retired = new Set()
let count = 0,
  catalogOffline = false
;(async () => {
  const browser = await pw[name].launch({
    executablePath: process.env[`${name.toUpperCase()}_EXECUTABLE_PATH`],
  })
  const page = await browser.newPage({
    viewport: { width: 1450, height: 900 },
    hasTouch: true,
  })
  try {
    const errors = []
    page.on("pageerror", (e) => {
      console.error(e.stack?.slice(0, 500))
      errors.push(e.message.slice(0, 200))
    })
    page.setDefaultTimeout(10000)
    await page.routeWebSocket("**/*", () => {})
    await page.route("**/*", (route) => {
      const path = new URL(route.request().url()).pathname
      if (path.startsWith("/api/questions"))
        return route.fulfill({
          json: { questions: [], claimed: [] },
          headers: {
            "access-control-allow-origin": "https://desk.test",
            "access-control-allow-credentials": "true",
          },
        })
      if (path === "/api/me") return route.fulfill({ json: me })
      if (path === "/api/plugins/installed")
        return route.fulfill(
          catalogOffline
            ? { status: 503, json: { error: "offline" } }
            : { json: { plugins: [stock] } },
        )
      if (path === "/api/desk-frames/retire") {
        retired.add(route.request().postDataJSON().handle)
        return route.fulfill({ json: { ok: true } })
      }
      if (path === "/api/desk-frames/renew")
        return route.fulfill({
          json: {
            results: route
              .request()
              .postDataJSON()
              .handles.map((handle) => ({
                handle,
                status: "ok",
                expiresAt: Date.now() + 120000,
              })),
          },
        })
      if (path === "/api/pages/frame") {
        count++
        return route.fulfill({
          json: {
            frameUrl: `/api/pages/_frame/t${count}/`,
            isolated: false,
            desktop: {
              version: 1,
              proof: `proof${count}`,
              handle: `handle${count}`,
              frameRevision: "rev-1",
              expiresAt: Date.now() + 120000,
            },
          },
        })
      }
      if (path.startsWith("/api/pages/_frame/")) {
        const headers = { "access-control-allow-origin": "*" }
        if (path.endsWith("/styles.css"))
          return route.fulfill({ path: `${source}styles.css`, headers })
        if (path.endsWith("/api/items"))
          return route.fulfill({
            headers,
            json: {
              items: [
                { id: 1, name: "one", qty: 1 },
                { id: 2, name: "two", qty: 2 },
              ],
            },
          })
        return route.fulfill({
          contentType: "text/html",
          body: html.replace(
            "<head>",
            () =>
              "<head>" +
              bridge.replace(
                "PILOTPROOF",
                `proof${path.split("/")[4].slice(1)}`,
              ),
          ),
        })
      }
      if (path.startsWith("/api/"))
        return route.fulfill({ json: path.includes("session") ? [] : {} })
      if (/^\/(desk|apps)$/.test(path))
        return route.fulfill({ path: `${build}/index.html` })
      if (/^\/[\w.-]+$/.test(path) && fs.existsSync(build + path))
        return route.fulfill({ path: build + path })
      return route.fulfill({ status: 404 })
    })
    await page.goto("https://desk.test/desk")
    const tile = page.locator(".desk-tile").filter({ hasText: "Stock" })
    await tile.click()
    const windows = page.locator(".desk-window"),
      win = windows.first()
    const filter = win.frameLocator("iframe").locator('input[type="search"]')
    await filter.waitFor()
    const waitForLabel = async (input, label) => {
      for (let i = 0; i < 60; i++) {
        if ((await input.inputValue()) === label) return
        await page.waitForTimeout(50)
      }
      assert.fail("checkpoint was not restored")
    }
    const save = async (w, label) => {
      const frame = w.frameLocator("iframe")
      await frame.locator('input[type="search"]').fill(label)
      await frame.locator("#rows tr").filter({ hasText: label }).waitFor()
      assert.equal(await frame.locator("#rows tr").count(), 1)
    }
    await save(win, "one")
    const title = win.locator(".desk-name")
    const initial = await title.boundingBox()
    await page.mouse.move(initial.x + 22, initial.y + 10)
    await page.mouse.down()
    await page.mouse.move(initial.x + 83, initial.y + 38, { steps: 5 })
    await page.mouse.up()
    await page.waitForFunction(
      (x) =>
        document.querySelector(".desk-name").getBoundingClientRect().x > x + 30,
      initial.x,
    )
    const moved = await title.boundingBox()
    await title.press("ArrowLeft")
    await page.waitForFunction(
      (x) => document.querySelector(".desk-name").getBoundingClientRect().x < x,
      moved.x,
    )
    assert.equal(count, 1)
    await page.locator(".desk-launch").click()
    await page.getByRole("button", { name: "Pin", exact: true }).click()
    await page.getByRole("button", { name: "Unpin", exact: true }).waitFor()
    catalogOffline = true
    // Exercise the persisted history event path deterministically, without
    // depending on a particular engine's eligibility criteria for BFCache.
    await page.evaluate(() => {
      for (const type of ["pagehide", "pageshow"])
        window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }))
    })
    const reconnect = page.getByRole("button", {
      name: "Reconnect",
      exact: true,
    })
    await reconnect.waitFor()
    assert.equal(await win.isVisible(), false)
    assert.equal(await page.getByRole("dialog").count(), 0)
    catalogOffline = false
    await reconnect.click()
    await filter.waitFor()
    assert.equal(count, 1)
    await page.locator(".desk-launch").click()
    await page.getByRole("button", { name: "New window", exact: true }).click()
    await windows
      .nth(1)
      .frameLocator("iframe")
      .locator('input[type="search"]')
      .waitFor()
    await save(windows.nth(1), "two")
    assert.equal(await windows.count(), 2)
    // Both private ports must receive palette changes without a new frame,
    // lost filter text or a switch to the foreground window.
    for (const colorScheme of ["dark", "light"]) {
      await page.emulateMedia({ colorScheme })
      for (const [index, label] of ["one", "two"].entries()) {
        const frame = windows.nth(index).frameLocator("iframe")
        const root = frame.locator(`html[data-ob-theme="${colorScheme}"]`)
        await root.waitFor({ state: "attached" })
        assert.equal(
          await root.evaluate((el) => el.style.getPropertyValue("--ob-focus")),
          colorScheme === "dark" ? "#5d8cff" : "#2b55b8",
        )
        assert.equal(
          await frame.locator('input[type="search"]').inputValue(),
          label,
        )
      }
      assert.equal(count, 2)
    }
    const id = await windows.nth(1).getAttribute("data-desk-id")
    await windows.nth(1).getByRole("button", { name: "Snap" }).click()
    await page.getByText("Right half", { exact: true }).click()
    await windows.nth(1).getByRole("button", { name: "Minimize" }).click()
    assert.equal(await windows.nth(1).isVisible(), false)
    await page.setViewportSize({ width: 390, height: 780 })
    await page.waitForFunction(
      () => document.querySelector(".desk-window").style.inset === "0px",
    )
    assert.equal(await page.locator(".desk-window:visible").count(), 1)
    await page
      .getByRole("button", { name: "Switch windows", exact: true })
      .tap()
    await page.getByRole("button", { name: "Done", exact: true }).tap()
    await page.getByRole("dialog").waitFor({ state: "hidden" })
    assert.equal(count, 2)
    await page.setViewportSize({ width: 1450, height: 900 })
    // Let visibility-triggered inbox refreshes settle before discarding the document.
    await page.waitForLoadState("networkidle")
    await page.reload()
    await page.locator(".desk-window").first().waitFor()
    assert.equal(count, 2)
    await page.getByRole("button", { name: "Resume" }).click()
    await page.waitForFunction(
      () => document.querySelectorAll("iframe").length >= 1,
    )
    await filter.waitFor()
    await waitForLabel(filter, "one")
    assert.equal(await filter.inputValue(), "one")
    await page.locator(".desk-running button").first().click()
    await page
      .locator(".desk-row button:first-child")
      .filter({ hasText: "Stock · 2" })
      .click()
    await page.getByRole("button", { name: "Resume" }).last().click()
    await windows
      .nth(1)
      .frameLocator("iframe")
      .locator('input[type="search"]')
      .waitFor()
    await waitForLabel(
      windows.nth(1).frameLocator("iframe").locator('input[type="search"]'),
      "two",
    )
    assert.equal(await windows.nth(1).getAttribute("data-desk-id"), id)
    assert.equal(count, 4)
    await windows
      .nth(1)
      .frameLocator("iframe")
      .locator('input[type="search"]')
      .evaluate(() => window.openbot.window.setDirty(true))
    page.once("dialog", (d) => d.dismiss())
    await windows.nth(1).getByRole("button", { name: "Close" }).click()
    assert.equal(await windows.count(), 2)
    page.once("dialog", (d) => d.accept())
    await windows.nth(1).getByRole("button", { name: "Close" }).click()
    assert.equal(await windows.count(), 1)
    await page.locator(".desk-launch").click()
    await page.getByRole("button", { name: "Chat", exact: true }).click()
    const chat = windows.nth(1)
    await chat.waitFor()
    await chat.getByRole("button", { name: "Snap" }).click()
    await page.getByText("Left half", { exact: true }).click()
    const selectedTitle = chat.locator(".desk-name")
    await selectedTitle.focus()
    await win.getByRole("button", { name: "Minimize" }).click()
    assert.equal(
      await selectedTitle.evaluate((el) => document.activeElement === el),
      true,
    )
    assert.equal(count, 4)
    await page
      .getByRole("button", { name: "Switch windows", exact: true })
      .click()
    const search = page.getByRole("searchbox", { name: "Search windows" })
    await search.fill("inventory")
    assert.equal(
      await page.locator(".desk-row").filter({ hasText: "Chat" }).count(),
      0,
    )
    await search.press("Escape")
    await page.getByRole("dialog").waitFor({ state: "hidden" })
    await chat.getByRole("button", { name: "Close" }).click()
    await page.locator(".desk-running button").first().click()
    await win.getByRole("button", { name: "Close" }).click()
    await tile.waitFor()
    assert.equal(await windows.count(), 0)
    const cycles = Number(process.env.DESKTOP_CYCLES || 0)
    const ids = new Set()
    for (let i = 0; i < cycles; i++) {
      await tile.click()
      await save(win, "one")
      const id = await win.getAttribute("data-desk-id")
      assert.ok(id && !ids.has(id))
      ids.add(id)
      await filter.evaluate(() => window.openbot.window.restore())
      const handle = `handle${count}`
      const retirement = page.waitForRequest(
        (req) =>
          req.url().endsWith("/api/desk-frames/retire") &&
          req.postDataJSON().handle === handle,
      )
      await win.getByRole("button", { name: "Close" }).click()
      await retirement
      await tile.waitFor()
      assert.equal(await page.locator(".desk-document iframe").count(), 0)
      assert.equal(
        await page.evaluate(
          () =>
            Object.keys(sessionStorage).filter((k) =>
              k.startsWith("ob-desk-data:v1:"),
            ).length,
        ),
        0,
      )
    }
    assert.equal(count, 4 + cycles)
    assert.ok(retired.size >= cycles)
    me.desktopModeV1 = false
    await page.reload()
    await page.waitForURL("https://desk.test/apps")
    assert.equal(await page.locator(".desk-root").count(), 0)
    assert.equal(count, 4 + cycles)
    assert.deepEqual(errors, [])
    console.log(name, "PASS", count, "mints")
  } catch (e) {
    console.error(
      name,
      e.stack.slice(0, 700),
      await page
        .locator("body")
        .innerText({ timeout: 1000 })
        .catch(() => ""),
    )
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
