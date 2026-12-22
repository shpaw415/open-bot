import type { Db } from "@open-bot/db"
import { getTeamConfig, teamMode } from "./team"
import { readInventory, type Kind, type Scope } from "./model-inventory-service"
import { syncVideoInventory } from "./video-inventory-sync"
import { imageProviderById } from "./image-providers"
import { videoProviderById } from "./video-providers"
import { model3dProviderById } from "./model3d-providers"
import { system1ProviderById } from "./system1"
import { watchdogProviderById } from "./watchdog-catalog"
import { embedCatalogById } from "./viking-embedding-catalog"
import { voiceProviderForKind, canonicalVoiceProviderId } from "./voice-catalog"

export function shippedDefault(kind: Kind, provider: string) {
  switch (kind) {
    case "image":
      return imageProviderById(provider)?.defaultModel
    case "video":
      return videoProviderById(provider)?.defaultModel
    case "model3d":
      return model3dProviderById(provider)?.defaultModel
    case "system1":
      return system1ProviderById(provider)?.defaultModel
    case "watchdog":
      return watchdogProviderById(provider)?.defaultModel
    case "stt":
    case "tts":
      return voiceProviderForKind(provider, kind)?.defaultModel
    case "embedding":
      return embedCatalogById(provider)?.exampleModels[0]
    case "vlm":
      return undefined
  }
}

export function selectedProviders(
  db: Db,
  uid: string,
  scope: Scope,
): Partial<Record<Kind, string | null>> {
  const team = scope === "team" ? getTeamConfig(db).providers : null
  const voice = team ? team.voice : db.getVoiceConfig(uid)
  const viking = team ? team.viking : db.getRawVikingProvider(uid)
  return {
    image: (team ? team.image : db.getRawImageProvider(uid))?.provider,
    video: (team ? team.video : db.getRawVideoProvider(uid))?.provider,
    model3d: (team ? team.model3d : db.getRawModel3dProvider(uid))?.provider,
    system1: (team ? team.system1 : db.getSystem1(uid))?.provider,
    watchdog: (team ? team.watchdog : db.getWatchdogConfig(uid))?.provider,
    stt: canonicalVoiceProviderId(voice?.sttProvider ?? ""),
    tts: canonicalVoiceProviderId(voice?.ttsProvider ?? ""),
    embedding: viking?.embedProvider,
    vlm: viking?.vlmSource === "opencode" ? null : viking?.embedProvider,
  }
}

export async function refreshInventories(db: Db, onlyUser?: string) {
  const scope = teamMode(db)
  const actors = db
    .listUsers()
    .filter((u) => !u.disabled && !u.mustChangePassword)
  const owners =
    scope === "team"
      ? actors.filter((u) => u.role === "admin").slice(0, 1)
      : actors.filter((u) => !onlyUser || u.id === onlyUser)
  for (const { id } of owners) {
    if (teamMode(db) !== scope) return
    const active = selectedProviders(db, id, scope)
    // Project all kinds concurrently so identical upstream pages are shared.
    await Promise.all(
      (Object.keys(active) as Kind[]).map(async (kind) => {
        const provider = active[kind]
        if (!provider) return
        const current = () => {
          const user = db.userById(id)
          return (
            !!user &&
            !user.disabled &&
            !user.mustChangePassword &&
            (scope !== "team" || user.role === "admin") &&
            teamMode(db) === scope &&
            selectedProviders(db, id, scope)[kind] === provider
          )
        }
        if (!current()) return
        const result = await readInventory(
          db,
          id,
          scope,
          kind,
          provider,
          false,
          current,
        )
        if (result.status === "live") {
          const model = shippedDefault(kind, provider)
          const row = result.models.find((m) => m.id === model)
          if (
            row?.deprecated ||
            row?.retired ||
            row?.unsupported ||
            (model && result.retiredIds?.includes(model))
          )
            console.warn(
              "[model-inventory] review shipped default",
              kind,
              provider,
            )
        }
        if (kind === "video" && scope === "personal" && current()) {
          await syncVideoInventory(db, id).catch(() => false)
        }
      }),
    )
  }
}

const scheduled = new WeakMap<Db, (uid?: string) => void>()
export function queueInventoryRefresh(db: Db, uid?: string) {
  scheduled.get(db)?.(uid)
}

export function startInventoryRefresh(db: Db) {
  if (process.env.OPEN_BOT_MODEL_REFRESH === "0" || scheduled.has(db)) return
  const wait = () => 900_000 + Math.floor(Math.random() * 30_000)
  let running = false
  const queue = new Set<string>()
  function request(uid = "") {
    queue.add(uid)
    if (running) return
    running = true
    void (async () => {
      try {
        while (queue.size) {
          const batch = [...queue]
          queue.clear()
          if (batch.includes("") || teamMode(db) === "team")
            await refreshInventories(db)
          else for (const user of batch) await refreshInventories(db, user)
        }
      } catch {
        console.warn("[model-inventory] background refresh interrupted")
      } finally {
        running = false
      }
    })()
  }
  scheduled.set(db, request)
  function sweep() {
    request()
    setTimeout(sweep, wait()).unref()
  }
  setTimeout(sweep, 1_000 + Math.random() * 5_000).unref()
}
