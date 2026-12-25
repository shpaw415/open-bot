import { expect } from "bun:test"
import {
  code,
  commit,
  editor,
  exerciseLogin,
  headed,
  input,
  inspect,
  openEditor,
  owner,
  password,
  waitForPage,
} from "./login-fixture"

type Fixture = Parameters<Parameters<typeof exerciseLogin>[3]>[0]
type Phase = "username" | "password" | "credentials" | "code"

async function submit({ guide, tab }: Fixture, phase: Phase) {
  const first = await editor(guide, phase)
  let view = await input(guide, first, {
    type: "paste",
    text: phase === "code" ? code : phase === "password" ? password : owner,
  })
  if (phase === "credentials") {
    view = await input(guide, view, { type: "key", key: "Tab" })
    view = await input(guide, view, { type: "paste", text: password })
  }
  await commit(guide, view)
  await waitForPage(tab, "!!document.querySelector('[data-sent]')")
}

async function review({ guide, show }: Fixture, guest: string, member: string) {
  await show(guest, "/")
  expect((await guide.run({ action: "inspect" })).phase).toBe("checking")
  await show(member, "/")
  const view = await inspect(guide, "account")
  expect(view.generation).toBeTruthy()
  expect(view.image).toBeTruthy()
}

const sent = 'onclick="this.dataset.sent=1"'
const post = 'method="post" onsubmit="this.dataset.sent=1;return false"'

headed(
  "Etsy requires the sign-in action, a checked code and an account menu",
  async () => {
    const form = `<form id="join-neu-form" ${post}>
    <input type="email" id="join_neu_email_field">
    <input type="password" id="join_neu_password_field">
    <button type="button" name="submit_attempt" value="register">Register</button>
    <button name="submit_attempt" value="sign-in">Sign in</button>
  </form>`
    await exerciseLogin("etsy", "/signin", form, async (f) => {
      await f.show(`<iframe src="/captcha"></iframe>${form}`)
      expect(await inspect(f.guide, "unsupported")).toMatchObject({
        reason: "challenge",
      })
      const newsletter =
        '<footer style="margin-top:2500px"><form action="/newsletter"><input type="email"></form></footer>'
      for (const extra of [
        newsletter.replace("/newsletter", "/signin"),
        newsletter.replace("/newsletter", "https://example.test/newsletter"),
        newsletter.replace('type="email"', 'type="email" form="join-neu-form"'),
        newsletter.replace(
          'type="email"',
          'type="email" autocomplete="username"',
        ),
      ]) {
        await f.show(form + extra)
        expect((await f.guide.run({ action: "inspect" })).phase).toBe(
          "unsupported",
        )
      }
      await f.show(form + newsletter)
      await submit(f, "credentials")
      await f.show(`<form id="join-neu-form" ${post}>
      <input name="security_code" autocomplete="one-time-code">
      <button type="submit">Verify</button>
    </form>`)
      await submit(f, "code")
      await review(
        f,
        "<header><button>Sign in</button></header>",
        '<header><button aria-label="Your account">Profile</button></header>',
      )
    })
  },
  30000,
)

headed(
  "AliExpress binds the external Continue button and excludes registration",
  async () => {
    const email = `<form><input class="cosmos-input" autocomplete="username webauthn"></form>
    <button type="button" class="cosmos-btn-primary" ${sent}>Continue</button>`
    const signIn = `<input type="password" id="fm-login-password" name="fm-login-password">
    <button type="button" class="cosmos-btn-primary" ${sent}>Sign in</button>`
    await exerciseLogin(
      "aliexpress",
      "/p/ug-login-page/login.html",
      email,
      async (f) => {
        await submit(f, "username")
        await f.show(signIn.replace("Sign in", "Create account"))
        expect((await inspect(f.guide, "unsupported")).reason).toBe("changed")
        await f.show(signIn)
        await submit(f, "password")
        expect(f.posts).toHaveLength(0)
        await review(
          f,
          '<div class="my-account--menuItem--a"><span class="my-account--small--b">Welcome</span></div>',
          '<div class="my-account--menuItem--a"><span class="my-account--limitName--b">Owner</span></div>',
        )
      },
    )
  },
  30000,
)

