// Health probe for the per-user OpenViking sidecar (port 1933). Passive by
// design: the caller checks the desktop phase first — OpenViking sleeps with
// the desktop, so an asleep desktop is a health answer, never something this
// module wakes. Against a running container it asks the observer aggregate
// (GET /api/v1/observer/system, root key auth) and falls back to the plain
// /health ping when the observer is unavailable (older image, degraded state).
//
// Each observer component reports its detail as a space-aligned TEXT TABLE
// (e.g. "Queue  Pending  In Progress  Processed  Errors  Total"). Those
// tables are parsed here into columns/rows so the dashboard renders real
// tables and charts; the raw status text always rides along, unclipped, as
// the fallback view.
//
// A second probe answers what the observer cannot. The components can all
// report healthy while a search still fails, because the path
// openviking_find / openviking_search take ends at the embedding provider
// whose credential OpenViking holds upstream (#273). So once the server is
// known reachable, one real semantic search (POST /api/v1/search/find,
// limit 1, the desktop's scoped user key) is classified from its answer.
// Skill get/save through ob-skill never touch that provider, which is why
// the CLI can work while the search tools fail.

import { vikingUserKey } from "./viking-user"
import { redactSecrets } from "./watchdog-rules"

const OBSERVER_TIMEOUT_MS = 8_000
const HEALTH_TIMEOUT_MS = 4_000
// The opencode MCP client gives a tool call 15 s and reports -32001 past
// that; the probe keeps its own margin below it.
const SEMANTIC_TIMEOUT_MS = 10_000
// The same budget, overridable for a test or a diagnosis and clamped to
// stay under the tool call's own limit.
export function semanticTimeoutMs() {
  const raw = Number(process.env.OPEN_BOT_VIKING_PROBE_TIMEOUT_MS)
  return Number.isFinite(raw) && raw >= 200
    ? Math.min(Math.floor(raw), 12_000)
    : SEMANTIC_TIMEOUT_MS
}
const SEMANTIC_QUERY = "health probe"
// Generous payload guard only — never a visible truncation. Observer tables
// are a few hundred bytes; 8 KB per component leaves room for a chatty
// models/lock detail without shipping megabytes on a broken instance.
const MAX_STATUS_TEXT = 8_000
const MAX_ERRORS = 20
const MAX_ERROR_TEXT = 300

export type VikingHealthStatus =
  | "healthy"
  | "unhealthy"
  | "up"
  | "down"
  | "asleep"
  | "starting"

export type VikingComponentHealth = {
  name: string
  healthy: boolean
  hasErrors: boolean
  /** Raw observer status text (usually the aligned table), unclipped. */
  status: string
  /** Parsed table header when the status text is a space-aligned table. */
  columns: string[]
  /** Parsed table rows (cells split on 2+ spaces); may be ragged. */
  rows: string[][]
}

export type VikingHealth = {
  status: VikingHealthStatus
  detail: string
  errors: string[]
  components: VikingComponentHealth[]
  checkedAt: number
  /**
   * Result of the one-result semantic search, once the server answered at
   * all. Null when OpenViking was never reached (nothing to classify) and
   * absent from an older control plane's body.
   */
  semantic?: VikingSemanticProbe | null
  /**
   * Non-secret names of the backends the saved models run on (never a key,
   * never a base URL), so the reader knows which credential a search needs.
   * Absent when no models are saved or the control plane is older.
   */
  embeddingProvider?: string
  embeddingModel?: string
  vlmSource?: string
  vlmProvider?: string
  vlmBackend?: string
  vlmModel?: string
}

export type VikingSemanticState =
  /** A real semantic search answered. */
  | "ok"
  /** OpenViking itself refused the desktop's scoped key. */
  | "auth"
  /** OpenViking accepted the key; the embedding/VLM provider rejected OpenViking's credential. */
  | "upstream_credential"
  /** Another provider failure: quota, rate limit, timeout, unavailable, unknown model. */
  | "upstream"
  /** No answer inside the probe budget — what the search tool reports as -32001. */
  | "slow"
  /** This OpenViking build has no search/find endpoint (or changed its shape). */
  | "unsupported"
  /** The search endpoint could not be reached at the connection level. */
  | "unavailable"
  | "error"

