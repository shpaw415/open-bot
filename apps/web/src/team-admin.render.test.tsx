import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { dirtyForms } from "./dirty-form"
import { modelEvents } from "./model-events.fixture"

const ownDom = !GlobalRegistrator.isRegistered
if (ownDom) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
const { TeamTab } = await import("./admin/TeamTab")
afterAll(async () => {
  if (ownDom) await GlobalRegistrator.unregister()
})

async function fixture(check: (writes: unknown[]) => Promise<void>) {
  const original = globalThis.fetch
  const events = modelEvents()
  const writes: unknown[] = []
  const projects = [{
    id: "a", slug: "alpha", name: "Alpha", visibility: "restricted",
    description: "", uri: "viking://resources/projects/alpha", archivedAt: null as number | null,
    members: [{ userId: "m", email: "maya@example.org", role: "editor" }],
  }]
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const settings = {
    mediaSnapshotCapMb: 1024,
    mediaSnapshotUsedBytes: 0,
    mediaVaultCapMb: 3072,
    mediaVaultUsedBytes: 0,
    desktopDiskMaxGb: 0,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.body) writes.push(JSON.parse(String(init.body)))
    if (init?.method === "DELETE") writes.push(String(input))
    if (String(input).endsWith("/team/viking/projects/a") && init?.method === "PATCH") {
      const change = JSON.parse(String(init.body))
      const project = projects[0]
      if (!project) throw new Error("Missing Alpha")
      if ("archived" in change) project.archivedAt = change.archived ? 42 : null
      if ("visibility" in change) project.visibility = change.visibility
      return Response.json({ project })
    }
    if (String(input).endsWith("/team/viking/projects")) {
      if (!init?.body) return Response.json({ active: false, projects })
      const project = {
        ...JSON.parse(String(init.body)), id: "b", archivedAt: null, members: [],
      }
      projects.push(project)
      return Response.json({ project, upstreamProvisioned: false })
    }
    if (String(input).endsWith("/settings"))
      return Response.json({
        ...settings,
        ...(init?.body ? JSON.parse(String(init.body)) : {}),
      })
    if (String(input).endsWith("/quotas"))
      return Response.json({ default: null, behavior: "block", users: [] })
    if (String(input).endsWith("/keys"))
      return Response.json({ keys: [{ slug: "one", hasKey: true }] })
    if (String(input).includes("/model-inventory")) {
      const provider = new URL(String(input), "http://localhost").searchParams.get("provider")
      return Response.json({ status: "builtin", models: [], source: provider === "old" ? "saved" : provider === "shared" ? "vault" : "none", hasAccountId: false })
    }
    return Response.json({
      config: { mode: "personal", providers: { image: { provider: "old", model: "same" } } },
      secrets: { image: { fields: { apiKey: true } } },
      providerCatalogs: { image: ["old", "new", "shared"].map(id => ({
        id, label: id, defaultModel: "same", allowCustomModel: true, models: [],
        fields: [{ key: "apiKey", label: "Image key", secret: true, required: true }],
      })) },
      keys: [],
      catalog: ["one", "two"].map((id) => ({
        id,
        label: id,
        usedBy: [],
        fields: [{ id: "apiKey", label: "Key", secret: true }],
      })),
    })
  }) as typeof fetch
  try {
    await act(async () =>
      root.render(
        <TeamTab
          adminBusy={false}
          onFactoryReset={async () => {
            throw new Error("Unexpected reset")
          }}
        />,
      ),
    )
    await check(writes)
  } finally {
    await act(async () => root.unmount())
    events.restore()
    host.remove()
    globalThis.fetch = original
  }
}
async function expand(name: string) {
  const panel = [...document.querySelectorAll("details")].find((el) =>
    el.querySelector("summary")?.textContent?.startsWith(name),
  )
  if (!panel) throw new Error(name)
  await act(async () => {
    panel.open = true
    panel.dispatchEvent(new Event("toggle"))
  })
  return [...panel.querySelectorAll("input")]
}
function button(text: string) {
  const el = [...document.querySelectorAll("button")].find(
    (node) => node.textContent === text,
  )
  if (!el) throw new Error(text)
  return el
}
async function edit(input: HTMLInputElement | undefined, value: string) {
  if (!input) throw new Error("Missing input")
  await act(async () => {
    // React may have loaded before happy-dom in the combined Bun suite.
    const key = Object.keys(input).find((k) => k.startsWith("__reactProps$"))
    if (!key) throw new Error("Missing React input props")
    input.value = value
    const props = Reflect.get(input, key)
    props.onChange({ currentTarget: input, target: input })
  })
}
test("provider switch requires a replacement, relocks vault, and sends an equal model without leaking the draft", () =>
  fixture(async (writes) => {
    await expand("Shared provider settings")
    const inputs = await expand("Image generation")
    const pick = async (id: string) => {
      await act(async () => inputs.find(i => i.hasAttribute("aria-haspopup"))!.click())
      await act(async () => document.querySelector<HTMLElement>(`[role=option][e-value="${id}"]`)!.click())
    }
    await pick("new")
    expect(button("Save Image generation").disabled).toBe(true)
    await edit(document.querySelector<HTMLInputElement>('input[type=password]')!, "new-only")
    expect(document.body.textContent).toContain("Save credentials to refresh models")
    expect(button("Save Image generation").disabled).toBe(false)
    await pick("shared")
    expect(document.body.textContent).not.toContain("Save credentials to refresh models")
    expect(document.body.textContent).toContain("Using the vault key")
    const toggle = [...document.querySelectorAll("label")]
      .find(label => label.textContent === "Override API key")!.querySelector("input")!
    await act(async () => toggle.click())
    expect(document.querySelector<HTMLInputElement>('input[type=password]')!.value).toBe("")
    await edit(document.querySelector<HTMLInputElement>('input[type=password]')!, "discard")
    await act(async () => toggle.click())
    await act(async () => button("Save Image generation").click())
    expect(writes).toEqual([{ providers: { image: { provider: "shared", accountId: null, model: "same" } } }])
  }))

