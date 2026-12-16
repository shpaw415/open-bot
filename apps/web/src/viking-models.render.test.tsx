import { GlobalRegistrator } from "@happy-dom/global-registrator"

const registered = !GlobalRegistrator.isRegistered
if (registered) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterAll, describe, expect, test } from "bun:test"
import { act, StrictMode } from "react"
import { modelEvents } from "./model-events.fixture"
import { resetTeamModeCache } from "./team"

const { createRoot } = await import("react-dom/client")
const { VikingModels } = await import("./VikingModels")

afterAll(async () => {
  if (registered) await GlobalRegistrator.unregister()
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms = 40) {
  await act(async () => {
    await sleep(ms)
  })
}

function installFetch(
  viking: unknown,
  options: { teamMode?: "personal" | "team"; onModels?: () => void; inventory?: unknown } = {},
) {
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "")
    if (path === "/api/models") options.onModels?.()
    if (path.includes("kind=embedding") && options.inventory) return Promise.resolve(Response.json(options.inventory))
    const body =
      path === "/api/viking"
        ? viking
        : path === "/api/keys"
          ? {
              team: {
                mode: options.teamMode ?? "personal",
                lockModelPicker: false,
                lockWatchdog: false,
              },
            }
          : path === "/api/models"
            ? {
                models: [
                  {
                    providerID: "openai",
                    modelID: "gpt-5-codex",
                    name: "GPT-5 Codex",
                  },
                  { providerID: "xai", modelID: "grok-4.5", name: "Grok 4.5" },
                  {
                    providerID: "zai-coding-plan",
                    modelID: "glm-4.6v",
                    name: "GLM 4.6V",
                  },
                  {
                    providerID: "claude-code",
                    modelID: "opus",
                    name: "CLI Opus",
                  },
                ],
                connected: ["openai", "xai", "zai-coding-plan", "claude-code"],
              }
            : {}
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
  }) as typeof fetch
  return () => {
    globalThis.fetch = realFetch
  }
}

async function renderViking(
  viking: unknown,
  options: {
    teamMode?: "personal" | "team"
    isAdmin?: boolean
    inventory?: unknown
    onModels?: () => void
  } = {},
) {
  resetTeamModeCache()
  const restore = installFetch(viking, options)
  const events = modelEvents()
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <StrictMode>
        <VikingModels endpoint="/api/viking" isAdmin={options.isAdmin} />
      </StrictMode>,
    )
  })
  await flush()
  return {
    container,
    cleanup: async () => {
      act(() => root.unmount())
      events.restore()
      container.remove()
      restore()
      resetTeamModeCache()
      await flush(5)
    },
  }
}

const SAVED = {
  baseURL: "https://api.openai.com/v1",
  hasKey: true,
  embedProvider: "custom-openai-compatible",
  embedAccountId: "",
  embedModel: "text-embedding-3-small",
  embedDimension: 1536,
  supportedVlmProviders: ["openai", "xai", "zai-coding-plan"],
}

describe("VikingModels — VLM source select", () => {
  test("a saved override stays locked and unchecking discards only the replacement", async () => {
    const { container, cleanup } = await renderViking({ ...SAVED, embedProvider: "openai" }, {
      inventory: { models: [], status: "live", source: "saved", hasVaultKey: true },
    })
    try {
      const key = container.querySelector<HTMLInputElement>('input[type="password"]')!
      const toggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      expect(key.disabled).toBe(true)
      expect(container.textContent).toContain("saved override")
      act(() => toggle.click())
      expect(key.disabled).toBe(false)
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(key, "draft")
        key.dispatchEvent(new Event("input", { bubbles: true }))
      })
      expect(key.value).toBe("draft")
      act(() => toggle.click())
      expect(key.disabled).toBe(true)
      expect(key.value).toBe("")
      expect(container.textContent).toContain("blank keeps the saved key")
    } finally {
      await cleanup()
    }
  })

  test("opencode source picks provider and model from the desktop setup", async () => {
    const { container, cleanup } = await renderViking({
      ...SAVED,
      vlmModel: "gpt-5-codex",
      vlmSource: "opencode",
      vlmProvider: "openai",
    })
    try {
      const byName = (name: string) =>
        container.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      expect(byName("viking-vlm-source")?.value).toBe("opencode")
      expect(byName("viking-vlm-provider")?.value).toBe("openai")
      expect(byName("viking-vlm-model")?.value).toBe("gpt-5-codex")
      expect(container.textContent ?? "").toContain("OpenCode login")
    } finally {
      await cleanup()
    }
  })

  test("custom source keeps unlisted VLM IDs editable", async () => {
    const { container, cleanup } = await renderViking({
      ...SAVED,
      vlmModel: "qwen-vl",
      vlmSource: "custom",
      vlmProvider: "",
    })
    try {
      const byName = (name: string) =>
        container.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      expect(byName("viking-vlm-source")?.value).toBe("custom")
      expect(byName("viking-vlm-provider")).toBeNull()
      const picker = container.querySelectorAll(".ob-inventory")[1]!
      expect(picker.querySelector("select")?.value).toBe("qwen-vl")
      act(() => [...picker.querySelectorAll("button")].find(b => b.textContent === "Custom")!.click())
      expect(picker.querySelector("input")?.value).toBe("qwen-vl")
    } finally {
      await cleanup()
    }
  })
})

