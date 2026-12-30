import { expect } from "bun:test"
import { evaluate } from "./cdp"
import { desktopService } from "./desktop-login-sites"
import {
  commit,
  exerciseLogin,
  headed,
  input,
  inspect,
  openEditor,
  owner,
  password,
  waitForPage,
  withChrome,
} from "./login-fixture"

const username = '<input name="member" autocomplete="username">'
const secret =
  '<input type="password" name="key" autocomplete="current-password">'
const submit = '<button type="submit">Se connecter</button>'
const form = (fields: string, button = submit) =>
  `<form method="post" action="/session">${fields}${button}</form>`
const changed = form(username + secret)
const css = "<style>input{display:block;width:300px;height:40px}</style>"

headed(
  "a changed login builds a fresh native form step and only the owner submits it",
  async () => {
    await exerciseLogin(
      "github",
      "/login",
      changed,
      async ({ guide, posts }) => {
        expect(await inspect(guide, "credentials")).toMatchObject({
          loginChange: "form",
        })
        let view = await openEditor(guide, "credentials")
        view = await input(guide, view, { type: "paste", text: owner })
        view = await input(guide, view, { type: "key", key: "Tab" })
        view = await input(guide, view, { type: "paste", text: password })
        expect(posts).toHaveLength(0)
        await commit(guide, view)
        await waitForPageAfterPost(posts)
        expect(posts).toEqual([{ member: owner, key: password }])
        expect(
          (await guide.run({ action: "commit", generation: view.generation }))
            .phase,
        ).toBe("unsupported")
        expect(posts).toHaveLength(1)
      },
    )
  },
  15000,
)

async function waitForPageAfterPost(posts: unknown[]) {
  for (let i = 0; i < 100 && !posts.length; i++) await Bun.sleep(20)
  expect(posts).toHaveLength(1)
}

function localGithub(origin: string) {
  const github = desktopService("github")!
  return {
    ...github,
    origin,
    entry: origin + "/login",
    landing: origin + "/",
    login: github.login!.map((rule) => ({ ...rule, origin })),
  }
}

headed(
  "a slow resource keeps discovery pending without masking an explicit challenge",
  async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let slow = false
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/slow") {
          await held
          return new Response(null, { status: 204 })
        }
        return new Response(
          `<!doctype html>${css}${changed}${slow ? '<img src="/slow">' : ""}`,
          {
            headers: {
              "content-type": "text/html",
              "cache-control": "no-store",
            },
          },
        )
      },
    })
    try {
      await withChrome(
        localGithub(provider.url.origin),
        async ({ guide, tab, site }) => {
          slow = true
          await tab.call("Page.navigate", { url: site.entry })
          const ready = () =>
            evaluate(
              tab,
              "document.readyState === 'interactive' && !!document.querySelector('img')",
            ).catch(() => false)
          for (let i = 0; i < 100 && !(await ready()); i++) await Bun.sleep(20)
          expect(await ready()).toBe(true)
          expect(await guide.run({ action: "inspect" })).toEqual({
            phase: "checking",
          })
          await evaluate(
            tab,
            `document.body.insertAdjacentHTML("beforeend", '<input name="captcha">')`,
          )
          expect(await guide.run({ action: "inspect" })).toMatchObject({
            phase: "unsupported",
            reason: "challenge",
          })
          await evaluate(
            tab,
            "document.querySelector('[name=captcha]').remove()",
          )
          release()
          await waitForPage(tab, "document.hasFocus()")
          expect(await guide.run({ action: "inspect" })).toEqual({
            phase: "checking",
          })
          expect(await inspect(guide, "credentials")).toMatchObject({
            loginChange: "form",
          })
        },
      )
    } finally {
      release()
      provider.stop(true)
    }
  },
  10000,
)

