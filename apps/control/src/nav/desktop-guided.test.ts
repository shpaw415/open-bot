import { expect } from "bun:test"
import { type CdpSocket, evaluate } from "./cdp"
import type { DesktopGuide } from "./desktop-guided"
import { type DesktopSite, desktopSite } from "./desktop-login-sites"
import {
  code,
  commit,
  editor,
  headed,
  input,
  inspect,
  openEditor,
  owner,
  password,
  type View,
  waitForPage,
  withChrome,
} from "./login-fixture"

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
          if (
            pathname === "/login/" &&
            (fields.pass ?? fields.secret) !== password
          )
            return html(
              `<div id="login_error" role="alert">The password you entered is incorrect.</div>${facebook}`,
            )
          if (pathname === "/ap/signin") {
            if (!fields.password) return html(amazonPassword)
            if (fields.password !== password)
              return html(
                `<div role="alert">Wrong password</div>${amazonPassword}`,
              )
            const next =
              site.name === "Amazon Canada" ? "/ap/challenge/device" : "/ap/mfa"
            return Response.redirect(new URL(next, req.url), 303)
          }
          if (pathname === "/ap/mfa" && fields.otpCode !== code)
            return html(`<div role="alert">Code expired</div>${amazonCode}`)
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
          case "/login":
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
  try {
    await withChrome(site, async (page) => {
      await waitForPage(
        page.tab,
        "document.forms.length && document.hasFocus()",
      )
      await run({ ...page, otherOrigin: other.url.origin, posts })
    })
  } finally {
    provider.stop(true)
    other.stop(true)
  }
}

headed(
  "Facebook reports a direct login link even when the destination has the original controls",
  async () => {
    await exercise("facebook.com", async ({ guide, tab, posts }) => {
      await evaluate(
        tab,
        `document.body.innerHTML = '<a href="/login">Log in</a>';void 0`,
      )
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
      await Bun.sleep(350)
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
        loginChange: "location",
      })
      await waitForPage(tab, "location.pathname === '/login'")
      expect((await inspect(guide, "credentials")).loginChange).toBeUndefined()
      expect(posts).toEqual([])
    })
  },
  10000,
)

headed(
  "a final status check never follows a previously observed login link",
  async () => {
    await exercise("facebook.com", async ({ guide, tab }) => {
      await evaluate(
        tab,
        `document.body.innerHTML = '<a href="/login">Log in</a>';void 0`,
      )
      const before = await evaluate(tab, "location.href")
      expect((await guide.run({ action: "inspect" })).phase).toBe("checking")
      await Bun.sleep(350)
      const result = await guide.run({ action: "inspect", finalCheck: true })
      expect(result.loginChange).toBeUndefined()
      expect(await evaluate(tab, "location.href")).toBe(before)
    })
  },
  10000,
)

headed(
  "Facebook blocks an unverified submission path with the original controls on every action",
  async () => {
    await exercise("facebook.com", async ({ guide, tab, posts }) => {
      const old = await editor(guide, "credentials")
      await evaluate(tab, `document.forms[0].action="/auth/sign-in";void 0`)
      expect(
        await guide.run({
          action: "input",
          generation: old.generation,
          event: { type: "paste", text: owner },
        }),
      ).toMatchObject({ phase: "unsupported" })
      expect(
        await guide.run({ action: "editor", stage: "credentials" }),
      ).toMatchObject({ phase: "unsupported" })
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
      expect(await inspect(guide, "unsupported")).toMatchObject({
        reason: "changed",
        loginChange: "unmapped",
      })
      expect(
        await evaluate(tab, "document.querySelector('#email').value"),
      ).toBe("")
      expect(posts).toEqual([])
    })
  },
  10000,
)

