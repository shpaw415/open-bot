// From the repository root with Chrome and Playwright on NODE_PATH.
// Exercise the dashboard components, actual iframe messages and timers.
// The network and desktop event stream are synthetic and stay in the browser.
const { chromium } = require("playwright")
const { execFileSync } = require("node:child_process")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const tmp = fs.mkdtempSync(
  path.join(require("node:os").tmpdir(), "ob-creator-"),
)
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }))
const web = path.resolve("apps/web")
const entry = path.join(tmp, "shell.js")
fs.writeFileSync(
  entry,
  `
import {createElement as h, useRef} from "${web}/node_modules/react/index.js"
import {createRoot} from "${web}/node_modules/react-dom/client.js"
import "${web}/node_modules/@shpaw415/mui-lite/dist/style/mui-style.css"
import "${web}/src/app.css"
import {DashboardTextProvider} from "${web}/src/dashboard-language"
import {CreatorCapabilities} from "${web}/src/CreatorCapabilities"
import {usePluginIntents} from "${web}/src/plugin-intents"
const listeners = new Set()
const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }
window.emit = (type, properties = {}) => { for (const fn of listeners) fn({type,properties}) }
window.state = {scans:0, approvals:0, enabled:false, active:true, blocked:false, frame:"older", edit:false}
const state = window.state
window.fetch = async (url,options) => {
  const q = new URL(url, location.href).searchParams
  if (!q.has("draft")) return Response.json({drafts:[{id:"link",slug:"stock",expires:Date.now()+90000},
    ...(state.multiple?[{id:"other",slug:"planner",expires:Date.now()+90000}]:[])]})
  if(q.has("installed")) {
    if(state.blocked) return new Promise(()=>{})
    return Response.json({installed: state.enabled ? {
      plugin:"stock", install:"installed", frame:state.frame, version:"1.0.0",enabled:true,
      providers:[{name:"pricing",active:state.active}], services:[],
    } : null})
  }
  state.scans++
  return Response.json({checked:Date.now(),proof:"proof",snapshot:"snapshot",facts:{
    plugin:q.get("draft")==="link"?"stock":"planner",access:{"projects.read":1,voice:1,...(state.edit?{"projects.edit":1}:{})},
    effects:{cron:1},revisions:{},features:{tabs:1,database:1},
    incoming:[{intent:"data.import",accepts:[{format:"text/csv"},{format:"data/table"}],produces:[]},
      ...(state.edit?[]:[{intent:"data.open",accepts:[{format:"data/json"}],produces:[]}])],
    outgoing:[],partial:false,
  }})
}
function App({name}) {
  const ref = useRef(null)
  const dialog = usePluginIntents({pluginId:name,tabId:"main",title:name,installId:"installed",frameRevision:"current"},
    "account", ref, "about:blank",true)
  return h("div",{},h("iframe",{ref,name,title:name,srcDoc:"<p>"+name+"</p>",width:140,height:50}),dialog)
}
const root = createRoot(document.querySelector("main"))
const props = {account:"account",session:"ses_demo",desktop:false,subscribe,live:true,reconnects:0}
window.render = extra => {
  Object.assign(props,extra)
  root.render(h(DashboardTextProvider,{base:document.documentElement.lang,pack:null},
    h("div",{className:"ob-creator-header",style:{display:"flex",flexWrap:"wrap",padding:8}},
      h(CreatorCapabilities, props)),
    h("button",{onClick:()=>state.approvals++},"Approve installation"),
    h("textarea",{defaultValue:"unsent draft"}),
    h(App,{name:"stock"}),h(App,{name:"sender"})))
}
render({})
`,
)
execFileSync("bun", [
  "build",
  entry,
  "--outdir",
  path.join(tmp, "dist"),
  "--target",
  "browser",
  "--production",
])
const asset = (file) => fs.readFileSync(path.join(tmp, "dist", file))
const register = {
  type: "apps-register",
  registration: "reg",
  intent: "data.import",
  spec: {
    description: "Receive CSV tables",
    accepts: [{ format: "text/csv" }],
  },
}

async function send(page, name, message) {
  const frame = page.frame({ name })
  assert(frame)
  await frame.evaluate((data) => {
    window.receipts ??= []
    if (!window.listening) {
      window.listening = true
      addEventListener("message", (e) => window.receipts.push(e.data))
    }
    parent.postMessage({ source: "open-bot-frame", ...data }, "*")
  }, message)
}

