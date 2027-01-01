import type { PluginManifest } from "@open-bot/plugin-kit"
import type { ReviewRuntime } from "./security"

// Test-only fixtures for the security review: a manifest without payload
// files (so no release tarball is needed), canned model results, and a
// scripted AI binding. Each pass answers from its own queue of results (an
// Error entry makes the model call throw); the last entry repeats.

export const MANIFEST: PluginManifest = {
  id: "weather-pro",
  name: "Weather Pro",
  version: "1.0.0",
  description: "Weather forecasts",
  author: "someone",
  repo: "shpaw415/open-bot-plugin-weather-pro",
  category: "tools",
  tags: [],
}

export const CLI_SETUP: Pick<PluginManifest, "compatibility" | "configuration"> = {
  compatibility: { minApiVersion: "1.13.0" },
  configuration: {
    workflows: [{ id: "preview", settings: [], vault: [], checks: ["visible"] }],
    optionalSettings: [],
    optionalVault: [],
    cases: [{ id: "visible", kind: "owner", outcome: "The requested preview is readable." }],
  },
}

export const CLI_GUIDE =
  "workflows=preview settings=- vault=- inputs=- checks=visible\nob-plugin configure ID --plan\nob-plugin verify ID\n"

export function modelReply(content: string, finishReason = "stop") {
  return { choices: [{ finish_reason: finishReason, message: { content } }] }
}

export const PASS = modelReply(
  '{"verdict":"pass","severity":"low","findings":[]}',
)
export const CONCERN = modelReply(
  '{"verdict":"concern","severity":"high","findings":[{"title":"curl|bash","severity":"high","detail":"pipes a download into a shell","path":"setup"}]}',
)
// Reasoning ate the whole token budget: no content, cut off by the limit.
export const EXHAUSTED = {
  choices: [
    {
      finish_reason: "length",
      message: { content: "", reasoning_content: "let me start by…" },
    },
  ],
}
export const PRIVACY_CONCERN = modelReply(
  '{"verdict":"concern","severity":"high","findings":[{"title":"hard-coded email","severity":"high","detail":"a personal address in the readme","path":"README"}]}',
)
// Low privacy findings are informational: they never block on their own.
export const PRIVACY_LOW = modelReply(
  '{"verdict":"concern","severity":"low","findings":[{"title":"example email","severity":"low","detail":"an example address in the docs","path":"README"}]}',
)
export const COMBINED_PASS = modelReply(
  '{"security":{"verdict":"pass","severity":"low","findings":[]},"privacy":{"verdict":"pass","severity":"low","findings":[]}}',
)
export const COMBINED_SECURITY_CONCERN = modelReply(
  '{"security":{"verdict":"concern","severity":"high","findings":[{"title":"curl|bash","severity":"high","detail":"pipes a download into a shell","path":"setup"}]},"privacy":{"verdict":"pass","severity":"low","findings":[]}}',
)
export const COMBINED_PRIVACY_CONCERN = modelReply(
  '{"security":{"verdict":"pass","severity":"low","findings":[]},"privacy":{"verdict":"concern","severity":"high","findings":[{"title":"hard-coded email","severity":"high","detail":"a personal address in the readme","path":"README"}]}}',
)
export const COMBINED_PRIVACY_LOW = modelReply(
  '{"security":{"verdict":"pass","severity":"low","findings":[]},"privacy":{"verdict":"concern","severity":"low","findings":[{"title":"example email","severity":"low","detail":"an example address in the docs","path":"README"}]}}',
)
// Content, but no verdict in it.
export const PROSE = modelReply("I reviewed the plugin and it looks clean.")
export const NO_VERDICT = modelReply('{"verdict":"maybe","findings":[]}')

type SchemaName = "security_verdict" | "privacy_verdict" | "review_verdict"
export type ScriptedAi = Partial<Record<SchemaName, unknown[]>>