headed(
  "Facebook recovers a replacement form at a new first-party path and preserves account review",
  async () => {
    await exercise("facebook.com", async ({ guide, tab, posts }) => {
      await evaluate(
        tab,
        `history.replaceState(null, "", "/fr-ca/accounts/sign-in");
        document.querySelector("#email").name = "member";
        document.querySelector("#pass").name = "secret";
        document.querySelector("button").name = "connect";void 0`,
      )
      expect(await inspect(guide, "credentials")).toMatchObject({
        loginChange: "location",
      })
      const view = await fillFacebook(guide, password)
      expect(posts).toHaveLength(0)
      await commit(guide, view)
      expect((await inspect(guide, "account")).generation).toBeTruthy()
      expect(posts).toEqual([{ member: owner, secret: password, connect: "" }])
    })
  },
  15000,
)

headed(
  "Facebook requires complete fields and a fresh commit for each rejection",
  async () => {
    await exercise("facebook.com", async ({ guide, posts, tab }) => {
      // An explicit ARIA role on a native button is still one action.
      await evaluate(tab, 'document.querySelector("button").role = "button"')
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

async function fillFacebook(guide: DesktopGuide, value: string) {
  const empty = await editor(guide, "credentials")
  const name = await input(guide, empty, { type: "paste", text: owner })
  const next = await input(guide, name, { type: "key", key: "Tab" })
  return input(guide, next, { type: "paste", text: value })
}

async function submitFacebook(guide: DesktopGuide) {
  const filled = await fillFacebook(guide, "wrong")
  await commit(guide, filled)
  return filled
}

async function rejectInPlace(guide: DesktopGuide, tab: CdpSocket) {
  await evaluate(
    tab,
    `window.clicks = 0
     document.body.insertAdjacentHTML("afterbegin", '<p hidden id="login_error">Wrong password</p>')
     document.forms[0].oninput = () => { login_error.hidden = true }
     document.forms[0].onsubmit = () => {
       window.clicks++
       login_error.hidden = false
       return false
     }`,
  )
  await submitFacebook(guide)
}

// The visible Facebook action runs the site's handler. The unnamed input
// supplies native form semantics but is never the owner's click target.
async function facebookLogin(tab: CdpSocket, french = false) {
  const page = `<form id="login_form" method="post" novalidate>
    <input id="email" name="email" autocomplete="username webauthn">
    <input id="pass" name="pass" type="password" autocomplete="current-password">
    <div role="button" tabindex="0" aria-label="${french ? "Se connecter" : "Log In"}"
      onclick="window.actions++;this.closest('form').requestSubmit()">
      <span>${french ? "Se connecter" : "Log in"}</span>
    </div>
    <div hidden><input type="submit" onclick="window.hiddenClicks++"></div>
  </form>`
  await evaluate(
    tab,
    `history.replaceState(null, "", "/login/?next=" + encodeURIComponent(location.origin + "/"))
     window.actions = window.hiddenClicks = 0
     document.body.innerHTML = ${JSON.stringify(page)}
     document.forms[0].onsubmit = () => false;void 0`,
  )
}

async function changeFacebookLogin(tab: CdpSocket, change: string) {
  await evaluate(
    tab,
    `(() => {
    const form = document.forms[0], action = form.querySelector('[role=button]'),
      submit = form.querySelector('[type=submit]')
    ${change}
  })()`,
  )
}

for (const [control, disable, restore] of [
  [
    "password",
    "form.elements.pass.disabled = true",
    "form.elements.pass.disabled = false",
  ],
  [
    "action",
    "action.ariaDisabled = 'true'",
    "action.removeAttribute('aria-disabled')",
  ],
]) {
  headed(
    `Facebook waits for a temporarily disabled ${control} after one submit`,
    async () => {
      await exercise("facebook.com", async ({ guide, tab, posts }) => {
        await facebookLogin(tab, true)
        await submitFacebook(guide)
        await changeFacebookLogin(tab, disable)
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "checking",
        })
        expect(
          (await guide.run({ action: "editor", stage: "credentials" }))
            .generation,
        ).toBeUndefined()
        await changeFacebookLogin(
          tab,
          `${restore}
        form.insertAdjacentHTML("beforebegin", '<p id="login_error">Mot de passe incorrect</p>')`,
        )
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "rejected",
          reason: "password",
          correctionStage: "credentials",
        })
        const correction = await openEditor(guide, "credentials")
        expect(correction.controls?.[1]).toMatchObject({ focused: true })
        expect(
          await evaluate(tab, "[window.actions, window.hiddenClicks]"),
        ).toEqual([1, 0])
        expect(posts).toHaveLength(0)
      })
    },
    30000,
  )
}

