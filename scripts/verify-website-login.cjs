// Run with Playwright on NODE_PATH. All pages and account data are local fixtures.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const { chromium } = require("playwright")
const dir = fs.mkdtempSync(path.resolve("apps/web/.website-login-"))
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }))
const entry = path.join(dir, "wizard.tsx")
fs.writeFileSync(
  entry,
  `
import { createRoot } from "react-dom/client"
import { useState } from "react"
import "../src/app.css"
import { WebsiteLogin, WebsiteAccess } from "../src/WebsiteLogin"
import { AccessibleDialog } from "../src/AccessibleDialog"
const item={id:window.testID||"q1",label:"Review the account",spec:{signIn:{origin:window.service||(window.testID?"https://business.example.org":"https://shop.example.org")}},expiresAt:Date.now()+900000}
function App(){
  const [complete,setComplete]=useState(false)
  const [center,setCenter]=useState(false)
  const card=<WebsiteLogin en={!window.french} item={item} answered={()=>setComplete(true)}/>
  return <><WebsiteAccess thread="ses_a" en/>
    {!complete && card}
    <button onClick={()=>setCenter(true)}>Requests</button>
    <AccessibleDialog uiProtected open={center} onClose={()=>setCenter(false)} aria-label="Center">{!complete && card}</AccessibleDialog>
  </>
}
createRoot(document.getElementById("root")).render(<App/>)
`,
)
execFileSync("bun", [
  "build",
  entry,
  "--outdir",
  dir,
  "--production",
  "--minify",
  "--target",
  "browser",
])
;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    headless: process.env.TEST_WEBSITE_HEADED !== "1",
  })
  try {
    if (process.argv[2] === "--integration") {
      const [, , , base, id, language] = process.argv
      assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/)
      const fr = language === "fr"
      const page = await browser.newPage({
        viewport: { width: Number(process.argv[6]), height: 740 },
      })
      page.setDefaultTimeout(15000)
      await page
        .context()
        .addCookies([{ url: base, name: "ob_session", value: "phone" }])
      await page.addInitScript(
        ([id, fr, service]) => {
          window.service = service
          window.testID = id
          window.french = fr
        },
        [id, fr, process.argv[9]],
      )
      await page.route(base + "/", (r) =>
        r.fulfill({
          contentType: "text/html",
          body: "<meta charset=utf-8><link rel=stylesheet href=/wizard.css><div id=root></div><script src=/wizard.js></script>",
        }),
      )
      for (const file of ["wizard.js", "wizard.css"])
        await page.route(base + "/" + file, (r) =>
          r.fulfill({ path: path.join(dir, file) }),
        )
      if (process.argv[7] === "private") {
        const errors = []
        const posted = []
        page.on("request", (request) => {
          if (new URL(request.url()).pathname.endsWith("/website")) {
            const body = request.postDataJSON()
            if (
              Object.keys(body).some((k) =>
                ["username", "password", "code"].includes(k),
              )
            )
              errors.push("dashboard credentials")
            posted.push(body.action)
          }
        })
        page.on("pageerror", (error) => errors.push(error.name))
        const action = (name) =>
          page.locator('[data-private-action="' + name + '"]:visible').first()
        const field = (name) =>
          page.locator('[data-private-control="' + name + '"]:visible').first()
        const enter = async (name, value) => {
          await field(name).click()
          await page
            .locator('[data-private-control="' + name + '"][aria-pressed=true]')
            .first()
            .waitFor()
          await page.keyboard.type(value)
        }
        const fill = async (password) => {
          assert.equal(
            await page
              .locator("form input, input[type=password], input[name=username]")
              .count(),
            0,
          )
          await enter("username", "owner")
          await enter("password", password)
        }
        // Use a real loopback document for local-network access checks on
        // the viewer socket. Only the test UI bundle is fulfilled locally.
        const mount = async () =>
          page.setContent(
            '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/wizard.css"></head><body><div id="root"></div><script src="/wizard.js"></script></body></html>',
          )
        await page.goto(base + "/api/health")
        await mount()
        const split = process.argv[8] === "saved-split"
        const corrected = process.argv[8] === "corrected"
        if (split) await action("open").click()
        else if (corrected) {
          // A local omission must name and focus the missing field, keep
          // the draft in the remote editor and leave both real tries intact.
          await enter("username", "owner")
          await action("commit").click()
          await page.getByText(/Entrez votre mot de passe/).waitFor()
          assert.equal(await page.getByText(/reste un essai/i).count(), 0)
          await page
            .locator('[data-private-control="password"][aria-pressed=true]')
            .waitFor()
          await enter("password", "wrong")
          await action("commit").click()
        } else {
          await fill("wrong")
          await action("commit").click()
        }
        await page.getByText(fr ? /reste un essai/i : /one try left/i).waitFor()
        await page.reload()
        await mount()
        await action("correct").click()
        if (split) {
          await enter("username", "owner")
          await action("commit").click()
          await enter("password", "wrong")
        } else await fill(corrected ? "right" : "wrong")
        await action("commit").click()
        if (!corrected) {
          await page
            .getByText(
              fr ? /a refusé ce mot de passe/i : /didn’t accept that password/i,
            )
            .first()
            .waitFor()
          assert.equal(await action("correct").count(), 0)
          assert.equal(await action("commit").count(), 0)
          await action("manual").click()
          await page
            .locator("dialog[open] [data-private-viewer=manual]")
            .waitFor()
          assert.equal(
            await page
              .locator("input, textarea, [contenteditable=true]")
              .count(),
            0,
          )
          if (split) {
            await enter("username", "owner")
            await field("button").click()
            await enter("password", "right")
          } else await fill("right")
          await field("button").click()
          await field("password").waitFor({ state: "hidden" })
          await action("finish").click()
        }
        await page.getByText("Private Owner", { exact: true }).waitFor()
        const saving = page.locator("input[type=checkbox]")
        assert.equal(await saving.count(), corrected ? 1 : 0)
        if (corrected) assert.equal(await saving.isChecked(), false)
        await action("share").click()
        await page.locator(".ob-web-login").waitFor({ state: "detached" })
        assert.equal(
          posted.filter((a) => a === "commit").length,
          corrected ? 3 : 2,
        )
        assert.equal(
          posted.filter((a) => a === "finish").length,
          corrected ? 0 : 1,
        )
        assert.deepEqual(errors, [])
        return
      }
      await page.goto(base)
      await page
        .getByText("https://vault.example.org", { exact: true })
        .waitFor()
      const submit = async (name, value) => {
        const field = page.locator("form input[name=" + name + "]")
        await field.fill(value)
        assert.equal(await page.locator("form input").count(), 1)
        await page.locator("form button[type=submit]").click()
      }
      await submit("username", "owner")
      await page
        .getByRole("button", {
          name: fr ? "Modifier l’identifiant" : "Change email or phone",
        })
        .waitFor()
      await page.reload()
      await submit("password", "fixture")
      await submit("code", "123456")
      await page
        .getByRole("button", {
          name: fr
            ? "Confirmer ce compte et autoriser l’agent"
            : "Confirm account and grant access",
        })
        .click()
      await page.locator(".ob-web-login").waitFor({ state: "detached" })
      return
    }
    for (const width of [360, 1120]) {
      const page = await browser.newPage({ viewport: { width, height: 740 } })
      const errors = [],
        calls = []
      page.on("pageerror", (e) => errors.push(e.message))
      page.setDefaultTimeout(5500)
      const image = await page.evaluate(() => {
        const c = document.createElement("canvas")
        c.width = 960
        c.height = 720
        return c.toDataURL("image/jpeg").split(",")[1]
      })
      let fields = "username"
      let saved = false
      let active = false,
        phase = "ready"
      await page.route("**/*", async (route) => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.origin !== "https://wizard.test") return route.abort()
        if (url.pathname === "/")
          return route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/wizard.css"><div id="root"></div><script src="/wizard.js"></script>',
          })
        if (["/wizard.css", "/wizard.js"].includes(url.pathname))
          return route.fulfill({ path: dir + url.pathname })
        if (!req.postData()) return route.abort()
        const body = req.postDataJSON()
        calls.push(body)
        const { action } = body
        if (action === "active")
          return route.fulfill({
            json: {
              state: "ok",
              sessions: active
                ? [
                    {
                      id: "q1",
                      expires: Date.now() + 600000,
                      origin: "https://shop.example.org",
                      resumed: true,
                    },
                  ]
                : [],
            },
          })
        if (action === "stop") active = false
        if (action === "share") active = true
        if (action === "observe") await new Promise((r) => setTimeout(r, 150))
        phase =
          {
            open: "username",

            username: "password",
            login:
              fields === "username"
                ? "code"
                : phase === "ready"
                  ? "rejected"
                  : "review",
            code: "checking",
            observe: "review",
            inspect: "inspect",
            click: "review",
            share: "shared",
            stop: "stopped",
            cancel: "cancelled",
          }[action] ?? phase
        // The server processed the password but the phone lost its response.
        if (fields === "username" && width === 360 && action === "login")
          return route.abort()
        return route.fulfill({
          json: {
            state: phase,
            revision: String(calls.length),
            saved,
            fields,
            hint: saved ? "a••••" : undefined,
            siteError:
              phase === "rejected"
                ? "Incorrect password. <b>Please try again.</b>"
                : undefined,
            submitted: ["code", "checking", "inspect", "review"].includes(
              phase,
            ),
            canSave: phase === "review",
            loginPath: "/login",
            image: ["inspect", "review"].includes(phase) ? image : undefined,
          },
        })
      })
      await page.goto("https://wizard.test/")
      const button = (name, where = page) =>
        where.getByRole("button", { name, exact: true })
      await button("Cancel request").waitFor()
      await page
        .getByText("No saved login for this site.")
        .waitFor({ timeout: 2000 })
      assert.equal(await page.locator("input[name=username]").count(), 1)
      assert.equal(await page.locator("input[name=password]").count(), 0)
      assert.ok(!calls.some((c) => c.action === "open" || c.action === "login"))
      await page.locator("input[name=username]").fill("owner")
      assert.equal(await page.locator("input").count(), 1)
      await button("Continue").click()
      await page.locator("input[name=password]").fill("fixture")
      assert.equal(await page.locator("input").count(), 1)
      await button("Sign in").click()
      await page.locator("input[name=code]").fill("123456")
      await button("Verify code").click()
      await button("Requests").click()
      const center = page.getByRole("dialog", { name: "Center" })
      await button("Check profile privately", center).click()
      const dialog = page.locator("dialog[open]")
      await dialog.waitFor()
      await button("Zoom", dialog).click()
      assert.ok(
        await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      )
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
      assert.ok(await center.isVisible())
      await button("Open private view", center).click()
      // The dialog focuses Back on open. Target both keys at the private page.
      const site = dialog.locator(".ob-web-image")
      await site.press("ArrowRight")
      await site.locator("i").waitFor()
      await site.press("Enter")
      await button("Confirm account and grant access", center).waitFor()
      await dialog.waitFor({ state: "hidden" })
      assert.equal(active, false)
      await page.keyboard.press("Escape")
      await center.waitFor({ state: "hidden" })
      assert.equal(await page.locator("input[name=save]").isChecked(), false)
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      )
      await button("Confirm account and grant access").click()
      await button("Stop access").waitFor()
      await page.reload()
      await button("Stop access").click()
      await button("Stop access").waitFor({ state: "hidden" })
      assert.equal(active, false)
      for (const action of [
        "username",
        "login",
        "code",
        "observe",
        "click",
        "share",
        "stop",
      ])
        assert.equal(calls.filter((c) => c.action === action).length, 1, action)
      phase = "ready"
      fields = "credentials"
      saved = width === 1120
      await page.reload()
      if (saved) await button("Use another account").click()
      await page.locator("input[name=username]").fill("first-user")
      await page.locator("input[name=password]").fill("fixture")
      await button("Sign in privately").click()
      await button("Try again").waitFor()
      await button("Try again").waitFor()
      await page.getByText("/login", { exact: true }).waitFor()

      if (saved) {
        await button("Back to saved account").click()
        await button("Sign in with saved account").waitFor()
        await button("Use another account").click()
        await button("Try again").waitFor()
        assert.equal(calls.filter((c) => c.action === "open").length, 0)
      }
      const alert = page.getByRole("alert")
      assert.match(
        await alert.innerText(),
        /Incorrect password\. <b>Please try again\.<\/b>/,
      )
      assert.equal(await alert.locator("b").count(), 0)
      assert.equal(await page.locator("input[name=password]").inputValue(), "")
      assert.equal(await button("Confirm account and grant access").count(), 0)
      assert.equal(
        calls.filter((c) => c.action === "login" && !!c.username).length,
        1,
      )
      await page.locator("input[name=username]").fill("first-user")
      await page.locator("input[name=password]").fill("corrected")
      await button("Try again").click()
      await page.getByText("Signed in. Is this the right account?").waitFor()
      await button("Confirm account and grant access").waitFor()
      assert.equal(await alert.count(), 0)
      assert.equal(active, false)
      assert.equal(await page.locator("input[name=save]").isChecked(), false)
      const direct = calls.filter((c) => c.action === "login" && !!c.username)
      assert.equal(direct.length, 2)
      assert.equal(direct[1].password, "corrected")
      assert.equal(direct[0].username, "first-user")
      assert.equal(direct[0].password, "fixture")
      assert.ok(!direct[0].saved)
      await button("Cancel request").click()
      assert.equal(calls.filter((c) => c.action === "cancel").length, 1)
      assert.equal(active, false)
      assert.deepEqual(errors, [])
      await page.close()
      console.log("Private Chrome wizard passed at " + width + "px")
    }
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