export type VikingSemanticProbe = {
  state: VikingSemanticState
  /** Wall time of the search call, ms. */
  ms: number
  /** HTTP status OpenViking answered, null when it never answered. */
  status: number | null
  /**
   * Fixed words for every state except a provider failure, which appends the
   * provider's own message — secret-scrubbed and clipped.
   */
  detail: string
}

/** What the search call produced, before classification. */
export type VikingSemanticOutcome =
  | { kind: "response"; status: number; body: unknown }
  | { kind: "timeout" }
  | { kind: "network"; message: string }

export type VikingSemanticVerdict = Omit<VikingSemanticProbe, "ms">

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function clip(value: string, max: number) {
  const trimmed = value.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

// The observer's own words travel into a prompt on the agent route: every
// string kept from it is clipped and secret-scrubbed, errors and status
// tables alike (a provider failure can echo a credential).
function safeText(value: string, max: number) {
  return redactSecrets(clip(value, max))
}

function errorText(value: unknown): string {
  if (typeof value === "string") return safeText(value, MAX_ERROR_TEXT)
  if (isRecord(value) && typeof value.message === "string")
    return safeText(value.message, MAX_ERROR_TEXT)
  return ""
}

// Splits one line of an observer status table into cells. The live server
// draws ASCII BOX TABLES ("| Queue | Pending |…" between "+---+…" rules),
// while the docs' examples use space-aligned columns — both are supported:
// 1. A line whose first non-blank character is "|" splits on the pipes
//    (leading/trailing empties dropped); "+---+" rule lines yield nothing.
// 2. Anything else splits on runs of 2+ spaces (single spaces stay inside a
//    "In Progress"-style header or detail value).
function splitTableRow(line: string): string[] {
  const trimmed = line.trim()
  if (trimmed.startsWith("|")) {
    return trimmed
      .split("|")
      .map((cell) => cell.trim())
      .filter((cell) => cell && !/^[+-]{2,}$/.test(cell))
  }
  if (/^[+][-+]*[+]$/.test(trimmed)) return []
  return trimmed
    .split(/\s{2,}/)
    .map((cell) => cell.trim())
    .filter(Boolean)
}

function isRuleLine(line: string) {
  const trimmed = line.trim()
  return /^[+][-+]*[+]$/.test(trimmed) || /^={3,}$/.test(trimmed)
}

function parseTableSection(lines: string[]): VikingStatusTable | null {
  let headerIndex = -1
  let columns: string[] = []
  for (const [index, line] of lines.entries()) {
    if (isRuleLine(line)) continue
    const cells = splitTableRow(line)
    if (cells.length >= 2) {
      headerIndex = index
      columns = cells
      break
    }
  }
  if (headerIndex < 0) return null
  const rows: string[][] = []
  for (const line of lines.slice(headerIndex + 1)) {
    if (isRuleLine(line)) continue
    const cells = splitTableRow(line)
    if (cells.length < 2) continue
    // A repeated header opens a new section (the filesystem observer stacks
    // several per-mount tables under one status) — the first table wins.
    if (sameCells(cells, columns)) break
    rows.push(cells)
  }
  if (!rows.length) return null
  return { columns, rows }
}

function sameCells(a: string[], b: string[]) {
  return a.length === b.length && a.every((cell, i) => cell === b[i])
}

// vikingdb and lock report plain "Key: value" lines. A block qualifies when
// at least two non-empty lines and every one of them matches the shape.
function parseKeyValueSection(lines: string[]): VikingStatusTable | null {
  const meaningful = lines.filter((line) => line.trim())
  if (meaningful.length < 2) return null
  const kv = /^[^:\s][^:]{0,56}:\s*\S/
  if (!meaningful.every((line) => kv.test(line.trim()))) return null
  return {
    columns: ["Setting", "Value"],
    rows: meaningful.map((line) => {
      const [key, ...rest] = line.trim().split(":")
      return [key.trim(), rest.join(":").trim()]
    }),
  }
}

export type VikingStatusTable = {
  columns: string[]
  rows: string[][]
}

// Parses an observer status detail. The status can be a space-aligned table
// (docs), an ASCII box table (live server), a "Key: value" block (vikingdb,
// lock), or free-form text. Sections are blank-line separated; the first
// section that parses wins (the filesystem observer stacks several tables —
// the first is the primary one). Null when nothing parses — callers then
// show the raw text.
export function parseStatusTable(status: string): VikingStatusTable | null {
  const sections = status
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .reduce<string[][]>(
      (acc, line) => {
        if (!line.trim()) acc.push([])
        else acc[acc.length - 1]?.push(line)
        return acc
      },
      [[]],
    )
  for (const section of sections) {
    if (!section.length) continue
    const table = parseTableSection(section)
    if (table) return table
    const kv = parseKeyValueSection(section)
    if (kv) return kv
  }
  return null
}

function componentFromEntry(
  name: string,
  value: unknown,
): VikingComponentHealth | null {
  if (!isRecord(value)) return null
  const status =
    typeof value.status === "string"
      ? safeText(value.status, MAX_STATUS_TEXT)
      : ""
  const table = parseStatusTable(status)
  return {
    name: typeof value.name === "string" && value.name ? value.name : name,
    healthy: value.is_healthy === true,
    hasErrors: value.has_errors === true,
    status,
    columns: table?.columns ?? [],
    rows: table?.rows ?? [],
  }
}

export type VikingObserverReport = {
  healthy: boolean
  errors: string[]
  components: VikingComponentHealth[]
}

// Parses the observer aggregate. Accepts the documented envelope
// ({status, result:{is_healthy, errors, components}}) and the bare result
// shape. Null when the body carries nothing recognizable.
export function parseVikingObserver(
  body: unknown,
): VikingObserverReport | null {
  const inner = isRecord(body) && "result" in body ? body.result : body
  if (!isRecord(inner) || typeof inner.is_healthy !== "boolean") return null
  const errors = Array.isArray(inner.errors)
    ? [
        ...new Set(inner.errors.map(errorText).filter(Boolean) as string[]),
      ].slice(0, MAX_ERRORS)
    : []
  const components: VikingComponentHealth[] = []
  if (isRecord(inner.components)) {
    for (const [name, value] of Object.entries(inner.components)) {
      const component = componentFromEntry(name, value)
      if (component) components.push(component)
    }
  }
  return { healthy: inner.is_healthy, errors, components }
}

type FetchLike = typeof fetch

export function failureDetail(error: unknown) {
  return error instanceof Error ? safeText(error.message, MAX_ERROR_TEXT) : ""
}

function isTimeout(error: unknown) {
  // AbortSignal.timeout rejects with a TimeoutError; an AbortError here can
  // only come from that same signal.
  const name = isRecord(error) ? error.name : undefined
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    (error instanceof Error && /\btimed out\b/i.test(error.message))
  )
}