test("saving one shared key sends its own credential and preserves unrelated drafts", () =>
  fixture(async (writes) => {
    await expand("Shared keys")
    const [one] = await expand("one"),
      [two] = await expand("two")
    await edit(one, "example-a")
    await edit(two, "example-b")
    expect(dirtyForms.hasDirty()).toBe(true)
    expect(button("Import my keys and settings").disabled).toBe(true)
    await act(async () => button("Save one key").click())
    expect(writes).toEqual([{ slug: "one", apiKey: "example-a" }])
    expect(one?.value).toBe("")
    expect(two?.value).toBe("example-b")
    await act(async () => button("Cancel").click())
    expect(dirtyForms.hasDirty()).toBe(false)
  }))
test("storage rejects tiny sizes and requires confirmation before clearing, preserving other drafts", () =>
  fixture(async (writes) => {
    const [snapshots, vault] = await expand("Host storage")
    await edit(vault, "6")
    await edit(snapshots, "0.0001")
    await act(async () => button("Save Chat snapshots").click())
    expect(writes).toEqual([])
    await edit(snapshots, "0")
    await act(async () => button("Save Chat snapshots").click())
    expect(writes).toEqual([])
    await act(async () => button("Disable and clear").click())
    expect(writes).toEqual([{ mediaSnapshotCapMb: 0 }])
    expect(vault?.value).toBe("6")
  }))

