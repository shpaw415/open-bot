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
  publicationAgeError,
  sha256Hex,
  VENDORED_MIN_AGE_DAYS,
  type VendoredFileClaim,
  type VendoredNpmFile,
  type VendoredVerdict,
  type VerifyVendoredOptions,
  vendoredDeclarationError,
  verifyVendoredNpmDigest,
  verifyVendoredNpmFile,
  verifyVendoredPackage,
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

const theme = "body { margin: 0 }\n"

const katex = "export const katex = { render() {} }\n"
const declaration = { name: "pkg", version: "1.0.0", path: "dist/renderer.mjs" }

// What the registry lists for a tarball: sha512 of its bytes, base64.
async function integrityOf(tarball: Uint8Array): Promise<string> {
  return `sha512-${base64(await sha512(tarball))}`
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

const DAY_MS = 86_400_000
// A fixed "now": the publication floor is measured against it.
const NOW = Date.parse("2026-11-20T12:00:00Z")
const published = (days: number) => new Date(NOW - days * DAY_MS).toISOString()
const encode = (text: string) => new TextEncoder().encode(text)

type RegistryOptions = {
  name?: string
  // The version's tarball; null serves none (a 404).
  files?: Record<string, string> | null
  // When the version was published, in days before NOW; null: the packument
  // does not say.
  days?: number | null
  // false: the packument does not list the version.
  listed?: boolean
  // What the packument lists; "wrong" is the digest of other bytes.
  integrity?: string | null | "wrong"
  host?: string
  documentStatus?: number
  tarballStatus?: number
  // The registry is unreachable.
  unreachable?: boolean
  // Neither request ever answers.
  hang?: boolean
  // Served instead of the packument.
  document?: string
  // A content-length an answer lies with.
  announcedDocument?: number
  announcedTarball?: number
}

// The registry, in memory: the packument of the package (its versions, and
// when each was published) and the tarball it lists, both streamed in
// pieces. `integrity` is the digest of the tarball served unless said.
function registry(tarball: Uint8Array, options: RegistryOptions) {
  const name = options.name ?? "pkg"
  const tarballUrl = `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`
  // `host` is a tarball host the registry would name, and the fake does not
  // serve: the verifier must not even ask it.
  const listedTarball = options.host
    ? `https://${options.host}/${name}/-/${name}-1.0.0.tgz`
    : tarballUrl
  const urls: string[] = []
  const requests: (RequestInit | undefined)[] = []
  const pulls = { packument: 0, tarball: 0 }
  const cancels = { tarball: 0 }
  // A response whose body is the stream itself (a real Response copies a
  // stream into its own body, and a cancel no longer reaches the source).
  const inPieces = (
    bytes: Uint8Array,
    counted: () => void,
    cancelled: () => void,
    status: number,
    headers: Record<string, string> = {},
  ): Response => {
    let rest = bytes
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        counted()
        if (rest.byteLength === 0) {
          controller.close()
          return
        }
        controller.enqueue(rest.subarray(0, 1000))
        rest = rest.subarray(1000)
      },
      cancel() {
        cancelled()
      },
    })
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(headers),
      body,
    } as unknown as Response
  }
  const packument = JSON.stringify({
    name,
    versions:
      options.listed === false
        ? {}
        : {
            "1.0.0": {
              name,
              version: "1.0.0",
              dist: {
                tarball: listedTarball,
                // "wrong" is the digest of other bytes.
                integrity:
                  options.integrity === "wrong"
                    ? `sha512-${base64(new Uint8Array(64).fill(7))}`
                    : options.integrity,
              },
            },
          },
    time: {
      created: published(400),
      "1.0.0":
        options.days === null ? undefined : published(options.days ?? 40),
    },
  })
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input)
    urls.push(url)
    requests.push(init)
    if (options.unreachable) throw new Error("connect ECONNREFUSED")
    if (options.hang)
      return new Promise<Response>((_, reject) => {
        const refuse = () => reject(new DOMException("aborted", "AbortError"))
        if (init?.signal?.aborted) refuse()
        else init?.signal?.addEventListener("abort", refuse)
      })
    if (url === `https://registry.npmjs.org/${encodeURIComponent(name)}`)
      return inPieces(
        encode(options.document ?? packument),
        () => {
          pulls.packument += 1
        },
        () => {},
        options.documentStatus ?? 200,
        options.announcedDocument
          ? { "content-length": String(options.announcedDocument) }
          : {},
      )
    if (url === tarballUrl)
      return inPieces(
        options.files === null ? new Uint8Array() : tarball,
        () => {
          pulls.tarball += 1
        },
        () => {
          cancels.tarball += 1
        },
        options.files === null ? 404 : (options.tarballStatus ?? 200),
        options.announcedTarball
          ? { "content-length": String(options.announcedTarball) }
          : {},
      )
    return new Response("not found", { status: 404 })
  }
  return { fetchImpl, urls, requests, pulls, cancels }
}

