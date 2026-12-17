import type { Db, InstalledPlugin } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import { HttpError } from "./http-error"
import { keyVaultSpecById } from "./key-vault"

export const STRUCTURED_VAULT_FORMAT = "open-bot-vault-bindings-v1"
export const MAX_STRUCTURED_VAULT_BYTES = 64 * 1024
export const MAX_STRUCTURED_BINDINGS = 64
export const MAX_VAULT_SECRET_LENGTH = 4096

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const BINDING_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,63}$/
const FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/
const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "id",
  "label",
  "destination",
  "permissions",
  "createdAt",
  "secretField",
])

export type StructuredVaultBinding = {
  id: string
  label?: string
  destination: string
  permissions: string[]
  secretField: string
  createdAt: number
  [key: string]: unknown
}

export type StructuredVaultEnvelope = {
  format: typeof STRUCTURED_VAULT_FORMAT
  version: 1
  bindings: Record<string, StructuredVaultBinding>
}

export type VaultCommitInput = {
  slug: string
  mode: "append-binding" | "set"
  secret: string
  destination: string
  permissions: string[]
  secretField: string
  accountId?: string
  baseUrl?: string
  binding?: {
    id: string
    label?: string
    fields: Record<string, string | number | boolean>
  }
}

export type VaultCommitReceipt = {
  ok: true
  slug: string
  mode: "append-binding" | "set"
  bindingId?: string
  bindingCount?: number
  destination: string
  permissions: string[]
  savedAt: number
  configSync?: string
}

export function isStructuredVaultValue(
  apiKey: string | null | undefined,
): boolean {
  if (!apiKey || !apiKey.trim().startsWith("{")) return false
  try {
    const parsed = JSON.parse(apiKey) as Partial<StructuredVaultEnvelope>
    return (
      Boolean(parsed) &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.format === STRUCTURED_VAULT_FORMAT &&
      parsed.version === 1 &&
      Boolean(parsed.bindings) &&
      typeof parsed.bindings === "object" &&
      !Array.isArray(parsed.bindings)
    )
  } catch {
    return false
  }
}

function cleanLine(value: unknown, maxLen: number, label: string): string {
  if (typeof value !== "string")
    throw new HttpError(400, `${label} must be a string`, "invalid_vault_request")
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen)
    throw new HttpError(
      400,
      `${label} must be 1..${maxLen} characters`,
      "invalid_vault_request",
    )
  if (/[\x00-\x1f\x7f]/.test(trimmed))
    throw new HttpError(
      400,
      `${label} contains control characters`,
      "invalid_vault_request",
    )
  return trimmed
}

