// The SSH fixture creates disposable sessions using these public test names.
const assert = require("node:assert/strict")
const { chromium } = require("playwright-core")

async function verify(origin) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  const browser = await chromium.launch({ channel: "chrome" })
  try {
    const errors = []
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
      await page.context().addCookies([cookie(owner)])
      assert.equal((await page.goto(origin)).status(), 200)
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
      if (process.argv[3] === "chat") {
        let attempts = 0
        page.on("request", (request) => {
          if (new URL(request.url()).pathname === "/fleet/send") attempts++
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
      return page
    }
    const [alice, bob] = await Promise.all([open("alice"), open("bob")])
    assert.equal(await visibility(alice, true), true)
    await alice.context().addCookies([cookie("bob")])
    assert.equal(await visibility(alice, false), true)
    await alice.getByText(/Access ended/).waitFor()
    assert.doesNotMatch(
      await alice.locator("body").innerText(),
      /alice|bob|salut/,
    )
    await bob.getByRole("button", { name: "Conversations" }).click()
    await bob.getByRole("button", { name: "bob", exact: true }).waitFor()
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

verify(process.argv[2]).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
