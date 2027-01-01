// The real plugin-side half of the ob-secret request flow: resolves a
// plugin.store target against the installed manifest and, on approval, writes
// the user-typed value into the plugin's vault slug or secret-typed setting —
// the same post-write treatment (config sync, page restart) the dashboard
// routes apply. Lives apart from plugins.ts so the request flow stays
// dependency-free in tests.
import type { Db, User } from "@open-bot/db"
import {
  configIsSecret,
  type PluginManifest,
  validateConfigValue,
} from "@open-bot/plugin-kit"
import { managedPlugin } from "./pack-plugin-state"
import { packHold } from "./pack-state"
import { writerVersion } from "./plugin-configuration-version"
import { keyVaultSpecById } from "./key-vault"
import { type PageHub, schedulePluginPageRestart } from "./plugin-pages"
import { dispatchPluginLifecycle } from "./plugin-hooks"
import { isStructuredVaultValue } from "./plugin-vault-store"
import { reapplyPluginConfig } from "./plugins-apply"
import type { PluginSecretTarget, Result } from "./secret-requests"

function fingerprint(value: { updatedAt: number } | null | undefined) {
  return `${value ? "set" : "empty"}:${value?.updatedAt ?? 0}`
}

function secretTarget(
  db: Db,
  user: User,
  pluginId: string,
  kind: "vault" | "config",
  key: string,
): PluginSecretTarget | null {
  const row = db.installedPlugin(user.id, pluginId)
  if (!row || !row.enabled) return null
  const manifest = row.manifest as PluginManifest
  const installation = `${row.id}:${row.frameRevision}`
  if (kind === "vault") {
    // Agent-authored requests fill only the plugin's own vaultCreate slugs —
    // vaultRead slugs are the user's own keys, and shared provider slugs stay
    // on the Keys tab, exactly like the vault route.
    if (!(manifest.permissions?.vaultCreate ?? []).includes(key)) return null
    if (keyVaultSpecById(key) || manifest.configuration?.bindings?.includes(key)) return null
    const saved = db.getUserKey(user.id, key)
    return {
      pluginId,
      pluginName: manifest.name,
      installation,
      kind,
      key,
      revision: manifest.configuration ? writerVersion(db,user.id,pluginId,key) : fingerprint(saved),
      // Installation provisions empty rows. Never direct a new credential
      // to an existing binding with account or destination overrides.
      browserEligible:
        !saved ||
        !(
          saved.apiKey ||
          saved.accountId ||
          saved.baseUrl ||
          saved.gatewayId ||
          saved.gatewayToken ||
          saved.gatewaySlug
        ),
    }
  }
  const config = (manifest.configs ?? []).find((entry) => entry.key === key)
  if (!config || !configIsSecret(config)) return null
  if (packHold(db,user.id,pluginId)==="held" && managedPlugin(db,user.id,pluginId)?.settings?.[key]?.mode==="enforced") return null
  const saved = db.pluginSettings(user.id, pluginId).find((s) => s.key === key)
  return {
    pluginId,
    pluginName: manifest.name,
    installation,
    kind,
    key,
    revision: manifest.configuration ? writerVersion(db,user.id,pluginId) : fingerprint(saved),
    browserEligible: !saved?.value,
  }
}

export function pluginSecretsFor(
  db: Db,
  user: User,
  hub?: PageHub,
): {
  target(
    owner: string,
    pluginId: string,
    kind: "vault" | "config",
    key: string,
  ): PluginSecretTarget | null
  apply(
    owner: string,
    target: PluginSecretTarget,
    token: string,
    meta: { account?: string; baseUrl?: string },
  ): Promise<{ result: Result; note?: string }>
} {
  return {
    target: (owner, pluginId, kind, key) =>
      owner === user.id ? secretTarget(db, user, pluginId, kind, key) : null,
    apply: async (owner, target, token, meta) => {
      if (owner !== user.id) return { result: "refused" }
      const current = secretTarget(
        db,
        user,
        target.pluginId,
        target.kind,
        target.key,
      )
      if (!current)
        return {
          result: "refused",
          note: "the plugin or its key is no longer available — check it is installed and enabled",
        }
      if (
        current.installation !== target.installation ||
        current.revision !== target.revision
      )
        return {
          result: "refused",
          note: "the stored value changed since the request was filed — file a new request",
        }
      const row = db.installedPlugin(user.id, target.pluginId)
      if (!row) return { result: "refused" }
      let changed = false
      if (target.kind === "vault") {
        const saved = db.getUserKey(user.id, target.key)
        if (isStructuredVaultValue(saved?.apiKey))
          return {
            result: "refused",
            note: "vault slot holds structured bindings — append a binding through the plugin dashboard's native vault dialog",
          }
        changed = saved?.apiKey !== token || (meta.account !== undefined && saved?.accountId !== meta.account)
        if(!changed && (meta.baseUrl===undefined || meta.baseUrl===saved?.baseUrl))return {result:"accepted"}
        db.setUserKey(user.id, target.key, {
          apiKey: token,
          accountId: meta.account ?? saved?.accountId ?? "",
          gatewayId: "",
          gatewayToken: "",
          gatewaySlug: "",
          baseUrl: meta.baseUrl ?? saved?.baseUrl ?? "",
        })
      } else {
        const manifest = row.manifest as PluginManifest
        const config = (manifest.configs ?? []).find(
          (entry) => entry.key === target.key,
        )
        if (!config) return { result: "refused" }
        const check = validateConfigValue(config, token)
        if (!check.ok)
          return {
            result: "refused",
            note: "the value does not fit the setting",
          }
        changed = db.pluginSettings(user.id, target.pluginId).find(s => s.key === target.key)?.value !== check.value
        if(!changed)return {result:"accepted"}
        db.setPluginSetting(user.id, target.pluginId, target.key, check.value)
      }
      let note: string | undefined
      try {
        await reapplyPluginConfig(db, user, row)
      } catch (error) {
        // The value is already saved; the sync marked itself pending either
        // way. Surface the deferral in the receipt, never fail the approval.
        note =
          error instanceof Error && error.message.includes("deferred")
            ? "Config sync deferred — the desktop is asleep; the file syncs when it starts."
            : "Config sync pending; the file syncs when the desktop next comes up."
      }
      if (changed) void dispatchPluginLifecycle(db, user.id, "plugin.configChanged", target.pluginId)
      if ((row.manifest as PluginManifest).dashboard?.pages)
        schedulePluginPageRestart(db, user.id, row, hub)
      return { result: "accepted", note }
    },
  }
}