for (const moved of ["redirect", "link", "missing page"] as const) {
  headed(
    `a ${moved} to a new first-party login recovers both steps and reaches normal account review`,
    async () => {
      const visits: string[] = []
      const posts: string[] = []
      const html = (body: string) =>
        new Response("<!doctype html>" + css + body, {
          headers: { "content-type": "text/html", "cache-control": "no-store" },
        })
      const provider = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/favicon.ico")
            return new Response(null, { status: 404 })
          visits.push(req.method + " " + url.pathname)
          if (moved === "missing page") {
            if (url.pathname === "/login")
              return new Response("<!doctype html><h1>Missing</h1>", {
                status: 410,
                headers: { "content-type": "text/html" },
              })
            if (url.pathname === "/" && !posts.length)
              return html('<a href="/auth/sign-in">Se connecter</a>')
          }
          if (url.pathname === "/login")
            return moved === "redirect"
              ? Response.redirect(new URL("/auth/sign-in", url))
              : html('<a href="/auth/sign-in">Sign in</a>')
          if (url.pathname === "/auth/sign-in")
            return html(form(username, "<button>Continue</button>"))
          if (req.method === "POST" && url.pathname === "/session") {
            posts.push(await req.text())
            if (posts.length === 1) return html(form(secret))
            return Response.redirect(new URL("/", url), 303)
          }
          return html("<header><button data-login>Account</button></header>")
        },
      })
      try {
        await withChrome(
          localGithub(provider.url.origin),
          async ({ guide }) => {
            const first = await inspect(guide, "username")
            expect(first.loginChange).toBe("location")
            expect(posts).toEqual([])
            for (const [stage, text] of [
              ["username", owner],
              ["password", password],
            ] as const) {
              await inspect(guide, stage)
              const view = await input(guide, await openEditor(guide, stage), {
                type: "paste",
                text,
              })
              await commit(guide, view)
            }
            expect((await inspect(guide, "account")).generation).toBeTruthy()
            expect(posts).toEqual([
              new URLSearchParams({ member: owner }).toString(),
              "key=" + password,
            ])
            expect(visits).toEqual([
              "GET /login",
              ...(moved === "missing page" ? ["GET /"] : []),
              "GET /auth/sign-in",
              "POST /session",
              "POST /session",
              "GET /",
            ])
          },
        )
      } finally {
        provider.stop(true)
      }
    },
    20000,
  )
}

headed(
  "a repair cannot move or switch controls under an owner or survive navigation",
  async () => {
    await exerciseLogin(
      "github",
      "/login",
      changed,
      async ({ guide, tab, posts, show }) => {
        for (const mutate of [
          "document.querySelector('button').textContent='Sign in'",
          "document.querySelector('button').formAction='/login'",
          "document.forms[0].action='/login'",
          "document.querySelector('input').autocomplete='email'",
          "document.querySelector('input').replaceWith(document.querySelector('input').cloneNode())",
          "history.replaceState(null, '', '/auth/sign-in')",
        ]) {
          await show(changed, "/login")
          await inspect(guide, "credentials")
          const original = await openEditor(guide, "credentials")
          await evaluate(tab, mutate + ";void 0")
          const reply = await guide.run({
            action: "input",
            generation: original.generation,
            event: { type: "paste", text: owner },
          })
          expect(reply.phase, mutate).toBe("unsupported")
          expect(
            await evaluate(tab, "document.querySelector('input').value"),
          ).toBe("")
        }
        expect(posts).toEqual([])
      },
    )
  },
  20000,
)

headed(
  "a catalog return address permits only an exact self-post on the original Alibaba page",
  async () => {
    const entry = "/newlogin/icbuLogin.htm?return_url=https://www.alibaba.com"
    const body = `<form method="post">${username}<button>Continue</button></form>`
    await exerciseLogin(
      "alibaba",
      entry,
      body,
      async ({ guide, show, posts }) => {
        expect(await guide.run({ action: "inspect" })).toEqual({
          phase: "checking",
        })
        expect(await inspect(guide, "username")).toMatchObject({
          loginChange: "form",
        })
        await openEditor(guide, "username")
        for (const target of [
          "/newlogin/icbuLogin.htm",
          entry + "/elsewhere",
          entry + "&extra=1",
        ]) {
          await show(body.replace("<form", `<form action="${target}"`))
          expect(await guide.run({ action: "inspect" })).toMatchObject({
            phase: "unsupported",
          })
        }
        await show(body, entry + "&extra=1")
        expect(await guide.run({ action: "inspect" })).toMatchObject({
          phase: "unsupported",
        })
        expect(posts).toEqual([])
      },
    )
  },
  10000,
)

headed(
  "a known eBay button cannot hide an unverified submission path",
  async () => {
    const ebay = `<form method="post" action="/auth/login">
      <input id="userid" name="userid" autocomplete="username">
      <button id="signin-continue-btn">Continue</button></form>`
    await exerciseLogin(
      "ebay",
      "/signin/",
      ebay,
      async ({ guide, posts, show }) => {
        expect(await inspect(guide, "unsupported")).toMatchObject({
          reason: "changed",
          loginChange: "unmapped",
        })
        await show(ebay.replace("/auth/login", "/signin/"))
        expect((await inspect(guide, "username")).loginChange).toBeUndefined()
        expect(posts).toEqual([])
      },
    )
  },
  10000,
)

headed(
  "a known LinkedIn selector recovers a changed label while approved self-posts stay usable",
  async () => {
    const linkedin = `<form method="post" action="/checkpoint/lg/login-submit">
      <input id="username" name="session_key" autocomplete="username">
      <input id="password" name="session_password" type="password" autocomplete="current-password">
      <button type="submit">Log in</button></form>`
    await exerciseLogin(
      "linkedin",
      "/login",
      linkedin,
      async ({ guide, show, posts }) => {
        expect(await guide.run({ action: "inspect" })).toEqual({
          phase: "checking",
        })
        expect(await inspect(guide, "credentials")).toMatchObject({
          loginChange: "form",
        })
        await openEditor(guide, "credentials")
        await show(
          linkedin
            .replace("/checkpoint/lg/login-submit", "/login/")
            .replace("Log in", "Sign in"),
          "/login/",
        )
        expect(
          (await inspect(guide, "credentials")).loginChange,
        ).toBeUndefined()
        await openEditor(guide, "credentials")
        expect(posts).toEqual([])
      },
    )
  },
  15000,
)

