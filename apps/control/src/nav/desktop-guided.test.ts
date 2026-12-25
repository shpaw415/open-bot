import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { type CdpSocket, evaluate, listPageTargets, openSocket } from "./cdp"
import { DesktopGuide } from "./desktop-guided"
import { type DesktopSite, desktopSite } from "./desktop-login-sites"

const headed = test.skipIf(process.env.TEST_DESKTOP_LOGIN !== "1")
const owner = "fixture@example.test"
const password = "fixture-password"
const code = "123456"

const facebook = `<form id="login_form" method="post" action="/login/">
  <input id="email" name="email" autocomplete="username">
  <input id="pass" name="pass" type="password" autocomplete="current-password">
  <button type="submit" name="login">Log in</button></form>`
const amazon = `<form name="signIn" method="post" action="/ap/signin">
  <input id="ap_email" name="email" type="email" autocomplete="username">
  <span class="a-button" id="continue"><input id="continue" class="a-button-input" style="opacity:0" type="submit" value="Continue"><span class="a-button-text">Continue</span></span></form>`
const amazonPassword = `<form name="signIn" method="post" action="/ap/signin">
  <input type="hidden" name="email" value="${owner}">
  <input id="ap_password" name="password" type="password" autocomplete="current-password">
  <input id="signInSubmit" type="submit" value="Sign in"></form>`
const amazonCode = `<form id="auth-mfa-form" method="post" action="/ap/mfa">
  <input id="auth-mfa-otpcode" name="otpCode" autocomplete="one-time-code">
  <input id="auth-signin-button" type="submit" value="Sign in"></form>`
const google = `<form method="post" action="/signin/v2/identifier">
  <input id="identifierId" name="identifier" type="email" autocomplete="username">
  <div id="identifierNext"><button type="submit">Next</button></div></form>`
const googlePassword = `<form method="post" action="/signin/v2/challenge/pwd">
  <input name="Passwd" type="password" autocomplete="current-password">
  <div id="passwordNext"><button type="submit">Next</button></div></form>`

function html(body: string) {
  return new Response(
    `<!doctype html><style>input{display:block;width:300px;height:40px}</style>${body}`,
    { headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } },
  )
}

async function until<T>(ready: () => T | Promise<T>) {
  for (let i = 0; i < 120; i++) {
    const result = await ready()
    if (result) return result
    await Bun.sleep(50)
  }
  throw Error("Chrome did not reach the expected state")
}

function waitForPage(tab: CdpSocket, condition: string) {
  return until(() =>
    evaluate(tab, `document.readyState==='complete' && (${condition})`),
  )
}

type Fixture = {
  guide: DesktopGuide
  tab: CdpSocket
  site: DesktopSite
  otherOrigin: string
  posts: Record<string, string>[]
}

