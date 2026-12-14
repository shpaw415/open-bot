import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { Me } from "./api"

const ownsDom = !GlobalRegistrator.isRegistered
if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister()
})

async function walk(
  check: (
    click: (name: string) => Promise<void>,
    host: HTMLElement,
    calls: string[],
  ) => Promise<void>,
  step = "welcome",
) {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { SetupWizard } = await import("./Setup")
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const original = globalThis.fetch
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  const calls: string[] = []
  const model = { providerID: "openai", modelID: "mini" }
  const me: Me = {
    id: "wizard",
    email: "admin@localhost",
    language: "fr",
    role: "admin",
    model,
    setup: { required: true, step, voiceMode: "off" },
  }
  let failed = true
  globals.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push(`${url} ${init?.body ?? ""}`)
    if (url === "/api/models") return Response.json({ models: [model] })
    if (url === "/api/setup/laya") {
      if (failed) {
        failed = false
        return Response.json({ error: "unavailable" }, { status: 502 })
      }
      return Response.json({ text: "Enchantée !" })
    }
    if (url === "/api/keys")
      return Response.json({
        team: { mode: "personal" },
        catalog: [],
        entries: [],
      })
    if (url === "/api/me")
      return Response.json({ ...me, setup: { required: false } })
    return Response.json({ ok: true })
  }) as typeof fetch
  async function click(name: string) {
    const el = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes(name),
    )
    if (!el || el.disabled)
      throw Error(`Missing action: ${name} in ${host.textContent}`)
    await act(async () => {
      el.click()
      await Bun.sleep(name === "Découvrir open-bot" ? 1050 : 240)
    })
  }
  try {
    await act(async () =>
      root.render(
        <SetupWizard
          me={me}
          onExit={(_, chat) => {
            calls.push(chat ? "chat" : "home")
          }}
        />,
      ),
    )
    await check(click, host, calls)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = original
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
}

test("intro stays until playback ends or is skipped; a failed model check cannot save the default", async () => {
  await walk(async (click, host, calls) => {
    const scene = host.querySelector("canvas")
    await click("Commencer")
    expect(host.textContent).toContain("Bonjour maître")
    await click("Passer l’introduction")
    await click("Continuer")
    expect(host.querySelector("canvas")).toBe(scene)
    await click("Tester mon modèle actuel")
    await click("Tester et utiliser")
    expect(host.textContent).toContain("Pas de réponse")
    expect(calls.some((c) => c.startsWith("/api/model "))).toBe(false)
    await click("Tester et utiliser")
    expect(host.textContent).toContain("Enchantée")
    expect(calls.some((c) => c.startsWith("/api/model "))).toBe(true)
    await click("Choisir une voix")
    expect(host.textContent).toContain("Voix du navigateur")
  })
})

test("resume, persist voice and skips, then finish without a configured chat model", async () => {
  await walk(async (click, host, calls) => {
    await click("Reprendre")
    await click("Plus tard")
    await click("Voix du navigateur")
    await click("Continuer")
    expect(
      calls.some(
        (c) =>
          c.includes('"voiceMode":"browser"') &&
          c.includes('"skipped":["chat"]'),
      ),
    ).toBe(true)
    await click("Retour")
    await click("Texte seulement")
    await click("Continuer")
    for (let i = 0; i < 5; i++) await click("Plus tard")
    expect(host.textContent).toContain("À bientôt")
    await click("Découvrir open-bot")
    expect(calls.some((c) => c.includes('"completed":true'))).toBe(true)
    expect(calls).toContain("home")
    expect(calls.some((c) => c.startsWith("/api/tts"))).toBe(false)
  }, "chat")
})
