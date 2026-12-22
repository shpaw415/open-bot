// Run with playwright-core on NODE_PATH and Chrome installed (or CHROME_PATH set). All inputs are local.
const { execFileSync } = require("node:child_process")
const { readFileSync } = require("node:fs")
const assert = require("node:assert/strict")
const { chromium } = require("playwright-core")

async function verify() {
  const source = execFileSync(
    "bun",
    [
      "build",
      "apps/web/scripts/appearance-stage-fixture.ts",
      "--target",
      "browser",
      "--format",
      "esm",
      "--production",
    ],
    { encoding: "utf8" },
  )
  const css = ["appearance-stage.css", "app.css", "desktop/desktop.css"]
    .map((file) => readFileSync(`apps/web/src/${file}`, "utf8"))
    .join("\n")
  const browser = await chromium.launch(
    process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: "chrome" },
  )
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(3000)
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
      <html data-ob-skin data-ob-skin-radius="sharp" data-ob-skin-wallpaper="grid" data-ob-skin-indicator="pill">
      <style>${css}</style>
      <nav class="ob-side-nav">
        <button class="ob-nav-item ob-nav-active" id="nav">App</button>
        <button class="ob-nav-item" id="private" data-ob-ui-protected="true">Private</button>
      </nav>
      <div class="ob-composer"></div>
      <div data-ob-skin data-ob-skin-radius="rounded"><div class="ob-composer"></div></div>
      <div data-ob-ui-protected="true"><div class="ob-composer"></div></div>
      <div class="desk-root" data-ob-ui-protected="true"><div class="desk-stage"><div class="desk-window"></div></div></div>
      </html>`,
      }),
    )
    await page.route("**/effects.js", (route) =>
      route.fulfill({ contentType: "application/javascript", body: source }),
    )
    await page.goto("https://appearance.test/")
    await page.addScriptTag({
      type: "module",
      content: `
      import { mountAppearanceEffects, playNotifySound } from "/effects.js"
      window.notes = 0
      const create = AudioContext.prototype.createOscillator
      AudioContext.prototype.createOscillator = function () {
        window.notes++
        return create.call(this)
      }
      window.configure = (events) => {
        window.cleanup?.()
        window.cleanup = mountAppearanceEffects({shape:"ring",effect:"ripple"}, {preset:"soft",volume:0.01,events})
      }
      window.notify = (kind) => {
        const before = window.notes
        playNotifySound(kind)
        return window.notes - before
      }
      window.configure()
    `,
    })
    await page.waitForFunction(() => !!window.cleanup)
    assert.deepEqual(
      await page
        .locator(".ob-composer")
        .evaluateAll((els) =>
          els.map((el) => getComputedStyle(el).borderRadius),
        ),
      ["3px", "18px", "22px"],
    )
    assert.equal(
      await page
        .locator("#nav")
        .evaluate((el) => getComputedStyle(el).borderRadius),
      "100px",
    )
    assert.match(
      await page
        .locator(".desk-stage")
        .evaluate((el) => getComputedStyle(el).backgroundImage),
      /linear-gradient/,
    )
    const visible = ".ob-skin-pointer [data-shape]:not([hidden])"
    await page.locator("#nav").hover()
    await page.waitForSelector(visible, { state: "attached" })
    await page.locator("#nav").evaluate((el) => el.click())
    assert.equal(await page.evaluate(() => window.notes), 0)
    await page.locator("#private").click()
    await page.waitForSelector(visible, { state: "detached" })
    assert.equal(await page.evaluate(() => window.notes), 0)
    await page.locator("#nav").click()
    await page.waitForSelector("[data-effect=ripple]", { state: "attached" })
    assert.equal(await page.evaluate(() => window.notes), 1)
    await page.waitForSelector("[data-effect=ripple]", { state: "detached" })
    await page.evaluate(() =>
      document.body.appendChild(document.createElement("dialog")).showModal(),
    )
    assert.equal(await page.locator(".ob-skin-pointer").isVisible(), false)
    await page.evaluate(() => document.querySelector("dialog").close())
    await page.evaluate(() => localStorage.setItem("ob-notify-sound", "0"))
    await page.locator("#nav").click()
    assert.equal(await page.evaluate(() => window.notes), 1)
    // The built-in alert is two oscillators, a theme cue is one. No delivery
    // should trigger both, including while the account switches presets.
    const alert = (kind) => page.evaluate((kind) => window.notify(kind), kind)
    assert.equal(await alert("plugin"), 0)
    await page.evaluate(() => localStorage.setItem("ob-notify-sound", "1"))
    assert.equal(await alert("reply"), 2)
    await page.evaluate(() => {
      window.configure("notifications")
      window.notes = 0
    })
    await page.locator("#nav").click()
    assert.equal(await page.evaluate(() => window.notes), 0)
    assert.equal(await alert("plugin"), 1)
    await page.evaluate(() => window.configure("both"))
    assert.equal(await alert("reply"), 1)
    await page.locator("#nav").click()
    assert.equal(await page.evaluate(() => window.notes), 3)
    for (const kind of ["permission", "question", "security", undefined])
      assert.equal(await alert(kind), 2)
    await page.evaluate(() =>
      document.body.setAttribute("data-ob-speaking", "true"),
    )
    assert.equal(await alert("plugin"), 2)
    await page.evaluate(() => document.body.removeAttribute("data-ob-speaking"))
    await page.evaluate(() => document.querySelector("dialog").showModal())
    assert.equal(await alert("plugin"), 2)
    await page.evaluate(() => document.querySelector("dialog").close())
    await page.emulateMedia({ reducedMotion: "reduce" })
    await page.waitForSelector(".ob-skin-pointer", { state: "detached" })
    assert.equal(await alert("plugin"), 2)
    await page.emulateMedia({ reducedMotion: "no-preference" })
    await page.waitForSelector(".ob-skin-pointer", { state: "attached" })
    assert.equal(await alert("plugin"), 1)
    await page.emulateMedia({ forcedColors: "active" })
    await page.waitForSelector(".ob-skin-pointer", { state: "detached" })
    assert.equal(await alert("plugin"), 2)
    await page.emulateMedia({ forcedColors: "none" })
    await page.waitForSelector(".ob-skin-pointer", { state: "attached" })
    await page.evaluate(() => window.cleanup())
    assert.equal(await alert("plugin"), 2)
    assert.deepEqual(errors, [])
    console.log(
      "Appearance scopes, pointer, sound and system preference checks passed.",
    )
  } finally {
    await browser.close()
  }
}
verify().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