async function exercise(host: string, run: (f: Fixture) => Promise<void>) {
  const pinned = desktopSite(`https://${host}`)
  if (!pinned) throw Error("Missing pinned service")
  const home = mkdtempSync("/tmp/ob-guided-")
  const profile = join(home, "profile")
  const posts: Fixture["posts"] = []
  // Both destinations are loopback. A second port represents Google's
  // separate account page or a destination outside the selected service.
  const serve = () =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const { pathname } = new URL(req.url)
        if (req.method === "POST") {
          const fields = Object.fromEntries(
            new URLSearchParams(await req.text()),
          )
          posts.push(fields)
          if (pathname === "/login/" && fields.pass !== password)
            return html(
              `<div id="login_error" role="alert">The password you entered is incorrect.</div>${facebook}`,
            )
          if (pathname === "/ap/signin") {
            if (!fields.password) return html(amazonPassword)
            const next =
              site.name === "Amazon Canada" ? "/ap/challenge/device" : "/ap/mfa"
            return Response.redirect(new URL(next, req.url), 303)
          }
          if (pathname === "/signin/v2/identifier")
            return Response.redirect(
              new URL("/signin/v2/challenge/pwd", req.url),
              303,
            )
          return new Response(null, {
            status: 303,
            headers: {
              Location: site.landing,
              "Set-Cookie": "fixture=active; Path=/; HttpOnly; SameSite=Lax",
            },
          })
        }
        switch (pathname) {
          case "/login/":
            return html(facebook)
          case "/ap/signin":
            return html(amazon)
          case "/ap/challenge/device":
            return html(
              '<div id="auth-pending-approval">Approve on your phone</div>',
            )
          case "/ap/mfa":
            return html(amazonCode)
          case "/ServiceLogin":
            return Response.redirect(new URL("/signin/v2/identifier", req.url))
          case "/signin/v2/identifier":
            return html(google)
          case "/signin/v2/challenge/pwd":
            return html(googlePassword)
          case "/":
            return req.headers.get("cookie")?.includes("fixture=active")
              ? html('<main>Fixture Owner</main><a href="/logout">Sign out</a>')
              : html("Signed out")
          default:
            return new Response(null, { status: 404 })
        }
      },
    })
  const provider = serve()
  const other = serve()
  const origin = provider.url.origin
  const site: DesktopSite = {
    ...pinned,
    origin,
    entry: origin + new URL(pinned.entry).pathname,
    landing: `${pinned.name === "Google" ? other.url.origin : origin}/`,
  }
  const chrome = Bun.spawn(
    [
      process.env.CHROMIUM_EXECUTABLE_PATH || "/usr/bin/google-chrome",
      "--disable-search-engine-choice-screen",
      "--password-store=basic",
      "--disable-background-networking",
      "--disable-features=HttpsUpgrades",
      "--no-first-run",
      "--no-default-browser-check",
      "--no-sandbox",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "about:blank",
    ],
    { env: { ...process.env, HOME: home }, stderr: "ignore", stdout: "ignore" },
  )
  try {
    const active = join(profile, "DevToolsActivePort")
    await until(
      () =>
        existsSync(active) &&
        /^[1-9]\d{0,4}\n/.test(readFileSync(active, "utf8")),
    )
    const port = Number(readFileSync(active, "utf8").split("\n")[0])
    const target = await until(async () => (await listPageTargets(port))[0])
    const tab = await openSocket(target.webSocketDebuggerUrl)
    const guide = new DesktopGuide(site, port, target.id, () => true)
    try {
      await tab.call("Page.bringToFront")
      await tab.call("Page.navigate", { url: site.entry })
      await waitForPage(tab, "document.forms.length && document.hasFocus()")
      await run({ guide, tab, site, otherOrigin: other.url.origin, posts })
    } finally {
      guide.close()
      tab.close()
    }
  } finally {
    chrome.kill()
    await chrome.exited
    provider.stop(true)
    other.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}

type View = Awaited<ReturnType<DesktopGuide["run"]>>
async function inspect(guide: DesktopGuide, phase: string) {
  return until(async () => {
    const result = await guide.run({ action: "inspect" })
    if (result.phase === phase) return result
  })
}

async function editor(guide: DesktopGuide, stage: string) {
  await inspect(guide, stage)
  const view = await guide.run({ action: "editor", stage, en: true })
  expect(view.generation).toBeTruthy()
  expect(view.controls).toMatchObject(
    stage === "credentials"
      ? [{ role: "username" }, { role: "password" }]
      : [{ role: stage }],
  )
  const image = new Bun.Image(Buffer.from(view.image ?? "", "base64"))
  expect(await image.metadata()).toMatchObject({
    width: 480,
    height: 216,
    format: "jpeg",
  })
  return view
}

async function input(
  guide: DesktopGuide,
  view: View,
  event: Record<string, unknown>,
) {
  const result = await guide.run({
    action: "input",
    generation: view.generation,
    event,
  })
  expect(result.generation).toBeTruthy()
  expect(JSON.stringify(result)).not.toContain(owner)
  expect(JSON.stringify(result)).not.toContain(password)
  return result
}

async function commit(guide: DesktopGuide, view: View) {
  const result = await guide.run({
    action: "commit",
    generation: view.generation,
  })
  expect(result.phase).toBe("checking")
}

headed(
  "Facebook requires complete fields and a fresh commit for each rejection",
  async () => {
    await exercise("facebook.com", async ({ guide, posts }) => {
      const empty = await editor(guide, "credentials")
      expect(
        await guide.run({ action: "commit", generation: empty.generation }),
      ).toMatchObject({
        phase: "credentials",
        error: "invalid_username",
      })
      expect(posts).toHaveLength(0)
      for (const attempt of [1, 2]) {
        const start = await editor(guide, "credentials")
        const name = await input(guide, start, { type: "paste", text: owner })
        const passwordField = name.controls?.[1] as { id: string }
        const focused = await input(guide, name, {
          type: "focus",
          id: passwordField.id,
        })
        expect(focused.generation).not.toBe(name.generation)
        expect(
          await guide.run({
            action: "input",
            generation: name.generation,
            event: { type: "paste", text: "stale" },
          }),
        ).toMatchObject({ phase: "unsupported", reason: "changed" })
        const filled = await input(guide, focused, {
          type: "paste",
          text: `invalid-${attempt}`,
        })
        expect(posts).toHaveLength(attempt - 1)
        await commit(guide, filled)
        const rejected = await inspect(guide, "rejected")
        expect(rejected.reason).toBe("password")
        expect(JSON.stringify(rejected)).not.toContain("password you entered")
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "rejected",
        })
        expect(
          await guide.run({ action: "commit", generation: filled.generation }),
        ).toMatchObject({
          phase: "unsupported",
          reason: "changed",
        })
        expect(posts).toHaveLength(attempt)
        expect(posts.at(-1)).toMatchObject({
          email: owner,
          pass: `invalid-${attempt}`,
        })
        if (attempt === 1) await guide.run({ action: "retry" })
      }
    })
  },
  30000,
)

