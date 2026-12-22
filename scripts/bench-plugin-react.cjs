// Offline browser cost of the two UIs. No provider, hardware or dashboard session.
const { chromium } = require("playwright")
const { readFileSync, mkdtempSync, rmSync } = require("node:fs")
const { execFileSync } = require("node:child_process")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { gzipSync } = require("node:zlib")
const { performance } = require("node:perf_hooks")

function bundle(pilot, react) {
  const root = "examples/" + pilot
  if (react)
    return execFileSync("bun", [
      "packages/plugin-build/src/cli.ts",
      root + "-react",
    ])
  const cwd = mkdtempSync(join(tmpdir(), "ob-cost-"))
  try {
    execFileSync("bun", [
      "build",
      "--target=browser",
      "--compile",
      "--no-install",
      "--no-macros",
      "--no-env-file",
      root + (pilot === "stock-dashboard" ? "/server" : "") + "/index.html",
      "--outdir",
      cwd,
    ])
    return readFileSync(join(cwd, "index.html"))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
async function measure(browser, pilot, react, copies, html) {
  const times = []
  let heap
  for (let attempt = 0; attempt < 20; attempt++) {
    const context = await browser.newContext({
      viewport: { width: 800, height: 700 },
    })
    await context.route("**/*", (route) =>
      route.request().isNavigationRequest()
        ? route.fulfill({ contentType: "text/html", body: html })
        : route.fulfill({ json: { items: [] } }),
    )
    await context.routeWebSocket("**/*", (ws) => ws.send('{"items":[]}'))
    const pages = await Promise.all(
      Array.from({ length: copies }, () => context.newPage()),
    )
    const start = performance.now()
    await Promise.all(
      pages.map(async (p) => {
        await p.goto("https://pilot.test/")
        const selector =
          pilot === "stock-dashboard"
            ? "#add-button"
            : react
              ? '[data-ob-tour="play"]'
              : "#orb"
        await p.locator(selector + ":enabled").waitFor({ timeout: 5000 })
      }),
    )
    times.push(performance.now() - start)
    if (attempt === 19) {
      // Leave only the final sample running during the idle interval.
      heap = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 30000))
        const sizes = await Promise.all(
          pages.map(async (p) => {
            const cdp = await context.newCDPSession(p)
            return (await cdp.send("Runtime.getHeapUsage")).usedSize
          }),
        )
        await context.close()
        return Math.round(sizes.reduce((a, b) => a + b, 0) / copies)
      })()
    } else await context.close()
  }
  times.sort((a, b) => a - b)
  return {
    copies,
    medianMs: Math.round((times[9] + times[10]) / 2),
    idleBytes: heap,
  }
}
;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  })
  const rows = []
  try {
    for (const pilot of ["stock-dashboard", "floating-voice"])
      for (const copies of [1, 3])
        for (const react of [false, true]) {
          const html = bundle(pilot, react)
          const sample = await measure(browser, pilot, react, copies, html)
          rows.push({
            pilot,
            react,
            bytes: html.length,
            gzip: gzipSync(html).length,
            ...sample,
          })
        }
    for (const row of rows) row.idleBytes = await row.idleBytes
    console.log(JSON.stringify({ browser: browser.version(), rows }, null, 2))
  } finally {
    await browser.close()
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
