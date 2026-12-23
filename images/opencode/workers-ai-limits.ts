// OpenCode merges per-model config with models.dev. Copy only the limits
// we need to cap. Copying the entire row pins stale names and capabilities.
import {
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { isDeepStrictEqual } from "node:util"

const provider = "cloudflare-workers-ai"
const reserve = 12_288

function read(path: string, max: number) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return undefined
  if (!file.isFile() || file.size > max) throw Error("Invalid model data")
  return readFileSync(path, "utf8")
}

function replace(path: string, before: string | undefined, value: unknown) {
  const temp = path + "." + crypto.randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(value) + "\n", {
      flag: "wx",
      mode: 0o600,
    })
    if (read(path, 16 << 20) !== before) throw Error("Concurrent config edit")
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

export function refreshWorkersLimits(home: string) {
  const path = home + "/.config/opencode/opencode.json"
  const marker = home + "/.config/opencode/.workers-ai-limits"
  const cache = read(home + "/.cache/opencode/models.json", 64 << 20)
  const before = read(path, 16 << 20)
  if (!cache || !before) return false
  const rows = JSON.parse(cache)?.[provider]?.models
  if (!record(rows) || !Object.keys(rows).length) return false
  const config = JSON.parse(before)
  config.provider ??= {}
  const section = (config.provider[provider] ??= {})
  const current = (section.models ??= {})
  if (!record(current)) return false
  const previous = read(marker, 16 << 20)
  const owned = previous ? JSON.parse(previous) : {}
  if (!record(owned)) return false
  const models = { ...current }
  const generated: Record<string, unknown> = {}
  for (const [id, entry] of Object.entries(owned)) {
    // If the user customized a generated row, relinquish ownership.
    if (isDeepStrictEqual(models[id], entry)) delete models[id]
  }
  for (const [id, row] of Object.entries(rows)) {
    if (
      !/^@(?:cf|hf)\/[\w.-]+\/[\w.-]+$/.test(id) ||
      !record(row) ||
      row.id !== id ||
      !record(row.limit)
    )
      return false
    const { context, output, input } = row.limit
    if (!positive(context) || !positive(output) || context < 2) return false
    // The old empty sentinel accompanied a complete copy of each model.
    // Migrate provable copies only, leaving personal overrides intact.
    if (
      previous === "" &&
      isDeepStrictEqual(models[id], {
        ...row,
        limit: { ...row.limit, output: Math.min(output, context - reserve) },
      })
    )
      delete models[id]
    if (Object.hasOwn(models, id)) continue
    const capped = Math.min(
      output,
      context - Math.min(reserve, Math.ceil(context / 2)),
    )
    if (capped === output) continue
    const limit = {
      context,
      output: capped,
      ...(positive(input) ? { input } : {}),
    }
    generated[id] = models[id] = { limit }
  }
  if (!isDeepStrictEqual(current, models)) {
    section.models = models
    replace(path, before, config)
  }
  if (previous === "" || !isDeepStrictEqual(owned, generated))
    replace(marker, previous, generated)
  return true
}

if (import.meta.main) {
  try {
    if (!process.env.HOME || !refreshWorkersLimits(process.env.HOME))
      process.exitCode = 1
  } catch {
    // The config may contain credentials. Never log parser excerpts.
    process.exitCode = 1
  }
}
