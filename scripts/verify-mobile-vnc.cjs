// Run with Playwright on NODE_PATH. --rfb additionally requires Linux,
// Docker with the local computer image, Xvfb, xauth, xdotool and Chrome.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const os = require("node:os")
const { chromium, webkit } = require("playwright-core")
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-vnc-"))
const real = process.argv.includes("--rfb")
const safari = process.argv.includes("--webkit")
const executablePath =
  process.env.CHROMIUM_EXECUTABLE_PATH || "/usr/bin/google-chrome"
const base = "https://viewer.test"
const sessionId = "ses_test"
const wire = `desktop/view/websockify?token=${sessionId}`
const fake = `<!doctype html><style>*{margin:0}</style>
<div id="noVNC_container"><canvas width="1920" height="1200"></canvas></div>
<script>const events=window.events=[]
const rfb=Object.assign(new EventTarget(),{
  viewOnly:true,_rfbConnectionState:'connected',scaleViewport:true,resizeSession:false,
  _sendMouse(x,y,mask){events.push([x,y,mask])},sendKey(k,c,d){events.push(['key',k,d])}
})
window.UI={rfb}
</script>`
const nextFrame = (page) =>
  page.evaluate(
    () =>
      new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r())),
      ),
  )
async function check(browser, fixture, density = 2, mouse = false) {
  const page = await browser.newPage({
    viewport: mouse
      ? { width: 1440, height: 900 }
      : { width: 360, height: 800 },
    isMobile: !mouse,
    hasTouch: !mouse,
    colorScheme: density === 3 ? "dark" : "light",
    deviceScaleFactor: density,
  })
  page.setDefaultTimeout(6500)
  const errors = []
  let held = false,
    loads = 0,
    posts = 0,
    returns = 0,
    sockets = 0
  page.on("pageerror", (e) => {
    console.error(e.message)
    errors.push(e.message)
  })
  page.on("console", (msg) => {
    if (msg.type() === "error") console.error(msg.text().slice(0, 300))
  })
  if (fixture)
    await page.routeWebSocket(
      `${base.replace("https", "wss")}/${wire}`,
      (ws) => {
        sockets++
        fixture.connect(ws)
      },
    )
  if (fixture)
    await page.addInitScript(() => {
      const WS = window.WebSocket
      window.WebSocket = class extends WS {
        constructor(...args) {
          super(...args)
          for (const key of [
            "send",
            "close",
            "binaryType",
            "onerror",
            "onmessage",
            "onopen",
            "protocol",
            "readyState",
          ]) {
            let proto = Object.getPrototypeOf(this)
            while (proto && !Object.hasOwn(proto, key))
              proto = Object.getPrototypeOf(proto)
            if (proto)
              Object.defineProperty(this, key, {
                ...Object.getOwnPropertyDescriptor(proto, key),
                enumerable: true,
              })
          }
        }
      }
    })
  await page.route("**/*", (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const key = url.pathname
    if (url.origin !== base) {
      if (req.resourceType() === "stylesheet")
        return route.fulfill({ contentType: "text/css", body: "" })
      return route.abort()
    }
    if (key.startsWith("/desktop/view/")) {
      const file = key.slice(14)
      if (file === "vnc.html") loads++
      if (!fixture)
        return route.fulfill({ contentType: "text/html", body: fake })
      // Debian omits optional branding metadata. Keep the fixture offline.
      if (file === "package.json")
        return route.fulfill({ json: { version: "test fixture" } })
      const location = path.resolve(fixture.assets, file)
      if (
        !location.startsWith(fixture.assets + path.sep) ||
        !fs.existsSync(location) ||
        !fs.statSync(location).isFile()
      )
        return route.fulfill({ status: 404 })
      return route.fulfill({ path: location })
    }
    if (key === "/api/desktop/screen/hold") {
      if (req.method() === "POST") {
        held = true
        posts++
      }
      if (req.method() === "DELETE") {
        held = false
        returns++
      }
    }
    if (key.startsWith("/api/"))
      return route.fulfill({ json: { sessionId, path: wire, held } })
    if (key === "/viewer.js" || key === "/viewer.css")
      return route.fulfill({ path: path.join(dir, key) })
    return route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="stylesheet" href="/viewer.css"><div id="root" style="height:100dvh;width:100%"></div><script src="/viewer.js"></script>',
    })
  })
  const button = (name) => page.getByRole("button", { name, exact: true })
  const tap = async (name) => {
    await button(name).tap()
    await nextFrame(page)
  }
  const stage = page.locator(".ob-mvnc")
  const surface = page.locator(".ob-mvnc-surface")
  const ready = () =>
    page.locator('.ob-mvnc[data-status="ready"]').waitFor({ timeout: 20000 })
  const driving = () => page.locator('.ob-mvnc[data-driving="true"]').waitFor()
  // WPE tap emits a click only. Use its real mouse pointer for surface gestures.
  const point = () => (safari ? surface.click() : surface.tap())
  const events = () =>
    fixture
      ? fixture.target.evaluate(() => window.events)
      : page.locator("iframe").evaluate((el) => el.contentWindow.events)
  const layout = async () => {
    await nextFrame(page)
    const result = await stage.evaluate((el) => {
      const problems = []
      const rect = el.getBoundingClientRect()
      if (el.scrollWidth > el.clientWidth + 1)
        problems.push(["overflow", el.scrollWidth, el.clientWidth])
      for (const b of el.querySelectorAll(
        ".ob-mvnc-bar button,.ob-mvnc-head button, .ob-mvnc-keyboard > .ob-mvnc-row button",
      )) {
        const r = b.getBoundingClientRect()
        if (!r.width) continue
        if (
          r.width < 43.9 ||
          r.height < 43.9 ||
          r.x < rect.left - 1 ||
          r.right > rect.right + 1 ||
          r.bottom > rect.bottom + 1
        )
          problems.push([b.innerText, r.toJSON()])
      }
      return problems
    })
    assert.deepEqual(result, [])
  }
  try {
    if (mouse) {
      await page.addInitScript(() =>
        localStorage.setItem("ob-screen-touch", "touch"),
      )
      await page.goto(`${base}/choice`)
      await page.locator(".ob-screen-dock").waitFor()
      assert.equal(await stage.count(), 0)
      assert.equal(await button("Touch controls").count(), 0)
      await page.getByRole("button", { name: /^Ajuster/ }).click()
      await button("Taille réelle (1:1)").click()
      await page.setViewportSize({ width: 360, height: 800 })
      await page.reload()
      await page.locator(".ob-screen-dock").waitFor()
      assert.equal(await stage.count(), 0)
      assert.equal(await button("Touch controls").count(), 0)
      assert.equal(
        await page.evaluate(() => localStorage.getItem("ob-screen-fit")),
        "native",
      )
      assert.equal(posts, 0)
      assert.deepEqual(errors, [])
      console.log("Mouse-only viewer passed at desktop and split widths")
      return
    }
    await page.goto(`${base}/stage`)
    await ready()
    assert.equal(await page.evaluate(() => devicePixelRatio), density)
    await layout()
    await point()
    assert.deepEqual(await events(), [])
    await tap("Fit")
    await tap("Take control")
    await driving()
    await layout()
    assert.equal(loads, 1)
    assert.equal(posts, 1)
    if (fixture) assert.equal(sockets, 1)
    await point()
    await nextFrame(page)
    if (fixture) {
      await fixture.target.waitForFunction(() =>
        events.some((e) => e[0] === "pointerup"),
      )
      const first = (await events()).find((e) => e[0] === "pointerdown")
      assert.ok(
        Math.abs(first[2] - 960) <= 1 && Math.abs(first[3] - 600) <= 1,
        JSON.stringify(first),
      )
    } else {
      assert.deepEqual(
        (await events()).map((a) => a[2]),
        [1, 0],
      )
    }
    await tap("Keyboard")
    const input = page.locator(".ob-mvnc-keyboard input")
    assert.ok(await input.evaluate((e) => e === document.activeElement))
    const code =
      "élève_A42éèêëàâçîïôùûüÿœÉÈÀ" +
      Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join("")
    await input.fill(code)
    await input.press("Enter")
    await nextFrame(page)
    assert.equal(
      (await events()).filter((a) => a[0].startsWith?.("key")).length,
      0,
    )
    await tap("Type")
    if (fixture) {
      await fixture.target.waitForFunction(() =>
        document.querySelector("input").value.endsWith("~"),
      )
      assert.equal(await fixture.target.locator("input").inputValue(), code)
      assert.equal((await events()).filter((e) => e[0] === "submit").length, 0)
    } else {
      assert.equal(
        (await events()).filter((a) => a[0] === "key" && a[2]).length,
        code.length,
      )
    }
    await tap("Keys")
    await tap("Enter")
    await tap("Hide keyboard")
    await tap("More")
    await tap("Start drag")
    const box = await surface.boundingBox()
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 30, y + 25, { steps: 6 })
    await page.mouse.up()
    await page.getByRole("button", { name: /^Drop/ }).first().tap()
    await tap("Mode")
    await tap("Scroll")
    await tap("Scroll down")
    await tap("Back to pointer")
    if (fixture) {
      await fixture.target.waitForFunction(() =>
        events.some((e) => e[0] === "wheel" && e[5] > 0),
      )
      assert.equal((await events()).filter((e) => e[0] === "submit").length, 1)
      assert.equal(
        (await events()).filter((e) => e[0] === "keydown" && e[4] === "Enter")
          .length,
        1,
      )
      const clicks = (await events()).filter((e) => e[0].startsWith("pointer"))
      assert.equal(clicks.length, 4)
      assert.ok(clicks.at(-1)[2] > clicks[2][2])
      await tap("More")
      await tap("Right click")
      await fixture.target.waitForFunction(() =>
        events.some((e) => e[0] === "pointerup" && e[1] === 2),
      )
      assert.deepEqual(
        (await events()).filter((e) => e[1] === 2).map((e) => e[0]),
        ["pointerdown", "pointerup"],
      )
    } else
      assert.deepEqual(
        (await events()).slice(-2).map((a) => a[2]),
        [16, 0],
      )
    const before = (await events()).length
    await tap("Mode")
    await tap("Inspect")
    await tap("Fit")
    if (!safari) {
      const cdp = await page.context().newCDPSession(page)
      const { x, y, width, height } = await surface.boundingBox()
      const center = { x: x + width / 2, y: y + height / 2 }
      for (const [type, d] of [
        ["touchStart", 20],
        ["touchMove", 40],
        ["touchMove", 75],
        ["touchEnd", 0],
      ]) {
        const touchPoints = d
          ? [-1, 1].map((sign, i) => ({
              ...center,
              x: center.x + sign * d,
              id: i + 1,
            }))
          : []
        await cdp.send("Input.dispatchTouchEvent", { type, touchPoints })
      }
      await page.locator(".ob-mvnc-map").waitFor()
    }
    for (const [width, height] of [
      [320, 568],
      [568, 320],
      [800, 360],
      [390, 844],
      [844, 390],
      [430, 932],
      [932, 430],
      [768, 1024],
      [360, 800],
    ]) {
      await page.setViewportSize({ width, height })
      await layout()
    }
    assert.equal((await events()).length, before)
    assert.equal(loads, 1)
    if (fixture) {
      assert.equal(sockets, 1)
      for (const scale of [0, 1, 2]) {
        for (const x of [0, 100, 951, 1324, 1919]) {
          for (const y of [0, 63, 648, 828, 1199]) {
            assert.ok(
              await page.evaluate((p) => window.probe(...p), [x, y, scale]),
            )
            const limit = Date.now() + 2000
            for (;;) {
              await page.waitForTimeout(24)
              const [px, py] = fixture.pointer()
              if (Math.abs(px - x) <= 1 && Math.abs(py - y) <= 1) break
              assert.ok(
                Date.now() < limit,
                `Grid ${scale} expected ${x},${y} got ${px},${py}`,
              )
            }
          }
        }
      }
    }
    await tap("Release")
    await button("Take control").waitFor()
    assert.equal(returns, 1)
    assert.equal(held, false)
    if (!fixture) {
      await page.goto(`${base}/card`)
      await tap("Take control")
      await driving()
      await tap("Close")
      assert.equal(held, true)
      await tap("Resume control")
      await ready()
      await tap("Resume control")
      await driving()
      await tap("Release")
      await tap("Done and tell agent")
      await page.waitForFunction(
        () =>
          document.querySelector("[data-receipt]")?.textContent === "notified",
      )
      await page.goto(`${base}/choice`)
      await ready()
      assert.equal(
        await page.evaluate(() => localStorage.getItem("ob-screen-touch")),
        null,
      )
      await page.setViewportSize({ width: 932, height: 430 })
      await page.reload()
      await ready()
      await page.setViewportSize({ width: 360, height: 800 })
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "200%"
      })
      await layout()
      assert.equal(posts, 2)
      assert.equal(returns, 2)
      await page.goto(`${base}/attention`)
      await driving()
      await tap("Close")
      await page.getByText("returned", { exact: true }).waitFor()
      assert.equal(returns, 3)
      assert.equal(posts, 3)
      await page.goto(`${base}/stage?fr`)
      await ready()
      await tap("Prendre le contrôle")
      await driving()
      await layout()
      await tap("Rendre la main")
      await button("Prendre le contrôle").waitFor()
      await page.goto(`${base}/choice`)
      await ready()
      await tap("Take control")
      await driving()
      await tap("More")
      assert.equal(await button("Classic viewer").count(), 0)
      await tap("Close")
      await tap("Release")
      await button("Take control").waitFor()
      await tap("More")
      await tap("Classic viewer")
      await button("Touch controls").waitFor()
      assert.equal(
        await page.evaluate(() => localStorage.getItem("ob-screen-touch")),
        "classic",
      )
      await page.reload()
      await button("Touch controls").waitFor()
      assert.equal(await stage.count(), 0)
      await page.goto(`${base}/attention`)
      await page.getByText("Classic attention", { exact: true }).waitFor()
      await page.goto(`${base}/choice`)
      await tap("Touch controls")
      await ready()
      assert.equal(
        await page.evaluate(() => localStorage.getItem("ob-screen-touch")),
        "touch",
      )
      await page.reload()
      await ready()
      assert.equal(posts, 5)
      assert.equal(returns, 5)
      await page.goto(`${base}/classic`)
      await page.locator(".ob-screen-dock").waitFor()
      assert.equal(await stage.count(), 0)
    }
    assert.deepEqual(errors, [])
    console.log(
      safari ? "WebKit" : "Chromium",
      real ? "real RFB and X11" : "instrumented RFB",
      "passed",
      { density, posts, returns, sockets },
    )
  } catch (error) {
    console.error("Viewer state:", await page.locator("body").innerText(), {
      held,
      loads,
      posts,
      returns,
      sockets,
    })
    if (fixture)
      console.error("Synthetic receiver events", (await events()).slice(-12))
    throw error
  } finally {
    await page.close()
  }
}
async function main() {
  let fixture, browser
  try {
    execFileSync("bun", [
      "build",
      "apps/web/src/mobile-vnc/browser.test-entry.tsx",
      "--outdir",
      dir,
      "--target",
      "browser",
      "--production",
      "--entry-naming",
      "viewer.[ext]",
    ])
    if (real)
      fixture = await require("./mobile-vnc-fixture.cjs")(
        dir,
        chromium,
        executablePath,
      )
    browser = safari
      ? await webkit.launch({
          executablePath: process.env.WEBKIT_EXECUTABLE_PATH,
        })
      : await chromium.launch({ executablePath })
    await check(browser, fixture)
    if (!fixture && process.argv.includes("--densities")) {
      await check(browser, fixture, 1, true)
      for (const density of [1, 3]) await check(browser, fixture, density)
    }
  } finally {
    await browser?.close()
    await fixture?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
