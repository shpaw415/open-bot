import { afterEach, expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validatePluginManifest } from "./manifest"
import {
  type FetchLike,
  isPackageFilePath,
  NPM_EXACT_VERSION_PATTERN,
  publishedNpmFileSha256,
  sha256Hex,
  tarFiles,
  VENDORED_MAX_UNPACKED_BYTES,
  vendoredDeclarationError,
  verifyVendoredNpmDigest,
  verifyVendoredNpmFile,
} from "./vendored-npm"

const temp: string[] = []
afterEach(() => {
  for (const dir of temp.splice(0))
    rmSync(dir, { recursive: true, force: true })
})
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vendored-"))
  temp.push(dir)
  return dir
}

// A real npm-style tarball, built with tar: every file under package/.
function tarballOf(files: Record<string, string>, format = "gnu"): Uint8Array {
  const dir = tempDir()
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, "package", path, ".."), { recursive: true })
    writeFileSync(join(dir, "package", path), body)
  }
  const out = join(dir, "out.tgz")
  const built = Bun.spawnSync([
    "tar",
    `--format=${format}`,
    "-czf",
    out,
    "-C",
    dir,
    "package",
  ])
  if (built.exitCode !== 0)
    throw new Error(new TextDecoder().decode(built.stderr))
  return new Uint8Array(readFileSync(out))
}

async function sha512(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-512", bytes as BufferSource),
  )
}

function base64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
}

const katex = "export const katex = { render() {} }\n"
const declaration = { name: "pkg", version: "1.0.0", path: "dist/renderer.mjs" }

// What the registry lists for a tarball: sha512 of its bytes, base64.
async function integrityOf(tarball: Uint8Array): Promise<string> {
  return `sha512-${base64(await sha512(tarball))}`
}

// The registry and its tarball, in memory. `integrity: null` models a
// version the registry lists without one.
function registry(
  tarball: Uint8Array,
  options: {
    integrity: string | null
    host?: string
    status?: number
    // What the tarball itself answers; `status` is the metadata document's.
    tarballStatus?: number
    unreachable?: boolean
  },
) {
  const tarballUrl = options.host
    ? `https://${options.host}/pkg/-/pkg-1.0.0.tgz`
    : "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz"
  const urls: string[] = []
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input)
    urls.push(url)
    if (options.unreachable) throw new Error("connect ECONNREFUSED")
    if (url.endsWith("/pkg/1.0.0")) {
      if (options.status)
        return new Response("nope", { status: options.status })
      return Response.json({
        dist: { tarball: tarballUrl, integrity: options.integrity },
      })
    }
    if (url === tarballUrl)
      return options.tarballStatus
        ? new Response("nope", { status: options.tarballStatus })
        : new Response(tarball as BlobPart)
    return new Response("not found", { status: 404 })
  }
  return { fetchImpl, urls }
}

test("a vendored declaration names a package, one exact version, and a file inside it", () => {
  expect(vendoredDeclarationError(declaration)).toBeNull()
  expect(
    vendoredDeclarationError({ ...declaration, name: "@babel/runtime" }),
  ).toBeNull()
  expect(
    vendoredDeclarationError({
      ...declaration,
      version: "1.2.3-beta.1+build.5",
    }),
  ).toBeNull()
  expect(vendoredDeclarationError(null)).toContain("must be an object")
  expect(vendoredDeclarationError([declaration])).toContain("must be an object")
  expect(vendoredDeclarationError({ ...declaration, name: "PKG" })).toContain(
    "npm package name",
  )
  // Dots are allowed in npm names (`pkg.js`, `lodash.merge`).
  expect(
    vendoredDeclarationError({ ...declaration, name: "pkg.js" }),
  ).toBeNull()
  expect(
    vendoredDeclarationError({ ...declaration, name: "@scope/PKG" }),
  ).toContain("npm package name")
  expect(vendoredDeclarationError({ ...declaration, name: 7 })).toContain(
    "npm package name",
  )
  expect(
    vendoredDeclarationError({ ...declaration, name: "@scope" }),
  ).toContain("npm package name")
  expect(
    vendoredDeclarationError({ ...declaration, version: "^1.0.0" }),
  ).toContain("exact version")
  expect(
    vendoredDeclarationError({ ...declaration, version: "latest" }),
  ).toContain("exact version")
  expect(
    vendoredDeclarationError({ ...declaration, version: "1.0" }),
  ).toContain("exact version")
  expect(
    vendoredDeclarationError({ ...declaration, path: "dist/../secret" }),
  ).toContain("path inside the package")
  expect(
    vendoredDeclarationError({ ...declaration, path: "/dist/renderer.mjs" }),
  ).toContain("path inside the package")
  expect(
    vendoredDeclarationError({ ...declaration, path: "dist\\renderer.mjs" }),
  ).toContain("path inside the package")
  expect(vendoredDeclarationError({ ...declaration, path: 7 })).toContain(
    "path inside the package",
  )
})