// Proves the files of `pkg@1.0.0` against a registry that lists the given
// tarball with its true digest, at NOW, unless said otherwise.
async function prove(
  files: Record<string, string>,
  claims: VendoredFileClaim[],
  options: RegistryOptions = {},
  more: Partial<VerifyVendoredOptions> = {},
  source: { name: string; version: string } = declaration,
) {
  const tarball = tarballOf(files)
  const served = registry(tarball, {
    integrity: await integrityOf(tarball),
    ...options,
  })
  const proof = await verifyVendoredPackage(source, claims, {
    fetch: served.fetchImpl,
    now: NOW,
    ...more,
  })
  return { proof, first: verdictOf(proof.files[0]), served, tarball }
}

// A claim's verdict, without its name, version and path.
function verdictOf(
  file: (VendoredNpmFile & VendoredVerdict) | undefined,
): VendoredVerdict | undefined {
  if (!file) return undefined
  const { name, version, path, ...verdict } = file
  void name
  void version
  void path
  return verdict as VendoredVerdict
}

test("every file of one package version is proved in one pass, and dated", async () => {
  const katexBytes = encode(katex)
  const themeBytes = encode(theme)
  const { proof, served } = await prove(
    {
      "dist/renderer.mjs": katex,
      "dist/theme.css": theme,
      "package.json": "{}",
    },
    [
      { path: "dist/renderer.mjs", bytes: katexBytes },
      { path: "dist/theme.css", sha256: await sha256Hex(themeBytes) },
    ],
  )
  expect(proof.publishedAt).toBe(published(40))
  expect(proof.files).toEqual([
    {
      ...declaration,
      path: "dist/renderer.mjs",
      state: "verified",
      sha256: await sha256Hex(katexBytes),
      publishedAt: published(40),
    },
    {
      ...declaration,
      path: "dist/theme.css",
      state: "verified",
      sha256: await sha256Hex(themeBytes),
      publishedAt: published(40),
    },
  ])
  // The packument, then its tarball: nothing else, and neither follows a
  // redirect.
  expect(served.urls).toEqual([
    "https://registry.npmjs.org/pkg",
    "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
  ])
  expect(
    served.requests.every((request) => request?.redirect === "error"),
  ).toBe(true)
  expect(served.requests[0]?.headers).toEqual({ accept: "application/json" })
  // Read to its end for the integrity, in pieces, and never cancelled.
  expect(served.pulls.tarball).toBeGreaterThan(1)
  expect(served.cancels.tarball).toBe(0)
})

test("a scoped package is asked for with its name encoded as one segment", async () => {
  const { proof, served } = await prove(
    { "dist/renderer.mjs": katex },
    [{ path: "dist/renderer.mjs", bytes: encode(katex) }],
    { name: "@scope/pkg.js" },
    {},
    { ...declaration, name: "@scope/pkg.js" },
  )
  expect(proof.files[0]?.state).toBe("verified")
  expect(served.urls[0]).toBe("https://registry.npmjs.org/%40scope%2Fpkg.js")
})

test("a changed byte is a mismatch naming both digests, for bytes and for a digest alike", async () => {
  const files = { "dist/renderer.mjs": katex }
  const changed = encode(katex.replace("render", "danger"))
  const expected = await sha256Hex(encode(katex))
  const actual = await sha256Hex(changed)
  const verdict: VendoredVerdict = {
    state: "mismatch",
    expectedSha256: expected,
    actualSha256: actual,
    publishedAt: published(40),
  }
  expect(
    (await prove(files, [{ path: "dist/renderer.mjs", bytes: changed }])).first,
  ).toEqual(verdict)
  expect(
    (await prove(files, [{ path: "dist/renderer.mjs", sha256: actual }])).first,
  ).toEqual(verdict)
  // The digest is compared as written: nothing is normalized into a pass.
  expect(
    (
      await prove(files, [
        { path: "dist/renderer.mjs", sha256: expected.toUpperCase() },
      ])
    ).first?.state,
  ).toBe("mismatch")
})

