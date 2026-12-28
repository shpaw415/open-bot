// Offline browser UX checks. Intercept every request, including the account
// preview, so there are no login credentials or live Google sessions.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const { chromium } = require("playwright-core")

const base = "https://profiles.test"
const endpoint = "/api/desktop/chrome-profiles"
const root = "ses_test"

async function check(dir, browser, fr) {
  const page = await browser.newPage({
    viewport: fr ? { width: 360, height: 740 } : { width: 1200, height: 800 },
    hasTouch: fr,
    isMobile: fr,
  })
  page.setDefaultTimeout(5000)
  const t = (en, french) => (fr ? french : en)
  const errors = []
  const writes = []
  let conflict = false
  const opens = []
  const image = await page.evaluate(
    () =>
      document.createElement("canvas").toDataURL("image/jpeg").split(",")[1],
  )
  const data = {
    enabled: true,
    sessionId: root,
    selected: "default",
    generation: 0,
    profiles: [
      { id: "personal", label: "Personal", revision: 2, state: "ready" },
      {
        id: "busy",
        label: "Other",
        revision: 1,
        state: "ready",
        inUse: "ses_elsewhere",
      },
    ],
  }
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const key = url.pathname
    if (url.origin !== base) return route.abort()
    if (key === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
      })
    if (key === "/app.js" || key === "/app.css")
      return route.fulfill({ path: path.join(dir, key) })
    if (key === endpoint) {
      if (req.method() === "POST") {
        const body = req.postDataJSON()
        writes.push(body)
        if (
          req.headers()["x-open-bot-chrome-profiles"] !== "1" ||
          body.sessionId !== root ||
          body.generation !== data.generation ||
          !body.operationId
        )
          errors.push("invalid profile mutation")
        if (conflict) {
          conflict = false
          return route.fulfill({
            status: 409,
            json: { code: "screen_held", error: "held" },
          })
        }
        data.generation++
        if (body.action === "create") {
          data.profiles.push({
            id: "work",
            label: body.label,
            state: "pending",
            revision: 1,
          })
          data.login = {
            id: body.operationId,
            profileId: "work",
            expiresAt: Date.now() + 900000,
          }
          data.selected = "work"
        } else if (body.action === "switch") {
          data.selected = body.id
          data.path =
            "desktop/view/websockify?token=" +
            root +
            "&epoch=" +
            crypto.randomUUID()
          data.empty = true
        } else if (body.action === "release") {
          data.blocked = false
          data.selected = "paused"
          delete data.path
        } else errors.push("unexpected profile action")
      } else if (url.searchParams.get("sessionId") !== root)
        errors.push("wrong thread")
      return route.fulfill({ json: data })
    }
    const question = key === "/api/questions/q1/website"
    if (
      question ||
      (data.login && key === `${endpoint}/${data.login.id}/website`)
    ) {
      const body = req.postDataJSON()
      if (body.action === "status")
        return route.fulfill({ json: { state: "ready" } })
      if (body.action === "open") {
        opens.push({ question, body })
        return route.fulfill({
          json: { state: "review", image, revision: "review", attemptsUsed: 0 },
        })
      }
      if (body.action === "finish") {
        if (!question) {
          data.profiles[2].state = "ready"
          data.profiles[2].revision++
          data.path =
            "desktop/view/websockify?token=" +
            root +
            "&epoch=" +
            crypto.randomUUID()
          delete data.login
        }
        return route.fulfill({ json: { state: "completed" } })
      }
    }
    errors.push(key)
    return route.abort()
  })
  const button = (name) => page.getByRole("button", { name, exact: true })
  const trigger = page.locator(".ob-chrome-trigger")
  await page.goto(base + (fr ? "/?fr" : "/"))
  await trigger.waitFor()
  await trigger.evaluate((el) => el.click())
  assert.equal(await page.locator("dialog[open]").count(), 0)
  await trigger.click()
  await page
    .getByRole("link", { name: t("Open chat", "Ouvrir la conversation") })
    .waitFor()
  const add = t("Add Google profile", "Ajouter un profil Google")
  await button(`+ ${add}`).click()
  const input = page.getByLabel(t("Profile name", "Nom du profil"))
  await input.fill("Personal")
  assert(await button(add).isDisabled())
  await input.fill("Work")
  await button(add).click()
  const connect = t("Connect to Google", "Se connecter à Google")
  await button(connect).click()
  const use = t("Use this account", "Utiliser ce compte")
  await button(use).click()
  await trigger.filter({ hasText: "Work" }).waitFor()
  await trigger.click()
  await button(t("Use Personal", "Utiliser Personal")).click()
  await button(
    t("Close tabs and switch", "Fermer les onglets et changer de profil"),
  ).click()
  await trigger.filter({ hasText: "Personal" }).waitFor()
  await trigger.click()
  await button(t("Use Work", "Utiliser Work")).click()
  await trigger.filter({ hasText: "Work" }).waitFor()
  await trigger.click()
  await page.keyboard.press("Escape")
  await page.locator(".ob-chrome-sheet").waitFor({ state: "detached" })
  assert.deepEqual(
    writes.map((w) => w.action),
    ["create", "switch", "switch"],
  )
  assert.equal(writes[1].skipConfirmation, undefined)
  assert.equal(writes[2].skipConfirmation, true)
  assert.deepEqual(opens, [{ question: false, body: { action: "open" } }])
  assert(await trigger.evaluate((el) => document.activeElement === el))
  conflict = true
  await trigger.click()
  await button(t("Use Personal", "Utiliser Personal")).click()
  await page
    .getByRole("alert")
    .filter({ hasText: t("Return control", "Rendez la main") })
    .waitFor()
  assert.equal(data.selected, "work")
  assert.equal(writes.length, 4)
  await button(t("Close", "Fermer")).click()
  data.blocked = true
  data.selected = "paused"
  delete data.path
  await page.reload()
  await trigger.click()
  const release = t("Release Chrome", "Libérer Chrome")
  await button(release).click()
  await button(release).click()
  await trigger
    .filter({ hasText: t("Choose profile", "Choisir un profil") })
    .waitFor()
  await trigger.click()
  await button(t("Use Personal", "Utiliser Personal")).click()
  await button(
    t("Close tabs and switch", "Fermer les onglets et changer de profil"),
  ).click()
  await trigger.filter({ hasText: "Personal" }).waitFor()
  assert.equal(writes.at(-2).action, "release")
  assert.equal(writes.at(-1).action, "switch")
  await page.goto(base + (fr ? "/?fr&question" : "/?question"))
  await page
    .getByLabel(t("Chrome profile", "Profil Chrome"))
    .selectOption("work")
  await button(connect).click()
  await button(use).click()
  await page.getByText("Done").waitFor()
  assert.deepEqual(opens[1], {
    question: true,
    body: {
      action: "open",
      profileId: "work",
      profileGeneration: 5,
      profileRevision: 2,
    },
  })
  assert.deepEqual(errors, [])
  await page.close()
  console.log(
    t("Desktop", "Touch"),
    "profile setup, switching and Google question passed",
  )
}

