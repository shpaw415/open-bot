import { createHash } from "node:crypto"
import {
  parseAntigravityUsage,
  parseClaudeRateLimitPayload,
  parseWhamUsagePayload,
  type SubscriptionUsageSnapshot,
} from "../cli-bridge/subscription-usage"
import type { ProviderOauthVaultRecord } from "../protected-vault"
import {
  ANTIGRAVITY_TOKEN_FILENAME_RE,
  MAX_VAULT_BUNDLE_BYTES,
  type OauthProviderId,
  type ProviderAccountErrorCode,
} from "./types"

export const OPENAI_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
export const OPENAI_OAUTH_ISSUER = "https://auth.openai.com"
export const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
export const CLAUDE_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
export const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
const REFRESH_SKEW_MS = 60_000
const MAX_PROBE_STDOUT_BYTES = 512 * 1024

export type CapturedDesktopBundle = {
  files: Record<string, string>
  claudeOauthAccount?: Record<string, unknown> | null
  openaiEntry?: Record<string, unknown> | null
}

export type ParsedAccountCredential = {
  record: ProviderOauthVaultRecord
  identityHash: string
  accountHint: string | null
  planType: string | null
}

export type RefreshResult =
  | { ok: true; record: ProviderOauthVaultRecord; rotated: boolean }
  | { ok: false; errorCode: ProviderAccountErrorCode }

export type QuotaPollResult =
  | {
      ok: true
      snapshot: SubscriptionUsageSnapshot
      updatedRecord?: ProviderOauthVaultRecord
    }
  | {
      ok: false
      errorCode: ProviderAccountErrorCode
      rateLimited?: boolean
      reauthRequired?: boolean
      updatedRecord?: ProviderOauthVaultRecord
    }

export type EphemeralAgyProbeFn = (
  files: Record<string, string>,
  now: number,
) => Promise<{
  usageStdout: string
  rotatedFiles?: Record<string, string>
} | null>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex")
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

function extractJwtClaims(token?: string | null): {
  accountId?: string
  sub?: string
  email?: string
  planType?: string
} {
  if (!token) return {}
  const payload = decodeJwtPayload(token)
  if (!payload) return {}
  const auth = isObject(payload["https://api.openai.com/auth"])
    ? payload["https://api.openai.com/auth"]
    : null
  const profile = isObject(payload["https://api.openai.com/profile"])
    ? payload["https://api.openai.com/profile"]
    : null
  const accountId =
    (typeof payload.chatgpt_account_id === "string" && payload.chatgpt_account_id) ||
    (typeof auth?.chatgpt_account_id === "string" && auth.chatgpt_account_id) ||
    (Array.isArray(payload.organizations) &&
      isObject(payload.organizations[0]) &&
      typeof payload.organizations[0].id === "string" &&
      payload.organizations[0].id) ||
    undefined
  const sub = typeof payload.sub === "string" && payload.sub ? payload.sub : undefined
  const email =
    (typeof payload.email === "string" && payload.email) ||
    (typeof profile?.email === "string" && profile.email) ||
    undefined
  const planType =
    (typeof auth?.chatgpt_plan_type === "string" && auth.chatgpt_plan_type) ||
    (typeof payload.chatgpt_plan_type === "string" && payload.chatgpt_plan_type) ||
    undefined
  return { accountId, sub, email, planType }
}

function validateBundleSize(files: Record<string, string>): void {
  let total = 0
  for (const value of Object.values(files)) {
    total += Buffer.byteLength(value, "utf8")
  }
  if (total > MAX_VAULT_BUNDLE_BYTES) {
    throw new Error("credential bundle exceeds 256 KiB limit")
  }
}

export function validateAntigravityFiles(
  files: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  let total = 0
  for (const [key, value] of Object.entries(files)) {
    if (typeof value !== "string" || !value.length) continue
    const relPrefix = ".gemini/antigravity-cli/"
    const filename = key.startsWith(relPrefix) ? key.slice(relPrefix.length) : key
    if (!ANTIGRAVITY_TOKEN_FILENAME_RE.test(filename)) {
      throw new Error("invalid antigravity token filename")
    }
    total += Buffer.byteLength(value, "utf8")
    if (total > MAX_VAULT_BUNDLE_BYTES) {
      throw new Error("antigravity token bundle exceeds 256 KiB")
    }
    out[`${relPrefix}${filename}`] = value
  }
  return out
}

