import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

const ownsDom = !GlobalRegistrator.isRegistered
if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister()
})

const providers = (plus: boolean) => [
  {
    id: "workers-ai",
    plus: false,
    available: true,
    models: ["inkling", "mistral"],
  },
  { id: "openai", plus: true, available: plus, models: ["gpt-5"] },
  {
    id: "openrouter",
    plus: true,
    available: plus,
    models: ["glm-5.4", "claude-haiku-4.5"],
  },
]

async function render(respond: (body: Record<string, unknown>) => Response) {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { ManagedAI } = await import("./ManagedAI")
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const original = globalThis.fetch
  const puts: Record<string, unknown>[] = []
  let changed = 0
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (init?.method === "PUT") puts.push(body)
    return respond(body)
  }) as typeof fetch
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
    })
  await act(async () =>
    root.render(
      <ManagedAI
        fr={false}
        onChanged={() => {
          changed++
        }}
      />,
    ),
  )
  await settle()
  const radio = (label: string) =>
    [...host.querySelectorAll<HTMLInputElement>("input[type=radio]")].find(
      (input) => input.closest("label")?.textContent?.startsWith(label),
    )!
  return {
    host,
    puts,
    radio,
    settle,
    changed: () => changed,
    async click(label: string) {
      await act(async () => radio(label).click())
      await settle()
    },
    async cleanup() {
      await act(async () => root.unmount())
      host.remove()
      globalThis.fetch = original
      globals.IS_REACT_ACT_ENVIRONMENT = previous
    },
  }
}

const base = {
  team: false,
  editable: true,
  origin: "https://ai.m2-tech.cloud",
  connected: true,
  plan: "plus",
  credits: 9,
  chat: [{ id: "inkling" }],
}

test("connected accounts can switch the chat provider from the dashboard", async () => {
  let provider = "all"
  const view = await render((body) => {
    if (body.action === "provider") provider = String(body.provider)
    return Response.json({ ...base, provider, providers: providers(true) })
  })
  try {
    expect(view.host.textContent).toContain("Model provider")
    expect(view.radio("All providers").checked).toBe(true)
    expect(view.host.textContent).toContain("OpenRouter · 2 models")
    await view.click("OpenAI")
    expect(view.puts).toEqual([
      { action: "provider", provider: "openai", suite: false, team: false },
    ])
    expect(view.radio("OpenAI").checked).toBe(true)
    expect(view.changed()).toBe(1)
  } finally {
    await view.cleanup()
  }
})

test("a custom provider can be selected by its public ID", async () => {
  const view = await render(body => Response.json({ ...base,
    provider: body.provider ?? "all", autoAvailable: false,
    providers: [{ id: "custom-acme", plus: true, available: true, models: ["custom-acme.fast"] }],
  }))
  try {
    await view.click("custom-acme")
    expect(view.puts).toEqual([{ action: "provider", provider: "custom-acme", suite: false, team: false }])
    expect(view.radio("custom-acme").checked).toBe(true)
  } finally {
    await view.cleanup()
  }
})

test("Plus providers stay locked on other plans and a refusal is explained", async () => {
  const view = await render((body) =>
    body.action === "provider"
      ? Response.json({ error: "plus_required" }, { status: 403 })
      : Response.json({
          ...base,
          plan: "basic",
          provider: "workers-ai",
          providers: providers(false),
        }),
  )
  try {
    expect(view.radio("OpenAI").disabled).toBe(true)
    expect(view.host.textContent).toContain("OpenAI · 1 model · Plus required")
    await view.click("All providers")
    expect(view.host.querySelector("[role=alert]")?.textContent).toBe(
      "This provider requires an active Plus plan.",
    )
    expect(view.radio("Cloudflare Workers AI").checked).toBe(true)
    expect(view.changed()).toBe(0)
  } finally {
    await view.cleanup()
  }
})

test("the picker stays hidden when the portal has no provider endpoint", async () => {
  const view = await render(() => Response.json(base))
  try {
    expect(view.host.textContent).not.toContain("Model provider")
    expect(view.host.querySelectorAll("input[type=radio]").length).toBe(0)
  } finally {
    await view.cleanup()
  }
})