test("team voice renders per-side tests only when active, clean, and not busy", async () => {
  const original = globalThis.fetch
  const events = modelEvents()
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const voiceProviders = [
    {
      id: "cloudflare-stt",
      label: "Cloudflare Workers AI",
      kind: "stt",
      vaultSlug: "cloudflare",
      fields: [
        { key: "accountId", label: "Account ID", placeholder: "Account", required: true },
        { key: "apiKey", label: "API token", placeholder: "Token", required: true, secret: true },
      ],
      models: [{ id: "@cf/openai/whisper-large-v3-turbo", label: "Whisper Large v3 Turbo" }],
      defaultModel: "@cf/openai/whisper-large-v3-turbo",
      voices: null,
      defaultVoice: "",
    },
    {
      id: "xai-tts",
      label: "xAI (Grok Voice)",
      kind: "tts",
      vaultSlug: "xai",
      fields: [{ key: "apiKey", label: "API key", placeholder: "Key", required: true, secret: true }],
      models: [],
      defaultModel: "",
      voices: null,
      defaultVoice: "",
    },
  ]
  let mode: "team" | "personal" = "team"
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/settings"))
        return Response.json({
          mediaSnapshotCapMb: 1024,
          mediaSnapshotUsedBytes: 0,
          mediaVaultCapMb: 3072,
          mediaVaultUsedBytes: 0,
          desktopDiskMaxGb: 0,
        })
      if (url.endsWith("/quotas"))
        return Response.json({ default: null, behavior: "block", users: [] })
      if (url.includes("/model-inventory")) {
        const kind = new URL(url, "http://localhost").searchParams.get("kind")
        return Response.json(
          kind === "stt"
            ? { status: "live", models: [{ id: "@cf/openai/whisper-large-v3-turbo" }], source: "vault", hasVaultKey: true, hasAccountId: true, updatedAt: null }
            : { status: "missing", models: [], source: "none", hasVaultKey: false, hasAccountId: false, updatedAt: null },
        )
      }
      return Response.json({
        config: {
          mode,
          providers: {
            voice: {
              sttProvider: "cloudflare-stt",
              sttModel: "@cf/openai/whisper-large-v3-turbo",
              ttsProvider: "xai-tts",
            },
          },
        },
        secrets: {},
        voiceProviders,
        providerCatalogs: {},
        keys: [{ slug: "cloudflare", hasKey: true }],
        catalog: [],
      })
    },
    { preconnect: original.preconnect },
  )
  try {
    await act(async () =>
      root.render(
        <TeamTab
          adminBusy={false}
          onFactoryReset={async () => {}}
        />,
      ),
    )
    await expand("Shared provider settings")
    await expand("Voice")
    // STT is ready via team vault while TTS is missing its key -> only mic test renders.
    expect(document.body.textContent).toContain("Test microphone")
    expect(document.body.textContent).not.toContain("Test playback")

    // Busy hides VoiceTests.
    await act(async () =>
      root.render(
        <TeamTab
          adminBusy={true}
          onFactoryReset={async () => {}}
        />,
      ),
    )
    expect(document.body.textContent).not.toContain("Test microphone")

    // Unbusy restores VoiceTests; editing hides tests and prompts to save/cancel.
    await act(async () =>
      root.render(
        <TeamTab
          adminBusy={false}
          onFactoryReset={async () => {}}
        />,
      ),
    )
    expect(document.body.textContent).toContain("Test microphone")
    const ttsKey = document.querySelectorAll<HTMLInputElement>('input[type="password"]')[1]
    await edit(ttsKey, "draft-key")
    expect(document.body.textContent).not.toContain("Test microphone")
    expect(document.body.textContent).toContain("Save or cancel changes before testing.")
    await act(async () => button("Cancel").click())

    // Personal mode shows the Team-mode note instead of live test buttons.
    mode = "personal"
    await act(async () => root.unmount())
    const root2 = createRoot(host)
    try {
      await act(async () =>
        root2.render(
          <TeamTab
            adminBusy={false}
            onFactoryReset={async () => {}}
          />,
        ),
      )
      await expand("Shared provider settings")
      await expand("Voice")
      expect(document.body.textContent).not.toContain("Test microphone")
      expect(document.body.textContent).toContain(
        "Saved for Team mode. Switch to Team mode above to activate and test these shared providers.",
      )
    } finally {
      await act(async () => root2.unmount())
    }
  } finally {
    events.restore()
    host.remove()
    globalThis.fetch = original
  }
})


