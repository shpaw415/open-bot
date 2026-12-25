import { expect } from "bun:test"
import { evaluate } from "./cdp"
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

const identifier = `<form id="i0281" method="post" action="/common/login" novalidate>
  <input id="i0116" name="loginfmt" type="email" autocomplete="username webauthn">
  <input id="i0118" name="passwd" type="password" class="moveOffScreen" tabindex="-1">
  <input id="idSIButton9" type="submit" value="Next"></form>`
const workPassword = `<form method="post" action="/common/login">
  <input id="i0118" name="passwd" type="password">
  <input type="submit" id="idSIButton9" value="Sign in"></form>`
const personalPassword = `<form method="post" action="/ppsecure/post.srf">
  <input id="passwordEntry" name="password" type="password">
  <button type="submit" data-testid="primaryButton">Sign in</button></form>`
const otp = `<form method="post" action="/common/SAS/ProcessAuth">
  <input id="idTxtBx_SAOTCC_OTC" name="otc" autocomplete="one-time-code">
  <button id="idSubmit_SAOTCC_Continue" type="submit">Verify</button></form>`
const approval = `<p id="idDiv_SAOTCAS_Description">Approve on your device</p>`
const deviceNumber = `<div id="idRichContext_DisplaySign" style="width:72px;height:36px">42</div>`
const persistence = `<form method="post" action="/common/kmsi">
  <h1>Stay signed in?</h1><div id="KmsiDescription">Remember this browser</div>
  <input id="idBtn_Back" type="submit" name="remember" value="No">
  <input id="idSIButton9" type="submit" name="remember" value="Yes"></form>`
const account = '<button id="O365_MeFlexPane_Button">Fixture owner</button>'

function authorize(redirect: string) {
  const params = new URLSearchParams({
    client_id: "9199bf20-a13f-4107-85dc-02114787ef48",
    redirect_uri: redirect,
  })
  return `/common/oauth2/v2.0/authorize?${params}`
}

for (const [id, redirect, choice] of [
  ["outlook", "https://outlook.live.com/mail/", "once"],
  ["outlook-work", "https://outlook.cloud.microsoft/mail/", "stay"],
] as const) {
  headed(
    `${id} submits only visible steps, honors “${choice === "stay" ? "Yes" : "No"}” and requires the Outlook header`,
    async () => {
      await exerciseLogin(
        id,
        authorize(redirect),
        identifier,
        async ({ guide, tab, posts, show }) => {
          const work = id === "outlook-work"
          const submit = async (
            stage: string,
            text: string,
            correction = false,
          ) => {
            const count = posts.length
            const view = await (correction ? openEditor : editor)(guide, stage)
            expect(view.controls).toHaveLength(1)
            if (stage === "username")
              expect(view.identifier).toBe(work ? "email" : "email_or_phone")
            const filled = await input(guide, view, { type: "paste", text })
            // Await a fresh document even when the action posts to the same URL.
            await evaluate(tab, "window.submitting = true")
            await commit(guide, filled)
            await waitForPage(
              tab,
              "!window.submitting && !!document.querySelector('#i0116')",
            )
            expect(posts).toHaveLength(count + 1)
          }
          if (work) {
            await submit("username", "other@example.test")
            await show(
              `<p id="usernameError">Ce compte Microsoft n’existe pas.</p>${identifier}`,
            )
            expect(await inspect(guide, "rejected")).toMatchObject({
              reason: "identifier",
              correctionStage: "username",
            })
          }
          await submit("username", owner, work)
          expect(posts.at(-1)).toEqual({ loginfmt: owner, passwd: "" })
          const form = work ? workPassword : personalPassword
          await show(form, work ? "/common/login" : "/ppsecure/post.srf")
          if (!work) {
            await submit("password", "incorrect")
            await show(
              `<p id="passwordError">Your account or password is incorrect.</p>${form}`,
            )
            expect(await inspect(guide, "rejected")).toMatchObject({
              reason: "credentials",
              correctionStage: "password",
            })
          }
          await submit("password", password, !work)
          expect(posts.at(-1)).toEqual(
            work ? { passwd: password } : { password },
          )
          if (work) {
            await show(approval + deviceNumber, "/common/login")
            const device = await inspect(guide, "device")
            const image = new Bun.Image(
              Buffer.from(device.image ?? "", "base64"),
            )
            expect(await image.metadata()).toMatchObject({
              width: 72,
              height: 36,
              format: "jpeg",
            })
            expect(Object.keys(device).sort()).toEqual(["image", "phase"])
          } else {
            await show(otp, "/common/login")
            await submit("code", code)
            expect(posts.at(-1)).toEqual({ otc: code })
          }
          await show(persistence, "/common/SAS/ProcessAuth")
          const before = posts.length
          expect(await inspect(guide, "persistence")).toEqual({
            phase: "persistence",
          })
          expect(posts).toHaveLength(before)
          expect(await guide.run({ action: choice })).toEqual({
            phase: "checking",
          })
          await waitForPage(tab, "location.pathname === '/common/kmsi'")
          expect(posts.slice(before)).toEqual([
            { remember: work ? "Yes" : "No" },
          ])
          await show("<main>Outlook</main>", "/mail/")
          expect(await guide.run({ action: "inspect" })).toEqual({
            phase: "checking",
          })
          await show(account)
          const review = await inspect(guide, "account")
          expect(review.generation).toBeTruthy()
          expect(review.image).toBeTruthy()
        },
      )
    },
    30000,
  )
}

