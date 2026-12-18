import { sha256 } from "./passwords"

export const vikingAccountId = "desktop"
export const vikingUserId = "agent"

function encodeSegment(value: string) {
  return Buffer.from(value, "utf8").toString("base64url")
}

export function vikingAccountUserKey(
  accountId: string,
  userId: string,
  rootKey: string,
  seed = rootKey,
) {
  const secret = sha256(`${userId}\0${seed}`)
  return [
    encodeSegment(accountId),
    encodeSegment(userId),
    encodeSegment(secret),
  ].join(".")
}

export function vikingUserKey(rootKey: string) {
  return vikingAccountUserKey(vikingAccountId, vikingUserId, rootKey)
}

async function issuedKey(response: Response) {
  const body = await response.json().catch(() => null)
  if (!body || typeof body !== "object") return ""
  const result =
    "result" in body && body.result && typeof body.result === "object"
      ? body.result
      : body
  if (!("user_key" in result)) return ""
  return typeof result.user_key === "string" ? result.user_key : ""
}

export async function ensureVikingAccount(
  baseUrl: string,
  rootKey: string,
  accountId: string,
  adminUserId: string,
  seed?: string,
  fetchImpl: typeof fetch = fetch,
) {
  const base = baseUrl.replace(/\/+$/, "")
  const response = await fetchImpl(`${base}/api/v1/admin/accounts`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": rootKey,
    },
    body: JSON.stringify({
      account_id: accountId,
      admin_user_id: adminUserId,
      ...(seed ? { seed } : {}),
    }),
    signal: AbortSignal.timeout(15000),
  })
  if (response.status === 409) return ""
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300)
    throw new Error(
      `OpenViking account bootstrap failed (${response.status}${detail ? `: ${detail}` : ""})`,
    )
  }
  const issued = await issuedKey(response)
  if (seed && issued) {
    const expected = vikingAccountUserKey(accountId, adminUserId, rootKey, seed)
    if (issued !== expected) {
      throw new Error(
        "OpenViking issued a user key that does not match the seeded derivation",
      )
    }
  }
  return issued
}

export async function ensureVikingAccountUser(
  baseUrl: string,
  rootKey: string,
  accountId: string,
  userId: string,
  role: "user" | "admin" = "user",
  seed?: string,
  fetchImpl: typeof fetch = fetch,
) {
  const base = baseUrl.replace(/\/+$/, "")
  const response = await fetchImpl(
    `${base}/api/v1/admin/accounts/${encodeURIComponent(accountId)}/users`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": rootKey,
      },
      body: JSON.stringify({
        user_id: userId,
        role,
        ...(seed ? { seed } : {}),
      }),
      signal: AbortSignal.timeout(15000),
    },
  )
  if (response.status === 409) return ""
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300)
    throw new Error(
      `OpenViking user registration failed (${response.status}${detail ? `: ${detail}` : ""})`,
    )
  }
  const issued = await issuedKey(response)
  if (seed && issued) {
    const expected = vikingAccountUserKey(accountId, userId, rootKey, seed)
    if (issued !== expected) {
      throw new Error(
        "OpenViking issued a user key that does not match the seeded derivation",
      )
    }
  }
  return issued
}

export async function deleteVikingAccount(
  baseUrl: string,
  rootKey: string,
  accountId: string,
  fetchImpl: typeof fetch = fetch,
) {
  const base = baseUrl.replace(/\/+$/, "")
  const response = await fetchImpl(
    `${base}/api/v1/admin/accounts/${encodeURIComponent(accountId)}`,
    {
      method: "DELETE",
      headers: { "x-api-key": rootKey },
      signal: AbortSignal.timeout(30000),
    },
  )
  if (response.status === 404) return false
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300)
    throw new Error(
      `OpenViking account deletion failed (${response.status}${detail ? `: ${detail}` : ""})`,
    )
  }
  return true
}

export async function removeVikingAccountUser(
  baseUrl: string,
  rootKey: string,
  accountId: string,
  userId: string,
  fetchImpl: typeof fetch = fetch,
) {
  const base = baseUrl.replace(/\/+$/, "")
  const response = await fetchImpl(
    `${base}/api/v1/admin/accounts/${encodeURIComponent(accountId)}/users/${encodeURIComponent(userId)}`,
    {
      method: "DELETE",
      headers: { "x-api-key": rootKey },
      signal: AbortSignal.timeout(15000),
    },
  )
  if (response.status === 404) return false
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300)
    throw new Error(
      `OpenViking user removal failed (${response.status}${detail ? `: ${detail}` : ""})`,
    )
  }
  return true
}

export async function ensureVikingUser(baseUrl: string, rootKey: string) {
  const response = await fetch(`${baseUrl}/api/v1/admin/accounts`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": rootKey,
    },
    body: JSON.stringify({
      account_id: vikingAccountId,
      admin_user_id: vikingUserId,
      seed: rootKey,
    }),
    signal: AbortSignal.timeout(15000),
  })
  if (response.status === 409) return
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300)
    throw new Error(
      `OpenViking user bootstrap failed (${response.status}${detail ? `: ${detail}` : ""})`,
    )
  }
  const issued = await issuedKey(response)
  const expected = vikingUserKey(rootKey)
  if (issued && issued !== expected) {
    throw new Error(
      "OpenViking issued a user key that does not match the seeded derivation",
    )
  }
}

/**
 * After restoring a personal OpenViking volume (for instance from a pre-reset
 * backup whose desktop vikingKey was subsequently rotated), verify that the
 * seeded desktop user key authenticates and re-seed it via the root admin key
 * if it returns 401.
 */
export async function reconcileVikingUserKey(
  baseUrl: string,
  rootKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<"ok" | "rekeyed"> {
  const base = baseUrl.replace(/\/+$/, "")
  const userKey = vikingUserKey(rootKey)
  const probe = await fetchImpl(
    `${base}/api/v1/fs/ls?uri=${encodeURIComponent("viking://")}`,
    {
      method: "GET",
      headers: { "x-api-key": userKey },
      signal: AbortSignal.timeout(15000),
    },
  )
  if (probe.status !== 401 && probe.status !== 403) return "ok"

  const regen = await fetchImpl(
    `${base}/api/v1/admin/accounts/${encodeURIComponent(vikingAccountId)}/users/${encodeURIComponent(vikingUserId)}/key`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": rootKey,
      },
      body: JSON.stringify({ seed: rootKey }),
      signal: AbortSignal.timeout(15000),
    },
  )
  if (regen.ok) {
    const issued = await issuedKey(regen)
    if (!issued || issued === userKey) return "rekeyed"
  }

  // Fallback when the OpenViking build lacks /key regeneration: remove and re-add
  // the user record under the existing desktop account without touching AGFS data.
  await removeVikingAccountUser(
    base,
    rootKey,
    vikingAccountId,
    vikingUserId,
    fetchImpl,
  )
  await ensureVikingAccountUser(
    base,
    rootKey,
    vikingAccountId,
    vikingUserId,
    "admin",
    rootKey,
    fetchImpl,
  )
  return "rekeyed"
}
