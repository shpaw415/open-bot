import { configIsSecret, validateConfigValue, type PluginManifest } from "@open-bot/plugin-kit"
import { keysTeamLocked } from "./api-keys"
import { keyVaultFieldError, keyVaultSpecById } from "./key-vault"
import { editAppearance } from "./plugin-appearance"
import {
  refuse,
  desktopCheck,
  toolStamp,
  type Snapshot,
  type SetupContext,
  checkpoint,
  fresh,
  requestCurrent,
  proofRevision,
  reply,
} from "./plugin-configuration-state"
import { continueDelivery, deliveries, installationOf, type Delivery } from "./plugin-delivery"
import { activationTarget, inferenceSettings, syncInference } from "./plugin-providers"
import { pluginsForVaultSlug } from "./plugins-apply"
import { dispatchPluginLifecycle } from "./plugin-hooks"
import { schedulePluginPageRestart } from "./plugin-pages"
import { pluginSecretsFor } from "./plugin-secret-store"
import { commitPluginVaultAtomic, parseVaultCommitRequest } from "./plugin-vault-store"

export function describeRequest(ctx: SetupContext, s: Snapshot, input: string) {
  const { db, user } = ctx
  const [kind, key, extra] = input.split("/")
  if (!key || extra !== undefined) refuse("unknown_input")
  if (kind === "check") {
    const c = s.checks.find((t) => t.id === key)
    if (c?.kind === "owner") return { kind: c.kind, outcome: c.outcome }
    if (c?.kind === "appearance") return { kind: c.kind, pack: c.pack }
    if (c?.kind === "provider") {
      const target = activationTarget(db, user, s.row.pluginId, c.provider)
      if (!target?.available) refuse("provider_operator_required")
      return { kind: c.kind, target, provider: c.provider }
    }
    refuse("unknown_check")
  }
  if (kind === "config") {
    const field = s.manifest.configs?.find((c) => c.key === key)
    const info = s.plan.fields.find((c) => c.key === key)
    if (!field || !configIsSecret(field) || !info || info.present || info.locked)
      refuse("unavailable_slot")
    return { kind: "secret" as const, key }
  }
  const slot = s.plan.keys.find((k) => k.slug === key)
  if (kind !== "vault" || !slot || slot.present) refuse("unavailable_slot")
  const saved = db.getUserKey(user.id, key)
  if (saved?.apiKey && (slot.binding || !keyVaultSpecById(key))) refuse("unavailable_slot")
  if (keysTeamLocked(db, key)) refuse("administrator_required")
  const spec = keyVaultSpecById(key)
  if (spec && slot.binding) refuse("shared_binding_forbidden")
  const consumers = db
    .installedPlugins(user.id)
    .filter((row) => {
      const p = (row.manifest as PluginManifest).permissions
      return p?.vaultRead?.includes(key) || p?.vaultCreate?.includes(key)
    })
    .map((r) => r.pluginId)
  return {
    kind: slot.binding ? ("binding" as const) : ("vault" as const),
    key,
    consumers,
    shared: !!spec,
    needsSecret: !saved?.apiKey,
    usedBy: spec?.usedBy,
    fields: spec?.fields.filter((f) => f.id !== "apiKey" && !saved?.[f.id]),
  }
}

function checked(ctx: SetupContext, run: Delivery) {
  const s = fresh(ctx, run)
  const request = run.request
  if (!request || !requestCurrent(s, request)) refuse("request_expired_or_changed")
  return s
}

