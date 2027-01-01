// Synthetic accounts only. Bun and playwright-core on NODE_PATH with Chrome installed.
import assert from "node:assert/strict"
import { join } from "node:path"
import {
  aes,
  decode,
  encode,
  seal,
} from "../apps/control/src/password-manager/protocol"
import { PasswordRequests } from "../apps/control/src/password-manager/requests"
import { openDatabase } from "../packages/db/src"

const { chromium } = require("playwright-core")
const root = join(import.meta.dir, "..")
const result = await Bun.build({
  entrypoints: [join(root, "apps/web/scripts/password-manager-fixture.tsx")],
  target: "browser",
  minify: true,
})
if (!result.success) throw new Error(result.logs.join("\n"))
function fixture(ext: string) {
  const file = result.outputs.find((o) => o.path.endsWith(ext))
  assert.ok(file)
  return file
}
const site = "https://login.example.test",
  master = "test account synthetic 12",
  password = "unreal-browser-secret-23!"
async function run(fr: boolean) {
  const db = openDatabase(":memory:")
  const service = new PasswordRequests()
  const history: string[] = []
  let count = 0
  let sessionOwner = "fixture"
  let refuseSave = false
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 1,
    async fetch(req, server) {
      const { pathname, origin } = new URL(req.url)
      if (pathname === "/")
        return new Response(
          '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
          { headers: { "content-type": "text/html; charset=utf-8" } },
        )
      if (pathname === "/app.css")
        return new Response(fixture(".css"), {
          headers: { "content-type": "text/css" },
        })
      if (pathname === "/app.js")
        return new Response(fixture(".js"), {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        })
      if (!pathname.startsWith("/api/passwords/"))
        return new Response("", { status: 404 })
      server.timeout(req, 0)
      if (req.method === "POST") history.push(await req.clone().text())
      const action = pathname.slice(pathname.lastIndexOf("/") + 1)
      if (refuseSave && action === "vault" && req.method === "POST")
        return new Response("", { status: 409 })
      if (action === "supply") return service.supply(req)
      const role =
        req.headers.get("authorization") === "Bearer fixture-token"
          ? "desktop"
          : "dashboard"
      if (role === "dashboard" && !sessionOwner)
        return new Response("", { status: 401 })
      return service.handle(req, action, {
        owner: sessionOwner,
        origin,
        db,
        role,
        active: () => true,
        ordinary: async (s) => s === "ses_example",
        changed: () => {
          count++
        },
      })
    },
  })
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROMIUM_EXECUTABLE_PATH || "/usr/bin/google-chrome",
  })
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    const page = await browser.newPage({
      hasTouch: fr,
      isMobile: fr,
      viewport: fr ? { width: 360, height: 740 } : { width: 1200, height: 850 },
    })
    page.setDefaultTimeout(7000)
    const errors: string[] = []
    page.on("pageerror", (e: Error) => errors.push(e.name))
    await page.route("**/*", (route: any) =>
      route.request().url().startsWith(String(server.url))
        ? route.continue()
        : route.abort(),
    )
    await page.goto(String(server.url) + (fr ? "?fr" : ""))
    const text = (en: string, french: string) => (fr ? french : en)
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true })
    const click = (name: string) => button(name).click()
    const dialog = page.getByRole("dialog")
    const field = page.getByLabel(
      text("Open-bot master password", "Mot de passe principal Open-bot"),
      { exact: true },
    )
    await click(text("Manage passwords", "Gérer les mots de passe"))
    await field.fill(master)
    await page
      .getByLabel(
        text("Confirm master password", "Confirmer le mot de passe principal"),
      )
      .fill(master)
    await click(text("Create vault", "Créer le coffre"))
    await click(text("Import", "Importer"))
    const username = "demo-user"
    const preferred = "work-user"
    const preferredPassword = "synthetic-work-password"
    const otherSite = `${site}:9443`
    const rows = [
      [site, username, password],
      [otherSite, "port-user", "port-password"],
      [site, "family-user", "family-password"],
      ["https://ignored.test", "ignored", "dont-import"],
    ]
    const content = fr
      ? "Title,Url,Username,Password\n" +
        rows.map((r) => `Demo,${r.join(",")}`).join("\n")
      : JSON.stringify({
          items: rows.map(([uri, username, password]) => ({
            type: 1,
            login: { username, password, uris: [{ uri }] },
          })),
        })
    const picker = dialog.locator("input[type=file]")
    const checkboxes = dialog.getByRole("checkbox")
    const search = dialog.getByRole("searchbox")
    const submit = (n: number) =>
      button(text(`Import selected (${n})`, `Importer la sélection (${n})`))
    const load = (data = content) =>
      picker.setInputFiles({
        name: fr ? "demo.csv" : "demo.json",
        mimeType: fr ? "text/csv" : "application/json",
        buffer: Buffer.from(data),
      })
    const focused = (locator: typeof picker) =>
      locator.evaluate((el: HTMLElement) => document.activeElement === el)
    const beforeImport = history.length
    assert.ok(await focused(picker))
    assert.equal(await dialog.getAttribute("data-ob-ui-protected"), "true")
    await load("invalid")
    await dialog.getByRole("alert").waitFor()
    assert.equal(await checkboxes.count(), 0)
    // Exercise a real file chooser and a large list with a wrapping username.
    const chooser = page.waitForEvent("filechooser")
    await picker.press("Enter")
    const large = Array.from(
      { length: 501 },
      (_, i) =>
        `${site},${i === 0 ? "x".repeat(150) : "person"}-${i},synthetic`,
    )
    await (await chooser).setFiles({
      name: "many.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(["Url,Username,Password", ...large].join("\n")),
    })
    await checkboxes.first().waitFor()
    assert.ok(await button(text("Select 501", "Cocher 501")).isDisabled())
    assert.ok(await submit(0).isDisabled())
    await checkboxes.first().press("Space")
    const viewport = page.viewportSize()
    for (const size of [
      viewport,
      { width: 527, height: 892 },
      { width: 320, height: 568 },
    ]) {
      await page.setViewportSize(size)
      assert.ok(
        await dialog.evaluate((el: HTMLElement) => {
          const body = el.querySelector(".ob-pw-import-content")
          const list = el.querySelector(".ob-pw-results")
          const actions = el.querySelector(".ob-pw-import-actions")
          if (!body || !list || !actions) return false
          return (
            [el, body, list].every(
              (node) => node.scrollWidth <= node.clientWidth + 1,
            ) &&
            [el, body].every(
              (node) => node.scrollHeight <= node.clientHeight + 1,
            ) &&
            list.scrollHeight > list.clientHeight &&
            actions.getBoundingClientRect().bottom <=
              el.getBoundingClientRect().bottom
          )
        }),
        `Import layout at ${size.width}x${size.height}`,
      )
    }
    await page.setViewportSize({ width: 740, height: 360 })
    assert.ok(
      await submit(1).evaluate((el: HTMLElement) => {
        const rect = el.getBoundingClientRect()
        return (
          rect.top >= 0 &&
          rect.bottom <= window.innerHeight &&
          document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          ) === el
        )
      }),
    )
    await page.setViewportSize(viewport)
    // The skip action reaches Import without 501 Tab presses or submitting.
    const skip = button(text("Jump to import", "Aller au bouton d’importation"))
    await skip.focus()
    await page.keyboard.press("Enter")
    assert.ok(await focused(submit(1)))
    await search.fill("absent")
    await dialog
      .getByText(text("No matching logins.", "Aucun compte correspondant."))
      .waitFor()
    await picker.setInputFiles([])
    assert.equal(await search.inputValue(), "absent")
    assert.ok(await submit(1).isEnabled())

    // Conflicting copies need an explicit choice, and the other stays unavailable.
    await load(
      [
        "Url,Username,Password",
        `${site},duplicate,${password}`,
        `${site},duplicate,synthetic-copy`,
      ].join("\n"),
    )
    await dialog.getByText(/Duplicate 2|Doublon 2/).waitFor()
    assert.equal(await dialog.locator(".ob-pw-bulk").count(), 0)
    await checkboxes.last().check()
    assert.ok(await checkboxes.first().isDisabled())
    await checkboxes.last().uncheck()
    assert.ok(await checkboxes.first().isEnabled())
    await checkboxes.first().check()
    await search.fill("absent")

    // A different file resets the filter, visible accounts and all selections.
    await load()
    await dialog.getByText(username, { exact: true }).waitFor()
    assert.equal(await search.inputValue(), "")
    assert.ok(await submit(0).isDisabled())
    assert.equal(await checkboxes.count(), 4)
    assert.ok(!(await dialog.innerHTML()).includes(password))
    await search.fill("family")
    await click(text("Select 1", "Cocher 1"))
    await search.fill("ignored")
    await click(text("Select 1", "Cocher 1"))
    await click(text("Clear 1", "Décocher 1"))
    await click(text("Selected 1", "Sélection 1"))
    assert.equal(await checkboxes.count(), 1)
    assert.ok(await checkboxes.first().isChecked())
    await click(text("All 4", "Tous 4"))
    await search.fill("login.example.test")
    await click(text("Select 2", "Cocher 2"))
    await click(text("Clear search", "Effacer la recherche"))
    assert.ok(await focused(search))
    await submit(3).evaluate((el: HTMLButtonElement) => el.click())
    await Bun.sleep(120)
    assert.equal(history.length, beforeImport)
    refuseSave = true
    await submit(3).click()
    await dialog.getByRole("alert").waitFor()
    assert.equal(await dialog.locator("input:checked").count(), 3)
    refuseSave = false
    await submit(3).click()
    await dialog
      .getByText(text("3 logins imported.", "3 comptes importés."))
      .waitFor()
    await button(text("Add login", "Ajouter un compte")).waitFor()
    assert.equal(await dialog.getByText("ignored", { exact: true }).count(), 0)
    await click(text("Add login", "Ajouter un compte"))
    await page
      .getByLabel(text("Website", "Site web"), { exact: true })
      .fill(site)
    await page
      .getByLabel(text("Username", "Nom d’utilisateur"), { exact: true })
      .fill(username)
    await page
      .getByLabel(text("Password", "Mot de passe"), { exact: true })
      .fill("duplicate")
    await click(text("Save", "Enregistrer"))
    await dialog.getByText(/Only one login|Un seul compte/).waitFor()
    await click(text("Back", "Retour"))
    const primary = text("Default", "Par défaut")
    const secondary = text("Secondary", "Secondaire")
    const group = dialog.getByRole("region", { name: site, exact: true })
    const account = (user: string, role: string) =>
      group.getByRole("group", { name: `${user} ${role}`, exact: true })
    await account(username, primary).waitFor()
    await account("family-user", secondary).waitFor()
    await group
      .getByRole("button", {
        name: text("Add another login", "Ajouter un autre compte"),
      })
      .click()
    assert.equal(
      await page
        .getByLabel(text("Website", "Site web"), { exact: true })
        .inputValue(),
      site,
    )
    await page
      .getByLabel(text("Username", "Nom d’utilisateur"), { exact: true })
      .fill(preferred)
    await page
      .getByLabel(text("Password", "Mot de passe"), { exact: true })
      .fill(preferredPassword)
    await click(text("Save", "Enregistrer"))
    await account(preferred, secondary).waitFor()
    const list = dialog.locator(".ob-pw-list")
    assert.ok(
      await list.evaluate(
        (el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1,
      ),
    )
    const promote = text("Make default", "Définir par défaut")
    // An untrusted click cannot save and a rejected write cannot reorder the list.
    const before = history.length
    const action = account(preferred, secondary).getByRole("button", {
      name: promote,
    })
    await action.evaluate((el: HTMLButtonElement) => el.click())
    await Bun.sleep(120)
    assert.equal(history.length, before)
    refuseSave = true
    await action.click()
    await dialog
      .getByText(/Could not confirm the save|Enregistrement non confirmé/)
      .waitFor()
    refuseSave = false
    await account(username, primary).waitFor()
    await search.fill(preferred)
    assert.equal(await group.getByRole("group").count(), 1)
    await action.click()
    await account(preferred, primary).waitFor()
    await search.fill("")
    await account(username, secondary).waitFor()
    await dialog
      .getByRole("region", { name: otherSite })
      .getByRole("group", { name: `port-user ${primary}` })
      .waitFor()
    await click(text("Close and lock", "Fermer et verrouiller"))
    const request = async () => {
      const before = count
      const cli = Bun.spawn(
        [
          process.execPath,
          "scripts/ob-password.ts",
          "request",
          "--session",
          "ses_example",
          "--origin",
          site,
        ],
        {
          cwd: root,
          env: {
            OPEN_BOT_CONTROL_URL: String(server.url),
            OPEN_BOT_LLM_TOKEN: "fixture-token",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      child = cli
      for (let i = 0; count === before && i < 200; i++) await Bun.sleep(30)
      assert.ok(count > before)
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      )
      await click(text("Review", "Examiner"))
      await field.waitFor()
      assert.equal(await field.inputValue(), "")
      assert.equal(await dialog.getAttribute("data-ob-ui-protected"), "true")
      assert.equal(await dialog.locator("[data-ob-secret]").count(), 1)
      assert.equal(await button("Bitwarden").count(), 0)
      return cli
    }
    const unlock = async () => {
      await field.fill(master)
      await click(text("Unlock", "Déverrouiller"))
      await button("Bitwarden").waitFor()
      assert.ok(
        await dialog.evaluate(
          (el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1,
        ),
      )
    }
    const cli = await request()
    await field.fill("not-the-master")
    await click(text("Unlock", "Déverrouiller"))
    await page.getByRole("alert").waitFor()
    assert.equal(await dialog.getByText(username, { exact: true }).count(), 0)
    assert.equal(await dialog.getByText(preferred, { exact: true }).count(), 0)
    await unlock()
    const send = text(
      "Send username and password once",
      "Envoyer une seule fois",
    )
    assert.equal(await button(send).count(), 0)
    assert.deepEqual(
      await dialog.locator(".ob-pw-identity bdi").allTextContents(),
      [preferred, username, "family-user"],
    )
    await click(`${preferred} ${primary}`)
    await click(text("Choose another account", "Choisir un autre compte"))
    await click(`${username} ${secondary}`)
    assert.ok(await button(send).isDisabled())
    await dialog.locator("button.ob-pw-main:enabled").waitFor()
    await button(send).evaluate((el: HTMLButtonElement) => el.click())
    await Bun.sleep(120)
    assert.equal(cli.exitCode, null)
    await click(send)
    assert.equal(await cli.exited, 0)
    assert.deepEqual(JSON.parse(await new Response(cli.stdout).text()), {
      username,
      password,
    })
    assert.equal(await new Response(cli.stderr).text(), "")
    await dialog.waitFor({ state: "detached" })
    // Sharing a secondary once did not change the saved preference.
    const byDefault = await request()
    await unlock()
    await click(
      text("Manage or import logins", "Gérer ou importer des comptes"),
    )
    await account(preferred, primary).waitFor()
    await account(username, secondary).waitFor()
    assert.equal(
      await dialog.getByText("port-user", { exact: true }).count(),
      0,
    )
    await click(text("Import", "Importer"))
    await load()
    await checkboxes.first().waitFor()
    assert.equal(await checkboxes.count(), 2)
    assert.equal(await dialog.getByText(otherSite, { exact: true }).count(), 0)
    assert.equal(
      await dialog.locator("input[type=checkbox]:disabled").count(),
      2,
    )
    assert.ok(await submit(0).isDisabled())
    assert.ok(await dialog.locator(".ob-pw-warning").isVisible())
    assert.ok(
      await button(text("Deny request", "Refuser la demande")).isVisible(),
    )
    assert.equal(await button(send).count(), 0)
    assert.ok(
      await dialog.evaluate((el: HTMLElement) => {
        const actions = el.querySelector(".ob-pw-import-actions")
        const deny = el.querySelector(".ob-pw-panel > button:last-child")
        return (
          actions &&
          deny &&
          actions.getBoundingClientRect().bottom <=
            deny.getBoundingClientRect().top
        )
      }),
    )
    assert.equal(byDefault.exitCode, null)
    await click(text("Back", "Retour"))
    await click(text("Back", "Retour"))
    await click(`${preferred} ${primary}`)
    await click(send)
    assert.equal(await byDefault.exited, 0)
    assert.deepEqual(JSON.parse(await new Response(byDefault.stdout).text()), {
      username: preferred,
      password: preferredPassword,
    })
    await dialog.waitFor({ state: "detached" })
    const live = await request()
    await unlock()
    await click("Bitwarden")
    const downloadPromise = page.waitForEvent("download")
    await click(text("Download local helper", "Télécharger l’utilitaire local"))
    const download = await downloadPromise
    assert.equal(download.suggestedFilename(), "ob-password-source.mjs")
    assert.ok(
      (await Bun.file(await download.path()).text()).includes(
        "export async function transfer",
      ),
    )
    const link = await page
      .getByLabel(text("Private pairing code", "Code de jumelage privé"))
      .inputValue()
    const [host, provider, target, token, secret] = JSON.parse(
      new TextDecoder().decode(decode(link)),
    )
    const digest = encode(await crypto.subtle.digest("SHA-256", decode(token)))
    const box = await seal(
      await aes(decode(secret)),
      JSON.stringify(["live-v1", host, provider, target, digest]),
      { origin: site, username: "from-client", password },
    )
    const uploaded = await fetch(`${host}/api/passwords/supply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, box }),
    })
    assert.ok(uploaded.ok)
    await dialog.getByText("from-client").waitFor()
    assert.equal(live.exitCode, null)
    await click(send)
    assert.equal(await live.exited, 0)
    assert.deepEqual(JSON.parse(await new Response(live.stdout).text()), {
      username: "from-client",
      password,
    })
    await dialog.waitFor({ state: "detached" })
    const denied = await request()
    await click(text("Deny request", "Refuser la demande"))
    assert.equal(await denied.exited, 1)
    assert.equal(await new Response(denied.stdout).text(), "")
    await click(text("Manage passwords", "Gérer les mots de passe"))
    await field.fill(master)
    await click(text("Unlock", "Déverrouiller"))
    await search.fill(preferred)
    await account(preferred, primary)
      .getByRole("button", { name: text("Delete", "Supprimer") })
      .click()
    await dialog.getByText(username, { exact: true }).waitFor()
    await click(text("Confirm deletion", "Confirmer la suppression"))
    await account(username, primary).waitFor()
    await account("family-user", secondary).waitFor()
    assert.equal(await group.getByText(preferred).count(), 0)
    await click(text("Close and lock", "Fermer et verrouiller"))
    // A cookie can change in another tab while App still has the old owner.
    for (const [event, next] of [
      ["focus", "switched"],
      ["visibilitychange", ""],
    ] as const) {
      sessionOwner = "fixture"
      await click(text("Manage passwords", "Gérer les mots de passe"))
      await field.fill(master)
      await click(text("Unlock", "Déverrouiller"))
      await dialog.getByText(username, { exact: true }).waitFor()
      sessionOwner = next
      await page.evaluate((name: string) => {
        const target = name === "focus" ? window : document
        target.dispatchEvent(new Event(name))
      }, event)
      await dialog.waitFor({ state: "detached" })
      assert.equal(await page.getByText(username, { exact: true }).count(), 0)
    }
    assert.deepEqual(errors, [])
    const encrypted = db.getSetting("password_vault_v1:fixture")
    assert.ok(encrypted)
    for (const secretValue of [
      master,
      "many.csv",
      "demo.csv",
      "demo.json",
      "person-500",
      ...rows.flatMap(([, user, pass]) => [user, pass]),
      preferred,
      preferredPassword,
      "from-client",
      secret,
      link,
    ]) {
      assert.ok(!history.some((body) => body.includes(secretValue)))
      assert.ok(!encrypted.includes(secretValue))
    }
    console.log(
      fr ? "French mobile" : "English desktop",
      "passed: create, import layout, keyboard, replace, filter, bulk, scoped duplicates, unlock, filtered promotion, rejected save, trusted click, default and secondary delivery, fallback, live item, denial, account switch, logout, privacy",
    )
  } finally {
    if (child?.exitCode === null) child.kill()
    await browser.close()
    service.clear()
    server.stop(true)
    db.close()
  }
}
await run(false)
await run(true)
