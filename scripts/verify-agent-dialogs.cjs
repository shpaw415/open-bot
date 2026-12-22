// Run with Playwright on NODE_PATH. Browser traffic stays in the test fixture.
const assert = require("node:assert/strict")
const fs = require("node:fs")
const { execFileSync } = require("node:child_process")
const { chromium } = require("playwright")
const dir = fs.mkdtempSync("apps/web/.agent-dialog-")
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }))
fs.writeFileSync(
  `${dir}/entry.tsx`,
  `
import {createRoot} from "react-dom/client"
import {AgentDialog} from "../src/AgentDialog"
const root=createRoot(document.getElementById('app'))
window.show=item=>root.render(<AgentDialog key={item.id} item={item} ui={item.spec.ui} en={true} onClose={()=>root.render(null)} answered={()=>{}}/>)
`,
)
execFileSync("bun", [
  "build",
  `${dir}/entry.tsx`,
  "--outdir",
  dir,
  "--target",
  "browser",
  "--production",
  "--minify",
])
async function verify() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
  })
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 750 },
    })
    page.setDefaultTimeout(4500)
    const answers = [],
      unexpected = []
    page.on("pageerror", (err) => unexpected.push(err.message))
    await page.route("**/*", (route) => {
      const request = route.request()
      if (request.url() === "https://test.invalid/")
        return route.fulfill({
          contentType: "text/html",
          body: '<div id="app"></div>',
        })
      if (request.url().endsWith("/answer"))
        answers.push(request.postDataJSON())
      else unexpected.push(request.url())
      return route.fulfill({ json: { ok: true } })
    })
    await page.goto("https://test.invalid/")
    await page.addStyleTag({ path: `${dir}/entry.css` })
    await page.addScriptTag({ path: `${dir}/entry.js` })
    const expiresAt = Date.now() + 60000
    const show = (engine, ui) =>
      page.evaluate((item) => window.show(item), {
        id: engine,
        label: "Design",
        expiresAt,
        spec: {
          title: "Choose",
          ui: { engine, size: "medium", displayOnly: false, ...ui },
        },
      })
    const native = JSON.parse(
      fs.readFileSync("examples/agent-dialogs/design.json", "utf8"),
    )
    const click = (name) =>
      page.getByRole("button", { name, exact: true }).click()
    native.components
      .find((field) => field.id === "style")
      .options.push("New  York")
    await show("json", native)
    await page.getByLabel("Site name").fill("Garden")
    await page.getByLabel("Style").selectOption({ index: 4 })
    await click("Later")
    await page.waitForSelector("[role=dialog]", { state: "detached" })
    await show("json", native)
    assert.equal(await page.getByLabel("Site name").inputValue(), "Garden")
    await click("Send preferences")
    await page.waitForSelector("[role=dialog]", { state: "detached" })
    assert.deepEqual(answers, [
      {
        action: "submit",
        data: {
          name: "Garden",
          brand: "#6366f1",
          style: "New  York",
          dark: true,
        },
      },
    ])
    const html = fs.readFileSync("examples/agent-dialogs/preview.html", "utf8")
    await show("html", { html })
    await click("Open interactive view")
    const frame = page.frameLocator("iframe")
    await frame.locator("input").press("ArrowRight")
    assert.equal(
      await frame.locator("body").evaluate(async () => {
        try {
          void parent.document
          return "parent accessible"
        } catch {}
        try {
          void document.cookie
          return "cookies accessible"
        } catch {}
        try {
          await fetch("https://test.invalid/private")
          return "fetch succeeded"
        } catch {}
        return "isolated"
      }),
      "isolated",
    )
    await frame.getByText("Review selection").click()
    await page.getByText("Review what will be sent").waitFor()
    assert.equal(answers.length, 1)
    await click("Back to view")
    assert.equal(await frame.locator("input").inputValue(), "37")
    await frame.getByText("Review selection").click()
    await page
      .getByRole("button", { name: "Send response" })
      .evaluate((b) => b.click())
    assert.equal(answers.length, 1)
    await click("Send response")
    await page.waitForSelector("[role=dialog]", { state: "detached" })
    assert.deepEqual(answers[1], { action: "submit", data: { size: 37 } })
    await show("html", { html, displayOnly: true })
    await click("Open interactive view")
    await frame.getByText("Review selection").click()
    assert.equal(await page.getByText("Send response").count(), 0)
    await frame.locator("body").evaluate(() => {
      location.href = "about:blank"
    })
    await page.getByText(/custom view stopped/).waitFor()
    await click("Dismiss")
    await page.waitForSelector("[role=dialog]", { state: "detached" })
    assert.deepEqual(answers.slice(2), [{ action: "reject" }])
    const bundle = execFileSync(
      "bun",
      ["packages/plugin-build/src/dialog.ts"],
      {
        input: fs.readFileSync("examples/agent-dialogs/preview.tsx"),
        encoding: "utf8",
      },
    )
    await show("react", { html: bundle })
    // Keyboard calls have no Playwright action timeout. When the key removes
    // the focused frame, release it only after the host has taken focus.
    const press = async (key, afterDown) => {
      let timeout
      try {
        await Promise.race([
          (async () => {
            await page.keyboard.down(key)
            if (afterDown) await afterDown()
            await page.keyboard.up(key)
          })(),
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(Error("Timed out pressing " + key)),
              5000,
            )
          }),
        ])
      } finally {
        clearTimeout(timeout)
      }
    }
    const focused = (locator) =>
      locator.evaluate((el) => el === el.ownerDocument.activeElement)
    const open = page.getByRole("button", { name: "Open interactive view" })
    await page.waitForSelector("button:focus")
    assert.ok(await focused(open))
    await press("Enter")
    const slider = frame.getByLabel("Heading size")
    await slider.waitFor()
    await press("Tab")
    assert.ok(await focused(slider))
    await press("ArrowRight")
    await press("Tab")
    const heading = page.getByText("Review what will be sent")
    await press("Enter", () => heading.waitFor())
    assert.ok(await focused(heading))
    assert.equal(answers.length, 3)
    await press("Tab")
    await press("Enter")
    assert.equal(await slider.inputValue(), "37")
    await press("Tab")
    assert.ok(await focused(slider))
    await press("Escape", () =>
      page.waitForSelector("[role=dialog]", { state: "detached" }),
    )
    assert.equal(answers.length, 3)
    await show("react", { html: bundle })
    await click("Open interactive view")
    assert.equal(await slider.inputValue(), "37")
    await frame.getByText("Review selection").click()
    await click("Send response")
    await page.waitForSelector("[role=dialog]", { state: "detached" })
    assert.deepEqual(answers[3], { action: "submit", data: { size: 37 } })
    assert.deepEqual(unexpected, [])
    console.log(
      "Native, React and HTML dialogs passed. Draft, isolation, review and trusted submission verified.",
    )
  } finally {
    await browser.close()
  }
}
verify().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
