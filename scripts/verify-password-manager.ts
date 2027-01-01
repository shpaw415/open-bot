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
    await page.locator("input[type=file]").setInputFiles({
      name: fr ? "demo.csv" : "demo.json",
      mimeType: fr ? "text/csv" : "application/json",
      buffer: Buffer.from(content),
    })
    for (let i = 0; i < 3; i++) await page.getByRole("checkbox").nth(i).check()
    await click(text("Import selected (3)", "Importer la sélection (3)"))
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
    const search = dialog.getByRole("searchbox")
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
      "passed: create, import, unlock, filtered promotion, rejected save, trusted click, default and secondary delivery, fallback, live item, denial, account switch, logout, privacy",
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
