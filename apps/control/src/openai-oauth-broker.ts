import type { Db } from "@open-bot/db"
import { readBoundedJson } from "./body-limit"
import { getTeamOpencodeAuth, teamMode } from "./team"
import { readUsage, type TokenUsage, teeUsage } from "./usage"

const OPENAI_OAUTH_KEY = "team_openai_oauth"
const OPENAI_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const OPENAI_OAUTH_ISSUER = "https://auth.openai.com"
const CODEX_RESPONSES_ENDPOINT =
  "https://chatgpt.com/backend-api/codex/responses"
const REFRESH_SKEW_MS = 60_000

const CODEX_ALLOWED_MODELS = new Set([
  "gpt-5.5",
  "gpt-5.3-codex-spark",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-6-sol",
  "gpt-6-luna",
])
const CODEX_BLOCKED_MODELS = new Set(["gpt-5.5-pro", "gpt-5.6"])

export type TeamOpenAiOauth = {
  refresh: string
  access: string
  expires: number
  accountId?: string
  capturedAt: number
  refreshedAt?: number
}

export type TeamOpenAiOauthPublic = {
  connected: boolean
  accountId: string | null
  expiresAt: number | null
  capturedAt: number | null
}

export class OpenAiOauthBrokerError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".")
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    )
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function extractAccountIdFromJwt(token: string): string | undefined {
  const payload = decodeJwtPayload(token)
  if (!payload) return undefined
  if (typeof payload.chatgpt_account_id === "string") {
    return payload.chatgpt_account_id
  }
  const auth = payload["https://api.openai.com/auth"]
  if (isObject(auth) && typeof auth.chatgpt_account_id === "string") {
    return auth.chatgpt_account_id
  }
  if (
    Array.isArray(payload.organizations) &&
    isObject(payload.organizations[0])
  ) {
    const id = payload.organizations[0].id
    if (typeof id === "string" && id) return id
  }
  return undefined
}

export function extractCodexResidencyFromJwt(
  token: string,
): string | undefined {
  const payload = decodeJwtPayload(token)
  if (!payload) return undefined
  const auth = payload["https://api.openai.com/auth"]
  const raw =
    (isObject(auth) ? auth.chatgpt_compute_residency : undefined) ??
    payload.chatgpt_compute_residency
  if (typeof raw !== "string" || !raw || raw === "no_constraint") {
    return undefined
  }
  return raw
}

export function isCodexOauthModel(
  apiId: string,
  reasoningMode?: string,
): boolean {
  if (reasoningMode === "pro") return false
  if (CODEX_ALLOWED_MODELS.has(apiId)) return true
  if (CODEX_BLOCKED_MODELS.has(apiId)) return false
  const match = /^gpt-(\d+)(?:\.(\d+))?/.exec(apiId)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2] ?? 0)
  return major > 5 || (major === 5 && minor > 4)
}

export function extractOpenAiOauthEntry(
  entries: Record<string, unknown>,
): Omit<TeamOpenAiOauth, "capturedAt"> | null {
  const entry = entries.openai
  if (!isObject(entry) || entry.type !== "oauth") return null
  const refresh = typeof entry.refresh === "string" ? entry.refresh.trim() : ""
  const access = typeof entry.access === "string" ? entry.access.trim() : ""
  const expires =
    typeof entry.expires === "number" && Number.isFinite(entry.expires)
      ? entry.expires
      : 0
  if (!refresh || !access) return null
  const accountId =
    (typeof entry.accountId === "string" && entry.accountId.trim()) ||
    extractAccountIdFromJwt(access) ||
    undefined
  return {
    refresh,
    access,
    expires,
    ...(accountId ? { accountId } : {}),
  }
}

export function getTeamOpenAiOauth(db: Db): TeamOpenAiOauth | null {
  const raw = db.getSetting(OPENAI_OAUTH_KEY)
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isObject(parsed)) return null
    if (
      typeof parsed.refresh !== "string" ||
      !parsed.refresh ||
      typeof parsed.access !== "string" ||
      !parsed.access
    ) {
      return null
    }
    const expires =
      typeof parsed.expires === "number" && Number.isFinite(parsed.expires)
        ? parsed.expires
        : 0
    const capturedAt =
      typeof parsed.capturedAt === "number" &&
      Number.isFinite(parsed.capturedAt)
        ? parsed.capturedAt
        : 0
    const refreshedAt =
      typeof parsed.refreshedAt === "number" &&
      Number.isFinite(parsed.refreshedAt)
        ? parsed.refreshedAt
        : undefined
    const accountId =
      typeof parsed.accountId === "string" && parsed.accountId
        ? parsed.accountId
        : undefined
    return {
      refresh: parsed.refresh,
      access: parsed.access,
      expires,
      capturedAt,
      ...(accountId ? { accountId } : {}),
      ...(refreshedAt !== undefined ? { refreshedAt } : {}),
    }
  } catch {
    return null
  }
}

