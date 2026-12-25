import { expect, test } from "bun:test"
import {
  desktopService,
  desktopSite,
  loginFormAllowed,
  loginLanding,
  reservedLoginOrigin,
  taskLanding,
} from "./desktop-login-sites"
import { steamLogins } from "./login-steam"

test("Steam shortcuts choose a fixed consumer site and keep community tasks separate from the store", () => {
  for (const [target, entry] of [
    ["Steam", "https://store.steampowered.com/login/"],
    ["steampowered.com", "https://store.steampowered.com/login/"],
    ["Steam Workshop", "https://steamcommunity.com/login/home/"],
    ["Steam Market", "https://steamcommunity.com/login/home/"],
    ["Steam Support", "https://help.steampowered.com/login/"],
  ])
    expect(desktopService(target)?.entry).toBe(entry)
  for (const origin of [
    "https://login.steampowered.com",
    "https://partner.steampowered.com",
    "https://unlisted.steamcommunity.com",
  ]) {
    expect(reservedLoginOrigin(origin)).toBe(true)
    expect(desktopSite(origin)).toBeUndefined()
  }
  expect(desktopSite("https://steampowered.com")).toBe(desktopService("steam"))
})

test("only direct Steam login pages may receive fields, never OpenID or a foreign return address", () => {
  for (const site of steamLogins) {
    expect(loginFormAllowed(site, site.entry)).toBe(true)
    for (const url of [
      site.origin + "/openid/login",
      site.origin + "/account/",
      site.entry + "?goto=openid%2Flogin",
      site.entry + "?redir=https://example.test",
      site.entry + "#login",
      site.entry.replace("https://", "https://user@"),
      site.entry.replace("https://", "http://"),
      site.entry.replace(site.origin, site.origin + ".example.test"),
      ...steamLogins.filter((s) => s !== site).map((s) => s.entry),
    ])
      expect(loginFormAllowed(site, url)).toBe(false)
    for (const path of [
      "/openid/login",
      "/tradeoffer/new/",
      "/checkout/",
      "/wizard/HelpWithLogin",
    ]) {
      expect(loginLanding(site, site.origin + path)).not.toBe("home")
      expect(() => taskLanding(site, site.origin + path)).toThrow()
    }
    for (const other of steamLogins.filter((s) => s !== site))
      expect(loginLanding(site, other.landing)).toBe("wrongPage")
  }
  const support = desktopService("steam-support")!
  for (const lang of ["fr", "en"]) {
    expect(
      loginFormAllowed(support, support.origin + "/" + lang + "/login/"),
    ).toBe(true)
    expect(
      taskLanding(
        support,
        support.origin + "/" + lang + "/?ref=discard#private",
      ),
    ).toBe(support.landing)
  }
})
