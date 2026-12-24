const assert = require("node:assert/strict")
const { chromium } = require("playwright-core")

async function check(origin) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  const browser = await chromium.launch({ channel: "chrome" })
  try {
    const errors = []
    const open = async (owner) => {
      const page = await browser.newPage({ locale: "en-US" })
      page.on("pageerror", (error) => errors.push(error))
      page.setDefaultTimeout(18000)
      await page
        .context()
        .addCookies([{ url: origin, name: "ob_session", value: owner }])
      await page.goto(origin)
      await page.getByLabel("Note name").fill("handoff")
      return page
    }
    const [writer, viewer] = await Promise.all([open("writer"), open("viewer")])
    await viewer.getByText("Read only", { exact: true }).waitFor()
    assert.equal(await viewer.locator("textarea").count(), 0)
    assert.equal(
      await viewer.evaluate(async () => {
        const res = await fetch("/fleet/create", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-ob-fleet": document.querySelector('meta[name="ob-fleet"]')
              .content,
          },
          body: JSON.stringify({
            id: "design",
            name: "handoff",
            text: "viewer",
          }),
        })
        return res.status
      }),
      403,
    )
    const message = "Shared <b>plain text</b> 🌍"
    const name = writer.getByLabel("Note name")
    const text = writer.getByLabel(/New note/)
    const create = writer.getByRole("button", { name: "Create note" })
    await text.fill(message)
    await name.fill("a".repeat(64))
    assert.equal((await name.inputValue()).length, 64)
    assert.equal(await create.isDisabled(), true)
    await name.fill("uncertain")
    await text.fill("a".repeat(8193))
    assert.equal((await text.inputValue()).length, 8193)
    assert.equal(await create.isDisabled(), true)
    await text.fill("First note")
    // Drop the reply after the real service accepts the note.
    await writer.evaluate(() => {
      const original = window.fetch
      window.fetch = async (...args) => {
        if (args[0] !== "/fleet/create") return original(...args)
        window.fetch = original
        await original(...args)
        throw new TypeError("Lost response")
      }
    })
    const accepted = writer.waitForResponse(`${origin}/fleet/create`)
    await create.click()
    assert.equal((await accepted).status(), 204)
    await writer.getByText(/Creation unconfirmed/).waitFor()
    await name.fill("handoff")
    await text.fill(message)
    await create.click()
    await writer.getByText("Note created.", { exact: true }).waitFor()
    assert.equal(await create.isDisabled(), true)
    const read = async (page, expected = message) => {
      await page.getByRole("button", { name: "Read note" }).click()
      await page.locator("article").getByText(expected).waitFor()
      assert.equal(await page.locator("article b").count(), 0)
    }
    // Same note name on a second, editor-only project must not collide.
    assert.equal(
      await viewer.getByRole("button", { name: /^work-/ }).count(),
      0,
    )
    await writer.getByRole("button", { name: /^work-/ }).click()
    assert.equal(await name.inputValue(), "")
    await name.fill("handoff")
    await text.fill("Internal only")
    await create.click()
    await writer.getByText("Note created.", { exact: true }).waitFor()
    await read(writer, "Internal only")
    const denied = await viewer.evaluate(async () => {
      const res = await fetch("/fleet/read", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ob-fleet": document.querySelector('meta[name="ob-fleet"]').content,
        },
        body: JSON.stringify({ id: "internal", name: "handoff" }),
      })
      return [res.status, (await res.text()).length]
    })
    assert.deepEqual(denied, [403, 0])
    await writer.getByRole("button", { name: "Browse notes" }).click()
    await writer.getByRole("button", { name: "handoff", exact: true }).waitFor()
    assert.equal(
      await writer.getByRole("button", { name: "brief", exact: true }).count(),
      0,
    )
    await writer.getByRole("button", { name: /^test-/ }).click()
    assert.equal(await writer.locator(".note-results").count(), 0)
    assert.equal(await writer.locator("article").count(), 0)
    await name.fill("handoff")
    const search = viewer.getByLabel("Search notes")
    for (const invalid of ["🌍".repeat(65), "a\u2028b", "a\u2029b"]) {
      await search.fill(invalid)
      assert.equal(
        await viewer
          .getByRole("button", { name: "Search", exact: true })
          .isDisabled(),
        true,
      )
    }
    await search.fill("")
    await viewer.getByRole("button", { name: "Browse notes" }).click()
    await viewer.getByRole("button", { name: "handoff", exact: true }).click()
    await viewer.locator("article").getByText(message).waitFor()
    await search.fill("Shared")
    await search.press("Enter")
    await viewer.getByRole("button", { name: "handoff", exact: true }).click()
    await viewer.locator("article").getByText(message).waitFor()
    assert.equal(await viewer.locator("article b").count(), 0)
    await read(viewer)
    process.stdout.write("revoke\n")
    await viewer.getByText(/Access ended/).waitFor()
    assert.equal(await viewer.locator("article").count(), 0)
    assert.equal(await viewer.locator(".note-results").count(), 0)
    await read(writer)
    await writer.getByText(/Creation unconfirmed/).waitFor()
    assert.match(
      await writer.getByRole("alert").locator("li").innerText(),
      /^test-[a-f0-9-]+\/uncertain$/,
    )
    await writer.context().clearCookies()
    await writer.getByText(/Access ended. Note creation unconfirmed/).waitFor()
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}
check(process.argv[2]).catch(() => {
  console.error("Team dashboard verification failed")
  process.exitCode = 1
})