// Explicit reconnects replace the grant even if the account and timestamp
// match. Token rotation keeps it. Never cache the credentials as a cache key.
type BrokerState = {
  grant: AbortController
  pending?: Promise<TeamOpenAiOauth>
}
const brokers = new WeakMap<Db, BrokerState>()

function brokerState(db: Db) {
  let state = brokers.get(db)
  if (!state) {
    state = { grant: new AbortController() }
    brokers.set(db, state)
  }
  return state
}

export function teamOpenAiGrant(db: Db): AbortSignal {
  return brokerState(db).grant.signal
}

function invalidateGrant(db: Db) {
  brokers.get(db)?.grant.abort()
  brokers.delete(db)
  catalogs.delete(db)
  db.setSetting("sub_usage_state:team", "")
  db.setSetting("sub_usage_latches:team", "")
}

function saveTeamOpenAiOauth(db: Db, token: TeamOpenAiOauth): TeamOpenAiOauth {
  const stored: TeamOpenAiOauth = {
    refresh: token.refresh,
    access: token.access,
    expires: token.expires,
    capturedAt: token.capturedAt,
    ...(token.accountId ? { accountId: token.accountId } : {}),
    ...(token.refreshedAt !== undefined
      ? { refreshedAt: token.refreshedAt }
      : {}),
  }
  db.setSetting(OPENAI_OAUTH_KEY, JSON.stringify(stored))
  catalogs.delete(db)
  return stored
}

export function setTeamOpenAiOauth(
  db: Db,
  token: Omit<TeamOpenAiOauth, "capturedAt"> & { capturedAt?: number },
): TeamOpenAiOauth {
  invalidateGrant(db)
  return saveTeamOpenAiOauth(db, {
    ...token,
    capturedAt: token.capturedAt ?? Date.now(),
  })
}

export function clearTeamOpenAiOauth(db: Db): void {
  db.setSetting(OPENAI_OAUTH_KEY, "")
  invalidateGrant(db)
}

export function teamOpenAiOauthPublic(
  token: TeamOpenAiOauth | null,
): TeamOpenAiOauthPublic {
  if (!token) {
    return {
      connected: false,
      accountId: null,
      expiresAt: null,
      capturedAt: null,
    }
  }
  return {
    connected: true,
    accountId: token.accountId ?? null,
    expiresAt: token.expires || null,
    capturedAt: token.capturedAt || null,
  }
}

export function hasDirectTeamOpenAiKey(db: Db): boolean {
  if (typeof db.getTeamKey === "function" && db.getTeamKey("openai")?.apiKey) {
    return true
  }
  const auth = getTeamOpencodeAuth(db)
  return Boolean(auth?.entries?.openai)
}

export function openaiOauthBrokerActive(db: Db): boolean {
  if (teamMode(db) !== "team") return false
  if (hasDirectTeamOpenAiKey(db)) return false
  return getTeamOpenAiOauth(db) !== null
}

// OpenCode's /provider describes the client, not the ChatGPT subscription.
// Cache only capability metadata, scoped to this broker and grant. Concurrent
// council starts share the same read. A failed read is not an empty catalog.
type CodexCatalog = Map<string, Set<string> | null>
const catalogs = new WeakMap<
  Db,
  {
    grant: string
    expires: number
    pending: Promise<CodexCatalog | null>
  }
>()

