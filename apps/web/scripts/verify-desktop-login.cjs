// Local browser check with the pinned noVNC client, disposable X11 display
// and an offline input target. No live website, user profile or account.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const { chromium } = require("playwright-core")
const fixture = require("../../../scripts/mobile-vnc-fixture.cjs")
const executablePath =
  process.env.CHROMIUM_EXECUTABLE_PATH || "/usr/bin/google-chrome"
const base = "https://viewer.test"
const legacyWire = "desktop/view/websockify?token=ses_test&login=q1"

async function check(dir, browser, desktop, phone, flow) {
  const wire = phone ? `${legacyWire}&epoch=${crypto.randomUUID()}` : legacyWire
  const ai = flow === "chatgpt"
  const aiLogin = ai ? { origins: ["https://auth.openai.com"] } : undefined
  const steam = flow === "steam"
  const combined = steam || flow === "combined"
  const success = flow !== "fallback"
  const { WebsiteViewer, websiteViewerSocket } = require(
    path.join(dir, "viewer.cjs"),
  )
  const page = await browser.newPage({
    viewport: phone
      ? { width: 360, height: 760 }
      : { width: 1240, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  })
  page.setDefaultTimeout(15000)
  let sockets = 0
  // Exercise the real ticket and acknowledged-frame protocol against local
  // pixels. The simulated provider never reads a real profile or account.
  const db = {}
  const bounds = [{ x: 40, y: 16, width: 400, height: 80 }]
  if (combined) bounds.push({ ...bounds[0], y: 120 })
  const image = await page.evaluate((boxes) => {
    const canvas = document.createElement("canvas")
    canvas.width = 480
    canvas.height = 216
    const context = canvas.getContext("2d")
    boxes.forEach(({ x, y, width, height }, i) => {
      context.fillStyle = i ? "lime" : "white"
      context.fillRect(x, y, width, height)
    })
    return canvas.toDataURL("image/jpeg").split(",")[1]
  }, bounds)
  let step = { state: "ready" }
  let viewer, statusGate
  const holdStatus = () => ({
    started: Promise.withResolvers(),
    release: Promise.withResolvers(),
  })
  const guided = (stage, attemptsUsed = 0) => ({
    state: "guided",
    stage,
    attemptsUsed,
    revision: stage + attemptsUsed,
    identifier: steam ? "username" : ai ? "email" : "email_or_phone",
  })
  const review = () => ({
    state: "review",
    revision: "account",
    image,
    attemptsUsed: 0,
  })
  const errors = []
  const actions = []
  let checked = 0
  const expectActions = (...expected) => {
    assert.deepEqual(actions.slice(checked), expected)
    checked = actions.length
  }
  const discarded = []
  const inputs = []
  const doubleClick = Promise.withResolvers()
  const cancelResponse = Promise.withResolvers()
  page.on("pageerror", (error) => errors.push(error.name))
  await page.routeWebSocket("**/*", (socket) => {
    if (socket.url() === "wss://viewer.test/api/questions/website-viewer") {
      const server = websiteViewerSocket(db, "owner", "session")
      socket.onMessage((payload) => server.message(payload))
      socket.onClose(() => server.close())
      server.open({
        send(payload) {
          socket.send(payload)
          return 1
        },
        getBufferedAmount: () => 0,
        close: (code) => socket.close({ code }),
      })
      return
    }
    if (
      socket.url() !== `wss://viewer.test/${wire}` ||
      step.state !== "desktop" ||
      step.attemptsUsed !== 2
    ) {
      errors.push("unexpected viewer socket")
      return socket.close()
    }
    sockets++
    desktop.connect(socket)
  })
  // Expose the Playwright socket adapter the same way a native socket is
  // exposed to noVNC's websock.js (see verify-mobile-vnc.cjs).
  await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args)
        for (const key of [
          "send",
          "close",
          "binaryType",
          "onerror",
          "onmessage",
          "onopen",
          "protocol",
          "readyState",
        ]) {
          let proto = Object.getPrototypeOf(this)
          while (proto && !Object.hasOwn(proto, key))
            proto = Object.getPrototypeOf(proto)
          if (proto)
            Object.defineProperty(this, key, {
              ...Object.getOwnPropertyDescriptor(proto, key),
              enumerable: true,
            })
        }
      }
    }
  })
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const key = url.pathname
    if (url.origin !== base) return route.abort()
    if (key.startsWith("/desktop/view/")) {
      const file = key.slice(14)
      if (file === "package.json")
        return route.fulfill({ json: { version: "fixture" } })
      const location = path.resolve(desktop.assets, file)
      if (
        !location.startsWith(desktop.assets + path.sep) ||
        !fs.existsSync(location) ||
        !fs.statSync(location).isFile()
      )
        return route.fulfill({ status: 404 })
      return route.fulfill({ path: location })
    }
    if (key === "/api/desktop/chrome-profiles") return route.fulfill({ json: { enabled: false } })
    if (key === "/api/questions/q1/website") {
      const body = request.postDataJSON()
      const { action, revision } = body
      actions.push(action)
      if (statusGate && action === "status") {
        statusGate.started.resolve()
        await statusGate.release.promise
      }
      const fields =
        action === "attach"
          ? ["action", "en", "revision"]
          : action === "commit"
            ? ["action", "epoch", "revision", "sequence"]
            : ["refresh", "review", "back", "finish", "sendCode"].includes(
                  action,
                )
              ? ["action", "revision"]
              : ["action"]
      if (
        request.headers()["x-open-bot-desktop-login"] !== "1" ||
        request.headers()["x-open-bot-website-viewer"] !== "1" ||
        Object.keys(body).sort().join() !== fields.join() ||
        (fields.includes("revision") && revision !== step.revision)
      )
        errors.push("unexpected owner request")
      if (action === "open")
        step =
          flow === "uncertain"
            ? {
                state: "unsupported",
                reason: "changed",
                revision: "check",
                attemptsUsed: 0,
              }
            : guided(combined ? "credentials" : "username")
      if (action === "sendCode") {
        if (!ai || step.state !== "aiCode")
          errors.push("unexpected code request")
        statusGate = holdStatus()
        step = { state: "checking", reason: "aiInbox" }
      }
      if (action === "attach") {
        const { stage } = step
        if (step.state !== "guided" || body.en !== !phone)
          errors.push("unexpected attach")
        const roles = combined ? ["username", "password"] : [stage]
        let active = roles[0]
        const labels = {
          username: steam ? "Username" : ai ? "Email" : "Email or phone",
          password: "Password",
          code: "Verification code",
        }
        viewer = new WebsiteViewer({
          db,
          owner: "owner",
          session: "session",
          stage,
          en: body.en,
          readOnly: false,
          current: () => step.revision === revision,
          blocked: () => errors.push("viewer blocked"),
          disconnected() {},
          chrome: {
            async run(command) {
              if (command.manual) errors.push("unexpected manual viewer")
              if (command.action === "discardEditor") discarded.push(stage)
              if (command.action === "input") {
                const event = command.event
                if (event.type === "focus" && roles.includes(event.id)) {
                  active = event.id
                  inputs.push(`focus ${active}`)
                  if (combined && phone)
                    await new Promise((resolve) => setTimeout(resolve, 400))
                } else if (event.type === "key") inputs.push(active)
                else if (event.type === "paste") inputs.push(`paste ${active}`)
                else errors.push("unexpected input")
                // Drop the first connection before acknowledging a keystroke.
                // No part of this input should be replayed on the new socket.
                if (flow === "recovery" && inputs.length === 1) viewer.close()
              }
              return {
                image,
                generation: `${revision}:${active}`,
                controls: roles.map((role, i) => ({
                  id: role,
                  role,
                  label: labels[role],
                  focused: role === active,
                  ...bounds[i],
                })),
              }
            },
          },
        })
        return route.fulfill({
          json: { state: "ticket", ticket: viewer.ticket },
        })
      }
      if (action === "commit") {
        // Keep the response pending through both clicks on the first step.
        if (!phone) await doubleClick.promise
        const active = combined ? "password" : step.stage
        if (
          body.sequence !== (combined ? 3 : 1) ||
          viewer.take(body.epoch, body.sequence) !== `${revision}:${active}`
        )
          errors.push("invalid viewer receipt")
        if (success) {
          // Simulate phone approval only after the owner sees the prompt.
          if (steam) statusGate = holdStatus()
          step =
            step.stage === "username"
              ? ai
                ? { state: "aiCode", revision: "send-code", attemptsUsed: 0 }
                : guided("password")
              : step.stage === "password" || steam
                ? { state: "checking", reason: "device" }
                : review()
        } else {
          step =
            step.attemptsUsed === 0
              ? { ...guided("username", 1), reason: "identifier" }
              : {
                  state: "desktop",
                  revision: "fallback",
                  reason: "identifier",
                  attemptsUsed: 2,
                  path: wire,
                }
        }
      }
      if (action === "status" && step.state === "checking")
        step = steam ? review() : guided("code")
      if (action === "refresh") {
        if (step.reason === "changed")
          step = { ...step, reason: "unconfirmed", revision: "final" }
        else {
          if (step.state !== "review") errors.push("unexpected refresh")
          step = { ...step, revision: "account-refresh" }
        }
      }
      if (action === "cancel") {
        if (flow === "cancel") await cancelResponse.promise
        step = { state: "cancelled" }
      }
      if (action === "review") {
        if (step.state !== "desktop") errors.push("unexpected review")
        step =
          actions.filter((x) => x === "review").length === 1
            ? {
                ...step,
                revision: "fallback-refresh",
                reason: "stillSigningIn",
              }
            : { ...review(), attemptsUsed: 2 }
      }
      if (action === "back") {
        if (step.state !== "review" || step.attemptsUsed !== 2)
          errors.push("unexpected return")
        step = {
          state: "desktop",
          path: wire,
          attemptsUsed: 2,
          revision: "back",
          reason: "returned",
        }
      }
      if (action === "finish") {
        if (step.state !== "review") errors.push("unexpected handback")
        step = { state: "completed" }
        if (phone && !success) return route.abort("failed")
      }
      return route.fulfill({ json: { ...step, aiLogin } })
    }
    if (key.startsWith("/api/")) errors.push("unexpected endpoint")
    if (key === "/owner.js" || key === "/owner.css")
      return route.fulfill({ path: path.join(dir, key) })
    return route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/owner.css"><div id="root"></div><script src="/owner.js"></script>',
    })
  })
  try {
    const [query, site] = {
      chatgpt: ["?chatgpt", "ChatGPT"],
      steam: ["?steam", "Steam Store"],
      combined: ["?facebook", "Facebook"],
      uncertain: ["?facebook", "Facebook"],
    }[flow] ?? ["", phone ? "Google" : "Amazon Canada"]
    await page.goto(`${base}/${phone ? "fr" : "en"}${query}`)
    let card = page.locator("article").first()
    const dialog = page.locator("dialog.ob-connect-dialog[open]")
    const button = (scope, en, fr) =>
      scope.getByRole("button", { name: phone ? fr : en, exact: true })
    const activate = (target) => (phone ? target.tap() : target.click())
    const choose = (en, fr) => activate(button(dialog, en, fr))
    const forbidden = page.locator(
      "input, textarea, [contenteditable=true], " +
        ":is(.ob-private-viewer, [data-private-control], [data-private-action], " +
        "canvas, img.ob-private-account, iframe):not(dialog.ob-connect-dialog[open] *)",
    )
    const launch = async (en, fr) => {
      const trigger = button(card, en, fr)
      await trigger.waitFor()
      assert.equal(await page.locator("dialog[open]").count(), 0)
      assert.equal(await forbidden.count(), 0)
      assert.ok(
        await card.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      )
      await activate(trigger)
      return dialog.elementHandle()
    }
    let current = await launch(`Connect to ${site}`, `Se connecter à ${site}`)
    const checkDialog = async () => {
      // Chat and Request Center both render the question. Neither copy may
      // mount a second viewer, even if the other card is hidden.
      assert.equal(await page.locator("dialog[open]").count(), 1)
      assert.equal(await forbidden.count(), 0)
      assert.ok(
        await dialog.evaluate(
          (el, original) => el === original && el.matches(":modal"),
          current,
        ),
      )
      assert.ok(
        await dialog.evaluate((el) => {
          const rect = el.getBoundingClientRect()
          const footer = el.querySelector(".ob-connect-end")
          return (
            (!footer ||
              rect.bottom - footer.getBoundingClientRect().bottom <= 20) &&
            el.scrollWidth <= el.clientWidth + 1 &&
            rect.left >= -1 &&
            rect.right <= window.innerWidth + 1 &&
            rect.top >= -1 &&
            rect.bottom <= window.innerHeight + 1
          )
        }),
        "The connection dialog must fit within the viewport",
      )
    }
    if (flow === "uncertain") {
      const check = button(dialog, "Check status", "Vérifier l’état")
      await check.waitFor()
      await checkDialog()
      assert.equal(await dialog.getByRole("alert").count(), 0)
      assert.equal(await dialog.locator("canvas, iframe, input").count(), 0)
      await activate(check)
      await dialog.getByRole("alert").waitFor()
      assert.equal(await check.count(), 0)
      await checkDialog()
      await choose("Cancel", "Annuler")
      await page.getByText("Done").waitFor()
      assert.deepEqual(actions, ["status", "open", "refresh", "cancel"])
      assert.deepEqual(errors, [])
      assert.equal(sockets, 0)
      return
    }
    const field = (stage) =>
      dialog.locator(`button[data-active-field=${stage}]`)
    const commit = dialog.locator("[data-private-action=commit]")
    const warning = dialog.getByText(
      phone ? /dernière modification/ : /last change may be missing/,
    )
    const checkedField = button(
      dialog,
      "I checked the field",
      "J’ai vérifié le champ",
    )
    const touchKey = (key) =>
      dialog.locator(".ob-private-keys").getByText(key, { exact: true })
    const delayedPaste = async (target) => {
      // Hold one fake read through another click and an Enter press.
      const clipboard = await page.evaluateHandle(() => {
        const pending = Promise.withResolvers()
        const mock = {
          reads: 0,
          readText() {
            this.reads++
            return pending.promise
          },
          release: () => pending.resolve("a"),
        }
        Object.defineProperty(navigator, "clipboard", { value: mock })
        return mock
      })
      const paste = button(dialog, "Paste", "Coller")
      await activate(paste)
      assert.ok(await commit.isDisabled())
      assert.ok(await paste.isDisabled())
      await paste.click({ force: true })
      await target.press("Enter")
      await commit.click({ force: true })
      assert.equal(await clipboard.evaluate((mock) => mock.reads), 1)
      assert.deepEqual(inputs, [])
      expectActions()
      await clipboard.evaluate((mock) => mock.release())
      await commit.and(dialog.locator(":enabled")).waitFor()
    }
    const edit = async (stage, key) => {
      const names = {
        username: steam
          ? ["Steam account name", "Nom de compte Steam"]
          : ai
            ? ["Email", "Courriel"]
            : ["Email or phone", "Courriel ou téléphone"],
        password: steam
          ? ["Steam password", "Mot de passe Steam"]
          : [`${site} password`, `Mot de passe ${site}`],
        code: ["Verification code", "Code de vérification"],
      }
      const named = button(dialog, ...names[stage])
      const switching = combined && stage === "password"
      if (switching) await activate(named)
      const target = field(stage)
      if (switching && phone) {
        // Tap during the delayed focus acknowledgement, without Playwright
        // waiting for the key to be enabled. Never replay that missed key.
        const { x, y, width, height } = await touchKey("x").boundingBox()
        await page.touchscreen.tap(x + width / 2, y + height / 2)
        await checkedField.waitFor()
        await target.waitFor()
        assert.ok(await commit.isDisabled())
        assert.deepEqual(inputs, ["username", "focus password"])
        await activate(checkedField)
        assert.ok(await commit.isEnabled())
      }
      await target.waitFor()
      await checkDialog()
      assert.equal(await page.locator("iframe").count(), 0)
      assert.equal(sockets, 0)
      assert.equal(
        await dialog.locator("[data-private-control]").count(),
        bounds.length,
      )
      assert.equal(await dialog.locator("canvas").count(), bounds.length)
      assert.equal(await dialog.locator("[data-active-field]").count(), 1)
      const box = bounds[switching ? 1 : 0]
      assert.deepEqual(
        await target.locator("canvas").evaluate((canvas) => {
          const [red, green] = canvas
            .getContext("2d")
            .getImageData(4, 4, 1, 1).data
          return [canvas.width, canvas.height, red > 230, green > 230]
        }),
        [box.width, box.height, !switching, true],
        "Only the selected field's pixels should appear in its canvas",
      )
      assert.equal(await dialog.locator(".ob-private-primary").count(), 1)
      assert.ok(
        await commit.and(dialog.locator(".ob-private-primary")).isVisible(),
      )
      assert.equal(await named.count(), 1)
      assert.ok(await named.and(target).isVisible())
      const tools = [
        button(dialog, "Keyboard", "Clavier"),
        button(dialog, "Paste", "Coller"),
        button(dialog, "Zoom", "Agrandir"),
      ]
      for (const tool of tools) {
        assert.ok(await tool.isVisible())
        assert.ok((await tool.boundingBox()).height >= 44)
      }
      assert.ok(
        (await commit.boundingBox()).width >=
          (await target.boundingBox()).width - 1,
      )
      if (!inputs.length && flow === "fallback") {
        await delayedPaste(target)
        return
      }
      if (!switching) await activate(target)
      if (phone) {
        await touchKey(key).tap()
        await checkDialog()
      } else if (combined && stage === "username") {
        // A status read initiated by a second card cannot disable the
        // focused field or silently drop the owner's next character.
        statusGate = holdStatus()
        await page.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        )
        await statusGate.started.promise
        assert.ok(await target.and(page.locator(":focus")).isVisible())
        assert.ok(await target.isEnabled())
        await page.keyboard.type(key)
        statusGate.release.resolve()
        statusGate = undefined
        expectActions("status")
      } else await page.keyboard.type(key)
    }
    const submit = async (stage) => {
      assert.ok(await commit.isEnabled())
      const original = await field(stage).elementHandle()
      if (!phone && !actions.includes("commit")) {
        try {
          await commit.dblclick()
          await commit.getByText(/Checking your .* sign-in/).waitFor()
          assert.ok(await commit.isDisabled())
        } finally {
          doubleClick.resolve()
        }
      } else await activate(commit)
      await original.waitForElementState("hidden")
    }
    const enter = async (stage, key = "a") => {
      await edit(stage, key)
      await submit(stage)
    }
    await field("username").waitFor()
    expectActions("status", "open", "attach")
    if (flow === "cancel") {
      await choose("Cancel", "Annuler")
      await dialog
        .getByText(
          phone ? "Annulation de la demande…" : "Cancelling sign-in request…",
        )
        .waitFor()
      assert.doesNotMatch(
        await dialog.innerText(),
        /Checking your|Vérification de la connexion/,
      )
      assert.equal(await dialog.locator("canvas, iframe, input").count(), 0)
      assert.deepEqual(inputs, [])
      cancelResponse.resolve()
      await page.getByText("Done").waitFor()
      expectActions("cancel")
      assert.deepEqual(errors, [])
      return
    }
    if (phone && flow === "combined") {
      // Exercise a short window with large text, the touch keyboard and
      // magnified fields. Scrolling must stay inside the connection dialog.
      const size = page.viewportSize()
      await page.setViewportSize({ width: 320, height: 440 })
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "200%"
      })
      await choose("Keyboard", "Clavier")
      await choose("Zoom", "Agrandir")
      await checkDialog()
      for (const action of [commit, button(dialog, "Cancel", "Annuler")]) {
        await action.scrollIntoViewIfNeeded()
        assert.ok(
          await action.evaluate((el) => {
            const r = el.getBoundingClientRect()
            return r.top >= 0 && r.bottom <= innerHeight && r.height >= 44
          }),
        )
      }
      await choose("Fit", "Ajuster")
      await choose("Keyboard", "Clavier")
      await page.evaluate(() => {
        document.documentElement.style.fontSize = ""
      })
      await page.setViewportSize(size)
    }
    if (flow === "recovery") {
      await edit("username", "x")
      await warning.waitFor()
      expectActions("status", "attach")
      const stillBlocked = async () => {
        assert.ok(await warning.isVisible())
        assert.ok(await checkedField.isVisible())
        assert.ok(await commit.isDisabled())
        await field("username").press("Enter")
        await commit.click({ force: true })
        expectActions()
      }
      await stillBlocked()
      // Neither a denied clipboard read nor an empty paste confirms that
      // the last input arrived. Do not read the host's real clipboard.
      await page.evaluate((deny) => {
        Object.defineProperty(navigator, "clipboard", {
          value: {
            async readText() {
              if (deny) throw new DOMException("Denied", "NotAllowedError")
              return ""
            },
          },
        })
      }, !phone)
      await choose("Paste", "Coller")
      await dialog
        .getByText(phone ? /Impossible de coller/ : /Couldn’t paste/)
        .waitFor()
      await stillBlocked()
      assert.deepEqual(inputs, ["username"])
      assert.deepEqual(discarded, ["username"])
      // Move from Chat to the second rendering of the same request. Only
      // the check obligation follows the owner, never a queued input.
      await choose("Minimize", "Réduire")
      card = page.locator("article").last()
      await card.evaluate((node) => {
        node.parentElement.hidden = false
        document.querySelector("article").style.display = "none"
      })
      current = await launch("Resume sign-in", "Reprendre la connexion")
      await warning.waitFor()
      expectActions("status", "attach")
      await stillBlocked()
      await edit("username", "a")
      await stillBlocked()
      await activate(checkedField)
      expectActions()
      await submit("username")
    } else if (combined) {
      await edit("username", "a")
      await enter("password", "b")
    } else await enter("username")
    if (flow === "recovery") {
      // Closing releases the current viewer. Resume must check the existing
      // request and reattach at the password without resubmitting the name.
      await field("password").waitFor()
      expectActions("commit", "attach")
      await checkDialog()
      if (phone) await choose("Minimize", "Réduire")
      else {
        await page.keyboard.press("Escape")
        await button(card, "Resume sign-in", "Reprendre la connexion")
          .and(page.locator(":focus"))
          .waitFor()
      }
      current = await launch("Resume sign-in", "Reprendre la connexion")
      await field("password").waitFor()
      expectActions("status", "attach")
      // Simulate a suspended tab. A fresh status on return must precede
      // the next ticket, even when the active field stays the same.
      const visibility = (hidden) =>
        page.evaluate((value) => {
          Object.defineProperty(document, "hidden", {
            configurable: true,
            value,
          })
          document.dispatchEvent(new Event("visibilitychange"))
        }, hidden)
      const abandonedPaste =
        !phone &&
        (await page.evaluateHandle(() => {
          const pending = Promise.withResolvers()
          navigator.clipboard.readText = () => pending.promise
          return pending
        }))
      if (abandonedPaste) {
        await choose("Paste", "Coller")
        assert.ok(await commit.isDisabled())
      }
      await visibility(true)
      await field("password").waitFor({ state: "hidden" })
      assert.equal(await commit.isVisible(), false)
      assert.ok(
        await dialog
          .locator("canvas")
          .evaluateAll((nodes) =>
            nodes.every(
              (canvas) =>
                !canvas.width ||
                canvas.getContext("2d").getImageData(4, 4, 1, 1).data[3] === 0,
            ),
          ),
        "Private pixels must be cleared while the tab is hidden",
      )
      expectActions()
      if (abandonedPaste)
        await abandonedPaste.evaluate((pending) => pending.resolve("ignored"))
      if (phone) step = { ...step, revision: "password-wake" }
      await visibility(false)
      await field("password").waitFor()
      // With an unchanged revision the visibility check can complete before
      // the recovering viewer joins it. Permit only that extra read.
      if (!phone && actions.length - checked === 3)
        expectActions("status", "status", "attach")
      else expectActions("status", "attach")
      if (abandonedPaste) {
        await warning.waitFor()
        assert.ok(await commit.isDisabled())
        await activate(checkedField)
      } else {
        assert.equal(await checkedField.count(), 0)
      }
      await enter("password")
      assert.deepEqual(discarded, [
        "username",
        "username",
        "password",
        "password",
      ])
      await dialog
        .getByText(phone ? /Confirmez la connexion/ : /sign-in on your device/)
        .waitFor()
      await checkDialog()
      await enter("code", "7")
      expectActions("commit", "status", "attach", "commit")
    } else if (ai) {
      const sendCode = button(
        dialog,
        "Send a one-time code",
        "Envoyer un code à usage unique",
      )
      await sendCode.waitFor()
      expectActions("commit")
      await checkDialog()
      assert.equal(
        await dialog.locator(".ob-connect-address").textContent(),
        "https://chatgpt.com → https://auth.openai.com",
      )
      assert.equal(await page.locator("iframe, canvas, img").count(), 0)
      await activate(sendCode)
      await dialog
        .getByText(phone ? /Vérifiez vos courriels/ : /Check your email/)
        .waitFor()
      await checkDialog()
      assert.equal(await page.locator("iframe, canvas, img").count(), 0)
      statusGate.release.resolve()
      statusGate = undefined
      await enter("code", "7")
      expectActions("sendCode", "status", "attach", "commit")
    } else if (steam) {
      await dialog.getByText(/Steam Guard/).waitFor()
      await checkDialog()
      assert.equal(await page.locator("iframe, canvas, img").count(), 0)
      statusGate.release.resolve()
      statusGate = undefined
      await dialog.locator("img.ob-private-account").waitFor()
      expectActions("commit", "status")
    } else if (combined) {
      expectActions("commit")
    }
    if (success) {
      await dialog.locator("img.ob-private-account").waitFor()
      await checkDialog()
      assert.equal(await page.locator("iframe, input, canvas").count(), 0)
      assert.equal(actions.includes("finish"), false)
      assert.ok(
        await dialog
          .locator("h3")
          .evaluate((el) => el === document.activeElement),
      )
      await dialog
        .getByText(phone ? "Vérification du compte" : "Account review")
        .waitFor()
      assert.equal(
        await button(dialog, "Back to site", "Retour au site").count(),
        0,
      )
      await choose("Refresh", "Actualiser")
      await choose("Zoom in", "Agrandir")
      await choose("Fit", "Ajuster")
      await checkDialog()
      await choose("Use this account", "Utiliser ce compte")
      await page.getByText("Done").waitFor()
      assert.equal(await page.locator("dialog[open]").count(), 0)
      assert.equal(sockets, 0)
      assert.deepEqual(
        inputs,
        combined
          ? ["username", "focus password", "password"]
          : ai
            ? ["username", "code"]
            : ["username", "username", "password", "code"],
      )
      expectActions("refresh", "finish")
      assert.deepEqual(errors, [])
      console.log(
        phone ? "French touch" : "English desktop",
        site,
        "guided sign-in passed",
      )
      return
    }
    const retry = button(dialog, "Try again", "Réessayer")
    const fallback = button(
      dialog,
      `Continue on ${site}`,
      `Continuer sur ${site}`,
    )
    await dialog.getByText(phone ? /reste un essai/ : /one try left/).waitFor()
    await field("username").waitFor()
    await checkDialog()
    assert.match(
      await dialog.getByRole("alert").innerText(),
      phone ? /n’a pas reconnu/ : /didn’t recognize/,
    )
    assert.equal(await retry.count(), 0)
    assert.equal(await fallback.count(), 0)
    assert.equal(await page.locator("iframe").count(), 0)
    assert.equal(sockets, 0)
    expectActions("commit", "attach")
    await enter("username", "b")
    await dialog
      .getByText(
        phone ? /deux essais ont échoué/ : /Both sign-in attempts failed/,
      )
      .waitFor()
    await fallback.waitFor()
    expectActions("commit")
    await checkDialog()
    assert.equal(await retry.count(), 0)
    assert.equal(await page.locator("iframe, canvas").count(), 0)
    assert.equal(sockets, 0)
    await dialog
      .getByText(phone ? "Site complet" : "Full site", { exact: true })
      .waitFor()
    await activate(fallback)
    const inspect = button(dialog, "Review account", "Vérifier le compte")
    await dialog.locator("iframe:not([inert])").waitFor()
    await checkDialog()
    assert.equal(
      await dialog.locator(".ob-desktop-login-escape").isVisible(),
      !phone,
    )
    const frame = dialog.frameLocator("iframe")
    const canvas = frame.locator("#noVNC_container canvas")
    assert.equal(await page.locator("iframe").count(), 1)
    assert.equal(
      await frame.locator("#noVNC_control_bar_anchor").isVisible(),
      false,
    )
    assert.ok(
      await canvas.evaluate(
        () =>
          !window.UI.rfb.viewOnly &&
          !window.UI.rfb._listeners
            .get("clipboard")
            .has(window.UI.clipboardReceive),
      ),
    )
    // Confirm the disposable Chrome window has painted in the frame.
    await page
      .frames()
      .find((f) => f.url().includes("/desktop/view/vnc.html"))
      .waitForFunction(
        () =>
          document
            .querySelector("#noVNC_container canvas")
            ?.getContext("2d")
            ?.getImageData(960, 600, 1, 1).data[0] === 255,
      )
    const target = desktop.target.locator("input")
    await target.fill("")
    if (phone) {
      await dialog.getByText("Agrandir").tap()
      await dialog.getByText("Déplacer").tap()
      await dialog.getByText("Interagir").tap()
      await canvas.tap()
      await dialog.getByText("Clavier").tap()
      assert.ok(
        await frame
          .locator("#noVNC_keyboardinput")
          .evaluate((el) => el === document.activeElement),
      )
    } else await canvas.click()
    await page.keyboard.type("fixture")
    await desktop.target.waitForFunction(
      () => document.querySelector("input").value === "fixture",
    )
    await page.keyboard.press("Escape")
    assert.ok(await inspect.evaluate((el) => el === document.activeElement))
    await activate(inspect)
    await dialog.getByRole("alert").waitFor()
    await dialog.locator("iframe:not([inert])").waitFor()
    await checkDialog()
    await activate(inspect)
    await dialog.locator("img.ob-private-account").waitFor()
    await checkDialog()
    assert.equal(await page.locator("iframe").count(), 0)
    assert.equal(actions.includes("finish"), false)
    await choose("Back to site", "Retour au site")
    await dialog.locator("iframe:not([inert])").waitFor()
    assert.equal(await dialog.locator("img.ob-private-account").count(), 0)
    await activate(inspect)
    await dialog.locator("img.ob-private-account").waitFor()
    await checkDialog()
    await choose("Use this account", "Utiliser ce compte")
    if (phone) await choose("Check again", "Vérifier à nouveau")
    await page.getByText("Done").waitFor()
    assert.equal(await page.locator("dialog[open]").count(), 0)
    assert.equal(sockets, 3)
    assert.deepEqual(inputs, ["paste username", "username"])
    expectActions(
      "review",
      "review",
      "back",
      "review",
      "finish",
      ...(phone ? ["status"] : []),
    )
    assert.deepEqual(errors, [])
    console.log(phone ? "French touch" : "English desktop", "passed", {
      sockets,
      actions,
    })
  } catch (error) {
    console.error(await page.locator("body").innerText(), {
      sockets,
      actions,
      errors,
    })
    throw error
  } finally {
    cancelResponse.resolve()
    statusGate?.release.resolve()
    viewer?.close()
    await page.close()
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(__dirname, ".desktop-login-"))
  let desktop, browser
  try {
    const entry = path.join(dir, "owner.tsx")
    fs.writeFileSync(
      entry,
      `
import { createRoot } from "react-dom/client"
import { useState } from "react"
import "../../src/app.css"
import { DesktopWebsiteLogin } from "../../src/DesktopWebsiteLogin"
const en = location.pathname === "/en"
const item = { id:"q1", threadId:"ses_test", label:"Review account", expiresAt:Date.now()+900000,
  spec: {signIn:{chrome:true, ...(location.search === "?chatgpt"
    ? {desktop:"ChatGPT", origin:"https://chatgpt.com"}
    : location.search === "?steam"
    ? {desktop:"Steam Store", origin:"https://store.steampowered.com"}
    : location.search === "?facebook"
    ? {desktop:"Facebook", origin:"https://www.facebook.com"}
    : en
    ? {desktop:"Amazon Canada", origin:"https://www.amazon.ca"}
    : {desktop:"Google", origin:"https://accounts.google.com"})}} }
function App() {
  const [done,setDone] = useState(false)
  const card = <DesktopWebsiteLogin item={item} en={en} answered={()=>setDone(true)} />
  return done ? <p>Done</p> : <>{card}<div hidden>{card}</div></>
}
createRoot(document.querySelector("#root")).render(<App/>)
`,
    )
    execFileSync("bun", [
      "build",
      entry,
      "--outdir",
      dir,
      "--target",
      "browser",
      "--production",
    ])
    execFileSync("bun", [
      "build",
      path.resolve(__dirname, "../../control/src/website-viewer.ts"),
      "--target=node",
      "--format=cjs",
      "--outfile",
      path.join(dir, "viewer.cjs"),
    ])
    desktop = await fixture(dir, chromium, executablePath)
    browser = await chromium.launch({ executablePath })
    for (const phone of [false, true]) {
      for (const flow of [
        "cancel",
        "uncertain",
        "recovery",
        "combined",
        "steam",
        "chatgpt",
        "fallback",
      ])
        await check(dir, browser, desktop, phone, flow)
    }
  } finally {
    await browser?.close()
    await desktop?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
