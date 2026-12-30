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
  role: Me["role"] = "admin",
  autoAvailable = true,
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
  const open = window.open
  window.open = () => null
  const calls: string[] = []
  const model = { providerID: "openai", modelID: "mini" }
  const me: Me = {
    id: "wizard",
    email: "admin@localhost",
    language: "fr",
    role,
    model,
    setup: { required: true, step, voiceMode: "off" },
  }
  let failed = true
  globals.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push(`${url} ${init?.body ?? ""}`)
    if (url === "/api/desktop") return Response.json({phase:"running"})
    if (url === "/api/managed-ai") {
      const origin = "https://ai.m2-tech.cloud"
      if (init?.method === "POST") return Response.json({code:"ABC123ABC123",url:`${origin}/#pair=ABC123ABC123.${"a".repeat(43)}`})
      if (init?.method === "PUT" && calls.filter(c => c.includes('"claim"')).length === 1)
        return Response.json({error:"not_approved"}, {status:409})
      return Response.json({origin,editable:true,team:false,connected:init?.method==="PUT",autoAvailable,
        chat:[{id:autoAvailable ? "inkling" : "custom-acme.fast"}],credits:400,plan:autoAvailable ? "payg" : "plus"})
    }
    if (url === "/api/models") return Response.json({ models: [model,{providerID:"open-bot-ai",modelID:autoAvailable ? "obai-auto" : "obai-custom-acme.fast"}] })
    if (url === "/api/setup/laya") {
      if (failed) {
        failed = false
        return Response.json({ error: "unavailable" }, { status: 502 })
      }
      return Response.json({ text: "Enchantée !" })
    }
    if (url === "/api/secrets/vault") return Response.json({slots:[]})
    if (url === "/api/web-search/settings")
      return Response.json({team:false, editable:true, provider:"off", hasKey:false})
    if (url === "/api/keys")
      return Response.json({
        team: { mode: "personal", lockModelPicker: false, lockWatchdog: false },
        catalog: [],
        entries: [],
      })
    if (url === "/api/setup/profile") return Response.json({saved:true})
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
    window.open = open
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
}