export function parseVaultCommitRequest(raw: unknown): VaultCommitInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new HttpError(400, "Expected JSON object", "invalid_vault_request")
  const body = raw as Record<string, unknown>
  const slug = cleanLine(body.slug, 64, "slug")
  if (!SLUG_RE.test(slug))
    throw new HttpError(400, "Invalid vault slug", "invalid_vault_request")

  const mode =
    body.mode === undefined
      ? body.binding !== undefined
        ? "append-binding"
        : "set"
      : body.mode
  if (mode !== "append-binding" && mode !== "set")
    throw new HttpError(
      400,
      'mode must be "append-binding" or "set"',
      "invalid_vault_request",
    )

  if (typeof body.secret !== "string")
    throw new HttpError(400, "secret is required", "invalid_vault_request")
  const secret = body.secret.trim()
  if (
    !secret ||
    secret.length > MAX_VAULT_SECRET_LENGTH ||
    secret.includes("\0")
  )
    throw new HttpError(
      400,
      `secret must be 1..${MAX_VAULT_SECRET_LENGTH} characters without NUL bytes`,
      "invalid_vault_request",
    )

  const destination = cleanLine(body.destination, 512, "destination")
  if (
    !Array.isArray(body.permissions) ||
    body.permissions.length === 0 ||
    body.permissions.length > 16
  )
    throw new HttpError(
      400,
      "permissions must be a non-empty array of 1..16 strings",
      "invalid_vault_request",
    )
  const permissions = body.permissions.map((entry, idx) =>
    cleanLine(entry, 120, `permissions[${idx}]`),
  )

  const secretField =
    body.secretField === undefined
      ? "secret"
      : cleanLine(body.secretField, 32, "secretField")
  if (!FIELD_KEY_RE.test(secretField) || FORBIDDEN_KEYS.has(secretField))
    throw new HttpError(
      400,
      "Invalid secretField name",
      "invalid_vault_request",
    )

  if (mode === "set") {
    const accountId =
      body.accountId === undefined || body.accountId === ""
        ? undefined
        : cleanLine(body.accountId, 256, "accountId")
    const baseUrl =
      body.baseUrl === undefined || body.baseUrl === ""
        ? undefined
        : cleanLine(body.baseUrl, 512, "baseUrl")
    return {
      slug,
      mode,
      secret,
      destination,
      permissions,
      secretField,
      accountId,
      baseUrl,
    }
  }

  if (
    !body.binding ||
    typeof body.binding !== "object" ||
    Array.isArray(body.binding)
  )
    throw new HttpError(
      400,
      'binding object is required for mode "append-binding"',
      "invalid_vault_request",
    )
  const b = body.binding as Record<string, unknown>
  const id = cleanLine(b.id, 64, "binding.id")
  if (!BINDING_ID_RE.test(id) || FORBIDDEN_KEYS.has(id))
    throw new HttpError(400, "Invalid binding.id", "invalid_vault_request")
  const label =
    b.label === undefined || b.label === ""
      ? undefined
      : cleanLine(b.label, 120, "binding.label")
  const fields: Record<string, string | number | boolean> = {}
  if (b.fields !== undefined) {
    if (!b.fields || typeof b.fields !== "object" || Array.isArray(b.fields))
      throw new HttpError(
        400,
        "binding.fields must be an object",
        "invalid_vault_request",
      )
    const entries = Object.entries(b.fields as Record<string, unknown>)
    if (entries.length > 24)
      throw new HttpError(
        400,
        "binding.fields supports at most 24 fields",
        "invalid_vault_request",
      )
    for (const [k, v] of entries) {
      if (
        !FIELD_KEY_RE.test(k) ||
        FORBIDDEN_KEYS.has(k) ||
        k === secretField
      )
        throw new HttpError(
          400,
          `Invalid or reserved binding field "${k}"`,
          "invalid_vault_request",
        )
      if (typeof v === "string") {
        if (v.length > 512 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v))
          throw new HttpError(
            400,
            `Invalid string value for binding.fields.${k}`,
            "invalid_vault_request",
          )
        fields[k] = v
      } else if (typeof v === "number") {
        if (!Number.isFinite(v))
          throw new HttpError(
            400,
            `Invalid number value for binding.fields.${k}`,
            "invalid_vault_request",
          )
        fields[k] = v
      } else if (typeof v === "boolean") {
        fields[k] = v
      } else {
        throw new HttpError(
          400,
          `binding.fields.${k} must be a string, number, or boolean`,
          "invalid_vault_request",
        )
      }
    }
  }
  return {
    slug,
    mode,
    secret,
    destination,
    permissions,
    secretField,
    binding: { id, label, fields },
  }
}

