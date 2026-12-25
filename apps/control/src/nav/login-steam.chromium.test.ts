import { expect } from "bun:test"
import { evaluate } from "./cdp"
import {
  commit,
  editor,
  exerciseLogin,
  headed,
  input,
  inspect,
  openEditor,
  password,
} from "./login-fixture"

// Like the public Steam form, use anonymous inputs, generated label targets,
// a methodless form, a separate QR offer and an inline status below the action.
function credentials(fr = false) {
  return `<form>
    <div><label for="u-1">${fr ? "Se connecter avec un nom de compte" : "Sign in with account name"}</label><input type="text" id="u-1"></div>
    <div><label for="p-2">${fr ? "Mot de passe" : "Password"}</label><input type="password" id="p-2"></div>
    <div role="checkbox">Remember me</div>
    <div><button type="submit">${fr ? "Se connecter" : "Sign in"}</button></div>
    <div id="notice">&nbsp;</div><a>Help, I can’t sign in</a>
  </form><aside>Or sign in with QR</aside>`
}
const member =
  '<header id="global_actions"><span id="account_pulldown">Fixture member</span></header>'
const loginName = "fixture_steam_account"
type Fixture = Parameters<Parameters<typeof exerciseLogin>[3]>[0]

async function submit({ guide, tab }: Fixture) {
  const first = await editor(guide, "credentials")
  expect(first.identifier).toBe("username")
  expect(first.controls?.[0]).toMatchObject({ label: "Username" })
  let view = await input(guide, first, { type: "paste", text: loginName })
  view = await input(guide, view, { type: "key", key: "Tab" })
  view = await input(guide, view, { type: "paste", text: password })
  expect(JSON.stringify(view)).not.toContain(loginName)
  expect(await evaluate(tab, "window.count")).toBe(0)
  await commit(guide, view)
  expect(await evaluate(tab, "window.count")).toBe(1)
}

for (const [id, path, home] of [
  ["steam", "/login/", "/"],
  ["steam-community", "/login/home/", "/"],
  ["steam-support", "/en/login/", "/en/"],
  ["steam-support", "/fr/login/", "/fr/"],
]) {
  headed(
    id +
      " " +
      path +
      " requires owner submission, Steam Guard and a visible Steam account menu",
    async () => {
      const fr = path.startsWith("/fr/")
      const prompt = fr
        ? "Confirmez votre connexion dans l’application mobile Steam."
        : "Check your Steam Mobile App!"
      await exerciseLogin(id, path, credentials(fr), async (f) => {
        const { tab, guide, show, posts } = f
        await evaluate(
          tab,
          "window.count=0; document.forms[0].onsubmit=e=>{window.count++;return false}",
        )
        await submit(f)
        await show("<h2>" + prompt + "</h2>")
        for (let n = 0; n < 2; n++)
          expect(await guide.run({ action: "inspect" })).toEqual({
            phase: "device",
          })
        await show(
          '<div id="global_actions"><a href="/login/">Sign in</a></div><div hidden>' +
            member +
            "</div>",
          home,
        )
        expect(await guide.run({ action: "inspect" })).toEqual({
          phase: "checking",
        })
        await show(member)
        expect((await inspect(guide, "account")).generation).toMatch(
          /^[a-f0-9]{64}$/,
        )
        expect(posts).toHaveLength(0)
      })
    },
    30000,
  )
}