export function parseCapturedCredential(
  provider: OauthProviderId,
  captured: CapturedDesktopBundle,
  now = Date.now(),
): ParsedAccountCredential | null {
  const revision = crypto.randomUUID()

  if (provider === "codex") {
    const raw = captured.files?.[".codex/auth.json"]
    if (!raw || !raw.trim()) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
    if (!isObject(parsed) || !isObject(parsed.tokens)) return null
    const tokens = parsed.tokens
    const access =
      typeof tokens.access_token === "string" ? tokens.access_token.trim() : ""
    const refresh =
      typeof tokens.refresh_token === "string"
        ? tokens.refresh_token.trim()
        : ""
    if (!access) return null
    const idToken =
      typeof tokens.id_token === "string" && tokens.id_token.trim()
        ? tokens.id_token.trim()
        : undefined
    const claims = {
      ...extractJwtClaims(access),
      ...extractJwtClaims(idToken),
    }
    const accountId =
      (typeof tokens.account_id === "string" && tokens.account_id.trim()) ||
      claims.accountId ||
      undefined
    const expiresRaw = decodeJwtPayload(access)?.exp
    const expires =
      typeof expiresRaw === "number" && Number.isFinite(expiresRaw)
        ? Math.round(expiresRaw * 1000)
        : 0
    const canonicalId =
      accountId ||
      claims.sub ||
      claims.email ||
      `tok:${sha256Hex(refresh || access)}`
    const identityHash = sha256Hex(`codex:${canonicalId}`)
    const files = { ".codex/auth.json": raw }
    validateBundleSize(files)
    return {
      identityHash,
      accountHint: claims.email ?? accountId ?? null,
      planType: claims.planType ?? null,
      record: {
        format: "provider-oauth-v1",
        provider: "codex",
        revision,
        oauth: {
          access,
          ...(refresh ? { refresh } : {}),
          expires,
          ...(accountId ? { accountId } : {}),
          ...(idToken ? { idToken } : {}),
        },
        files,
        updatedAt: now,
      },
    }
  }

  if (provider === "openai") {
    const entry = captured.openaiEntry
    if (!isObject(entry) || entry.type !== "oauth") return null
    const access = typeof entry.access === "string" ? entry.access.trim() : ""
    const refresh =
      typeof entry.refresh === "string" ? entry.refresh.trim() : ""
    if (!access || !refresh) return null
    const expires =
      typeof entry.expires === "number" && Number.isFinite(entry.expires)
        ? entry.expires
        : 0
    const claims = extractJwtClaims(access)
    const accountId =
      (typeof entry.accountId === "string" && entry.accountId.trim()) ||
      claims.accountId ||
      undefined
    const canonicalId =
      accountId || claims.sub || claims.email || `tok:${sha256Hex(refresh)}`
    const identityHash = sha256Hex(`openai:${canonicalId}`)
    const openaiEntry = {
      type: "oauth" as const,
      refresh,
      access,
      expires,
      ...(accountId ? { accountId } : {}),
    }
    return {
      identityHash,
      accountHint: claims.email ?? accountId ?? null,
      planType: claims.planType ?? null,
      record: {
        format: "provider-oauth-v1",
        provider: "openai",
        revision,
        oauth: {
          access,
          refresh,
          expires,
          ...(accountId ? { accountId } : {}),
        },
        files: {},
        openaiEntry,
        updatedAt: now,
      },
    }
  }

  if (provider === "claude-code") {
    const raw = captured.files?.[".claude/.credentials.json"]
    if (!raw || !raw.trim()) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
    if (!isObject(parsed)) return null
    const oauth = isObject(parsed.claudeAiOauth) ? parsed.claudeAiOauth : parsed
    const access =
      typeof oauth.accessToken === "string"
        ? oauth.accessToken.trim()
        : typeof oauth.access_token === "string"
          ? oauth.access_token.trim()
          : ""
    if (!access) return null
    const refresh =
      typeof oauth.refreshToken === "string"
        ? oauth.refreshToken.trim()
        : typeof oauth.refresh_token === "string"
          ? oauth.refresh_token.trim()
          : ""
    const expires =
      typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt)
        ? oauth.expiresAt
        : 0
    const scopes = Array.isArray(oauth.scopes)
      ? oauth.scopes.filter((s): s is string => typeof s === "string")
      : undefined
    const subscriptionType =
      typeof oauth.subscriptionType === "string"
        ? oauth.subscriptionType
        : undefined
    const rateLimitTier =
      typeof oauth.rateLimitTier === "string" ? oauth.rateLimitTier : undefined
    const acct = isObject(captured.claudeOauthAccount)
      ? captured.claudeOauthAccount
      : undefined
    const accountUuid =
      typeof acct?.accountUuid === "string" && acct.accountUuid.trim()
        ? acct.accountUuid.trim()
        : undefined
    const email =
      (typeof acct?.emailAddress === "string" && acct.emailAddress.trim()) ||
      (typeof acct?.email === "string" && acct.email.trim()) ||
      undefined
    const displayName =
      typeof acct?.displayName === "string" && acct.displayName.trim()
        ? acct.displayName.trim()
        : undefined
    const canonicalId =
      accountUuid || email || `tok:${sha256Hex(refresh || access)}`
    const identityHash = sha256Hex(`claude-code:${canonicalId}`)
    const files = { ".claude/.credentials.json": raw }
    validateBundleSize(files)
    return {
      identityHash,
      accountHint: email ?? displayName ?? null,
      planType: subscriptionType ?? null,
      record: {
        format: "provider-oauth-v1",
        provider: "claude-code",
        revision,
        oauth: {
          access,
          ...(refresh ? { refresh } : {}),
          expires,
          ...(scopes ? { scopes } : {}),
          ...(subscriptionType ? { subscriptionType } : {}),
          ...(rateLimitTier ? { rateLimitTier } : {}),
        },
        files,
        ...(acct ? { claudeOauthAccount: acct } : {}),
        updatedAt: now,
      },
    }
  }

  if (provider === "antigravity") {
    const validated = validateAntigravityFiles(captured.files ?? {})
    const keys = Object.keys(validated).sort()
    if (keys.length === 0) return null
    let extractedId: string | undefined
    let extractedEmail: string | undefined
    for (const k of keys) {
      const content = validated[k] ?? ""
      try {
        const parsed: unknown = JSON.parse(content)
        if (isObject(parsed)) {
          if (typeof parsed.email === "string" && parsed.email.trim()) {
            extractedEmail = parsed.email.trim()
          }
          if (typeof parsed.sub === "string" && parsed.sub.trim()) {
            extractedId = parsed.sub.trim()
          }
          if (
            typeof parsed.id_token === "string" ||
            typeof parsed.access_token === "string"
          ) {
            const claims = extractJwtClaims(
              (parsed.id_token as string | undefined) ??
                (parsed.access_token as string | undefined),
            )
            extractedEmail ??= claims.email
            extractedId ??= claims.sub ?? claims.email
          }
        }
      } catch {
        // opaque token file; fall back to deterministic fingerprint
      }
    }
    const fingerprint = sha256Hex(
      keys.map((k) => `${k}:${sha256Hex(validated[k] ?? "")}`).join("\n"),
    )
    const canonicalId = extractedId || extractedEmail || `files:${fingerprint}`
    const identityHash = sha256Hex(`antigravity:${canonicalId}`)
    return {
      identityHash,
      accountHint: extractedEmail ?? null,
      planType: null,
      record: {
        format: "provider-oauth-v1",
        provider: "antigravity",
        revision,
        files: validated,
        updatedAt: now,
      },
    }
  }

  return null
}