headed(
  "a stable new submission path is reportable but cannot receive credentials",
  async () => {
    await exerciseLogin(
      "github",
      "/login",
      changed.replace("/session", "/auth/login"),
      async ({ guide, posts, show }) => {
        expect(await guide.run({ action: "inspect" })).toEqual({
          phase: "checking",
        })
        expect(await inspect(guide, "unsupported")).toMatchObject({
          loginChange: "unmapped",
          reason: "changed",
        })
        expect(
          await guide.run({ action: "editor", stage: "credentials" }),
        ).toMatchObject({ phase: "unsupported" })
        await show(changed)
        expect(await guide.run({ action: "inspect" })).toEqual({
          phase: "checking",
        })
        await show('<div role="alert">Too many attempts</div>' + changed)
        await Bun.sleep(350)
        expect(await guide.run({ action: "inspect" })).toEqual({
          phase: "unsupported",
          reason: "limited",
        })
        expect(posts).toHaveLength(0)
      },
    )
  },
  10000,
)

headed(
  "an outstanding submission never follows a replacement sign-in link or replays a submit",
  async () => {
    await exerciseLogin(
      "github",
      "/login",
      changed,
      async ({ guide, tab, posts }) => {
        await evaluate(
          tab,
          `document.forms[0].onsubmit = () => {
      window.count = (window.count || 0) + 1;
      document.body.innerHTML = '<a href="/auth/login">Sign in</a>'; return false
    };void 0`,
        )
        await inspect(guide, "credentials")
        const first = await openEditor(guide, "credentials")
        let view = await input(guide, first, { type: "paste", text: owner })
        view = await input(guide, view, { type: "key", key: "Tab" })
        view = await input(guide, view, { type: "paste", text: password })
        await commit(guide, view)
        for (let i = 0; i < 3; i++) {
          expect(
            (await guide.run({ action: "inspect" })).loginChange,
          ).toBeUndefined()
          await Bun.sleep(340)
        }
        expect(await evaluate(tab, "[window.count,location.pathname]")).toEqual(
          [1, "/login"],
        )
        expect(posts).toHaveLength(0)
      },
    )
  },
  10000,
)

headed(
  "unsafe or ambiguous replacement forms and links never become usable login steps",
  async () => {
    await exerciseLogin(
      "github",
      "/login",
      changed,
      async ({ guide, tab, posts, show }) => {
        await waitForPage(tab, "document.readyState === 'complete'")
        for (const [body, path] of [
          [changed + changed],
          [changed.replace("post", "get")],
          [changed.replace("/session", "/register")],
          [changed.replace("/session", "https://example.test/session")],
          [changed.replace("current-password", "new-password")],
          [changed.replace("username", "one-time-code")],
          [changed.replace("<button", '<button formtarget="_blank"')],
          [changed.replace("<button", "<button hidden")],
          [changed.replace("<button", '<button aria-label="Create account"')],
          [form(username + secret, submit + submit)],
          [form(username + secret + '<input name="otp">')],
          [form(username + secret + '<input type="hidden" name="key">')],
          [form(username + secret, "<button>Authorize</button>")],
          [changed + '<div role="alert">Too many attempts</div>'],
          [changed + "<h1>Create account</h1>"],
          [changed + '<input name="captcha">'],
          [changed, "/auth/sign-in?next=https://example.test"],
          [changed, "/oauth/authorize"],
          [changed, "/account/reset"],
          [changed, "/unknown/sign-in"],
          ['<a href="https://example.test/login">Sign in</a>'],
          ['<a href="/sign-in?next=/foo">Sign in</a>'],
          ['<a href="/sign-in">Sign in</a><a href="/auth/login">Log in</a>'],
        ]) {
          await show(body, path ?? "/login")
          for (let i = 0; i < 2; i++) {
            const result = await guide.run({ action: "inspect" })
            expect(["unsupported", "checking"], body).toContain(
              result.phase ?? "",
            )
            expect(result.loginChange).toBeUndefined()
            // A first "checking" reply alone cannot prove that recovery
            // refused the candidate. Observe again past the stability delay.
            if (i === 0 && result.phase === "checking") await Bun.sleep(350)
          }
          expect(await evaluate(tab, "location.pathname+location.search")).toBe(
            path ?? "/login",
          )
        }
        expect(posts).toEqual([])
      },
    )
  },
  20000,
)