headed(
  "Alibaba.com stops on a changed return address or segmented code",
  async () => {
    const path = "/newlogin/icbuLogin.htm?return_url=https://www.alibaba.com"
    const email = `<form class="CheckEmail--emailForm--a">
    <input class="icbu-input" name="email">
    <button type="button" class="Button--xmanButtonPrimary--b" ${sent}>Continuer</button>
  </form>`
    await exerciseLogin("alibaba", path, email, async (f) => {
      await f.show(email, `${path}&RETURN_URL=https://example.org`)
      expect(
        await f.guide.run({ action: "editor", stage: "username" }),
      ).toMatchObject({ phase: "unsupported", reason: "destination" })
      await f.show(
        '<div class="EmailCodeSignIn--codeInput--a"><input maxlength="1"><input maxlength="1"></div>',
        path,
      )
      expect(await f.guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason: "challenge",
      })
      await f.show(email)
      await submit(f, "username")
      await f.show(`<div class="MainSignIn--formSection--a">
       <input name="account">
       <div class="MainSignIn--passwordGroup--b"><input type="password" name="password" autocomplete="current-password"></div>
     </div><button type="button" class="MainSignIn--submitButton--c" ${sent}>Sign in</button>`)
      await submit(f, "credentials")
      expect(f.posts).toHaveLength(0)
      await review(
        f,
        '<div class="tnh-login">Sign in</div>',
        '<div class="tnh-loggedin">Member</div>',
      )
    })
  },
  30000,
)

for (const id of ["newegg", "newegg-ca"]) {
  headed(
    `${id} submits only the corrected password to the fixture after a refusal`,
    async () => {
      const button =
        '<button id="signInSubmit" name="signIn" type="submit">Sign in</button>'
      const email = `<div class="signin-step-1"><form ${post}>
      <input id="labeled-input-signEmail" name="signEmail" type="email" autocomplete="username webauthn">
      ${button}<button type="button" class="login_to_3">Get one-time code</button>
    </form></div>`
      await exerciseLogin(
        id,
        "/identity/signin?tk=fixture",
        email,
        async (f) => {
          await submit(f, "username")
          await f.show(`<div class="signin-step-2"><form method="post"
        onsubmit="if(this.dataset.sent)return true;this.dataset.sent=1;this.querySelector('p').hidden=false;return false">
        <p class="form-error-message" hidden>Your email address and password do not match.</p>
        <input name="password" autocomplete="current-password" type="password" oninput="this.form.querySelector('p').hidden=true">
        ${button}
      </form></div>`)
          await submit(f, "password")
          expect(await inspect(f.guide, "rejected")).toMatchObject({
            reason: "credentials",
            correctionStage: "password",
          })
          expect(f.posts).toHaveLength(0)
          const correction = await openEditor(f.guide, "password")
          const fixed = await input(f.guide, correction, {
            type: "paste",
            text: "corrected",
          })
          await commit(f.guide, fixed)
          await waitForPage(f.tab, "!!document.querySelector('.signin-step-1')")
          expect(f.posts).toEqual([{ password: "corrected", signIn: "" }])
          await review(
            f,
            '<div class="header2021-account header2021-account-guest">Sign in</div>',
            '<div class="header2021-account header2021-account-member">Member</div>',
          )
        },
      )
    },
    30000,
  )
}

headed(
  "Etsy blocks non-login destinations and excludes password warnings from attempts",
  async () => {
    const form = `<form id="join-neu-form" method="post" onsubmit="this.querySelector('p').hidden=false;return false">
  <input type="email" id="join_neu_email_field">
  <input type="password" id="join_neu_password_field">
  <button name="submit_attempt" value="sign-in" onclick="this.dataset.sent=1">Sign in</button>
  <p hidden role="alert">Repeated incorrect password attempts can lock your account.</p>
  </form>`
    await exerciseLogin("etsy", "/signin", form, async (f) => {
      for (const invalid of [
        form.replace("<form ", '<form action="/settings" '),
        form.replace("<button ", '<button formaction="/forgot-password" '),
        form.replace("<form ", '<form action="/signin?return_url=/settings" '),
      ]) {
        await f.show(invalid)
        expect((await f.guide.run({ action: "inspect" })).phase).toBe(
          "unsupported",
        )
      }
      await f.show(form)
      await submit(f, "credentials")
      expect((await f.guide.run({ action: "inspect" })).phase).toBe("checking")
      expect(f.posts).toHaveLength(0)
      await f.show(
        '<header style="position:absolute;top:2500px"><button aria-label="Your account">Owner</button></header>',
        "/",
      )
      expect(await f.guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
    })
  },
  30000,
)

headed(
  "Etsy review allows an unrelated footer subscription but still blocks login fields",
  async () => {
    await exerciseLogin(
      "etsy",
      "/signin",
      "<main>Loading</main>",
      async ({ guide, show }) => {
        const account =
          '<header><button aria-label="Your account">Owner</button></header>'
        const subscription =
          '<footer style="margin-top:2500px"><form action="/newsletter"><input type="email"></form></footer>'
        for (const pending of [
          subscription.replace("/newsletter", "/signin"),
          subscription.replace(
            'type="email"',
            'type="email" autocomplete="username"',
          ),
          subscription.replace(
            'type="email"',
            'type="email" id="join_neu_email_field"',
          ),
        ]) {
          await show(account + pending, "/")
          expect((await guide.run({ action: "inspect" })).phase).not.toBe(
            "account",
          )
        }
        await show(account + subscription, "/")
        expect((await inspect(guide, "account")).image).toBeTruthy()
      },
    )
  },
  30000,
)