for (const [change, reason] of [
  ["action.replaceWith(action.cloneNode(true))", "changed"],
  ["form.elements.pass.replaceWith(form.elements.pass.cloneNode())", "changed"],
  ["form.action = '/register/'", "changed"],
  ["form.ariaDisabled = 'true'", "changed"],
  [
    `form.insertAdjacentHTML("beforebegin", '<div style="position:fixed;inset:0;z-index:2"></div>')`,
    "changed",
  ],
  [
    `form.insertAdjacentHTML("beforebegin", '<p id="login_error">Your account is locked.</p>')`,
    "locked",
  ],
]) {
  headed(
    `Facebook busy controls never hide ${change}`,
    async () => {
      await exercise("facebook.com", async ({ guide, tab }) => {
        await facebookLogin(tab)
        await submitFacebook(guide)
        await changeFacebookLogin(
          tab,
          `form.elements.pass.disabled = true
        action.ariaDisabled = 'true'
        ${change}`,
        )
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "unsupported",
          reason,
        })
        expect(await evaluate(tab, "window.actions")).toBe(1)
      })
    },
    30000,
  )
}

headed(
  "Amazon waits for a temporarily disabled identifier before advancing",
  async () => {
    await exercise("amazon.com", async ({ guide, tab }) => {
      await evaluate(tab, "document.forms[0].onsubmit = () => false")
      const field = await editor(guide, "username")
      await commit(
        guide,
        await input(guide, field, { type: "paste", text: owner }),
      )
      await evaluate(tab, "document.getElementById('ap_email').disabled = true")
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "checking",
      })
      // The new step's submit can be disabled until the owner fills it in.
      await evaluate(
        tab,
        `document.body.innerHTML = ${JSON.stringify(amazonPassword.replace('type="submit"', 'disabled type="submit"'))}`,
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "password",
      })
    })
  },
  30000,
)

headed(
  "Wide built-in fields retain resolution and their full text line in a fixed frame",
  async () => {
    await exercise("facebook.com", async ({ guide, tab }) => {
      await facebookLogin(tab)
      for (const width of [490, 525, 820]) {
        await changeFacebookLogin(
          tab,
          `for (const el of form.querySelectorAll('input:not([type=submit])')) {
            el.style.cssText = "display:block;box-sizing:border-box;width:${width}px;height:60px;border:0;font:16px/22px sans-serif;padding:6px"
          }
          form.elements.email.style.paddingTop = "24px"`,
        )
        const view = await editor(guide, "credentials")
        const [name, pass] = view.controls as {
          width: number
          height: number
          y: number
        }[]
        expect(name.width).toBeGreaterThan(430)
        const scale = name.width / width
        expect(name.height / scale).toBeGreaterThanOrEqual(28)
        expect(name.height / scale).toBeLessThanOrEqual(42)
        expect(pass.height / scale).toBeCloseTo(60)
        expect(name.y + name.height).toBeCloseTo(pass.y)
      }
      // Don't guess a text boundary, or turn an overlapping pair into two
      // apparently safe crops by cutting away the overlap.
      await changeFacebookLogin(
        tab,
        `form.elements.email.style.lineHeight = "normal"`,
      )
      const normal = await editor(guide, "credentials")
      const [first, second] = normal.controls as { height: number }[]
      expect(first.height).toEqual(second.height)
      await changeFacebookLogin(
        tab,
        `
        form.elements.pass.style.paddingTop = "24px"
        form.elements.pass.style.marginTop = "-10px"`,
      )
      const overlapping = await editor(guide, "credentials")
      const [top, bottom] = overlapping.controls as {
        y: number
        height: number
      }[]
      expect(top.y + top.height).toBeGreaterThan(bottom.y)
    })
  },
  30000,
)

