import { type Db, vikingProviderReady } from "@open-bot/db"
import { readBoundedBytes } from "../body-limit"
import { safeMemoryText } from "../companion"
import { userKey } from "../env"
import { HttpError } from "../http-error"
import { resolveVikingProvider } from "../key-vault"
import { sha256 } from "../passwords"
import { teamMode } from "../team"
import { classifySemanticProbe, type VikingHealth } from "../viking-health"
import { vikingUserId, vikingUserKey } from "../viking-user"
import type { desktopCoordinator } from "./coordinator"
import { unavailable } from "./protocol"

const root = `viking://user/${vikingUserId}/memories/`
const limit = 6

function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

async function recallQuery(req: Request, signal: AbortSignal) {
  const bytes = await readBoundedBytes(req, 8192, undefined, undefined, signal)
  const body: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  )
  if (
    !record(body) ||
    body.name !== "memory_recall" ||
    Object.keys(body).length !== 2 ||
    !record(body.args) ||
    Object.keys(body.args).length !== 1 ||
    typeof body.args.query !== "string"
  )
    throw unavailable()
  const query = body.args.query.trim()
  if (!query || query.length > 400) throw unavailable()
  return query
}

// Do not turn a malformed or cross-scope reply into a successful empty recall.
function checkedHits(value: unknown, maximum: number, secrets: string[]) {
  if (!record(value) || value.status !== "ok" || !record(value.result))
    throw unavailable()
  const rows = value.result.memories
  if (!Array.isArray(rows) || rows.length > maximum) throw unavailable()
  return rows.map((row) => {
    if (
      !record(row) ||
      (row.context_type !== undefined && row.context_type !== "memory") ||
      typeof row.uri !== "string" ||
      row.uri.length > 1024 ||
      !row.uri.startsWith(root) ||
      safeMemoryText(row.uri, 1024) !== row.uri ||
      row.uri
        .slice(root.length)
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            /[%?#\\\p{C}]/u.test(part),
        )
    )
      throw unavailable()
    const excerpt = [row.abstract, row.overview, row.content, row.text].find(
      (v) => typeof v === "string",
    )
    const uri = row.uri
    if (
      typeof excerpt !== "string" ||
      secrets.some((key) => uri.includes(key) || excerpt.includes(key))
    )
      throw unavailable()
    return { uri, excerpt, abstract: row.abstract }
  })
}

// The voice companion only receives short, scrubbed excerpts.
function memories(value: unknown, maximum: number, secrets: string[]) {
  return checkedHits(value, maximum, secrets)
    .map(({ uri, excerpt }) => ({ uri, text: safeMemoryText(excerpt, 300) }))
    .filter((row) => row.text)
}

// Never send the expected marker or its fingerprint to the replacement.
// Compare the exact indexed abstract before any UI redaction or truncation.
export const handoffSearch = {
  query: "Open Bot handoff",
  target_uri: root,
  limit,
} as const
export const handoffUri = `${root}preferences/desktop-handoff.md`

export function isHandoffNonce(value: string) {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    value,
  )
}

export function matchesHandoffMemory(
  value: unknown,
  expected: string,
  secrets: string[],
) {
  const matches = checkedHits(value, limit, secrets).filter(
    (hit) => hit.uri === handoffUri,
  )
  const marker = matches[0]?.abstract
  return (
    matches.length === 1 &&
    typeof marker === "string" &&
    marker.startsWith(`${handoffSearch.query} `) &&
    isHandoffNonce(marker.slice(handoffSearch.query.length + 1)) &&
    sha256(marker) === expected
  )
}

export function memoryPath(path: string) {
  return (
    path === "/api/companion/context" ||
    path === "/api/skills" ||
    path === "/api/setup/profile" ||
    path === "/api/personas/skill-catalog" ||
    path === "/api/experiences" ||
    path === "/api/experiences/agent" ||
    path.startsWith("/api/admin/team/viking") ||
    /^\/api\/threads\/[^/]+\/viking-project$/.test(path) ||
    path === "/api/viking" ||
    path.startsWith("/api/viking/") ||
    path === "/viking" ||
    path.startsWith("/viking/")
  )
}

export async function readPersonalMemory(
  db: Db,
  coordinator: Pick<ReturnType<typeof desktopCoordinator>, "memory">,
  target: { owner: string; generation: string },
  req: Request,
  url: URL,
  signal: AbortSignal,
  authorized: () => boolean,
  requireReady = false,
) {
  const health = url.pathname === "/api/viking/health" && req.method === "GET"
  const recall =
    url.pathname === "/api/companion/context" && req.method === "POST"
  if (
    (!health && !recall) ||
    url.search ||
    req.headers.has("authorization") ||
    (recall &&
      req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
        "application/json") ||
    req.headers.has("upgrade")
  )
    return json({ ok: false, error: "unsupported_memory_request" }, 403)
  const { owner } = target
  const key = db.desktop(owner)?.vikingKey
  const current = () =>
    authorized() &&
    teamMode(db) === "personal" &&
    db.desktop(owner)?.vikingKey === key &&
    vikingProviderReady(resolveVikingProvider(db, owner)?.value ?? null)
  if (!key || !current())
    return json({ ok: false, error: "memory_unavailable" }, 503)
  let query = "health probe"
  if (recall) {
    try {
      query = await recallQuery(req, signal)
    } catch (error) {
      return json(
        { ok: false, error: "invalid_query" },
        error instanceof HttpError && error.status === 413 ? 413 : 400,
      )
    }
  }
  const source = coordinator.memory(target, current, requireReady)
  const checkedAt = Date.now()
  function report(
    status: VikingHealth["status"],
    detail: string,
    semantic: VikingHealth["semantic"] = null,
  ) {
    return json({
      status,
      detail,
      checkedAt,
      errors: [],
      components: [],
      semantic,
    } satisfies VikingHealth)
  }
  if (source.phase !== "running") {
    if (!health) return json({ ok: false, error: "memory_unavailable" }, 503)
    return report(
      source.phase,
      source.phase === "asleep"
        ? "OpenViking sleeps with the desktop."
        : "The desktop is starting.",
    )
  }
  const scoped = vikingUserKey(key)
  const maximum = health ? 1 : limit
  const timeout = AbortSignal.timeout(10000)
  let reply: Awaited<ReturnType<typeof source.find>>
  try {
    reply = await source.find(
      { key: scoped, peer: `user-${userKey(owner)}` },
      JSON.stringify({ query, target_uri: root, limit: maximum }),
      AbortSignal.any([signal, timeout]),
    )
  } catch {
    if (!health || !source.current()) throw unavailable()
    return report(
      "down",
      "Personal memory search is unavailable.",
      timeout.aborted
        ? {
            ...classifySemanticProbe({ kind: "timeout" }, 10000),
            ms: Date.now() - checkedAt,
          }
        : null,
    )
  }
  if (!source.current()) throw unavailable()
  if (!health) {
    if (reply.status !== 200) throw unavailable()
    return json({
      ok: true,
      memories: memories(reply.body, maximum, [key, scoped]),
    })
  }
  // Confirm only semantic availability. No observer credentials, provider
  // diagnostics or memory records are returned to the health card.
  const verdict = classifySemanticProbe({ kind: "response", ...reply })
  if (verdict.state === "ok") memories(reply.body, maximum, [key, scoped])
  const detail = verdict.state === "ok" ? "" : "Personal memory search failed."
  return report("up", "The assigned OpenViking service responded.", {
    ...verdict,
    detail,
    ms: Date.now() - checkedAt,
  })
}
