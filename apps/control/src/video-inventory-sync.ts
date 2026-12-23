import type { Db, VideoProvider } from "@open-bot/db"
import { names } from "./env"
import { inventorySource } from "./inventory-source"
import { cachedSnapshot } from "./model-inventory-service"
import { sha256 } from "./passwords"
import { sh } from "./shell"
import { teamMode } from "./team"
import {
  videoModelLooksLikeImage,
  videoModelMatchesProvider,
} from "./video-providers"

export type VideoInventory = {
  binding: string
  updatedAt: number
  ids: string[]
}

// Only personal inventories leave control. A late write must be useless
// with another account, token or provider, including after key rotation.
export function videoInventory(
  db: Db,
  uid: string,
  video: VideoProvider,
): VideoInventory | undefined {
  if (teamMode(db) !== "personal") return
  const { provider, apiKey, accountId } = video
  const source = inventorySource(db, uid, "personal", "video", provider)
  if (
    !source?.apiKey ||
    source.apiKey !== apiKey ||
    (provider === "xai-gateway" && source.accountId !== accountId)
  )
    return
  const snapshot = cachedSnapshot(db, uid, "personal", "video", provider)
  if (!snapshot) return
  const ids = snapshot.models
    .filter(
      (m) =>
        !m.retired &&
        !m.unsupported &&
        !videoModelLooksLikeImage(m.id) &&
        videoModelMatchesProvider(provider, m.id),
    )
    .map((m) => m.id)
  return {
    binding: sha256(JSON.stringify([provider, accountId || "", apiKey])),
    updatedAt: snapshot.updatedAt,
    ids,
  }
}

// Never send a partial payload to apply-video-auth.sh. Older images treat
// missing credentials as a request to clear auth. Only replace the ID list.
export async function syncVideoInventory(db: Db, uid: string) {
  if (teamMode(db) !== "personal") return false
  const video = db.getRawVideoProvider(uid)
  if (!video) return false
  const source = inventorySource(db, uid, "personal", "video", video.provider)
  const snapshot =
    source?.apiKey &&
    videoInventory(db, uid, {
      ...video,
      apiKey: source.apiKey,
      accountId: source.accountId ?? video.accountId,
    })
  // docker exec never starts a stopped container. An empty file invalidates
  // the last list on an auth refusal without touching the selected model.
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      names(uid).opencode,
      "sh",
      "-ec",
      `
      cd "$HOME/.config/open-bot"
      umask 077
      file=$(mktemp .video-inventory.XXXXXX)
      trap 'rm -f "$file"' EXIT
      cat > "$file"
      mv -f "$file" video-inventory.json
    `,
    ],
    JSON.stringify(snapshot || null),
    5_000,
  )
  return result.code === 0
}