headed(
  "Steam credentials need a matching form and registered labels, with no redirect or substituted action",
  async () => {
    const form = credentials()
    await exerciseLogin(
      "steam",
      "/login/",
      form,
      async ({ guide, show, tab, posts }) => {
        const view = await editor(guide, "credentials")
        await evaluate(
          tab,
          "document.querySelector('label').innerText='Enter your email'",
        )
        expect(
          (
            await guide.run({
              action: "input",
              generation: view.generation,
              event: { type: "paste", text: loginName },
            })
          ).phase,
        ).toBe("unsupported")
        expect(
          await evaluate(tab, "document.getElementById('u-1').value"),
        ).toBe("")
        for (const bad of [
          form.replace('for="p-2"', 'for="u-1"'),
          form.replace("Password", "New password"),
          form.replace(">Sign in</button>", ">Authorize</button>"),
          form.replace("<form>", '<form method="get">'),
          form.replace("<form>", '<form action="/openid/login">'),
          form.replace(
            "<button",
            '<button formaction="https://example.test/login"',
          ),
          form.replace("<input", '<input type="text"><input'),
          form + '<iframe title="captcha"></iframe>',
        ]) {
          await show(bad)
          expect((await guide.run({ action: "inspect" })).phase).toBe(
            "unsupported",
          )
        }
        await show(form, "/login/?redir=https://example.test/")
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "unsupported",
          reason: "destination",
        })
        expect(posts).toHaveLength(0)
      },
    )
  },
  30000,
)

headed(
  "Steam Guard never accepts an unsolicited approval, a QR offer or automatic code entry",
  async () => {
    await exerciseLogin(
      "steam-community",
      "/login/home/",
      "<h2>Check your Steam Mobile App!</h2>",
      async ({ guide, show, posts }) => {
        expect((await guide.run({ action: "inspect" })).phase).toBe(
          "unsupported",
        )
        await show("<div>Or sign in with QR</div>")
        expect(await guide.run({ action: "inspect" })).toEqual({
          phase: "checking",
        })
        for (const html of [
          '<input type="text" maxlength="1">'.repeat(5),
          '<input type="text" autocomplete="one-time-code">',
          "<h2>Enter the code sent to your email</h2>",
        ]) {
          await show(html)
          expect(await guide.run({ action: "inspect" })).toEqual({
            phase: "unsupported",
            reason: "steam_guard",
          })
        }
        for (const extra of [
          '<input maxlength="1">'.repeat(5),
          '<p>Enter the code sent to your email</p><input type="text">',
        ]) {
          await show(member + extra, "/")
          expect(await guide.run({ action: "inspect" })).toEqual({
            phase: "unsupported",
            reason: "steam_guard",
          })
        }
        for (const misleading of [
          member + "<h2>Check your Steam Mobile App!</h2>",

          '<header id="global_actions"><a class="user_avatar" href="https://example.test/?to=steamcommunity.com/">Owner</a></header>',
          member.replace("Fixture member", " "),
        ]) {
          await show(misleading, "/")
          expect((await guide.run({ action: "inspect" })).phase).not.toBe(
            "account",
          )
        }
        expect(posts).toHaveLength(0)
      },
    )
  },
  30000,
)

headed(
  "Steam counts only distinct inline credential refusals and stops on restrictions",
  async () => {
    await exerciseLogin("steam", "/login/", credentials(), async (f) => {
      const { guide, tab } = f
      await evaluate(
        tab,
        `window.count=0
      const alert=document.getElementById("notice")
      document.forms[0].oninput=()=>{alert.innerText=""}
      document.forms[0].onsubmit=()=>{
        window.count++
        alert.innerText="Please check your password and account name and try again."
        return false
      }`,
      )
      await submit(f)
      expect(await inspect(guide, "rejected")).toMatchObject({
        reason: "credentials",
        correctionStage: "credentials",
      })
      const edit = await openEditor(guide, "credentials")
      expect(
        await guide.run({ action: "commit", generation: edit.generation }),
      ).toMatchObject({ error: "correction_required" })
      expect(await evaluate(tab, "window.count")).toBe(1)
      await commit(
        guide,
        await input(guide, await openEditor(guide, "credentials"), {
          type: "paste",
          text: "corrected",
        }),
      )
      expect(await inspect(guide, "rejected")).toMatchObject({
        reason: "credentials",
      })
      expect(await evaluate(tab, "window.count")).toBe(2)
      await evaluate(
        tab,
        'document.getElementById("notice").innerText="Too many login failures from your network."',
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason: "limited",
      })
    })
  },
  30000,
)