for (const french of [false, true]) {
  headed(
    `Facebook ${french ? "Se connecter" : "Log in"} activates only the visible action and supports correction`,
    async () => {
      await exercise("facebook.com", async ({ guide, tab, posts }) => {
        await facebookLogin(tab, french)
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "credentials",
        })
        expect(
          await evaluate(tab, "window.actions + window.hiddenClicks"),
        ).toBe(0)
        await rejectInPlace(guide, tab)
        expect(await inspect(guide, "rejected")).toMatchObject({
          reason: "password",
          correctionStage: "credentials",
        })
        const correction = await openEditor(guide, "credentials")
        const fixed = await input(guide, correction, {
          type: "paste",
          text: password,
        })
        expect(
          await evaluate(
            tab,
            "[window.actions, window.hiddenClicks, window.clicks]",
          ),
        ).toEqual([1, 0, 1])
        expect(posts).toHaveLength(0)
        await evaluate(tab, "document.forms[0].onsubmit = null")
        await commit(guide, fixed)
        expect((await inspect(guide, "account")).generation).toBeTruthy()
        expect(posts).toEqual([{ email: owner, pass: password }])
      })
    },
    30000,
  )
}

headed(
  "Facebook refuses ambiguous actions and unverified form owners before entry",
  async () => {
    await exercise("facebook.com", async ({ guide, tab, posts }) => {
      for (const change of [
        "action.after(action.cloneNode(true))",
        "action.innerText = 'Create account'",
        "action.ariaLabel = 'Continue with Google'",
        "action.setAttribute('aria-labelledby', 'other')",
        "action.tabIndex = -1",
        "action.hidden = true",
        "action.style.transform = 'translateX(-200vw)'",
        "action.ariaDisabled = 'true'",
        "action.setAttribute('formaction', '/register/')",
        "form.inert = true",
        "action.append(document.createElement('a'))",
        "document.body.append(action)",
        "submit.remove()",
        "submit.parentElement.hidden = false",
        "submit.disabled = true",
        "submit.formAction = 'https://example.test/'",
        "form.insertAdjacentHTML('beforeend', '<button name=login>Log in</button>')",
        "form.insertAdjacentHTML('beforeend', '<input type=submit>')",
        "form.insertAdjacentHTML('beforeend', '<input type=hidden name=pass>')",
        "form.insertAdjacentHTML('beforeend', '<input type=image>')",
        "form.elements.email.setAttribute('form', form.id);document.body.append(form.elements.email)",
        "form.id = 'other'",
        "form.method = 'get'",
        "form.target = '_blank'",
        "form.action = '/register/'",
        "history.replaceState(null, '', '/checkpoint/')",
      ]) {
        await facebookLogin(tab)
        await changeFacebookLogin(tab, change)
        expect(await guide.run({ action: "inspect" }), change).toMatchObject({
          phase: "unsupported",
          reason: "changed",
        })
      }
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

headed(
  "Facebook binds both controls and their labels to the displayed credentials",
  async () => {
    await exercise("facebook.com", async ({ guide, tab, posts }) => {
      for (const change of [
        "action.replaceWith(action.cloneNode(true))",
        "submit.replaceWith(submit.cloneNode(true))",
        "action.innerText = action.ariaLabel = 'Se connecter'",
        "submit.formTarget = '_blank'",
      ]) {
        await facebookLogin(tab)
        const filled = await fillFacebook(guide, password)
        await changeFacebookLogin(tab, change)
        expect(
          await guide.run({ action: "commit", generation: filled.generation }),
          change,
        ).toMatchObject({
          phase: "unsupported",
          reason: "changed",
        })
        expect(
          await evaluate(tab, "window.actions + window.hiddenClicks"),
        ).toBe(0)
      }
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

for (const [reason, message] of [
  ["unknown", "Cannot find an account"],
  ["changed", "Changed form action"],
  ["locked", "Wrong password. We've temporarily locked your account."],
  [
    "locked",
    "Mot de passe incorrect. Nous avons temporairement verrouillé votre compte.",
  ],
  ["recovery", "Wrong password. Reset your password to continue."],
  [
    "recovery",
    "Mot de passe incorrect. Réinitialisez votre mot de passe pour continuer.",
  ],
  ["limited", "Wrong password. You have tried to log in too many times."],
  [
    "limited",
    "Mot de passe incorrect. Vous avez essayé de vous connecter trop de fois.",
  ],
]) {
  headed(
    `Facebook stops after a second submit with ${message}`,
    async () => {
      await exercise("facebook.com", async ({ guide, tab }) => {
        await rejectInPlace(guide, tab)
        expect((await inspect(guide, "rejected")).correctionStage).toBe(
          "credentials",
        )
        const entry = await openEditor(guide, "credentials")
        const fixed = await input(guide, entry, {
          type: "paste",
          text: "edited",
        })
        expect(await evaluate(tab, "login_error.hidden")).toBe(true)
        await commit(guide, fixed)
        expect(await evaluate(tab, "window.clicks")).toBe(2)
        if (reason === "unknown")
          await evaluate(
            tab,
            `document.body.insertAdjacentHTML("afterbegin", '<p role="alert">${message}</p>')`,
          )
        else if (reason === "changed")
          await evaluate(tab, "document.forms[0].action = '/login.php'")
        else
          await evaluate(
            tab,
            `login_error.innerText = ${JSON.stringify(message)}`,
          )
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "unsupported",
          reason,
        })
      })
    },
    30000,
  )
}

headed(
  "Facebook rechecks restrictions before restarting an unavailable form",
  async () => {
    await exercise("facebook.com", async ({ guide, tab }) => {
      await rejectInPlace(guide, tab)
      await evaluate(tab, "document.forms[0].remove()")
      const rejected = await inspect(guide, "rejected")
      expect(rejected.correctionStage).toBeUndefined()
      await evaluate(tab, "login_error.innerText = 'Your account is locked'")
      expect(await guide.run({ action: "retry" })).toMatchObject({
        phase: "unsupported",
        reason: "locked",
      })
      expect(
        await evaluate(tab, "window.clicks === 1 && !document.forms.length"),
      ).toBe(true)
    })
  },
  30000,
)

for (const mutation of [
  'button.type = "reset"',
  'button.type = "button"',
  'button.setAttribute("form", "missing")',
  'button.formTarget = "_blank"',
  'button.form.target = "_blank"',
  'document.head.append(Object.assign(document.createElement("base"), {target: "other"}))',
]) {
  headed(
    `Facebook keeps a correction intact when the site repurposes a button with ${mutation}`,
    async () => {
      await exercise("facebook.com", async ({ guide, tab }) => {
        await rejectInPlace(guide, tab)
        await inspect(guide, "rejected")
        const entry = await openEditor(guide, "credentials")
        const fixed = await input(guide, entry, {
          type: "paste",
          text: "edited",
        })
        await evaluate(
          tab,
          `const button = document.querySelector("button"); ${mutation}`,
        )
        expect(
          await guide.run({ action: "commit", generation: fixed.generation }),
        ).toMatchObject({
          phase: "unsupported",
          reason: "changed",
        })
        expect(
          await evaluate(tab, 'window.clicks === 1 && pass.value === "edited"'),
        ).toBe(true)
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "unsupported",
          reason: "correction_changed",
        })
      })
    },
    30000,
  )
}

headed(
  "Facebook cannot reopen a correction after the site replaces its field",
  async () => {
    await exercise("facebook.com", async ({ guide, tab }) => {
      await rejectInPlace(guide, tab)
      expect((await inspect(guide, "rejected")).correctionStage).toBe(
        "credentials",
      )
      await openEditor(guide, "credentials")
      await evaluate(
        tab,
        "login_error.remove(); pass.replaceWith(pass.cloneNode())",
      )
      expect(await guide.run({ action: "frame" })).toMatchObject({
        phase: "unsupported",
        reason: "changed",
      })
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason: "correction_changed",
      })
      expect(await evaluate(tab, "window.clicks")).toBe(1)
    })
  },
  30000,
)

headed(
  "Facebook selects the failed password once, requires a change and never recounts a lingering refusal",
  async () => {
    await exercise("facebook.com", async ({ guide, tab, posts }) => {
      await evaluate(
        tab,
        `window.clicks = 0
         document.forms[0].onsubmit = () => {
          if (!window.clicks++) document.body.insertAdjacentHTML(
            "afterbegin", '<div id="login_error">Wrong password</div>')
          return false
         }`,
      )
      const filled = await submitFacebook(guide)
      const rejected = await inspect(guide, "rejected")
      expect(rejected).toEqual({
        phase: "rejected",
        reason: "password",
        correctionStage: "credentials",
        identifier: "email_or_phone",
      })
      const correction = () => openEditor(guide, "credentials")
      const unchanged = async (view: View) => {
        expect(
          await guide.run({ action: "commit", generation: view.generation }),
        ).toMatchObject({ phase: "credentials", error: "correction_required" })
        expect(await evaluate(tab, "window.clicks")).toBe(1)
      }
      const focused = await correction()
      expect(focused.generation).not.toBe(filled.generation)
      expect(focused.controls?.[1]).toMatchObject({ focused: true })
      expect(
        await evaluate(
          tab,
          "pass.selectionStart === 0 && pass.selectionEnd === pass.value.length",
        ),
      ).toBe(true)
      await unchanged(focused)
      const end = await input(guide, await correction(), {
        type: "key",
        key: "End",
      })
      const edit = await input(guide, end, { type: "key", key: "x" })
      const undo = await input(guide, edit, { type: "key", key: "Backspace" })
      await unchanged(undo)
      const username = await input(guide, await correction(), {
        type: "focus",
        id: "username",
      })
      await unchanged(await input(guide, username, { type: "key", key: "z" }))
      const resumed = await correction()
      expect(resumed.controls?.[0]).toMatchObject({ focused: true })
      const field = await input(guide, resumed, {
        type: "focus",
        id: "password",
      })
      const fixed = await input(guide, field, { type: "key", key: "y" })
      await guide.run({ action: "discardEditor" })
      expect(
        await guide.run({ action: "commit", generation: fixed.generation }),
      ).toMatchObject({ phase: "unsupported" })
      const ready = await correction()
      expect(ready.generation).not.toBe(fixed.generation)
      const send = () =>
        guide.run({ action: "commit", generation: ready.generation })
      const [first, duplicate] = await Promise.all([send(), send()])
      expect(first).toEqual({ phase: "checking" })
      expect(duplicate.phase).toBe("unsupported")
      expect(await evaluate(tab, "window.clicks")).toBe(2)
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
      await evaluate(
        tab,
        "login_error.outerHTML = '<p role=\"alert\">Wrong password</p>'",
      )
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
      await evaluate(
        tab,
        'document.querySelector("[role=alert]").innerText += ". Account locked."',
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason: "locked",
      })
      expect(posts).toEqual([])
    })
  },
  30000,
)

headed(
  "Google counts a second identifier refusal only after it disappears before a new submission",
  async () => {
    await exercise("google.com", async ({ guide, tab, posts }) => {
      await evaluate(
        tab,
        `document.body.insertAdjacentHTML("afterbegin", '<p hidden role="alert">Cannot find an account</p>')
         const message = document.querySelector('[role=alert]')
         document.forms[0].oninput = () => { message.hidden = true }
         document.forms[0].onsubmit = () => { message.hidden = false; return false }`,
      )
      const first = await editor(guide, "username")
      await commit(
        guide,
        await input(guide, first, { type: "paste", text: owner }),
      )
      expect(await inspect(guide, "rejected")).toMatchObject({
        reason: "identifier",
        correctionStage: "username",
      })
      const entry = await openEditor(guide, "username")
      const fixed = await input(guide, entry, {
        type: "paste",
        text: "new@example.test",
      })
      expect(
        await evaluate(tab, 'document.querySelector("[role=alert]").hidden'),
      ).toBe(true)
      await commit(guide, fixed)
      expect(await inspect(guide, "rejected")).toMatchObject({
        reason: "identifier",
      })
      expect(posts).toEqual([])
    })
  },
  30000,
)

headed(
  "Amazon binds a correction to the verified field, button and form action",
  async () => {
    await exercise("amazon.com", async ({ guide, tab, posts }) => {
      const stage = "username"
      await evaluate(
        tab,
        `document.forms[0].onsubmit = () => {
          document.body.insertAdjacentHTML("afterbegin", '<div role="alert">Cannot find an account</div>')
          return false
        }`,
      )
      await commit(
        guide,
        await input(guide, await editor(guide, stage), {
          type: "paste",
          text: owner,
        }),
      )
      expect((await inspect(guide, "rejected")).correctionStage).toBe(stage)
      await evaluate(
        tab,
        "window.original = ap_email; original.replaceWith(original.cloneNode())",
      )
      expect(await guide.run({ action: "editor", stage })).toMatchObject({
        phase: "unsupported",
        reason: "changed",
      })
      await evaluate(tab, "ap_email.replaceWith(original)")
      const entry = await openEditor(guide, stage)
      const fixed = await input(guide, entry, {
        type: "paste",
        text: "new@example.test",
      })
      await evaluate(tab, "document.forms[0].action = '/ap/mfa'")
      expect(
        await guide.run({ action: "commit", generation: fixed.generation }),
      ).toMatchObject({ phase: "unsupported", reason: "changed" })
      expect(posts).toEqual([])
    })
  },
  30000,
)

for (const stage of ["password", "code"]) {
  headed(
    `Amazon corrects only the rejected ${stage} on a fresh page`,
    async () => {
      await exercise("amazon.com", async ({ guide, posts }) => {
        const submit = async (phase: string, text: string) =>
          commit(
            guide,
            await input(guide, await editor(guide, phase), {
              type: "paste",
              text,
            }),
          )
        await submit("username", owner)
        if (stage === "code") await submit("password", password)
        await submit(stage, "000000")
        expect(await inspect(guide, "rejected")).toMatchObject({
          reason: stage === "code" ? "expired_code" : "password",
          correctionStage: stage,
        })
        const corrected = await openEditor(guide, stage)
        await commit(
          guide,
          await input(guide, corrected, {
            type: "paste",
            text: stage === "code" ? code : password,
          }),
        )
        if (stage === "password") await submit("code", code)
        await inspect(guide, "account")
        expect(posts).toEqual([
          { email: owner },
          ...(stage === "password"
            ? [{ email: owner, password: "000000" }]
            : []),
          { email: owner, password },
          ...(stage === "code" ? [{ otpCode: "000000" }] : []),
          { otpCode: code },
        ])
      })
    },
    30000,
  )
}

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
        "Repeated incorrect password attempts can lock your account.",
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

headed(
  "Amazon password guidance is never a confirmed refusal",
  async () => {
    await exercise("amazon.com", async ({ guide, tab, posts }) => {
      await evaluate(
        tab,
        `document.body.innerHTML=${JSON.stringify(amazonPassword)}
      document.forms[0].onsubmit=()=>{
        document.body.insertAdjacentHTML('afterbegin','<div id="auth-warning-message-box">Repeated incorrect password attempts can lock your account.</div>')
        return false
      }`,
      )
      await commit(
        guide,
        await input(guide, await editor(guide, "password"), {
          type: "paste",
          text: password,
        }),
      )
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

headed(
  "Amazon recognizes complete account lookup errors and ignores advice",
  async () => {
    await exercise("amazon.com", async ({ guide, tab, posts }) => {
      await evaluate(
        tab,
        `document.forms[0].onsubmit=()=>{
      document.body.insertAdjacentHTML('afterbegin','<div id="auth-error-message-box">If we cannot find an account with that email address, check your spelling.</div>')
      return false
    }`,
      )
      await commit(
        guide,
        await input(guide, await editor(guide, "username"), {
          type: "paste",
          text: owner,
        }),
      )
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
      for (const message of [
        "We cannot find an account with that email address.",
        "The email address you entered is not connected to an account.",
      ]) {
        await evaluate(
          tab,
          "document.getElementById('auth-error-message-box').innerText=" +
            JSON.stringify(message),
        )
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "rejected",
          reason: "identifier",
        })
      }
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)