async function exercise(browser, layout, width, pane, lang, theme) {
  const mobile = width === 390
  const page = await browser.newPage({
    viewport: { width, height: 844 },
    hasTouch: mobile,
  })
  page.setDefaultTimeout(3500)
  const errors = []
  page.on("pageerror", (e) => {
    errors.push(e.message)
    console.error(e.message)
  })
  await page.clock.install()
  await page.route("**/*", (route) => {
    const file = new URL(route.request().url()).pathname
    if (file === "/")
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="${lang}" data-theme="${theme}"><meta charset="utf-8"><link rel="stylesheet" href="shell.css"><body style="background:var(--ob-app-bg);color:var(--ob-text)"><main style="width:${pane}px;overflow:hidden"></main><script src="shell.js"></script></body></html>`,
      })
    if (["/shell.css", "/shell.js"].includes(file))
      return route.fulfill({
        body: asset(file.slice(1)),
        contentType: file.endsWith(".css") ? "text/css" : "text/javascript",
      })
    return route.abort()
  })
  await page.goto("https://creator.test/")
  const trigger = page.locator(".ob-cap-trigger")
  const sheet = page.locator(".ob-cap-sheet")
  const dialog = page.getByRole("dialog")
  const open = async () => {
    if (mobile) await trigger.tap()
    else {
      await trigger.focus()
      await page.keyboard.press("Enter")
    }
    await sheet.waitFor()
  }
  await trigger.waitFor()
  const bounds = await trigger.boundingBox()
  assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= pane)
  await open()
  await sheet
    .getByText(
      lang === "en"
        ? "List personal projects"
        : "Lister les projets personnels",
    )
    .waitFor()
  assert.equal(await dialog.getAttribute("data-ob-ui-protected"), "true")
  assert(!/Installed copy|Copie installée/.test(await sheet.innerText()))
  const size = await dialog.boundingBox()
  assert(
    size &&
      size.x >= 0 &&
      size.y >= 0 &&
      size.x + size.width <= width + 1 &&
      size.y + size.height <= 845,
  )
  assert(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  if (process.env.CREATOR_SCREENSHOTS)
    await page.screenshot({
      animations: "disabled",
      path: path.join(process.env.CREATOR_SCREENSHOTS, `${layout}.png`),
    })
  await sheet.locator(".ob-cap-tech summary").click()
  assert.match(await sheet.innerText(), /text\/csv/)
  if (layout === "split") {
    await page.evaluate(() => {
      state.multiple = true
      emit("plugin.creator.changed", { session: "ses_demo" })
    })
    await sheet.locator("select").selectOption("other")
    await dialog.getByRole("heading", { name: /planner/ }).waitFor()
  }
  if (mobile) await page.locator(".ob-cap-action").last().tap()
  else await page.keyboard.press("Escape")
  await sheet.waitFor({ state: "detached" })
  if (!mobile)
    await page.waitForFunction(() =>
      document.activeElement?.classList.contains("ob-cap-trigger"),
    )
  assert.equal(await page.locator("textarea").inputValue(), "unsent draft")
  assert.equal(await page.evaluate(() => state.approvals), 0)
  if (layout === "wide") {
    await send(page, "stock", register)
    await page.evaluate(() => {
      state.enabled = true
    })
    await open()
    await sheet.getByText("Active", { exact: true }).waitFor()
    assert.doesNotMatch(await sheet.innerText(), /Registered in the open app/)
    await page.evaluate(() => {
      state.frame = "current"
      emit("plugins.changed")
    })
    const registered = sheet.getByText("Registered in the open app")
    await registered.waitFor()
    const scans = await page.evaluate(() => state.scans)
    await page.evaluate(() => {
      state.active = false
      emit("plugin.grants.changed")
    })
    await sheet.getByText("Inactive", { exact: true }).waitFor()
    await page.evaluate(() => {
      state.active = true
      emit("plugin.grants.changed")
    })
    await sheet.getByText("Active", { exact: true }).waitFor()
    await page.evaluate(() => {
      state.active = false
      state.blocked = true
    })
    await page.clock.fastForward(30100)
    await sheet.getByText("Authorizations unknown").waitFor()
    assert.equal(await page.evaluate(() => state.scans), scans)
    await page.evaluate(() => {
      state.blocked = false
      emit("plugin.grants.changed")
    })
    await registered.waitFor()
    await send(page, "stock", {
      type: "apps-unregister",
      intent: "data.import",
      registration: "reg",
    })
    await registered.waitFor({ state: "detached" })
    await send(page, "stock", register)
    await registered.waitFor()
    const started = Date.now()
    await page.evaluate(() => {
      state.edit = true
      for (let i = 0; i < 10; i++)
        emit("project.files", {
          files: ["/home/agent/plugins-create/stock/server/main.tsx"],
        })
    })
    await sheet
      .getByText("Rename personal projects", { exact: true })
      .first()
      .waitFor()
    assert.match(await sheet.innerText(), /Receives · Open/)
    assert(Date.now() - started < 2000)
    assert.equal(await page.evaluate(() => state.scans), scans + 1)
    await page.keyboard.press("Escape")
    await sheet.waitFor({ state: "detached" })
    await send(page, "sender", {
      type: "apps-request",
      id: "request",
      request: {
        intent: "data.import",
        payload: {
          format: "text/csv",
          data: { csv: "a,b\n1,2", hasHeader: true },
        },
      },
    })
    await dialog.waitFor()
    await dialog.getByRole("button", { name: /Cancel|Annuler/ }).click()
    await dialog.waitFor({ state: "detached" })
    await page
      .frame({ name: "sender" })
      .waitForFunction(() =>
        JSON.stringify(receipts).includes("apps_cancelled"),
      )
    assert.equal(
      await page
        .frame({ name: "stock" })
        .evaluate(() => receipts.filter((r) => r.type === "ob-intent").length),
      0,
    )
  }
  assert.deepEqual(errors, [])
  console.log(layout, lang, theme, "passed")
  await page.close()
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
    args: ["--no-sandbox"],
  })
  try {
    await exercise(browser, "wide", 1280, 1150, "en", "dark")
    await exercise(browser, "docked", 1080, 340, "fr", "light")
    await exercise(browser, "split", 960, 400, "en", "light")
    await exercise(browser, "mobile", 390, 390, "fr", "dark")
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
