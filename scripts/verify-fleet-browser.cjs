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
    // Simulate a suspended tab without relying on headless window focus.
    const visibility = (hidden) =>
      alice.evaluate((value) => {
        Object.defineProperty(document, "hidden", { configurable: true, value })
        document.dispatchEvent(new Event("visibilitychange"))
        return document.body.hidden
      }, hidden)
    assert.equal(await visibility(true), true)
    await alice.context().addCookies([cookie("bob")])
    assert.equal(await visibility(false), true)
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