test("whatever the registry contradicts is unavailable, each with its own reason", async () => {
  const files = { "dist/renderer.mjs": katex }
  const claim = [{ path: "dist/renderer.mjs", bytes: encode(katex) }]
  const unavailable: VendoredVerdict = { state: "unavailable", detail: "" }
  const cases: [
    string,
    RegistryOptions,
    Partial<VerifyVendoredOptions>,
    string,
  ][] = [
    [
      "a version the registry does not list",
      { documentStatus: 404 },
      {},
      "the registry answered 404 for pkg@1.0.0",
    ],
    [
      "a version missing from the packument",
      { listed: false },
      {},
      "the registry lists no version 1.0.0 for pkg",
    ],
    [
      "a version listed without an integrity",
      { integrity: null },
      {},
      "the registry lists no tarball or no integrity for pkg@1.0.0",
    ],
    [
      "a tarball that is not the one the registry hashed",
      { integrity: "wrong" },
      {},
      "the tarball does not match the integrity the registry lists for it",
    ],
    [
      "a tarball that is not served",
      { files: null },
      {},
      "the tarball could not be fetched (404)",
    ],
    [
      "a document that is not JSON",
      { document: "<html>" },
      {},
      "the registry's document for pkg is not JSON",
    ],
    [
      "a tarball announced past its cap",
      { announcedTarball: 90_000_000 },
      { maxTarballBytes: 1024 * 1024 },
      "the package's tarball is larger than the 1 MiB limit",
    ],
    [
      "a document announced past its cap",
      { announcedDocument: 90_000_000 },
      { maxMetadataBytes: 1024 * 1024 },
      "the registry's document for pkg is larger than the 1 MiB limit",
    ],
  ]
  for (const [label, options, more, detail] of cases) {
    const { first, proof, served } = await prove(files, claim, options, more)
    expect(first, label).toEqual({ state: "unavailable", detail })
    expect(proof.publishedAt, label).toBeNull()
    // Announced past its cap: nothing of that answer was read beyond the
    // chunk a stream fetches for itself.
    if (options.announcedTarball)
      expect(served.pulls.tarball, label).toBeLessThanOrEqual(1)
    if (options.announcedDocument)
      expect(served.pulls.packument, label).toBeLessThanOrEqual(1)
  }
  // A tarball on a host the registry does not name is never requested.
  const elsewhere = await prove(files, claim, { host: "evil.example" })
  expect(elsewhere.first).toEqual({
    ...unavailable,
    detail: "the tarball is not on a trusted host (evil.example)",
  })
  expect(elsewhere.served.urls).toEqual(["https://registry.npmjs.org/pkg"])
  // A file the package does not contain.
  expect(
    (await prove(files, [{ path: "dist/missing.mjs", bytes: encode(katex) }]))
      .first,
  ).toEqual({
    ...unavailable,
    detail: "dist/missing.mjs is not a file in pkg@1.0.0",
  })
  // Each claim keeps its own reason when the version is the problem.
  const mixed = await prove(files, [{ path: "/etc/passwd" }, ...claim], {
    documentStatus: 404,
  })
  expect(
    mixed.proof.files.map((file) =>
      "detail" in file ? file.detail : file.state,
    ),
  ).toEqual([
    "file.vendored.path must be a path inside the package (no leading /, no .. segment, no backslash)",
    "the registry answered 404 for pkg@1.0.0",
  ])
})

test("a stream is cut at a cap it does not announce, counted as it flows", async () => {
  // Zeros compress to a few hundred bytes; random letters do not.
  let seed = 12345
  const noise = Array.from({ length: 300_000 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return String.fromCharCode(97 + (seed % 26))
  }).join("")
  const compressed = await prove(
    { "dist/renderer.mjs": noise },
    [{ path: "dist/renderer.mjs", bytes: encode(noise) }],
    {},
    { maxTarballBytes: 700 },
  )
  expect(compressed.first).toEqual({
    state: "unavailable",
    detail: "the package's tarball is larger than the 1 KiB limit",
  })
  expect(compressed.served.cancels.tarball).toBe(1)
  // Cut where the cap passed: not read on to its hundred and fiftieth chunk.
  expect(compressed.served.pulls.tarball).toBeLessThan(4)
  // What a tarball expands to.
  const zeros = "0".repeat(300_000)
  const expanded = await prove(
    { "dist/renderer.mjs": zeros },
    [{ path: "dist/renderer.mjs", bytes: encode(zeros) }],
    {},
    { maxUnpackedBytes: 100_000 },
  )
  expect(expanded.first).toEqual({
    state: "unavailable",
    detail: "the package's tarball unpacks to more than the 98 KiB limit",
  })
})

