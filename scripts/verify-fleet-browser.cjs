// The SSH fixture creates disposable sessions using these public test names.
const assert = require("node:assert/strict")
const { createHash } = require("node:crypto")
const { chromium } = require("playwright-core")

async function verify(origin) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  const browser = await chromium.launch({ channel: "chrome" })
  try {
    const errors = []
    const reactApp = process.argv[3] === "react"
    const interactiveApp = reactApp || process.argv[3] === "interactive"
    const workspaceReview = process.argv[3] === "workspaceReview"
    const workspace = workspaceReview || process.argv[3] === "workspace"
    const cookie = (value) => ({
      url: origin,
      name: "ob_session",
      value,
      httpOnly: true,
    })
    // Simulate a suspended tab without relying on headless window focus.
    const visibility = (page, hidden) =>
      page.evaluate((value) => {
        Object.defineProperty(document, "hidden", { configurable: true, value })
        document.dispatchEvent(new Event("visibilitychange"))
        return document.body.hidden
      }, hidden)
    const pixel = (page, rgb) =>
      page.waitForFunction((expected) => {
        const context = document
          .querySelector(".viewer canvas")
          ?.getContext("2d")
        if (!context) return false
        const gray = context.getImageData(256, 100, 1, 1).data
        if (![0, 1, 2].every((i) => Math.abs(gray[i] - 192) < 15)) return false
        const rgba = context.getImageData(10, 10, 1, 1).data
        return expected.every((value, i) => Math.abs(rgba[i] - value) < 35)
      }, rgb)
    const requestDraft = async (page, composer, message) => {
      const draft = page.getByLabel(/Draft for the operator/)
      await draft.waitFor()
      assert.equal(await composer.count(), 0)
      assert.equal(
        await page.getByRole("button", { name: "Send once" }).count(),
        0,
      )
      let sends = 0
      const count = (req) => {
        if (req.url() === `${origin}/fleet/send`) sends++
      }
      page.on("request", count)
      await draft.fill(message)
      await page.getByRole("button", { name: "Request review" }).click()
      await composer.waitFor()
      assert.equal(await composer.inputValue(), message)
      assert.equal(sends, 0)
      page.off("request", count)
    }
    const review = process.argv[3] === "review"
    if (review || process.argv[3] === "followups") {
      const compose = (page) =>
        page.getByRole("textbox", { name: /Exact approved message/ })
      const send = async (page, text) => {
        await compose(page).fill(text)
        await page.getByRole("button", { name: "Send once" }).click()
      }
      const picker = (page) => page.locator('input[type="file"]')
      const notes = (owner) => ({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from(`test upload ${owner} 🌍\n`.repeat(6000)),
      })
      const after = {
        name: "after.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("after"),
      }
      const begin = async (owner) => {
        const page = await browser.newPage({ locale: "en-US" })
        page.on("pageerror", (error) => errors.push(error))
        await page.context().addCookies([cookie(owner)])
        await page.goto(origin)
        await page.getByRole("button", { name: owner, exact: true }).click()
        const confirmed =
          owner === "alice" &&
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/fleet/session" &&
              response.status() === 204 &&
              !!response.request().headers()["x-ob-receipt"],
          )
        if (review && owner === "alice")
          await requestDraft(page, compose(page), "Bonjour alice 🌍")
        await compose(page).waitFor()
        if (owner === "bob" && !review)
          await picker(page).setInputFiles(notes(owner))
        else assert.equal(await picker(page).count(), 0)
        await send(page, `Bonjour ${owner} 🌍`)
        if (owner === "bob") {
          await page.getByText(/Submission unconfirmed/).waitFor()
          await page.getByRole("button", { name: "Refresh messages" }).click()
        } else {
          await confirmed
          await page.getByText(/Submitted/).waitFor()
        }
        await page.getByText(`Reply to ${owner}`, { exact: true }).waitFor()
        return page
      }
      const [alice, bob] = await Promise.all([begin("alice"), begin("bob")])
      if (review) {
        let sends = 0
        alice.on("request", (req) => {
          if (req.url() === `${origin}/fleet/send`) sends++
        })
        const proposal = alice.getByLabel(/Draft for the operator/)
        const request = alice.getByRole("button", { name: "Request review" })
        assert.equal(await bob.getByLabel(/Draft for the operator/).count(), 0)
        for (const oversized of ["a".repeat(1025), "🌍".repeat(300)]) {
          await proposal.fill(oversized)
          assert.equal(await proposal.inputValue(), oversized)
          assert.equal(await request.isDisabled(), true)
        }
        await proposal.fill("Decline this draft")
        await request.click()
        await alice.getByText(/Draft not approved/).waitFor()
        await proposal.fill("Merci 🌍")
        await request.click()
        await compose(alice).waitFor()
        assert.equal(await compose(alice).inputValue(), "Merci 🌍")
        assert.equal(
          await alice
            .locator(".log")
            .getByText("Merci 🌍", { exact: true })
            .count(),
          0,
        )
        assert.equal(sends, 0)
        await send(alice, "Edited")
        await alice.getByRole("alert").waitFor()
        await send(alice, "Merci 🌍")
        await alice
          .locator(".log")
          .getByText("Merci 🌍", { exact: true })
          .waitFor()
        assert.equal(sends, 2)
        assert.deepEqual(errors, [])
        return
      }
      process.stdout.write("review\n")
      await compose(alice).waitFor({ timeout: 10000 })
      assert.equal(await compose(alice).inputValue(), "")
      assert.equal(
        await alice
          .locator(".log")
          .evaluate(
            (log) => log.scrollHeight - log.clientHeight - log.scrollTop < 32,
          ),
        true,
      )
      assert.equal(await compose(bob).count(), 0)
      // A delayed send from the original page must not spend the next grant.
      assert.equal(
        await alice.evaluate(async () => {
          const meta = (name) =>
            document.querySelector(`meta[name="${name}"]`).content
          const { turnKey, thread } = JSON.parse(
            decodeURIComponent(meta("ob-turn")),
          )
          return (
            await fetch("/fleet/send", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-ob-fleet": meta("ob-fleet"),
                "x-ob-turn": turnKey,
                "x-ob-thread": thread,
              },
              body: JSON.stringify({
                parts: [{ type: "text", text: "Merci alice" }],
              }),
            })
          ).status
        }),
        409,
      )
      const first = alice.getByLabel("Approved file 1 of 2")
      const second = alice.getByLabel("Approved file 2 of 2")
      const button = alice.getByRole("button", { name: "Send once" })
      await first.setInputFiles(after)
      assert.equal(await button.isDisabled(), true)
      // Check the combined limit locally without submitting the boundary files.
      const large = (extra) => ({
        name: "limit.txt",
        mimeType: "text/plain",
        buffer: Buffer.alloc(4 * 1024 * 1024 - after.buffer.length + extra, 97),
      })
      await second.setInputFiles(after)
      await first.setInputFiles(large(1))
      await alice.getByText(/Check file sizes/).waitFor()
      assert.equal(await button.isDisabled(), true)
      await first.setInputFiles(large(0))
      await button.click({ trial: true })
      // Both a reversed pair and an equal-length edit must be rejected
      // before any file or prompt reaches the assigned desktop.
      for (const [one, two] of [
        [after, notes("alice")],
        [notes("other"), after],
      ]) {
        await first.setInputFiles(one)
        await second.setInputFiles(two)
        const rejected = alice.waitForResponse(
          (r) => r.url() === `${origin}/fleet/send` && r.status() === 400,
        )
        await button.click()
        await rejected
        await alice.getByText(/select the exact files again/).waitFor()
        assert.equal(await first.inputValue(), "")
        assert.equal(await second.inputValue(), "")
      }
      await second.setInputFiles(after)
      await first.setInputFiles(notes("alice"))
      const sent = alice.waitForResponse(
        (r) => r.url() === `${origin}/fleet/send`,
      )
      await button.click()
      const acknowledgement = await sent
      assert.equal(acknowledgement.status(), 204)
      assert.ok(acknowledgement.headers()["x-ob-receipt"])
      await alice.getByText(/Submitted/).waitFor()
      await alice.getByText(/^Joined file:/).waitFor()
      await alice.reload()
      await alice.getByRole("button", { name: "alice", exact: true }).click()
      await alice.getByText(/^Joined file:/).waitFor()
      assert.equal(await picker(alice).count(), 0)
      assert.equal(await compose(alice).count(), 0)
      assert.deepEqual(errors, [])
      return
    }

    const searchMemory = async (page, owner) => {
      await page.getByRole("button", { name: "OpenViking" }).click()
      await page.getByRole("searchbox").fill("salut 🌍")
      await page.getByRole("button", { name: "Search", exact: true }).click()
      await page.getByText(owner, { exact: true }).waitFor()
      assert.deepEqual(await page.locator("article p").allTextContents(), [
        owner,
      ])
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        false,
      )
    }
    const open = async (owner) => {
      const page = await browser.newPage({
        locale: "en-US",
        viewport:
          owner === "bob"
            ? { width: 390, height: 844 }
            : { width: 1240, height: 800 },
      })
      page.setDefaultTimeout(8000)
      page.on("pageerror", (error) => errors.push(error))
      const interactiveDesktop =
        process.argv[3] === "desktop" || (workspace && owner === "alice")
      if (interactiveDesktop) {
        await page.addInitScript(() => {
          window.blocked = []
          document.addEventListener("securitypolicyviolation", (event) =>
            window.blocked.push(event.effectiveDirective),
          )
        })
      }
      await page.context().addCookies([cookie(owner)])
      assert.equal((await page.goto(origin)).status(), 200)
      if (workspace) {
        const denied = await page.evaluate(async (screen) => {
          const key = document.querySelector('meta[name="ob-fleet"]').content
          const path = screen ? "/fleet/send" : "/fleet/screen"
          const body = screen
            ? { parts: [{ type: "text", text: "Bonjour bob 🌍" }] }
            : { sessionId: "ses_demo" }
          return (
            await fetch(path, {
              method: "POST",
              headers: {
                "x-ob-thread": "ses_demo",
                "x-ob-fleet": key,
                "content-type": "application/json",
              },
              body: JSON.stringify(body),
            })
          ).status
        }, interactiveDesktop)
        assert.equal(denied, 403)
        assert.equal(
          await page.locator('meta[name="ob-turn"]').count(),
          interactiveDesktop ? 0 : 1,
        )
        assert.equal(
          await page.locator('meta[name="ob-screen"]').count(),
          interactiveDesktop ? 1 : 0,
        )
        if (interactiveDesktop) await searchMemory(page, owner)
        else {
          assert.equal(
            await page.evaluate(
              async () => (await fetch("/desktop/view/core/rfb.js")).status,
            ),
            403,
          )
        }
      }
      const app = page.getByRole("button", { name: "App", exact: true })
      if (interactiveApp) {
        const run = page.getByRole("button", { name: "Run app" })
        const frame = page.locator('iframe[title="report / report"]')
        await app.click()
        await run.waitFor()
        assert.equal(await page.locator("iframe").count(), 0)
        const loaded = page.waitForResponse((r) =>
          new URL(r.url()).pathname.startsWith("/api/pages/_frame/"),
        )
        await run.click()
        const response = await loaded
        assert.equal(response.status(), 200)
        const script = await frame
          .contentFrame()
          .locator(reactApp ? 'script[type="module"]' : "output + script")
          .textContent()
        const digest = createHash("sha256").update(script).digest("base64")
        assert.equal(
          response.headers()["content-security-policy"],
          `sandbox allow-scripts; default-src 'none'; script-src 'sha256-${digest}'; script-src-attr 'none'; worker-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`,
        )
        assert.deepEqual(await response.headerValues("set-cookie"), [])
        assert.equal(await frame.getAttribute("sandbox"), "allow-scripts")
        assert.equal(await frame.evaluate((el) => el.contentDocument), null)
        const inside = frame.contentFrame()
        await inside.getByText(`Report for ${owner}`, { exact: true }).waitFor()
        const count = inside.getByRole("button", { name: "Count" })
        await count.click()
        await inside.getByText(`${owner} clicked`, { exact: true }).waitFor()
        assert.deepEqual(
          await count.evaluate(async () => {
            const blocked = []
            try {
              void parent.document
            } catch {
              blocked.push("parent")
            }
            try {
              void document.cookie
            } catch {
              blocked.push("cookies")
            }
            try {
              void localStorage.length
            } catch {
              blocked.push("storage")
            }
            try {
              await fetch("/fleet.js", { mode: "no-cors" })
            } catch {
              blocked.push("fetch")
            }
            return blocked
          }),
          ["parent", "cookies", "storage", "fetch"],
        )
        await visibility(page, true)
        await frame.waitFor({ state: "detached" })
        await visibility(page, false)
        await run.click()
        await inside.getByText("Ready", { exact: true }).waitFor()
        await page.getByRole("button", { name: "Refresh", exact: true }).click()
        await frame.waitFor({ state: "detached" })
        await run.click()
        await inside.getByText("Ready", { exact: true }).waitFor()
        return page
      }
      if (
        process.argv[3] === "apps" ||
        (interactiveDesktop && owner === "alice")
      ) {
        assert.equal(await page.locator("iframe").count(), 0)
        const result = page.waitForResponse((r) =>
          new URL(r.url()).pathname.startsWith("/api/pages/_frame/"),
        )
        await app.click()
        const response = await result
        assert.equal(response.status(), 200)
        assert.match(response.headers()["content-security-policy"], /^sandbox;/)
        assert.deepEqual(await response.headerValues("set-cookie"), [])
        const frame = page.locator('iframe[title="report / report"]')
        assert.equal(await frame.getAttribute("sandbox"), "")
        assert.equal(await frame.getAttribute("referrerpolicy"), "no-referrer")
        await frame
          .contentFrame()
          .getByText(`Report for ${owner}`, { exact: true })
          .waitFor()
        assert.equal(await frame.evaluate((el) => el.contentDocument), null)
        assert.equal((await page.request.get(response.url())).status(), 403)
        if (process.argv[3] === "apps") return page
      } else {
        await page
          .getByRole("button", { name: "Conversations", exact: true })
          .waitFor()
        assert.equal(await app.count(), 0)
      }
      if (interactiveDesktop) {
        await page.getByRole("button", { name: "Desktop", exact: true }).click()
        assert.equal(await page.locator("iframe").count(), 0)
        assert.equal(await page.locator("canvas").count(), 0)
        await page.getByRole("button", { name: "Connect", exact: true }).click()
        await page.getByText("Connected", { exact: true }).waitFor()
        await pixel(page, owner === "alice" ? [255, 0, 0] : [0, 0, 255])
        return page
      }
      assert.equal(
        await page
          .getByRole("button", { name: "Desktop", exact: true })
          .count(),
        0,
      )
      const failRefresh = process.argv[3] === "dashboard" && owner === "bob"
      let reads = 0
      page.on("request", (req) => {
        if (new URL(req.url()).pathname === "/fleet/messages") reads++
      })
      if (failRefresh) {
        let initial = true
        await page.route("**/fleet/messages", (route) => {
          if (!initial) return route.fulfill({ status: 503 })
          initial = false
          return route.continue()
        })
      }
      await page.getByRole("button", { name: owner, exact: true }).click()
      assert.deepEqual(
        await page.locator(".threads button").allTextContents(),
        [owner],
      )
      const latest = page.getByText(`hello ${owner}`, { exact: true })
      await latest.waitFor()
      assert.deepEqual(await page.locator("article p").allTextContents(), [
        ...Array.from(
          { length: 48 },
          (_, index) => `${owner} <b>${index + 1}</b>`,
        ),
        `hello ${owner}`,
        "No displayable text",
      ])
      const live = page.getByText("Live updates", { exact: true })
      const idle = async (watching) => {
        const before = reads
        for (let i = 0; i < 2; i++) {
          const check = await page.waitForResponse("**/fleet/session")
          assert.equal(check.status(), 204)
          assert.equal(!!check.request().headers()["x-ob-view"], watching)
        }
        // The next scheduled request proves both earlier callbacks finished.
        await page.waitForRequest("**/fleet/session")
        assert.equal(reads, before)
      }
      if (failRefresh) {
        await page.getByText("Live updates paused", { exact: true }).waitFor()
        await idle(false)
        assert.equal(reads, 2)
        assert.equal(await latest.isVisible(), true)
        await page.unroute("**/fleet/messages")
        await page.getByRole("button", { name: "Resume updates" }).click()
      }
      await live.waitFor()
      if (process.argv[3] === "dashboard") await idle(true)
      const older = page.getByRole("button", { name: /Older/ })
      const newer = page.getByRole("button", { name: /Newer/ })
      if (owner === "alice") {
        // A compaction between page reads can invalidate the old cursor.
        await page.route(
          "**/fleet/messages",
          (route) =>
            route.continue({
              headers: {
                ...route.request().headers(),
                "x-ob-before": "missing",
              },
            }),
          { times: 1 },
        )
        await older.click()
        await page.getByRole("alert").waitFor()
        await newer.click()
        await latest.waitFor()
      }
      await older.click()
      await page.getByText(`${owner} <b>0</b>`, { exact: true }).waitFor()
      assert.equal(await page.locator("article").count(), 1)
      await newer.click()
      await latest.waitFor()
      const draft = page.getByRole("textbox", {
        name: /Exact approved message/,
      })
      if (workspaceReview) {
        const send = page.getByRole("button", { name: "Send once" })
        await requestDraft(page, draft, `Bonjour ${owner} 🌍`)
        const ack = page.waitForResponse(`${origin}/fleet/send`)
        await send.click()
        const receipt = (await ack).headers()["x-ob-receipt"]
        assert.ok(receipt)
        await page.getByText(/Submitted/).waitFor()
        await page
          .getByText(`Reply to ${owner}`, { exact: true })
          .waitFor({ timeout: 18000 })
        const next = page.waitForRequest(`${origin}/fleet/review`)
        await requestDraft(page, draft, "Merci 🌍")
        assert.equal((await next).headers()["x-ob-receipt"], receipt)
        await send.click()
        await page.getByText(/Submission unconfirmed/).waitFor()
        assert.equal(await page.getByLabel(/Draft for the operator/).count(), 0)
        await page.getByRole("button", { name: "Refresh messages" }).click()
        await page
          .locator(".log")
          .getByText("Merci 🌍", { exact: true })
          .waitFor()
        await page.reload()
        await page.getByRole("button", { name: owner, exact: true }).click()
        await page
          .locator(".log")
          .getByText("Merci 🌍", { exact: true })
          .waitFor()
        assert.equal(
          await page.getByRole("button", { name: "Request review" }).count(),
          0,
        )
        assert.equal(await send.count(), 0)
        assert.equal(await page.locator('meta[name="ob-turn"]').count(), 0)
      } else if (process.argv[3] === "chat" || workspace) {
        await live.waitFor()
        let attempts = 0
        // Bob's fixture holds a partial history response while a newer
        // revision reaches the browser. No second read may overlap it.
        let pending = 0
        let peak = 0
        let revision
        let overlapped = false
        page.on("response", (response) => {
          if (new URL(response.url()).pathname === "/fleet/messages") pending--
          const next = response.headers()["x-ob-change"]
          if (!next) return
          if (pending && revision && next !== revision) overlapped = true
          revision = next
        })
        page.on("request", (request) => {
          if (new URL(request.url()).pathname === "/fleet/send") attempts++
          if (new URL(request.url()).pathname === "/fleet/messages")
            peak = Math.max(peak, ++pending)
        })
        const send = page.getByRole("button", { name: "Send once" })
        const message = `Bonjour ${owner} 🌍`
        await draft.fill("🌍".repeat(8200))
        await page.getByText(/32 KiB/).waitFor()
        assert.equal(await send.isDisabled(), true)
        await draft.fill("Unapproved")
        await send.click()
        await page.getByRole("alert").waitFor()
        if (owner === "alice") {
          await page.route(
            "**/fleet/messages",
            async (route) => {
              await visibility(page, true)
              await route.continue()
            },
            { times: 1 },
          )
        }
        await draft.fill(message)
        await send.click()
        if (owner === "alice") {
          await page
            .getByText(message, { exact: true })
            .waitFor({ state: "attached" })
          assert.equal(await visibility(page, false), true)
          await page.getByText(/Submitted/).waitFor()
        } else {
          await page.getByText(/Submission unconfirmed/).waitFor()
          assert.equal(
            await page.getByRole("button", { name: "Request review" }).count(),
            0,
          )
          assert.equal(await send.count(), 0)
          await page.getByRole("button", { name: "Refresh messages" }).click()
        }
        await page.getByText(message, { exact: true }).waitFor()
        assert.equal(
          await page.getByText(message, { exact: true }).evaluate((el) => {
            const box = el.getBoundingClientRect()
            return document.elementFromPoint(box.left + 1, box.top + 1) === el
          }),
          true,
        )
        await live.waitFor()
        await page
          .getByText(`Reply to ${owner}`, { exact: true })
          .waitFor({ timeout: 18000 })
        assert.doesNotMatch(
          await page.locator("body").innerText(),
          /private event/,
        )
        assert.equal(peak, 1)
        if (owner === "bob") assert.equal(overlapped, true)
        else {
          const check = await page.waitForResponse("**/fleet/session")
          const previous = check.request().headers()["x-ob-view"]
          assert.ok(previous)
          await visibility(page, true)
          // The real seven-second lease and half-second sweep must elapse.
          await new Promise((resolve) => setTimeout(resolve, 8000))
          const expired = page.waitForResponse("**/fleet/session")
          // Wait for both the replacement snapshot and its reconnect read.
          // A badge from the old view can remain visible until React commits.
          const keys = []
          const caughtUp = page.waitForResponse(
            (response) => {
              if (new URL(response.url()).pathname !== "/fleet/messages")
                return false
              keys.push(response.headers()["x-ob-view"])
              return keys.length === 2
            },
            { timeout: 15000 },
          )
          await visibility(page, false)
          assert.equal((await expired).headers()["x-ob-change"], "expired")
          await caughtUp
          assert.ok(keys[0] && keys[0] !== previous)
          assert.equal(keys[1], keys[0])
          await live.waitFor()
          await idle(true)
        }
        assert.equal(attempts, 2) // One rejected edit and one approved send.
        assert.equal(
          await page.evaluate(
            async (text) =>
              (
                await fetch("/fleet/send", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-ob-thread": "ses_demo",
                    "x-ob-fleet": document.querySelector(
                      'meta[name="ob-fleet"]',
                    ).content,
                  },
                  body: JSON.stringify({ parts: [{ type: "text", text }] }),
                })
              ).status,
            message,
          ),
          409,
        )
        if (owner === "bob") {
          await page.route(
            "**/fleet/session",
            (route) => route.fulfill({ status: 403 }),
            { times: 1 },
          )
          await page.getByText(/Access ended.*Submission unconfirmed/).waitFor()
          assert.doesNotMatch(
            await page.locator("body").innerText(),
            /Bonjour|bob/,
          )
        }
        await page.reload()
        await page.getByRole("button", { name: owner, exact: true }).click()
        await page.getByText(message, { exact: true }).waitFor()
        assert.equal(attempts, 3) // Only the deliberate replay above.
      }
      assert.equal(await draft.count(), 0)
      await searchMemory(page, owner)
      return page
    }
    // Keep Alice's verified screen connected throughout Bob's approved send.
    // The keypress below must still reach that same display after the reply.
    const [alice, bob] = workspace
      ? [await open("alice"), await open("bob")]
      : await Promise.all([open("alice"), open("bob")])
    if (process.argv[3] === "desktop" || workspace) {
      await alice.locator(".viewer canvas").click()
      await alice.keyboard.press("a")
      await pixel(alice, [0, 255, 0])
      assert.deepEqual(await alice.evaluate(() => window.blocked), [])
    }
    if (process.argv[3] === "desktop") {
      await pixel(bob, [0, 0, 255])
      await bob.locator(".viewer canvas").click()
      await bob.keyboard.press("b")
      await pixel(bob, [255, 255, 0])
      await bob.getByRole("button", { name: "Disconnect", exact: true }).click()
      await bob.locator("canvas").waitFor({ state: "detached" })
      // A fresh connection must see the changed desktop, not a new display.
      await bob.getByRole("button", { name: "Connect", exact: true }).click()
      await pixel(bob, [255, 255, 0])
      await pixel(alice, [0, 255, 0])
      assert.deepEqual(await bob.evaluate(() => window.blocked), [])
      process.stdout.write("release\n")
      await alice.getByText(/Access ended/).waitFor({ timeout: 8000 })
      assert.equal(await alice.locator("canvas").count(), 0)
      await bob.locator(".viewer canvas").click()
      await bob.keyboard.press("a")
      await pixel(bob, [0, 255, 0])
    } else if (interactiveApp) {
      // The login pulse must also remove a running frame with no tab change.
      await alice.context().addCookies([cookie("bob")])
      await alice.getByText(/Access ended/).waitFor()
      await alice.locator("iframe").waitFor({ state: "detached" })
      const inside = bob.locator("iframe").contentFrame()
      await inside.getByRole("button", { name: "Count" }).click()
      await inside.getByText("bob clicked", { exact: true }).waitFor()
    } else {
      assert.equal(await visibility(alice, true), true)
      if (workspace) assert.equal(await alice.locator("canvas").count(), 0)
      await alice.context().addCookies([cookie("bob")])
      assert.equal(await visibility(alice, false), true)
      await alice.getByText(/Access ended/).waitFor()
    }
    assert.doesNotMatch(
      await alice.locator("body").innerText(),
      /alice|bob|salut/,
    )
    await bob.getByRole("button", { name: "Conversations" }).click()
    await bob.getByRole("button", { name: "bob", exact: true }).waitFor()
    for (const page of [alice, bob])
      assert.equal(await page.locator("iframe").count(), 0)
    assert.equal(await bob.locator("canvas").count(), 0)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

verify(process.argv[2]).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