async function main() {
  const dir = fs.mkdtempSync(path.join(__dirname, ".chrome-profiles-"))
  let browser
  try {
    const entry = path.join(dir, "app.tsx")
    fs.writeFileSync(
      entry,
      `
import { createRoot } from "react-dom/client"
import { useState } from "react"
import "../../src/app.css"
import { ChromeProfilePicker } from "../../src/ChromeProfilePicker"
import { ScreenStage } from "../../src/ScreenView"
import { MobileScreenStage } from "../../src/mobile-vnc/MobileScreenStage"
import { DesktopWebsiteLogin } from "../../src/DesktopWebsiteLogin"
const args = new URLSearchParams(location.search)
const fr = args.has("fr")
const item = { id: "q1", threadId: "ses_test", label: "Test", expiresAt:Date.now()+900000, spec:{signIn:{chrome:true,desktop:"Google",origin:"https://accounts.google.com"}} }
function Test(){
  const [done, setDone] = useState(false)
  if(done) return <p>Done</p>
  if (args.has("question")) return <DesktopWebsiteLogin item={item} answered={()=>setDone(true)} en={!fr} />
  const Stage = fr ? MobileScreenStage : ScreenStage
  const picker = <ChromeProfilePicker fr={fr} root="ses_test" title="Test" held={false} onReturn={async()=>{}} onBinding={()=>{}} />
  return <div style={{height:"96dvh",position:"relative"}}>
    <Stage chromeProfiles={picker} fr={fr} title="Test" path="" error="Offline" held={false} reloadKey={0}
      controlDisabled={false} onToggleControl={()=>{}} onReload={()=>{}} onLock={()=>()=>{}}
      driving={false} canDrive={()=>false} recovery={false} onDisconnect={()=>{}} />
  </div>
}
createRoot(document.getElementById("root")).render(<Test/>)
`,
    )
    execFileSync("bun", ["build", entry, "--outdir", dir, "--target=browser"])
    browser = await chromium.launch({
      executablePath:
        process.env.CHROMIUM_EXECUTABLE_PATH || "/usr/bin/google-chrome",
    })
    for (const fr of [false, true]) await check(dir, browser, fr)
  } finally {
    await browser?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
