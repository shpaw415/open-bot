import { expect, test } from "bun:test"
import {
  desktopService,
  desktopSite,
  loginFormAllowed,
  loginLanding,
  taskLanding,
} from "./desktop-login-sites"
import { shoppingLogins } from "./login-shopping"

function site(id: string) {
  const result = shoppingLogins.find((entry) => entry.id === id)
  if (!result) throw Error("Missing shopping service")
  return result
}

test("the two Newegg stores start a fresh session and stay in their own region", () => {
  const us = site("newegg")
  const ca = site("newegg-ca")
  expect(desktopService("newegg-us")).toBe(us)
  for (const [store, other, suffix] of [
    [us, ca, "com"],
    [ca, us, "ca"],
  ] as const) {
    const entry = new URL(store.entry)
    expect(entry.origin).toBe(`https://secure.newegg.${suffix}`)
    expect(entry.pathname).toBe("/NewMyAccount/AccountLogin.aspx")
    expect(entry.searchParams.get("nextpage")).toBe(
      `https://www.newegg.${suffix}/`,
    )
    expect(desktopSite(new URL(store.landing).origin)).toBe(store)
    const form = `${entry.origin}/identity/signin?tk=fixture`
    expect(loginFormAllowed(store, form)).toBe(true)
    expect(loginFormAllowed(other, form)).toBe(false)
    expect(
      loginFormAllowed(store, `${entry.origin}/identity/sessionexpire`),
    ).toBe(false)
    expect(loginLanding(store, other.landing)).toBe("wrongPage")
  }
})

test("Alibaba.com pins its return address and AliExpress never uses the seller form", () => {
  const alibaba = site("alibaba")
  expect(desktopService("aliabba")).toBe(alibaba)
  expect(loginFormAllowed(alibaba, alibaba.entry)).toBe(true)
  for (const url of [
    alibaba.entry.split("?")[0],
    `${alibaba.entry}.example.org`,
    `${alibaba.entry}&RETURN_URL=https://example.org`,
    `${alibaba.entry}&return_url=https://www.alibaba.com`,
  ])
    expect(loginFormAllowed(alibaba, url)).toBe(false)
  const express = site("aliexpress")
  expect(loginFormAllowed(express, express.entry)).toBe(true)
  expect(
    loginFormAllowed(express, "https://login.aliexpress.com/seller.htm"),
  ).toBe(false)
  expect(
    loginFormAllowed(
      express,
      "https://www.aliexpress.com/p/ug-login-page/register.html",
    ),
  ).toBe(false)
})

test("a shopping return page never grants field access or forwards provider parameters", () => {
  for (const store of shoppingLogins) {
    expect(loginFormAllowed(store, store.landing)).toBe(false)
    expect(loginLanding(store, store.entry)).not.toBe("home")
    expect(
      taskLanding(store, `${store.landing}?tracking=discard#discard`),
    ).toBe(store.landing)
    expect(loginLanding(store, `${store.landing}cart`)).not.toBe("home")
  }
})
