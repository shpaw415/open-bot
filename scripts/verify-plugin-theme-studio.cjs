// Run the actual simulator in a disposable process. All interactions stay
// local. Set THEME_SCREENSHOTS to an existing folder to inspect the captures.
const assert = require("node:assert/strict")
const { spawn } = require("node:child_process")
const { join } = require("node:path")
const { createInterface } = require("node:readline")
const { chromium } = require("playwright-core")

async function verify() {
  const child = spawn(
    "bun",
    [
      process.env.THEME_CLI || "scripts/plugin-dev.ts",
      "dev",
      "examples/appearance",
      "--frozen",
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  )
  const timeout = setTimeout(() => child.kill(), 60000)
  let browser
  try {
    const lines = createInterface({ input: child.stdout })
    const receipt = JSON.parse(
      (await lines[Symbol.asyncIterator]().next()).value,
    )
    assert.equal(receipt.mode, "theme", receipt.error)
    const { url, stageUrl, controlUrl, diagnosticsUrl, views } = receipt
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH })
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
    })
    context.setDefaultTimeout(6500)
    const page = await context.newPage()
    const errors = []
    page.on("pageerror", (err) => errors.push(err.message))
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text())
    })
    page.on("response", (res) => {
      if (res.status() >= 400) errors.push(res.url())
    })
    await context.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === new URL(url).origin)
        return route.continue()
      errors.push("External request")
      return route.abort()
    })
    const capture = async (name) => {
      if (process.env.THEME_SCREENSHOTS)
        await page.screenshot({
          path: join(process.env.THEME_SCREENSHOTS, `${name}.png`),
          animations: "disabled",
        })
    }
    const patch = async (data) => {
      const res = await fetch(controlUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      })
      assert.equal(res.status, 200)
      return res.json()
    }
    const button = (scope, name) =>
      scope.getByRole("button", { name, exact: true })
    await page.goto(url)
    const frame = page.frameLocator("iframe")
    const draft = frame.getByLabel("Sample message")
    await draft.waitFor()
    await capture("studio")
    await draft.fill("Retain this draft")
    // Three inspectors used to consume all six HTTP/1.1 connections
    // and leave the next browser control POST queued indefinitely.
    const peers = await Promise.all([context.newPage(), context.newPage()])
    await Promise.all(
      peers.map(async (peer) => {
        await peer.goto(url)
        const input = peer.frameLocator("iframe").getByLabel("Sample message")
        await input.waitFor()
        assert.equal(await input.inputValue(), "")
      }),
    )
    await button(page, "Dark").click()
    for (const viewer of [page, ...peers]) {
      await viewer
        .frameLocator("iframe")
        .locator('.sample[data-mode="dark"]')
        .waitFor()
    }
    await Promise.all(peers.map((peer) => peer.close()))
    // The event socket is read-only, even from the inspector itself.
    const closeCode = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const socket = new WebSocket(new URL("events", location.href))
          const timeout = setTimeout(
            () => reject(Error("Write was not refused")),
            3000,
          )
          socket.onopen = () => socket.send(JSON.stringify({ theme: "light" }))
          socket.onclose = (event) => {
            clearTimeout(timeout)
            resolve(event.code)
          }
        }),
    )
    assert.equal(closeCode, 1008)
    assert.equal((await (await fetch(receipt.stateUrl)).json()).theme, "dark")
    await button(page, "Mobile").click()
    await page.getByText("390 px").waitFor()
    await capture("mobile")
    await button(frame, "Desktop").click()
    await page.setViewportSize({ width: 810, height: 375 })
    await frame.getByLabel("Notes").fill("Window draft")
    assert.ok(
      await frame
        .locator(".desk-window")
        .evaluate((node) => node.clientHeight >= 180),
    )
    await page.setViewportSize({ width: 1280, height: 860 })
    await button(frame, "Minimize").click()
    await button(frame, "Tasks").click()
    await frame.getByLabel("Water the herbs").check()
    await button(frame, "Notes").click()
    assert.equal(await frame.getByLabel("Notes").inputValue(), "Window draft")
    await button(frame, "Chat").click()
    assert.equal(await draft.inputValue(), "Retain this draft")
    await button(frame, "Send ↑").click()
    await frame.getByText("Retain this draft").waitFor()
    await page
      .getByRole("combobox", { name: "Chat", exact: true })
      .selectOption("paper")
    await frame
      .locator('html[data-ob-skin-bubble="card"]')
      .waitFor({ state: "attached" })
    await page.getByLabel("Developer tools").selectOption("forest")
    await button(frame, "Controls").click()
    await button(frame, "Inspect protected dialog").click()
    assert.equal(
      await frame
        .getByRole("dialog")
        .evaluate((el) =>
          getComputedStyle(el).getPropertyValue("--ob-surface").trim(),
        ),
      "#181b22",
    )
    await patch({ view: "tools" })
    await frame.locator('[data-view="tools"]').waitFor()
    assert.equal(await frame.locator("dialog[open]").count(), 0)
    await button(frame, "Sound off").click()
    await button(frame, "Test cue").waitFor()
    await button(page, "Reset").click()
    await frame
      .locator("html:not([data-ob-skin])")
      .waitFor({ state: "attached" })
    await page
      .getByRole("combobox", { name: "Pack", exact: true })
      .selectOption("garden")
    await frame
      .locator('html[data-ob-skin-bubble="bubble"]')
      .waitFor({ state: "attached" })
    await button(frame, "Sound off").waitFor()
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
    await frame
      .locator("html:not([data-ob-skin])")
      .waitFor({ state: "attached" })
    await frame.locator('.sample[data-forced-colors="true"]').waitFor()
    await page
      .locator('.studio-report[data-ok="false"]')
      .getByText(/Forced colors active/)
      .waitFor()
    await page.emulateMedia({ forcedColors: "none" })
    await frame.locator('.sample[data-forced-colors="false"]').waitFor()
    await page.locator('.studio-report[data-ok="true"]').waitFor()
    await frame
      .locator('html[data-ob-skin-bubble="bubble"]')
      .waitFor({ state: "attached" })
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 })
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
        `Studio width ${width}`,
      )
    }
    await patch({ selection: { tools: "forest" } })
    const report = await (await fetch(diagnosticsUrl)).json()
    assert.equal(report.ok, true)
    assert.equal(Object.keys(report.dark.tokens).length, 16)
    assert.equal(report.state.selection.tools, "forest")
    await page.goto(stageUrl)
    for (const width of [1180, 390, 400, 320]) {
      await page.setViewportSize({ width, height: 800 })
      for (const theme of ["dark", "light"]) {
        for (const view of views) {
          await patch({ theme, view })
          const stage = page.locator(
            `[data-view="${view}"][data-mode="${theme}"]`,
          )
          await stage.waitFor()
          assert.equal(
            await stage.getAttribute("data-overflow"),
            "false",
            `${view} ${theme} ${width}`,
          )
          assert.equal(await page.locator("[data-scene]:visible").count(), 1)
          if (view === "colors")
            assert.equal(await page.locator(".sample-colors i").count(), 16)
          if (width === 390 && theme === "dark") await capture(view)
        }
      }
    }
    assert.deepEqual(errors, [])
    console.log(
      "Theme studio passed 40 view, mode and width combinations, multi-tab sync, landscape layout, forced colors, controls, draft retention, reset and protected dialog.",
    )
  } finally {
    clearTimeout(timeout)
    child.kill()
    await browser?.close()
  }
}
verify().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
