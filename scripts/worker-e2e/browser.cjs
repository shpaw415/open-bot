// No mocked requests. Only a disposable session and host-pinned test certificate.
// Secrets travel through anonymous pipes. Do not log Playwright action details.
const { chromium } = require("playwright")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const input = JSON.parse(fs.readFileSync(0, "utf8"))
let step = "launch"
async function run() {
  const { port, spki, cookie, origin, account, receipt, placement, grants } =
    input
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    args: [
      "--no-proxy-server",
      `--host-resolver-rules=MAP *.test:443 127.0.0.1:${port}, MAP * ~NOTFOUND`,
      `--ignore-certificate-errors-spki-list=${spki}`,
    ],
  })
  try {
    const context = await browser.newContext({
      locale: "en-US",
      serviceWorkers: "block",
    })
    const problems = []
    context.on("console", (message) => {
      if (/[a-f0-9]{64}|(?:ob_session|__Host-ob_site)=/i.test(message.text()))
        problems.push("privacy")
    })
    if (input.host) {
      step = "visitor"
      const url = `https://${input.host}`
      const visitor = await context.newPage()
      await visitor.goto(url)
      const socket = () =>
        visitor.evaluate(
          () =>
            new Promise((resolve) => {
              const ws = new WebSocket(
                `wss://${location.host}/live`,
                "openbot.rooms.v1",
              )
              const frames = []
              const done = () => {
                resolve(frames)
                ws.close()
              }
              setTimeout(() => resolve(["timeout"]), 10000)
              ws.onclose = done
              ws.onmessage = ({ data }) => {
                const frame = JSON.parse(data)
                frames.push(frame.type)
                if (frame.type === "hello")
                  ws.send(JSON.stringify({ type: "resume", cursor: null }))
                if (frame.type === "ready")
                  ws.send(
                    JSON.stringify({
                      type: "increment",
                      eventId: "e2e",
                      amount: 1,
                    }),
                  )
                if (frame.type === "batch") frames.push(frame.events[0].value)
                if (frame.type === "receipt") {
                  frames.push(frame.sequence)
                  done()
                }
              }
            }),
        )
      assert.deepEqual(await socket(), [])
      step = "member"
      assert.ok(input.session.startsWith("__Host-ob_site="))
      await context.addCookies([
        {
          name: "__Host-ob_site",
          value: input.session.split("=")[1],
          url,
          secure: true,
          httpOnly: true,
        },
      ])
      assert.deepEqual(await socket(), [
        "hello",
        "projection",
        "ready",
        "batch",
        1,
        "receipt",
        1,
      ])
      assert.equal(problems.length, 0)
      return { live: true }
    }
    await context.addCookies([
      {
        name: "ob_session",
        value: cookie.split("=")[1],
        url: origin,
        secure: true,
        httpOnly: true,
      },
    ])
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    let confirm
    page.on("pageerror", () => problems.push("script"))
    page.on("response", (r) => {
      if (r.status() >= 400 && r.url().includes("/api/")) problems.push("api")
    })
    page.on("dialog", async (dialog) => {
      const description = dialog.message()
      if (!confirm || !confirm.every((part) => description.includes(part))) {
        problems.push("confirmation")
        await dialog.dismiss()
        return
      }
      confirm = undefined
      await dialog.accept()
    })
    step = "panel"
    await page.goto(origin)
    const button = (name) => page.getByRole("button", { name, exact: true })
    const click = async (name, scope, index = 0) => {
      step = name
      confirm = scope
      await button(name).nth(index).click()
      await page
        .locator('section[aria-label="Workers"][aria-busy="false"]')
        .waitFor()
      assert.equal(confirm, undefined)
      assert.equal(problems.length, 0)
    }
    if (receipt) {
      await click("View receipts")
      await page.getByText(receipt, { exact: true }).waitFor()
      assert.equal(problems.length, 0)
      return { history: true }
    }
    await page.getByText("Import a reviewed Worker").click()
    for (const kind of ["sensor-hook", "station-log"]) {
      step = "upload"
      await page.getByLabel("Closed council ID").fill(`review-${kind}`)
      await page
        .getByLabel("Optional files")
        .setInputFiles(
          ["open-bot.plugin.json", "worker.ts"].map(
            (name) => `examples/workers/${kind}/${name}`,
          ),
        )
      await click("Check review")
      const digest = await page.locator("details code").last().textContent()
      assert.match(digest, /^[a-f0-9]{64}$/)
      await click("Test and stage privately", [kind, digest])
      await click("Activate reviewed bundle", [kind, digest])
      await button("Activate reviewed bundle").waitFor({ state: "detached" })
    }
    const status = async () =>
      page.evaluate(async () => (await fetch("/api/worker-pilot")).json())
    const check = async () => {
      const { installed } = await status()
      const hook = installed.find((p) => p.plugin === "sensor-hook")
      const provider = installed.find((p) => p.plugin === "station-log")
      assert.equal(hook.route.grant, undefined)
      assert.equal(hook.placement, undefined)
      assert.equal(provider.placement, undefined)
      return { hook, provider }
    }
    const { hook } = await check()
    assert.equal(hook.route.secured, false)
    const url = `/worker-hooks/v1/${account}/sensor-hook/readings`
    assert.equal(hook.route.path, url)
    assert.deepEqual(grants.sort(), [
      "LOG.observe",
      "SENSOR_TOKEN.verify",
      "telemetry.v1.observe → database.receipt (observations)",
    ])
    await click("Create secret", [
      "SENSOR_TOKEN",
      "Verification only",
      "telemetry.v1.observe",
    ])
    const secret = await page.getByLabel("One-time secret").inputValue()
    assert.match(secret, /^[a-f0-9]{64}$/)
    await click("Dismiss")
    const current = await check()
    const grant = [
      url,
      "SENSOR_TOKEN",
      "Verification only",
      "LOG",
      "station-log",
      "telemetry.v1.observe",
      "database.receipt",
      "observations",
      current.hook.revision,
      current.provider.revision,
    ]
    await click("Authorize station-log", grant)
    if (placement === "shared") await click("Share process", ["station-log"])
    else for (let i = 0; i < 2; i++) await click("Use dedicated process", [])
    assert.equal(problems.length, 0)
    return { secret, path: url }
  } finally {
    await browser.close()
  }
}
run()
  .then((result) => process.stdout.write(JSON.stringify(result)))
  .catch(() => {
    console.error(`Worker panel failed at ${step}`)
    process.exitCode = 1
  })
