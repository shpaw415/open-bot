import { expect, test } from "bun:test"
import { accountsBySite, makeDefault, saveAccount } from "./accounts"
import { readLogins } from "./imports"
import { prepareSave, unlock } from "./vault"

const site = "https://store.example.test"
const personal = { origin: site, username: "personal", password: "synthetic-A" }
const work = { origin: site, username: "work", password: "synthetic-B" }
const port = { ...personal, origin: `${site}:9443` }
const shop = { ...work, origin: "https://shop.store.example.test" }
const entries = [personal, port, shop, work]

test("search and request scoping keep the original roles and vault indices", () => {
  const sites = accountsBySite(entries)
  expect([...sites.keys()]).toEqual([site, port.origin, shop.origin])
  expect(sites.get(site)).toEqual([
    { entry: personal, index: 0, isDefault: true },
    { entry: work, index: 3, isDefault: false },
  ])
  expect(sites.get(port.origin)?.[0].isDefault).toBe(true)
  expect(sites.get(shop.origin)?.[0].isDefault).toBe(true)
  const matches = accountsBySite(entries, site, " WORK ")
  expect([...matches]).toEqual([
    [site, [{ entry: work, index: 3, isDefault: false }]],
  ])
  expect(accountsBySite(entries, site, personal.password).size).toBe(0)
})

test("promotion keeps other accounts in order and deletion falls back to the next login", () => {
  const third = { ...personal, username: "family" }
  const before = [...entries, third]
  const next = makeDefault(before, 4)
  expect(before).toEqual([personal, port, shop, work, third])
  expect(next).toEqual([third, personal, port, shop, work])
  expect(
    accountsBySite(next)
      .get(site)
      ?.map((a) => a.isDefault),
  ).toEqual([true, false, false])
  expect(accountsBySite(next.slice(1)).get(site)?.[0].entry).toEqual(personal)
  expect(accountsBySite([port, shop]).has(site)).toBe(false)
})

test("editing in place keeps each role and moving a login respects both sites' defaults", () => {
  const renamed = { ...personal, username: "home" }
  const updated = saveAccount(entries, 0, renamed)
  expect(updated).toEqual([renamed, port, shop, work])
  const changed = { ...work, password: "synthetic-C" }
  expect(saveAccount(updated, 3, changed)).toEqual([
    renamed,
    port,
    shop,
    changed,
  ])
  const moved = { ...renamed, origin: port.origin, password: "synthetic-D" }
  const sites = accountsBySite(saveAccount(updated, 0, moved))
  expect(sites.get(site)).toEqual([{ entry: work, index: 2, isDefault: true }])
  expect(sites.get(port.origin)).toEqual([
    { entry: port, index: 0, isDefault: true },
    { entry: moved, index: 3, isDefault: false },
  ])
  expect(saveAccount([personal], -1, work)).toEqual([personal, work])
})

test("imports append to existing sites and the first selected login leads a new site", () => {
  const items = readLogins(
    "Url,Username,Password\n" +
      "https://STORE.example.test:443/login,team,synthetic-E\n" +
      "https://new.example.test/a,first,synthetic-F\n" +
      "https://new.example.test/b,second,synthetic-G",
  )
  const sites = accountsBySite([...entries, ...items])
  expect(sites.get(site)?.map((row) => row.isDefault)).toEqual([
    true,
    false,
    false,
  ])
  expect(sites.get("https://new.example.test")).toEqual([
    { entry: items[1], index: 5, isDefault: true },
    { entry: items[2], index: 6, isDefault: false },
  ])
})

test("existing vaults and master password changes preserve the chosen order without new fields", async () => {
  const master = "synthetic password for testing"
  const rotated = "new synthetic password for testing"
  const initial = await prepareSave("owner", entries, null, master)
  const existing = await unlock("owner", master, initial.vault.record)
  expect(accountsBySite(existing.entries).get(site)?.[0].entry).toEqual(
    personal,
  )
  const promoted = makeDefault(existing.entries, 3)
  const saved = await prepareSave("owner", promoted, existing)
  const reopened = await unlock("owner", master, saved.vault.record)
  const changed = await prepareSave(
    "owner",
    reopened.entries,
    reopened,
    rotated,
  )
  const final = await unlock("owner", rotated, changed.vault.record)
  expect(final.entries).toEqual([work, personal, port, shop])
  expect(accountsBySite(final.entries).get(site)?.[0].entry).toEqual(work)
})
