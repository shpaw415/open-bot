import { afterAll, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { renderToStaticMarkup } from "react-dom/server"
import type { TeamAdminBody } from "../api"

const registered = !GlobalRegistrator.isRegistered
if (registered) GlobalRegistrator.register()

const { TeamSharedViking } = await import("./TeamSharedViking")

afterAll(async () => {
  if (registered) await GlobalRegistrator.unregister()
})

const baseShared = {
  enabled: true,
  deployment: "managed" as const,
  externalUrl: null,
  externalAuthMode: "trusted" as const,
  externalRootKey: null,
  companyWritePolicy: "admin" as const,
  autoRecallProjects: true,
  memoryMb: 4096,
  cpuCores: 2,
}

const baseData: TeamAdminBody = {
  config: {
    mode: "team",
    lockModelPicker: false,
    lockWatchdog: false,
    quotaDefaultTokens: null,
    quotaBehavior: "block",
    sharedViking: baseShared,
    providers: {},
  },
  secrets: {
    sharedViking: { hasKey: false, fields: { externalRootKey: false } },
  },
  catalog: [],
  voiceProviders: [],
  providerCatalogs: {},
  keys: [],
}

describe("TeamSharedViking", () => {
  test("renders managed shared OpenViking controls without blank Chips", () => {
    const html = renderToStaticMarkup(
      <TeamSharedViking
        data={baseData}
        busy={false}
        defaultOpen
        onUpdated={() => {}}
      />,
    )
    expect(html).toContain("Shared OpenViking (Company memory)")
    expect(html).toContain("Active")
    expect(html).toContain("Managed container (ob-vk-team)")
    expect(html).toContain("Restart ob-vk-team")
    expect(html).not.toContain('label="Active"')
  })

  test("renders external OpenViking fields and clear key action when stored", () => {
    const externalData: TeamAdminBody = {
      ...baseData,
      config: {
        ...baseData.config,
        sharedViking: {
          ...baseShared,
          deployment: "external",
          externalUrl: "https://viking.acme.internal",
        },
      },
      secrets: {
        sharedViking: { hasKey: true, fields: { externalRootKey: true } },
      },
    }
    const html = renderToStaticMarkup(
      <TeamSharedViking
        data={externalData}
        busy={false}
        defaultOpen
        onUpdated={() => {}}
      />,
    )
    expect(html).toContain("External OpenViking URL")
    expect(html).toContain("https://viking.acme.internal")
    expect(html).toContain("Test connection")
    expect(html).toContain("Clear stored key")
    expect(html).toContain("(stored — leave blank to keep)")
  })

  test("renders live applying and error states for managed shared OpenViking", () => {
    const syncingHtml = renderToStaticMarkup(
      <TeamSharedViking
        data={{
          ...baseData,
          sharedVikingStatus: {
            enabled: true,
            active: true,
            deployment: "managed",
            applying: true,
            phase: "restarting",
            running: false,
            lastError: null,
            lastErrorCode: null,
            updatedAt: 1_700_000_000_000,
          },
        }}
        busy={false}
        defaultOpen
        onUpdated={() => {}}
      />,
    )
    expect(syncingHtml).toContain("Restarting…")
    expect(syncingHtml).toContain("Restarting ob-vk-team in the background")

    const errorHtml = renderToStaticMarkup(
      <TeamSharedViking
        data={{
          ...baseData,
          sharedVikingStatus: {
            enabled: true,
            active: true,
            deployment: "managed",
            applying: false,
            phase: "idle",
            running: false,
            lastError: "embedding dimension mismatch (1024 vs 1536)",
            lastErrorCode: "viking_embedding_rebuild_required",
            updatedAt: 1_700_000_000_000,
          },
        }}
        busy={false}
        defaultOpen
        onUpdated={() => {}}
      />,
    )
    expect(errorHtml).toContain("Stopped")
    expect(errorHtml).toContain("embedding dimension mismatch (1024 vs 1536)")

    const mismatchHtml = renderToStaticMarkup(
      <TeamSharedViking
        data={{
          ...baseData,
          sharedVikingStatus: {
            enabled: true,
            active: true,
            deployment: "managed",
            applying: false,
            phase: "idle",
            running: false,
            lastError: null,
            lastErrorCode: null,
            updatedAt: 1_700_000_000_000,
            indexEmbedding: {
              model: "@cf/baai/bge-base-en-v1.5",
              dimension: 768,
              provider: "openai",
            },
            embeddingMismatch: {
              kind: "dimension",
              existing: {
                model: "@cf/baai/bge-base-en-v1.5",
                dimension: 768,
                provider: "openai",
              },
              expected: {
                model: "@cf/qwen/qwen3-embedding-0.6b",
                dimension: 1024,
                provider: "openai",
              },
            },
          },
        }}
        busy={false}
        defaultOpen
        onUpdated={() => {}}
      />,
    )
    expect(mismatchHtml).toContain("Shared memory index rebuild required")
    expect(mismatchHtml).toContain("@cf/baai/bge-base-en-v1.5")
    expect(mismatchHtml).toContain("768 dimensions")
    expect(mismatchHtml).toContain("1024 dimensions")
    expect(mismatchHtml).toContain("Rebuild memory index")
  })
})
