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
  test("a saved shared-key override requires fresh consent after switching providers", async () => {
    const { container, changes, cleanup } = await renderVikingFields(
      { embedProvider: "openai", apiKey: "" },
      { secrets: { apiKey: true }, keys: [{ slug: "openai", hasKey: true }, { slug: "cloudflare", hasKey: true }] },
    )
    try {
      const key = () => container.querySelector<HTMLInputElement>('input[type="password"]')!
      const toggle = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      expect(key().disabled).toBe(true)
      expect(container.textContent).toContain("saved override")
      act(() => toggle().click())
      expect(key().disabled).toBe(false)
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(key(), "draft")
        key().dispatchEvent(new Event("input", { bubbles: true }))
      })
      expect(changes.at(-1)).toEqual({ field: "apiKey", value: "draft" })
      act(() => toggle().click())
      expect(changes.at(-1)).toEqual({ field: "apiKey", value: "" })
      expect(key().disabled).toBe(true)
      act(() => toggle().click())
      act(() => container.querySelector<HTMLInputElement>('input[aria-haspopup="listbox"]')!.click())
      await flush()
      act(() => document.querySelector<HTMLElement>('[role="option"][e-value="cloudflare-workers-ai"]')!.click())
      await flush()
      expect(toggle().checked).toBe(false)
      expect(key().disabled).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("OpenAI suggests vision models and restores a saved reduced dimension", async () => {
    const { container, cleanup } = await renderVikingFields({
      embedProvider: "openai", embedModel: "text-embedding-3-small", embedDimension: "512",
      vlmSource: "custom", vlmModel: "other",
    })
    try {
      const [embed, vlm] = container.querySelectorAll("select")
      expect(vlm!.value).toBe("other")
      expect(vlm!.textContent).toContain("gpt-4o-mini")
      expect(vlm!.textContent).toContain("gpt-4.1-mini")
      expect(vlm!.textContent).not.toContain("@cf/")
      const dim = container.querySelector<HTMLInputElement>('input[type="number"]')!
      const pick = (id: string) => act(() => {
        embed!.value = id
        embed!.dispatchEvent(new Event("change", { bubbles: true }))
      })
      expect(dim.value).toBe("512")
      pick("text-embedding-3-large")
      expect(dim.value).toBe("3072")
      expect(container.textContent).toContain("memory index rebuild")
      pick("text-embedding-3-small")
      expect(dim.value).toBe("512")
      expect(container.textContent).not.toContain("memory index rebuild")
    } finally { await cleanup() }
  })

  test("choosing an OpenCode provider requires an explicit model", async () => {
    const { container, cleanup } = await renderVikingFields({
      embedProvider: "local", vlmSource: "opencode", vlmProvider: "xai", vlmModel: "saved",
    })
    try {
      const trigger = container.querySelectorAll<HTMLInputElement>('input[aria-haspopup="listbox"]')[2]!
      await act(async () => trigger.click())
      await flush()
      await act(async () => document.querySelector<HTMLElement>('[role="option"][e-value="openai"]')!.click())
      expect(container.querySelector<HTMLInputElement>('[name="team-viking-vlm-model"]')?.value).toBe("")
    } finally { await cleanup() }
  })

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
      expect(text).toContain("API key (using team vault key)")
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

  test("Cloudflare saved override API key with blank account ID leaves account ID editable", async () => {
    const realFetch = globalThis.fetch
    const events = modelEvents()
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const path = String(input)
        if (path.includes("/api/model-inventory")) {
          return Response.json({
            status: "live",
            models: [{ id: "@cf/qwen/qwen3-embedding-0.6b" }],
            updatedAt: null,
            source: "saved",
            hasVaultKey: true,
            hasAccountId: true,
          })
        }
        return Response.json({})
      },
      { preconnect: realFetch.preconnect },
    )
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
          <StrictMode>
            <TeamVikingFields
              embedProviders={VIKING_EMBED_SPECS}
              supportedVlmProviders={["openai"]}
              values={{
                embedProvider: "cloudflare-workers-ai",
                embedAccountId: "",
                baseURL: "",
                apiKey: "",
                embedModel: "@cf/qwen/qwen3-embedding-0.6b",
                embedDimension: "1024",
                vlmSource: "custom",
                vlmProvider: "",
                vlmModel: "@cf/thinkingmachines/inkling-2-small",
              }}
              secrets={{ apiKey: true }}
              keys={[{ slug: "cloudflare", hasKey: true }]}
              onChange={() => {}}
            />
          </StrictMode>,
        )
      })
      await flush()
      const accountInput = container.querySelector<HTMLInputElement>(
        'input[placeholder="1234…abcdef"]',
      )!
      expect(accountInput.disabled).toBe(false)
      expect(container.textContent).toContain("Required: Cloudflare account ID")
      expect(container.textContent).not.toContain(
        "Cloudflare account ID (from team vault)",
      )
    } finally {
      act(() => root.unmount())
      events.restore()
      container.remove()
      globalThis.fetch = realFetch
      await flush(5)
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
