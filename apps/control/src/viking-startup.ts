import { createHash } from "node:crypto"
import type { VikingProvider } from "@open-bot/db"
import { HttpError } from "./http-error"

export const VIKING_REBUILD_REQUIRED = "viking_embedding_rebuild_required"
export const VIKING_CRASH_LOOP = "viking_crash_loop"

export type VikingIndexEmbedding = {
  model: string
  dimension: number
  provider: string
}

export type VikingStartupDiagnosis =
  | {
      kind: "rebuild_required"
      existingDimension: number
      expectedDimension: number
    }
  | { kind: "crash_loop"; detail: string }
  | null

const DIMENSION_DIFFERS =
  /Existing collection dimension \(?(\d+)\)? differs from \(?(\d+)\)?/
const DIMENSION_MISMATCH =
  /Existing collection embedding dimension \((\d+)\) does not match current configuration \((\d+)\)/
const STARTUP_FAILURE = /Application startup failed|exited before becoming healthy/g
const ERROR_LINE = /[A-Za-z_.]*(?:Error|Exception)(?::\s.*)?$/

export function parseVikingIndexEmbedding(meta: string) {
  try {
    const parsed = JSON.parse(meta) as { Description?: unknown }
    const description =
      typeof parsed?.Description === "string" ? parsed.Description : ""
    const marker = description.split("[openviking.embedding]")[1]
    if (!marker) return null
    const embedding = JSON.parse(
      marker.slice(marker.indexOf("{"), marker.lastIndexOf("}") + 1),
    ) as { dimension?: unknown; model?: unknown; provider?: unknown }
    if (typeof embedding.dimension !== "number") return null
    if (typeof embedding.model !== "string") return null
    const index: VikingIndexEmbedding = {
      model: embedding.model,
      dimension: embedding.dimension,
      provider:
        typeof embedding.provider === "string" ? embedding.provider : "",
    }
    return index
  } catch {
    return null
  }
}

export function vikingStartupFailureCount(log: string) {
  return (log.match(STARTUP_FAILURE) ?? []).length
}

export function diagnoseVikingStartupLog(
  log: string,
): VikingStartupDiagnosis {
  const dimensions =
    DIMENSION_DIFFERS.exec(log) ?? DIMENSION_MISMATCH.exec(log)
  if (dimensions) {
    return {
      kind: "rebuild_required",
      existingDimension: Number(dimensions[1]),
      expectedDimension: Number(dimensions[2]),
    }
  }
  if (vikingStartupFailureCount(log) < 2) return null
  const lines = log
    .split("\n")
    .map((line) => line.replace(/^[\s|+~]+/, "").trim())
    .filter((line) => line.length > 0 && line.length <= 400)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (ERROR_LINE.test(lines[i])) return { kind: "crash_loop", detail: lines[i] }
    }
  return { kind: "crash_loop", detail: "no error line in its log" }
}

export function vikingConfigSignature(viking: VikingProvider | null) {
  if (!viking) return "none"
  const key = createHash("sha256")
    .update(viking.apiKey.trim())
    .digest("hex")
    .slice(0, 16)
  return [
    viking.embedProvider,
    viking.embedModel.trim(),
    viking.embedDimension,
    viking.embedAccountId.trim(),
    viking.baseURL.trim(),
    key,
    viking.vlmSource,
    viking.vlmProvider.trim(),
    viking.vlmModel.trim(),
  ].join("|")
}

export function vikingRebuildRequiredError(input: {
  existing: VikingIndexEmbedding | null
  existingDimension: number
  expectedModel: string
  expectedDimension: number
}) {
  const builtWith = input.existing?.model
    ? `${input.existing.model} (${input.existingDimension} dimensions)`
    : `${input.existingDimension}-dimension vectors`
  const expected = input.expectedModel || "another embedding model"
  return new HttpError(
    503,
    `OpenViking (memory) cannot start: its index was built with ${builtWith}, but Config → Mémoire now selects ${expected} (${input.expectedDimension} dimensions). Vectors of different dimensions cannot mix, so the memory sidecar refuses to start. Restore the previous embedding model in Config → Mémoire, or rebuild the memory index for the new model there (documents are kept; every one is re-embedded).`,
    VIKING_REBUILD_REQUIRED,
  )
}

export function vikingCrashLoopError(detail: string) {
  return new HttpError(
    503,
    `OpenViking (memory) keeps crashing at startup (${detail}). The sidecar was stopped so the next start recreates it; if it fails again, check the embedding and VLM settings in Config → Mémoire.`,
    VIKING_CRASH_LOOP,
  )
}
