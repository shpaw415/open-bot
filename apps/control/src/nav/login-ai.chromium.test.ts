import { expect } from "bun:test"
import { evaluate } from "./cdp"
import {
  code,
  commit,
  editor,
  exerciseLogin,
  headed,
  input,
  openEditor,
  owner,
  inspect as waitForStep,
} from "./login-fixture"

type Fixture = Parameters<Parameters<typeof exerciseLogin>[3]>[0]
const entry = '<button data-testid="login-button">Log in</button>'
const email =
  '<form><input type="email" name="email"><button type="submit">Continue</button><div role="alert"></div></form>'
const otp =
  '<form><input name="code" autocomplete="one-time-code"><button type="submit">Verify</button><div role="alert"></div></form>'
const password = '<input type="password" autocomplete="current-password">'
const alternate = '<button type="button">Log in with a one-time code</button>'

// Observe actual submissions, including any premature submit on the last key.
// Never send even fixture values to a real authentication endpoint.
async function submit({ guide, tab }: Fixture, stage: "username" | "code") {
  await evaluate(
    tab,
    "window.count=0; document.forms[0].onsubmit=()=>{window.count++;return false}",
  )
  const field = await editor(guide, stage)
  if (stage === "username") expect(field.identifier).toBe("email")
  const value = stage === "code" ? code : owner
  const filled = await input(guide, field, { type: "paste", text: value })
  expect(JSON.stringify(filled)).not.toContain(value)
  expect(await evaluate(tab, "window.count")).toBe(0)
  await commit(guide, filled)
  expect(await evaluate(tab, "window.count")).toBe(1)
}

headed(
  "ChatGPT submits only owner-approved steps and requires a signed-in home without guest controls",
  async () => {
    await exerciseLogin("openai", "/auth/login", entry, async (f) => {
      const { guide, tab, show, posts } = f
      await evaluate(
        tab,
        'window.clicks=0; document.addEventListener("click",()=>window.clicks++)',
      )
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "aiEntry",
      })
      expect(await evaluate(tab, "window.clicks")).toBe(0)
      expect(await guide.run({ action: "openLogin" })).toEqual({
        phase: "checking",
      })
      expect(await evaluate(tab, "window.clicks")).toBe(1)
      await show(email, "/log-in")
      await submit(f, "username")
      await show(password + alternate, "/log-in/password")
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "aiCode",
      })
      expect(await evaluate(tab, "window.clicks")).toBe(2)
      expect(await guide.run({ action: "sendCode" })).toEqual({
        phase: "checking",
      })
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
      expect((await guide.run({ action: "sendCode" })).phase).toBe(
        "unsupported",
      )
      expect(await evaluate(tab, "window.clicks")).toBe(3)
      await show(otp, "/email-verification")
      await submit(f, "code")
      const account = '<button data-testid="profile-button">Member</button>'
      for (const extra of [
        entry,
        password,
        '<div role="dialog"><h2>Allow access to your account?</h2><button>Allow</button></div>',
        '<div role="alertdialog" aria-modal="true">Additional approval</div>',
        "<button>Log in with Google</button>",
        "<button>Sign in with Apple</button>",
        '<div role="alert">Account locked.</div>',
        '<div role="dialog" aria-modal="true"><h2>Sign in</h2></div>',
        "<h2>Grant access</h2><button>Authorize</button>",
      ]) {
        await show(account + extra, "/")
        expect((await guide.run({ action: "inspect" })).phase).not.toBe(
          "account",
        )
      }
      await show(account)
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "account",
        generation: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