// How the deployed OpenViking build (v0.4.23, server/error_mapping.py)
// reports a model-provider failure: the same error envelope it uses for its
// own auth failures, labelled "Upstream model …" and carrying the provider's
// status under details.upstream_status_code. Measured in a throwaway
// container of that image: a rejected key and a dead provider credential are
// BOTH HTTP 401, so the status alone cannot tell them apart — only the body.
function upstreamFailure(
  body: unknown,
): { status: number | null; message: string } | null {
  if (!isRecord(body) || !isRecord(body.error)) return null
  const message =
    typeof body.error.message === "string" ? body.error.message : ""
  const details = isRecord(body.error.details) ? body.error.details : null
  const raw = details?.upstream_status_code
  const status =
    typeof raw === "number" && Number.isFinite(raw) && raw >= 100 && raw <= 599
      ? raw
      : null
  if (status === null && !/^upstream model\b/i.test(message.trim())) return null
  // The provider's own words when the server kept them; never the rest of
  // `details` (it can name an API base).
  const own =
    details && typeof details.upstream_message === "string"
      ? details.upstream_message
      : message
  return { status, message: redactSecrets(clip(own, MAX_ERROR_TEXT)) }
}

/**
 * Turns one search answer into a verdict. Pure: the request itself lives in
 * `semanticOutcome`, so every branch is reachable from a test double.
 */