function serializeCodexAuthJson(
  prevRaw: string | undefined,
  next: {
    access: string
    refresh: string
    idToken?: string
    accountId?: string
  },
  now: number,
): string {
  let doc: Record<string, unknown> = { auth_mode: "chatgpt" }
  if (prevRaw) {
    try {
      const parsed: unknown = JSON.parse(prevRaw)
      if (isObject(parsed)) doc = { ...parsed }
    } catch {
      // reset cleanly
    }
  }
  const prevTokens = isObject(doc.tokens) ? doc.tokens : {}
  doc.tokens = {
    ...prevTokens,
    access_token: next.access,
    refresh_token: next.refresh,
    ...(next.idToken ? { id_token: next.idToken } : {}),
    ...(next.accountId ? { account_id: next.accountId } : {}),
  }
  doc.last_refresh = new Date(now).toISOString()
  return `${JSON.stringify(doc, null, 2)}\n`
}

function serializeClaudeCredentialsJson(
  prevRaw: string | undefined,
  next: {
    access: string
    refresh: string
    expires: number
    scopes?: string[]
    subscriptionType?: string
    rateLimitTier?: string
  },
): string {
  let doc: Record<string, unknown> = {}
  if (prevRaw) {
    try {
      const parsed: unknown = JSON.parse(prevRaw)
      if (isObject(parsed)) doc = { ...parsed }
    } catch {
      doc = {}
    }
  }
  const prevOauth = isObject(doc.claudeAiOauth) ? doc.claudeAiOauth : {}
  doc.claudeAiOauth = {
    ...prevOauth,
    accessToken: next.access,
    refreshToken: next.refresh,
    expiresAt: next.expires,
    ...(next.scopes ? { scopes: next.scopes } : {}),
    ...(next.subscriptionType
      ? { subscriptionType: next.subscriptionType }
      : {}),
    ...(next.rateLimitTier ? { rateLimitTier: next.rateLimitTier } : {}),
  }
  return `${JSON.stringify(doc, null, 2)}\n`
}