for (const host of ["amazon.com", "amazon.ca", "google.com"]) {
  headed(
    `${host} guides split steps in the same signed-in Chrome profile`,
    async () => {
      await exercise(host, async ({ guide, site, posts, tab }) => {
        const stages = [
          ["username", owner],
          ["password", password],
        ]
        if (site.name !== "Google") stages.push(["code", code])
        for (const [stage, text] of stages) {
          if (stage === "code" && site.name === "Amazon Canada") {
            await inspect(guide, "device")
            await evaluate(
              tab,
              `document.body.insertAdjacentHTML("afterbegin",'<div role="alert">Wrong password.</div>')`,
            )
            expect((await guide.run({ action: "inspect" })).phase).toBe(
              "device",
            )
            expect(posts).toHaveLength(2)
            // Stand in for the provider completing the device approval.
            await tab.call("Page.navigate", { url: `${site.origin}/ap/mfa` })
          }
          if (
            site.name === "Amazon US" &&
            (stage === "password" || stage === "code")
          ) {
            await waitForPage(
              tab,
              stage === "code"
                ? "!!document.querySelector('#auth-mfa-otpcode')"
                : "!!document.querySelector('#ap_password')",
            )
            const text =
              stage === "code" ? "Wrong password." : "Cannot find an account"
            await evaluate(
              tab,
              `document.body.insertAdjacentHTML("afterbegin",'<div role="alert">${text}</div>')`,
            )
            expect(await guide.run({ action: "inspect" })).toMatchObject({
              phase: "unsupported",
              reason: "unknown",
            })
            await evaluate(
              tab,
              "document.querySelector('[role=alert]').remove()",
            )
          }
          const start = await editor(guide, stage)
          const frame = await guide.run({ action: "frame" })
          expect(frame.generation).toBe(start.generation)
          const filled = await input(guide, frame, { type: "paste", text })
          await commit(guide, filled)
        }
        const account = await inspect(guide, "account")
        expect(account.image).toBeTruthy()
        expect(posts).toEqual(
          site.name === "Google"
            ? [{ identifier: owner }, { Passwd: password }]
            : [{ email: owner }, { email: owner, password }, { otpCode: code }],
        )
        guide.close()
        await tab.call("Page.navigate", { url: `${site.landing}?fresh` })
        await waitForPage(tab, "location.search==='?fresh'")
        expect(
          await evaluate(tab, "document.querySelector('main')?.textContent"),
        ).toBe("Fixture Owner")
      })
    },
    30000,
  )
}

