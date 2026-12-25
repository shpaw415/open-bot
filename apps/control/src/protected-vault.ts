import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { dataDir } from "./env"

export const slots = [
  {
    provider: "github",
    label: "GitHub token",
    target: "api/github/GITHUB_TOKEN",
  },
  {
    provider: "cloudflare",
    label: "Cloudflare API token",
    target: "api/cloudflare/CLOUDFLARE_API_TOKEN",
  },
] as const
export type Binding = {
  automation?: {
    parameters: string[]
    fields: string[]
    maxUses?: number
    untilRevoked?: boolean
  }
  endpoints?: string[]
  authHeader?: string
  destination: string
  method: "GET" | "POST"
  expiresAt: number
}
export type Slot =
  | (typeof slots)[number]
  | { provider: "application"; target: string; label: string; binding: Binding }
type Entry = {
  uses?: number
  history?: { at: number; endpoint: string }[]
  token: string
  linked: boolean
  revision: string
  binding?: Binding
}

export function canonicalTarget(value: unknown) {
  return typeof value === "string"
    ? value.replace(/^quick-tool\/(?=[^/]+\/)/, "api/")
    : value
}

// v1 filenames and AES-GCM authenticated data must keep their original IDs.
function storageId(target: string) {
  return target.replace(/^api\//, "quick-tool/")
}

export function applicationTarget(value: unknown) {
  const target = canonicalTarget(value)
  if (typeof target !== "string") return null
  const match =
    /^api\/([a-z][a-z0-9_-]{0,62})\/([A-Za-z][A-Za-z0-9_-]{0,63})$/.exec(target)
  if (
    !match ||
    slots.some(
      (s) =>
        s.provider === match[1] ||
        s.target.endsWith(`/${match[2]?.toUpperCase()}`),
    )
  )
    return null
  return {
    target,
    label: `API: ${match[1]} / ${match[2]}`,
    provider: "application" as const,
  }
}
type StorageSlot =
  | Pick<Slot, "provider" | "target">
  | { provider: "website"; target: string }

function websiteSlot(origin: string) {
  return { provider: "website" as const, target: "website/" + origin }
}
function filename(slot: StorageSlot) {
  if (slot.provider === "website")
    return "web." + Buffer.from(slot.target.slice(8)).toString("base64url")
  return slot.provider === "application"
    ? `app.${Buffer.from(storageId(slot.target)).toString("base64url")}`
    : slot.provider
}

export type OauthProviderId = "openai" | "codex" | "claude-code" | "antigravity"
export type OauthAccountScope = "personal" | "team"

export type ProviderOauthVaultRecord = {
  format: "provider-oauth-v1"
  provider: OauthProviderId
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
  files: Record<string, string>
  claudeOauthAccount?: Record<string, unknown>
  openaiEntry?: {
    type: "oauth"
    refresh: string
    access: string
    expires: number
    accountId?: string
  }
  updatedAt: number
}

const OAUTH_PROVIDERS = new Set<string>([
  "openai",
  "codex",
  "claude-code",
  "antigravity",
])
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function oauthOwnerKey(scope: OauthAccountScope, userId: string): string {
  if (scope === "team") return "scope:team"
  if (scope !== "personal") throw new Error("invalid oauth scope")
  if (!userId || !userId.trim()) throw new Error("invalid oauth owner")
  return `user:${userId}`
}

function assertOauthKey(provider: string, accountId: string): void {
  if (!OAUTH_PROVIDERS.has(provider)) throw new Error("invalid oauth provider")
  if (!UUID_RE.test(accountId)) throw new Error("invalid oauth accountId")
}

function oauthFilename(provider: OauthProviderId, accountId: string): string {
  return `oauth.${Buffer.from(`${provider}:${accountId}`).toString("base64url")}`
}

// One encrypted record per owner and provider. The authenticated payload also
// covers link state; replacing or revoking invalidates outstanding approvals.
export class ProtectedVault {
  constructor(
    private root = join(dataDir, "protected-v1"),
    private keys = process.env.OPEN_BOT_VAULT_DIR ??
      join(dataDir, "private-keys"),
  ) {}
  private dir(owner: string) {
    return join(this.root, createHash("sha256").update(owner).digest("hex"))
  }
  clear(owner?: string) {
    if (!owner) {
      rmSync(this.root, { recursive: true, force: true })
      return
    }
    rmSync(this.dir(owner), { recursive: true, force: true })
    rmSync(this.dir(`user:${owner}`), { recursive: true, force: true })
  }
  private key(create = false) {
    const path = join(this.keys, "protected-v1.key")
    if (create && !existsSync(path)) {
      mkdirSync(this.keys, { recursive: true, mode: 0o700 })
      writeFileSync(path, randomBytes(32), { flag: "wx", mode: 0o600 })
    }
    return readFileSync(path)
  }
  private read(owner: string, slot: StorageSlot): Entry | null {
    const file = join(this.dir(owner), filename(slot))
    if (!existsSync(file)) return null
    const bytes = readFileSync(file)
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key(),
      bytes.subarray(0, 12),
    )
    cipher.setAAD(Buffer.from(JSON.stringify([owner, storageId(slot.target)])))
    cipher.setAuthTag(bytes.subarray(12, 28))
    return JSON.parse(
      Buffer.concat([
        cipher.update(bytes.subarray(28)),
        cipher.final(),
      ]).toString(),
    )
  }
  // Isolated namespace: website passwords cannot be claimed as API keys,
  // linked to automation or enumerated via the desktop bearer.
  website(
    owner: string,
    origin: string,
  ): { username: string; password: string; revision: string } | null {
    const entry = this.read(owner, websiteSlot(origin))
    if (!entry) return null
    const { username, password } = JSON.parse(entry.token)
    return { username, password, revision: entry.revision }
  }
  // Check revocation without opening the encrypted record in the manual viewer.
  websiteStamp(owner: string, origin: string) {
    const file = join(this.dir(owner), filename(websiteSlot(origin)))
    return existsSync(file)
      ? createHash("sha256").update(readFileSync(file)).digest("hex")
      : null
  }
  websites(owner: string) {
    const dir = this.dir(owner)
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((f) => /^web\.[\w-]+$/.test(f))
      .map((f) => {
        const origin = Buffer.from(f.slice(4), "base64url").toString()
        return {
          origin,
          revision: this.read(owner, websiteSlot(origin))?.revision,
        }
      })
  }
  updateWebsite(
    owner: string,
    origin: string,
    expected: string | null,
    credentials: { username: string; password: string } | null,
  ) {
    const slot = websiteSlot(origin)
    if ((this.read(owner, slot)?.revision ?? null) !== expected) return false
    if (!credentials) {
      rmSync(join(this.dir(owner), filename(slot)), { force: true })
      return true
    }
    this.write(owner, slot, {
      token: JSON.stringify(credentials),
      linked: false,
      revision: crypto.randomUUID(),
    })
    return true
  }
  application(owner: string, target: unknown) {
    const app = applicationTarget(target)
    if (!app) return null
    const binding = this.read(owner, app)?.binding
    return binding ? { ...app, binding } : null
  }
  private files(owner: string) {
    const dir = this.dir(owner)
    return existsSync(dir)
      ? readdirSync(dir).filter((f) => /^app\.[\w-]+$/.test(f))
      : []
  }
  list(owner: string) {
    const all: Slot[] = [...slots]
    for (const file of this.files(owner)) {
      const app = this.application(
        owner,
        Buffer.from(file.slice(4), "base64url").toString(),
      )
      if (app) all.push(app)
    }
    return all.map((slot) => this.metadata(owner, slot))
  }
  metadata(owner: string, slot: Slot) {
    const row = this.read(owner, slot)
    const limit = row?.binding?.automation?.maxUses
    const exhausted = limit !== undefined && (row?.uses ?? 0) >= limit
    return {
      ...slot,
      uses: row?.uses,
      history: row?.history,
      linked:
        !!row?.linked &&
        !exhausted &&
        (!row.binding || row.binding.expiresAt > Date.now()),
      exhausted,
      revision: row?.revision ?? null,
    }
  }
  // Single control process: re-read after DNS and reserve synchronously before
  // sending. A lost response still spends the use. Policy revision stays stable
  // so a busy job cannot race the owner's revoke button into perpetual 409s.
  claim(owner: string, slot: Slot, revision: string, endpoint: string) {
    if (slot.provider !== "application") return null
    const row = this.read(owner, slot)
    const binding = row?.binding
    const grant = binding?.automation
    const at = Date.now()
    if (
      !row?.linked ||
      row.revision !== revision ||
      !binding ||
      !grant ||
      binding.expiresAt <= at ||
      !(
        binding.endpoints ?? [`${binding.method} ${binding.destination}`]
      ).includes(endpoint)
    )
      return null
    const uses = (row.uses ?? 0) + 1
    if (grant.maxUses && uses > grant.maxUses) return null
    if (grant.maxUses === 1) {
      rmSync(join(this.dir(owner), filename(slot)))
    } else {
      const history = [...(row.history ?? []), { at, endpoint }].slice(-20)
      this.write(owner, slot, { ...row, uses, history })
    }
    return row.token
  }
  apply(
    owner: string,
    slot: Slot,
    revision: string | null,
    mode: "store" | "link" | "revoke" | "delete" | "use",
    token?: string,
    linkOnSave = false,
  ) {
    const old = this.read(owner, slot)
    if ((old?.revision ?? null) !== revision) return null
    if (mode === "delete") {
      rmSync(join(this.dir(owner), filename(slot)), { force: true })
      return true
    }
    const binding = slot.provider === "application" ? slot.binding : undefined
    if (binding) {
      if (!old && this.files(owner).length >= 64) return null
      if (mode !== "revoke" && binding.expiresAt <= Date.now()) return null
      if (
        mode !== "store" &&
        JSON.stringify(binding) !== JSON.stringify(old?.binding)
      )
        return null
      if (binding.automation && mode !== "store" && mode !== "revoke")
        return null
    }
    if (mode === "use") return old?.linked ? old.token : null
    const value = mode === "store" ? token : old?.token
    if (!value) return null
    const linked =
      mode === "store" ? linkOnSave || !!old?.linked : mode === "link"
    this.write(owner, slot, {
      token: value,
      linked,
      revision: crypto.randomUUID(),
      binding,
      uses: mode === "store" ? undefined : old?.uses,
      history: mode === "store" ? undefined : old?.history,
    })
    return true
  }
  // Isolated multi-account OAuth namespace: 4-element AAD + disjoint `oauth.*`
  // filenames keep OAuth bundles unreachable from slots, apps, and websites.
  readOauthAccount(
    scope: OauthAccountScope,
    userId: string,
    provider: OauthProviderId,
    accountId: string,
  ): ProviderOauthVaultRecord | null {
    assertOauthKey(provider, accountId)
    const ownerKey = oauthOwnerKey(scope, userId)
    const file = join(this.dir(ownerKey), oauthFilename(provider, accountId))
    if (!existsSync(file)) return null
    const bytes = readFileSync(file)
    if (bytes.length < 29) throw new Error("corrupt oauth vault entry")
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key(),
      bytes.subarray(0, 12),
    )
    cipher.setAAD(
      Buffer.from(
        JSON.stringify([ownerKey, "provider-oauth", provider, accountId]),
      ),
    )
    cipher.setAuthTag(bytes.subarray(12, 28))
    const parsed = JSON.parse(
      Buffer.concat([
        cipher.update(bytes.subarray(28)),
        cipher.final(),
      ]).toString(),
    ) as ProviderOauthVaultRecord
    if (
      !parsed ||
      parsed.format !== "provider-oauth-v1" ||
      parsed.provider !== provider
    ) {
      throw new Error("invalid oauth vault payload")
    }
    return parsed
  }

  writeOauthAccount(
    scope: OauthAccountScope,
    userId: string,
    provider: OauthProviderId,
    accountId: string,
    record: ProviderOauthVaultRecord,
  ): void {
    assertOauthKey(provider, accountId)
    const ownerKey = oauthOwnerKey(scope, userId)
    const dir = this.dir(ownerKey)
    const file = join(dir, oauthFilename(provider, accountId))
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", this.key(true), iv)
    cipher.setAAD(
      Buffer.from(
        JSON.stringify([ownerKey, "provider-oauth", provider, accountId]),
      ),
    )
    const payload = Buffer.concat([
      cipher.update(JSON.stringify(record)),
      cipher.final(),
    ])
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = `${file}.${crypto.randomUUID()}`
    writeFileSync(temp, Buffer.concat([iv, cipher.getAuthTag(), payload]), {
      flag: "wx",
      mode: 0o600,
    })
    renameSync(temp, file)
  }

  deleteOauthAccount(
    scope: OauthAccountScope,
    userId: string,
    provider: OauthProviderId,
    accountId: string,
  ): void {
    assertOauthKey(provider, accountId)
    const ownerKey = oauthOwnerKey(scope, userId)
    rmSync(join(this.dir(ownerKey), oauthFilename(provider, accountId)), {
      force: true,
    })
  }

  listOauthAccountIds(
    scope: OauthAccountScope,
    userId: string,
  ): { provider: OauthProviderId; accountId: string }[] {
    const ownerKey = oauthOwnerKey(scope, userId)
    const dir = this.dir(ownerKey)
    if (!existsSync(dir)) return []
    const out: { provider: OauthProviderId; accountId: string }[] = []
    for (const f of readdirSync(dir)) {
      if (!/^oauth\.[\w-]+$/.test(f)) continue
      const decoded = Buffer.from(f.slice(6), "base64url").toString()
      const idx = decoded.indexOf(":")
      if (idx <= 0) continue
      const provider = decoded.slice(0, idx)
      const accountId = decoded.slice(idx + 1)
      if (OAUTH_PROVIDERS.has(provider) && UUID_RE.test(accountId)) {
        out.push({ provider: provider as OauthProviderId, accountId })
      }
    }
    return out
  }

  private write(owner: string, slot: StorageSlot, entry: Entry) {
    const dir = this.dir(owner),
      file = join(dir, filename(slot))
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key(true), iv)
    cipher.setAAD(Buffer.from(JSON.stringify([owner, storageId(slot.target)])))
    const payload = Buffer.concat([
      cipher.update(JSON.stringify(entry)),
      cipher.final(),
    ])
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = `${file}.${crypto.randomUUID()}`
    writeFileSync(temp, Buffer.concat([iv, cipher.getAuthTag(), payload]), {
      flag: "wx",
      mode: 0o600,
    })
    renameSync(temp, file)
  }
}
export const protectedVault = new ProtectedVault()
