# Multi-Account OAuth Profiles, Per-Account Weekly Quota Visibility, and 1-Click Switching (Issue #637)

**Status:** Design Plan (Rev 4) · **Issue:** [#637](https://github.com/shpaw415/open-bot/issues/637)

## 1. Problem & Goals

Users who hold multiple subscription accounts on the same AI chat provider (for example 2–3 OpenAI Codex accounts and 2 Antigravity accounts, plus Claude Code or OpenAI ChatGPT OAuth) currently face four limitations:

1. Open-Bot supports only one active OAuth session per native provider on a desktop (and one Team OpenAI OAuth token stored in plaintext `app_settings`).
2. Plugins are properly prohibited from touching desktop auth files or raw credentials.
3. `ctx.ai.usage()` tracks only plugin-gateway calls/tokens rather than subscription 5-hour / weekly limits.
4. Existing subscription quota checks (`apps/control/src/subscription-usage.ts` and `apps/control/src/cli-bridge/subscription-usage.ts`) inspect only the single active session.

### Target Capabilities
1. **Control-plane encrypted multi-account vault:** Store multiple labeled OAuth accounts per AI chat provider in an isolated `ProtectedVault` AES-256-GCM namespace (never storing raw tokens in SQLite, backups, logs, SSE events, plugins, or standby desktop files).
2. **Control-plane per-account quota visibility (active + standby):** Collect and expose safe per-account fields (`accountId`, `label`, `provider`, `active`, `weeklyRemainingPct`, `shortWindowRemainingPct`, `resetAt`, `weeklyResetAt`, `shortWindowResetAt`, `status`, plus full `fiveHour` / `weekly` windows) even for standby accounts and without waking sleeping desktops.
3. **1-click account switching & consented Plugin API (`1.7.0`):**
   - Native 1-click switching in **Settings → AI Services**, **Home Dashboard**, and the **Chat Composer subscription pill** — safe across active turns, `cli-bridge` stateful + headless runs, OpenCode restarts, and desktop sleep/wake cycles.
   - Consented plugin API (`permissions.providerAccounts: ["read"]` or `["read", "switch"]`) allowing approved plugins to list sanitized quota metadata (without PII/emails) and request a host-confirmed personal account switch.

### Supported Providers (v1)
| Provider ID | Type | Desktop Credential Surface | Standby + Active Quota Source |
| --- | --- | --- | --- |
| `codex` | CLI harness (`codex`) | `~/.codex/auth.json` (`tokens: { access_token, refresh_token, id_token?, account_id? }`) | Control-plane HTTPS `GET https://chatgpt.com/backend-api/wham/usage` (OAuth refresh via `https://auth.openai.com/oauth/token`) + passive `account/rateLimits/updated` from `cli-bridge` |
| `openai` | OpenCode OAuth (`openai`) | Personal: ONLY the `.openai` key inside `~/.local/share/opencode/auth.json` (under `.team-auth.lock`); Team: control-plane `ProtectedVault` broker (zero raw tokens on desktops) | Control-plane HTTPS `GET https://chatgpt.com/backend-api/wham/usage` + passive `x-codex-*` header capture |
| `claude-code` | CLI harness (`claude`) | `~/.claude/.credentials.json` (`claudeAiOauth`) + ONLY `.oauthAccount` patched inside `~/.claude.json` | Control-plane HTTPS `GET https://api.anthropic.com/api/oauth/usage` (`anthropic-beta: oauth-2025-04-20`, OAuth refresh via `https://platform.claude.com/v1/oauth/token`) + passive `rate_limit_event` from `cli-bridge` |
| `antigravity` | CLI harness (`agy`) | `~/.gemini/antigravity-cli/antigravity-oauth-token*` (strict filename allowlist) | Direct control-plane HTTP if token JSON is standard Google OAuth + callable endpoint (Phase 0 spike); otherwise hardened ephemeral probe container (`--entrypoint sh --user agent --read-only --tmpfs /tmp:rw,nosuid,nodev,size=32m`) running `agy usage --json` + active desktop `agy usage --json` |

---

## 2. Security, Vault Isolation & Trust Boundaries

### 2.1 Encrypted Vault Namespace (`apps/control/src/protected-vault.ts`)
- Add dedicated `provider-oauth` helpers (`readOauthAccount`, `writeOauthAccount`, `deleteOauthAccount`, `listOauthAccountIds`) — **never** reusing the 2-element `read()`/`write()` slot helpers.
- **Namespace & key separation:**
  - Owner key encoding: `scope === "team" ? "scope:team" : "user:" + userId` (hashed with SHA-256 for the directory path) so no user ID can ever collide with team storage.
  - Strict validation on every call: `provider` must be in `["openai", "codex", "claude-code", "antigravity"]`; `accountId` must match UUID `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`; `userId` must be non-empty.
  - Filename: `oauth.<base64url(provider + ":" + accountId)>` — strictly disjoint from `slots`, `app.*` (`/^app\.[\w-]+$/`), and `web.*` (`/^web\.[\w-]+$/`), so existing `list()`, `websites()`, `claim()`, and `apply()` cannot enumerate or access OAuth tokens.
  - 4-element AES-256-GCM AAD: `JSON.stringify([ownerKey, "provider-oauth", provider, accountId])`.
  - Atomic writes (`0o600` temp file + `renameSync`) using `OPEN_BOT_VAULT_DIR/protected-v1.key` (`0o600`).
- **User-Delete Vault Cleanup Fix (`apps/control/src/protected-vault.ts:105-112`):**
  - Update `ProtectedVault.clear(owner?: string)` so when `owner` is provided (as called by `apps/control/src/admin.ts:992` with raw `target.id`), it deletes **both** `this.dir(owner)` AND `this.dir("user:" + owner)`, while **never** touching `this.dir("scope:team")` unless `owner === undefined` (factory reset).
- **Vault Payload (`ProviderOauthVaultRecord`):**
  ```ts
  type ProviderOauthVaultRecord = {
    format: "provider-oauth-v1"
    provider: SubscriptionProviderId
    revision: string
    oauth?: {
      access: string
      refresh?: string
      expires?: number
      accountId?: string
      idToken?: string
      scopes?: string[]
      subscriptionType?: string
      rateLimitTier?: string
    }
    // Strictly allowlisted provider-specific credential payload (≤256 KiB total):
    // - codex: { ".codex/auth.json": "<json>" }
    // - claude-code: { ".claude/.credentials.json": "<json>" } + optional claudeOauthAccount
    // - antigravity: { "<validated filename under .gemini/antigravity-cli/>": "<content>" }
    // - openai: ONLY the serialized `openaiEntry` object (NEVER the full auth.json!)
    files: Record<string, string>
    claudeOauthAccount?: Record<string, unknown>
    openaiEntry?: { type: "oauth"; refresh: string; access: string; expires: number; accountId?: string }
    updatedAt: number
  }
  ```
- **Decryption/Key-Missing Safety:** Catch `ENOENT`, JSON parse, and AES-GCM authentication errors in the provider-accounts vault reader and transition the DB row to `status = "reauth_required"` (never HTTP 500).
- **Eager Retirement of Plaintext `app_settings.team_openai_oauth`:**
  - `apps/control/src/openai-oauth-broker.ts` currently stores raw `refresh`/`access` tokens in SQLite `app_settings.team_openai_oauth`, which `snapshotControlDb` (`apps/control/src/backup.ts:1563-1595`) includes in `control.sqlite.gz`.
  - **At control-plane startup (`apps/control/src/index.ts`), eagerly migrate** any existing `app_settings.team_openai_oauth` into `ProtectedVault` (`scope: "team"`, `provider: "openai"`) + `provider_oauth_accounts` (`active = 1`, `label = "Default"`) and **immediately clear `app_settings.team_openai_oauth` to `""`** before serving HTTP requests or backups (plus retain an idempotent fallback check on first read).
  - Thereafter, `openai-oauth-broker.ts` and `viking-shared.ts:258` read/refresh active team tokens exclusively through `provider-accounts/service.ts` + `ProtectedVault`.

### 2.2 Zero Token Leakage, Sanitized Diagnostics & Label Safety
- Raw tokens (`access`, `refresh`, `idToken`, `files` contents, `openaiEntry`) NEVER enter SQLite, HTTP JSON responses, SSE events, logs, `cli-status.sh` output, or plugin frames/servers.
- Upstream HTTP error bodies are NEVER echoed into `last_error_code` or broker errors (scrub `openai-oauth-broker.ts:416-428` too); only fixed enum codes (`reauth_required`, `rate_limited`, `timeout`, `upstream_5xx`, `network_error`, `probe_unavailable`, `invalid_payload`) are persisted or returned.
- **Label sanitization:** Reject or strip ASCII control chars (`[\x00-\x1f\x7f]`) and Unicode bidi override chars (`[\u202a-\u202e\u2066-\u2069\u200e\u200f]`) on account labels (`1..64` trimmed chars after sanitization) on `POST /api/providers/accounts/login` and `PATCH /api/providers/accounts/:accountId` so plugin switch confirmation dialogs cannot be spoofed.

### 2.3 Backup, Restore, `resetDesktop`, User Delete & Factory Reset Semantics
- **`deleteUser(userId)` & user disable (`packages/db/src/index.ts:5948`, `apps/control/src/admin.ts:938,992`):**
  - Disabling a user (`admin.ts:938`) or deleting a user (`admin.ts:992`) cancels any in-memory `pendingSwitches` for `userId`.
  - `db.deleteUser(userId)` deletes `provider_oauth_accounts WHERE user_id = userId AND scope = 'personal'` plus `app_settings` keys `provider_accounts_managed:${userId}:*`, `provider_pending_wipe:${userId}:*`, `sub_usage_state:${userId}`, and `sub_usage_latches:${userId}`.
  - `protectedVault.clear(target.id)` deletes both `sha256(target.id)` and `sha256("user:" + target.id)` (never `scope:team`).
- **`factoryResetControl` (`apps/control/src/reset.ts:439`):** Clears all DB rows, cancels all `pendingSwitches`, and calls `protectedVault.clear()`.
- **`resetDesktop(userId)` (`apps/control/src/reset.ts:115-169`):** Cancels any in-memory `pendingSwitches` for `userId` while intentionally **preserving** `provider_oauth_accounts`, `ProtectedVault` `oauth.*` entries, `provider_accounts_managed`, and `provider_pending_wipe`, so the user's active OAuth accounts automatically re-materialize cleanly onto the fresh desktop volume on next boot via `desktopAccountSyncHook`.
- **`restoreDesktopVolumes` (`apps/control/src/reset.ts:190`):** Cancels any in-memory `pendingSwitches` for `userId` (preventing a drain poller from flipping SQLite active state while the desktop is stopped mid-restore). Restored `home.tar.gz` may hold stale tokens from the backup's time; on next boot, `desktopAccountSyncHook` compares the restored volume's `active-accounts.json` against SQLite's active `(accountId, revision)` and overwrites stale volume credentials with the current vault active credentials (or runs pending wipes if the active account was deleted).
- **`restoreControlDbSnapshot` without `protected-v1`:** Restored DB rows whose vault blob is missing transition to `status = "reauth_required"` on read/boot. Boot reconciliation does **not** wipe live desktop credentials solely because a restored vault blob is missing — only an explicit active-account delete/logout records `provider_pending_wipe:<userId>:<provider>`.

### 2.4 Staging Directory Isolation, Symlink Defense & Cleanup
- Interactive add-account / re-auth logins run inside `/tmp/ob-oauth-login-<uuid>` (`chmod 0700`, owned by `agent`, validated everywhere against `^/tmp/ob-oauth-login-[0-9a-f-]{36}$`).
- **`scripts/opencode-auth.sh:7-9`:** Currently hardcodes `HOME=/home/agent`, `XDG_CONFIG_HOME=/home/agent/.config`, `XDG_DATA_HOME=/home/agent/.local/share`. Update it to honor `HOME`, `XDG_CONFIG_HOME`, and `XDG_DATA_HOME` ONLY when `HOME` matches `^/tmp/ob-oauth-login-[0-9a-f-]{36}$` (otherwise fall back to `/home/agent` defaults). Update `spawnLogin` (`apps/control/src/docker.ts:2383`) and `spawnCliLogin` (`apps/control/src/docker.ts:3468`) to accept optional `stagingHome` and pass the staging env vars.
- **Provider-specific staging pre-seeding:**
  - `openai`: create `<staging>/.config/opencode/opencode.json` containing `{}` so `opencode auth login --provider openai` ignores `/home/agent/.config/opencode/opencode.json` (avoiding Team broker or `disabled_providers` conflicts).
  - `codex`: create `<staging>/.codex/config.toml` containing `cli_auth_credentials_store = "file"\n` and set `CODEX_HOME=<staging>/.codex`.
  - `claude-code`: create `<staging>/.claude.json` containing `{"hasCompletedOnboarding": true}\n` so `claude auth login` never stalls on onboarding.
  - `antigravity`: pass `OPEN_BOT_OAUTH_STAGING=1`; update `images/opencode/agy.sh:82` to check `[ "${OPEN_BOT_OAUTH_STAGING:-0}" != "1" ]` before running `apply-config.ts` so staging login never mutates `/home/agent/.config/opencode/opencode.json` or `antigravity-models.json`.
- **Symlink, Size & Durability Hardening (`O_NOFOLLOW` + `fsync`):** Every capture read (staging and Save-Before-Swap) and every write in `images/opencode/apply-provider-oauth.sh` MUST verify every path component and target file is non-symlink (`O_NOFOLLOW` / Python `os.O_NOFOLLOW`), regular file only, bounded to ≤256 KiB total, and call `fsync` on the temp file (`0o600`) and parent directory around atomic `rename`.
- **Guaranteed Cleanup Across All Exit Paths:** Attach a single idempotent `cleanupStaging()` helper on `LoginSession` (runs `rm -rf` after strict UUID regex check) and invoke it in ALL four paths: `session.expire` (`server.ts:5668`), `openLogin` catch (`server.ts:7382`), `closeLogin` (`server.ts:7456`, after killing `proc`), and `finishLogin` `finally` (`server.ts:7586`). Add `rm -rf /tmp/ob-oauth-login-*` to `images/opencode/entrypoint.sh` on boot.
- **Concurrent Login & Port-1455 Lock:** Enforce BOTH `(userId, scope, provider)` AND a shared `(userId, "port_1455")` lock across **both** `POST /api/providers/accounts/login` and legacy `POST /api/providers/login` (`server.ts:5629`) covering `{openai personal, openai team, codex}` (`409 { error: "login_in_progress" }`) so loopback port `1455`, `/api/providers/login/:id/callback`, and `startLoginBrowser` cannot collide across tabs, endpoints, or providers.
- **`replaceAccountId` Ownership & Identity Validation:**
  - Validate `replaceAccountId` belongs to `(ownerId, scope, provider)` at BOTH `POST /api/providers/accounts/login` AND `finishLogin` (rejecting `404` if missing/foreign).
  - On `finishLogin` with `replaceAccountId`, if the newly signed-in account's `identityHash` belongs to a *different* existing row for `(ownerId, scope, provider)`, reject cleanly with `409 identity_conflict` and emit **`ttyExitFrame(1, note)`** (non-zero exit code, NEVER `code = 0`, also for missing `replaceAccountId` or failed authZ re-check) so `ProviderLogin` never fires `onExit(true)` and never trips `UNIQUE(user_id, scope, provider, identity_hash)` or overwrites the wrong account.
- **Desktop Wake Note:** Interactive PTY login runs inside `n.opencode`, so `POST /api/providers/accounts/login` calls `ensure(user, db)` (waking a sleeping desktop only on explicit user "Add account" / "Reconnect"). Quota polling and 1-click switching NEVER wake a sleeping desktop.

### 2.5 AuthZ, CSRF & Team Mode Enforcement
- **Cookie-only auth + CSRF:** All `/api/providers/accounts*`, account-login `/api/providers/login/:id/callback`, and `/api/providers/accounts/approval` routes sit strictly AFTER cookie-session verification (`userFrom` at `server.ts:2991`, `passwordChangeBlocked` at `server.ts:3001`, plus `!user.disabled`) — never reachable by desktop bearer `userFromLlmToken` — and call `csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)` on every `POST`/`PATCH`/`DELETE`.
- **Team mode & live session re-verification:**
  - `scope === "team"` is valid ONLY for `provider === "openai"`, ONLY when `teamMode(db) === "team"` (`409` in personal mode), and strictly for `role === "admin"` (`403` for non-admins).
  - Non-admins in team mode are subject to `teamWriteLocked(db, user.role)` (`403 team_locked`) on all account mutations, matching `/api/providers/login` and `/api/providers/logout`.
  - `loginTtyUpgrade` (`server.ts:7275`), its disposable login browser `active()` 1s polling loop (`server.ts:7316-7328`), `POST /api/providers/login/:id/callback`, and `finishLogin` ALL re-query `db.userById(session.userId)` and verify `!disabled`, `!mustChangePassword`, `!teamWriteLocked`, and (for `scope === "team"`) `role === "admin" && teamMode(db) === "team"`.
  - **Non-admin team privacy:** For non-admins, `GET /api/subscription-usage` and `subscription.notice` ALWAYS mask team OpenAI snapshots to the generic provider label (`SUBSCRIPTION_PROVIDER_LABELS.openai`, `"ChatGPT (OpenAI)"`) with NO `accountId`, `accountLabel`, or `accountHint`. SSE `provider.accounts.changed` for `scope === "team"` is emitted ONLY to `role === "admin"` users.

---

## 3. Database Schema & Drizzle Migration (`packages/db`)

### Migration `packages/db/drizzle/0060_provider_oauth_accounts.sql`
Uses `--> statement-breakpoint` between every statement so `packages/db/src/migrate.ts:595-610` evaluates each statement independently:
```sql
CREATE TABLE IF NOT EXISTS provider_oauth_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('personal', 'team')),
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'codex', 'claude-code', 'antigravity')),
  label TEXT NOT NULL,
  account_hint TEXT,
  identity_hash TEXT NOT NULL,
  plan_type TEXT,
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
  revision TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  usage_json TEXT,
  last_poll_at INTEGER,
  backoff_until INTEGER,
  last_error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS provider_oauth_accounts_one_active
  ON provider_oauth_accounts (user_id, scope, provider)
  WHERE active = 1;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS provider_oauth_accounts_owner_provider
  ON provider_oauth_accounts (user_id, scope, provider);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS provider_oauth_accounts_identity
  ON provider_oauth_accounts (user_id, scope, provider, identity_hash);
```

- **Journal & Snapshot:**
  - Append idx `60`, tag `"0060_provider_oauth_accounts"`, `when: 1798214239721` (strictly `> 1798127839721` from `0059_maintenance_indexes`) to `packages/db/drizzle/meta/_journal.json`.
  - Generate `packages/db/drizzle/meta/0060_snapshot.json` chained via `prevId` to `0059_snapshot.json`'s `id`, retaining all existing tables (including `chat_renderer_files`) so `packages/db/src/worker-integration.test.ts:32-50` passes.
  - No `ensureProviderOauthAccountsTable` helper in `packages/db/src/migrate.ts` (follows `0046`–`0059` Drizzle convention).
- **DB API (`packages/db/src/schema.ts`, `packages/db/src/index.ts`):**
  - `listProviderOauthAccounts(userId, opts?)`, `listAllProviderOauthAccounts()`, `getProviderOauthAccount(id)`, `getActiveProviderOauthAccount(userId, scope, provider)`, `findProviderOauthAccountByIdentity(userId, scope, provider, identityHash)`, `upsertProviderOauthAccount(row)`, `renameProviderOauthAccount(userId, scope, id, label, updatedAt)`, `setActiveProviderOauthAccount(userId, scope, provider, accountId, now)` (atomic transaction), `clearActiveProviderOauthAccount(userId, scope, provider, now)`, `updateProviderOauthAccountQuota(id, patch)`, `deleteProviderOauthAccount(userId, scope, id)`.
  - `deleteUser(userId)` deletes `provider_oauth_accounts WHERE user_id = userId AND scope = 'personal'` plus the user's `app_settings` keys (`provider_accounts_managed:${userId}:*`, `provider_pending_wipe:${userId}:*`, `sub_usage_state:${userId}`, `sub_usage_latches:${userId}`).
- **Caps:** Max **10** accounts per `(userId, scope, provider)` and **32** total per owner.

---

## 4. Provider Adapters, Concurrency & State Machines

### 4.1 Provider Adapters (`apps/control/src/provider-accounts/adapters.ts`)
Every adapter guarantees a **non-null deterministic `identityHash`** so duplicate detection and Save-Before-Swap identity verification are always exact:

1. **`codex` (`~/.codex/auth.json`):**
   - Expects nested snake_case `{ auth_mode, OPENAI_API_KEY?, tokens: { access_token, refresh_token, id_token?, account_id? }, last_refresh? }`. Rejects API-key-only files lacking `tokens.access_token`.
   - `accountHint`: email from `id_token`/`access_token` JWT or `tokens.account_id`.
   - `identityHash`: `sha256("codex:" + (account_id || jwtSub || jwtEmail || sha256(refresh_token || access_token)))`.
   - `refreshOauth`: `POST https://auth.openai.com/oauth/token` (`grant_type=refresh_token`, `client_id=app_EMoamEEZ73f0CkXaXp7hrann`). Preserves prior `tokens.id_token` when omitted, updates `last_refresh` ISO timestamp, re-serializes `.codex/auth.json`.
   - `pollQuota`: `GET https://chatgpt.com/backend-api/wham/usage` → `parseWhamUsagePayload`.
2. **`openai` (`.openai` entry in `~/.local/share/opencode/auth.json` or Team broker):**
   - Captures ONLY the `.openai` entry (`{ type: "oauth", refresh, access, expires, accountId? }`), NEVER other providers' entries from `auth.json`.
   - `accountHint`: email from JWT or `accountId`.
   - `identityHash`: `sha256("openai:" + (accountId || jwtSub || jwtEmail || sha256(refresh)))`.
   - `refreshOauth`: same OpenAI OAuth refresh endpoint; updates `openaiEntry` and `oauth`.
   - `pollQuota`: `GET https://chatgpt.com/backend-api/wham/usage` → `parseWhamUsagePayload`.
   - Materialization (personal scope): `apply-provider-oauth.sh` acquires `fcntl.flock` on `~/.local/share/opencode/.team-auth.lock` (matching `images/opencode/apply-opencode-auth.sh:45-46`) and atomically patches/deletes ONLY the `"openai"` key with `fsync`.
3. **`claude-code` (`~/.claude/.credentials.json` + `.oauthAccount` in `~/.claude.json`):**
   - Captures `.claude/.credentials.json` (`claudeAiOauth: { accessToken, refreshToken, expiresAt, scopes?, subscriptionType?, rateLimitTier? }`) AND `.oauthAccount` from `.claude.json` (fallback: `claude auth status --json` in staging `HOME`).
   - `accountHint`: `oauthAccount.emailAddress` or `oauthAccount.displayName`.
   - `identityHash`: `sha256("claude-code:" + (oauthAccount.accountUuid || oauthAccount.emailAddress || sha256(refreshToken || accessToken)))`.
   - `refreshOauth`: `POST https://platform.claude.com/v1/oauth/token` (JSON `{ grant_type: "refresh_token", refresh_token, client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e" }`), rotating `refreshToken` and preserving `scopes`/`subscriptionType`/`rateLimitTier` in re-serialized `.credentials.json`. On 400/401 → `reauth_required`.
   - `pollQuota`: `GET https://api.anthropic.com/api/oauth/usage` with `anthropic-beta: oauth-2025-04-20` → `parseClaudeRateLimitPayload`.
   - Materialization: writes `.claude/.credentials.json` (`0o600`, `fsync`) AND atomically patches ONLY `.oauthAccount` inside `/home/agent/.claude.json` (preserving user onboarding/settings so `cli-status.sh` shows the new email immediately).
4. **`antigravity` (`~/.gemini/antigravity-cli/antigravity-oauth-token*`):**
   - Captures all non-symlink files matching `/^antigravity-oauth-token[A-Za-z0-9._-]{0,64}$/` (≤256 KiB total).
   - `accountHint`: email/account if token JSON exposes it, else `null`.
   - `identityHash`: `sha256("antigravity:" + (extractedSubOrEmail || canonicalSortedFileHash))`.
   - `pollQuota`:
     - Phase 0 spike checks if the token file supports direct HTTPS quota polling from the control plane.
     - Fallback hardened ephemeral probe container: `docker run --rm --name ob-agy-probe-<uuid> --entrypoint sh --user agent --read-only --cap-drop=ALL --security-opt=no-new-privileges --network=bridge --memory=512m --cpus=0.5 --pids-limit=128 --tmpfs /tmp:rw,nosuid,nodev,size=32m -e HOME=/tmp/probe-home <opencodeImage> -c ...`. Passes `{ files }` JSON on `stdin` (never `tar` or `argv`), writes validated filenames with `umask 077`, runs `timeout -k 2 15 agy usage --json`, caps stdout read at ≤512 KiB before `JSON.parse`, re-validates every filename in returned `rotatedFiles` against `/^antigravity-oauth-token[A-Za-z0-9._-]{0,64}$/` and total size ≤256 KiB before persisting back to `ProtectedVault` under the single-flight lock, executes `docker rm -f ob-agy-probe-<uuid>` in host `finally` on timeout, and never logs raw stdout/stderr.
   - Materialization: removes all existing `antigravity-oauth-token*` files in `~/.gemini/antigravity-cli/` before atomically writing the target account's token file(s) (`0o600`, `fsync`).

### 4.2 Unified Single-Flight Refresh & Complete Team OpenAI Broker Reconciliation
- **Unified single-flight refresh lock (`Map<string, Promise<...>>` keyed by `accountId` in `provider-accounts/service.ts`):**
  - ALL refresh callers — background quota monitor, manual refresh, AND `openai-oauth-broker.ts` (`getFreshOpenAiAccess`) — share this one per-`accountId` lock.
  - Supports `forceAfterAccess?: string` (matching `openai-oauth-broker.ts:377-402,664-671`'s 401 retry semantics) and pins the broker request's `accountId` across the 401 retry and `onRateLimitHeaders`!
  - Rotated tokens are persisted atomically to `ProtectedVault` BEFORE releasing the lock. A refresh for `A` finishing after an admin switched to `B` writes ONLY to `A`'s vault slot and NEVER clobbers `B`.
  - `handleOpenAiBroker` passes `{ accountId, revision }` to `captureTeamOpenAiRateLimitHeaders` so late-arriving headers from `A` are attributed to `A` (never `B`).
- **Complete Call-Site Reconciliation:**
  - `apps/control/src/server.ts:5803`: **remove** `if (providerId === "openai") clearTeamOpenAiOauth(db)` from personal `POST /api/providers/logout` so an admin logging out of personal OpenAI does not destroy team multi-account profiles.
  - `apps/control/src/team-apply.ts`:
    - `ingestAdminOpenAiOauth` (`:348-371`): store into `ProtectedVault` + upsert team `provider_oauth_accounts` (dedup by `identity_hash`, `active = 1`) when an OAuth entry is present, AND **remove the implicit `clearTeamOpenAiOauth(db)` fallback branch at `:363-366`** so an absent `captured.openai` during `refreshTeamOpencodeAuth` (triggered right after personal logout at `server.ts:5804`) NEVER wipes managed team `provider_oauth_accounts` (team disconnection occurs exclusively via `disconnectTeamOpenAiOauth` or `DELETE /api/providers/accounts/:accountId`).
    - `captureAdminOpenAiOauthIfNeeded` (`:526-542`): store into `ProtectedVault` + upsert team `provider_oauth_accounts` instead of plaintext `setTeamOpenAiOauth`, AND return `false` whenever `provider_accounts_managed:__team__:openai === "1"` or `team_oauth_disconnected === "1"` so deleting the active team account (`1 -> 0`) never silently resurrects on the admin's next boot or recycle.
    - `reconcileAuth` (`:463-525`) & `refreshTeamOpencodeAuth` (`:555-580`): read active team OpenAI state via the vault-backed `getTeamOpenAiOauth(db)`; at `reconcileAuth:513`, replace `ownsGrant(db, userId) && getTeamOpenAiOauth(db)` with `Boolean(getActiveProviderOauthAccount(db, userId, "personal", "openai"))` so preserved team accounts never permanently block `syncChatAuth` from syncing personal OpenAI API keys after `team -> personal`.
    - `disconnectTeamOpenAiOauth` (`:536-552`): clears `active = 0` on team `openai` accounts, sets `team_oauth_disconnected = "1"` + `provider_accounts_managed:__team__:openai = "1"`, and clears team usage latches.
    - `cleanupBroker` (`:403-417`, `team -> personal` transition): after `removeBrokerOpenAiAuth` removes the broker key from `auth.json.openai`, NEVER copy another admin's team account onto `team_openai_oauth_owner`'s personal desktop; instead, if the user has an active **personal** `openai` account in `provider_oauth_accounts`, re-materialize it via `apply-provider-oauth.sh` (or clear `active-accounts.json.openai` when sleeping so next boot restores it cleanly).
  - `apps/control/src/viking-shared.ts:258`: `teamVlmAuth` reads the active team OpenAI token through the vault-backed `getTeamOpenAiOauth(db)`, and team account switches/0↔1 transitions call `syncManagedSharedViking(db)`.
  - **Personal `openai` vs Active Team Broker Conflict (`reconcileAuth` / `openaiBlocked`):**
    - While `openaiOauthBrokerActive(db)` is `true`, `desktopAccountSyncHook` MUST skip materializing personal `scope = "personal", provider = "openai"` (preventing `apply-opencode-auth.sh:91-95` from setting `openaiBlocked = true` and disabling the Team broker!).
    - `POST /api/providers/accounts/:accountId/activate` for `scope = "personal", provider = "openai"` while `openaiOauthBrokerActive(db)` is `true` returns `409 { code: "team_broker_active" }` (the UI clearly shows personal OpenAI is paused while Team OpenAI broker is active).

### 4.3 `cli-bridge` Turn Tracking, Switch Fence & Passive Quota Attribution
- **`apps/control/src/cli-bridge/server.ts`:**
  - Maintain `inFlightByProvider: Map<CliId, number>` covering **both** stateful `conversations` AND one-shot headless `runOnce` executions.
  - Add loopback switch-control endpoint `POST /v1/sessions/fence?provider=<id>&op=begin|end`:
    - `op=begin` (with optional `force=1`): if `!force && inFlightByProvider.get(provider) > 0`, return `409 { busy: true, activeCount }`. Otherwise activate a 30-second auto-expiring fence for `provider` (new `/v1/chat/completions` requests for that provider return `503` with `Retry-After: 2` during the swap window) and close + evict all idle `conversations` for `provider`.
    - `op=end`: clears the fence immediately.
    - *(Trust boundary note: `cli-bridge` runs as `agent` on `127.0.0.1:4760` inside the desktop container; the fence coordinates turn serialization during swaps rather than acting as a privilege boundary against `agent`, and `cli-bridge.log` never logs credential contents.)*
- **Spawn-Time Attribution & Cross-Account Merge Prevention:**
  - Extend `SubscriptionUsageSnapshot` (`apps/control/src/cli-bridge/subscription-usage.ts`) with optional `accountId?: string | null`, `accountRevision?: string | null`, `accountLabel?: string | null`.
  - `apps/control/src/cli-bridge/harness.ts` & `server.ts` (`runOnce`): read `{ accountId, revision }` from `~/.open-bot/cli-bridge/active-accounts.json` **once at process spawn time** and attach it to every passive snapshot emitted by that process.
  - `recordDesktopUsageSnapshot`: refuse to merge `prev.fiveHour`/`prev.weekly` when `prev.accountId !== snapshot.accountId`.
  - `recordPersonalSubscriptionSnapshots` (`apps/control/src/subscription-usage.ts:210`): when a snapshot carries `accountId`, route and persist it ONLY to the matching `(userId, "personal", provider, accountId)` row in `provider_oauth_accounts` (ignoring stale snapshots whose `accountRevision` no longer matches, and never bleeding into another profile or legacy `sub_usage_state:<userId>`).
  - `apply-provider-oauth.sh` clears `cache.items[provider]` in `~/.open-bot/cli-bridge/subscription-usage.json` during every switch/clear.
  - **No Double-Polling:** Once a provider is present in `active-accounts.json` (managed by `provider_oauth_accounts`), `cli-bridge` `POST /v1/subscription-usage/refresh` skips active HTTP polling for `claude-code`, `openai`, and `codex` (control-plane owns active + standby polling!), keeping only passive capture and active `antigravity` `agy usage --json`.

### 4.4 Safe 1-Click Switch & Non-Blocking `pending_drain` State Machine
1. **Per-`(ownerKey, scope, provider)` short mutex** — held ONLY during fast operations (never across the 10-minute drain window).
2. **Switch flow (`activateProviderAccount`):**
   - Validate target `B` belongs to `(ownerKey, scope)` and decrypts from `ProtectedVault` (missing/corrupt → mark `reauth_required`, return `409`).
   - **Team `openai` path (`scope === "team"`):**
     - Record `wasActive = openaiOauthBrokerActive(db)`.
     - Atomically flip `active = 1` to `B` in SQLite, clear `team_oauth_disconnected` to `"0"`, and invalidate `codexCatalog`.
     - If `!wasActive` (**0 → 1 transition**): call `applyTeamChange(db, hub, { opencodeAuth: true })` to install broker config/keys on team desktops! (On `A → B` swaps where broker is already active, skip desktop fan-out.)
     - Always call `syncManagedSharedViking(db)` (fire-and-forget/logged) and emit SSE `provider.accounts.changed` (admins only) + `subscription.usage.changed` (masked for non-admins); return `status: "completed"`.
   - **Personal `openai` while Team broker active:** return `409 { code: "team_broker_active" }`.
   - **Personal account — desktop sleeping:** Atomically flip `active = 1` to `B` in SQLite, clear any `provider_pending_wipe`, emit SSE, return `status: "queued_for_boot"`. Do NOT wake the desktop.
   - **Personal account — desktop running:**
     - **Busy check:**
       - CLI providers (`codex`, `claude-code`, `antigravity`): call `POST http://127.0.0.1:4760/v1/sessions/fence?provider=<p>&op=begin`.
       - Personal `openai`: check `desktopBusy(userId, desktop)`.
     - **If busy and `!force`:** Release the mutex after registering a cancellable/replaceable `pendingSwitches.set(key, { targetAccountId: B.id, version: ++v, timer })` (keeping `active = A` in SQLite until drain completes so Save-Before-Swap for `A` is never lost). Return `{ status: "pending_drain", pendingSwitchAccountId: B.id }`.
       - A superseding switch (`A → C`) updates `targetAccountId = C` & bumps `version`; deleting `B`, disabling/deleting `userId`, `resetDesktop(userId)`, or `restoreDesktopVolumes(userId)` cancels the pending switch.
       - Background drain poller (capped at `RESTART_DRAIN_MAX_MS`) re-acquires the mutex when idle (or when desktop stops), verifies `!db.userById(userId)?.disabled`, `version` matches, and `B` still exists with a valid vault record, and finishes the swap (or completes the DB flip as `queued_for_boot` if the desktop stopped).
     - **If idle (or `force`):**
       - Inside `try { ... } finally { endFence() }`:
         1. **Save-Before-Swap:** If outgoing active account `A` exists, read desktop live credential (`O_NOFOLLOW`, ≤256 KiB), parse via adapter, and **ONLY if `live.identityHash === A.identityHash`** and content changed, save updated bundle to `A`'s vault slot (bumping `A.revision`).
         2. Atomically flip `active = 1` to `B` in SQLite and clear any `provider_pending_wipe`.
         3. **Materialize `B`:** Pipe JSON payload over `docker exec -i -u agent` `stdin` (never `argv`) to `/opt/open-bot/apply-provider-oauth.sh`, which atomically writes `B`'s credential(s) (`0o600`, `fsync`), clears stale sibling tokens (`antigravity-oauth-token*`), clears `subscription-usage.json` entry for `provider`, and writes non-secret `~/.open-bot/cli-bridge/active-accounts.json`.
         4. Clear provider model cache (`antigravity-models.json` / `codex-models.json`), run `/opt/open-bot/cli-bridge/apply-config.ts --provider <p>`, run `syncCliAuth` (and `syncVikingCodexAuth` if `provider === "openai"`).
         5. Trigger drain-aware `restartOpencode` when OpenCode auth (`openai`) or discovered model catalog changed.
         6. Emit SSE `provider.accounts.changed`, `subscription.usage.changed`, `models.changed`; return `{ status: "completed", account }`.

### 4.5 Boot Reconciliation, Legacy Adoption & Anti-Resurrection Rules
- **Boot hook ordering & restart trigger (`apps/control/src/docker.ts:1977-2060`):**
  - Register an awaited `desktopAccountSyncHook(userId): Promise<{ changed: boolean }>` invoked inside `startDesktopInner` right after `opencodeReady` and **BEFORE** `syncVikingCodexAuth`, `syncCliAuth`, and `desktopUpHook`:
    1. Remove any stale `/tmp/ob-oauth-login-*` dirs.
    2. For each provider with a `provider_pending_wipe:<userId>:<provider>` flag, run `apply-provider-oauth.sh --clear`, clear flag, set `changed = true`.
    3. For each personal provider with an active `provider_oauth_accounts` row (skipping `openai` when `openaiOauthBrokerActive(db)` is `true`!), compare DB `(accountId, revision)` against `~/.open-bot/cli-bridge/active-accounts.json`:
       - If matched and credential file exists → no-op.
       - If vault record exists → materialize active account, refresh `--provider <p>` model cache, set `changed = true`.
       - If vault record is missing/corrupt → set DB row `status = "reauth_required"` (do NOT blindly wipe an unrelated live credential).
  - Run `syncCliAuth` whenever `createdOpencode || accountSync.changed`, and invoke `restartOpencode(userId, { desktop })` once afterward whenever `accountSync.changed || cli?.applied` (ensuring sleeping `A → B` swaps and warm-container reconciliations always reload OpenCode's auth & refreshed model catalog!).
- **Legacy adoption (first-time only, zero resurrection loops):**
  - Track `provider_accounts_managed:<userId>:<provider> = "1"` once a provider has ever had a managed account or explicit logout/delete.
  - Auto-adoption runs ONLY when row count is `0` AND `provider_accounts_managed` is NOT `"1"`: captures existing desktop credential into `ProtectedVault`, inserts row with **`label: "Default"`** (NEVER `accountHint`/email), sets `active = 1`, writes `active-accounts.json`, and sets `provider_accounts_managed = "1"`.
  - **`POST /api/providers/logout` (`server.ts:5729`):** Clears `active = 0` on personal `provider_oauth_accounts`, clears `active-accounts.json` entry, sets `provider_accounts_managed = "1"`, and does NOT clear team `openai` broker accounts.
  - **`POST /api/providers/login` (`server.ts:5629`) / `finishLogin`:**
    - Staged multi-account login (`session.accountLogin`): captures from `stagingHome`, validates `replaceAccountId` ownership & checks `identityHash` conflict (`409 identity_conflict` → `ttyExitFrame(1, note)`), writes to `ProtectedVault` + SQLite, and ONLY activates/materializes (or triggers Team `0 → 1` `applyTeamChange` + `syncManagedSharedViking` + clears `team_oauth_disconnected = "0"`) when `activateOnSuccess` is true (auto-true for first account or reconnecting the currently active account). **Exception for personal `openai` while Team broker is active:** when `scope === "personal"`, `provider === "openai"`, and `openaiOauthBrokerActive(db)` is `true`, save the account into `ProtectedVault` + SQLite **without** materializing it onto the desktop (even for a first personal account) and include a clear note on the exit frame that personal OpenAI applies once the Team broker is inactive. Standby logins NEVER disrupt live threads or call `refreshTeamOpencodeAuth`.
    - Legacy `/api/providers/login`: on `code === 0`, adopts/updates the captured credential into `ProtectedVault` + `provider_oauth_accounts` (`active = 1`) so next boot never overwrites it with an older vault entry.
  - **`DELETE /api/providers/accounts/:accountId`:**
    - Cancels any pending switch targeting `accountId`, deletes vault + DB row, sets `provider_accounts_managed = "1"`.
    - **If `scope === "team"` and `active === 1`:** NEVER runs personal `apply-provider-oauth.sh --clear` or sets `provider_pending_wipe`! Instead sets `team_oauth_disconnected = "1"` + `provider_accounts_managed:__team__:openai = "1"` (preventing `captureAdminOpenAiOauthIfNeeded` resurrection), invalidates `codexCatalog`, clears team usage state/latches, calls `applyTeamChange(db, hub, { opencodeAuth: true })` + `syncManagedSharedViking(db)`, and emits admin-only SSE.
    - **If `scope === "personal"` and `active === 1`:** Never auto-switches silently to a standby account. If desktop is running, wipes that provider's credential via `apply-provider-oauth.sh --clear`, runs `syncCliAuth` + drain-aware `restartOpencode`; if desktop is sleeping, sets `provider_pending_wipe:<userId>:<provider> = "1"` so next boot wipes it cleanly.

### 4.6 Background Quota Monitor (`apps/control/src/subscription-usage.ts`)
- Explicitly polls BOTH:
  1. All non-disabled users' `scope = "personal"` accounts, AND
  2. All `scope = "team"` (`user_id = "__team__"`) accounts when `teamMode(db) === "team"` (skipping them in `personal` mode!).
- Cooldowns: `openai`/`codex` 2m active / 5m standby (force floor 15s); `claude-code` 10m (force floor 60s); `antigravity` 5m active / 10m standby (force floor 30s). Exponential 429 backoff 10m → 20m → 40m → 60m. Bounded concurrency: max 3 concurrent HTTP polls, max 1 concurrent Antigravity ephemeral probe. Never wakes sleeping desktops.
- Per-account alert latches keyed by `${scope}:${provider}:${accountId}:${windowId}`; low-quota `subscription.notice` alerts fire for active accounts (with team labels masked for non-admins).
- **Staleness calculation (`apps/control/src/subscription-usage.ts:404-414`):** For control-plane-polled `provider_oauth_accounts`, compute `stale` purely from `!observedAt || now - observedAt > STALE_AFTER_MS` (NOT `!desktopRunning`), so sleeping desktops do not mark fresh control-plane polls as stale.

---

## 5. Control-Plane HTTP Routes & Safe Response Contract

```ts
export type ProviderAccountStatus =
  | "ok" | "warning" | "critical" | "exhausted"
  | "reauth_required" | "rate_limited" | "error" | "unknown"

export type ProviderAccountSummary = {
  accountId: string
  label: string
  provider: SubscriptionProviderId
  scope: "personal" | "team"
  active: boolean
  planType: string | null
  accountHint: string | null // omitted in plugin API & non-admin team responses
  weeklyRemainingPct: number | null
  shortWindowRemainingPct: number | null
  resetAt: number | null
  weeklyResetAt: number | null
  shortWindowResetAt: number | null
  status: ProviderAccountStatus
  fiveHour: SubscriptionWindow | null
  weekly: SubscriptionWindow | null
  observedAt: number | null
  stale: boolean
  lastErrorCode: string | null
  createdAt: number
  lastUsedAt: number | null
}
```

- `GET /api/providers/accounts` — Returns `{ accounts: ProviderAccountSummary[], pendingSwitches: Record<string, string>, thresholdPercent, refreshedAt }` (team accounts included only for `role === "admin"` in team mode).
- `POST /api/providers/accounts/refresh` — Throttled active + standby refresh (CSRF protected).
- `POST /api/providers/accounts/login` — Starts isolated staging PTY login (`{ provider, scope?, label?, replaceAccountId?, activateOnSuccess? }`, CSRF + `409 login_in_progress` lock including shared `port_1455` + `replaceAccountId` ownership check + label sanitization + `ensure(user, db)`). Reuses `/api/providers/login/:id` WebSocket & `/api/providers/login/:id/callback` (with CSRF + `mustChangePassword` + role/lock re-verification).
- `PATCH /api/providers/accounts/:accountId` — Rename sanitized label (1–64 chars, CSRF protected).
- `POST /api/providers/accounts/:accountId/activate` — 1-click switch (`{ force?: boolean }`, CSRF protected). If `req.headers.has("x-ob-account-switch-approval")`: strictly requires a valid single-use approval token (empty/invalid/mismatched hard-fails `409 stale_context` with NO fallthrough to native path) AND rejects `force: true` with `400`!
- `DELETE /api/providers/accounts/:accountId` — Remove account (CSRF protected; team vs personal cleanup as specified in §4.5).
- `POST /api/providers/accounts/approval` — Mints single-use 60s switch approval token for host-confirmed plugin switch requests (CSRF + cookie auth + `!mustChangePassword` + `!teamWriteLocked` + personal scope only).
- `GET /api/plugins/provider-accounts` — **Placed in the pre-cookie page-token dispatch block (`apps/control/src/server.ts:2610-2645`)**. Rejects requests carrying `cookie` or `authorization` headers; verifies `pageServerByToken(token)` AND live revision via `pageStateFor(userId, pluginId)` (`page.token === token && page.revision === installed.frameRevision && installed.enabled`), verifies `!user.disabled`, `!user.mustChangePassword`, `permissions.providerAccounts?.includes("read")`, rate-limited, returns sanitized personal-only accounts with NO `accountHint`.

---

## 6. Dashboard UI Changes (`apps/web`)

- **`apps/web/src/api.ts` & `apps/web/src/subscription-usage.ts`:** Add `ProviderAccountSummary` types, API helpers, and single-flight `useProviderAccounts(enabled)` store subscribed to `provider.accounts.changed` and `subscription.usage.changed`.
- **`apps/web/src/Providers.tsx` & `apps/web/src/provider-form.css`:**
  - Render a **Connected Accounts** list on each multi-account provider card (even when `connected === false`, whenever ≥1 saved account exists for that provider) and inside the **Manage** modal.
  - Each row displays: Label, Active badge, Plan badge, Status badge (WCAG non-color glyph), weekly remaining % + reset countdown, 5-hour remaining % + reset countdown, and 1-click **"Switch"** (or **"Reconnect"** on `reauth_required`, or **"Switching…"** when `pendingSwitches` targets this account).
  - **"+ Add account"** opens a concise label input (default empty → `"Account N"`) and launches `ProviderLogin` against `POST /api/providers/accounts/login`.
  - Branch `ProviderLogin` callbacks for account-login mode: `onExit(true)` refreshes accounts and returns to `manage`/`choose` WITHOUT forcing default-model selection (`check(target)`) for standby additions/reconnects; `onRestart` retries `POST /api/providers/accounts/login` with the exact same parameters.
  - **Rename**, **Reconnect**, and **Remove** actions; removing an active personal account shows a confirmation dialog warning that the provider will be signed out on the desktop (no silent auto-switch; user can 1-click activate any remaining standby).
  - Clear bilingual (`en` / `fr`) feedback for `queued_for_boot` (*"Switched — applies next time desktop starts"*), `pending_drain` (*"Queued — switching once active chats finish"*), and `team_broker_active` (*"Personal OpenAI is paused while the Team OpenAI broker is active"*).
- **`apps/web/src/Dashboard.tsx:516` & `apps/web/src/SubscriptionUsage.tsx` (`DashboardSubscriptionSection`):**
  - Wire `useProviderAccounts()` + 1-click switch handler.
  - Render whenever `items.length > 0 || accounts.length > 0` so standby accounts with known weekly quotas stay visible and switchable even if the active account is `reauth_required` or has no snapshot.
- **`apps/web/src/Workspace.tsx:3630,3697` & `apps/web/src/SubscriptionUsage.tsx` (`SubscriptionUsagePill`):**
  - Wire `useProviderAccounts()` + 1-click switch handler.
  - Render whenever the active provider has usage data OR ≥2 accounts (or active `reauth_required` with healthy standbys). Show active account label in popover header plus a compact **Switch account** list with weekly remaining % and 1-click Switch.

---

## 7. Consented Plugin API (`Plugin API 1.7.0`)

Follows the host-controlled model of `docs/plugin-dashboard-actions.md`:

1. **Manifest, Schema & Consent Gate (`packages/plugin-kit`):**
   - Bump `PLUGIN_API_VERSION = "1.7.0"` (update pinned `1.6.0` tests in `packages/plugin-kit/src/manifest.test.ts:74`, `packages/plugin-kit/src/sdk.test.ts:89`, `apps/control/src/plugin-frame-bridge.test.ts:464`).
   - Add `permissions.providerAccounts?: ("read" | "switch")[]`:
     - Must be a non-empty unique subset of `["read", "switch"]`; declaring `"switch"` requires `"read"` as well (prevents blind account-ID probing).
     - Requires `compatibility.minApiVersion >= "1.7.0"`, a page server, and a `kind: "app"` tab.
   - Update `packages/plugin-kit/schema/open-bot.plugin.schema.json:7-12, 438-442`: add `{ "required": ["providerAccounts"] }` to top-level `if.properties.permissions.anyOf` and define `permissions.properties.providerAccounts` including the `"switch"`-requires-`"read"` constraint (`if: { contains: { const: "switch" } }, then: { contains: { const: "read" } }`) so `unknownManifestFields` and JSON Schema validation match `validatePluginManifest`.
   - Update **`needsMessageConsent(previous, next)`** (`packages/plugin-kit/src/manifest.ts:807-820`) so adding or expanding `permissions.providerAccounts` requires explicit user re-consent on install and auto-update.
   - Update permission summary text (`manifest.ts`) and dashboard install/update consent disclosure (`apps/web/src/plugin-catalog.tsx:154, 1447`, `apps/web/src/plugin-ui.tsx:160`).
2. **Frame SDK & Dual-Mode Transport (`packages/plugin-kit/src/sdk.ts`, `apps/control/src/plugin-frame-bridge.ts`, `apps/web/src/dashboard-frame.ts`, `apps/web/src/desktop/frame-transport.ts`, `apps/web/src/desktop/use-desktop-frame.ts`, `apps/web/src/plugin-tabs.tsx`, `apps/web/src/dashboard-host.tsx`):**
   - `window.openbot.accounts`:
     - `openbot.supports("accounts.list")` → `openbot.accounts.list({ provider? })`: returns `{ accounts: PluginProviderAccount[] }` containing ONLY `{ accountId, label, provider, active, weeklyRemainingPct, shortWindowRemainingPct, resetAt, weeklyResetAt, shortWindowResetAt, status, observedAt, stale }` (personal scope only, NO `accountHint`, NO email, NO tokens).
     - `openbot.supports("accounts.requestSwitch")` → `openbot.accounts.requestSwitch({ provider, accountId })`: frame-only interactive request! Host displays native confirmation dialog naming plugin, provider, current active label, target account label + remaining weekly %, and drain/restart note. Returns only `{ status: "completed" | "pending_drain" | "queued_for_boot" | "denied" | "busy" | "unavailable", provider, accountId }`.
   - **Host-boundary hardening (Classic & Desktop Mode):**
     - Replies flow shell → frame using the standard `{ source: "open-bot-shell", id, ok, value/error }` envelope (`sendToFrame` in Desktop Mode; per-call `MessageChannel` in Classic Mode).
     - Mirror `dashboard-action` in Desktop Mode: keep `ob-accounts-request` **out** of the `quiet` regex in `apps/web/src/desktop/use-desktop-frame.ts:19` (so `:138` automatically blocks hidden/unfocused windows via `shown && interactive && !document.hidden`), bypass generic `endpoint.pending` in `apps/web/src/desktop/frame-transport.ts:104-108`, and own exact closed-key validation, `seen` replay set, single-in-flight, and post-denial cooldown inside the accounts frame handler (`apps/web/src/dashboard-frame.ts` + `apps/web/src/dashboard-host.tsx`).
     - Advertise `accounts.list` / `accounts.requestSwitch` in `apps/web/src/plugin-tabs.tsx:1695-1740` (`ob-capabilities`) ONLY to non-embedded, non-passive active frames with matching grants.
     - Block `requestSwitch` when `document.hidden`, `tourActive`, `uiController.snapshot().held`, or another modal/review is open (`overlayDepth()`, `soleReview`). Enforce per-plugin rate limits (≤10/min switch, ≤30/min list) and return generic `"unavailable"` on invalid target pre-consent.
3. **Single-Use Approval Binding (`apps/control/src/dashboard-approval.ts`):**
   - Add `accountSwitchApproval` with SHA-256 fingerprint over `(uid, user.role, teamMode(db), pluginId, installId, frameRevision, provider, accountId, targetAccount.revision, targetAccount.active)`.
   - Verify `!user.disabled`, `!user.mustChangePassword`, `!teamWriteLocked(db, user.role)`, and `scope === "personal"` at BOTH mint and consume. Atomic single-use delete-before-execute; bounded maps (64/user, 4096 global).
4. **Page-Server Read Helper (`packages/plugin-server/`):**
   - Add `packages/plugin-server/src/accounts.ts` mirroring `ai.ts` (empty-token preflight rejection, `redirect: "error"`, `AbortSignal`), calling `GET /api/plugins/provider-accounts` with `x-open-bot-page-token`.
   - Wire into `packages/plugin-server/src/server.ts:520-645`: `PluginRuntime` receives `tokens.pageToken`, while `buildContext` overrides per-request `ctx.accounts` with **`isOwner ? tokens.pageToken : ""`** so public `/hooks/*` routes (`auth: "none"` / `"page"`) fail preflight cleanly and cannot expose the owner's AI accounts.
   - Export from `packages/plugin-server/src/index.ts`, inline `PluginProviderAccount` in `packages/plugin-server/dist/index.d.ts` (satisfying `images/opencode/Dockerfile:206`), and verify via `packages/plugin-server/src/types-parity.test.ts`.
5. **Marketplace Review, Listing & Simulator:**
   - `apps/marketplace/src/lib/review-static.ts:735-746, 805-822`: add `"providerAccounts"` to BOTH `assessPluginRisk` AND `hasAlwaysMediumSurface` (preventing diff-review downgrade to `low`), plus static signals flagging direct plugin reads of `~/.codex/auth.json`, `~/.claude/.credentials.json`, `~/.claude.json` (`.oauthAccount`), `~/.local/share/opencode/auth.json`, `antigravity-oauth-token`, `active-accounts.json`, `/tmp/ob-oauth-login-`, or `/v1/sessions/fence`.
   - `apps/marketplace/src/lib/security.ts:508`: reviewer guidance for `permissions.providerAccounts`.
   - `apps/marketplace/src/pages/plugins/[id].tsx:1161` + `plugin-listing.test.ts`: `CapabilitiesPanel` disclosure.
   - `scripts/plugin-dev.ts`, `scripts/plugin-dev-shell.ts`, `scripts/ob-plugin.sh`, and `images/opencode/seed/skills/plugin-creator/`: simulator mock accounts + default-deny toggle + creator docs.

---

## 8. Complete File Change Matrix

| Layer | Files |
| --- | --- |
| **DB** | `packages/db/drizzle/0060_provider_oauth_accounts.sql`, `packages/db/drizzle/meta/0060_snapshot.json`, `packages/db/drizzle/meta/_journal.json`, `packages/db/src/schema.ts`, `packages/db/src/index.ts`, `packages/db/src/provider-accounts.test.ts` |
| **Vault & Provider Accounts** | `apps/control/src/protected-vault.ts`, `apps/control/src/provider-accounts/types.ts`, `apps/control/src/provider-accounts/adapters.ts`, `apps/control/src/provider-accounts/service.ts`, `apps/control/src/provider-accounts.test.ts` |
| **Control Plane** | `apps/control/src/index.ts`, `apps/control/src/admin.ts`, `apps/control/src/subscription-usage.ts`, `apps/control/src/openai-oauth-broker.ts`, `apps/control/src/team-apply.ts`, `apps/control/src/viking-shared.ts`, `apps/control/src/reset.ts`, `apps/control/src/docker.ts`, `apps/control/src/server.ts`, `apps/control/src/dashboard-approval.ts`, `apps/control/src/plugin-frame-bridge.ts`, `apps/control/src/plugin-frame-bridge.test.ts` |
| **Desktop Image & CLI Bridge** | `scripts/opencode-auth.sh`, `images/opencode/apply-provider-oauth.sh`, `images/opencode/agy.sh`, `images/opencode/entrypoint.sh`, `images/opencode/Dockerfile`, `apps/control/src/cli-bridge/server.ts`, `apps/control/src/cli-bridge/subscription-usage.ts`, `apps/control/src/cli-bridge/harness.ts`, `apps/control/src/cli-bridge/apply-config.ts` |
| **Dashboard UI** | `apps/web/src/api.ts`, `apps/web/src/subscription-usage.ts`, `apps/web/src/SubscriptionUsage.tsx`, `apps/web/src/Providers.tsx`, `apps/web/src/Dashboard.tsx`, `apps/web/src/Workspace.tsx`, `apps/web/src/provider-form.css`, `apps/web/src/subscription-usage.css`, `apps/web/src/dashboard-frame.ts`, `apps/web/src/dashboard-host.tsx`, `apps/web/src/desktop/frame-transport.ts`, `apps/web/src/desktop/use-desktop-frame.ts`, `apps/web/src/plugin-tabs.tsx`, `apps/web/src/plugin-catalog.tsx`, `apps/web/src/plugin-ui.tsx`, `apps/web/src/providers-accounts.render.test.tsx`, `apps/web/src/subscription-usage.render.test.tsx` |
| **Plugin Kit, Plugin Server, Marketplace & CLI** | `packages/plugin-kit/src/manifest.ts`, `packages/plugin-kit/src/sdk.ts`, `packages/plugin-kit/schema/open-bot.plugin.schema.json`, `packages/plugin-kit/src/manifest.test.ts`, `packages/plugin-kit/src/sdk.test.ts`, `packages/plugin-server/src/accounts.ts`, `packages/plugin-server/src/server.ts`, `packages/plugin-server/src/index.ts`, `packages/plugin-server/dist/index.d.ts`, `packages/plugin-server/src/types-parity.test.ts`, `apps/marketplace/src/lib/review-static.ts`, `apps/marketplace/src/lib/security.ts`, `apps/marketplace/src/pages/plugins/[id].tsx`, `apps/marketplace/src/lib/plugin-listing.test.ts`, `scripts/plugin-dev.ts`, `scripts/plugin-dev-shell.ts`, `scripts/ob-plugin.sh` |

---

## 9. Verification & Rollout

- **Unit & Integration Suites (run separately under Bun + `bun run typecheck`):**
  - DB: `packages/db/src/provider-accounts.test.ts`, `packages/db/src/worker-integration.test.ts` (verifies `0060_snapshot.json` & journal chain).
  - Control: `apps/control/src/protected-vault.test.ts` (4-element AAD, namespace isolation, `clear(userId)` removes both raw + `"user:" + userId` without touching `scope:team`, corruption handling), `apps/control/src/provider-accounts.test.ts` (all 4 adapters, single-flight refresh lock + `forceAfterAccess`, save-before-swap identity check, non-blocking `pending_drain` + superseding switch + delete/resetDesktop cancel, `queued_for_boot` + boot reconciliation + restart flag, legacy adoption + no resurrection on logout/delete, eager team broker vault migration + 0↔1 fan-out + `cleanupBroker` personal restoration + `team_broker_active` guard + non-admin masking, CSRF + cookie-only + `mustChangePassword` + shared `port_1455` + `replaceAccountId` ownership/conflict + label sanitization), `apps/control/src/subscription-usage.test.ts`, `apps/control/src/openai-oauth-broker.test.ts`, `apps/control/src/cli-bridge/server.test.ts` (`inFlightByProvider` covering `runOnce` + fence + spawn-time attribution).
  - Plugin & Marketplace: `packages/plugin-kit/src/{manifest,sdk,docs}.test.ts`, `packages/plugin-server/src/*.test.ts` (including `types-parity.test.ts`), `apps/control/src/{dashboard-approval,plugin-frame-bridge}.test.ts`, `apps/marketplace/src/lib/{review-static,plugin-listing}.test.ts`, `scripts/plugin-dev-shell.test.ts`.
  - Web UI: `apps/web/src/providers-accounts.render.test.tsx`, `apps/web/src/subscription-usage.render.test.tsx`, `apps/web/src/dashboard-host.render.test.tsx`.
- **Rollout:** Ship marketplace readers & reviewer (`apps/marketplace`) first, then control, DB (migration `0060`), web, `plugin-kit`, `plugin-server`, CLI, schema, and rebuilt desktop image (`bun run images && bun run update`) together. Migration `0060` is purely additive and safe to retain on rollback.