headed(
  "Claude waits for email approval only after the owner submits the dialog",
  async () => {
    const inbox = "<h2>Check your email</h2>"
    await exerciseLogin("anthropic", "/login", inbox, async (f) => {
      const { guide, show, posts } = f
      expect((await guide.run({ action: "inspect" })).phase).not.toBe("aiInbox")
      await show(
        `<button type="button">Continue with Google</button>
        <form method="dialog">
          <input type="email" data-testid="email" autocomplete="email">
          <button type="submit" data-testid="continue">Continue with email</button>
        </form>`,
      )
      await submit(f, "username")
      await show(inbox)
      for (let n = 0; n < 2; n++)
        expect(await guide.run({ action: "inspect" })).toEqual({
          phase: "aiInbox",
        })
      await show(
        '<button data-testid="user-menu-button">Member</button>',
        "/new",
      )
      expect((await guide.run({ action: "inspect" })).phase).toBe("account")
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

headed(
  "Z.ai only clicks the reviewed email button, never a replacement or a social provider",
  async () => {
    const options =
      '<button type="button">Login with Google</button><button type="button">Login with email</button>'
    await exerciseLogin("zai", "/auth", options, async (f) => {
      const { guide, tab, show } = f
      await evaluate(
        tab,
        'window.chosen=[]; document.addEventListener("click",e=>window.chosen.push(e.target.innerText))',
      )
      const inspect = () => guide.run({ action: "inspect" })
      expect(await inspect()).toEqual({ phase: "aiEmail" })
      expect((await guide.run({ action: "openLogin" })).phase).toBe(
        "unsupported",
      )
      expect(await inspect()).toEqual({ phase: "aiEmail" })
      // Keep the same button node but give it a new form owner.
      await evaluate(
        tab,
        'const emailButton=document.querySelectorAll("button")[1]; document.body.appendChild(document.createElement("form")).appendChild(emailButton); void 0',
      )
      expect((await guide.run({ action: "chooseEmail" })).phase).toBe(
        "unsupported",
      )
      await show(options)
      expect(await inspect()).toEqual({ phase: "aiEmail" })
      await show(options)
      expect((await guide.run({ action: "chooseEmail" })).phase).toBe(
        "unsupported",
      )
      expect(await evaluate(tab, "window.chosen")).toEqual([])
      expect(await inspect()).toEqual({ phase: "aiEmail" })
      expect(await guide.run({ action: "chooseEmail" })).toEqual({
        phase: "checking",
      })
      expect(await evaluate(tab, "window.chosen")).toEqual(["Login with email"])
      await show(email)
      await submit(f, "username")
      await show('<button id="user-menu-button">Member</button>', "/")
      expect((await inspect()).phase).toBe("account")
    })
  },
  30000,
)

headed(
  "AI guides reject password-only, unsolicited codes, ambiguous forms and unsafe submissions",
  async () => {
    await exerciseLogin("openai", "/log-in", password, async (f) => {
      const { guide, show, posts } = f
      const inspect = () => guide.run({ action: "inspect" })
      expect(await inspect()).toMatchObject({
        phase: "unsupported",
        reason: "ai_password",
      })
      for (const bad of [
        otp,
        password + alternate,
        email.replace("<form>", '<form method="get">'),
        email.replace("<form>", '<form action="/signup">'),
        email.replace("<button", '<button formaction="https://example.test"'),
        email.replace("Continue", "Create account"),
        email.replace("Continue", "Continue with Google"),
        email.replace("<input", '<input type="email"><input'),
        `${email}<iframe title="captcha"></iframe>`,
        email.replace("<input", '<input name="company"><input'),
        email.replace("<input", '<input type="hidden" name="client_id"><input'),
        email.replace("<input", '<input type="hidden" name="redirect"><input'),
      ]) {
        await show(bad)
        expect((await inspect()).phase).toBe("unsupported")
      }
      for (const change of [
        'document.forms[0].action="/signup"',
        `document.body.insertAdjacentHTML("beforeend", '<input type="hidden" name="redirect_uri" form="login" value="https://example.test/">')`,
      ]) {
        await show(email.replace("<form>", '<form id="login">'))
        const view = await input(guide, await editor(guide, "username"), {
          type: "paste",
          text: owner,
        })
        await evaluate(
          f.tab,
          `window.clicked=false; document.querySelector("button").onclick=()=>window.clicked=true; ${change}`,
        )
        expect(
          (await guide.run({ action: "commit", generation: view.generation }))
            .phase,
        ).toBe("unsupported")
        expect(await evaluate(f.tab, "window.clicked")).toBe(false)
      }
      await show(email)
      await submit(f, "username")
      await show('<input maxlength="1">'.repeat(6), "/email-verification")
      expect(await inspect()).toMatchObject({
        phase: "unsupported",
        reason: "ai_challenge",
      })
      for (const handler of ["oninput", "onchange"]) {
        await show(
          otp.replace(
            "<input",
            `<input ${handler}="this.form.requestSubmit()"`,
          ),
        )
        expect((await inspect()).phase).toBe("unsupported")
      }
      await show(otp, "/email-verification?redirect=https://example.test/")
      expect(await inspect()).toMatchObject({
        phase: "unsupported",
        reason: "destination",
      })
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

headed(
  "an explicit AI code refusal permits correction while a lockout always stops",
  async () => {
    await exerciseLogin("openai", "/log-in", email, async (f) => {
      const { guide, show, tab } = f
      await submit(f, "username")
      await show(otp, "/email-verification")
      await submit(f, "code")
      await evaluate(
        tab,
        'document.querySelector("[role=alert]").innerText="Invalid code."',
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "rejected",
        reason: "invalid_code",
        correctionStage: "code",
      })
      const edit = await openEditor(guide, "code")
      expect(
        await guide.run({ action: "commit", generation: edit.generation }),
      ).toMatchObject({ error: "correction_required" })
      await evaluate(
        tab,
        'document.querySelector("[role=alert]").innerText="Invalid code. Account locked."',
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason: "locked",
      })
      expect(await evaluate(tab, "window.count")).toBe(1)
    })
  },
  30000,
)

headed(
  "OpenAI Platform only offers mobile confirmation after the owner starts this login",
  async () => {
    const prompt = "<h2>Check your phone</h2>"
    await exerciseLogin(
      "openai-platform",
      "/email-verification",
      prompt,
      async (f) => {
        const { guide, show, posts } = f
        const inspect = () => guide.run({ action: "inspect" })
        expect((await inspect()).phase).not.toBe("device")
        await show(email, "/log-in")
        await submit(f, "username")
        await show(prompt, "/email-verification")
        expect(await inspect()).toEqual({ phase: "device" })
        const account = '<button data-testid="account-menu">Member</button>'
        await show(account + prompt, "/dashboard")
        expect((await inspect()).phase).not.toBe("account")
        await show(account)
        expect((await inspect()).phase).toBe("account")
        expect(posts).toHaveLength(0)
      },
    )
  },
  30000,
)

// Exercise different first-party controls present in the public login pages.
// No cross-site requests are needed for these reduced markup fixtures.
for (const [id, form] of [
  [
    "claude-console",
    `<form method="dialog"><input id="email" type="email" autocomplete="email" data-testid="email">
      <button type="submit" data-testid="continue">Continue with email<span hidden>Continue with SSO</span></button>
      <button type="button">Continue with SSO</button></form>`,
  ],
  [
    "mistral",
    '<form><input name="email" autocomplete="username" placeholder="you@example.com"><button type="submit">Continue</button></form>',
  ],
  [
    "xai",
    '<form><input id="email" type="email"><button type="submit">Continue with email</button></form>',
  ],
  [
    "poe",
    `<form><input type="email" autocomplete="email"><button type="button">Go</button>
      <button type="button">Use phone</button></form>`,
  ],
]) {
  headed(
    `${id} binds only its email action and waits for explicit submission`,
    async () => {
      await exerciseLogin(id, "/login", form, async (f) => {
        if (id === "poe")
          await evaluate(
            f.tab,
            'document.querySelector("button").onclick=()=>document.forms[0].requestSubmit()',
          )
        await submit(f, "username")
        expect(f.posts).toHaveLength(0)
        expect(await evaluate(f.tab, "location.search")).toBe("")
      })
    },
    30000,
  )
}

headed(
  "a first-party home dialog needs an explicit sign-in heading at every step",
  async () => {
    const dialog = `<section role="dialog" aria-modal="true"><h2>Sign in</h2>${email}</section>`
    await exerciseLogin("zai", "/", dialog, async (f) => {
      const { guide, show, tab } = f
      for (const unsafe of [
        email,
        dialog.replace("Sign in", "Sign up"),
        dialog.replace("Sign in", "Contact us"),
        dialog.replace('aria-modal="true"', ""),
      ]) {
        await show(unsafe)
        expect((await guide.run({ action: "inspect" })).phase).toBe(
          "unsupported",
        )
      }
      await show(dialog)
      const view = await editor(guide, "username")
      await evaluate(tab, 'document.querySelector("h2").innerText="Authorize"')
      expect(
        (
          await guide.run({
            action: "input",
            generation: view.generation,
            event: { type: "paste", text: owner },
          })
        ).phase,
      ).toBe("unsupported")
      expect(await evaluate(tab, 'document.querySelector("input").value')).toBe(
        "",
      )
      await show(dialog)
      await submit(f, "username")
    })
  },
  30000,
)

for (const dispatch of [
  "form.requestSubmit()",
  "queueMicrotask(()=>form.requestSubmit())",
  "setTimeout(()=>form.requestSubmit(),0)",
  "setTimeout(()=>form.requestSubmit(),80)",
])
  headed(
    "a code listener cannot submit on paste or duplicate a confirmed verification via " +
      dispatch,
    async () => {
      await exerciseLogin("openai", "/log-in", email, async (f) => {
        const { guide, tab, show, posts } = f
        await submit(f, "username")
        await show(otp, "/email-verification")
        await evaluate(
          tab,
          `window.submissions=0; window.notifications=0
        const form=document.forms[0]
        form.onsubmit=()=>{window.submissions++;return false}
        form.querySelector("input").addEventListener("input",e=>{
          window.notifications++
          if (e.target.value.length === 6) ${dispatch}
        })`,
        )
        const filled = await input(guide, await editor(guide, "code"), {
          type: "paste",
          text: code,
        })
        const counts = () =>
          evaluate(tab, "[window.notifications, window.submissions]")
        expect(await counts()).toEqual([0, 0])
        await commit(guide, filled)
        await Bun.sleep(120)
        expect(await counts()).toEqual([1, 1])
        expect(posts).toHaveLength(0)
      })
    },
    30000,
  )

for (const clear of [true, false]) {
  headed(
    clear
      ? "AI login counts a fresh refusal when the provider cleared its alert while busy"
      : "AI login ignores the original refusal when its alert was only hidden",
    async () => {
      await exerciseLogin(
        "openai",
        "/log-in",
        email,
        async ({ guide, tab }) => {
          await evaluate(
            tab,
            `window.count=0
          const notice=document.querySelector('[role=alert]')
          const form=document.forms[0]
          const busy=value=>form.querySelectorAll("input,button").forEach(el=>el.disabled=value)
          form.oninput=()=>{if (window.count === 1) notice.hidden=true}
          form.onsubmit=()=>{
            if (++window.count === 1) notice.innerText="Account not found."
            else {
              busy(true)
              if (${clear}) notice.textContent=""
            }
            return false
          }`,
          )
          const send = async (address: string) => {
            const view = await openEditor(guide, "username")
            await commit(
              guide,
              await input(guide, view, {
                type: "paste",
                text: address,
              }),
            )
          }
          const inspect = () => guide.run({ action: "inspect" })
          expect((await inspect()).phase).toBe("username")
          await send(owner)
          expect(await inspect()).toMatchObject({
            phase: "rejected",
            reason: "identifier",
            correctionStage: "username",
          })
          await send("corrected@example.test")
          expect(await inspect()).toEqual({ phase: "checking" })
          await evaluate(
            tab,
            'busy(false); notice.hidden=false; notice.innerText="Account not found."',
          )
          expect((await inspect()).phase).toBe(clear ? "rejected" : "checking")
          expect(await evaluate(tab, "window.count")).toBe(2)
        },
      )
    },
    30000,
  )
}

headed(
  "an expired AI code starts a fresh email request, never an edit of the stale code",
  async () => {
    await exerciseLogin("openai", "/log-in", email, async (f) => {
      const { guide, tab, show, posts } = f
      await submit(f, "username")
      await show(otp, "/email-verification")
      await submit(f, "code")
      await evaluate(
        tab,
        'document.querySelector("[role=alert]").innerText="The verification code has expired."',
      )
      const refusal = await guide.run({ action: "inspect" })
      expect(refusal).toMatchObject({
        phase: "rejected",
        reason: "expired_code",
      })
      expect(refusal.correctionStage).toBeUndefined()
      expect(await guide.run({ action: "retry" })).toEqual({
        phase: "checking",
      })
      await waitForStep(guide, "username")
      await show(otp, "/email-verification")
      expect((await guide.run({ action: "inspect" })).phase).toBe("unsupported")
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

headed(
  "the verified code action is checked again after the site's input listener runs",
  async () => {
    await exerciseLogin("openai", "/log-in", email, async (f) => {
      const { guide, tab, show, posts } = f
      await submit(f, "username")
      await show(
        otp.replace("<input", '<input type="tel" maxlength="6"'),
        "/email-verification",
      )
      await evaluate(
        tab,
        `window.clicked=false
        const form=document.forms[0]
        form.querySelector("button").onclick=()=>window.clicked=true
        form.querySelector("input").addEventListener("input",()=>{form.action="/signup"})
        void 0`,
      )
      const initial = await editor(guide, "code")
      let filled = await input(guide, initial, { type: "paste", text: code })
      filled = await input(guide, filled, { type: "key", key: "Backspace" })
      filled = await input(guide, filled, { type: "key", key: "7" })
      expect(
        await evaluate(tab, 'document.querySelector("input").value.length'),
      ).toBe(6)
      expect(
        (await guide.run({ action: "commit", generation: filled.generation }))
          .phase,
      ).toBe("unsupported")
      expect(await evaluate(tab, "window.clicked")).toBe(false)
      expect(posts).toHaveLength(0)
    })
  },
  30000,
)

for (const delay of [0, 80])
  headed(
    "the site can enable a disabled verification button after the edit (" +
      delay +
      " ms)",
    async () => {
      await exerciseLogin("openai", "/log-in", email, async (f) => {
        const { guide, tab, show } = f
        await submit(f, "username")
        await show(
          otp.replace("<button", "<button disabled"),
          "/email-verification",
        )
        await evaluate(
          tab,
          `const form = document.forms[0]
        window.sent = 0
        form.addEventListener("input", () => setTimeout(() => { form.querySelector("button").disabled = false }, ${delay}))
        form.onsubmit = () => { window.sent++; return false }`,
        )
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "code",
        })
        const view = await input(guide, await openEditor(guide, "code"), {
          type: "paste",
          text: code,
        })
        expect(
          await evaluate(tab, "document.querySelector('button').disabled"),
        ).toBe(true)
        await commit(guide, view)
        expect(await evaluate(tab, "window.sent")).toBe(1)
      })
    },
    30000,
  )