function mergeLegacyQueues(
  script: ScriptedAi,
  name: string,
): unknown {
  const direct = script[name as SchemaName]
  if (direct && direct.length > 0) {
    const next = direct.length > 1 ? direct.shift() : direct[0]
    if (next instanceof Error) throw next
    return next
  }
  // Backwards-compatible adapter for legacy test fixtures that script
  // security_verdict + privacy_verdict separately.
  if (name === "review_verdict" && (script.security_verdict || script.privacy_verdict)) {
    const secQ = script.security_verdict ?? [PASS]
    const privQ = script.privacy_verdict ?? [PASS]
    const sec = secQ.length > 1 ? secQ.shift() : secQ[0]
    const priv = privQ.length > 1 ? privQ.shift() : privQ[0]
    if (sec instanceof Error && priv instanceof Error) throw sec
    const parseSide = (item: unknown): { ok: boolean; value?: unknown; raw?: unknown } => {
      if (item instanceof Error) return { ok: false, raw: item }
      const choice = (item as { choices?: { finish_reason?: string; message?: { content?: string } }[] })?.choices?.[0]
      const content = choice?.message?.content ?? ""
      if (!content.trim() || choice?.finish_reason === "length") return { ok: false, raw: item }
      try {
        return { ok: true, value: JSON.parse(content) }
      } catch {
        return { ok: false, raw: item }
      }
    }
    const s = parseSide(sec)
    const p = parseSide(priv)
    if (s.ok && p.ok) {
      return modelReply(JSON.stringify({ security: s.value, privacy: p.value }))
    }
    if (s.ok && !p.ok) {
      if (priv instanceof Error) {
        return modelReply(JSON.stringify({ security: s.value, privacy: null }))
      }
      const privRaw = priv as { choices?: { finish_reason?: string; message?: { content?: string } }[] }
      const finish = privRaw?.choices?.[0]?.finish_reason ?? "stop"
      if (finish === "length" || !(privRaw?.choices?.[0]?.message?.content ?? "").trim()) {
        return priv
      }
      return modelReply(JSON.stringify({ security: s.value, privacy: { verdict: "maybe" } }), finish)
    }
    if (!s.ok && p.ok) {
      if (sec instanceof Error) {
        return modelReply(JSON.stringify({ security: null, privacy: p.value }))
      }
      const secRaw = sec as { choices?: { finish_reason?: string; message?: { content?: string } }[] }
      const finish = secRaw?.choices?.[0]?.finish_reason ?? "stop"
      if (finish === "length" || !(secRaw?.choices?.[0]?.message?.content ?? "").trim()) {
        return sec
      }
      return modelReply(JSON.stringify({ security: { verdict: "maybe" }, privacy: p.value }), finish)
    }
    if (sec instanceof Error) throw sec
    return sec
  }
  return undefined
}

export function fakeAi(script: ScriptedAi) {
  const calls: { model: string; name: string; request: Record<string, unknown> }[] = []
  const run = async (model: string, request: Record<string, unknown>) => {
    const format = request.response_format as { json_schema: { name: string } }
    const name = format.json_schema.name
    calls.push({ model, name, request })
    return mergeLegacyQueues(script, name)
  }
  const env: ReviewRuntime = { AI: { run } as unknown as Ai }
  return { env, calls }
}

export function passCalls(calls: { name: string }[], name: string) {
  return calls.filter((call) => call.name === name)
}

// Only the tag manifest and its CLI guide are available, without a tarball. The expected
// console.error lines of a transient failure are muted so the run stays
// readable.
export async function offline<T>(
  fn: () => Promise<T>,
  manifest: PluginManifest | null = MANIFEST,
  guide?: string,
): Promise<T> {
  const originalFetch = globalThis.fetch
  const originalError = console.error
  globalThis.fetch = (async (input) =>
    manifest && String(input).endsWith(`/${TAG_MANIFEST}`)
      ? Response.json(manifest)
      : guide !== undefined && String(input).endsWith("/CONFIG.md")
        ? new Response(guide)
        : new Response("not found", { status: 404 })) as typeof fetch
  console.error = () => undefined
  try {
    return await fn()
  } finally {
    globalThis.fetch = originalFetch
    console.error = originalError
  }
}

// A tar entry as a real archive writes it: a ustar header and the file's
// data padded to the block size.
export function tarEntry(path: string, content: string): Uint8Array[] {
  const encoder = new TextEncoder()
  const data = encoder.encode(content)
  const header = new Uint8Array(512)
  header.set(encoder.encode(path.slice(0, 100)), 0)
  header.set(
    encoder.encode(`${data.length.toString(8).padStart(11, "0")}\0`),
    124,
  )
  header[156] = 0x30 // '0' — regular file
  header.set(encoder.encode("ustar"), 257)
  const block = new Uint8Array(Math.ceil(data.length / 512) * 512 || 512)
  block.set(data)
  return [header, block]
}