test("a package file path is relative and unambiguous, and allows what packages put in names", () => {
  expect(isPackageFilePath("dist/renderer.mjs")).toBe(true)
  expect(isPackageFilePath("esm/@babel/runtime.js")).toBe(true)
  expect(isPackageFilePath("a+b/c d.js")).toBe(true)
  for (const bad of [
    "",
    "/a.js",
    "a//b.js",
    "a/./b.js",
    "..",
    "a/../b.js",
    "a.js\n",
    "a\\b.js",
  ])
    expect(isPackageFilePath(bad)).toBe(false)
  expect(NPM_EXACT_VERSION_PATTERN.test("0.19.1")).toBe(true)
  expect(NPM_EXACT_VERSION_PATTERN.test("1.2.3-rc.1")).toBe(true)
  expect(NPM_EXACT_VERSION_PATTERN.test("1.2.3")).toBe(true)
  expect(NPM_EXACT_VERSION_PATTERN.test("v1.2.3")).toBe(false)
})

test("the bytes of the published file verify; a changed byte is a mismatch", async () => {
  const tarball = tarballOf({
    "dist/renderer.mjs": katex,
    "package.json": "{}",
  })
  const good = registry(tarball, { integrity: await integrityOf(tarball) })
  const bytes = new TextEncoder().encode(katex)
  const verdict = await verifyVendoredNpmFile(declaration, bytes, {
    fetch: good.fetchImpl,
  })
  expect(verdict).toEqual({ state: "verified", sha256: await sha256Hex(bytes) })
  // The registry metadata first, then its tarball, and nothing else.
  expect(good.urls).toEqual([
    "https://registry.npmjs.org/pkg/1.0.0",
    "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
  ])

  const changed = new TextEncoder().encode(katex.replace("render", "danger"))
  const mismatch = await verifyVendoredNpmFile(declaration, changed, {
    fetch: good.fetchImpl,
  })
  expect(mismatch).toEqual({
    state: "mismatch",
    expectedSha256: await sha256Hex(bytes),
    actualSha256: await sha256Hex(changed),
  })
})

test("anything the registry cannot vouch for is unavailable, never verified", async () => {
  const bytes = new TextEncoder().encode(katex)
  const tarball = tarballOf({ "dist/renderer.mjs": katex })
  // Neither of these reaches the tarball, so the integrity is never read.
  const run = (options: Partial<Parameters<typeof registry>[1]>) =>
    verifyVendoredNpmFile(declaration, bytes, {
      fetch: registry(tarball, { integrity: "sha512-unused", ...options })
        .fetchImpl,
    })

  // A tarball that is not the one the registry hashed.
  expect(
    await run({
      integrity: `sha512-${base64(await sha512(new Uint8Array([1])))}`,
    }),
  ).toMatchObject({
    state: "unavailable",
    detail:
      "the tarball does not match the integrity the registry lists for it",
  })
  // A version the registry lists without an integrity.
  expect(await run({ integrity: null })).toMatchObject({
    state: "unavailable",
    detail: "the registry lists no tarball or no integrity for pkg@1.0.0",
  })
  // A tarball on a host the registry does not name: it is never requested.
  const elsewhere = registry(tarball, {
    integrity: await integrityOf(tarball),
    host: "evil.example",
  })
  expect(
    await verifyVendoredNpmFile(declaration, bytes, {
      fetch: elsewhere.fetchImpl,
    }),
  ).toMatchObject({
    state: "unavailable",
    detail: "the tarball is not on a trusted host (evil.example)",
  })
  expect(elsewhere.urls).toEqual(["https://registry.npmjs.org/pkg/1.0.0"])
  // A file the package does not contain.
  expect(
    await verifyVendoredNpmFile(
      { ...declaration, path: "dist/missing.mjs" },
      bytes,
      {
        fetch: registry(tarball, { integrity: await integrityOf(tarball) })
          .fetchImpl,
      },
    ),
  ).toMatchObject({
    state: "unavailable",
    detail: "dist/missing.mjs is not a file in pkg@1.0.0",
  })
  // No registry at all.
  expect(await run({ unreachable: true })).toMatchObject({
    state: "unavailable",
    detail: "the registry could not be reached (connect ECONNREFUSED)",
  })
  expect(await run({ status: 503 })).toMatchObject({
    state: "unavailable",
    detail: "the registry answered 503 for pkg@1.0.0",
  })
})