async function loadCodexCatalog(db: Db): Promise<CodexCatalog> {
  const grant = teamOpenAiGrant(db)
  const signal = AbortSignal.any([grant, AbortSignal.timeout(5000)])
  // Refresh is shared with live prompts. Bound our wait, never cancel a
  // rotating refresh token exchange on behalf of a catalog reader.
  const token = await Promise.race([
    getFreshOpenAiAccess(db),
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      })
    }),
  ])
  if (grant.aborted) throw grantChanged()
  const headers = buildUpstreamHeaders(new Headers(), token)
  headers.set("accept", "application/json")
  // Match the OpenCode client version: the service omits newer models for
  // older clients, including the standalone Codex CLI on the same desktop.
  const response = await fetch(
    "https://chatgpt.com/backend-api/codex/models?client_version=1.19.6",
    {
      headers,
      signal,
      redirect: "error",
    },
  )
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw new Error("Codex catalog unavailable")
  }
  const body = await readBoundedJson(response, 8 * 1024 * 1024)
  if (grant.aborted) throw grantChanged()
  if (!isObject(body) || !Array.isArray(body.models))
    throw new Error("Invalid Codex catalog")
  const catalog: CodexCatalog = new Map()
  for (const model of body.models) {
    if (!isObject(model) || typeof model.slug !== "string" || !model.slug)
      throw new Error("Invalid Codex model")
    if (model.visibility !== "list" || model.supported_in_api === false)
      continue
    const levels = model.supported_reasoning_levels
    catalog.set(
      model.slug,
      Array.isArray(levels)
        ? new Set(
            levels.flatMap((level) =>
              isObject(level) && typeof level.effort === "string"
                ? [level.effort]
                : [],
            ),
          )
        : null,
    )
  }
  return catalog
}

export function codexCatalog(db: Db): Promise<CodexCatalog | null> {
  const token = getTeamOpenAiOauth(db)
  if (!token) return Promise.resolve(null)
  const grant = JSON.stringify([
    token.accountId,
    token.capturedAt,
    token.refreshedAt,
  ])
  const cached = catalogs.get(db)
  if (cached?.grant === grant && Date.now() < cached.expires)
    return cached.pending
  const pending = loadCodexCatalog(db).catch(() => {
    if (catalogs.get(db)?.pending === pending) catalogs.delete(db)
    return null
  })
  catalogs.set(db, { grant, expires: Date.now() + 60_000, pending })
  return pending
}

export type ProviderModel = {
  name?: string
  variants?: unknown
  api?: { id?: string }
  options?: { reasoningMode?: string }
}

/** null excludes a model; [] is a valid model without effort choices. */
export function modelEfforts(
  modelID: string,
  info: ProviderModel | undefined,
  catalog?: CodexCatalog | null,
): string[] | null {
  const variants =
    info?.variants && typeof info.variants === "object"
      ? Object.keys(info.variants).filter(Boolean)
      : []
  if (catalog === undefined) return variants
  const apiID = info?.api?.id || modelID
  if (
    !catalog?.has(apiID) ||
    !isCodexOauthModel(apiID, info?.options?.reasoningMode)
  )
    return null
  const levels = catalog.get(apiID)
  return levels ? variants.filter((level) => levels.has(level)) : variants
}

function grantChanged() {
  return new OpenAiOauthBrokerError(401, "Team OpenAI OAuth session changed.")
}

type RefreshOptions = {
  fetchImpl?: typeof fetch
  issuer?: string
  now?: () => number
  forceAfterAccess?: string
}

export async function getFreshOpenAiAccess(
  db: Db,
  options: RefreshOptions = {},
): Promise<TeamOpenAiOauth> {
  const now = options.now ?? Date.now
  const current = getTeamOpenAiOauth(db)
  if (!current) {
    throw new OpenAiOauthBrokerError(
      401,
      "Team OpenAI OAuth is not configured — connect OpenAI on the admin desktop and synchronize in Admin → Team.",
    )
  }
  const staleForced =
    options.forceAfterAccess !== undefined &&
    current.access === options.forceAfterAccess
  const expired = !current.access || current.expires <= now() + REFRESH_SKEW_MS
  if (!expired && !staleForced) {
    return current
  }
  const state = brokerState(db)
  if (state.pending) return state.pending
  const run = (async () => {
    const fetchImpl = options.fetchImpl ?? fetch
    const issuer = (options.issuer ?? OPENAI_OAUTH_ISSUER).replace(/\/+$/, "")
    const response = await fetchImpl(`${issuer}/oauth/token`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([
        state.grant.signal,
        AbortSignal.timeout(30_000),
      ]),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "opencode/open-bot",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: current.refresh,
        client_id: OPENAI_OAUTH_CLIENT_ID,
      }).toString(),
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      if (response.status === 400 || response.status === 401) {
        throw new OpenAiOauthBrokerError(
          401,
          `Team OpenAI OAuth session expired or was revoked (${response.status}) — an admin must reconnect OpenAI in Config → Providers.`,
        )
      }
      throw new OpenAiOauthBrokerError(
        502,
        `OpenAI OAuth token refresh failed (${response.status})`,
      )
    }
    const data = await readBoundedJson(response, 256 * 1024).catch(() => null)
    if (!isObject(data)) {
      throw new OpenAiOauthBrokerError(
        502,
        "Invalid OpenAI OAuth refresh response",
      )
    }
    const access =
      typeof data.access_token === "string" ? data.access_token.trim() : ""
    if (!access) {
      throw new OpenAiOauthBrokerError(
        502,
        "OpenAI OAuth token refresh returned no access_token",
      )
    }
    const refresh =
      typeof data.refresh_token === "string" && data.refresh_token.trim()
        ? data.refresh_token.trim()
        : current.refresh
    const expiresIn =
      typeof data.expires_in === "number" && Number.isFinite(data.expires_in)
        ? data.expires_in
        : 3600
    const accountId =
      (typeof data.id_token === "string"
        ? extractAccountIdFromJwt(data.id_token)
        : undefined) ??
      extractAccountIdFromJwt(access) ??
      current.accountId
    const refreshedAt = now()
    const latest = getTeamOpenAiOauth(db)
    if (
      brokers.get(db) !== state ||
      latest?.refresh !== current.refresh ||
      latest.access !== current.access
    )
      throw grantChanged()
    return saveTeamOpenAiOauth(db, {
      refresh,
      access,
      expires: refreshedAt + expiresIn * 1000,
      accountId,
      capturedAt: current.capturedAt,
      refreshedAt,
    })
  })()
  state.pending = run
  try {
    return await run
  } finally {
    delete state.pending
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item)
    } else if (isObject(item) && typeof item.text === "string") {
      parts.push(item.text)
    }
  }
  return parts.join("\n")
}