export function classifySemanticProbe(
  outcome: VikingSemanticOutcome,
  timeoutMs: number = SEMANTIC_TIMEOUT_MS,
  sharedMode = false,
): VikingSemanticVerdict {
  if (outcome.kind === "timeout")
    return {
      state: "slow",
      status: null,
      detail: `no answer within ${timeoutMs / 1000} s — the search tools report this as -32001`,
    }
  if (outcome.kind === "network")
    return {
      state: "unavailable",
      status: null,
      detail:
        clip(outcome.message, MAX_ERROR_TEXT) ||
        "the search endpoint could not be reached",
    }
  const { status, body } = outcome
  if (status >= 200 && status < 300 && isRecord(body) && body.status === "ok")
    return { state: "ok", status, detail: "" }
  const upstream = upstreamFailure(body)
  if (upstream) {
    const http = upstream.status === null ? "" : ` (HTTP ${upstream.status})`
    const own = upstream.message ? `: ${upstream.message}` : ""
    return status === 401 || status === 403
      ? {
          state: "upstream_credential",
          status,
          detail: `the embedding/VLM provider rejected OpenViking's credential${http}${own}`,
        }
      : {
          state: "upstream",
          status,
          detail: `the embedding/VLM provider failed${http}${own}`,
        }
  }
  if (status === 401 || status === 403)
    return {
      state: "auth",
      status,
      detail: sharedMode
        ? "Shared OpenViking refused the gateway identity — verify root key/auth mode in Admin → Team → Shared OpenViking or restart ob-vk-team"
        : "OpenViking refused this desktop's key — restart the desktop so its memory user is provisioned again",
    }
  if (status === 404 || status === 405)
    return {
      state: "unsupported",
      status,
      detail: "this OpenViking build has no search/find endpoint",
    }
  return { state: "error", status, detail: `search answered HTTP ${status}` }
}

type ProbeOptions = {
  peerId?: string
  observerHeaders?: Record<string, string>
  semanticHeaders?: Record<string, string>
  sharedMode?: boolean
}

async function semanticOutcome(
  base: string,
  rootKey: string,
  fetchImpl: FetchLike,
  peerId: string | undefined,
  timeoutMs: number,
  overrideHeaders?: Record<string, string>,
): Promise<VikingSemanticOutcome> {
  const headers: Record<string, string> = overrideHeaders
    ? { "content-type": "application/json", ...overrideHeaders }
    : {
        "content-type": "application/json",
        authorization: `Bearer ${vikingUserKey(rootKey)}`,
      }
  if (peerId && !headers["x-openviking-actor-peer"]) {
    headers["x-openviking-actor-peer"] = peerId
  }
  try {
    const res = await fetchImpl(`${base}/api/v1/search/find`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: SEMANTIC_QUERY, limit: 1 }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const body: unknown = await res.json().catch(() => null)
    return { kind: "response", status: res.status, body }
  } catch (error) {
    if (isTimeout(error)) return { kind: "timeout" }
    return { kind: "network", message: failureDetail(error) }
  }
}

async function probeSemantic(
  base: string,
  rootKey: string,
  fetchImpl: FetchLike,
  peerId: string | undefined,
  overrideHeaders?: Record<string, string>,
  sharedMode = false,
): Promise<VikingSemanticProbe> {
  const started = Date.now()
  const timeoutMs = semanticTimeoutMs()
  const verdict = classifySemanticProbe(
    await semanticOutcome(
      base,
      rootKey,
      fetchImpl,
      peerId,
      timeoutMs,
      overrideHeaders,
    ),
    timeoutMs,
    sharedMode,
  )
  return { ...verdict, ms: Date.now() - started }
}