test("intro stays until playback ends or is skipped; a failed model check cannot save the default", async () => {
  await walk(async (click, host, calls) => {
    const scene = host.querySelector("canvas")
    await click("Chaleureuse")
    await click("Français")
    await click("Laya")
    await click("Commencer")
    expect(host.textContent).toContain("Moi, c’est Laya")
    await click("Passer l’introduction")
    await click("Continuer")
    await click("Passer")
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

test("both plans carry pairing through a blocked popup; only approval saves Auto without a paid prompt", async () => {
  localStorage.removeItem("setup-guide:wizard")
  await walk(async (click, host, calls) => {
    await click("Reprendre")
    await click("Tout-en-un")
    await click("Abonnement")
    expect(host.querySelector('a[href$="&setup=setup-subscription"]')).toBeTruthy()
    await click("Annuler")
    await click("À la carte")
    expect(host.querySelector('a[href$="&setup=setup-payg"]')).toBeTruthy()
    expect(host.textContent).toContain("ABC123ABC123")
    const { act } = await import("react")
    const resume = () => act(async () => { window.dispatchEvent(new Event("focus")); await Bun.sleep(30) })
    await resume()
    expect(calls.some(c=>c.startsWith("/api/model "))).toBe(false)
    await resume()
    expect(calls.some(c=>c.startsWith("/api/setup/laya"))).toBe(false)
    expect(calls).toContain('/api/model {"providerID":"open-bot-ai","modelID":"obai-auto"}')
  }, "chat")
})

test("pairing with a custom model and no Workers AI never selects Auto", async () => {
  localStorage.removeItem("setup-guide:wizard")
  await walk(async (click, host, calls) => {
    await click("Reprendre")
    await click("Tout-en-un")
    await click("Abonnement")
    const { act } = await import("react")
    for (let i = 0; i < 2; i++)
      await act(async () => { window.dispatchEvent(new Event("focus")); await Bun.sleep(30) })
    expect(calls.filter(c => c.includes('"claim"'))).toHaveLength(2)
    expect(host.textContent).toContain("Auto est indisponible")
    expect(calls.some(c => c.startsWith("/api/model "))).toBe(false)
  }, "chat", "admin", false)
})

test("guide and voice are independent and the selected guide reaches setup chat", async () => {
  try {
    await walk(async (click, host, calls) => {
      await click("Professionnelle")
      await click("Français")
      expect(host.textContent).toContain("Elena")
      await click("Voix masculine")
      await click("Commencer")
      expect(host.textContent).toContain("Je suis Ero")
      expect(host.textContent).not.toContain("[pause]")
      await click("Passer l’introduction")
      await click("Continuer")
      await click("Passer")
      await click("Tester mon modèle actuel")
      await click("Tester et utiliser")
      expect(calls.find(c => c.startsWith("/api/setup/laya "))).toContain('"guide":"Ero"')
      expect(calls.find(c => c.startsWith("/api/setup/laya "))).toContain('"variant":"male"')
    })
    await walk(async (click, host) => {
      expect(host.querySelector('[aria-pressed=true].ly-choice')?.textContent).toContain("Professionnelle")
      await click("Créative")
      await click("Français")
      expect(host.textContent).toContain("Voix masculine")
      await click("Commencer")
      expect(host.textContent).toContain("Salut, moi c’est Yuri")
    })
  } finally { localStorage.removeItem("setup-guide:wizard") }
})

test("guided setup opens the search provider picker separately from the key vault", async () => {
  await walk(async (click, host, calls) => {
    await click("Reprendre")
    await click("Recherche Web")
    expect(host.textContent).toContain("Brave Search")
    expect(host.textContent).toContain("Cloudflare Web Search")
    expect(host.querySelector('select')?.closest('[data-ob-ui-protected="true"]')).toBeTruthy()
    await click("Coffre de clés")
    expect(host.textContent).not.toContain("Brave Search")
    expect(calls.filter(c => c.startsWith("/api/web-search/settings"))).toHaveLength(1)
  }, "keys")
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
    for (let i = 0; i < 6; i++) await click("Plus tard")
    expect(host.textContent).toContain("À bientôt")
    await click("Découvrir open-bot")
    expect(calls.some((c) => c.includes('"completed":true'))).toBe(true)
    expect(calls).toContain("home")
    expect(calls.some((c) => c.startsWith("/api/tts"))).toBe(false)
  }, "chat")
})

test("members select their own language and explicitly save only answered questions", async () => {
  await walk(async (click,host,calls) => {
    await click("Professionnelle")
    await click("English")
    await click("Elena")
    await click("Begin with Elena")
    await click("Skip introduction")
    await click("Continue")
    await click("Get started")
    await click("Skip")
    expect(host.querySelector("[data-narration]")?.getAttribute("data-narration")).toBe("/first-login/Elena/interests-en.mp3")
    await click("Skip")
    await click("Skip")
    await click("Every day")
    await click("Continue")
    await click("Brief answers")
    await click("Continue")
    await click("Back")
    await click("Skip")
    await click("Skip")
    await click("Later")
    await click("Text only")
    await click("Continue")
    expect(calls.join()).not.toContain("Every day")
    expect(calls.join()).toContain('"assistant":{"guide":"Ero","variant":"female","lang":"en"}')
    await click("Save to OpenViking")
    expect(calls.filter(c=>c.startsWith("/api/setup/profile"))).toEqual(['/api/setup/profile {"answers":{"familiarity":"Every day"}}'])
    expect(host.textContent).toContain("Preferences saved")
    await click("Continue")
    expect(host.querySelector("[data-stage=media]")).toBeTruthy()
  },"welcome","user")
}, 10000)
