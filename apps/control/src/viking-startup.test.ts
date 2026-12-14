import { describe, expect, test } from "bun:test"
import {
  checkVikingEmbeddingCompatibility,
  diagnoseVikingStartupLog,
  parseVikingIndexEmbedding,
  VIKING_REBUILD_REQUIRED,
  vikingRebuildRequiredError,
} from "./viking-startup"

describe("viking-startup", () => {
  test("parseVikingIndexEmbedding reads [openviking.embedding] metadata and falls back to vector field Dim", () => {
    const withMeta = JSON.stringify({
      CollectionName: "context",
      Description:
        'Unified context collection\n\n[openviking.embedding]\n{"dimension": 768, "model": "@cf/baai/bge-base-en-v1.5", "provider": "openai"}',
      Dimension: 768,
    })
    expect(parseVikingIndexEmbedding(withMeta)).toEqual({
      model: "@cf/baai/bge-base-en-v1.5",
      dimension: 768,
      provider: "openai",
    })

    const legacyWithoutTag = JSON.stringify({
      CollectionName: "context",
      Description: "Unified context collection",
      Fields: [{ FieldName: "vector", FieldType: "vector", Dim: 768 }],
    })
    expect(parseVikingIndexEmbedding(legacyWithoutTag)).toEqual({
      model: "",
      dimension: 768,
      provider: "",
    })

    expect(parseVikingIndexEmbedding("not json")).toBeNull()
  })

  test("checkVikingEmbeddingCompatibility distinguishes dimension vs model mismatch", () => {
    const dimMismatch = checkVikingEmbeddingCompatibility(
      {
        model: "@cf/baai/bge-base-en-v1.5",
        dimension: 768,
        provider: "openai",
      },
      {
        model: "@cf/qwen/qwen3-embedding-0.6b",
        dimension: 1024,
        provider: "openai",
      },
    )
    expect(dimMismatch?.kind).toBe("dimension")

    const modelMismatch = checkVikingEmbeddingCompatibility(
      { model: "model-a", dimension: 1024, provider: "openai" },
      { model: "model-b", dimension: 1024, provider: "openai" },
    )
    expect(modelMismatch?.kind).toBe("model")

    const compatible = checkVikingEmbeddingCompatibility(
      {
        model: "@cf/qwen/qwen3-embedding-0.6b",
        dimension: 1024,
        provider: "openai",
      },
      {
        model: "@cf/qwen/qwen3-embedding-0.6b",
        dimension: 1024,
        provider: "openai",
      },
    )
    expect(compatible).toBeNull()
  })

  test("diagnoseVikingStartupLog catches dimension, metadata, and asgi runtime crash loops", () => {
    expect(
      diagnoseVikingStartupLog(
        "openviking.storage.errors.EmbeddingRebuildRequiredError: Existing collection dimension 768 differs from 1024",
      ),
    ).toEqual({
      kind: "rebuild_required",
      existingDimension: 768,
      expectedDimension: 1024,
    })

    expect(
      diagnoseVikingStartupLog(
        "Existing collection embedding metadata does not match current configuration. Rebuild is required",
      ),
    ).toEqual({
      kind: "metadata_rebuild_required",
    })

    expect(
      diagnoseVikingStartupLog(
        "INFO starting\nasgi runtime failed\nINFO restarting\nasgi runtime failed\n",
      ),
    ).toEqual({
      kind: "crash_loop",
      detail: "no error line in its log",
    })
  })

  test("vikingRebuildRequiredError names the surface and model details", () => {
    const teamErr = vikingRebuildRequiredError({
      existing: {
        model: "@cf/baai/bge-base-en-v1.5",
        dimension: 768,
        provider: "openai",
      },
      existingDimension: 768,
      expectedModel: "@cf/qwen/qwen3-embedding-0.6b",
      expectedDimension: 1024,
      surface: "team",
    })
    expect(teamErr.status).toBe(503)
    expect(teamErr.code).toBe(VIKING_REBUILD_REQUIRED)
    expect(teamErr.message).toContain("Admin → Team")
    expect(teamErr.message).toContain("768 dimensions")
    expect(teamErr.message).toContain("1024 dimensions")
    expect(teamErr.message).toContain("Rebuild memory index")
  })
})