export async function answerRequest(
  ctx: SetupContext,
  session: unknown,
  body: Record<string, unknown> | null,
) {
  const { db, user, hub } = ctx
  const active = deliveries(db, user.id).filter(
    (r) => r.session === session && r.until > Date.now() && r.state !== "ready",
  )
  if (!body) {
    const progress = []
    let card
    for (const run of active) {
      const row = db.installedPlugin(user.id, run.plugin)
      if (!row || installationOf(row) !== run.installation) continue
      const req = run.request
      if (!card && req && run.state === "pending") {
        try {
          const s = fresh(ctx, run)
          if (!requestCurrent(s, req)) refuse("stale_request")
          const spec = describeRequest(ctx, s, req.input)
          card = {
            ...spec,
            replaceKey: spec.kind === "provider" && run.outcome?.result === "provider_test_failed",
            run: run.id,
            id: req.id,
            expires: req.expires,
            plugin: run.plugin,
            input: req.input,
          }
        } catch {
          // Invalidating one card cannot hide another plugin's pending decision.
          if (!ctx.current()) refuse("unauthorized", 403)
          delete run.request
          run.outcome = { id: req.id, result: "expired_or_changed" }
          checkpoint(ctx, run, "paused", "request_expired_or_changed")
        }
      }
      progress.push({
        plugin: run.plugin,
        state: run.attention ?? run.state,
        code: run.code,
        failures: run.failures,
      })
    }
    return reply({ card: card ?? null, progress })
  }
  const run = active.find((r) => r.id === body.run)
  const request = run?.request
  if (
    !run ||
    !request ||
    run.state !== "pending" ||
    body.id !== request.id ||
    typeof body.approve !== "boolean"
  )
    refuse("stale_request")
  if (!(await ctx.live(run.session))) refuse("invalid_session", 403)
  const s = fresh(ctx, run)
  if (!requestCurrent(s, request)) {
    delete run.request
    run.outcome = { id: request.id, result: "expired_or_changed" }
    checkpoint(ctx, run, "paused", "request_expired_or_changed")
    refuse("stale_request")
  }
  if (!body.approve) {
    delete run.request
    run.outcome = { id: request.id, result: "declined" }
    checkpoint(ctx, run, "paused", "owner_declined")
    return reply({ state: "paused" })
  }
  const input = request.input
  const card = describeRequest(ctx, s, input)
  if (request.tool) {
    const current = toolStamp(s, (await (ctx.desktop ?? desktopCheck)(s, "inspect")).revision)
    checked(ctx, run)
    if (current !== request.tool) {
      delete run.request
      run.outcome = { id: request.id, result: "stale_tool_revision" }
      checkpoint(ctx, run, "paused", "stale_tool_revision")
      refuse("stale_tool_revision")
    }
  }
  checked(ctx, run)
  const secret = typeof body.secret === "string" ? body.secret.trim() : ""
  if (
    (card.kind === "secret" ||
      ((card.kind === "vault" || card.kind === "binding") && card.needsSecret)) &&
    (!secret || secret.length > 4096 || secret.includes("\0"))
  )
    refuse("invalid_secret", 400)
  const stillCurrent = () => {
    try {
      checked(ctx, run)
      return true
    } catch {
      return false
    }
  }
  const claim = () => {
    checked(ctx, run)
    checkpoint(ctx, run, "uncertain", "check_receipt")
  }
  if (card.kind === "provider") {
    const target = card.target
    const stopped = (code: string): never => {
      delete run.request
      run.outcome = { id: request.id, result: code }
      checkpoint(ctx, run, "blocked", code)
      return refuse(code)
    }
    const invoke = async (action: string) => {
      const ok = () => {
        try {
          fresh(ctx, run)
          return (
            request.expires > Date.now() &&
            !!activationTarget(db, user, run.plugin, card.provider)?.available
          )
        } catch {
          return false
        }
      }
      const req = new Request("https://internal/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json", "x-open-bot-provider": "1" },
        body: JSON.stringify({
          action,
          id: target.id,
          baseUrl: target.baseUrl,
          key: secret,
          state: body.state,
        }),
      })
      return inferenceSettings(
        req,
        db,
        user,
        hub,
        ctx.providerRequest,
        ctx.providerSync,
        ctx.sessionHash,
        action === "test" || action === "discover" ? ok : stillCurrent,
      )
    }
    if (target.oauth && !target.active && body.state === undefined) {
      const start = await invoke("oauth-start")
      if (!start.ok || !stillCurrent()) refuse("login_unavailable")
      const { url, state, code } = await start.json()
      return reply({ login: { url, state, code } })
    }
    if (!target.active && !target.oauth && target.needsKey && !secret) refuse("invalid_secret", 400)
    claim()
    const complete = async (action: string, code: string) => {
      const result = await invoke(action)
      if (!result.ok) stopped(code)
      const status = await result.json()
      if (status.syncPending) stopped("provider_sync_pending")
    }
    if (
      !target.active ||
      (!target.oauth && target.needsKey && secret && run.outcome?.result === "provider_test_failed")
    ) {
      await complete(target.oauth ? "oauth-finish" : "authorize", "authorization_unconfirmed")
    } else {
      // A previous authorization may have saved the grant but failed to sync.
      // The provider probe tests the broker only, so retry that sync first.
      try {
        await (ctx.providerSync ?? syncInference)(db, user.id, undefined, hub)
      } catch {
        stopped("provider_sync_pending")
      }
      checked(ctx, run)
    }
    const p = s.manifest.providers?.find((p) => p.id === card.provider)
    if (p?.discovery && !p.models?.length) await complete("discover", "discovery_unconfirmed")
    await complete("test", "provider_test_failed")
  } else if (card.kind === "appearance") {
    const result = editAppearance(db, user.id, {
      action: "apply",
      pack: run.plugin + ":" + card.pack,
      expected: s.appearance?.version,
    })
    if (!result.ok) refuse("appearance_unavailable")
  } else if (card.kind === "secret") {
    const definition = s.manifest.configs?.find((c) => c.key === card.key)
    if (!definition || !validateConfigValue(definition, secret).ok) refuse("invalid_secret", 400)
    const store = pluginSecretsFor(db, user, hub)
    const slot = store.target(user.id, run.plugin, "config", card.key)
    if (!slot) refuse("unavailable_slot")
    claim()
    if ((await store.apply(user.id, slot, secret, {})).result !== "accepted")
      refuse("secret_unconfirmed")
  } else if (card.kind === "binding" || card.kind === "vault") {
    const key = card.key
    const binding =
      card.kind === "binding"
        ? parseVaultCommitRequest({
            slug: key,
            mode: "append-binding",
            secret,
            binding: { id: body.binding },
            destination: body.destination,
            permissions: body.permissions,
          })
        : null
    const saved = db.getUserKey(user.id, key)
    const fields = {
      apiKey: saved?.apiKey || secret,
      accountId: saved?.accountId ?? "",
      gatewayId: saved?.gatewayId ?? "",
      gatewayToken: saved?.gatewayToken ?? "",
      gatewaySlug: saved?.gatewaySlug ?? "",
      baseUrl: saved?.baseUrl ?? "",
    }
    // Fill only fields exposed on this card by the host's Keys catalog.
    for (const field of card.fields ?? []) {
      const input = body[field.id]
      if (input !== undefined && typeof input !== "string") refuse("invalid_key_field", 400)
      const value = input?.trim() ?? ""
      if (
        (field.required && !value) ||
        value.length > 4096 ||
        /[\x00-\x1f]/.test(value) ||
        keyVaultFieldError(key, field.id, value)
      )
        refuse("invalid_key_field", 400)
      fields[field.id] = value
    }
    claim()
    if (binding) commitPluginVaultAtomic(db, user.id, run.plugin, binding)
    else db.setUserKey(user.id, key, fields)
    try {
      await ctx.vaultChanged(key, db.getUserKey(user.id, key)!.apiKey)
    } finally {
      // All enabled readers receive this credential in their config file.
      for (const row of pluginsForVaultSlug(db.installedPlugins(user.id), key)) {
        void dispatchPluginLifecycle(db, user.id, "plugin.configChanged", row.pluginId)
        if ((row.manifest as PluginManifest).dashboard?.pages)
          schedulePluginPageRestart(db, user.id, row, hub)
      }
    }
  }
  const after = fresh(ctx, run)
  if (card.kind === "owner" || card.kind === "provider") {
    if (request.tool) {
      const current = toolStamp(
        after,
        (await (ctx.desktop ?? desktopCheck)(after, "inspect")).revision,
      )
      fresh(ctx, run, after.plan.revision)
      if (current !== request.tool) {
        delete run.request
        checkpoint(ctx, run, "paused", "stale_tool_revision")
        refuse("stale_tool_revision")
      }
    }
    if (s.shared !== after.shared || s.generation !== after.generation || after.restarting) {
      delete run.request
      checkpoint(ctx, run, "paused", "request_expired_or_changed")
      refuse("stale_request")
    }
    const id = input.slice(6)
    const stillValid = (run.proof ?? []).filter(
      (p) =>
        p.id !== id &&
        p.revision === proofRevision(after, p.id) &&
        p.tool === request.tool &&
        p.until > Date.now(),
    )
    run.proof = [
      ...stillValid,
      {
        id,
        revision: proofRevision(after, id),
        tool: request.tool,
        until: Date.now() + 300000,
      },
    ]
  } else delete run.proof
  delete run.request
  run.outcome = { id: request.id, result: "accepted" }
  checkpoint(ctx, run, "work", "owner_answered")
  hub.emit(user.id, { type: "plugins.changed" })
  continueDelivery(db, user.id, run.session, hub)
  return reply({ state: "accepted" })
}
