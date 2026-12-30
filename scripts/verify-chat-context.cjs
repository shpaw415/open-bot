// Run with Bun 1.4.5, Chrome and Playwright on NODE_PATH. No live backend.
const { chromium } = require("playwright")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const assert = require("node:assert/strict")
const dir = fs.mkdtempSync(
  require("node:path").join(require("node:os").tmpdir(), "ob-context-"),
)
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }))
execFileSync(
  "bun",
  [
    "build",
    "index.html",
    "--outdir",
    dir,
    "--target",
    "browser",
    "--splitting",
    "--minify",
    "--production",
  ],
  { cwd: "apps/web" },
)
const trace = require("./chat-context-trace.json")
const sessionID = "ses_context"
const model = { providerID: "native", modelID: "tiny" }
const budget = { context: 12000, usable: 10000, auto: true, estimated: false }
const original = {
  info: {
    id: "msg_original",
    role: "user",
    sessionID,
    time: { created: Date.now() - 4000 },
  },
  parts: [{ type: "text", text: "Keep this task visible." }],
}
const sample = {
  info: {
    ...model,
    id: "msg_step",
    role: "assistant",
    finish: "stop",
    sessionID,
    tokens: { total: 7900 },
    time: { created: Date.now() - 3000, completed: Date.now() - 2000 },
  },
  parts: [{ type: "text", text: "First answer." }],
}
const session = {
  id: sessionID,
  title: "Context test",
  time: { updated: Date.now() },
}
const url = "https://context.test/chat?thread=" + sessionID
const path = "/api/opencode/session/" + sessionID
const queue = "/api/thread-queue/" + sessionID