test("a digest the caller computed is verified against the same published file", async () => {
  const tarball = tarballOf({
    "dist/renderer.mjs": katex,
    "package.json": "{}",
  })
  const good = registry(tarball, { integrity: await integrityOf(tarball) })
  const bytes = new TextEncoder().encode(katex)
  const digest = await sha256Hex(bytes)
  const options = { fetch: good.fetchImpl }

  expect(await publishedNpmFileSha256(declaration, options)).toEqual({
    state: "found",
    sha256: digest,
  })
  // One round trip per call: the metadata document, then its tarball.
  expect(good.urls).toEqual([
    "https://registry.npmjs.org/pkg/1.0.0",
    "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
  ])
  const byDigest = await verifyVendoredNpmDigest(declaration, digest, options)
  expect(byDigest).toEqual({ state: "verified", sha256: digest })
  expect(byDigest).toEqual(
    await verifyVendoredNpmFile(declaration, bytes, options),
  )

  // A digest that is not the published file's is a mismatch that names both.
  const other = "0".repeat(64)
  expect(await verifyVendoredNpmDigest(declaration, other, options)).toEqual({
    state: "mismatch",
    expectedSha256: digest,
    actualSha256: other,
  })
  // Nothing is normalized into a pass: the digest is compared as written.
  expect(
    await verifyVendoredNpmDigest(declaration, digest.toUpperCase(), options),
  ).toEqual({
    state: "mismatch",
    expectedSha256: digest,
    actualSha256: digest.toUpperCase(),
  })
})

test("whatever the registry cannot vouch for is one unavailable answer for a digest", async () => {
  const tarball = tarballOf({ "dist/renderer.mjs": katex })
  const digest = await sha256Hex(new TextEncoder().encode(katex))
  const listed = await integrityOf(tarball)
  const cases: [
    string,
    Parameters<typeof registry>[1],
    typeof declaration,
    string,
  ][] = [
    [
      "a tarball that is not the one the registry hashed",
      { integrity: "sha512-unused" },
      declaration,
      "the tarball does not match the integrity the registry lists for it",
    ],
    [
      "a version listed without an integrity",
      { integrity: null },
      declaration,
      "the registry lists no tarball or no integrity for pkg@1.0.0",
    ],
    [
      "a tarball on a host the registry does not name",
      { integrity: listed, host: "evil.example" },
      declaration,
      "the tarball is not on a trusted host (evil.example)",
    ],
    [
      "a file the package does not contain",
      { integrity: listed },
      { ...declaration, path: "dist/missing.mjs" },
      "dist/missing.mjs is not a file in pkg@1.0.0",
    ],
    [
      "no registry at all",
      { integrity: "sha512-unused", unreachable: true },
      declaration,
      "the registry could not be reached (connect ECONNREFUSED)",
    ],
    [
      "a registry that answers 5xx",
      { integrity: "sha512-unused", status: 503 },
      declaration,
      "the registry answered 503 for pkg@1.0.0",
    ],
    [
      "a declaration that is not a claim the validator takes",
      { integrity: listed },
      { ...declaration, version: "^1.0.0" },
      "file.vendored.version must be an exact version",
    ],
  ]
  for (const [label, options, declared, detail] of cases) {
    const answer = await publishedNpmFileSha256(declared, {
      fetch: registry(tarball, options).fetchImpl,
    })
    expect(answer.state, label).toBe("unavailable")
    if (answer.state !== "unavailable") throw new Error(label)
    expect(answer.detail, label).toContain(detail)
    // The digest form answers the same, before it looks at the digest.
    expect(
      await verifyVendoredNpmDigest(declared, digest, {
        fetch: registry(tarball, options).fetchImpl,
      }),
      label,
    ).toEqual(answer)
  }
})

test("an unavailable answer says when the registry could not be asked", async () => {
  const tarball = tarballOf({ "dist/renderer.mjs": katex })
  const listed = await integrityOf(tarball)
  const verdict = (options: Partial<Parameters<typeof registry>[1]>) =>
    publishedNpmFileSha256(declaration, {
      fetch: registry(tarball, { integrity: listed, ...options }).fetchImpl,
    })

  // Nothing about the plugin is known: the caller may ask again.
  expect(await verdict({ unreachable: true })).toMatchObject({
    state: "unavailable",
    transient: true,
  })
  expect(await verdict({ status: 503 })).toMatchObject({
    state: "unavailable",
    transient: true,
  })
  expect(await verdict({ status: 429 })).toMatchObject({
    state: "unavailable",
    transient: true,
  })
  expect(
    await verdict({ integrity: listed, tarballStatus: 502 }),
  ).toMatchObject({ state: "unavailable", transient: true })

  // The registry answered and contradicted the declaration: no retry of the
  // same claim will change it.
  for (const options of [
    { status: 404 },
    { status: 401 },
    { tarballStatus: 404 },
    { integrity: null },
    { host: "evil.example" },
  ]) {
    const answer = await verdict(options)
    expect(answer.state, JSON.stringify(options)).toBe("unavailable")
    expect("transient" in answer, JSON.stringify(options)).toBe(false)
  }
})

