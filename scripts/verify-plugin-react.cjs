// Run against the real framed simulator. All plugin records live in its temporary database.
const { chromium } = require("playwright")
const { mkdtempSync, readFileSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { spawn, execFileSync } = require("node:child_process")
const { once } = require("node:events")
const { createInterface } = require("node:readline")
const assert = require("node:assert/strict")
const home = mkdtempSync(join(tmpdir(), "plugin-react-"))
async function check(browser, fixture) {
  const root = fixture.startsWith("react-")
    ? join(home, fixture)
    : "examples/" + fixture
  if (root.startsWith(home))
    execFileSync("bun", [
      "packages/plugin-build/src/new.ts",
      root,
      fixture,
      "inventory",
      "test",
      "test/inventory",
      "schema",
    ])
  const child = spawn("bun", ["scripts/plugin-dev.ts", "dev", root], {
    stdio: ["ignore", "pipe", "inherit"],
  })
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  try {
    const lines = createInterface({ input: child.stdout })
    const [line] = await once(lines, "line", {
      signal: AbortSignal.timeout(20000),
    })
    const report = JSON.parse(line)
    await page.goto(report.stageUrl)
    const frame = page.frameLocator("iframe").first()
    await frame.locator("main").waitFor()
    const button = (name) => frame.getByRole("button", { name, exact: true })
    const text = async () => frame.locator("body").innerText()
    if (fixture === "stock-dashboard-react") {
      await frame.getByText("Widget", { exact: true }).waitFor()
      const field = frame.locator("#name-input")
      await field.fill("Tea")
      const initial = await field.elementHandle()
      for (const [palette, focus] of [
        ["", "#5d8cff"],
        ["forest", "#71e3af"],
      ]) {
        const change = await fetch(report.controlUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ theme: "dark", palette }),
        })
        assert.equal((await change.json()).reloaded, false)
        const current = await initial.ownerFrame()
        await current.waitForFunction(
          (color) => document.querySelector(".ob-app")?.style.getPropertyValue("--ob-focus") === color,
          focus,
        )
        assert.equal(await page.locator("body").getAttribute("data-stage"), "1")
        assert.equal(await initial.inputValue(), "Tea")
        assert.ok(await initial.evaluate((el) => document.activeElement === el))
        assert.equal(
          await initial.evaluate((el) => getComputedStyle(el).outlineColor),
          palette ? "rgb(113, 227, 175)" : "rgb(93, 140, 255)",
        )
      }
      await frame.locator("#add-button").click()
      await frame.getByText("Tea", { exact: true }).waitFor()
      await frame.locator("input").last().fill("Tea")
      assert.ok(!(await text()).includes("Widget"))
      await button("remove Tea").click()
      await frame
        .getByText("Tea", { exact: true })
        .waitFor({ state: "detached" })
    } else if (fixture === "floating-voice-react") {
      await button("Play sample conversation").click()
      await button("Stop").click()
      await button("Play sample conversation").click()
      await page.waitForTimeout(3500)
      assert.ok(!(await button("Stop").count()))
    } else {
      const field = frame.getByLabel("Product", { exact: true })
      if (fixture === "react-dashboard" || fixture === "react-floating") {
        await field.fill("Tea")
        await button("Add product").click()
        await frame.getByText("Tea", { exact: true }).waitFor()
        await button("Remove Tea").click()
        await frame
          .getByText("Tea", { exact: true })
          .waitFor({ state: "detached" })
      }
      for (const target of ["products", "add", "guide"])
        assert.equal(
          await frame.locator('[data-ob-tour="' + target + '"]').count(),
          1,
        )
      await button("Guided tour").click()
    }
    for (const width of [320, 660, 1280]) {
      await page.setViewportSize({ width, height: 800 })
      assert.equal(
        await frame
          .locator("html")
          .evaluate((el) => el.scrollWidth > el.clientWidth),
        false,
      )
    }
    const result = await fetch(report.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "dark", language: "fr", reload: true }),
    })
    assert.ok(result.ok)
    await frame.locator('[lang="fr"]').first().waitFor()
    assert.deepEqual(errors, [])
    console.log("PASS", fixture)
  } catch (e) {
    console.error(
      fixture,
      errors,
      await page
        .frameLocator("iframe")
        .first()
        .locator("body")
        .innerText({ timeout: 500 })
        .catch(() => "No frame"),
    )
    throw e
  } finally {
    await page.close()
    child.kill()
    if (child.exitCode === null) await once(child, "exit")
  }
}
// Exercise secondary routes which the simulator cannot open itself. Serve the
// actual CLI bundle and record its calls at the injected SDK boundary.
async function routes(browser, fixture) {
  const root = fixture.startsWith("react-")
    ? join(home, fixture)
    : "examples/" + fixture
  let html
  if (fixture === "floating-voice") {
    execFileSync("bun", [
      "build",
      "--target=browser",
      "--compile",
      "--no-install",
      "--no-macros",
      "--no-env-file",
      root + "/index.html",
      "--outdir",
      home,
    ])
    html = readFileSync(join(home, "index.html"))
  } else {
    html = execFileSync("bun", ["packages/plugin-build/src/cli.ts", root], {
      maxBuffer: 33554432,
    })
  }
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  )
  await page.addInitScript(() => {
    const noop = () => {}
    const subscribe = () => noop
    const log = (window.calls = {
      submitted: [],
      writes: [],
      checkpoints: [],
      opened: [],
      dirty: [],
      voice: [],
    })
    const context = { thread: { id: "one", title: "One" } }
    let expand, collapse
    window.openbot = {
      context,
      system: { info: async () => ({ language: "en" }) },
      supports: (key) =>
        /^(db|window|floating|modal|voice)\./.test(key) &&
        !(location.search === "?desktop" && /^(floating|modal)\./.test(key)),
      onInput: subscribe,
      voice: {
        availability: async () => ({
          available: true,
          billing: "payg",
          creditsPerMinute: 3,
          maxDurationSeconds: 120,
        }),
        start: async (options) => {
          log.voice.push(options)
          return { on: subscribe, stop: noop }
        },
      },
      onContext: (fn) => {
        window.switchTo = (id, title) => {
          context.thread = { id, title }
          fn(context)
        }
        return noop
      },
      window: {
        state: { visible: true },
        onChange: subscribe,
        status: async () => {},
        setDirty: async (v) => log.dirty.push(v),
        save: async (v) => log.checkpoints.push(v),
        restore: async () => null,
      },
      db: {
        all: async () => [],
        run: async (sql, params) => log.writes.push({ sql, params }),
        onChange: subscribe,
      },
      modal: {
        open: async (options) => {
          if (location.search === "?deny") throw { code: "denied" }
          log.opened.push(options)
          sessionStorage.setItem("modal", JSON.stringify(options.data ?? null))
        },
        getData: async () => JSON.parse(sessionStorage.getItem("modal")),
        submit: async (value) => log.submitted.push(value),
        close: async () => {
          log.closed = true
        },
      },
      floating: {
        onExpand: (fn) => {
          expand = fn
          return noop
        },
        onCollapse: (fn) => {
          collapse = fn
          return noop
        },
        onVisibilityChange: subscribe,
        expand: async () => expand(),
        collapse: async () => collapse(),
      },
    }
  })
  const go = (path) => page.goto("https://pilot.test/" + path)
  const button = (name) => page.getByRole("button", { name, exact: true })
  const log = () => page.evaluate(() => window.calls)
  try {
    if (fixture === "floating-voice" || fixture === "floating-voice-react") {
      await go("floating")
      await button(
        fixture === "floating-voice" ? "Open Floating Voice" : "Open",
      ).click()
      const live = button("Try live voice · up to 120 s · 3 credits/min")
      await live.waitFor()
      assert.deepEqual((await log()).voice, [])
      await live.click()
      await page.waitForFunction(() => window.calls.voice.length === 1)
      assert.ok(!("maxDurationSeconds" in (await log()).voice[0]))
      if (fixture === "floating-voice") {
        assert.deepEqual(errors, [])
        console.log("PASS live voice offer", fixture)
        return
      }
    }
    if (fixture === "stock-dashboard-react") {
      await go("notes")
      const note = page.getByLabel("Note", { exact: true })
      await note.fill("Private draft")
      await page.evaluate(() => window.switchTo("two", "Two"))
      await page.getByText("Two", { exact: true }).waitFor()
      assert.equal(await note.inputValue(), "")
      await page.evaluate(() => window.switchTo("one", "One"))
      await page.getByText("One", { exact: true }).waitFor()
      assert.equal(await note.inputValue(), "Private draft")
      assert.deepEqual((await log()).checkpoints, [])
      await page.locator('button[type="submit"]').click()
      await page.waitForFunction(() => window.calls.writes.length === 1)
      assert.deepEqual((await log()).writes[0].params.slice(1, 3), [
        "one",
        "Private draft",
      ])
    } else if (fixture === "floating-voice-react") {
      await go("floating")
      await button("Open").click()
      await button("Play sample conversation").click()
      await page.waitForFunction(() => window.calls.opened.length === 1)
      const { id, data } = (await log()).opened[0]
      assert.equal(id, "transcript")
      assert.equal(data.lines.length, 3)
      await button("Collapse").click()
      await button("Open").waitFor()
      await go("transcript")
      for (const line of data.lines) await page.getByText(line).waitFor()
      await button("Done").click()
      assert.deepEqual((await log()).submitted, [{ read: true }])
      await go("?desktop")
      await button("Play sample conversation").click()
      await button("Done").click()
      assert.deepEqual((await log()).opened, [])
    } else {
      if (fixture !== "react-floating") {
        await go("")
        await button("Add product").click()
        assert.equal((await log()).opened[0].id, "add")
        await go("add")
        const field = page.getByLabel("Product", { exact: true })
        await field.fill("Tea")
        await field.press("Enter")
        await page.waitForFunction(() => window.calls.submitted.length === 1)
        const calls = await log()
        assert.deepEqual(calls.submitted, [{ saved: true }])
        assert.equal(calls.writes.length, 1)
        assert.match(calls.writes[0].sql, /INSERT/)
        assert.ok(calls.writes[0].params.includes("Tea"))
        assert.ok(await button("Add product").isDisabled())
        await go("?deny")
        await button("Add product").click()
        await field.waitFor()
        await go("?desktop")
        await field.fill("Coffee")
        await button("Add product").click()
        await page.waitForFunction(() => window.calls.writes.length === 1)
        assert.deepEqual((await log()).opened, [])
      }
      if (fixture !== "react-fab") {
        await go("floating")
        await button("Inventory").click()
        await button("Close").click()
        await button("Inventory").waitFor()
      }
    }
    assert.deepEqual(errors, [])
    console.log("PASS secondary routes", fixture)
  } finally {
    await page.close()
  }
}

;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  })
  try {
    await routes(browser, "floating-voice")
    for (const fixture of [
      "react-dashboard",
      "react-floating",
      "react-fab",
      "react-full",
      "stock-dashboard-react",
      "floating-voice-react",
    ]) {
      await check(browser, fixture)
      if (fixture !== "react-dashboard") await routes(browser, fixture)
    }
  } finally {
    await browser.close()
    rmSync(home, { recursive: true, force: true })
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