describe("VikingModels — embedding provider select", () => {
  test("Cloudflare fallback dimensions follow the model; unknown IDs require input", async () => {
    const { container, cleanup } = await renderViking({ ...SAVED,
      embedProvider: "cloudflare-workers-ai", embedAccountId: "acct",
      embedModel: "@cf/baai/bge-m3", embedDimension: 1024, vlmModel: "saved",
    })
    try {
      const [embed, vlm] = container.querySelectorAll("select")
      expect(vlm!.value).toBe("saved")
      expect(vlm!.textContent).toContain("@cf/google/gemma-4-26b-a4b-it")
      expect(vlm!.textContent).toContain("@cf/mistralai/mistral-small-3.1-24b-instruct")
      const dim = container.querySelector<HTMLInputElement>('input[type="number"]')!
      for (const [id, size] of Object.entries({
        "@cf/baai/bge-small-en-v1.5": 384, "@cf/baai/bge-base-en-v1.5": 768,
        "@cf/baai/bge-large-en-v1.5": 1024, "@cf/qwen/qwen3-embedding-0.6b": 1024,
      })) {
        act(() => {
          embed!.value = id
          embed!.dispatchEvent(new Event("change", { bubbles: true }))
        })
        expect(dim.value).toBe(String(size))
        expect(container.textContent).toContain("memory index rebuild")
      }
      act(() => [...container.querySelectorAll("button")].find(b => b.textContent === "Custom")!.click())
      const input = container.querySelector<HTMLInputElement>(".ob-inventory input")!
      act(() => {
        input.value = "text-embedding-3-large"
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })
      expect(dim.value).toBe("")
      expect([...container.querySelectorAll("button")].find(b => b.textContent?.includes("Save OpenViking"))?.disabled).toBe(true)
    } finally { await cleanup() }
  })

  test("cloudflare shows the account id and hides the base URL", async () => {
    const { container, cleanup } = await renderViking({
      ...SAVED,
      embedProvider: "cloudflare-workers-ai",
      embedAccountId: "acct-9",
      embedModel: "@cf/baai/bge-m3",
      embedDimension: 1024,
    })
    try {
      const byName = (name: string) =>
        container.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      expect(byName("viking-embed-provider")?.value).toBe(
        "cloudflare-workers-ai",
      )
      const labels = [...container.querySelectorAll("label")].map(
        (label) => label.textContent ?? "",
      )
      expect(labels.some((text) => text.includes("account id"))).toBe(true)
      // Base URL hidden: derived from the account id at resolve time.
      expect(labels.some((text) => text.startsWith("Base URL"))).toBe(false)
    } finally {
      await cleanup()
    }
  })

  test("switching providers updates dimension and the visible fields", async () => {
    const { container, cleanup } = await renderViking(SAVED)
    try {
      const hidden = (name: string) =>
        container.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      expect(hidden("viking-embed-provider")?.value).toBe(
        "custom-openai-compatible",
      )
      // Open the select — its trigger is the first popup field in the
      // form (the embed provider renders first) — and pick "local" in the
      // portaled listbox.
      const trigger = [
        ...container.querySelectorAll<HTMLInputElement>(
          'input[aria-haspopup="listbox"]',
        ),
      ][0]
      expect(trigger).toBeTruthy()
      await act(async () => {
        trigger?.click()
      })
      await flush()
      const option = [
        ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
      ].find((node) => node.getAttribute("e-value") === "local")
      expect(option).toBeTruthy()
      await act(async () => {
        option?.click()
      })
      await flush()
      const labels = [...container.querySelectorAll("label")].map(
        (label) => label.textContent ?? "",
      )
      // Local embedder: no key, no base URL, no account id.
      expect(labels.some((text) => text.includes("API key"))).toBe(false)
      expect(labels.some((text) => text.startsWith("Base URL"))).toBe(false)
      // Local cannot host the custom VLM — source switches to OpenCode.
      expect(hidden("viking-vlm-source")?.value).toBe("opencode")
      const dimension = [
        ...container.querySelectorAll<HTMLInputElement>("input"),
      ].find((input) => input.type === "number")
      expect(dimension?.value).toBe("512")
    } finally {
      await cleanup()
    }
  })

  test("save carries the embed provider and account id", async () => {
    // Rendered first with the stub fetch, then the PUT interceptor is
    // layered on top (renderViking installs its own stub).
    const { container, cleanup } = await renderViking({
      ...SAVED,
      embedProvider: "cloudflare-workers-ai",
      embedAccountId: "acct-7",
      embedModel: "@cf/qwen/qwen3-embedding-0.6b",
      embedDimension: 1024,
      vlmModel: "@cf/mistralai/mistral-small-3.1-24b-instruct",
      vlmSource: "custom",
    })
    const bodies: string[] = []
    const putFetch = globalThis.fetch
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/viking") && init?.method === "PUT") {
        bodies.push(String(init.body))
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true }), { status: 200 }),
        )
      }
      return putFetch(input, init)
    }) as typeof fetch
    try {
      const button = [...container.querySelectorAll("button")].find((btn) =>
        (btn.textContent ?? "").includes("Save"),
      )
      expect(button).toBeTruthy()
      expect(button?.disabled).toBe(false)
      await act(async () => {
        button?.click()
      })
      await flush()
      expect(bodies).toHaveLength(1)
      const body = JSON.parse(bodies[0] ?? "{}")
      expect(body.embedProvider).toBe("cloudflare-workers-ai")
      expect(body.embedAccountId).toBe("acct-7")
      expect(body.embedModel).toBe("@cf/qwen/qwen3-embedding-0.6b")
    } finally {
      globalThis.fetch = putFetch
      await cleanup()
    }
  })

  test("team mode locks the form for members and points admins to the Team tab without waking OpenCode", async () => {
    let modelFetches = 0
    const memberView = await renderViking(
      {
        ...SAVED,
        embedProvider: "cloudflare-workers-ai",
        embedAccountId: "acct-team",
        embedModel: "@cf/qwen/qwen3-embedding-0.6b",
        embedDimension: 1024,
        vlmSource: "opencode",
        vlmProvider: "openai",
        vlmModel: "gpt-5-codex",
      },
      {
        teamMode: "team",
        isAdmin: false,
        onModels: () => {
          modelFetches += 1
        },
      },
    )
    try {
      expect(memberView.container.textContent ?? "").toContain(
        "Managed by your admin",
      )
      const saveButtons = [
        ...memberView.container.querySelectorAll("button"),
      ].filter((btn) => (btn.textContent ?? "").includes("Save"))
      expect(saveButtons).toHaveLength(0)
      expect(modelFetches).toBe(0)
    } finally {
      await memberView.cleanup()
    }

    const adminView = await renderViking(
      {
        ...SAVED,
        embedProvider: "cloudflare-workers-ai",
        embedAccountId: "acct-team",
        embedModel: "@cf/qwen/qwen3-embedding-0.6b",
        embedDimension: 1024,
        vlmSource: "custom",
        vlmModel: "@cf/thinkingmachines/inkling-2-small",
      },
      { teamMode: "team", isAdmin: true },
    )
    try {
      expect(adminView.container.textContent ?? "").toContain(
        "Admin page (Team tab)",
      )
      const saveButtons = [
        ...adminView.container.querySelectorAll("button"),
      ].filter((btn) => (btn.textContent ?? "").includes("Save"))
      expect(saveButtons).toHaveLength(0)
    } finally {
      await adminView.cleanup()
    }
  })
})
