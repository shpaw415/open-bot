// With Playwright on NODE_PATH, run node scripts/verify-ide.cjs. Intercept
// every request and load the real editor from the local Monaco package.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const { chromium } = require("playwright")

const dir = fs.mkdtempSync(path.resolve("apps/web/.ide-test-"))
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }))
const entry = path.join(dir, "entry.jsx")
fs.writeFileSync(
  entry,
  `
  import { createRoot } from "react-dom/client"
  import { PaneNavContext } from "../src/back-nav"
  import { Ide } from "../src/ide/Ide"
  const root = createRoot(document.getElementById("root"))
  const project = { id: "demo", path: "/home/agent/workspace/demo", name: "demo", createdAt: 1 }
  const pane = { pathname: "/projects", active: true, search: "?id=demo", backOr() {}, pushSearch() { return true } }
  function subscribe(listener) {
    window.emit = listener
    return () => { window.emit = null }
  }
  root.render(<PaneNavContext.Provider value={pane}>
    <Ide project={project} onBack={() => {}} subscribe={subscribe} />
  </PaneNavContext.Provider>)
  window.done = () => root.unmount()
`,
)
execFileSync("bun", [
  "build",
  entry,
  "--target",
  "browser",
  "--production",
  "--outdir",
  dir,
])
const vs = path.resolve("apps/web/node_modules/monaco-editor/min/vs")
const origin = "https://ide.test"
const files = { "a.txt": "original", "b.txt": "other" }
const errors = []
const requests = []
const dialogs = []
;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(8000)
    page.on("pageerror", (e) => errors.push(e.message))
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message())
      return dialog.accept()
    })
    let terminals = 0
    const disconnected = Promise.withResolvers()
    await page.routeWebSocket("**/api/projects/demo/terminal?*", (ws) => {
      terminals++
      ws.onClose(() => disconnected.resolve())
    })
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      const p = url.pathname
      if (p === "/")
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><style>html,body,#root {margin:0;height:100%;width:100%}</style><link rel="stylesheet" href="/entry.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
        })
      if (p === "/entry.js" || p === "/entry.css")
        return route.fulfill({ path: path.join(dir, p) })
      if (p === "/monaco/types/manifest.json")
        return route.fulfill({ json: { hash: "local", packages: [] } })
      if (p.startsWith("/monaco/vs/"))
        return route.fulfill({
          path: path.join(vs, p.slice("/monaco/vs/".length)),
        })
      if (p === "/api/desktop")
        return route.fulfill({ json: { phase: "running" } })
      if (p === "/api/projects/demo/files")
        return route.fulfill({
          json: Object.keys(files).map((name) => ({ name, type: "file" })),
        })
      if (p === "/api/projects/demo/file") {
        const name = path.basename(url.searchParams.get("path"))
        requests.push(name)
        return route.fulfill({ json: { type: "text", content: files[name] } })
      }
      return route.fulfill({ json: {} })
    })
    const open = async (name) => {
      await page.getByText(name, { exact: true }).first().click()
      await page.waitForFunction(
        (name) =>
          window.monaco?.editor
            ?.getModels()
            .some(
              (m) => m.uri.path.endsWith(`/${name}`) && m.isAttachedToEditor(),
            ),
        name,
      )
      return page.evaluate(() =>
        window.monaco.editor
          .getModels()
          .find((m) => m.isAttachedToEditor())
          .getValue(),
      )
    }
    const released = () =>
      page.waitForFunction(() =>
        window.monaco.editor
          .getModels()
          .every((m) => !m.uri.path.endsWith("/a.txt")),
      )
    await page.goto(origin)
    assert.equal(await open("b.txt"), "other")
    assert.equal(await open("a.txt"), "original")
    await page.evaluate(() =>
      window.monaco.editor
        .getModels()
        .find((m) => m.isAttachedToEditor())
        .setValue("discarded"),
    )
    assert.equal(await open("b.txt"), "other")
    await page
      .getByText("a.txt", { exact: true })
      .nth(1)
      .click({ button: "middle" })
    await released()
    assert.deepEqual(dialogs, ["Discard unsaved changes to a.txt?"])
    files["a.txt"] = "latest"
    assert.equal(await open("a.txt"), "latest")

    assert.equal(await open("b.txt"), "other")
    files["a.txt"] = "changed"
    await page.evaluate(() =>
      window.emit({
        type: "project.files",
        properties: { files: ["/home/agent/workspace/demo/a.txt"] },
      }),
    )
    await released()
    assert.deepEqual(requests, ["b.txt", "a.txt", "a.txt"])
    assert.equal(await open("a.txt"), "changed")
    // Hide preserves the shell. Kill must not open a replacement.
    const button = (name) => page.getByRole("button", { name, exact: true })
    await button("Show terminal").click()
    await page.locator(".xterm textarea").waitFor({ state: "attached" })
    await button("Hide terminal").click()
    await button("Show terminal").click()
    await button("Kill terminal").click()
    await page.locator(".xterm").waitFor({ state: "detached" })
    await Promise.race([
      disconnected.promise,
      page.waitForTimeout(2000).then(() => {
        throw Error("terminal still connected")
      }),
    ])
    assert.equal(terminals, 1)
    await page.evaluate(() => window.done())
    assert.equal(
      await page.evaluate(() => window.monaco.editor.getModels().length),
      0,
    )
    assert.deepEqual(errors, [])
    console.log(
      "IDE discard, background refresh, terminal close and model cleanup passed",
    )
  } finally {
    await browser.close()
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
