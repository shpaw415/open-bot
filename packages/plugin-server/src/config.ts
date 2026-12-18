import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { PLUGIN_ID_PATTERN } from "@open-bot/plugin-kit"

export type PluginVaultEntry = {
  apiKey?: string
  secret?: string
  accountId?: string
  baseUrl?: string
  [key: string]: unknown
}

export type PluginConfigDocument<
  Settings extends Record<string, unknown> = Record<string, unknown>,
  Vault extends Record<string, PluginVaultEntry | undefined> = Record<
    string,
    PluginVaultEntry | undefined
  >,
> = {
  settings: Settings
  language: string
  vault: Vault
}

export interface PluginConfigStore {
  /** Always reads plugin-<id>.json fresh from disk; never caches secrets. */
  read<
    Settings extends Record<string, unknown> = Record<string, unknown>,
    Vault extends Record<string, PluginVaultEntry | undefined> = Record<
      string,
      PluginVaultEntry | undefined
    >,
  >(): PluginConfigDocument<Settings, Vault>
  /** Reads a single vault entry fresh from disk. */
  vault<T extends PluginVaultEntry = PluginVaultEntry>(
    slug: string,
  ): T | undefined
}

export type ConfigStoreOptions = {
  env: Record<string, string | undefined>
  configPath?: string
  dataDir?: string
}

function validatedPluginId(env: Record<string, string | undefined>): string {
  const id = env.OPEN_BOT_PLUGIN_ID?.trim() ?? ""
  if (!PLUGIN_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid or missing OPEN_BOT_PLUGIN_ID "${id}" (expected ${PLUGIN_ID_PATTERN.source})`,
    )
  }
  return id
}

function resolveHome(env: Record<string, string | undefined>): string {
  return env.HOME?.trim() || homedir()
}

export function resolveConfigPath(opts: ConfigStoreOptions): string {
  if (opts.configPath) return opts.configPath
  const id = validatedPluginId(opts.env)
  return join(resolveHome(opts.env), ".config", "open-bot", `plugin-${id}.json`)
}

export function resolveDataDir(
  opts: ConfigStoreOptions,
  ensureExists = false,
): string {
  const dir = opts.dataDir
    ? opts.dataDir
    : opts.env.DATA_DIR?.trim()
      ? opts.env.DATA_DIR.trim()
      : join(
          resolveHome(opts.env),
          ".open-bot",
          "pages-data",
          validatedPluginId(opts.env),
        )
  if (ensureExists && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  return dir
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function createConfigStore(opts: ConfigStoreOptions): PluginConfigStore {
  function read<
    Settings extends Record<string, unknown> = Record<string, unknown>,
    Vault extends Record<string, PluginVaultEntry | undefined> = Record<
      string,
      PluginVaultEntry | undefined
    >,
  >(): PluginConfigDocument<Settings, Vault> {
    const filePath = resolveConfigPath(opts)
    let raw: string
    try {
      raw = readFileSync(filePath, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          settings: {} as Settings,
          language: "en",
          vault: {} as Vault,
        }
      }
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return {
        settings: {} as Settings,
        language: "en",
        vault: {} as Vault,
      }
    }
    const obj = isRecord(parsed) ? parsed : {}
    return {
      settings: (isRecord(obj.settings) ? obj.settings : {}) as Settings,
      language:
        typeof obj.language === "string" && obj.language.trim()
          ? obj.language.trim()
          : "en",
      vault: (isRecord(obj.vault) ? obj.vault : {}) as Vault,
    }
  }

  return {
    read,
    vault<T extends PluginVaultEntry = PluginVaultEntry>(
      slug: string,
    ): T | undefined {
      const doc = read()
      const entry = Object.hasOwn(doc.vault, slug) ? doc.vault[slug] : undefined
      return isRecord(entry) ? (entry as T) : undefined
    },
  }
}

/** Best-effort extraction of vault strings (>= 8 chars) for error redaction. */
export function collectVaultSecrets(opts: ConfigStoreOptions): string[] {
  const out: string[] = []
  try {
    const doc = createConfigStore(opts).read()
    const walk = (value: unknown, depth: number) => {
      if (depth > 5) return
      if (typeof value === "string") {
        if (value.length >= 8) out.push(value)
        return
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item, depth + 1)
        return
      }
      if (isRecord(value)) {
        for (const item of Object.values(value)) walk(item, depth + 1)
      }
    }
    walk(doc.vault, 0)
  } catch {
    // Missing or invalid plugin id/config must never break error handling.
  }
  return out
}
