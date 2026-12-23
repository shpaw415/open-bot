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
const item={id:"q1",label:"Review the account",spec:{signIn:{origin:"https://shop.example.org"}},expiresAt:Date.now()+900000}
function App(){
  const [complete,setComplete]=useState(false)
  const [center,setCenter]=useState(false)
  const card=<WebsiteLogin en item={item} answered={()=>setComplete(true)}/>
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
  })
  try {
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
            start: phase === "ready" ? "rejected" : "review",
            username: "password",
            login: "code",
            code: "checking",
            observe: "review",
            inspect: "inspect",
            click: "review",
            share: "shared",
            stop: "stopped",
            cancel: "cancelled",
          }[action] ?? phase
        // The server processed the password but the phone lost its response.
        if (width === 360 && action === "login") return route.abort()
        return route.fulfill({
          json: {
            state: phase,
            revision: String(calls.length),
            saved,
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
      assert.equal(await page.locator("input[name=password]").count(), 1)
      assert.ok(!calls.some((c) => c.action === "open" || c.action === "start"))
      await button("Check the sign-in page first").click()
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
        "open",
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
      saved = width === 1120
      await page.reload()
      if (saved) await button("Use another account").click()
      await page.locator("input[name=username]").fill("first-user")
      await page.locator("input[name=password]").fill("fixture")
      await button("Sign in privately").click()
      await button("Try again").waitFor()
      await page.getByText("Step 1/3").waitFor()
      await page.getByText("/login", { exact: true }).waitFor()
      await button("Check the sign-in page first").waitFor()
      if (saved) {
        await button("Back to saved account").click()
        await button("Sign in with saved account").waitFor()
        await button("Use another account").click()
        await button("Try again").waitFor()
        assert.equal(calls.filter((c) => c.action === "open").length, 1)
      }
      const alert = page.getByRole("alert")
      assert.match(
        await alert.innerText(),
        /Incorrect password\. <b>Please try again\.<\/b>/,
      )
      assert.equal(await alert.locator("b").count(), 0)
      assert.equal(await page.locator("input[name=password]").inputValue(), "")
      assert.equal(await button("Confirm account and grant access").count(), 0)
      assert.equal(calls.filter((c) => c.action === "start").length, 1)
      await page.locator("input[name=username]").fill("first-user")
      await page.locator("input[name=password]").fill("corrected")
      await button("Try again").click()
      await page.getByText("Signed in. Is this the right account?").waitFor()
      await button("Confirm account and grant access").waitFor()
      assert.equal(await alert.count(), 0)
      assert.equal(active, false)
      assert.equal(await page.locator("input[name=save]").isChecked(), false)
      const direct = calls.filter((c) => c.action === "start")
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