export async function refreshProviderOauthRecord(
  record: ProviderOauthVaultRecord,
  options: {
    fetchImpl?: typeof fetch
    openaiIssuer?: string
    claudeTokenUrl?: string
    now?: () => number
    force?: boolean
  } = {},
): Promise<RefreshResult> {
  const now = (options.now ?? Date.now)()
  const fetchImpl = options.fetchImpl ?? fetch

  if (record.provider === "openai" || record.provider === "codex") {
    const oauth = record.oauth
    if (!oauth?.access) {
      return { ok: false, errorCode: "reauth_required" }
    }
    const expired =
      !oauth.expires || oauth.expires <= now + REFRESH_SKEW_MS
    if (!options.force && !expired) {
      return { ok: true, record, rotated: false }
    }
    if (!oauth.refresh) {
      return { ok: false, errorCode: "reauth_required" }
    }
    const issuer = (options.openaiIssuer ?? OPENAI_OAUTH_ISSUER).replace(
      /\/+$/,
      "",
    )
    let res: Response
    try {
      res = await fetchImpl(`${issuer}/oauth/token`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": "opencode/open-bot",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: oauth.refresh,
          client_id: OPENAI_OAUTH_CLIENT_ID,
        }).toString(),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ""
      return {
        ok: false,
        errorCode:
          name === "TimeoutError" || name === "AbortError"
            ? "timeout"
            : "network_error",
      }
    }
    if (res.status === 400 || res.status === 401) {
      return { ok: false, errorCode: "reauth_required" }
    }
    if (res.status === 429) return { ok: false, errorCode: "rate_limited" }
    if (!res.ok) return { ok: false, errorCode: "upstream_5xx" }
    const data = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null
    const access =
      typeof data?.access_token === "string" ? data.access_token.trim() : ""
    if (!access) return { ok: false, errorCode: "invalid_payload" }
    const refresh =
      typeof data?.refresh_token === "string" && data.refresh_token.trim()
        ? data.refresh_token.trim()
        : oauth.refresh
    const idToken =
      typeof data?.id_token === "string" && data.id_token.trim()
        ? data.id_token.trim()
        : oauth.idToken
    const expiresIn =
      typeof data?.expires_in === "number" && Number.isFinite(data.expires_in)
        ? data.expires_in
        : 3600
    const expires = now + expiresIn * 1000
    const claims = {
      ...extractJwtClaims(access),
      ...extractJwtClaims(idToken),
    }
    const accountId = claims.accountId ?? oauth.accountId

    const nextRecord: ProviderOauthVaultRecord = {
      ...record,
      oauth: {
        ...oauth,
        access,
        refresh,
        expires,
        ...(accountId ? { accountId } : {}),
        ...(idToken ? { idToken } : {}),
      },
      ...(record.provider === "codex"
        ? {
            files: {
              ...record.files,
              ".codex/auth.json": serializeCodexAuthJson(
                record.files[".codex/auth.json"],
                { access, refresh, idToken, accountId },
                now,
              ),
            },
          }
        : {
            openaiEntry: {
              type: "oauth",
              refresh,
              access,
              expires,
              ...(accountId ? { accountId } : {}),
            },
          }),
      updatedAt: now,
    }
    return { ok: true, record: nextRecord, rotated: true }
  }

  if (record.provider === "claude-code") {
    const oauth = record.oauth
    if (!oauth?.access) {
      return { ok: false, errorCode: "reauth_required" }
    }
    const expired = Boolean(
      oauth.expires && oauth.expires <= now + REFRESH_SKEW_MS,
    )
    if (!options.force && !expired) {
      return { ok: true, record, rotated: false }
    }
    if (!oauth.refresh) {
      return options.force
        ? { ok: false, errorCode: "reauth_required" }
        : { ok: true, record, rotated: false }
    }
    let res: Response
    try {
      res = await fetchImpl(options.claudeTokenUrl ?? CLAUDE_OAUTH_TOKEN_URL, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: oauth.refresh,
          client_id: CLAUDE_OAUTH_CLIENT_ID,
        }),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ""
      return {
        ok: false,
        errorCode:
          name === "TimeoutError" || name === "AbortError"
            ? "timeout"
            : "network_error",
      }
    }
    if (res.status === 400 || res.status === 401) {
      return { ok: false, errorCode: "reauth_required" }
    }
    if (res.status === 429) return { ok: false, errorCode: "rate_limited" }
    if (!res.ok) return { ok: false, errorCode: "upstream_5xx" }
    const data = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null
    const access =
      typeof data?.access_token === "string" ? data.access_token.trim() : ""
    if (!access) return { ok: false, errorCode: "invalid_payload" }
    const refresh =
      typeof data?.refresh_token === "string" && data.refresh_token.trim()
        ? data.refresh_token.trim()
        : oauth.refresh
    const expiresIn =
      typeof data?.expires_in === "number" && Number.isFinite(data.expires_in)
        ? data.expires_in
        : 3600
    const expires = now + expiresIn * 1000
    const nextRecord: ProviderOauthVaultRecord = {
      ...record,
      oauth: {
        ...oauth,
        access,
        refresh,
        expires,
      },
      files: {
        ...record.files,
        ".claude/.credentials.json": serializeClaudeCredentialsJson(
          record.files[".claude/.credentials.json"],
          {
            access,
            refresh,
            expires,
            scopes: oauth.scopes,
            subscriptionType: oauth.subscriptionType,
            rateLimitTier: oauth.rateLimitTier,
          },
        ),
      },
      updatedAt: now,
    }
    return { ok: true, record: nextRecord, rotated: true }
  }

  return { ok: true, record, rotated: false }
}