// Atomically commits a secret into a plugin's declared `permissions.vaultCreate`
// slot inside SQLite BEGIN IMMEDIATE. Appending a binding strictly preserves
// all sibling entries and refuses duplicate IDs or non-structured collisions.
// Never returns any secret bytes in the receipt (#376).
export function commitPluginVaultAtomic(
  db: Db,
  userId: string,
  pluginId: string,
  input: VaultCommitInput,
): { row: InstalledPlugin; receipt: VaultCommitReceipt } {
  return db.atomic(() => {
    const row = db.installedPlugin(userId, pluginId)
    if (!row || !row.enabled)
      throw new HttpError(
        404,
        "Installed, enabled plugin required",
        "plugin_not_found",
      )
    const manifest = row.manifest as PluginManifest
    const creatable = manifest.permissions?.vaultCreate ?? []
    if (keyVaultSpecById(input.slug))
      throw new HttpError(
        400,
        `${input.slug} is a shared provider key — manage it on the Config page Keys tab`,
        "shared_vault_slug",
      )
    if (!creatable.includes(input.slug))
      throw new HttpError(
        403,
        `slug "${input.slug}" is not declared in this plugin's permissions.vaultCreate`,
        "undeclared_vault_slug",
      )

    const current = db.getUserKey(userId, input.slug)
    const savedAt = Date.now()

    if (input.mode === "append-binding") {
      const binding = input.binding!
      let existingBindings: Record<string, StructuredVaultBinding> = {}
      const rawExisting = current?.apiKey?.trim() ?? ""
      if (rawExisting) {
        if (!isStructuredVaultValue(rawExisting))
          throw new HttpError(
            409,
            `Vault slot "${input.slug}" already contains a flat secret; refusing to overwrite`,
            "vault_format_conflict",
          )
        const parsed = JSON.parse(rawExisting) as StructuredVaultEnvelope
        existingBindings = { ...parsed.bindings }
      }
      if (Object.hasOwn(existingBindings, binding.id))
        throw new HttpError(
          409,
          `Binding "${binding.id}" already exists in vault slot "${input.slug}"; refusing to overwrite sibling entry`,
          "binding_exists",
        )
      if (Object.keys(existingBindings).length >= MAX_STRUCTURED_BINDINGS)
        throw new HttpError(
          409,
          `Vault slot "${input.slug}" reached the maximum of ${MAX_STRUCTURED_BINDINGS} bindings`,
          "binding_limit",
        )
      const entry: StructuredVaultBinding = {
        ...binding.fields,
        id: binding.id,
        ...(binding.label ? { label: binding.label } : {}),
        destination: input.destination,
        permissions: [...input.permissions],
        secretField: input.secretField,
        [input.secretField]: input.secret,
        createdAt: savedAt,
      }
      const nextEnvelope: StructuredVaultEnvelope = {
        format: STRUCTURED_VAULT_FORMAT,
        version: 1,
        bindings: {
          ...existingBindings,
          [binding.id]: entry,
        },
      }
      const serialized = JSON.stringify(nextEnvelope)
      if (Buffer.byteLength(serialized, "utf8") > MAX_STRUCTURED_VAULT_BYTES)
        throw new HttpError(
          400,
          `Structured vault slot exceeds ${MAX_STRUCTURED_VAULT_BYTES} bytes`,
          "vault_size_limit",
        )
      db.setUserKey(userId, input.slug, {
        apiKey: serialized,
        accountId: current?.accountId ?? "",
        gatewayId: "",
        gatewayToken: "",
        gatewaySlug: "",
        baseUrl: current?.baseUrl ?? "",
      })
      return {
        row,
        receipt: {
          ok: true as const,
          slug: input.slug,
          mode: "append-binding" as const,
          bindingId: binding.id,
          bindingCount: Object.keys(nextEnvelope.bindings).length,
          destination: input.destination,
          permissions: [...input.permissions],
          savedAt,
        },
      }
    }

    if (isStructuredVaultValue(current?.apiKey))
      throw new HttpError(
        409,
        `Vault slot "${input.slug}" holds structured bindings; append a binding instead of overwriting`,
        "vault_format_conflict",
      )
    db.setUserKey(userId, input.slug, {
      apiKey: input.secret,
      accountId: input.accountId ?? current?.accountId ?? "",
      gatewayId: "",
      gatewayToken: "",
      gatewaySlug: "",
      baseUrl: input.baseUrl ?? current?.baseUrl ?? "",
    })
    return {
      row,
      receipt: {
        ok: true as const,
        slug: input.slug,
        mode: "set" as const,
        destination: input.destination,
        permissions: [...input.permissions],
        savedAt,
      },
    }
  })
}