export async function gzTar(files: [string, string][]): Promise<ArrayBuffer> {
  const chunks = files.flatMap(([path, content]) => tarEntry(path, content))
  const tar = new Uint8Array(
    chunks.reduce((total, chunk) => total + chunk.length, 0),
  )
  let offset = 0
  for (const chunk of chunks) {
    tar.set(chunk, offset)
    offset += chunk.length
  }
  const stream = new Blob([tar as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("gzip"))
  return await new Response(stream).arrayBuffer()
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  )
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

// What the npm registry serves for one version (katex 0.19.1), in a review
// test: its packument — the version, its tarball (files under package/) and
// when it was published — or a refusal.
export type RegistryRoute =
  | {
      tarball: [string, string][]
      // When the version was published, in days before now; forty unless
      // said, past the publication floor.
      days?: number
      // The packument lists the digest of other bytes.
      integrity?: "wrong"
    }
  // The packument answers this status (404: no such version).
  | { status: number }
  // The registry is unreachable.
  | { down: true }

export type NetworkRoutes = {
  // What codeload serves for the tag, by path relative to the repository.
  release: [string, string][]
  // The tag's open-bot.plugin.json, when `release` does not carry one: this
  // manifest, else MANIFEST.
  manifest?: PluginManifest
  // Served by codeload instead of the archive built from `release`: the
  // archive's own bytes (one a test built its own way), or "corrupt" for a
  // body that is not a gzip archive.
  archive?: ArrayBuffer | "corrupt"
  // What GitHub lists in the repository tree at the tag; absent, the tree
  // answers 404 and nothing is sampled from the repository.
  tree?: { path: string; size: number }[]
  // What raw.githubusercontent serves for a file of the tree.
  raw?: Record<string, string>
  // Absent: the registry answers 404, as it would for a plugin that
  // declares nothing vendored.
  registry?: RegistryRoute
  // Optional OSV.dev advisory response for vendored npm checks.
  // Absent: OSV answers `{ vulns: [] }` (no advisories).
  osv?:
    | {
        vulns: {
          id?: string
          aliases?: string[]
          summary?: string
          withdrawn?: string
          severity?: { type?: string; score?: string }[]
          affected?: {
            ecosystem_specific?: { severity?: string }
            database_specific?: { severity?: string }
          }[]
          database_specific?: { severity?: string }
        }[]
        next_page_token?: string
      }
    | ((body: { page_token?: string }) => Response)
    | { status: number }
    | { down: true }
}

const TAG_MANIFEST = "open-bot.plugin.json"
const NPM_TARBALL = "https://registry.npmjs.org/katex/-/katex-0.19.1.tgz"

// Every file of an npm tarball sits under package/.
const npmTarball = (files: [string, string][]) =>
  gzTar(files.map(([path, body]) => [`package/${path}`, body]))

// The network a review of a plugin with payload files needs, in memory:
// codeload serving the release tarball and the npm registry serving one
// package version (katex 0.19.1). Everything else answers 404 — no tree, no
// README, no script sources. The expected console.error lines of a transient
// failure are muted so the run stays readable.
export async function withNetwork<T>(
  routes: NetworkRoutes,
  fn: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch
  const originalError = console.error
  let integrity: Promise<string> | null = null
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    const tag = routes.manifest ?? MANIFEST
    if (url.startsWith("https://codeload.github.com/")) {
      if (routes.archive === "corrupt")
        return new Response("this is not a tarball")
      if (routes.archive) return new Response(routes.archive)
      const files = [...routes.release]
      if (!files.some(([path]) => path === TAG_MANIFEST))
        files.push([TAG_MANIFEST, JSON.stringify(tag)])
      return new Response(
        await gzTar(
          files.map(([path, body]) => [`v${tag.version}/${path}`, body]),
        ),
      )
    }
    if (url.startsWith("https://api.github.com/") && routes.tree)
      return Response.json({
        tree: routes.tree.map((entry) => ({ ...entry, type: "blob" })),
      })
    if (url.startsWith("https://raw.githubusercontent.com/")) {
      const path = url.split("/").slice(6).join("/")
      const body =
        routes.raw?.[path] ??
        (path === TAG_MANIFEST ? JSON.stringify(tag) : undefined)
      return body === undefined
        ? new Response("not found", { status: 404 })
        : new Response(body)
    }
    if (url.startsWith("https://registry.npmjs.org/") && routes.registry) {
      if ("down" in routes.registry) throw new Error("connect ECONNREFUSED")
      if ("status" in routes.registry)
        return new Response("not found", { status: routes.registry.status })
      if (url === "https://registry.npmjs.org/katex") {
        const route = routes.registry
        integrity ??= npmTarball(route.tarball)
          .then((buffer) => crypto.subtle.digest("SHA-512", buffer))
          .then((hash) =>
            btoa(
              Array.from(new Uint8Array(hash), (byte) =>
                String.fromCharCode(byte),
              ).join(""),
            ),
          )
          .then((base64) =>
            route.integrity === "wrong"
              ? `sha512-${btoa(String.fromCharCode(7).repeat(64))}`
              : `sha512-${base64}`,
          )
        // The full document, as `accept: application/json` asks for it:
        // the publication time lives here and nowhere briefer.
        return Response.json({
          name: "katex",
          versions: {
            "0.19.1": {
              dist: { tarball: NPM_TARBALL, integrity: await integrity },
            },
          },
          time: {
            created: "2026-10-23T20:41:36.255Z",
            "0.19.1": new Date(
              Date.now() - (route.days ?? 40) * 86_400_000,
            ).toISOString(),
          },
        })
      }
      if (url === NPM_TARBALL)
        return new Response(await npmTarball(routes.registry.tarball))
    }
    if (url === "https://api.osv.dev/v1/query") {
      if (routes.osv) {
        if (typeof routes.osv === "function") {
          const parsed =
            typeof init?.body === "string" ? JSON.parse(init.body) : {}
          return routes.osv(parsed)
        }
        if ("down" in routes.osv) throw new Error("connect ECONNREFUSED")
        if ("status" in routes.osv)
          return new Response("osv error", { status: routes.osv.status })
        return Response.json(routes.osv)
      }
      return Response.json({ vulns: [] })
    }
    return new Response("not found", { status: 404 })
  }) as typeof fetch
  console.error = () => undefined
  try {
    return await fn()
  } finally {
    globalThis.fetch = originalFetch
    console.error = originalError
  }
}