/**
 * Hardened ephemeral Docker probe for standby Antigravity quota checks when
 * direct HTTP polling is unavailable. Never mounts host paths, never attaches
 * to user/control networks, passes token files strictly over stdin, and kills
 * any hung probe container on timeout.
 */
export async function runEphemeralAntigravityProbe(
  files: Record<string, string>,
  now = Date.now(),
  image = process.env.OPEN_BOT_OPENCODE_IMAGE || "open-bot-opencode",
): Promise<{
  usageStdout: string
  rotatedFiles?: Record<string, string>
} | null> {
  const validated = validateAntigravityFiles(files)
  if (Object.keys(validated).length === 0) return null
  const containerName = `ob-agy-probe-${crypto.randomUUID()}`
  const script = `
set -eu
umask 077
mkdir -p /tmp/probe-home/.gemini/antigravity-cli
python3 -c '
import json, os, re, sys
data = json.loads(sys.stdin.read(524288))
pat = re.compile(r"^antigravity-oauth-token[A-Za-z0-9._-]{0,64}$")
root = "/tmp/probe-home/.gemini/antigravity-cli"
for rel, content in (data.get("files") or {}).items():
    name = rel.split("/")[-1]
    if not pat.match(name) or not isinstance(content, str):
        sys.exit(2)
    with open(os.path.join(root, name), "w", encoding="utf-8") as f:
        f.write(content)
'
out=""
if out=$(timeout -k 2 12 agy usage --json 2>/dev/null); then
  :
else
  rc=$?
  if [ "$rc" -ne 124 ]; then
    out=$(timeout -k 2 5 agy usage 2>/dev/null || true)
  fi
fi
python3 -c '
import json, os, re, sys
pat = re.compile(r"^antigravity-oauth-token[A-Za-z0-9._-]{0,64}$")
root = "/tmp/probe-home/.gemini/antigravity-cli"
rotated = {}
total = 0
for name in sorted(os.listdir(root)):
    if not pat.match(name):
        continue
    p = os.path.join(root, name)
    if os.path.islink(p) or not os.path.isfile(p):
        continue
    raw = open(p, "r", encoding="utf-8").read()
    total += len(raw.encode("utf-8"))
    if total <= 262144:
        rotated[f".gemini/antigravity-cli/{name}"] = raw
sys.stdout.write(json.dumps({"usageStdout": sys.argv[1], "rotatedFiles": rotated}))
' "$out"
`
  const proc = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      "-i",
      "--name",
      containerName,
      "--entrypoint",
      "sh",
      "--user",
      "agent",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--network=bridge",
      "--memory=512m",
      "--cpus=0.5",
      "--pids-limit=128",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=32m",
      "-e",
      "HOME=/tmp/probe-home",
      "-e",
      "AGY_CLI_DISABLE_AUTO_UPDATE=true",
      "-e",
      "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true",
      "-e",
      "AGY_ACP_FORCE_FILE_STORAGE=1",
      image,
      "-c",
      script,
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    },
  )

  const timer = setTimeout(() => {
    try {
      proc.kill()
    } catch {
      // already exited
    }
    Bun.spawnSync(["docker", "rm", "-f", containerName], {
      stdout: "ignore",
      stderr: "ignore",
    })
  }, 20_000)
  timer.unref?.()

  try {
    proc.stdin.write(JSON.stringify({ files: validated }))
    proc.stdin.end()

    const reader = proc.stdout.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > MAX_PROBE_STDOUT_BYTES) {
          await reader.cancel().catch(() => {})
          return null
        }
        chunks.push(value)
      }
    }
    const code = await proc.exited
    if (code !== 0) return null
    const text = Buffer.concat(chunks).toString("utf8")
    const parsed = JSON.parse(text) as {
      usageStdout?: unknown
      rotatedFiles?: unknown
    }
    if (typeof parsed.usageStdout !== "string") return null
    let rotatedFiles: Record<string, string> | undefined
    if (isObject(parsed.rotatedFiles)) {
      const rawMap: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed.rotatedFiles)) {
        if (typeof v === "string") rawMap[k] = v
      }
      const checked = validateAntigravityFiles(rawMap)
      if (Object.keys(checked).length > 0) rotatedFiles = checked
    }
    void now
    return { usageStdout: parsed.usageStdout, rotatedFiles }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    Bun.spawnSync(["docker", "rm", "-f", containerName], {
      stdout: "ignore",
      stderr: "ignore",
    })
  }
}