test("the publication floor: a young version is unavailable, naming its age and the minimum", async () => {
  const files = { "dist/renderer.mjs": katex }
  const claim = [{ path: "dist/renderer.mjs", bytes: encode(katex) }]
  expect(VENDORED_MIN_AGE_DAYS).toBe(14)
  // A version published yesterday can be the author's own upload.
  expect((await prove(files, claim, { days: 1 })).first).toEqual({
    state: "unavailable",
    detail:
      "pkg@1.0.0 was published 1 day ago; a vendored file must come from a version published at least 14 days ago",
  })
  expect(publicationAgeError("pkg", "1.0.0", NOW, NOW)).toBe(
    "pkg@1.0.0 was published less than a day ago; a vendored file must come from a version published at least 14 days ago",
  )
  expect(publicationAgeError("pkg", "1.0.0", NOW - 13 * DAY_MS, NOW)).toContain(
    "published 13 days ago",
  )
  expect(publicationAgeError("pkg", "1.0.0", NOW - 14 * DAY_MS, NOW)).toBeNull()
  // On the floor itself the version is old enough, and its date is kept.
  const old = await prove(files, claim, { days: 14 })
  expect(old.first).toMatchObject({
    state: "verified",
    publishedAt: published(14),
  })
  // A packument without a time for the version.
  expect((await prove(files, claim, { days: null })).first).toEqual({
    state: "unavailable",
    detail: "the registry lists no publication time for pkg@1.0.0",
  })
})

test("a registry that cannot be asked is transient, so a caller may ask again", async () => {
  const files = { "dist/renderer.mjs": katex }
  const claim = [{ path: "dist/renderer.mjs", bytes: encode(katex) }]
  for (const options of [
    { unreachable: true },
    { documentStatus: 503 },
    { documentStatus: 429 },
    { tarballStatus: 503 },
  ]) {
    const { proof } = await prove(files, claim, options)
    expect(proof.files[0], JSON.stringify(options)).toMatchObject({
      state: "unavailable",
      transient: true,
    })
  }
  // A request the caller ends, and one that runs out of its time.
  const outside = new AbortController()
  const pending = prove(
    files,
    claim,
    { hang: true },
    { signal: outside.signal },
  )
  outside.abort()
  expect((await pending).first).toMatchObject({
    state: "unavailable",
    transient: true,
  })
  expect(
    (await prove(files, claim, { hang: true }, { timeoutMs: 50 })).first,
  ).toMatchObject({ state: "unavailable", transient: true })
  // What the registry answered is not transient.
  const answered = (await prove(files, claim, { documentStatus: 404 })).first
  expect(answered?.state).toBe("unavailable")
  expect(answered && "transient" in answered).toBe(false)
})

test("a tarball that is not gzip data is refused, and not retried", async () => {
  const notGzip = encode("this is not a tarball")
  const served = registry(notGzip, { integrity: await integrityOf(notGzip) })
  expect(
    await verifyVendoredPackage(
      declaration,
      [{ path: "dist/renderer.mjs", bytes: encode(katex) }],
      { fetch: served.fetchImpl, now: NOW },
    ),
  ).toMatchObject({
    publishedAt: null,
    files: [
      { state: "unavailable", detail: "the tarball is not valid gzip data" },
    ],
  })
})

test("a claim that brings nothing to compare is answered without the registry", async () => {
  const { proof, served } = await prove({ "dist/renderer.mjs": katex }, [
    { path: "/etc/passwd" },
    { path: "dist/renderer.mjs" },
    { path: "dist/renderer.mjs", sha256: "abc" },
  ])
  expect(proof.files.map((file) => file.state)).toEqual([
    "unavailable",
    "unavailable",
    "unavailable",
  ])
  const reasons = proof.files.map((file) =>
    "detail" in file ? file.detail : file.state,
  )
  expect(reasons[0]).toContain("path inside the package")
  expect(reasons.slice(1)).toEqual([
    "no digest of the file to compare with",
    "no digest of the file to compare with",
  ])
  expect(served.urls).toEqual([])
})

test("a long file name is found however the tarball spells it", async () => {
  const path = `${"a".repeat(60)}/${"b".repeat(60)}/renderer.mjs`
  const bytes = encode(katex)
  for (const format of ["ustar", "pax", "gnu"]) {
    const tarball = tarballOf({ [path]: katex }, format)
    const served = registry(tarball, { integrity: await integrityOf(tarball) })
    expect(
      await verifyVendoredNpmFile({ ...declaration, path }, bytes, {
        fetch: served.fetchImpl,
        now: NOW,
      }),
      format,
    ).toMatchObject({ state: "verified" })
  }
})

