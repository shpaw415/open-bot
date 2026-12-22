import type { Db, User } from "@open-bot/db"
import { readBoundedJson } from "./body-limit"
import {
  managedKey,
  managedRequest,
  managedSearchAvailable,
  suiteKey,
} from "./managed-ai"
import { resolveQuota, teamMode } from "./team"

type Actor = Pick<User, "id" | "role" | "disabled" | "mustChangePassword">
type Authenticate = () => Actor | null

// Re-read the original credential after any wait before changing settings or spending credits.
function active(id: string, authenticate: Authenticate) {
  const user = authenticate()
  return user?.id === id && !user.disabled && !user.mustChangePassword
    ? user
    : null
}

function checkSearchAccess(db: Db, id: string, authenticate: Authenticate) {
  const user = active(id, authenticate)
  if (!user) return fail("Search access revoked.", 401)
  if (user.role !== "admin") {
    const quota = resolveQuota(db, id, Date.now())
    if (quota.over && quota.behavior === "block")
      return fail("Team quota exceeded.", 429)
  }
  return null
}

type Config =
  | { provider: "off" | "open-bot-ai" }
  | { provider: "brave" | "tavily" | "exa"; apiKey: string }
  | {
      provider: "cloudflare"
      apiKey: string
      accountId: string
      gatewayId: string
    }

function reply(body: object, status = 200) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })
}
const fail = (error: string, status: number) => reply({ error }, status)
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "")

function config(body: Record<string, unknown>, saved?: Config): Config | null {
  const provider = body.provider
  if (provider === "off" || provider === "open-bot-ai") return { provider }
  const key = text(body.apiKey)
  const apiKey =
    key ||
    (saved && "apiKey" in saved && saved.provider === provider
      ? saved.apiKey
      : "")
  if (!/^[!-~]{1,4096}$/.test(apiKey)) return null
  if (provider === "brave" || provider === "tavily" || provider === "exa")
    return { provider, apiKey }
  if (provider !== "cloudflare") return null
  const accountId = text(body.accountId)
  const gatewayId = text(body.gatewayId) || "default"
  if (!/^[a-f\d]{32}$/i.test(accountId) || !/^[\w-]{1,64}$/.test(gatewayId))
    return null
  if (
    !key &&
    saved?.provider === "cloudflare" &&
    (accountId !== saved.accountId || gatewayId !== saved.gatewayId)
  )
    return null
  return { provider, apiKey, accountId, gatewayId }
}

function selection(db: Db, id: string) {
  const team = teamMode(db) === "team"
  const slot = team ? "web_search_team" : `web_search:${id}`
  const raw = db.getSetting(slot)
  // An absent preference follows the managed services opt-in. Corrupt settings fail closed.
  let value: Config = { provider: "off" }
  if (!raw) value = { provider: "open-bot-ai" }
  else {
    try {
      value = config(JSON.parse(raw)) ?? value
    } catch {
      /* disabled */
    }
  }
  return { team, slot, value, raw }
}

async function managedStatus(db: Db, id: string, signal: AbortSignal) {
  const key = suiteKey(db, id)
  if (!key) return managedKey(db, id) ? "disabled" : "disconnected"
  try {
    const available = await managedSearchAvailable(key, signal)
    if (key !== suiteKey(db, id)) return "unknown"
    return available ? "available" : "unsupported"
  } catch {
    return "unknown"
  }
}

export async function searchSettings(
  req: Request,
  db: Db,
  id: string,
  authenticate: Authenticate,
) {
  if (req.method !== "GET" && req.method !== "PUT")
    return fail("method_not_allowed", 405)
  const before = selection(db, id)
  const body =
    req.method === "PUT"
      ? await readBoundedJson(req, 16384).catch(() => null)
      : null
  const user = active(id, authenticate)
  if (!user) return fail("unauthorized", 401)
  const { team, slot, value, raw } = selection(db, id)
  const editable = !team || user.role === "admin"
  let current = value
  if (
    req.method === "GET" &&
    new URL(req.url).searchParams.get("check") === "managed"
  ) {
    const managed = await managedStatus(db, id, req.signal)
    if (!active(id, authenticate) || slot !== selection(db, id).slot)
      return fail("settings_changed", 409)
    return reply({ managed })
  }
  if (req.method === "PUT") {
    if (!editable) return fail("team_locked", 403)
    if (body?.team !== team || before.slot !== slot)
      return fail("mode_changed", 409)
    if (before.raw !== raw) return fail("settings_changed", 409)
    const next = config(body, value)
    if (!next) return fail("invalid_search_settings", 400)
    if (next.provider === "open-bot-ai") {
      const pairing = suiteKey(db, id)
      const managed = await managedStatus(db, id, req.signal)
      const actor = active(id, authenticate)
      if (!actor || (team && actor.role !== "admin"))
        return fail("unauthorized", 403)
      const latest = selection(db, id)
      if (
        req.signal.aborted ||
        latest.slot !== slot ||
        latest.raw !== raw ||
        suiteKey(db, id) !== pairing
      )
        return fail("settings_changed", 409)
      if (managed !== "available")
        return reply({ error: "managed_unavailable", managed }, 409)
    }
    db.setSetting(slot, JSON.stringify(next))
    current = next
  }
  return reply({
    team,
    editable,
    provider: current.provider,
    hasKey: "apiKey" in current,
    ...(editable && current.provider === "cloudflare"
      ? { accountId: current.accountId, gatewayId: current.gatewayId }
      : {}),
  })
}

type Query = { query: string; limit: number }