export async function pollProviderAccountQuota(
  record: ProviderOauthVaultRecord,
  options: {
    scope: "personal" | "team"
    fetchImpl?: typeof fetch
    whamEndpoint?: string
    claudeUsageEndpoint?: string
    agyProbe?: EphemeralAgyProbeFn
    now?: () => number
  },
): Promise<QuotaPollResult> {
  const now = (options.now ?? Date.now)()
  const fetchImpl = options.fetchImpl ?? fetch

  if (record.provider === "openai" || record.provider === "codex") {
    const access = record.oauth?.access
    if (!access) {
      return { ok: false, errorCode: "reauth_required", reauthRequired: true }
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${access}`,
      Accept: "application/json",
      originator: "opencode",
      "user-agent": "opencode/open-bot",
    }
    if (record.oauth?.accountId) {
      headers["ChatGPT-Account-Id"] = record.oauth.accountId
    }
    let res: Response
    try {
      res = await fetchImpl(options.whamEndpoint ?? WHAM_USAGE_URL, {
        method: "GET",
        redirect: "error",
        headers,
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ""
      return {
        ok: false,
        errorCode:
          name === "TimeoutError" || name === "AbortError"
            ? "timeout"
            : "network_error",
      }
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, errorCode: "reauth_required", reauthRequired: true }
    }
    if (res.status === 429) {
      return { ok: false, errorCode: "rate_limited", rateLimited: true }
    }
    if (!res.ok) return { ok: false, errorCode: "upstream_5xx" }
    const body: unknown = await res.json().catch(() => null)
    const snapshot = parseWhamUsagePayload(body, now, {
      provider: record.provider,
      scope: options.scope,
    })
    if (!snapshot) return { ok: false, errorCode: "invalid_payload" }
    return { ok: true, snapshot }
  }

  if (record.provider === "claude-code") {
    const access = record.oauth?.access
    if (!access) {
      return { ok: false, errorCode: "reauth_required", reauthRequired: true }
    }
    let res: Response
    try {
      res = await fetchImpl(options.claudeUsageEndpoint ?? CLAUDE_USAGE_URL, {
        method: "GET",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${access}`,
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ""
      return {
        ok: false,
        errorCode:
          name === "TimeoutError" || name === "AbortError"
            ? "timeout"
            : "network_error",
      }
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, errorCode: "reauth_required", reauthRequired: true }
    }
    if (res.status === 429) {
      return { ok: false, errorCode: "rate_limited", rateLimited: true }
    }
    if (!res.ok) return { ok: false, errorCode: "upstream_5xx" }
    const body: unknown = await res.json().catch(() => null)
    const snapshot = parseClaudeRateLimitPayload(body, now, "poll")
    if (!snapshot) return { ok: false, errorCode: "invalid_payload" }
    return { ok: true, snapshot }
  }

  if (record.provider === "antigravity") {
    const probeFn = options.agyProbe ?? runEphemeralAntigravityProbe
    const probed = await probeFn(record.files, now).catch(() => null)
    if (!probed) {
      return { ok: false, errorCode: "probe_unavailable" }
    }
    const snapshot = parseAntigravityUsage(probed.usageStdout, now)
    let updatedRecord: ProviderOauthVaultRecord | undefined
    if (probed.rotatedFiles) {
      const prevKeys = Object.keys(record.files).sort().join(",")
      const nextKeys = Object.keys(probed.rotatedFiles).sort().join(",")
      const changed =
        prevKeys !== nextKeys ||
        Object.entries(probed.rotatedFiles).some(
          ([k, v]) => record.files[k] !== v,
        )
      if (changed) {
        updatedRecord = {
          ...record,
          files: probed.rotatedFiles,
          updatedAt: now,
        }
      }
    }
    if (!snapshot) {
      return {
        ok: false,
        errorCode: "invalid_payload",
        ...(updatedRecord ? { updatedRecord } : {}),
      }
    }
    return { ok: true, snapshot, ...(updatedRecord ? { updatedRecord } : {}) }
  }

  return { ok: false, errorCode: "probe_unavailable" }
}