export function prepareCodexRequestBody(raw: Record<string, unknown>): {
  body: Record<string, unknown>
  wantsStream: boolean
} {
  const wantsStream = raw.stream === true
  const body: Record<string, unknown> = { ...raw }
  const systemParts: string[] = []
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    systemParts.push(body.instructions.trim())
  }
  if (Array.isArray(body.input)) {
    const kept: unknown[] = []
    for (const item of body.input) {
      if (
        isObject(item) &&
        (item.role === "system" || item.role === "developer")
      ) {
        const text = extractTextFromContent(item.content).trim()
        if (text) systemParts.push(text)
      } else {
        kept.push(item)
      }
    }
    body.input = kept
  } else if (typeof body.input === "string") {
    body.input = [
      {
        role: "user",
        content: [{ type: "input_text", text: body.input }],
      },
    ]
  }
  body.instructions = systemParts.join("\n\n") || "You are a helpful assistant."
  body.store = false
  body.stream = true
  delete body.max_output_tokens
  delete body.max_tokens
  delete body.max_completion_tokens
  return { body, wantsStream }
}

export function collectResponsesFromSse(sseText: string): {
  response: Record<string, unknown> | null
  error: Record<string, unknown> | null
} {
  let completed: Record<string, unknown> | null = null
  let failure: Record<string, unknown> | null = null
  for (const line of sseText.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      continue
    }
    if (!isObject(parsed)) continue
    if (
      (parsed.type === "response.completed" ||
        parsed.type === "response.incomplete") &&
      isObject(parsed.response)
    ) {
      completed = parsed.response
    } else if (parsed.type === "response.failed") {
      failure =
        isObject(parsed.response) && isObject(parsed.response.error)
          ? parsed.response.error
          : parsed
    } else if (parsed.type === "error") {
      failure = parsed
    }
  }
  return { response: completed, error: failure }
}

function buildUpstreamHeaders(
  incoming: Headers,
  token: TeamOpenAiOauth,
): Headers {
  const headers = new Headers()
  const passthrough = [
    "originator",
    "user-agent",
    "session-id",
    "x-opencode-session-id",
    "x-opencode-parent-session-id",
    "x-session-affinity",
    "x-session-id",
    "openai-beta",
  ]
  for (const name of passthrough) {
    const value = incoming.get(name)
    if (value) headers.set(name, value)
  }
  if (!headers.has("originator")) headers.set("originator", "opencode")
  if (!headers.has("user-agent")) headers.set("user-agent", "opencode/open-bot")
  headers.set("content-type", "application/json")
  headers.set("accept", "text/event-stream")
  headers.set("authorization", `Bearer ${token.access}`)
  if (token.accountId) headers.set("ChatGPT-Account-Id", token.accountId)
  const residency = extractCodexResidencyFromJwt(token.access)
  if (residency) headers.set("x-openai-internal-codex-residency", residency)
  return headers
}

