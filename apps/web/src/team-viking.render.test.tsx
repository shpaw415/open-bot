import { GlobalRegistrator } from "@happy-dom/global-registrator"

const registered = !GlobalRegistrator.isRegistered
if (registered) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
  true

import { afterAll, describe, expect, test } from "bun:test"
import { act, StrictMode, useState } from "react"
import { modelEvents } from "./model-events.fixture"
import { VIKING_EMBED_SPECS } from "./viking-embed-catalog"

const { createRoot } = await import("react-dom/client")
const { TeamVikingFields } = await import("./admin/TeamVikingFields")

afterAll(async () => {
  if (registered) await GlobalRegistrator.unregister()
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms = 20) {
  await act(async () => {
    await sleep(ms)
  })
}

async function renderVikingFields(
  initial: Record<string, string>,
  options: {
    secrets?: Record<string, boolean>
    keys?: { slug: string; hasKey: boolean }[]
  } = {},
) {
  const realFetch = globalThis.fetch
  const events = modelEvents()
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "")
    const body =
      path === "/api/models"
        ? {
            models: [
              {
                providerID: "openai",
                modelID: "gpt-5-codex",
                name: "GPT-5 Codex",
              },
            ],
          }
        : {}
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
  }) as typeof fetch
  const changes: { field: string; value: string }[] = []
  function Harness() {
    const [values, setValues] = useState(initial)
    return (
      <TeamVikingFields
        embedProviders={VIKING_EMBED_SPECS}
        supportedVlmProviders={["openai", "xai", "zai-coding-plan"]}
        values={values}
        secrets={options.secrets}
        keys={options.keys}
        onChange={(field, value) => {
          changes.push({ field, value })
          setValues((prev) => ({ ...prev, [field]: value }))
        }}
      />
    )
  }
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    )
  })
  await flush()
  return {
    container,
    changes,
    cleanup: async () => {
      act(() => root.unmount())
      events.restore()
      container.remove()
      globalThis.fetch = realFetch
      await flush(5)
    },
  }
}

describe("TeamVikingFields — admin OpenViking overlay", () => {
  test("Cloudflare shows shared-key placeholders and hides Base URL", async () => {
    const { container, cleanup } = await renderVikingFields(
      {
        embedProvider: "cloudflare-workers-ai",
        embedAccountId: "",
        baseURL: "",
        apiKey: "",
        embedModel: "@cf/qwen/qwen3-embedding-0.6b",
        embedDimension: "1024",
        vlmSource: "custom",
        vlmProvider: "",
        vlmModel: "@cf/thinkingmachines/inkling-2-small",
      },
      { keys: [{ slug: "cloudflare", hasKey: true }] },
    )
    try {
      const text = container.textContent ?? ""
      expect(text).toContain("Cloudflare account ID")
      expect(text).not.toContain("Base URL")
      const passwords = [
        ...container.querySelectorAll<HTMLInputElement>(
          'input[type="password"]',
        ),
      ]
      expect(passwords.map((input) => input.placeholder)).toEqual([
        "(using shared key — optional override)",
      ])
    } finally {
      await cleanup()
    }
  })

  test("local embedder hides key, account, and base URL and keeps opencode VLM", async () => {
    const { container, cleanup } = await renderVikingFields({
      embedProvider: "local",
      embedAccountId: "",
      baseURL: "",
      apiKey: "",
      embedModel: "bge-small-zh-v1.5-f16",
      embedDimension: "512",
      vlmSource: "opencode",
      vlmProvider: "openai",
      vlmModel: "gpt-5-codex",
    })
    try {
      const text = container.textContent ?? ""
      expect(text).not.toContain("Cloudflare account ID")
      expect(text).not.toContain("Base URL")
      expect(
        container.querySelectorAll<HTMLInputElement>('input[type="password"]'),
      ).toHaveLength(0)
      const byName = (name: string) =>
        container.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      expect(byName("team-viking-vlm-source")?.value).toBe("opencode")
    } finally {
      await cleanup()
    }
  })
})