headed(
  "Steam Guard supersedes a stale refusal during a corrected submission",
  async () => {
    await exerciseLogin("steam", "/login/", credentials(), async (f) => {
      const { guide, tab } = f
      await evaluate(
        tab,
        `window.count=0
      document.forms[0].oninput=()=>{document.getElementById("notice").innerText=""}
      document.forms[0].onsubmit=()=>{
        const message="Please check your password and account name and try again."
        if (++window.count===1)document.getElementById("notice").innerText=message
        else document.body.innerHTML='<p>Enter the code sent to your email</p><div role="alert">'+message+'</div>'
        return false
      }`,
      )
      await submit(f)
      await inspect(guide, "rejected")
      const fixed = await input(guide, await openEditor(guide, "credentials"), {
        type: "paste",
        text: "corrected",
      })
      await commit(guide, fixed)
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "unsupported",
        reason: "steam_guard",
      })
    })
  },
  30000,
)

headed(
  "an unrelated Steam alert cannot spend an attempt, but a restriction still stops sign-in",
  async () => {
    await exerciseLogin("steam", "/login/", credentials(), async (f) => {
      const { guide, tab } = f
      await evaluate(
        tab,
        `window.count=0
      document.forms[0].onsubmit=()=>{
        window.count++
        document.body.insertAdjacentHTML('beforeend','<footer><div role="alert">Wrong password.</div></footer>')
        return false
      }`,
      )
      await submit(f)
      expect(await guide.run({ action: "inspect" })).toEqual({
        phase: "checking",
      })
      await evaluate(
        tab,
        'document.querySelector("footer div").innerText="Account locked."',
      )
      expect(await guide.run({ action: "inspect" })).toMatchObject({
        phase: "unsupported",
        reason: "locked",
      })
    })
  },
  30000,
)

for (const [mode, title] of [
  [
    "clear",
    "Steam accepts a new refusal after the same busy form clears its error",
  ],
  [
    "persistent",
    "Steam ignores an old refusal that stays visible across submissions",
  ],
  ["move", "Steam ignores a refusal moved to a different alert during submit"],
  [
    "hidden",
    "Steam ignores a refusal hidden while typing and shown again after submission",
  ],
])
  headed(
    title,
    async () => {
      await exerciseLogin("steam", "/login/", credentials(), async (f) => {
        const { guide, tab } = f
        await evaluate(
          tab,
          `window.count=0
        window.failure="Please check your password and account name and try again."
        document.forms[0].oninput=()=>{
          if(window.count===1 && ${mode === "hidden"}) document.getElementById("notice").hidden=true
        }
        document.forms[0].onsubmit=()=>{
          const notice=document.getElementById("notice")
          if (++window.count===1) notice.innerText=window.failure
          else if (${mode === "move"}) {
            document.querySelector("button").disabled=true
            notice.textContent=""
            notice.insertAdjacentHTML("afterend", '<div role="alert">'+window.failure+'</div>')
          }
          return false
        }`,
        )
        await submit(f)
        await inspect(guide, "rejected")
        const fixed = await input(
          guide,
          await openEditor(guide, "credentials"),
          { type: "paste", text: "corrected" },
        )
        await commit(guide, fixed)
        expect((await guide.run({ action: "inspect" })).phase).toBe("checking")
        await evaluate(
          tab,
          `document.querySelector("button").disabled=true
        document.querySelector("button").innerHTML="<div>...</div>"
        document.querySelectorAll("input").forEach(el=>el.disabled=true)
        if(${mode === "clear"})document.getElementById("notice").textContent=""`,
        )
        expect(await guide.run({ action: "inspect" })).toEqual({
          phase: "checking",
        })
        await evaluate(
          tab,
          `document.querySelector("button").disabled=false
        document.querySelector("button").innerText="Sign in"
        document.querySelectorAll("input").forEach(el=>el.disabled=false)
        document.getElementById("notice").hidden=false
        if(${mode === "clear"})document.getElementById("notice").innerText=window.failure`,
        )
        expect((await guide.run({ action: "inspect" })).phase).toBe(
          mode === "clear" ? "rejected" : "checking",
        )
        expect(await evaluate(tab, "window.count")).toBe(2)
      })
    },
    30000,
  )
