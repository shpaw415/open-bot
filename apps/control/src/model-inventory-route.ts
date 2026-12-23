import type { Db, User } from "@open-bot/db"
import { inventorySource } from "./inventory-source"
import { fetchInventory, type InventoryRequest } from "./model-inventory"
import { empty, readInventory } from "./model-inventory-service"
import { saveSpeechPolicy, speechPolicy } from "./speech-auto"
import { sha256 } from "./passwords"
import { teamMode } from "./team"

const headers = { "cache-control": "no-store" }
export async function handleModelInventory(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  body?: unknown,
) {
  const error = (status: number, error: string) =>
    Response.json({ error }, { status, headers })
  if (req.method !== "GET" && req.method !== "PUT")
    return error(405, "GET or PUT only")
  const q = url.searchParams
  const scope = q.get("scope")
  const provider = q.get("provider")
  // inventorySource rejects unknown kinds and incompatible provider pairs.
  const kind = q.get("kind") as InventoryRequest["kind"] | null
  if (
    (scope !== "team" && scope !== "personal") ||
    !provider ||
    !kind ||
    (q.has("refresh") && q.get("refresh") !== "1") ||
    q.size !== (q.has("refresh") ? 4 : 3)
  )
    return error(400, "invalid inventory query")
  const cookie = "ob_session="
  const token = req.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(cookie))
    ?.slice(cookie.length)
  const denied = () => {
    const session = token && db.sessionByHash(sha256(token))
    if (
      !session ||
      session.userId !== user.id ||
      session.expiresAt <= Date.now()
    )
      return error(401, "unauthorized")
    const actor = db.userById(user.id)
    if (!actor || actor.disabled || actor.mustChangePassword)
      return error(403, "forbidden")
    if (scope === "team" && actor.role !== "admin")
      return error(403, "admin only")
    if (scope === "personal" && teamMode(db) === "team")
      return error(403, "team_locked")
  }
  const refusal = denied()
  if (refusal) return refusal

  const voice = kind === "tts" || kind === "stt"
  if (req.method === "PUT") {
    if (!voice || !body || typeof body !== "object" || q.has("refresh"))
      return error(400, "Invalid speech policy")
    if (
      !saveSpeechPolicy(
        db,
        user.id,
        scope,
        kind,
        provider,
        body as Record<string, unknown>,
      )
    )
      return error(
        409,
        "The model or its alternatives changed. Refresh and try again.",
      )
    return Response.json({ ok: true }, { headers })
  }
  const resolved = inventorySource(db, user.id, scope, kind, provider)
  if (!resolved) return error(400, "invalid inventory provider")
  const { source, hasVaultKey = false, ...credentials } = resolved
  const hasAccountId = !!credentials.accountId?.trim()
  const routing =
    kind === "system1" && provider === "cloudflare-jev"
      ? {
          hasGatewayId: !!(
            scope === "team"
              ? db.getTeamKey("cloudflare")
              : db.getUserKey(user.id, "cloudflare")
          )?.gatewayId,
        }
      : {}
  const input = { kind, provider, ...credentials }
  // The adapter returns null for built-in-only providers before requiring
  // credentials, and rejects an empty key before any network request.
  if (!input.apiKey) {
    const status = await fetchInventory(input, AbortSignal.timeout(1000)).then(
      () => "builtin" as const,
      () => "missing" as const,
    )
    return Response.json(
      { ...empty(status), source, hasVaultKey, hasAccountId, ...routing },
      { headers },
    )
  }
  const missing =
    !hasAccountId &&
    [
      "xai-gateway",
      "cloudflare-workers-ai",
      "cloudflare-clef",
      "workers-ai",
      "cloudflare-stt",
      "cloudflare-tts",
    ].includes(provider)
  const resolve = () => inventorySource(db, user.id, scope, kind, provider)
  const unchanged = () => JSON.stringify(resolve()) === JSON.stringify(resolved)
  const result = missing
    ? empty("missing")
    : await readInventory(
        db,
        user.id,
        scope,
        kind,
        provider,
        q.has("refresh"),
        () => !denied() && unchanged(),
      )
  // Every waiter must still have access, including on stale fallback.
  const revoked = denied()
  if (revoked) return revoked
  if (!unchanged()) {
    const latest = resolve()
    return Response.json(
      {
        ...empty(latest?.apiKey ? "failed" : "missing"),
        source: latest?.source ?? "none",
        hasVaultKey: !!latest?.hasVaultKey,
        hasAccountId: !!latest?.accountId,
      },
      { headers },
    )
  }
  const auto = voice
    ? speechPolicy(db, user.id, scope, kind, provider)
    : undefined
  return Response.json(
    { ...result, auto, source, hasVaultKey, hasAccountId, ...routing },
    { headers },
  )
}
