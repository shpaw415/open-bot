// From the repo root with playwright-core on NODE_PATH and CHROME_PATH set.
// No instance, account, audio device or external network is required.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const { chromium } = require("playwright-core")
const manifest = require("../examples/appearance/open-bot.plugin.json")
const palette = manifest.dashboard.themes[0]
const pack = manifest.dashboard.appearance.packs[0]
const prefix = `${manifest.id}:`
const choices = Object.fromEntries(
  Object.entries(pack)
    .filter(([k]) => k !== "id" && k !== "name")
    .map(([slot, id]) => [slot, prefix + id]),
)
const [js, css] = JSON.parse(
  execFileSync(
    "bun",
    [
      "-e",
      `
  const build = await Bun.build({
    entrypoints: ["apps/web/scripts/appearance-settings-fixture.tsx"],
    target: "browser", minify: true, define: { "process.env.NODE_ENV": '"production"' },
  })
  if (!build.success) throw new AggregateError(build.logs)
  console.log(JSON.stringify(await Promise.all(["js","css"].map(
    ext => build.outputs.find(f => f.path.endsWith("." + ext)).text()
  ))))
`,
    ],
    { encoding: "utf8", maxBuffer: 4_000_000 },
  ),
)

async function verify(page) {
  page.setDefaultTimeout(7000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.routeWebSocket("**/*", () => {})
  await page.addInitScript(() => {
    window.notes = 0
    window.AudioContext = class {
      state = "running"
      currentTime = 0
      createGain() {
        return {
          connect() {},
          gain: {
            setValueAtTime() {},
            linearRampToValueAtTime() {},
            exponentialRampToValueAtTime() {},
          },
        }
      }
      createOscillator() {
        return {
          connect() {},
          frequency: { setValueAtTime() {} },
          start() {
            window.notes++
          },
          stop() {},
        }
      }
      async close() {}
    }
  })
  // A minimal installed-plugin API. Control's own tests cover validation,
  // revision checks and persistence. Here we check requests and UI refresh.
  let installed = structuredClone(manifest)
  installed.dashboard.appearance.tokens.push({
    id: "still",
    name: "Still",
    motion: "none",
  })
  const requests = []
  let before
  let current = { selection: {}, audioEnabled: false }
  const version = () => String(requests.length)
  await page.route("**/*", (route) => {
    const req = route.request()
    const { pathname } = new URL(req.url())
    if (pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><meta charset=utf-8><link rel="stylesheet" href="/fixture.css"><body><script src="/fixture.js"></script>',
      })
    if (pathname === "/fixture.js")
      return route.fulfill({ contentType: "application/javascript", body: js })
    if (pathname === "/fixture.css")
      return route.fulfill({ contentType: "text/css", body: css })
    if (pathname === "/api/plugins/installed")
      return route.fulfill({
        json: {
          plugins: [
            {
              id: "installed",
              pluginId: manifest.id,
              name: manifest.name,
              enabled: true,
              frameRevision: "rev",
              manifest: installed,
            },
          ],
          theme: { name: current.selection.theme ?? "default" },
          appearance: {
            ...current,
            version: version(),
            undoId: before && `undo-${version()}`,
          },
        },
      })
    if (pathname !== "/api/plugins/appearance" || req.method() !== "POST")
      return route.abort()
    const body = req.postDataJSON()
    if (body.expected !== version())
      return route.fulfill({ status: 409, json: { error: "stale version" } })
    const previous = current
    switch (body.action) {
      case "apply":
        current = { selection: choices, audioEnabled: false }
        break
      case "set":
        current = { selection: body.selection, audioEnabled: body.audioEnabled }
        break
      case "reset":
        current = { selection: {}, audioEnabled: false }
        break
      case "undo":
        if (!before || body.undoId !== `undo-${version()}`)
          return route.fulfill({ status: 409, json: { error: "bad undo" } })
        current = before
        break
      default:
        return route.fulfill({ status: 400, json: { error: "unknown action" } })
    }
    before = body.action === "undo" ? undefined : previous
    requests.push(body)
    return route.fulfill({ json: {} })
  })

  const settings = "/config/appearance"
  const workspace = page.locator("[data-workspace]")
  const nav = workspace.locator("button")
  const draft = page.getByLabel("Draft")
  const packSelect = page.getByRole("combobox", { name: "Appearance pack" })
  const button = (name) => page.getByRole("button", { name, exact: true })
  const audio = page.getByRole("checkbox")
  const notes = () => page.evaluate(() => window.notes)
  const color = (locator) =>
    locator.evaluate((el) =>
      getComputedStyle(el).getPropertyValue("--ob-app-bg").trim(),
    )
  const shell = page.locator("html")
  const show = async (primary, secondary = null, dialog = false) => {
    await page.evaluate(
      (args) => window.show(...args),
      [primary, secondary, dialog],
    )
    await page
      .locator(`main[data-route="${primary}"][data-split="${secondary ?? ""}"]`)
      .waitFor()
    await page
      .getByRole("dialog")
      .waitFor({ state: dialog ? "visible" : "detached" })
  }
  const save = async (label, expected) => {
    const target = requests.length + 1
    await button(label).click()
    await page.locator(`[data-workspace][data-version="${target}"]`).waitFor()
    assert.deepEqual(requests.at(-1), {
      ...expected,
      expected: String(target - 1),
    })
  }

  await page.goto("https://appearance.test/")
  await packSelect.waitFor()
  const builtin = await color(shell)
  assert.notEqual(builtin, palette.dark.background)
  await draft.fill("Keep this draft")
  await packSelect.selectOption(prefix + pack.id)
  const previews = page.locator(".ob-look-preview")
  const tokens = page.getByRole("combobox", { name: "Typography and spacing" })
  await tokens.selectOption(`${prefix}still`)
  assert.equal(
    await previews.locator(".ob-skin-thinking[data-static]").count(),
    2,
  )
  await packSelect.selectOption(prefix + pack.id)
  assert.equal(await previews.count(), 2)
  assert.equal(await color(previews.first()), palette.light.background)
  assert.equal(await color(previews.last()), palette.dark.background)
  for (const [width, fr] of [
    [375, false],
    [320, true],
  ]) {
    await page.setViewportSize({ width, height: 780 })
    await page.evaluate(
      (fr) => window.show("/config/appearance", null, false, fr),
      fr,
    )
    await page
      .getByRole("heading", { name: fr ? "Apparence" : "Appearance" })
      .waitFor()
    assert(
      await page
        .locator("main")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    )
    const measurements = await previews.evaluateAll((cards) =>
      cards.map((card) => {
        const outer = card.getBoundingClientRect()
        const button = card.querySelector("button").getBoundingClientRect()
        const demo = card.querySelector(".ob-look-window")
        const title = card.querySelector(".ob-look-title")
        return {
          width: outer.width,
          left: button.left - outer.left,
          right: outer.right - button.right,
          height: button.height,
          bottom: outer.bottom - button.bottom,
          overflow: Math.max(
            demo.scrollWidth - demo.clientWidth,
            title.scrollWidth - title.clientWidth,
          ),
        }
      }),
    )
    for (const m of measurements) {
      assert(m.width > 260 && m.width <= width)
      assert(m.left > 0 && m.right > 0 && m.bottom > 0 && m.height >= 44)
      assert.equal(m.overflow, 0)
    }
  }
  await page.evaluate(() => window.show("/config/appearance"))
  await packSelect.waitFor()
  await page.setViewportSize({ width: 1280, height: 800 })
  await previews.first().getByRole("button").click()
  assert.equal(
    await previews.first().getByRole("button").getAttribute("aria-pressed"),
    "true",
  )
  assert.equal(await color(shell), builtin)
  assert.equal(await workspace.getAttribute("data-frame"), builtin)
  assert.equal(await audio.isChecked(), false)
  await page.waitForFunction(() => window.hasDirty())
  await button("Cancel").click()
  await page.waitForFunction(() => !window.hasDirty())
  assert.equal(await color(previews.last()), builtin)
  assert.equal(requests.length, 0)
  await packSelect.selectOption(prefix + pack.id)
  await save("Apply", { action: "apply", pack: prefix + pack.id })
  // Recovery settings always stay built-in, including after applying.
  assert.equal(await color(shell), builtin)
  await show("/chat")
  assert.equal(await color(shell), palette.dark.background)
  assert.equal(
    await nav.evaluate((el) => getComputedStyle(el).borderRadius),
    "12px",
  )
  assert.equal(
    await workspace.getAttribute("data-frame"),
    palette.dark.background,
  )
  await nav.click()
  assert.equal(await notes(), 0)
  await show(settings)
  await audio.check()
  await save("Apply", { action: "set", selection: choices, audioEnabled: true })
  await show("/chat")
  await page.evaluate(() => localStorage.setItem("ob-notify-sound", "0"))
  await nav.click()
  assert.equal(await notes(), 0)
  await page.evaluate(() => localStorage.removeItem("ob-notify-sound"))
  await nav.click()
  assert.equal(await notes(), 1)
  await show("/chat", null, true)
  assert.equal(await color(page.getByRole("dialog")), builtin)
  assert.equal(await color(shell), palette.dark.background)
  await show("/chat", "/config/providers")
  assert.equal(await color(shell), builtin)
  assert.equal(await shell.getAttribute("data-ob-skin"), null)
  assert.equal(
    await workspace.getAttribute("data-frame"),
    palette.dark.background,
  )
  await show("/config/keys", "/chat")
  assert.equal(await color(shell), builtin)
  await show("/chat")
  assert.equal(await color(shell), palette.dark.background)

  // Change only the palette, keeping the live draft and the same mode.
  await show(settings)
  await page.getByRole("combobox", { name: "Color palette" }).selectOption("")
  const rest = { ...choices }
  delete rest.theme
  await save("Apply", { action: "set", selection: rest, audioEnabled: true })
  await show("/chat")
  assert.equal(await shell.getAttribute("data-theme"), "dark")
  assert.equal(await color(shell), builtin)
  assert.equal(await workspace.getAttribute("data-frame"), builtin)
  assert.equal(await draft.inputValue(), "Keep this draft")
  await show(settings)
  await save("Undo last change", { action: "undo", undoId: "undo-3" })
  await show("/chat")
  assert.equal(await color(shell), palette.dark.background)
  await show(settings)
  await save("Reset to built-in", { action: "reset" })
  await show("/chat")
  assert.equal(await color(shell), builtin)
  assert.equal(await shell.getAttribute("data-ob-skin"), null)
  await nav.click()
  assert.equal(await notes(), 1)
  await show(settings)
  await save("Undo last change", { action: "undo", undoId: "undo-5" })
  await show("/chat")
  assert.equal(await color(shell), palette.dark.background)
  await page.emulateMedia({ forcedColors: "active" })
  await page.locator("html:not([data-ob-skin])").waitFor()
  assert.equal(await color(shell), builtin)
  assert.equal(await workspace.getAttribute("data-frame"), builtin)
  await page.emulateMedia({ forcedColors: "none" })
  await page.locator("html[data-ob-skin]").waitFor()
  assert.equal(await color(shell), palette.dark.background)
  // Compose the pack with unsaved choices. Neither changing the pack nor
  // switching back to individual choices should silently discard edits.
  await show(settings)
  const tools = page.getByRole("combobox", {
    name: "Editor, terminal and charts",
  })
  await tools.selectOption(`${prefix}forest`)
  await audio.uncheck()
  await packSelect.selectOption(prefix + pack.id)
  assert.equal(await tools.inputValue(), `${prefix}forest`)
  assert.equal(await audio.isChecked(), false)
  await packSelect.selectOption("")
  assert.equal(await tools.inputValue(), `${prefix}forest`)
  await button("Cancel").click()
  assert.equal(await tools.inputValue(), "")
  assert.equal(await audio.isChecked(), true)
  await tools.selectOption(`${prefix}forest`)
  await audio.uncheck()
  await packSelect.selectOption(prefix + pack.id)
  await save("Apply", {
    action: "set",
    selection: { ...choices, tools: `${prefix}forest` },
    audioEnabled: false,
  })
  await page.waitForFunction(() => !window.hasDirty())
  await page.goto("https://appearance.test/?safe-ui=1")
  await packSelect.waitFor()
  await show("/chat")
  assert.equal(await shell.getAttribute("data-ob-skin"), null)
  assert.equal(await color(shell), builtin)
  assert.equal(await workspace.getAttribute("data-frame"), builtin)
  // A valid dark-mode palette can have a light surface matching the host's
  // light foreground exactly. Protected rows need their own opaque backing.
  installed = structuredClone(manifest)
  Object.assign(installed.dashboard.themes[0].dark, {
    background: "#f3f4f6",
    surface: "#f3f4f6",
    text: "#000000",
    muted: "#000000",
    accent: "#000000",
  })
  await page.goto("https://appearance.test/")
  await packSelect.waitFor()
  await show("/chat", null, true)
  const sample = page.locator("[data-protected-test]")
  assert.equal(
    await sample.evaluate((el) => getComputedStyle(el).backgroundColor),
    "rgb(243, 244, 246)",
  )
  const controls = sample.locator(
    '[data-ob-ui-protected="true"]:not(.ob-device-layer,.ob-uc-dialog-shell)',
  )
  assert.equal(await controls.count(), 7)
  assert.equal(
    await sample
      .locator(".ob-key-override")
      .evaluate((el) => getComputedStyle(el).color),
    "rgb(243, 244, 246)",
  )
  assert.deepEqual(
    await sample
      .locator(".ob-device-layer,.ob-uc-dialog-shell")
      .evaluateAll((els) =>
        els.map((el) => getComputedStyle(el).backgroundColor),
      ),
    ["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"],
  )
  for (const el of await controls.all()) {
    const pair = await el.evaluate((el) => {
      const css = getComputedStyle(el)
      return [css.color, css.backgroundColor]
    })
    assert.deepEqual(pair, ["rgb(243, 244, 246)", "rgb(24, 27, 34)"])
  }
  await controls.first().hover()
  assert.equal(
    await controls
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor),
    "rgb(32, 36, 45)",
  )
  assert.equal(requests.length, 7)
  assert.deepEqual(errors, [])
}

async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH,
  })
  try {
    await verify(await browser.newPage({ colorScheme: "dark" }))
    console.log(
      "Appearance previews (EN 375px, FR 320px), opt-in sound, split protection, same-mode changes, undo, reset and safe UI passed",
    )
  } finally {
    await browser.close()
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
