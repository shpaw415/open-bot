import { expect, test } from "bun:test"
import {
  desktopService,
  desktopSite,
  loginFormAllowed,
  loginLanding,
  taskLanding,
} from "./desktop-login-sites"

function outlook(origin: string) {
  const site = desktopSite(origin)
  if (!site) throw Error("Missing Outlook service")
  return site
}

const personal = outlook("https://outlook.live.com")
const work = outlook("https://outlook.office.com")
const entra = "https://login.microsoftonline.com"
const live = "https://login.live.com"
const authorize = `${entra}/common/oauth2/v2.0/authorize`
const client = "9199bf20-a13f-4107-85dc-02114787ef48"

test("Outlook shortcuts keep the account type and start on a fixed mail page", () => {
  for (const name of ["outlook", "hotmail", "outlook-personal"])
    expect(desktopService(name)?.entry).toBe(
      "https://outlook.live.com/mail/?prompt=select_account",
    )
  for (const name of [
    "outlook-work",
    "outlook-365",
    "office365",
    "microsoft365",
  ])
    expect(desktopService(name)?.entry).toBe("https://outlook.office.com/mail/")
  expect(desktopSite("https://hotmail.com")).toBe(personal)
  expect(desktopSite("https://outlook.office365.com")).toBe(work)
  expect(desktopSite("https://outlook.cloud.microsoft")).toBe(work)
  for (const origin of [entra, live, "https://outlook.live.com.example.org"])
    expect(desktopSite(origin)).toBeUndefined()
})

test("only the Outlook web client can request the selected mailbox's return address", () => {
  for (const [site, other, redirect] of [
    [personal, work, "https://outlook.live.com/mail/"],
    [work, personal, "https://outlook.cloud.microsoft/mail/"],
    [work, personal, "https://outlook.office.com/mail/"],
  ] as const) {
    const params = new URLSearchParams({
      client_id: client,
      redirect_uri: redirect,
      state: "fixture",
    })
    const url = `${authorize}?${params}`
    expect(loginFormAllowed(site, url)).toBe(true)
    expect(loginFormAllowed(other, url)).toBe(false)
    for (const invalid of [
      authorize,
      url.replace(client, "different-client"),
      url.replace("mail", "calendar"),
      `${url}&redirect_uri=https://example.org/`,
      `${url}&client_id=${client}`,
      `${url}&CLIENT_ID=other`,
      url.replace("/common/", "/tenant/"),
      url.replace(entra, `${entra}.example.org`),
    ])
      expect(loginFormAllowed(site, invalid)).toBe(false)
  }
})

test("only personal Outlook accepts the Microsoft account bridge", () => {
  const params = new URLSearchParams({
    client_id: "51483342-085c-4d86-bf88-cf50c7252078",
    redirect_uri: `${entra}/common/federation/oauth2msa`,
  })
  const bridge = `${live}/oauth20_authorize.srf?${params}`
  expect(loginFormAllowed(personal, bridge)).toBe(true)
  expect(loginFormAllowed(work, bridge)).toBe(false)
  expect(loginFormAllowed(personal, bridge.replace("oauth2msa", "other"))).toBe(
    false,
  )
  expect(loginFormAllowed(work, `${live}/ppsecure/post.srf`)).toBe(false)
  for (const site of [personal, work]) {
    expect(loginFormAllowed(site, `${entra}/common/login`)).toBe(true)
    for (const url of [
      site.landing,
      `${entra}/common/login?client_id=someone-else`,
      `${entra}/common/login?REDIRECT_URI=https://example.org`,
      `${entra}/common/consent`,
      `${entra}/common/adminconsent`,
      "https://login.example.org/common/login",
      "https://user@login.microsoftonline.com/common/login",
      "http://login.microsoftonline.com/common/login",
    ])
      expect(loginFormAllowed(site, url)).toBe(false)
  }
})

test("review only the selected service's default mailbox and hand back a clean page", () => {
  for (const site of [personal, work]) {
    const inbox = `${site.landing}0/inbox?example=discard#fragment`
    expect(loginLanding(site, inbox)).toBe("home")
    expect(taskLanding(site, inbox)).toBe(site.landing)
    const other = site === personal ? work : personal
    for (const url of [
      other.landing,
      `${site.landing}1/inbox`,
      `${site.landing}user@example.org/`,
      `${site.landing}inbox/id/message`,
      `${site.landing}deeplink/compose`,
    ]) {
      expect(loginLanding(site, url)).not.toBe("home")
      expect(() => taskLanding(site, url)).toThrow()
    }
  }
  const office = "https://outlook.office.com/mail/"
  expect(loginLanding(work, office)).toBe("home")
  expect(taskLanding(work, `${office}inbox#fragment`)).toBe(office)
})
