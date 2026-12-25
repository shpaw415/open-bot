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

async function check(dir, browser, desktop, phone, success) {
  const { WebsiteViewer, websiteViewerSocket } = require(
    path.join(dir, "viewer.cjs"),
  )
  const page = await browser.newPage({
    viewport: phone
      ? { width: 360, height: 760 }
      : { width: 1240, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  })
  page.setDefaultTimeout(15000)
  let sockets = 0
  // Exercise the real ticket and acknowledged-frame protocol against local
  // pixels. The simulated provider never reads a real profile or account.
  const db = {}
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 480
    canvas.height = 216
    return canvas.toDataURL("image/jpeg").split(",")[1]
  })
  let step = { state: "ready" }
  let viewer
  const guided = (stage, attemptsUsed = 0) => ({
    state: "guided",
    stage,
    attemptsUsed,
    revision: stage + attemptsUsed,
    identifier: "email_or_phone",
  })
  const errors = []
  const actions = []
  const discarded = []
  page.on("pageerror", (error) => errors.push(error.name))
  await page.routeWebSocket("**/*", (socket) => {
    if (socket.url() === "wss://viewer.test/api/questions/website-viewer") {
      const server = websiteViewerSocket(db, "owner", "session")
      socket.onMessage((payload) => server.message(payload))
      socket.onClose(() => server.close())
      server.open({
        send(payload) {
          socket.send(payload)
          return 1
        },
        getBufferedAmount: () => 0,
        close: (code) => socket.close({ code }),
      })
      return
    }
    if (
      socket.url() !== `wss://viewer.test/${wire}` ||
      step.state !== "desktop" ||
      step.attemptsUsed !== 2
    ) {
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
      const body = request.postDataJSON()
      const { action, revision } = body
      actions.push(action)
      const fields =
        action === "attach"
          ? ["action", "en", "revision"]
          : action === "commit"
            ? ["action", "epoch", "revision", "sequence"]
            : action === "retry" || action === "refresh" || action === "finish"
              ? ["action", "revision"]
              : ["action"]
      if (
        request.headers()["x-open-bot-desktop-login"] !== "1" ||
        request.headers()["x-open-bot-website-viewer"] !== "1" ||
        Object.keys(body).sort().join() !== fields.join() ||
        (fields.includes("revision") && revision !== step.revision)
      )
        errors.push("unexpected owner request")
      if (action === "open") step = guided("username")
      if (action === "attach") {
        const { stage } = step
        if (step.state !== "guided" || body.en !== !phone)
          errors.push("unexpected attach")
        const label = {
          username: "Email or phone",
          password: "Password",
          code: "Verification code",
        }[stage]
        viewer = new WebsiteViewer({
          db,
          owner: "owner",
          session: "session",
          stage,
          en: body.en,
          readOnly: false,
          current: () => step.revision === revision,
          blocked: () => errors.push("viewer blocked"),
          disconnected() {},
          chrome: {
            async run(command) {
              if (command.manual) errors.push("unexpected manual viewer")
              if (command.action === "discardEditor") discarded.push(stage)
              return {
                image,
                generation: revision,
                controls: [
                  {
                    id: stage,
                    role: stage,
                    label,
                    focused: true,
                    x: 40,
                    y: 40,
                    width: 400,
                    height: 80,
                  },
                ],
              }
            },
          },
        })
        return route.fulfill({
          json: { state: "ticket", ticket: viewer.ticket },
        })
      }
      if (action === "commit") {
        if (
          body.sequence !== 1 ||
          viewer.take(body.epoch, body.sequence) !== step.revision
        )
          errors.push("invalid viewer receipt")
        if (success) {
          step =
            step.stage === "username"
              ? guided("password")
              : step.stage === "password"
                ? { state: "checking", reason: "device" }
                : {
                    state: "review",
                    revision: "account",
                    image,
                    attemptsUsed: 0,
                  }
        } else {
          step =
            step.attemptsUsed === 0
              ? {
                  state: "rejected",
                  reason: "identifier",
                  revision: "rejected",
                  attemptsUsed: 1,
                }
              : {
                  state: "desktop",
                  revision: "fallback",
                  reason: "identifier",
                  attemptsUsed: 2,
                  path: wire,
                }
        }
      }
      if (action === "status" && step.state === "checking")
        step = guided("code")
      if (action === "retry") {
        if (step.state !== "rejected") errors.push("unexpected retry")
        step = guided("username", 1)
      }
      if (action === "refresh") {
        if (step.state !== "review") errors.push("unexpected refresh")
        step = { ...step, revision: "account-refresh" }
      }
      if (action === "finish") {
        if (
          step.state === "desktop" &&
          actions.filter((x) => x === "finish").length === 1
        ) {
          step = {
            ...step,
            revision: "fallback-refresh",
            reason: "stillSigningIn",
          }
          return route.fulfill({ json: step })
        }
        if (step.state !== (success ? "review" : "desktop"))
          errors.push("unexpected handback")
        step = { state: "completed" }
        if (phone && !success) return route.abort("failed")
      }
      return route.fulfill({ json: step })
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
    const site = phone ? "Google" : "Amazon Canada"
    const card = page.locator("article").first()
    const dialog = page.locator("dialog.ob-connect-dialog[open]")
    const button = (scope, en, fr) =>
      scope.getByRole("button", { name: phone ? fr : en, exact: true })
    const activate = (target) => (phone ? target.tap() : target.click())
    const choose = (en, fr) => activate(button(dialog, en, fr))
    const forbidden = page.locator(
      "input, textarea, [contenteditable=true], " +
        ":is(.ob-private-viewer, [data-private-control], [data-private-action], " +
        "canvas, img.ob-private-account, iframe):not(dialog.ob-connect-dialog[open] *)",
    )
    const launch = async (en, fr) => {
      const trigger = button(card, en, fr)
      await trigger.waitFor()
      assert.equal(await page.locator("dialog[open]").count(), 0)
      assert.equal(await forbidden.count(), 0)
      assert.ok(
        await card.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      )
      await activate(trigger)
      return dialog.elementHandle()
    }
    let current = await launch(`Connect to ${site}`, `Se connecter à ${site}`)
    const checkDialog = async () => {
      // Chat and Request Center both render the question. Neither copy may
      // mount a second viewer, even if the other card is hidden.
      assert.equal(await page.locator("dialog[open]").count(), 1)
      assert.equal(await forbidden.count(), 0)
      assert.ok(
        await dialog.evaluate(
          (el, original) => el === original && el.matches(":modal"),
          current,
        ),
      )
      assert.ok(
        await dialog.evaluate((el) => {
          const rect = el.getBoundingClientRect()
          return (
            el.scrollWidth <= el.clientWidth + 1 &&
            rect.left >= -1 &&
            rect.right <= window.innerWidth + 1 &&
            rect.top >= -1 &&
            rect.bottom <= window.innerHeight + 1
          )
        }),
        "The connection dialog must fit within the viewport",
      )
    }
    const enter = async (stage) => {
      const field = dialog.locator(`[data-private-control=${stage}]`)
      await field.waitFor()
      await checkDialog()
      assert.equal(await page.locator("iframe").count(), 0)
      assert.equal(sockets, 0)
      await activate(field)
      if (phone) {
        await dialog
          .locator(".ob-private-keys")
          .getByText("a", { exact: true })
          .tap()
        await checkDialog()
      } else await page.keyboard.type("a")
      await activate(dialog.locator("[data-private-action=commit]"))
      await field.waitFor({ state: "detached" })
    }
    await enter("username")
    if (success) {
      // Closing releases the current viewer. Resume must check the existing
      // request and reattach at the password without resubmitting the name.
      await dialog.locator("[data-private-control=password]").waitFor()
      await checkDialog()
      if (phone) await choose("Close", "Fermer")
      else {
        await page.keyboard.press("Escape")
        await button(card, "Resume sign-in", "Reprendre la connexion")
          .and(page.locator(":focus"))
          .waitFor()
      }
      current = await launch("Resume sign-in", "Reprendre la connexion")
      await enter("password")
      assert.deepEqual(discarded, ["password"])
      await dialog
        .getByText(phone ? /Confirmez la connexion/ : /sign-in on your device/)
        .waitFor()
      await checkDialog()
      await enter("code")
      await dialog.locator("img.ob-private-account").waitFor()
      await checkDialog()
      assert.equal(await page.locator("iframe, input, canvas").count(), 0)
      assert.equal(actions.includes("finish"), false)
      assert.ok(
        await dialog
          .locator("h3")
          .evaluate((el) => el === document.activeElement),
      )
      await choose("Refresh", "Actualiser")
      await choose("Zoom in", "Agrandir")
      await choose("Fit", "Ajuster")
      await checkDialog()
      await choose("Use this account", "Utiliser ce compte")
      await page.getByText("Done").waitFor()
      assert.equal(await page.locator("dialog[open]").count(), 0)
      assert.equal(sockets, 0)
      assert.deepEqual(actions, [
        "status",
        "open",
        "attach",
        "commit",
        "attach",
        "status",
        "attach",
        "commit",
        "status",
        "attach",
        "commit",
        "refresh",
        "finish",
      ])
      assert.deepEqual(errors, [])
      console.log(
        phone ? "French touch" : "English desktop",
        "guided sign-in passed",
      )
      return
    }
    const retry = button(dialog, "Try again", "Réessayer")
    const fallback = button(
      dialog,
      `Continue on ${site}`,
      `Continuer sur ${site}`,
    )
    await dialog.getByText(phone ? /reste un essai/ : /one try left/).waitFor()
    await checkDialog()
    assert.equal(await fallback.count(), 0)
    assert.equal(await page.locator("iframe, canvas").count(), 0)
    assert.equal(sockets, 0)
    await activate(retry)
    await enter("username")
    await dialog
      .getByText(
        phone ? /deux essais ont échoué/ : /Both sign-in attempts failed/,
      )
      .waitFor()
    await fallback.waitFor()
    await checkDialog()
    assert.equal(await retry.count(), 0)
    assert.equal(await page.locator("iframe, canvas").count(), 0)
    assert.equal(sockets, 0)
    await activate(fallback)
    const finish = button(dialog, "I’m signed in", "Je suis connecté")
    await dialog.locator("iframe:not([inert])").waitFor()
    await checkDialog()
    assert.equal(
      await dialog.locator(".ob-desktop-login-escape").isVisible(),
      !phone,
    )
    const frame = dialog.frameLocator("iframe")
    const canvas = frame.locator("#noVNC_container canvas")
    assert.equal(await page.locator("iframe").count(), 1)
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
    await activate(finish)
    await dialog.getByRole("alert").waitFor()
    await dialog.locator("iframe:not([inert])").waitFor()
    await checkDialog()
    await activate(finish)
    if (phone) await choose("Check again", "Vérifier à nouveau")
    await page.getByText("Done").waitFor()
    assert.equal(await page.locator("dialog[open]").count(), 0)
    assert.equal(sockets, 2)
    assert.deepEqual(actions, [
      "status",
      "open",
      "attach",
      "commit",
      "retry",
      "attach",
      "commit",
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
    viewer?.close()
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
const en = location.pathname === "/en"
const item = { id:"q1", threadId:"ses_test", label:"Review account", expiresAt:Date.now()+900000,
  spec: {signIn:{chrome:true, ...(en
    ? {desktop:"Amazon Canada", origin:"https://www.amazon.ca"}
    : {desktop:"Google", origin:"https://accounts.google.com"})}} }
function App() {
  const [done,setDone] = useState(false)
  const card = <DesktopWebsiteLogin item={item} en={en} answered={()=>setDone(true)} />
  return done ? <p>Done</p> : <>{card}<div hidden>{card}</div></>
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
    execFileSync("bun", [
      "build",
      path.resolve(__dirname, "../../control/src/website-viewer.ts"),
      "--target=node",
      "--format=cjs",
      "--outfile",
      path.join(dir, "viewer.cjs"),
    ])
    desktop = await fixture(dir, chromium, executablePath)
    browser = await chromium.launch({ executablePath })
    for (const phone of [false, true]) {
      await check(dir, browser, desktop, phone, true)
      await check(dir, browser, desktop, phone, false)
    }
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
