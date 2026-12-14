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

export type VikingEmbeddingMismatch = {
  kind: "dimension" | "model"
  existing: VikingIndexEmbedding
  expected: VikingIndexEmbedding
}

export type VikingStartupDiagnosis =
  | {
      kind: "rebuild_required"
      existingDimension: number
      expectedDimension: number
    }
  | { kind: "metadata_rebuild_required" }
  | { kind: "crash_loop"; detail: string }
  | null

const DIMENSION_DIFFERS =
  /Existing collection dimension \(?(\d+)\)? differs from \(?(\d+)\)?/
const DIMENSION_MISMATCH =
  /Existing collection embedding dimension \((\d+)\) does not match current configuration \((\d+)\)/
const METADATA_MISMATCH =
  /Existing collection embedding metadata does not match current configuration/
const STARTUP_FAILURE =
  /Application startup failed|exited before becoming healthy|asgi runtime failed/gi
const ERROR_LINE = /[A-Za-z_.]*(?:Error|Exception)(?::\s.*)?$/

export function parseVikingIndexEmbedding(
  meta: string,
): VikingIndexEmbedding | null {
  try {
    const parsed = JSON.parse(meta) as {
      Description?: unknown
      Dimension?: unknown
      Fields?: Array<{ FieldName?: unknown; Dim?: unknown }>
    }
    const vectorFieldDim = Array.isArray(parsed?.Fields)
      ? parsed.Fields.find((f) => f?.FieldName === "vector")?.Dim
      : undefined
    const fallbackDim =
      typeof vectorFieldDim === "number" && vectorFieldDim > 0
        ? vectorFieldDim
        : typeof parsed?.Dimension === "number" && parsed.Dimension > 0
          ? parsed.Dimension
          : null

    const description =
      typeof parsed?.Description === "string" ? parsed.Description : ""
    const marker = description.split("[openviking.embedding]")[1]
    if (marker) {
      const start = marker.indexOf("{")
      const end = marker.lastIndexOf("}")
      if (start >= 0 && end > start) {
        const embedding = JSON.parse(marker.slice(start, end + 1)) as {
          dimension?: unknown
          model?: unknown
          provider?: unknown
        }
        const dim =
          typeof embedding.dimension === "number" && embedding.dimension > 0
            ? embedding.dimension
            : fallbackDim
        if (dim !== null) {
          return {
            model: typeof embedding.model === "string" ? embedding.model : "",
            dimension: dim,
            provider:
              typeof embedding.provider === "string" ? embedding.provider : "",
          }
        }
      }
    }
    if (fallbackDim !== null) {
      return {
        model: "",
        dimension: fallbackDim,
        provider: "",
      }
    }
    return null
  } catch {
    return null
  }
}

export function checkVikingEmbeddingCompatibility(
  existing: VikingIndexEmbedding | null,
  expected: VikingIndexEmbedding | null,
): VikingEmbeddingMismatch | null {
  if (!existing || !expected) return null
  if (
    existing.dimension > 0 &&
    expected.dimension > 0 &&
    existing.dimension !== expected.dimension
  ) {
    return { kind: "dimension", existing, expected }
  }
  const existingModel = existing.model.trim()
  const expectedModel = expected.model.trim()
  const existingProvider = existing.provider.trim()
  const expectedProvider = expected.provider.trim()
  if (
    existingModel &&
    expectedModel &&
    (existingModel !== expectedModel ||
      (existingProvider &&
        expectedProvider &&
        existingProvider !== expectedProvider))
  ) {
    return { kind: "model", existing, expected }
  }
  return null
}

export function vikingStartupFailureCount(log: string) {
  return (log.match(STARTUP_FAILURE) ?? []).length
}

export function diagnoseVikingStartupLog(log: string): VikingStartupDiagnosis {
  const dimensions = DIMENSION_DIFFERS.exec(log) ?? DIMENSION_MISMATCH.exec(log)
  if (dimensions) {
    return {
      kind: "rebuild_required",
      existingDimension: Number(dimensions[1]),
      expectedDimension: Number(dimensions[2]),
    }
  }
  if (METADATA_MISMATCH.test(log)) {
    return { kind: "metadata_rebuild_required" }
  }
  if (vikingStartupFailureCount(log) < 2) return null
  const lines = log
    .split("\n")
    .map((line) => line.replace(/^[\s|+~]+/, "").trim())
    .filter((line) => line.length > 0 && line.length <= 400)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (ERROR_LINE.test(lines[i]))
      return { kind: "crash_loop", detail: lines[i] }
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
  surface?: "memory" | "team"
}) {
  const place = input.surface === "team" ? "Admin → Team" : "Config → Mémoire"
  const builtWith = input.existing?.model
    ? `${input.existing.model} (${input.existingDimension} dimensions)`
    : `${input.existingDimension}-dimension vectors`
  const expected = input.expectedModel || "another embedding model"
  const sameDim =
    input.existingDimension > 0 &&
    input.expectedDimension > 0 &&
    input.existingDimension === input.expectedDimension
  const why = sameDim
    ? `Vectors from different embedding models cannot mix, so the memory server refuses to start.`
    : `Vectors of different dimensions cannot mix, so the memory server refuses to start.`
  return new HttpError(
    503,
    `OpenViking (memory) cannot start: its index was built with ${builtWith}, but ${place} now selects ${expected} (${input.expectedDimension} dimensions). ${why} Restore the previous embedding model in ${place}, or click "Rebuild memory index" there (documents, memories, and skills are kept; only vectors are re-embedded).`,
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
