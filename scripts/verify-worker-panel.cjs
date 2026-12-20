// Run like verify-desktop.cjs with Playwright on NODE_PATH. No live page,
// account, Worker secret, order endpoint or external network is used.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const { chromium } = require("playwright")
const dir = fs.mkdtempSync(path.resolve("apps/web/.worker-panel-"))
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }))
const entry = path.join(dir, "panel.tsx")
fs.writeFileSync(
  entry,
  `
import {createRoot} from "react-dom/client"
import {WorkerPanel} from "../src/WorkerPanel"
import {ThemeModeProvider} from "../src/theme"
import "../src/app.css"
createRoot(document.getElementById("root")).render(<ThemeModeProvider><WorkerPanel/></ThemeModeProvider>)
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
const item = {
  name: "Order intake",
  plugin: "order-intake",
  revision: "revision",
  version: "1",
  digest: "b".repeat(64),
  enabled: true,
  placement: { id: "group", peers: ["order-ledger"], health: "asleep" },
  route: {
    path: "/worker-hooks/v1/owner/order-intake/orders",
    secured: true,
    binding: "LEDGER",
    operation: "record",
    providers: [],
    grant: {
      id: "grant",
      provider: { plugin: "order-ledger", revision: "other" },
    },
  },
}
;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  })
  try {
    const page = await browser.newPage({
      viewport: { width: 360, height: 740 },
      isMobile: true,
      hasTouch: true,
    })
    const calls = [],
      errors = []
    page.setDefaultTimeout(5000)
    page.on("pageerror", (e) => errors.push(e.message))
    page.on("dialog", (dialog) => dialog.accept())
    await page.route("**/*", (route) => {
      const req = route.request()
      switch (req.url()) {
        case "https://panel.test/":
          return route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/panel.css"><div id="root"></div><script src="/panel.js"></script>',
          })
        case "https://panel.test/panel.css":
          return route.fulfill({ path: path.join(dir, "panel.css") })
        case "https://panel.test/panel.js":
          return route.fulfill({ path: path.join(dir, "panel.js") })
        case "https://panel.test/api/worker-pilot": {
          if (req.method() === "GET")
            return route.fulfill({ json: { installed: [item], staged: [] } })
          const op = req.postDataJSON().action.op
          calls.push(op)
          return route.fulfill({
            json:
              op === "rotate"
                ? { secret: "a".repeat(64) }
                : { deliveries: [{ receipt: "c".repeat(64), at: 1 }] },
          })
        }
        default:
          if (req.url().includes("/worker-hooks/"))
            errors.push("unexpected order")
          return route.abort()
      }
    })
    await page.goto("https://panel.test/")
    const fits = async () =>
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      )
    const button = (name) => page.getByRole("button", { name, exact: true })
    await button("View receipts").tap()
    await page.getByText("c".repeat(64)).waitFor()
    await fits()
    await page.setViewportSize({ width: 1200, height: 800 })
    await button("Rotate secret").focus()
    await page.keyboard.press("Enter")
    const secret = page.getByLabel("One-time secret")
    await secret.waitFor()
    await secret.focus()
    await page.keyboard.press("Tab")
    assert(
      await button("Dismiss").evaluate((el) => el === document.activeElement),
    )
    await page.keyboard.press("Space")
    await secret.waitFor({ state: "detached" })
    assert.deepEqual(calls, ["receipts", "rotate"])
    assert.deepEqual(errors, [])
    console.log("Worker panel mobile and keyboard checks passed")
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