export type OpenAiBrokerOptions = {
  fetchImpl?: typeof fetch
  endpoint?: string
  issuer?: string
  now?: () => number
  onRateLimitHeaders?: (headers: Headers) => void
}

export async function handleOpenAiBroker(
  req: Request,
  db: Db,
  quotaWarn: boolean,
  recordUsage: (usage: TokenUsage | null) => void,
  options: OpenAiBrokerOptions = {},
): Promise<Response> {
  if (!openaiOauthBrokerActive(db)) {
    return Response.json(
      {
        error: {
          message:
            "Team OpenAI OAuth broker is not active — synchronize in Admin → Team or add an OpenAI API key.",
          type: "authentication_error",
        },
      },
      { status: 401 },
    )
  }
  const grant = teamOpenAiGrant(db)
  function requireCurrent(response?: Response) {
    if (!grant.aborted && openaiOauthBrokerActive(db)) return
    void response?.body?.cancel().catch(() => {})
    throw grantChanged()
  }
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return Response.json(
      {
        error: { message: "invalid JSON body", type: "invalid_request_error" },
      },
      { status: 400 },
    )
  }
  if (!isObject(raw)) {
    return Response.json(
      {
        error: {
          message: "JSON object required",
          type: "invalid_request_error",
        },
      },
      { status: 400 },
    )
  }

  const { body, wantsStream } = prepareCodexRequestBody(raw)
  const encodedBody = JSON.stringify(body)
  const fetchImpl = options.fetchImpl ?? fetch
  const endpoint = options.endpoint ?? CODEX_RESPONSES_ENDPOINT

  const forward = (token: TeamOpenAiOauth) => {
    requireCurrent()
    return fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: buildUpstreamHeaders(req.headers, token),
      body: encodedBody,
      signal: AbortSignal.any([req.signal, grant]),
    })
  }

  try {
    requireCurrent()
    let token = await getFreshOpenAiAccess(db, options)
    let upstream = await forward(token)
    requireCurrent(upstream)
    if (upstream.status === 401) {
      void upstream.body?.cancel().catch(() => {})
      requireCurrent()
      token = await getFreshOpenAiAccess(db, {
        ...options,
        forceAfterAccess: token.access,
      })
      upstream = await forward(token)
      requireCurrent(upstream)
    }
    try {
      options.onRateLimitHeaders?.(upstream.headers)
    } catch {
      // rate-limit telemetry must never fail a live broker response
    }
    if (!upstream.ok) {
      const errorHeaders = new Headers()
      const contentType = upstream.headers.get("content-type")
      if (contentType) errorHeaders.set("content-type", contentType)
      const retryAfter = upstream.headers.get("retry-after")
      if (retryAfter) errorHeaders.set("retry-after", retryAfter)
      if (quotaWarn) errorHeaders.set("x-open-bot-quota", "warn")
      return new Response(upstream.body, {
        status: upstream.status,
        headers: errorHeaders,
      })
    }
    if (wantsStream) {
      if (!upstream.body) {
        return new Response(null, {
          status: upstream.status,
          headers: quotaWarn ? { "x-open-bot-quota": "warn" } : undefined,
        })
      }
      const teed = teeUsage(upstream.body)
      void teed.usage.then((usage) => recordUsage(usage))
      return new Response(teed.stream, {
        status: upstream.status,
        headers: {
          "content-type":
            upstream.headers.get("content-type") ?? "text/event-stream",
          "cache-control": "no-cache",
          ...(quotaWarn ? { "x-open-bot-quota": "warn" } : {}),
        },
      })
    }
    const text = await upstream.text()
    requireCurrent()
    const { response, error } = collectResponsesFromSse(text)
    if (response) {
      recordUsage(readUsage(response))
      return Response.json(response, {
        headers: quotaWarn ? { "x-open-bot-quota": "warn" } : undefined,
      })
    }
    if (error) {
      return Response.json(
        { error },
        {
          status: 502,
          headers: quotaWarn ? { "x-open-bot-quota": "warn" } : undefined,
        },
      )
    }
    return Response.json(
      {
        error: {
          message: "upstream stream ended without a completed response",
          type: "server_error",
        },
      },
      { status: 502 },
    )
  } catch (error) {
    if (error instanceof OpenAiOauthBrokerError) {
      return Response.json(
        {
          error: {
            message: error.message,
            type:
              error.status === 401 ? "authentication_error" : "server_error",
          },
        },
        { status: error.status },
      )
    }
    return Response.json(
      { error: { message: "upstream failed", type: "server_error" } },
      { status: 502 },
    )
  }
}
