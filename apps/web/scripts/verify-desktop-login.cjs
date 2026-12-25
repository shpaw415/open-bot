// Local browser check with the pinned noVNC client, disposable X11 display
// and an offline input target. No live website, user profile or account.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const { chromium } = require("playwright-core")
const fixture = require("../../../scripts/mobile-vnc-fixture.cjs")
const executablePath =
  process.env.CHROMIUM_EXECUTABLE_PATH || "/usr/bin/google-chrome"
const base = "https://viewer.test"
const wire = "desktop/view/websockify?token=ses_test&login=q1"

async function check(dir, browser, desktop, phone) {
  const page = await browser.newPage({
    viewport: phone
      ? { width: 360, height: 760 }
      : { width: 1240, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  })
  page.setDefaultTimeout(15000)
  let sockets = 0
  let state = "ready"
  const errors = []
  const actions = []
  page.on("pageerror", (error) => errors.push(error.name))
  await page.routeWebSocket("**/*", (socket) => {
    if (socket.url() !== `wss://viewer.test/${wire}`) {
      errors.push("unexpected viewer socket")
      return socket.close()
    }
    sockets++
    desktop.connect(socket)
  })
  // Expose the Playwright socket adapter the same way a native socket is
  // exposed to noVNC's websock.js (see verify-mobile-vnc.cjs).
  await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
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
    const request = route.request()
    const url = new URL(request.url())
    const key = url.pathname
    if (url.origin !== base) return route.abort()
    if (key.startsWith("/desktop/view/")) {
      const file = key.slice(14)
      if (file === "package.json")
        return route.fulfill({ json: { version: "fixture" } })
      const location = path.resolve(desktop.assets, file)
      if (
        !location.startsWith(desktop.assets + path.sep) ||
        !fs.existsSync(location) ||
        !fs.statSync(location).isFile()
      )
        return route.fulfill({ status: 404 })
      return route.fulfill({ path: location })
    }
    if (key === "/api/questions/q1/website") {
      const { action } = request.postDataJSON()
      actions.push(action)
      if (
        request.headers()["x-open-bot-desktop-login"] !== "1" ||
        Object.keys(request.postDataJSON()).length !== 1
      )
        errors.push("unexpected owner request")
      if (action === "open") state = "desktop"
      if (action === "finish") {
        if (actions.filter((x) => x === "finish").length === 1)
          return route.fulfill({
            json: { state, path: wire, reason: "stillSigningIn" },
          })
        state = "completed"
        if (phone) return route.abort("failed")
      }
      return route.fulfill({ json: { state, path: wire } })
    }
    if (key.startsWith("/api/")) errors.push("unexpected endpoint")
    if (key === "/owner.js" || key === "/owner.css")
      return route.fulfill({ path: path.join(dir, key) })
    return route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/owner.css"><div id="root"></div><script src="/owner.js"></script>',
    })
  })
  try {
    await page.goto(base + (phone ? "/fr" : "/en"))
    await page
      .getByText(phone ? "Ouvrir Google dans Chrome" : "Open Google in Chrome")
      .first()
      .click()
    const dialog = page.locator("dialog[open]")
    const finish = dialog.getByRole("button", {
      name: phone ? /Rendre la main/ : /Return control/,
    })
    await dialog.locator("iframe:not([inert])").waitFor()
    const frame = page.frameLocator("dialog iframe")
    const canvas = frame.locator("#noVNC_container canvas")
    assert.equal(await page.locator("iframe").count(), 1)
    assert.equal(
      await page.locator("input, textarea, [contenteditable=true]").count(),
      0,
    )
    assert.equal(
      await frame.locator("#noVNC_control_bar_anchor").isVisible(),
      false,
    )
    assert.ok(
      await canvas.evaluate(
        () =>
          !window.UI.rfb.viewOnly &&
          !window.UI.rfb._listeners
            .get("clipboard")
            .has(window.UI.clipboardReceive),
      ),
    )
    // Confirm the disposable Chrome window has painted in the frame.
    await page
      .frames()
      .find((f) => f.url().includes("/desktop/view/vnc.html"))
      .waitForFunction(
        () =>
          document
            .querySelector("#noVNC_container canvas")
            ?.getContext("2d")
            ?.getImageData(960, 600, 1, 1).data[0] === 255,
      )
    const target = desktop.target.locator("input")
    await target.fill("")
    if (phone) {
      await dialog.getByText("Agrandir").tap()
      await dialog.getByText("Déplacer").tap()
      await dialog.getByText("Interagir").tap()
      await canvas.tap()
      await dialog.getByText("Clavier").tap()
      assert.ok(
        await frame
          .locator("#noVNC_keyboardinput")
          .evaluate((el) => el === document.activeElement),
      )
    } else await canvas.click()
    await page.keyboard.type("fixture")
    await desktop.target.waitForFunction(
      () => document.querySelector("input").value === "fixture",
    )
    await page.keyboard.press("Escape")
    assert.ok(await finish.evaluate((el) => el === document.activeElement))
    await finish.click()
    await dialog.getByRole("alert").waitFor()
    await dialog.locator("iframe:not([inert])").waitFor()
    await finish.click()
    if (phone) await page.getByText("Vérifier l’état").first().click()
    await page.getByText("Done").waitFor()
    assert.equal(sockets, 2)
    assert.deepEqual(actions, [
      "status",
      "open",
      "finish",
      "finish",
      ...(phone ? ["status"] : []),
    ])
    assert.deepEqual(errors, [])
    console.log(phone ? "French touch" : "English desktop", "passed", {
      sockets,
      actions,
    })
  } catch (error) {
    console.error(await page.locator("body").innerText(), {
      sockets,
      actions,
      errors,
    })
    throw error
  } finally {
    await page.close()
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(__dirname, ".desktop-login-"))
  let desktop, browser
  try {
    const entry = path.join(dir, "owner.tsx")
    fs.writeFileSync(
      entry,
      `
import { createRoot } from "react-dom/client"
import { useState } from "react"
import "../../src/app.css"
import { DesktopWebsiteLogin } from "../../src/DesktopWebsiteLogin"
const item = { id:"q1", threadId:"ses_test", label:"Review account", expiresAt:Date.now()+900000,
  spec: {signIn:{desktop:"Google", chrome:true, origin:"https://accounts.google.com"}} }
function App() {
  const [done,setDone] = useState(false)
  const card = <DesktopWebsiteLogin item={item} en={location.pathname==="/en"} answered={()=>setDone(true)} />
  return done ? <p>Done</p> : <>{card}{card}</>
}
createRoot(document.querySelector("#root")).render(<App/>)
`,
    )
    execFileSync("bun", [
      "build",
      entry,
      "--outdir",
      dir,
      "--target",
      "browser",
      "--production",
    ])
    desktop = await fixture(dir, chromium, executablePath)
    browser = await chromium.launch({ executablePath })
    for (const phone of [false, true]) await check(dir, browser, desktop, phone)
  } finally {
    await browser?.close()
    await desktop?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
