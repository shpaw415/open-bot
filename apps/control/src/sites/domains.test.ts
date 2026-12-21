import { afterEach, expect, setSystemTime, test } from "bun:test"
import {
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { normalizeDomain, verifyDomain } from "./domains"

const config = {
  domain: "sites.hosted.test",
  dashboard: "https://dashboard.example.co.uk",
  pages: "https://frames.another.test",
}
const claim = {
  host: "shop.customer.test",
  proof: "open-bot=claim123",
  target: "s-123.sites.hosted.test",
}
const cancelled = { status: "suspended", expiresAt: 0 } as const
const failure = { status: "renewal-failed", expiresAt: 0 } as const
const dirs: string[] = []
afterEach(() => {
  setSystemTime()
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function fixture(san: string | null = claim.host) {
  const dir = mkdtempSync(join(tmpdir(), "custom-domain-"))
  dirs.push(dir)
  const path = join(dir, `${claim.host}.pem`)
  const result = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    `/CN=${claim.host}`,
    ...(san ? ["-addext", `subjectAltName=DNS:${san}`] : []),
    "-keyout",
    join(dir, "test.key"),
    "-out",
    path,
  ])
  expect(result.exitCode).toBe(0)
  return { dir, path }
}

function dns(txt = [[claim.proof]], cnames = [claim.target]) {
  return {
    resolveTxt: async (_: string) => txt,
    resolveCname: async (_: string) => cnames,
  }
}

test("canonical names accept ASCII, A-labels, and a single root dot", () => {
  for (const host of [
    claim.host,
    "tenant.github.io",
    "xn--bcher-kva.de",
    "catalog.example.org",
  ])
    expect(normalizeDomain(`${host.toUpperCase()}.`, config)).toBe(host)
})

test("protected origins and registrable domains, suffixes and malformed claims are rejected", () => {
  expect(() =>
    normalizeDomain(claim.host, { ...config, domain: "hosted.org" }),
  ).toThrow()
  for (const host of [
    config.domain,
    claim.target,
    "hosted.test",
    "OTHER.HOSTED.TEST.",
    "example.co.uk",
    "app.example.co.uk",
    "dashboard.example.co.uk",
    "frames.another.test",
    "another.test",
    "x.frames.another.test",
    "com",
    "co.uk",
    "github.io",
    "test",
    "example.internal",
    "site.invalid",
    "home.arpa",
    "a.local",
    "a.localhost",
    "demo.onion",
    "foo.unknown",
    "foo.xn--a",
    "xn--a.ca",
    "127.0.0.1",
    "127.1",
    "0x7f000001",
    "::1",
    "[::1]",
    "10.0.0.1",
    "localhost",
    "*.company.com",
    "x..store.com",
    "*.shop.customer.test",
    "shop.customer.test..",
    "/shop.customer.test",
    "shop.customer.test#",
    "shop.customer.test:443",
    "https://shop.customer.test",
    "user@shop.customer.test",
    "shop.customer.test ",
    " shop.customer.test",
    "shop.customer.test\n",
    "shop.customer.test\0",
    "shop%2Ecustomer.test",
    "shop\\customer.test",
    "K.customer.test",
    "bücher.de",
    "bücher。de",
    ".invalid.test",
    "a-.test",
    "-a.test",
    "odd_name.test",
    "../anything",
    `${"a".repeat(64)}.test`,
    `${"x".repeat(60)}.${(`${"y".repeat(60)}.`).repeat(3)}test`,
  ])
    expect(() => normalizeDomain(host, config)).toThrow()
})

test("the exact challenge and CNAME are checked afresh before trusting a current matching SAN", async () => {
  const { dir } = fixture()
  const names: string[] = []
  const resolver = {
    resolveTxt: async (name: string) => {
      names.push(name)
      return [["open-bot=", "claim123"]]
    },
    resolveCname: async (name: string) => {
      names.push(name)
      return [`${claim.target.toUpperCase()}.`]
    },
  }
  const result = await verifyDomain(claim, dir, resolver)
  expect(result.status).toBe("active")
  expect(result.expiresAt).toBeGreaterThan(Date.now())
  expect(
    await verifyDomain({ ...claim, proof: "open-bot=rotated" }, dir, resolver),
  ).toEqual(cancelled)
  expect(names).toEqual([
    `_open-bot.${claim.host}`,
    claim.host,
    `_open-bot.${claim.host}`,
    claim.host,
  ])
  setSystemTime(result.expiresAt)
  expect(await verifyDomain(claim, dir, dns())).toEqual(failure)
  setSystemTime(1000)
  expect(await verifyDomain(claim, dir, dns())).toEqual(failure)
})

test("lost proof, stale routing and conflicting records suspend immediately despite a matching leaf", async () => {
  const { dir } = fixture()
  for (const resolver of [
    dns([]),
    dns([["stale"]]),
    dns([[claim.proof], ["old"]]),
    dns([[`${claim.proof}x`]]),
    dns(undefined, []),
    dns(undefined, [claim.target, "wrong.test"]),
    dns(undefined, [`${claim.target}.evil.test`]),
    {
      ...dns(),
      resolveTxt: async () => {
        throw Error("private resolver diagnostics")
      },
    },
    {
      ...dns(),
      resolveCname: async () => {
        throw Error("private resolver diagnostics")
      },
    },
  ])
    expect(await verifyDomain(claim, dir, resolver)).toEqual(cancelled)
  let calls = 0
  expect(
    await verifyDomain({ ...claim, host: "../evil.test" }, dir, {
      ...dns(),
      resolveTxt: async () => {
        calls++
        return [[claim.proof]]
      },
    }),
  ).toEqual(cancelled)
  expect(calls).toBe(0)
})

test("matching proof alone cannot activate a missing, wrong, unsafe or malformed leaf", async () => {
  expect(await verifyDomain(claim, undefined, dns())).toEqual(failure)
  expect(
    await verifyDomain(claim, fixture("someone.else.test").dir, dns()),
  ).toEqual(failure)
  expect(await verifyDomain(claim, fixture(null).dir, dns())).toEqual(failure)
  const { dir, path } = fixture()
  renameSync(path, `${path}.bak`)
  expect(await verifyDomain(claim, dir, dns())).toEqual(failure)
  symlinkSync(`${path}.bak`, path)
  expect(await verifyDomain(claim, dir, dns())).toEqual(failure)
  rmSync(path)
  writeFileSync(path, "invalid TLS file")
  expect(await verifyDomain(claim, dir, dns())).toEqual(failure)
  writeFileSync(path, Buffer.alloc(32769))
  expect(await verifyDomain(claim, dir, dns())).toEqual(failure)
})

test("an unresponsive resolver is cancelled within the check deadline", async () => {
  let stopped = false
  const result = await verifyDomain(claim, undefined, {
    ...dns(),
    resolveTxt: () => new Promise<string[][]>(() => {}),
    cancel() {
      stopped = true
    },
  })
  expect(stopped).toBeTrue()
  expect(result).toEqual(cancelled)
}, 6000)

test("the setup and runtime platform check rejects sibling origins across public suffixes", async () => {
  const { validatePlatform } = await import("./platform")
  expect(() =>
    validatePlatform("sites.example.co.uk", "https://app.example.co.uk"),
  ).toThrow()
  expect(() =>
    validatePlatform(
      "sites.example.com",
      "https://control.test",
      "https://pages.example.com",
    ),
  ).toThrow()
  expect(() =>
    validatePlatform("sites.example.co.uk", "https://app.other.co.uk"),
  ).not.toThrow()
})

test("the configured sign-in adapters reserve their registrable domains across both hosting paths", async () => {
  const { signInHosts, validatePlatform } = await import("./platform")
  const signIns = signInHosts('[{"origin":"https://identity.bank.co.uk"}]')
  expect(() =>
    validatePlatform(
      "apps.bank.co.uk",
      config.dashboard,
      config.pages,
      signIns,
    ),
  ).toThrow()
  expect(() =>
    normalizeDomain("docs.bank.co.uk", { ...config, signIns }),
  ).toThrow()
  expect(normalizeDomain(claim.host, { ...config, signIns })).toBe(claim.host)
})