function workScreen(
  name: string,
  markup: string,
  run: Parameters<typeof exerciseLogin>[3],
) {
  headed(
    `Outlook work ${name}`,
    () => exerciseLogin("outlook-work", "/common/login", markup, run),
    30000,
  )
}

workScreen(
  "treats a code refusal separately and stops on restrictions",
  otp,
  async ({ guide, tab, posts }) => {
    await evaluate(
      tab,
      `document.forms[0].onsubmit = () => {
        document.body.insertAdjacentHTML("afterbegin", '<p id="idSpan_SAOTCC_Error_OTC">That code didn’t work.</p>')
        return false
      }`,
    )
    await commit(
      guide,
      await input(guide, await editor(guide, "code"), {
        type: "paste",
        text: code,
      }),
    )
    expect(await inspect(guide, "rejected")).toMatchObject({
      reason: "invalid_code",
      correctionStage: "code",
    })
    for (const [text, reason] of [
      ["Your password has expired.", "recovery"],
      ["You've tried to sign in too many times.", "limited"],
      ["Votre compte est verrouillé.", "locked"],
    ]) {
      await evaluate(
        tab,
        `idSpan_SAOTCC_Error_OTC.innerText = ${JSON.stringify(text)}`,
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason,
      })
    }
    expect(posts).toHaveLength(0)
  },
)

workScreen(
  "never shows the surrounding page or an unexpected device challenge",
  approval,
  async ({ guide, show }) => {
    expect(await inspect(guide, "device")).toEqual({ phase: "device" })
    for (const markup of [
      deviceNumber.replace("42", "42. Open a link"),
      deviceNumber.replace("42", "1234"),
      deviceNumber.replace("72px", "500px"),
      deviceNumber + deviceNumber.replace("42", "73"),
    ]) {
      await show(approval + markup)
      const view = await guide.run({ action: "inspect" })
      expect(view.phase).toBe("unsupported")
      expect(view.reason).toBe("challenge")
      expect(!!view.image).toBe(false)
    }
  },
)

workScreen(
  "refuses unrelated clients, consent, mailbox fields and changed destinations",
  identifier,
  async ({ guide, tab, posts, show }) => {
    const start = await editor(guide, "username")
    for (const path of [
      authorize("https://outlook.live.com/mail/"),
      "/common/consent",
      "/ppsecure/post.srf",
      "/mail/",
    ]) {
      await show(identifier, path)
      expect((await guide.run({ action: "inspect" })).phase).toBe("unsupported")
      const stale = await guide.run({
        action: "input",
        generation: start.generation,
        event: { type: "paste", text: owner },
      })
      expect(stale.image).toBeUndefined()
      expect(
        await evaluate(tab, "document.querySelector('#i0116').value"),
      ).toBe("")
    }
    for (const action of [
      "/common/consent",
      "https://example.test/common/login",
    ]) {
      await show(identifier.replace("/common/login", action), "/common/login")
      expect((await guide.run({ action: "inspect" })).phase).toBe("unsupported")
    }
    expect(posts).toHaveLength(0)
  },
)

