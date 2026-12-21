import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  isSitePath,
  MAX_ARCHIVE_BYTES,
  parseSiteArchive,
  reservedSitePath,
} from "./archive"

const spec = { version: 1, name: "field-notes", assets: "./public" }
const manifest = "open-bot.app.json"
const entry = "public/index.html"
const html = "<h1>Field notes</h1>"
const hash = (data: string) => createHash("sha256").update(data).digest("hex")

function member(
  path: string,
  body: string | Buffer = "",
  type = "0",
  edit?: (header: Buffer) => void,
) {
  const data = Buffer.from(body)
  const header = Buffer.alloc(512)
  header.write(path, 0, 100)
  header.write(data.length.toString(8).padStart(11, "0"), 124)
  header.fill(32, 148, 156)
  header.write(type, 156)
  header.write("ustar\x0000", 257)
  edit?.(header)
  const checksum = header.reduce((sum, n) => sum + n, 0)
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148)
  return Buffer.concat([
    header,
    data,
    Buffer.alloc((512 - (data.length % 512)) % 512),
  ])
}
const app = member(manifest, JSON.stringify(spec))
const index = member(entry, html)
const end = Buffer.alloc(1024)
const archive = (...records: Buffer[]) => Buffer.concat([...records, end])

test("a real ustar inventory is stable across file order, root choice, metadata and formatting", () => {
  const dir = mkdtempSync(join(tmpdir(), "site-archive-"))
  const folder = "a".repeat(95)
  const file = `${folder}/app.12ab34cd.js`
  const js = "throw Error('must never run')"
  try {
    mkdirSync(join(dir, "public", folder), { recursive: true })
    writeFileSync(join(dir, manifest), JSON.stringify(spec, null, 2))
    writeFileSync(join(dir, entry), html)
    writeFileSync(join(dir, "public", file), js)
    const tar = Bun.spawnSync(
      ["tar", "--format=ustar", "-cf", "-", manifest, "public"],
      { cwd: dir },
    )
    expect(tar.exitCode).toBe(0)
    const result = parseSiteArchive(tar.stdout)
    tar.stdout.fill(0)
    const files = [
      [file, hash(js)],
      ["index.html", hash(html)],
    ]
    expect(result.digest).toBe(
      hash(JSON.stringify([1, spec.name, false, files])),
    )
    expect(result.files.map((f) => [f.path, f.digest])).toEqual(files)
    expect(new TextDecoder().decode(result.files[0].bytes)).toBe(js)
    const moved = (spaFallback: boolean) =>
      parseSiteArchive(
        archive(
          member("app.12ab34cd.js", js, "0", (h) =>
            h.write(`out/dist/${folder}`, 345),
          ),
          member("out/dist/index.html", html),
          member(
            manifest,
            JSON.stringify({ ...spec, assets: "./out/dist", spaFallback }),
          ),
        ),
      )
    expect(moved(false)).toEqual(result)
    expect(moved(true).digest).not.toEqual(result.digest)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("manifest validation is closed, unambiguous and free of input in diagnostics", () => {
  for (const value of [
    "not-json",
    "null",
    "[]",
    "{}",
    JSON.stringify({ ...spec, version: 2 }),
    JSON.stringify({ ...spec, name: "Private Name" }),
    JSON.stringify({ ...spec, assets: "public" }),
    JSON.stringify({ ...spec, assets: "./../other" }),
    JSON.stringify({ ...spec, spaFallback: 1 }),
    JSON.stringify({ ...spec, bindings: [] }),
    '{"name":"redacted","na\\u006de":"field-notes","version":1,"assets":"./public"}',
    '{"name":"redacted",}',
    JSON.stringify(spec).padEnd(4097, " "),
    Buffer.from([0xff]),
  ]) {
    expect(() =>
      parseSiteArchive(archive(member(manifest, value), index)),
    ).toThrow(
      /^Invalid (project JSON|version 1 site manifest|project manifest)$|^Archive needs a root/,
    )
  }
  for (const data of [
    archive(index),
    archive(app),
    archive(app, member(entry)),
    archive(app, index, app),
    archive(app, index, member("server.js")),
  ])
    expect(() => parseSiteArchive(data)).toThrow()
})

test("no hidden content, credentials, private project files or server-side artifacts", () => {
  for (const path of [
    ".env",
    ".git/HEAD",
    "open-bot.app.json",
    "x/open-bot.plugin.json",
    "server.js",
    "assets/site.server.js",
    "bundle.js.map",
    "src.ts",
    "worker.mjs",
    "package.json",
    "node_modules/a.js",
    "credentials.json",
    "api_key.txt",
    "service-account-key.json",
    "access_tokens.json",
    "secret.txt",
    "private/key.json",
    "index.php",
    "archive.zip",
    "page.json.map.js",
    "api/data.json",
  ])
    expect(() =>
      parseSiteArchive(archive(app, index, member(`public/${path}`))),
    ).toThrow()
  for (const text of [
    '{"client_secret": "sensitive"}',
    "-----BEGIN RSA PRIVATE KEY-----",
    `ghp_${"x".repeat(36)}`,
    "//# sourceMappingURL=data:application/json;base64,e30=",
  ])
    expect(() =>
      parseSiteArchive(archive(app, index, member("public/data.js", text))),
    ).toThrow("Possible credentials or source map in site assets")
})

test("raw archive and visitor paths share a canonical spelling and deny platform routes", () => {
  for (const path of [
    "",
    "/abc",
    "abc/",
    "abc//def",
    "abc/./def",
    "x/../def",
    "../abc",
    "a.",
    "é.txt",
    "a\\b",
    "a?b",
    "a#b",
    "%2e%2e",
    "a:fake",
    " a",
    "a\n",
    "x".repeat(256),
    `${"z/".repeat(16)}x`,
  ])
    expect(isSitePath(path)).toBeFalse()
  for (const path of [
    "index.html",
    "path/to/file",
    "_next/file-name.abc.woff2",
    "foo_bar/Doc.pdf",
  ])
    expect(isSitePath(path)).toBeTrue()
  for (const key of [
    "api",
    "worker-hooks",
    "_openbot",
    "_ob",
    "__openbot",
    "desktop",
    "ws",
    "auth",
    ".well-known",
    "_api",
  ]) {
    expect(reservedSitePath(key)).toBeTrue()
    expect(reservedSitePath(`${key.toUpperCase()}/app.js`)).toBeTrue()
    expect(reservedSitePath(`${key}-example`)).toBeFalse()
  }
  for (const path of [
    "../public/local.js",
    "/public/index.css",
    "public/./foo.svg",
    "public/../test.txt",
    "public/%2e%2e/a.txt",
    "public/sub\\other.css",
    "public//x.txt",
    "public/é.html",
    "public/x.txt\0ignored",
    "public/index.html",
    "public/Index.html",
    "public/index.html/a.css",
  ])
    expect(() => parseSiteArchive(archive(app, index, member(path)))).toThrow()
  for (const pair of [
    [member("public/x.txt/y.txt"), member("public/x.txt")],
    [member("public/foo/a.txt"), member("public/Foo/b.txt")],
    [member("public/", "", "5"), member("public", "", "5")],
  ])
    expect(() => parseSiteArchive(archive(app, index, ...pair))).toThrow()
})

test("malformed headers, hidden payloads and unsupported tar features fail closed", () => {
  for (const type of [
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "g",
    "x",
    "S",
    "L",
    "K",
  ])
    expect(() =>
      parseSiteArchive(archive(app, member(entry, html, type))),
    ).toThrow()
  const tampered = archive(app, index)
  tampered[0] ^= 1
  const padding = archive(app, index)
  padding[1023] = 42
  for (const bytes of [
    tampered,
    padding,
    archive(app, index).subarray(0, -1),
    Buffer.concat([app, index]),
    Buffer.concat([app, index, Buffer.alloc(512)]),
    archive(app, index, end, index),
    ...[
      "-1",
      `\0${html.length.toString(8).padStart(10, "0")}`,
      "123X",
      "11\x00001",
      "77777777777",
      "100000000000",
    ].map((raw) =>
      archive(
        app,
        member(entry, html, "0", (h) => h.write(raw, 124)),
      ),
    ),
    archive(
      app,
      member(entry, html, "0", (h) => h.write("bad", 257)),
    ),
    archive(
      app,
      member(entry, html, "0", (h) => h.write("bad", 157)),
    ),
    archive(
      app,
      member(entry, html, "0", (h) => h.write("..", 345)),
    ),
  ])
    expect(() => parseSiteArchive(bytes)).toThrow()
})

test("size, count and expansion budgets are inclusive and checked before publication", () => {
  const max = Buffer.alloc(2 * 1024 * 1024, 65)
  const full = [
    app,
    member(entry, max),
    ...["a", "b", "c"].map((n) => member(`public/${n}.txt`, max)),
  ]
  expect(parseSiteArchive(archive(...full)).files).toHaveLength(4)
  expect(() =>
    parseSiteArchive(archive(...full, member("public/more.txt", "x"))),
  ).toThrow("8 MiB")
  expect(() =>
    parseSiteArchive(archive(app, member(entry, Buffer.alloc(max.length + 1)))),
  ).toThrow("2 MiB")
  expect(() => parseSiteArchive(Buffer.alloc(MAX_ARCHIVE_BYTES + 1))).toThrow(
    "10 MiB",
  )
  const files = Array.from({ length: 255 }, (_, i) => member(`public/${i}.css`))
  expect(parseSiteArchive(archive(app, index, ...files)).files).toHaveLength(
    256,
  )
  expect(() =>
    parseSiteArchive(archive(app, index, ...files, member("public/extra.js"))),
  ).toThrow("256 files")
})

test("mixed and API-only digests bind private code, exact routes and bounded grants", () => {
  const route = {
    method: "GET",
    path: "/api/notes",
    handler: "notes",
    access: "member",
  }
  const worker = { entry: "./src/list.ts", routes: [route] }
  const bindings = { DB: { kind: "sqlite", access: "read" } }
  const source = "export default () => ({ok:true})"
  const mixed = { ...spec, worker, bindings }
  const parse = (value: unknown, code = source, ...files: Buffer[]) =>
    parseSiteArchive(
      archive(
        member(
          manifest,
          typeof value === "string" ? value : JSON.stringify(value),
        ),
        member("src/", "", "5"),
        member("src/list.ts", code),
        ...files,
      ),
    )
  const build = parse(mixed, source, index)
  expect(build.files.map((f) => f.path)).toEqual(["index.html"])
  expect(build.program).toMatchObject({
    source,
    live: false,
    database: true,
    routes: [route],
  })
  expect(parse({ ...mixed, assets: undefined }).files).toEqual([])
  expect(parse(mixed, `${source} `, index).digest).not.toBe(build.digest)
  expect(
    parse({ ...mixed, bindings: undefined }, source, index).digest,
  ).not.toBe(build.digest)
  expect(
    parse(
      {
        ...mixed,
        worker: { ...worker, routes: [{ ...route, access: "public" }] },
      },
      source,
      index,
    ).digest,
  ).not.toBe(build.digest)
  for (const invalid of [
    JSON.stringify(mixed).replace(
      '"access":"member"',
      '"access":"public","access":"member"',
    ),
    { ...mixed, bindings: { DB: { kind: "sqlite", access: "write" } } },
    ...["MAIL", "AI", "TEAM_PACK", "DESKTOP"].map((name) => ({
      ...mixed,
      bindings: { [name]: {} },
    })),
    {
      ...mixed,
      bindings: { ROOMS: { kind: "durableObject", namespace: "rooms" } },
    },
    {
      ...mixed,
      sockets: [{ path: "/live", binding: "ROOMS", access: "member" }],
    },
    { ...mixed, worker: { ...worker, routes: [] } },
    { ...mixed, worker: { ...worker, routes: [route, route] } },
    { ...mixed, worker: { ...worker, entry: "./public/index.html" } },
    { ...mixed, worker: { ...worker, group: "trusted" } },
    ...[
      { method: "HEAD" },
      { path: "/api/*" },
      { path: "/api/a/../b" },
      { path: "/live" },
      { access: "owner" },
      { handler: "increment" },
      { handler: "constructor" },
      { wake: true },
    ].map((change) => ({
      ...mixed,
      worker: { ...worker, routes: [{ ...route, ...change }] },
    })),
  ])
    expect(() => parse(invalid, source, index)).toThrow()
  expect(() =>
    parse({ ...mixed, assets: undefined, spaFallback: true }),
  ).toThrow()
  expect(() =>
    parse(mixed, source, index, member("public/live/index.html", "collision")),
  ).toThrow()
  expect(() => parse(mixed, "x".repeat(65537), index)).toThrow()
  expect(() => parse(mixed, 'const secret="never"', index)).toThrow()
})