;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
  })
  const pages = new Set()
  const errors = []
  let sandbox = false,
    busy = false,
    history = structuredClone([original, sample])
  const posts = []
  const prompts = []
  async function open(width, language) {
    const page = await browser.newPage({
      viewport: { width, height: 840 },
      colorScheme: language === "en" ? "light" : "dark",
    })
    page.setDefaultTimeout(8000)
    page.on("pageerror", (e) => errors.push(e.message))
    const tab = { page }
    pages.add(tab)
    await page.routeWebSocket("**/api/events", (socket) => {
      tab.socket = socket
      socket.send(JSON.stringify({ type: "opencode.up" }))
    })
    await page.route("**/*", (route) => {
      const req = route.request(),
        key = new URL(req.url()).pathname
      if (req.method() === "POST") posts.push(key)
      if (key === path + "/prompt_async") prompts.push(req.postDataJSON())
      const bodies = {
        "/api/me": {
          id: "owner",
          role: "user",
          language,
          desktop: "running",
          email: "owner@local.invalid",
          model,
        },
        "/api/desktop": { phase: "running" },
        "/api/opencode/session": sandbox ? [] : [session],
        "/api/opencode/session/status":
          busy && !sandbox ? { [sessionID]: { type: "busy" } } : {},
        "/api/sandbox-threads": {
          threads: sandbox
            ? [
                {
                  sessionId: sessionID,
                  sandboxId: "box",
                  running: busy,
                  profile: "safe",
                  title: session.title,
                  contextModels: [{ ...model, budget }],
                  expiresAt: Date.now() + 60000,
                },
              ]
            : [],
        },
        "/api/thread-model": { model },
        "/api/models": { models: [{ ...model, budget }] },
        "/api/agent-questions": { questions: [] },
        "/api/thread-dirs": { dirs: [] },
        "/api/personas": { personas: [] },
        "/api/plugins/installed": { plugins: [] },
        "/api/projects": { projects: [] },
        "/api/viking/projects": { projects: [], shared: false },
        [path + "/message"]: history,
        [path]: session,
        [queue]: { items: [] },
      }
      if (key.startsWith("/api/"))
        return route.fulfill({ json: bodies[key] ?? {} })
      if (req.resourceType() === "document")
        return route.fulfill({ path: dir + "/index.html" })
      if (/^\/[\w.-]+$/.test(key) && fs.existsSync(dir + key))
        return route.fulfill({ path: dir + key })
      return route.fulfill({ status: 404 })
    })
    await page.goto(url)
    return page
  }
  function emit(event) {
    const { type, properties } = structuredClone(event)
    const { info, part } = properties
    if (info) {
      const target = history.find((m) => m.info.id === info.id) ?? { parts: [] }
      info.sessionID = sessionID
      info.time = target.info?.time ?? { created: Date.now() }
      if (!target.info) history.push(target)
      target.info = info
    } else if (part) {
      part.sessionID = sessionID
      history.find((m) => m.info.id === part.messageID).parts.push(part)
    } else properties.sessionID = sessionID
    for (const tab of pages)
      tab.socket.send(JSON.stringify({ type, properties }))
  }
  function running(value) {
    busy = value
    emit({
      type: "session.status",
      properties: { status: { type: busy ? "busy" : "idle" } },
    })
  }
  const state = async (page, name) => {
    await page.locator('.ob-context-meter[data-state="' + name + '"]').waitFor()
    assert.equal(await page.locator(".ob-context-meter").count(), 1)
  }
  try {
    const main = await open(1440, "en")
    await state(main, "normal")
    const meter = main.locator(".ob-context-meter")
    await meter.focus()
    await main
      .getByText(/7,900 \/ 10,000 tokens/)
      .first()
      .waitFor()
    await main.keyboard.press("Escape")
    const warn = structuredClone(trace[0])
    warn.properties.info.tokens.total = 8000
    emit(warn)
    await state(main, "warning")
    const color = () => meter.evaluate((el) => getComputedStyle(el).color)
    const amber = await color()
    running(true)
    emit(trace[0])
    await state(main, "full")
    const red = await color()
    assert.notEqual(red, amber)
    assert.ok(
      await meter.evaluate((el) => {
        const [r, g, b] = getComputedStyle(el).color.match(/\d+/g).map(Number)
        return r > g && r > b && el.querySelector('circle[fill="currentColor"]')
      }),
    )
    for (const event of trace.slice(1, 4)) emit(event)
    await state(main, "automatic")
    assert.equal(await color(), red)
    const input = main.locator(".ob-composer-field textarea").first()
    await input.fill("Queue after summary")
    await input.press("Enter")
    await main.waitForFunction(
      () => document.querySelector(".ob-composer-field textarea").value === "",
    )
    assert.equal(posts.filter((k) => k === queue).length, 1)
    const mobile = await open(375, "fr")
    await mobile.reload()
    await state(mobile, "automatic")
    await mobile
      .getByText("Compactage de la conversation…", { exact: true })
      .first()
      .waitFor()
    assert.ok(await mobile.locator(".ob-composer-stop").first().isVisible())
    await mobile.locator(".ob-context-meter").click()
    await mobile.keyboard.press("Escape")
    assert.ok(
      await mobile.locator(".ob-context-meter").evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return (
          rect.left >= 0 &&
          rect.right <= innerWidth &&
          rect.bottom <= innerHeight
        )
      }),
    )
    emit(trace[4])
    await state(main, "pending")
    for (const event of trace.slice(5, 8)) emit(event)
    running(false)
    emit(trace[8])
    for (const { page } of pages) {
      await state(page, "normal")
      assert.match(
        await page.locator(".ob-context-meter").getAttribute("aria-label"),
        /15%/,
      )
      assert.equal(
        await page
          .getByText("Keep this task visible.", { exact: true })
          .count(),
        1,
      )
    }
    assert.equal(
      posts.filter(
        (k) => k.endsWith("/prompt_async") || k.endsWith("/summarize"),
      ).length,
      0,
    )
    for (const failure of ["APIError", "MessageAbortedError"]) {
      running(true)
      const cycle = JSON.parse(
        JSON.stringify(trace.slice(1, 5))
          .replaceAll("msg_request", "msg_request_" + failure)
          .replaceAll("msg_summary", "msg_summary_" + failure),
      )
      for (const event of cycle.slice(0, 3)) emit(event)
      await state(main, "automatic")
      if (failure === "MessageAbortedError") {
        await Promise.all([
          main.waitForResponse((r) => r.url().endsWith("/abort")),
          main.locator(".ob-composer-stop:visible").click(),
        ])
        assert.equal(posts.filter((k) => k.endsWith("/abort")).length, 1)
      }
      const failed = cycle.at(-1)
      failed.properties.info.error = { name: failure }
      emit(failed)
      running(false)
      await state(main, failure === "APIError" ? "failed" : "stopped")
      const recovered = structuredClone(trace[7])
      recovered.properties.info.id = "msg_recovered_" + failure
      emit(recovered)
      await state(main, "normal")
    }
    assert.equal(prompts.length, 0)
    for (const { page } of pages) await page.close()
    pages.clear()
    sandbox = true
    busy = true
    history = structuredClone([original, sample])
    const box = await open(390, "en")
    await state(box, "normal")
    const draft = box.locator(".ob-composer-field textarea").first()
    await box.locator('.ob-composer input[type="file"]').setInputFiles({
      name: "note.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("note"),
    })
    await box.locator(".ob-join-files").waitFor()
    await draft.fill("Keep this draft")
    await draft.press("Enter")
    await box.getByText(/send this draft when the sandbox is idle/).waitFor()
    assert.equal(await draft.inputValue(), "Keep this draft")
    assert.ok(await box.locator(".ob-join-files").isVisible())
    assert.equal(prompts.length, 0)
    running(false)
    await box
      .getByText(/send this draft when the sandbox is idle/)
      .waitFor({ state: "hidden" })
    await draft.press("Enter")
    await box.waitForFunction(
      () => document.querySelector(".ob-composer-field textarea").value === "",
    )
    assert.equal(posts.filter((k) => k.endsWith("/prompt_async")).length, 1)
    assert.equal(posts.filter((k) => k === queue).length, 1)
    assert.ok(JSON.stringify(prompts[0]).includes("note.txt"))
    assert.deepEqual(errors, [])
    console.log("Chat context replay passed")
  } catch (error) {
    console.error(errors, posts)
    for (const { page } of pages)
      console.error(
        (await page.locator("body").innerText()).slice(-650),
        await page
          .locator(".ob-context-meter")
          .first()
          .getAttribute("aria-label", { timeout: 500 })
          .catch(() => null),
      )
    throw error
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