test("the manifest validator takes the declaration, and only on what may be vendored", () => {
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
  const issuesOf = (manifest: unknown, at: string) => {
    const result = validatePluginManifest(manifest)
    if (result.ok) return []
    return result.issues
      .filter((issue) => issue.path.startsWith(at))
      .map((issue) => issue.message)
  }
  const entryIssues = (
    entry: unknown,
    manifest: Record<string, unknown> = {},
  ) => issuesOf({ ...base, files: [entry], ...manifest }, "files[0]")
  const dashboard = {
    dashboard: {
      pages: { entry: "server/server.ts", ui: "server/index.html" },
    },
  }
  // A plain payload asset, beside the page server or anywhere else.
  expect(entryIssues({ ...file, exec: false, vendored: declaration })).toEqual(
    [],
  )
  expect(
    entryIssues({ ...file, exec: false, vendored: declaration }, dashboard),
  ).toEqual([])
  // Never an executable, said or omitted.
  for (const exec of [true, undefined]) {
    expect(entryIssues({ ...file, exec, vendored: declaration })).toEqual([
      "file.vendored requires exec: false — a vendored file is a plain payload asset, never an executable",
    ])
  }
  // Never the page server, the dashboard UI entry, or the config guide.
  const refused = (source: string) =>
    `file.vendored cannot be declared on "${source}": the page server entry, the dashboard UI entry and CONFIG.md are reviewed whatever their bytes say`
  expect(
    entryIssues(
      {
        name: "server",
        source: "server/server.ts",
        exec: false,
        vendored: declaration,
      },
      dashboard,
    ),
  ).toEqual([refused("server/server.ts")])
  expect(
    entryIssues(
      {
        name: "index",
        source: "server/index.html",
        exec: false,
        vendored: declaration,
      },
      dashboard,
    ),
  ).toEqual([refused("server/index.html")])
  expect(
    entryIssues({
      name: "config",
      source: "CONFIG.md",
      exec: false,
      vendored: declaration,
    }),
  ).toEqual([refused("CONFIG.md")])
  // Two entries on one source: the second would hide behind the first.
  expect(
    issuesOf(
      {
        ...base,
        files: [
          { ...file, exec: false, vendored: declaration },
          { name: "twin", source: file.source },
        ],
      },
      "files[1]",
    ),
  ).toEqual([
    'files[] lists the source "server/vendor/renderer.mjs" twice — each source is declared once',
  ])
  // The declaration's own shape.
  expect(entryIssues({ ...file, exec: false, vendored: "pkg@1.0.0" })).toEqual([
    "file.vendored must be an object {name, version, path}",
  ])
  expect(
    entryIssues({
      ...file,
      exec: false,
      vendored: { ...declaration, version: "^1.0.0" },
    }),
  ).toEqual([
    "file.vendored.version must be an exact version (1.2.3, with an optional prerelease and build) — never a range or a tag",
  ])
})

test("a path inside the package refuses every line break a reader may meet", () => {
  for (const bad of [
    "a\u2028b.js",
    "a\u2029b.js",
    "a\u0085b.js",
    "a\u009fb.js",
    "a\u007fb.js",
    "a\u0080b.js",
  ]) {
    expect(isPackageFilePath(bad), JSON.stringify(bad)).toBe(false)
  }
  expect(isPackageFilePath("a\u00e9b.js")).toBe(true)
})

test("the one-file forms are the package proof of a single claim", async () => {
  const bytes = encode(katex)
  const { served } = await prove({ "dist/renderer.mjs": katex }, [
    { path: "dist/renderer.mjs", bytes },
  ])
  expect(
    await verifyVendoredNpmFile(declaration, bytes, {
      fetch: served.fetchImpl,
      now: NOW,
    }),
  ).toMatchObject({ state: "verified", publishedAt: published(40) })
  expect(
    await verifyVendoredNpmDigest(declaration, await sha256Hex(bytes), {
      fetch: served.fetchImpl,
      now: NOW,
    }),
  ).toMatchObject({ state: "verified", publishedAt: published(40) })
  // A claim the registry cannot vouch for keeps its own reason.
  expect(
    await verifyVendoredNpmFile(
      { ...declaration, path: "dist/missing.mjs" },
      bytes,
      {
        fetch: served.fetchImpl,
        now: NOW,
      },
    ),
  ).toEqual({
    state: "unavailable",
    detail: "dist/missing.mjs is not a file in pkg@1.0.0",
  })
})
