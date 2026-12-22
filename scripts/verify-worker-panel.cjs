// Run like verify-desktop.cjs with Playwright on NODE_PATH. No live page,
// account, Worker secret, order endpoint or external network is used.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const { chromium } = require("playwright")
const dir = fs.mkdtempSync(path.resolve("apps/web/.worker-panel-"))
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }))
const entry = path.resolve("apps/web/src/worker-panel.test-entry.tsx")
execFileSync("bun", [
  "build",
  entry,
  "--entry-naming",
  "panel.[ext]",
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
const period = "a7cc5e3d-c0c9-413c-b0dd-1bcacfbc434d"
const live = {
  name: "Live room",
  plugin: "live-room",
  revision: "a".repeat(64),
  version: "1",
  digest: "d".repeat(64),
  enabled: true,
  socket: true,
  rooms: [{ room: "demo", period, alarms: true, live: { connections: [] } }],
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
            return route.fulfill({
              json: {
                installed: [item, live],
                staged: [],
                discardable: [],
                operations: {
                  alerts: ["quota"],
                  calls: 7,
                  starts: 2,
                  failures: 0,
                  maxQueueMs: 38,
                  refusals: {
                    calls: 0,
                    starts: 1,
                    queue: 0,
                    site: 0,
                    http: 0,
                    sockets: 0,
                    storage: 0,
                  },
                  queued: 0,
                  reservations: 1,
                  reservedMiB: 512,
                  workingBytes: null,
                  cleanupFailed: 0,
                  limits: {
                    calls: 1024,
                    starts: 64,
                    queued: 24,
                    reservations: 2,
                  },
                  groups: 1,
                  draining: 0,
                  sockets: 0,
                  backlogBytes: 0,
                  storage: {
                    bundleBytes: 3000,
                    ledgerBytes: 510000,
                    rooms: 1,
                    entries: 1,
                    failedAlarms: 0,
                  },
                },
              },
            })
          const op = req.postDataJSON().action.op
          calls.push(op)
          if (op === "inspect" || op === "stage") {
            const { source, preview } = req.postDataJSON().action
            assert.equal(source.council, "plugin-review:demo")
            assert.equal(source.upload.filename, "worker.ts")
            assert.equal(source.upload.source, "reviewed")
            if (op === "stage") assert.equal(preview.digest, "f".repeat(64))
            return route.fulfill({
              json: {
                preview: {
                  plugin: "demo",
                  version: "1",
                  digest: "f".repeat(64),
                  revision: "e".repeat(64),
                  role: "orders",
                  parent: null,
                },
              },
            })
          }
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
    const commands = []
    await page.routeWebSocket("**/*", (socket) => {
      const send = (frame) => socket.send(JSON.stringify(frame))
      if (
        socket.url() !==
        "wss://panel.test/api/worker-pilot/rooms/live-room/demo"
      )
        return errors.push("Unexpected WebSocket")
      socket.onMessage((data) => {
        const frame = JSON.parse(data)
        commands.push(frame.type)
        if (frame.type === "resume" && frame.cursor === null) {
          send({ type: "projection", sequence: 0, count: 0, cursor: "zero" })
          send({ type: "ready", sequence: 0 })
        } else if (frame.type === "increment" && frame.amount === 1) {
          send({
            type: "batch",
            sequence: 1,
            events: [{ type: "count", value: 1 }],
            cursor: "one",
          })
          send({ type: "receipt", eventId: frame.eventId, sequence: 1 })
        } else errors.push("Unexpected room command")
      })
      send({
        type: "hello",
        connection: "18e9f07a-8213-4a04-ad9d-a8f282cc489a",
        period,
        revision: live.revision,
      })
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
    const jump = page.getByLabel("Jump to a Worker")
    await jump.focus()
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("ArrowDown")
    assert.equal(await jump.inputValue(), live.plugin)
    await page.keyboard.press("Tab")
    await page.keyboard.press("Enter")
    assert.match(await page.evaluate(() => document.activeElement.textContent), /^Live room/)
    await page.getByText(/Worker operations/).tap()
    await page.getByText(/Working memory unavailable/).waitFor()
    await fits()
    await page.getByText("Import a reviewed Worker").tap()
    await page.getByLabel("Closed council ID").fill("plugin-review:demo")
    await page.getByLabel("Optional files").setInputFiles([
      {
        name: "open-bot.plugin.json",
        mimeType: "application/json",
        buffer: Buffer.from("{}"),
      },
      {
        name: "worker.ts",
        mimeType: "text/plain",
        buffer: Buffer.from("reviewed"),
      },
    ])
    await button("Check review").focus()
    await page.keyboard.press("Enter")
    await page.getByText("f".repeat(64)).waitFor()
    await fits()
    await button("Test and stage privately").tap()
    await button("Test and stage privately").waitFor({ state: "detached" })
    await button("View receipts").tap()
    await page.getByText("c".repeat(64)).waitFor()
    await fits()
    await button("Join room").tap()
    await page.getByText("Live count 0").waitFor()
    await button("Add 1").tap()
    await page.getByText("Live count 1").waitFor()
    await fits()
    await button("Leave room").focus()
    await page.keyboard.press("Enter")
    await button("Join room").waitFor()
    assert.deepEqual(commands, ["resume", "increment"])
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
    assert.deepEqual(calls, ["inspect", "stage", "receipts", "rotate"])
    assert.deepEqual(errors, [])
    console.log("Worker panel mobile and keyboard checks passed")
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
