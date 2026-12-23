// Live refresh, unlike boot, must never rebuild config from defaults.
import {
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { discoverAntigravityModels } from "./antigravity"
import { discoverHarnessModels } from "./harness"
import {
  CLI_BRIDGE_URL,
  REVIEW_PREFIX,
  opencodeCliProviderConfig,
  type DiscoveredModels,
} from "./providers"

async function discover(ids: string[], home: string) {
  const env = { ...process.env }
  const found: DiscoveredModels = {}
  if (ids.includes("antigravity")) {
    const models = discoverAntigravityModels({ home, env })
    if (models) found.antigravity = models
  }
  // OpenCode reports even signed-out bridge providers as connected.
  const muse =
    ids.includes("muse-code") &&
    Bun.file(
      env.MUSE_AUTH_PATH ||
        `${env.XDG_CONFIG_HOME || `${home}/.config`}/muse/auth.json`,
    ).size > 0
  const codex =
    ids.includes("codex") &&
    Bun.spawnSync(["timeout", "-k", "2", "10", env.OPEN_BOT_CODEX_BIN || "codex", "login", "status"], {
      stdout: "ignore",
      stderr: "ignore",
    }).exitCode === 0
  if (muse || codex) {
    if (!muse) env.OPEN_BOT_MUSE_BIN = "/bin/false"
    if (!codex) env.OPEN_BOT_CODEX_BIN = "/bin/false"
    Object.assign(found, await discoverHarnessModels({ home, env }))
  }
  return found
}

export async function refreshBridgeModels(
  home: string,
  connected: string[],
  probe = discover,
) {
  const path = `${home}/.config/opencode/opencode.json`
  const refreshed: string[] = []
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return refreshed
  const before = readFileSync(path, "utf8")
  const config = JSON.parse(before)
  const ids = ["antigravity", "muse-code", "codex"].filter(
    (id) =>
      connected.includes(id) &&
      config?.provider?.[id]?.options?.baseURL === CLI_BRIDGE_URL,
  )
  if (!ids.length) return refreshed
  const found = await probe(ids, home)
  const generated = opencodeCliProviderConfig(found)
  let changed = false
  for (const id of ids) {
    const rows = found[id as keyof DiscoveredModels]
    if (!rows?.length || rows.some((row) => !row.id || /\s/.test(row.id)))
      continue
    const { models } = generated[id] as { models: Record<string, unknown> }
    if (
      Object.keys(models).filter((key) => !key.startsWith(REVIEW_PREFIX))
        .length !== rows.length
    )
      continue
    refreshed.push(id)
    if (isDeepStrictEqual(config.provider[id].models, models)) continue
    config.provider[id].models = models
    changed = true
  }
  if (!changed) return refreshed
  const temp = `${path}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(config) + "\n", {
      flag: "wx",
      mode: 0o600,
    })
    if (readFileSync(path, "utf8") !== before) return []
    renameSync(temp, path)
    return refreshed
  } finally {
    rmSync(temp, { force: true })
  }
}

if (import.meta.main && process.env.HOME) {
  const refreshed = await refreshBridgeModels(process.env.HOME, process.argv.slice(2))
  for (const id of refreshed) console.log(`refreshed:${id}`)
}