export async function probeVikingHealth(
  baseUrl: string,
  rootKey: string,
  fetchImpl: FetchLike = fetch,
  options: ProbeOptions = {},
): Promise<VikingHealth> {
  const base = baseUrl.replace(/\/$/, "")
  const checkedAt = Date.now()
  const semantic = () =>
    probeSemantic(
      base,
      rootKey,
      fetchImpl,
      options.peerId,
      options.semanticHeaders,
      options.sharedMode === true,
    )
  try {
    const res = await fetchImpl(`${base}/api/v1/observer/system`, {
      headers: options.observerHeaders ?? { "x-api-key": rootKey },
      signal: AbortSignal.timeout(OBSERVER_TIMEOUT_MS),
    })
    const body: unknown = await res.json().catch(() => null)
    const report = res.ok ? parseVikingObserver(body) : null
    if (report) {
      return {
        status: report.healthy ? "healthy" : "unhealthy",
        detail: "",
        errors: report.errors,
        components: report.components,
        checkedAt,
        semantic: await semantic(),
      }
    }
    // Observer unavailable (older image, auth change, degraded server) — a
    // plain liveness ping still separates "up" from "down".
    const detail = `observer unavailable (${res.status})`
    return await pingFallback(base, detail, checkedAt, fetchImpl, semantic)
  } catch (error) {
    return await pingFallback(
      base,
      failureDetail(error) || "observer request failed",
      checkedAt,
      fetchImpl,
      semantic,
    )
  }
}

async function pingFallback(
  base: string,
  detail: string,
  checkedAt: number,
  fetchImpl: FetchLike,
  semantic: () => Promise<VikingSemanticProbe>,
): Promise<VikingHealth> {
  try {
    const res = await fetchImpl(`${base}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
    if (res.ok) {
      return {
        status: "up",
        detail: `${detail} — the server answers /health, so it is running; detailed component health needs a newer OpenViking image or a look at the container logs`,
        errors: [],
        components: [],
        checkedAt,
        // The server is up: the search probe is the one real check left.
        semantic: await semantic(),
      }
    }
    return {
      status: "down",
      detail: `${detail} — /health answered ${res.status}`,
      errors: [],
      components: [],
      checkedAt,
      semantic: null,
    }
  } catch (error) {
    const ping = failureDetail(error)
    return {
      status: "down",
      detail: ping ? `${detail} — ${ping}` : detail,
      errors: [],
      components: [],
      checkedAt,
      semantic: null,
    }
  }
}

/**
 * What the agent's prompt needs from a health answer: the verdicts, the
 * backend names, the errors and one line per component — never the
 * components' tables, which are the dashboard's to draw. Everything kept
 * is already clipped and scrubbed.
 */
export function vikingHealthSummary(health: VikingHealth) {
  const semantic = health.semantic
  const backends = health.embeddingProvider
    ? {
        embeddingProvider: health.embeddingProvider,
        embeddingModel: health.embeddingModel,
        vlmSource: health.vlmSource,
        vlmProvider: health.vlmProvider,
        vlmBackend: health.vlmBackend,
        vlmModel: health.vlmModel,
      }
    : {}
  return {
    status: health.status,
    detail: health.detail,
    errors: health.errors.slice(0, 5),
    components: health.components
      .slice(0, 12)
      .map(
        (component) =>
          `${component.name}: ${component.hasErrors ? "errors" : component.healthy ? "ok" : "unhealthy"}`,
      ),
    semantic: semantic
      ? {
          state: semantic.state,
          ms: semantic.ms,
          status: semantic.status,
          detail: semantic.detail,
        }
      : null,
    checkedAt: health.checkedAt,
    ...backends,
  }
}
