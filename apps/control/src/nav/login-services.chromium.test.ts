import { expect } from "bun:test"
import { evaluate } from "./cdp"
import {
  commit,
  editor,
  exerciseLogin,
  headed,
  input,
  inspect,
  owner,
  password,
  waitForPage,
} from "./login-fixture"

const github =
  '<form method="post" action="/session"><input id="login_field" name="login"><input type="password" id="password" name="password"><input name="commit" type="submit" value="Sign in"></form>'
const linkedin =
  '<form method="post" action="/checkpoint/lg/login-submit"><input id="username"><input type="password" id="password"><button type="button" componentkey="login">Sign in</button></form>'
const discord =
  '<form><input name="email" autocomplete="username" type="text"><input type="password" name="password"><button type="submit">Log In</button></form>'

const flows = [
  ...["ebay", "ebay-ca"].map((id) => ({
    id,
    start: "/signin/",
    forms: [
      '<form method="post" action="/signin/s"><input id="userid" name="userid"><button id="signin-continue-btn">Continue</button></form>',
      '<form method="post" action="/signin/s"><input type="password" id="pass" name="pass"><button id="sgnBt">Sign in</button></form>',
    ],
    home: "/",
    member:
      '<div id="gh-ug"><button aria-expanded="false">Hi, <b>Owner</b></button></div>',
  })),
  {
    id: "github",
    start: "/login",
    forms: [github],
    home: "/dashboard",
    member: '<button aria-label="Open user navigation menu">Owner</button>',
  },
  {
    id: "gitlab",
    start: "/users/sign_in",
    forms: [
      '<form method="post" id="new_user" action="/users/sign_in"><input name="user[login]"><input type="password" name="user[password]"><button type="submit">Sign in</button></form>',
    ],
    home: "/dashboard/projects",
    member: '<button data-testid="user-menu-toggle">Owner</button>',
  },
  {
    id: "linkedin",
    start: "/login",
    forms: [linkedin],
    home: "/feed/",
    member: '<button class="global-nav__me">Me</button>',
  },
  {
    id: "wordpress",
    start: "/log-in/",
    forms: [
      '<form><input id="usernameOrEmail"><button type="submit">Continue</button></form>',
      '<form><input type="password" name="password" id="password"><button type="submit">Log in</button></form>',
    ],
    home: "/sites",
    member: '<nav class="masterbar"><a href="/me">Owner</a></nav>',
  },
  {
    id: "discord",
    start: "/login",
    forms: [discord],
    home: "/channels/@me",
    member: '<button aria-label="User Settings">Owner</button>',
  },
]

for (const { id, start, forms, home, member } of flows) {
  headed(
    id +
      " guides each visible field and requires a visible account menu before review",
    async () => {
      await exerciseLogin(
        id,
        start,
        forms[0],
        async ({ guide, tab, show, posts }) => {
          await evaluate(
            tab,
            `window.actions=0
        document.addEventListener("click",e=>{if(e.target.matches("button,[type=submit]"))window.actions++})
        document.addEventListener("submit",e=>e.preventDefault())`,
          )
          for (const [i, form] of forms.entries()) {
            if (i) await show(form)
            const stage =
              forms.length === 1
                ? "credentials"
                : i === 0
                  ? "username"
                  : "password"
            let view = await editor(guide, stage)
            view = await input(guide, view, {
              type: "paste",
              text: i === 0 ? owner : password,
            })
            if (stage === "credentials") {
              view = await input(guide, view, { type: "key", key: "Tab" })
              view = await input(guide, view, { type: "paste", text: password })
            }
            expect(await evaluate(tab, "window.actions")).toBe(i)
            await commit(guide, view)
            expect(await evaluate(tab, "window.actions")).toBe(i + 1)
          }
          expect(posts).toHaveLength(0)
          await show(
            '<main><div id="gh-ug"><button>Sign in</button></div><a href="/login">Sign in</a><div hidden>' +
              member +
              "</div></main>",
            home,
          )
          expect(await guide.run({ action: "inspect" })).toEqual({
            phase: "checking",
          })
          await show(member, home)
          expect((await inspect(guide, "account")).generation).toMatch(
            /^[a-f0-9]{64}$/,
          )
        },
      )
    },
    30000,
  )
}

headed(
  "GitHub rejects a changed submission target and distinguishes a refusal from a challenge",
  async () => {
    await exerciseLogin(
      "github",
      "/login",
      github,
      async ({ guide, tab, show, posts }) => {
        const original = await editor(guide, "credentials")
        await evaluate(
          tab,
          "document.querySelector('[name=commit]').formAction='https://example.test/session'",
        )
        expect(
          (
            await guide.run({
              action: "input",
              generation: original.generation,
              event: { type: "paste", text: owner },
            })
          ).phase,
        ).toBe("unsupported")
        expect(
          await evaluate(tab, "document.querySelector('#login_field').value"),
        ).toBe("")
        await show(github)
        await evaluate(
          tab,
          `document.forms[0].onsubmit=()=>{document.body.insertAdjacentHTML("afterbegin",'<p class="flash-error">Incorrect username or password.</p>');return false}`,
        )
        let view = await input(guide, await editor(guide, "credentials"), {
          type: "paste",
          text: owner,
        })
        view = await input(guide, view, { type: "key", key: "Tab" })
        await commit(
          guide,
          await input(guide, view, { type: "paste", text: password }),
        )
        expect(await inspect(guide, "rejected")).toMatchObject({
          reason: "credentials",
          correctionStage: "credentials",
        })
        await show(github + '<input name="captcha">')
        expect(await inspect(guide, "unsupported")).toMatchObject({
          reason: "challenge",
        })
        expect(posts).toHaveLength(0)
      },
    )
  },
  30000,
)

headed(
  "a scripted sign-in with no JS handler cannot send a password by GET",
  async () => {
    await exerciseLogin(
      "discord",
      "/login",
      discord,
      async ({ guide, tab, show, posts }) => {
        for (const attr of [
          'method="get"',
          'method="post" action="/signup"',
          'action="https://example.test/"',
        ]) {
          await show(discord.replace("<form>", "<form " + attr + ">"))
          expect((await guide.run({ action: "inspect" })).phase).toBe(
            "unsupported",
          )
        }
        await show(discord)
        await evaluate(
          tab,
          "document.forms[0].onsubmit=()=>{window.submitted=true}",
        )
        let view = await input(guide, await editor(guide, "credentials"), {
          type: "paste",
          text: owner,
        })
        view = await input(guide, view, { type: "key", key: "Tab" })
        await commit(
          guide,
          await input(guide, view, { type: "paste", text: password }),
        )
        await waitForPage(tab, "window.submitted && location.search===''")
        expect(posts).toHaveLength(0)
      },
    )
  },
  30000,
)

headed(
  "Discord refuses registration and requests for a new code",
  async () => {
    await exerciseLogin(
      "discord",
      "/login",
      discord,
      async ({ guide, show, posts }) => {
        for (const markup of [
          '<input name="email" type="text"><button type="submit">Register</button>',
          '<input name="code"><button type="submit">Send new code</button>',
        ]) {
          await show("<form>" + markup + "</form>")
          expect((await guide.run({ action: "inspect" })).phase).toBe(
            "unsupported",
          )
        }
        await show(
          '<form><input name="code"><button type="submit">Log In</button></form>',
        )
        expect((await guide.run({ action: "inspect" })).phase).toBe("code")
        expect(posts).toHaveLength(0)
      },
    )
  },
  30000,
)