headed(
  "Facebook waits for a specific refusal and prioritizes a lockout",
  async () => {
    await exercise("facebook.com", async ({ guide, tab, posts }) => {
      await evaluate(
        tab,
        `document.forms[0].addEventListener('submit', e => {
          e.preventDefault()
          document.body.insertAdjacentHTML('afterbegin','<p role="alert">Something went wrong.</p>')
        })`,
      )
      const start = await editor(guide, "credentials")
      const name = await input(guide, start, { type: "paste", text: owner })
      const next = await input(guide, name, { type: "key", key: "Tab" })
      const filled = await input(guide, next, { type: "paste", text: password })
      await commit(guide, filled)
      await waitForPage(tab, "!!document.querySelector('[role=alert]')")
      await evaluate(
        tab,
        `document.body.insertAdjacentHTML("beforeend",'<div style="opacity:0"><p role="alert">Wrong password.</p></div>')`,
      )
      expect((await guide.run({ action: "inspect" })).phase).toBe("checking")
      expect((await guide.run({ action: "inspect" })).phase).toBe("checking")
      await evaluate(
        tab,
        `document.querySelector('[role=alert]').outerHTML =
        '<div id="login_error">Mot de passe incorrect</div>'`,
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "rejected",
        reason: "password",
      })
      for (const hint of [
        "Wrong password? Reset it.",
        "If your password is incorrect, try again.",
      ]) {
        await evaluate(
          tab,
          "document.querySelector('#login_error').innerText=" +
            JSON.stringify(hint),
        )
        expect((await guide.run({ action: "inspect" })).phase).toBe("checking")
      }
      for (const [message, reason] of [
        [
          "The email address or password you entered is incorrect.",
          "credentials",
        ],
        [
          "Wrong password. Please wait a few minutes before trying again.",
          "limited",
        ],
        ["Wrong password. Your account is temporarily locked.", "locked"],
        ["Wrong password. Too many failed sign-in attempts.", "limited"],
        ["Wrong password. Recover your account to continue.", "recovery"],
      ]) {
        await evaluate(
          tab,
          "document.querySelector('#login_error').innerText = " +
            JSON.stringify(message),
        )
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: reason === "credentials" ? "rejected" : "unsupported",
          reason,
        })
      }
      await evaluate(
        tab,
        "document.querySelector('#login_error').innerText = 'Wrong password'",
      )
      // The same text off the sign-in route is not a second refusal.
      await evaluate(tab, "history.replaceState(null, '', '/help')")
      expect((await guide.run({ action: "inspect" })).phase).toBe("unsupported")
      await evaluate(
        tab,
        `history.replaceState(null, '', '/login/')
         document.querySelector('#login_error').innerText = 'Wrong password. Your account is locked.'`,
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason: "locked",
      })
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

headed(
  "Amazon only accepts a refusal for the pending field and forgets it after advancing",
  async () => {
    await exercise("amazon.com", async ({ guide, tab, posts }) => {
      await evaluate(
        tab,
        `document.forms[0].onsubmit = () => {
          document.body.insertAdjacentHTML("afterbegin", '<div id="auth-error-message-box">Wrong password</div>')
          return false
        }`,
      )
      const start = await editor(guide, "username")
      await commit(
        guide,
        await input(guide, start, { type: "paste", text: owner }),
      )
      await waitForPage(
        tab,
        "!!document.querySelector('#auth-error-message-box')",
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason: "unknown",
      })
      await evaluate(
        tab,
        `document.body.innerHTML = ${JSON.stringify(amazonPassword)}`,
      )
      await inspect(guide, "password")
      await evaluate(
        tab,
        `document.body.insertAdjacentHTML("afterbegin", '<div id="auth-error-message-box">Cannot find an account</div>')`,
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason: "unknown",
      })
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

headed(
  "Google accepts phone entry when the site handles validation",
  async () => {
    await exercise("google.com", async ({ guide, tab, posts }) => {
      await evaluate(tab, "document.forms[0].noValidate=true")
      const view = await editor(guide, "username")
      expect(view.identifier).toBe("email_or_phone")
      await commit(
        guide,
        await input(guide, view, { type: "paste", text: "+12025550123" }),
      )
      await inspect(guide, "password")
      expect(posts).toEqual([{ identifier: "+12025550123" }])
    })
  },
  30000,
)

headed(
  "duplicate fields, GET submissions and foreign origins block guided entry",
  async () => {
    await exercise(
      "facebook.com",
      async ({ guide, tab, otherOrigin, posts }) => {
        await evaluate(
          tab,
          "document.forms[0].append(document.querySelector('#pass').cloneNode())",
        )
        expect((await guide.run({ action: "inspect" })).phase).toBe(
          "unsupported",
        )
        await evaluate(tab, "document.querySelectorAll('#pass')[1].remove()")
        await evaluate(tab, "document.forms[0].method = 'get'")
        expect((await guide.run({ action: "inspect" })).phase).toBe(
          "unsupported",
        )
        await evaluate(
          tab,
          `document.forms[0].method = 'post'
           document.forms[0].action = '${otherOrigin}/login/'`,
        )
        expect((await guide.run({ action: "inspect" })).phase).toBe(
          "unsupported",
        )
        await evaluate(tab, `document.forms[0].action = '/login/'`)
        const start = await editor(guide, "credentials")
        await tab.call("Page.navigate", { url: `${otherOrigin}/login/` })
        await waitForPage(
          tab,
          `location.origin==='${otherOrigin}' && !!document.forms.length`,
        )
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "unsupported",
          reason: "destination",
        })
        const stale = await guide.run({
          action: "input",
          generation: start.generation,
          event: { type: "paste", text: owner },
        })
        expect(stale.image).toBeUndefined()
        expect(
          await evaluate(tab, "document.querySelector('#email').value"),
        ).toBe("")
        expect(posts).toHaveLength(0)
      },
    )
  },
  30000,
)
