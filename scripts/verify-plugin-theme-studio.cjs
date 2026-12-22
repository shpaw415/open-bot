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
    const page = await browser.newPage({
      viewport: { width: 1280, height: 860 },
    })
    page.setDefaultTimeout(6500)
    const errors = []
    page.on("pageerror", (err) => errors.push(err.message))
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text())
    })
    page.on("response", (res) => {
      if (res.status() >= 400) errors.push(res.url())
    })
    await page.route("**/*", (route) => {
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
    await button(page, "Dark").click()
    await frame.locator('[data-mode="dark"]').waitFor()
    await button(page, "Mobile").click()
    await page.getByText("390 px").waitFor()
    await capture("mobile")
    await button(frame, "Desktop").click()
    await frame.getByLabel("Notes").fill("Window draft")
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
    await page.emulateMedia({ forcedColors: "none" })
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
      "Theme studio passed 40 view, mode and width combinations, controls, draft retention, reset and protected dialog.",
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