function directSearch(
  value: Extract<Config, { apiKey: string }>,
  { query, limit }: Query,
  signal: AbortSignal,
) {
  function post(url: string, headers: Record<string, string>, body: object) {
    return fetch(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    })
  }
  const key = value.apiKey
  switch (value.provider) {
    case "brave":
      return post(
        "https://api.search.brave.com/res/v1/web/search",
        { "X-Subscription-Token": key },
        {
          q: query,
          count: limit,
          text_decorations: false,
          result_filter: ["web"],
        },
      )
    case "cloudflare":
      return post(
        `https://api.cloudflare.com/client/v4/accounts/${value.accountId}/ai/websearch/`,
        { authorization: `Bearer ${key}` },
        {
          query,
          limit,
          provider: "ceramic",
          options: { gateway: { id: value.gatewayId } },
        },
      )
    case "tavily":
      return post(
        "https://api.tavily.com/search",
        { authorization: `Bearer ${key}` },
        { query, max_results: limit, search_depth: "basic" },
      )
    case "exa":
      return post(
        "https://api.exa.ai/search",
        { "x-api-key": key },
        { query, numResults: limit, contents: { highlights: true } },
      )
  }
}

function clean(value: unknown, max: number) {
  return [
    ...text(value)
      .slice(0, max * 2)
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " "),
  ]
    .slice(0, max)
    .join("")
}

function normalize(
  provider: Config["provider"],
  data: Record<string, unknown>,
  limit: number,
) {
  if (!data || data.error || data.errors || data.success === false) return null
  const web = data.web as { results?: unknown } | undefined
  const items =
    provider === "brave"
      ? (web?.results ?? (data.query ? [] : null))
      : provider === "cloudflare"
        ? data.items
        : data.results
  if (!Array.isArray(items)) return null
  const results = []
  const seen = new Set<string>()
  for (const row of items) {
    if (typeof row?.url !== "string" || row.url.length > 4096) continue
    const link = URL.parse(row.url)
    if (
      !link ||
      !["https:", "http:"].includes(link.protocol) ||
      link.username ||
      link.password
    )
      continue
    const url = link.href
    link.hash = ""
    if (seen.has(link.href)) continue
    seen.add(link.href)
    const snippet =
      provider === "exa" && Array.isArray(row.highlights)
        ? row.highlights.filter((v: unknown) => typeof v === "string").join(" ")
        : provider === "tavily"
          ? row.content
          : provider === "open-bot-ai"
            ? row.snippet
            : row.description
    results.push({
      title: clean(row.title, 500) || url,
      url,
      snippet: clean(snippet, 1000),
    })
    if (results.length === limit) break
  }
  return items.length && !results.length ? null : results
}

export async function webSearch(
  req: Request,
  db: Db,
  id: string,
  authenticate: Authenticate,
) {
  const { value, slot, raw } = selection(db, id)
  const input = await readBoundedJson(req, 65536).catch(() => null)
  const query = text(input?.query)
  const limit = input?.limit === undefined ? 5 : input.limit
  if (
    !input ||
    Object.keys(input).some((k) => k !== "query" && k !== "limit") ||
    !query ||
    [...query].length > 1024 ||
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 10
  )
    return fail(
      "Expected a query of 1–1024 characters and a limit of 1–10.",
      400,
    )
  const check = () => {
    const denied = checkSearchAccess(db, id, authenticate)
    if (denied) return denied
    const latest = selection(db, id)
    if (slot !== latest.slot || raw !== latest.raw)
      return fail("Search settings changed.", 409)
    if (req.signal.aborted) return fail("Search cancelled.", 409)
    return null
  }
  const denied = check()
  if (denied) return denied
  if (
    value.provider === "brave" &&
    ([...query].length > 600 || query.split(/\s+/).length > 75)
  )
    return fail("Brave Search accepts up to 600 characters and 75 words.", 400)
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(20000)])
  try {
    let response: Response
    if (value.provider === "open-bot-ai") {
      const key = suiteKey(db, id)
      if (!key)
        return fail(
          "Enable Open-bot AI services or select a search provider in Settings → Providers.",
          409,
        )
      if (!(await managedSearchAvailable(key, signal)))
        return fail(
          "Web search is unavailable for this Open-bot AI account.",
          503,
        )
      const revoked = check()
      if (revoked) return revoked
      if (suiteKey(db, id) !== key) return fail("Search settings changed.", 409)
      response = await managedRequest(
        key,
        id,
        "web/search",
        { query, limit },
        signal,
      )
    } else if ("apiKey" in value) {
      response = await directSearch(value, { query, limit }, signal)
    } else return fail("Web search is disabled in Settings → Providers.", 409)
    if (!response.ok) {
      await response.body?.cancel()
      if ([401, 403].includes(response.status))
        return fail(
          "Check the search provider credentials and permissions.",
          502,
        )
      if (response.status === 402)
        return fail("Check the search provider balance.", 402)
      if (response.status === 429)
        return fail("Search provider rate limit reached.", 429)
      if (response.status === 409)
        return fail(
          "Duplicate search. Check usage before searching again.",
          409,
        )
      return fail(`Search provider returned HTTP ${response.status}.`, 502)
    }
    const results = normalize(
      value.provider,
      await readBoundedJson(response, 1024 * 1024),
      limit,
    )
    return results
      ? reply({ provider: value.provider, results })
      : fail("Invalid search provider response.", 502)
  } catch {
    return signal.aborted
      ? fail("Search cancelled or timed out.", 504)
      : fail("Could not read search provider response.", 502)
  }
}
