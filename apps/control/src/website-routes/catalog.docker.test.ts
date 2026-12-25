import { expect, spyOn, test } from "bun:test"
import { isolatedLogin } from "../website-discovery-fixture"
import { websiteRoute } from "./index"
import * as releases from "./releases"

// Isolated dummy pages with distinct routes, known fields and no internet.
// Keep markup independent of the registry so a changed recipe fails here.
const origin = "https://business.example.org"
const fixture = `
if (dest.origin === routeSpec.service) {
  const path = dest.pathname
  const combined = path === "/login/"
  const account = '<a>Log out</a><span data-account-name id=nav-link-accountList-nav-line-1>Example account</span>'
  if (path === "/me/" || path === "/gp/css/homepage.html") {
    if (req.headers.cookie !== "__Host-fixture=ok" || visits!==1 || passwords!==1 || codes!==1)
      return res.end("Unexpected visit count")
    return res.end(account)
  }
  if (req.method === "GET") {
    visits++
    if (combined) return res.end('<form method=post action="/login/"><input name=email><input type=password name=pass><button name=login>Sign in</button></form>')
    if (path === "/ap/signin") return res.end('<form method=post action="/ap/signin"><input name=email><button id=continue>Continue</button></form>')
  }
  if (req.method === "POST") {
    if (path === "/ap/signin" && form.get("email")==="fixture")
      return res.end('<form method=post action="/ap/signin"><input type=password name=password><button id=signInSubmit>Sign in</button></form>')
    if ((combined && form.get("email")==="fixture" && form.get("pass")==="one-use") ||
      (path==="/ap/signin" && form.get("password")==="one-use")) {
      passwords++
      return res.end(combined ?
        '<form method=post action="/checkpoint/"><input name=otp autocomplete=one-time-code><button name=verify>Verify</button></form>' :
        '<form method=post action="/ap/mfa"><input name=otp autocomplete=one-time-code><button id=auth-signin-button>Verify</button></form>')
    }
    if ((path==="/checkpoint/" || path==="/ap/mfa") && form.get("otp")==="123456") {
      codes++
      res.setHeader("Set-Cookie", "__Host-fixture=ok; Path=/; Secure; HttpOnly")
      return res.end(account)
    }
  }
  return res.end("Unsupported request")
}
`

for (const site of ["www.facebook.com", "www.amazon.com", "www.amazon.ca"]) {
  test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
    "isolated built-in contract checks entry, password, code and account proof for " +
      site,
    async () => {
      const gate = spyOn(releases, "liveRoute").mockReturnValue(true)
      const decision = websiteRoute(`https://${site}`, "/")
      gate.mockRestore()
      if (decision.kind !== "builtin")
        throw Error("Expected a compiled contract")
      const builtin = {
        ...decision.builtin,
        origin,
        sessionCookie: "__Host-fixture",
      }
      const driver = isolatedLogin(false, fixture)
      try {
        const open = {
          action: "discover",
          privateLogin: true,
          origin,
          path: builtin.path,
          builtin,
        }
        const split = site !== "www.facebook.com"
        const first = split ? "username" : "credentials"
        const { phase, manualSafe } = await driver.run(open)
        expect(phase).toBe(first)
        expect(manualSafe).toBeUndefined()
        expect((await driver.run({ action: "verify" })).phase).toBe(first)
        if (split)
          expect(
            (await driver.run({ action: "username", username: "fixture" }))
              .phase,
          ).toBe("password")
        expect(
          (
            await driver.run({
              action: "login",
              username: "fixture",
              password: "one-use",
            })
          ).phase,
        ).toBe("code")
        expect(
          (await driver.run({ action: "code", code: "123456" })).phase,
        ).toBe("account")
        const review = await driver.run({ action: "review" })
        expect(review.clean).toBe(true)
        expect(review.identity).toBe("Example account")
        expect((await driver.run({ action: "confirm" })).confirmed).toBe(true)
      } finally {
        driver.close()
      }
    },
    45000,
  )
}

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "isolated route refuses a changed submitter before a field can be populated",
  async () => {
    const gate = spyOn(releases, "liveRoute").mockReturnValue(true)
    const decision = websiteRoute("https://www.amazon.ca", "/")
    gate.mockRestore()
    if (decision.kind !== "builtin") throw Error("Expected a compiled contract")
    const builtin = {
      ...decision.builtin,
      origin,
      sessionCookie: "__Host-fixture",
    }
    const driver = isolatedLogin(
      false,
      fixture.replace("id=continue", "id=unknown"),
    )
    try {
      const view = await driver.run({
        action: "discover",
        privateLogin: true,
        origin,
        path: builtin.path,
        builtin,
      })
      expect(view.phase).toBe("unsupported")
      expect(view.manualSafe).toBeUndefined()
      expect(
        (await driver.run({ action: "username", username: "fixture" })).refused,
      ).toBe(true)
    } finally {
      driver.close()
    }
  },
  20000,
)