test("Team exposes creation directly and reveals membership controls after creation", () =>
  fixture(async (writes) => {
    expect(button("Manage projects").getAttribute("aria-expanded")).toBe("false")
    await act(async () => button("New team project").click())
    const field = (placeholder: string) => {
      const input = document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)
      if (!input) throw new Error(`Missing field ${placeholder}`)
      return input
    }
    expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("New team project")
    await edit(field("Acme API"), "Alpha")
    expect(button("Create").disabled).toBe(true)
    expect(document.body.textContent).toContain("already uses this folder")
    await edit(field("Acme API"), "Admin")
    expect(button("Create").disabled).toBe(true)
    expect(document.body.textContent).toContain("reserved")
    await edit(field("Acme API"), "Équipe Café")
    expect(field("acme-api").value).toBe("equipe-cafe")
    expect(document.body.textContent).toContain("~/workspace/shared/equipe-cafe")
    await edit(field("acme-api"), "bad folder")
    expect(field("acme-api").getAttribute("aria-invalid")).toBe("true")
    expect(button("Create").disabled).toBe(true)
    await edit(field("acme-api"), "custom-folder")
    await edit(field("Acme API"), "Café")
    await act(async () => button("Create").click())
    expect(writes).toEqual([{
      slug: "custom-folder", name: "Café", description: "", visibility: "restricted",
    }])
    expect(button("Hide projects").getAttribute("aria-expanded")).toBe("true")
    expect(document.body.textContent).toContain("Members (0)")
    const search = field("Name, folder or member email")
    await edit(search, "cafe")
    expect(document.body.textContent).toContain("Café")
    expect(document.body.textContent).not.toContain("maya@example.org")
    await edit(search, "maya@")
    expect(document.body.textContent).toContain("Alpha")
    expect(document.body.textContent).not.toContain("Members (0)")
  }))

test("management keeps changes behind named confirmations and filters archived projects", () =>
  fixture(async (writes) => {
    const click = (label: string) => act(async () => button(label).click())
    const confirm = () => act(async () => {
      const submit = document.querySelector<HTMLButtonElement>('.project-form button[type="submit"]')
      if (!submit) throw new Error("No confirmation")
      submit.click()
    })
    await click("Manage projects")
    expect(document.body.textContent).not.toContain("maya@example.org")
    await click("Manage")
    expect(document.body.textContent).toContain("maya@example.org")
    const role = document.querySelector<HTMLSelectElement>('select[aria-label="Role for maya@example.org"]')
    if (!role) throw new Error("Missing member role")
    await act(async () => {
      role.value = "admin"
      role.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await click("Apply")
    await click("Cancel")
    expect(role.value).toBe("editor")
    await click("Remove")
    expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toContain("maya@example.org")
    await click("Cancel")
    await click("Allow company-wide read")
    expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toContain("Alpha")
    expect(writes).toEqual([])
    await confirm()
    expect(writes).toEqual([{ visibility: "company" }])
    expect(document.body.textContent).toContain("Company-wide read")
    await click("Archive")
    await confirm()
    expect(writes[1]).toEqual({archived:true})
    expect(document.body.textContent).toContain("Archived projects are read-only")
    await click("Active 0")
    expect(document.body.textContent).toContain("No matching projects")
    await click("Clear filters")
    await click("Archived 1")
    expect(document.body.textContent).toContain("Alpha")
    await click("Delete")
    const dialog = document.querySelector('[role="dialog"]')
    const detail = document.getElementById(dialog?.getAttribute("aria-describedby") ?? "")
    expect(detail?.textContent).toContain("permanently deletes the shared folder")
    expect(detail?.textContent).toContain("existing project memory will remain")
    await click("Cancel")
    expect(writes).toHaveLength(2)
  }))

test("Host storage submits Block and size together and keeps unrelated media drafts", () =>
  fixture(async (writes) => {
    const inputs = await expand("Host storage")
    await edit(inputs[1], "8")
    await edit(inputs[2], "12")
    const select = inputs.find(i => i.hasAttribute("aria-haspopup"))!
    await act(async () => select.click())
    await act(async () => document.querySelector<HTMLElement>('[role=option][e-value="block"]')!.click())
    expect(document.body.textContent).toContain("prepare storage")
    await act(async () => button("Save disk settings").click())
    expect(writes).toEqual([{ desktopDiskMaxGb: 12, desktopDiskPolicy: "block" }])
    expect(inputs[1]?.value).toBe("8")
    expect(dirtyForms.hasDirty()).toBe(true)
  }))
