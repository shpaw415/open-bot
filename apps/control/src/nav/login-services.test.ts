import { expect, test } from "bun:test"
import {
  desktopService,
  desktopServices,
  desktopSite,
  loginFormAllowed,
  loginLanding,
  reservedLoginOrigin,
  taskLanding,
} from "./desktop-login-sites"
import { serviceLogins } from "./login-services"

test("every built-in connection resolves by name and alias with a fixed HTTPS entry and return", () => {
  expect(desktopServices).toHaveLength(38)
  for (const site of desktopServices) {
    for (const alias of [site.id, site.name, ...(site.aliases ?? [])])
      expect(desktopService(" " + alias.toUpperCase() + " ")).toBe(site)
    for (const origin of [site.origin, ...(site.origins ?? [])]) {
      expect(desktopSite(origin)).toBe(site)
      expect(desktopSite(origin + ".example.org")).toBeUndefined()
      expect(reservedLoginOrigin(origin)).toBe(true)
    }
    expect(new URL(site.entry).origin).toBe(site.origin)
    expect(site.entry).toStartWith("https://")
    expect(site.landing).toStartWith("https://")
    expect(loginLanding(site, site.landing)).toBe("home")
    const dirty = site.landing + "?session=private#id"
    if (site.fields?.ai) expect(() => taskLanding(site, dirty)).toThrow()
    else expect(taskLanding(site, dirty)).toBe(site.landing)
    for (const rule of site.login ?? [])
      expect(reservedLoginOrigin(rule.origin)).toBe(true)
    if (site.fields) {
      expect(loginFormAllowed(site, site.landing)).toBe(false)
      expect(() => taskLanding(site, site.origin + "/unrelated")).toThrow()
    }
  }
  expect(desktopService("eBay Canada")?.id).toBe("ebay-ca")
  expect(desktopService("GitHub/session")).toBeUndefined()
  expect(desktopService("Outlook?redirect=work")).toBeUndefined()
  expect(desktopService("AliAbba")?.id).toBe("alibaba")
})

test("login routes and landing pages stay separate across services and regions", () => {
  for (const site of serviceLogins) {
    expect(loginFormAllowed(site, site.entry)).toBe(true)
    expect(loginLanding(site, site.entry)).toBe("stillSigningIn")
    for (const other of serviceLogins) {
      if (other === site) continue
      expect(loginFormAllowed(site, other.entry)).toBe(false)
      expect(loginLanding(site, other.landing)).toBe("wrongPage")
    }
    for (const target of [
      site.origin + "/oauth/authorize",
      site.origin + "/join",
      site.entry.replace("https://", "http://"),
      site.entry.replace("https://", "https://user@"),
      site.entry.replace(site.origin, site.origin + ".example.test"),
    ])
      expect(loginFormAllowed(site, target)).toBe(false)
  }
})