workScreen(
  "never clicks a stale, repurposed or repeated persistence choice",
  persistence,
  async ({ guide, tab, posts, show }) => {
    // Keep the prompt visible after a click to simulate a slow response.
    await evaluate(
      tab,
      `window.clicks = 0
      document.addEventListener("click", () => {window.clicks++})
      document.addEventListener("submit", e => e.preventDefault())`,
    )
    const stay = () => guide.run({ action: "stay" })
    expect((await stay()).phase).toBe("unsupported")
    for (const mutation of [
      "idSIButton9.replaceWith(idSIButton9.cloneNode(true))",
      "idSIButton9.value = 'Accept'",
      "idSIButton9.type = 'button'",
      "idSIButton9.name = 'changed'",
      "idSIButton9.value = 'Oui'",
      "idBtn_Back.name = 'changed'",
      "idBtn_Back.disabled = true",
      "document.forms[0].action = '/common/consent'",
      "document.forms[0].target = '_self'",
      "document.querySelector('h1').innerText = 'Allow access?'",
      "history.replaceState(null, '', '/common/kmsi')",
      `document.body.insertAdjacentHTML("afterbegin", '<p role="alert">Account is locked.</p>')`,
    ]) {
      await show(persistence, "/common/login")
      await inspect(guide, "persistence")
      await evaluate(tab, mutation)
      expect((await stay()).phase, mutation).toBe("unsupported")
      expect(await evaluate(tab, "window.clicks")).toBe(0)
    }
    await show(persistence, "/common/login")
    await inspect(guide, "persistence")
    expect(await stay()).toEqual({ phase: "checking" })
    expect((await stay()).phase).toBe("unsupported")
    expect((await guide.run({ action: "inspect" })).phase).not.toBe(
      "persistence",
    )
    expect((await stay()).phase).toBe("unsupported")
    expect(await evaluate(tab, "window.clicks")).toBe(1)
    expect(posts).toHaveLength(0)
  },
)

workScreen(
  "only opens email entry on the owner's explicit account picker choice",
  identifier,
  async ({ guide, tab, show }) => {
    const picker =
      '<div id="tilesHolder"><button>Saved account</button><div id="otherTile" role="button">Use another account</div></div>'
    await evaluate(
      tab,
      `window.clicked=[]
    document.addEventListener("click",event => window.clicked.push(event.target.id),true)`,
    )
    await show(picker)
    expect(await inspect(guide, "accountPicker")).toEqual({
      phase: "accountPicker",
    })
    expect(await evaluate(tab, "window.clicked")).toEqual([])
    await show(picker)
    expect((await guide.run({ action: "enterEmail" })).phase).toBe(
      "unsupported",
    )
    await show(picker.replace("Use another account", "Accept"))
    expect(await inspect(guide, "unsupported")).toMatchObject({
      reason: "account_picker",
    })
    await show(
      picker.replace("Use another account", "Utiliser un autre compte"),
    )
    await inspect(guide, "accountPicker")
    expect(await guide.run({ action: "enterEmail" })).toEqual({
      phase: "checking",
    })
    expect((await guide.run({ action: "enterEmail" })).phase).toBe(
      "unsupported",
    )
    expect(await evaluate(tab, "window.clicked")).toEqual(["otherTile"])
    await show(identifier)
    await inspect(guide, "username")
    await show(persistence)
    await inspect(guide, "persistence")
  },
)

workScreen(
  "blocks an unexpected Microsoft action, hidden consent target or additional verification field",
  workPassword,
  async ({ guide, show, posts }) => {
    for (const markup of [
      workPassword.replace("Sign in", "Accept"),
      workPassword.replace(
        "/common/login",
        "/common/login?client_id=another-app",
      ),
      workPassword + '<input autocomplete="one-time-code">',
      workPassword + '<input type="password" name="other">',
      persistence.replace("/common/kmsi", "/common/kmsi?redirect_uri=/consent"),
    ]) {
      await show(markup)
      expect((await guide.run({ action: "inspect" })).phase).toBe("unsupported")
    }
    expect(posts).toHaveLength(0)
  },
)

workScreen(
  "requires a new picker choice after a fresh owner-requested attempt",
  '<div id="otherTile" role="button">Use another account</div>',
  async ({ guide, tab, show }) => {
    await inspect(guide, "accountPicker")
    expect((await guide.run({ action: "enterEmail" })).phase).toBe("checking")
    await show(identifier)
    await evaluate(
      tab,
      `document.forms[0].onsubmit=()=>{
      document.body.innerHTML='<div id="usernameError">That Microsoft account doesn’t exist.</div>'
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
    expect(await inspect(guide, "rejected")).toMatchObject({
      reason: "identifier",
    })
    expect((await guide.run({ action: "retry" })).phase).toBe("checking")
    await waitForPage(tab, "!!document.querySelector('#otherTile')")
    expect((await guide.run({ action: "enterEmail" })).phase).toBe(
      "unsupported",
    )
    expect(await inspect(guide, "accountPicker")).toEqual({
      phase: "accountPicker",
    })
    expect((await guide.run({ action: "enterEmail" })).phase).toBe("checking")
  },
)