test("a tarball that unpacks past the bound is unavailable, and the bound is the caller's", async () => {
  // 300 KB of one character: a tarball of a few hundred bytes that
  // expands a thousandfold.
  const filler = "0".repeat(300_000)
  const tarball = tarballOf({ "dist/renderer.mjs": filler })
  const fetchImpl = registry(tarball, {
    integrity: await integrityOf(tarball),
  }).fetchImpl
  const bytes = new TextEncoder().encode(filler)

  expect(VENDORED_MAX_UNPACKED_BYTES).toBe(128 * 1024 * 1024)
  expect(
    await verifyVendoredNpmFile(declaration, bytes, {
      fetch: fetchImpl,
      maxUnpackedBytes: 100_000,
    }),
  ).toEqual({
    state: "unavailable",
    detail: "the tarball unpacks larger than the limit",
  })
  // Under the default bound the same tarball verifies.
  expect(
    await verifyVendoredNpmFile(declaration, bytes, { fetch: fetchImpl }),
  ).toEqual({ state: "verified", sha256: await sha256Hex(bytes) })
})

test("a long file name is found however the tarball spells it", async () => {
  const bytes = new TextEncoder().encode(katex)
  for (const format of ["ustar", "pax", "gnu"]) {
    const path = `${"a".repeat(60)}/${"b".repeat(60)}/renderer.mjs`
    const tarball = tarballOf({ [path]: katex }, format)
    const source = registry(tarball, { integrity: await integrityOf(tarball) })
    expect(
      await verifyVendoredNpmFile({ ...declaration, path }, bytes, {
        fetch: source.fetchImpl,
      }),
    ).toEqual({ state: "verified", sha256: await sha256Hex(bytes) })
  }
})

test("the tar reader returns regular files only", () => {
  const tarball = tarballOf({
    "dist/renderer.mjs": katex,
    "package.json": "{}\n",
  })
  // Decompress through the same standard stream the verifier uses.
  const stream = new Blob([tarball as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
  return new Response(stream).arrayBuffer().then((buffer) => {
    const files = tarFiles(new Uint8Array(buffer))
    expect(files.map((file) => file.name).sort()).toEqual([
      "package/dist/renderer.mjs",
      "package/package.json",
    ])
    // Tar order is the archive's, not the caller's: files are found by name.
    const renderer = files.find(
      (file) => file.name === "package/dist/renderer.mjs",
    )
    expect(new TextDecoder().decode(renderer?.data)).toBe(katex)
  })
})

test("the manifest validator takes the declaration and names what is wrong with it", () => {
  const base = {
    id: "weather-pro",
    name: "Weather Pro",
    version: "1.0.0",
    description: "Weather lookups and daily forecasts.",
    author: "open-bot",
    repo: "shpaw415/open-bot-plugin-weather-pro",
    category: "utilities",
    tags: ["weather"],
  }
  const file = { name: "renderer", source: "server/vendor/renderer.mjs" }
  const vendoredIssues = (files: unknown) => {
    const result = validatePluginManifest({ ...base, files })
    if (result.ok) return []
    return result.issues
      .filter((issue) => issue.path.startsWith("files[0]"))
      .map((issue) => issue.message)
  }
  expect(vendoredIssues([{ ...file, vendored: declaration }])).toEqual([])
  expect(
    vendoredIssues([
      { ...file, vendored: { ...declaration, version: "^1.0.0" } },
    ]),
  ).toEqual([
    "file.vendored.version must be an exact version (1.2.3, with an optional prerelease and build) — never a range or a tag",
  ])
  expect(vendoredIssues([{ ...file, vendored: "pkg@1.0.0" }])).toEqual([
    "file.vendored must be an object {name, version, path}",
  ])
  // A declared file is still an ordinary file: its own rules still apply.
  expect(
    validatePluginManifest({
      ...base,
      files: [{ ...file, source: "../outside.mjs", vendored: declaration }],
    }),
  ).toMatchObject({ ok: false })
  // And a manifest that carries a well-formed declaration validates.
  expect(
    validatePluginManifest({
      ...base,
      skills: [
        {
          name: "weather",
          description: "Look up weather with the weather CLI",
          body: "# Weather\n\nRun weather <city>.",
        },
      ],
      files: [{ ...file, vendored: declaration }],
    }),
  ).toMatchObject({ ok: true })
})
