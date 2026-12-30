import { GlobalRegistrator } from "@happy-dom/global-registrator"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterAll, afterEach, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { Question } from "./AgentQuestions"
import type { Me } from "./api"
import { Config } from "./Config"
import {
  DashboardLanguageProvider,
  DashboardTextProvider,
  useDashboardText,
} from "./dashboard-language"
import { CustomSkills } from "./CustomSkills"
import { McpView } from "./McpView"
import { SecureSignIn } from "./SecureSignIn"
import { formatAgo } from "./time"
import { Hardware } from "./Hardware"
import { Help, helpResults } from "./Help"
import { configLabels } from "./routes"
import { runSearch, searchNavEntries, searchThreadEntries } from "./search"
import { PERSONAL_TEAM, resetTeamModeCache } from "./team"
import { formatTrail, resolveTourLocation } from "./tour-location"
import { translator } from "./translate"
import { english, french } from "./translations"

const pack = {
  name: "Español",
  code: "es",
  pluginId: "dashboard-es",
  messages: {
    "nav.home": "Inicio",
    "nav.settings": "Configuración",
    "help.search": "Buscar en la ayuda",
  },
}
const id = "dashboard-es:revision:es"
const original = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket }
let root: Root
const oldLang = document.documentElement.lang

afterEach(async () => {
  if (root) await act(async () => root.unmount())
  document.body.replaceChildren()
  document.documentElement.lang = oldLang
  Object.assign(globalThis, original)
  resetTeamModeCache()
})

afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

function mount() {
  const host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
  return host
}

function Probe() {
  const { NAV, SEARCH, tr } = useDashboardText()
  return (
    <>
      <output aria-label={SEARCH.ariaLabel}>
        {NAV.home} · {NAV.settings}
      </output>
      <Help en={!tr.fr} go={() => {}} onNewThread={() => {}} />
    </>
  )
}

test("changing the built-in language and a partial translation preserves a live draft", async () => {
  const host = mount()
  const render = async (base: string, withPack = false) => {
    await act(async () =>
      root.render(
        <DashboardTextProvider base={base} pack={withPack ? pack : null}>
          <Probe />
        </DashboardTextProvider>,
      ),
    )
  }
  await render("fr")
  expect(host.textContent).toContain("Accueil · Paramètres")
  expect(host.textContent).toContain("Premiers pas")
  const input = host.querySelector<HTMLInputElement>("input")!
  expect(input.getAttribute("aria-label")).toBe("Rechercher dans l’aide")
  // Bun can load React DOM before registering happy-dom.
  const props = Object.keys(input).find((k) => k.startsWith("__reactProps$"))!
  await act(async () => {
    input.value = "Paramètres {0}"
    Reflect.get(input, props).onChange({ currentTarget: input, target: input })
  })
  expect(host.textContent).toContain("Aucun résultat")
  await render("en")
  expect(document.documentElement.lang).toBe("en")
  expect(host.textContent).toContain("Home · Settings")
  expect(host.querySelector("output")?.getAttribute("aria-label")).toMatch(
    /^Search destinations/,
  )
  expect(input.getAttribute("aria-label")).toBe("Search help")
  await render("en", true)
  expect(document.documentElement.lang).toBe("es")
  expect(input.getAttribute("aria-label")).toBe("Buscar en la ayuda")
  expect(host.querySelector("input")).toBe(input)
  expect(input.value).toBe("Paramètres {0}")
  expect(host.textContent).toContain("Inicio · Configuración")
  expect(host.querySelector("h1")?.textContent).toBe("Help")
  await render("fr", true)
  expect(host.querySelector("h1")?.textContent).toBe("Aide")
  await render("fr")
  expect(document.documentElement.lang).toBe("fr")
})

test("navigation, tours and search use translated labels without rewriting content", () => {
  const en = translator("en", pack)
  const fr = translator("fr")
  const nav = searchNavEntries("admin", true, en)
  for (const [alias, target] of [
    ["Paramètres", "config"],
    ["Accueil", "home"],
    ["Aide", "help"],
    ["Bureau", "desktop"],
    ["Services IA", "config:providers"],
  ] as const) {
    const matches = runSearch(alias, nav, 24, en).flatMap((g) => g.items)
    expect(matches.some((m) => m.id === "nav:" + target)).toBe(true)
  }
  expect(
    runSearch("AI services", searchNavEntries("admin", true, fr), 24, fr)
      .flatMap((g) => g.items)
      .some((m) => m.id === "nav:config:providers"),
  ).toBe(true)
  const actions = helpResults("", true, fr).flatMap((s) =>
    s.guides.map((g) => g.action),
  )
  expect(actions).toContain("Ouvrir Utilisateurs")
  expect(actions).toContain("Ouvrir Équipe")
  expect(configLabels(en).CONFIG_TAB_LABELS.providers).toBe("AI services")
  expect(configLabels(fr).CONFIG_TAB_LABELS.providers).toBe("Services IA")
  expect(
    runSearch("inicio", searchNavEntries("user", false, en), 24, en)[0]
      ?.items[0]?.title,
  ).toBe("Inicio")
  expect(
    searchThreadEntries([{ id: "x", title: "Accueil" }], en)[0]?.title,
  ).toBe("Accueil")
  expect(en("Ouvrir {0}", "Accueil {1}")).toBe("Open Accueil {1}")
  expect(fr("Save")).toBe("Enregistrer")
  expect(en("Enregistrer")).toBe("Save")
  expect(
    formatTrail(
      resolveTourLocation("/config/language", false, { uiFr: false }).trail,
    ),
  ).toBe("Settings › Account and preferences › Language")
})

test("the real Settings picker applies a personal translation, resets and rejects stale reads", async () => {
  const host = mount()
  let socket: Socket | undefined
  class Socket {
    onmessage?: (event: { data: string }) => void
    constructor() {
      socket = this
    }
    close() {}
  }
  const changes: string[] = []
  let selection = ""
  let enabled = true
  let account = "one"
  let hold = false
  let release: (() => void) | undefined
  Object.assign(globalThis, {
    WebSocket: Socket,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path === "/api/keys") return Response.json({ team: PERSONAL_TEAM })
      if (path !== "/api/plugins/language")
        return Response.json({}, { status: 404 })
      if (init?.method === "PUT") {
        selection = JSON.parse(String(init.body)).selection
        changes.push(selection)
      }
      const res = Response.json({
        account,
        selection: enabled ? selection : "",
        language: enabled && selection ? pack : null,
        options: enabled
          ? [{ id, code: "es", name: pack.name, pluginId: pack.pluginId }]
          : [],
      })
      if (hold)
        await new Promise<void>((resolve) => {
          release = resolve
        })
      return res
    },
  })
  const render = async () =>
    act(async () =>
      root.render(
        <DashboardLanguageProvider key={account} account={account} base="en">
          <Config
            me={{ id: account, language: "en", role: "user" } as Me}
            tab="language"
            onTab={() => {}}
            onChanged={() => {}}
          />
          <Probe />
        </DashboardLanguageProvider>,
      ),
    )
  const trigger = () =>
    host
      .querySelector<HTMLInputElement>('input[name="dashboard-language"]')!
      .parentElement!.querySelector<HTMLInputElement>(
        'input:not([type="hidden"])',
      )!
  const select = async (text: string) => {
    await act(async () => trigger().click())
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((o) => o.textContent === text)
    expect(option).toBeDefined()
    await act(async () => option!.click())
    const save = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Save" && !b.disabled,
    )!
    expect(save).toBeDefined()
    await act(async () => save.click())
  }
  const refresh = async () =>
    act(async () => {
      socket!.onmessage?.({ data: JSON.stringify({ type: "plugins.changed" }) })
    })
  await render()
  expect(host.textContent).toContain("My dashboard")
  expect(trigger().value).toBe("Use instance language")
  expect(changes).toEqual([])
  await select("Español (es) · dashboard-es")
  expect(trigger().value).toBe("Español (es) · dashboard-es")
  expect(host.textContent).toContain("Inicio · Configuración")
  expect(host.textContent).toContain("Entire instance")
  await select("Use instance language")
  expect(host.textContent).toContain("Home · Settings")
  expect(changes).toEqual([id, ""])
  selection = id
  hold = true
  await refresh()
  expect(release).toBeDefined()
  enabled = false
  hold = false
  await refresh()
  await act(async () => release!())
  expect(host.textContent).toContain("Home · Settings")
  expect(host.querySelector('input[name="dashboard-language"]')).toBeNull()
  enabled = true
  await refresh()
  expect(host.textContent).toContain("Inicio · Configuración")
  account = "two"
  selection = ""
  await render()
  expect(host.textContent).toContain("Home · Settings")
  expect(changes).toEqual([id, ""])
})

test("language changes update Hardware labels without issuing a desktop wake", async () => {
  const host = mount()
  const calls: string[] = []
  Object.assign(globalThis, {
    fetch: async (url: RequestInfo | URL) => {
      calls.push(String(url))
      return Response.json({
        phase: "running",
        sample: {
          at: Date.now(),
          diskUsed: 1024,
          diskTotal: 4096,
          memUsed: 1024,
          memMax: 4096,
          cpuPercent: 0,
          cpuMaxPercent: 100,
        },
        diskMaxBytes: null,
        history: [],
      })
    },
  })
  const render = async (base: string, partial = false) =>
    act(async () =>
      root.render(
        <DashboardTextProvider base={base} pack={partial ? pack : null}>
          <Hardware />
        </DashboardTextProvider>,
      ),
    )
  await render("en")
  expect(host.textContent).toContain("host filesystem size")
  await render("fr")
  expect(host.textContent).toContain("Disque")
  expect(host.textContent).toContain("taille du système de fichiers hôte")
  await render("fr", true)
  await render("en")
  expect(calls).toEqual(["/api/hardware"])
})

test("relative times follow the built-in language", () => {
  const now = Date.now()
  expect(formatAgo(now, now, true)).toBe("à l’instant")
  expect(formatAgo(now - 120000, now, true)).toBe("il y a 2 min")
  expect(formatAgo(now - 120000, now)).toBe("2m ago")
})

test("sign-in errors switch languages without replaying sign-in", async () => {
  const host = mount()
  let calls = 0
  Object.assign(globalThis, {
    fetch: async () => {
      calls++
      return Response.json({ state: "forbidden" })
    },
  })
  const item = {
    id: "demo",
    label: "My report",
    expiresAt: Date.now() + 60000,
  } as Question
  const site = {
    origin: "https://example.test",
    report: "Summary",
  } as NonNullable<Question["spec"]["signIn"]>
  const render = (base: string) =>
    act(async () =>
      root.render(
        <DashboardTextProvider base={base}>
          <SecureSignIn item={item} site={site} answered={() => {}} />
        </DashboardTextProvider>,
      ),
    )
  await render("en")
  expect(host.textContent).toContain(
    "Open the dashboard at its official HTTPS address",
  )
  const initial = calls
  await render("fr")
  expect(host.textContent).toContain(
    "Ouvrez le tableau de bord à son adresse HTTPS officielle",
  )
  expect(calls).toBe(initial)
})

test("skills and MCP groups translate without resetting collapsed sections or refetching", async () => {
  const host = mount()
  const reads: string[] = []
  Object.assign(globalThis, {
    WebSocket: class {
      close() {}
    },
    fetch: async (url: RequestInfo | URL) => {
      const path = String(url)
      reads.push(path)
      if (path === "/api/skills")
        return Response.json({
          skills: [
            { name: "my-skill", description: "User text" },
            { name: "seed-skill", description: "Seed", seed: true },
          ],
        })
      if (path === "/api/mcp")
        return Response.json({
          servers: [
            {
              name: "my-tool",
              type: "local",
              status: "connected",
              enabled: true,
            },
          ],
        })
      return Response.json({ dirs: [], items: [], team: PERSONAL_TEAM })
    },
  })
  const render = (base: string) =>
    act(async () =>
      root.render(
        <DashboardTextProvider base={base}>
          <CustomSkills />
          <McpView />
        </DashboardTextProvider>,
      ),
    )
  await render("fr")
  const groups = host.querySelectorAll(
    '[role="region"][aria-label="Non groupé"]',
  )
  expect(groups).toHaveLength(2)
  expect(
    host.querySelector('[role="region"][aria-label="Intégré"]')?.textContent,
  ).toContain("seed-skill")
  expect(host.textContent).toContain("my-skill")
  expect(host.textContent).toContain("my-tool")
  const button = groups[0]!.querySelector<HTMLButtonElement>(
    "button[aria-expanded]",
  )!
  await act(async () => button.click())
  expect(button.getAttribute("aria-expanded")).toBe("false")
  const before = [...reads]
  await render("en")
  expect(
    host.querySelectorAll('[role="region"][aria-label="Ungrouped"]'),
  ).toHaveLength(2)
  expect(button.isConnected).toBe(true)
  expect(button.getAttribute("aria-expanded")).toBe("false")
  expect(reads).toEqual(before)
  await act(async () => button.click())
})

test("built-in translations preserve consequential warnings and protocol markers", () => {
  const en = translator("en")
  const fr = translator("fr")
  const trusted = fr(
    "Trusted APIs only. All desktop processes can call all listed endpoints with any values for the allowed parameters.",
  )
  expect(trusted).toContain("API de confiance")
  expect(trusted).toContain("points d’accès indiqués")
  expect(trusted).toContain(
    "valeurs de leur choix pour les paramètres autorisés",
  )
  const endpoint = fr(
    "Send a real GET request to {0} without a secret? This may wake the desktop and trigger plugin actions. Protected endpoints may reject it.",
    "/demo",
  )
  expect(endpoint).toContain("réveiller le bureau et déclencher des actions")
  expect(endpoint).toContain("peuvent la refuser")
  expect(
    fr(
      "Connection status comes from OpenCode. CLI providers connect separately using the servers allowed for each conversation. Changes restart OpenCode.",
    ),
  ).toContain("redémarrage d’OpenCode")
  expect(
    fr(
      "Monitors model exchanges inside your desktop for prompt injections, secret leaks, and dangerous commands. Rules run always; an LLM provider adds a second opinion. High-severity findings stop the running turn when the toggle below is on.",
    ),
  ).toContain("interrompent le tour en cours")
  expect(
    fr(" dimensions). Documents, memories, and skills stay intact; click "),
  ).toStartWith(" dimensions).")
  expect(
    fr(
      "API keys declared by installed plugins and merged into this vault, so every key lives in one place. Shared provider keys a plugin reads stay in the list above.",
    ),
  ).toContain("restent dans la liste ci-dessus")
  const overwrite = fr(
    "Overwrites the listed desktop volumes and private synced plugin databases. Newer changes will be lost. Running desktops stop and restart. Account settings stay unchanged.",
  )
  expect(overwrite).toContain("s’arrêteront puis redémarreront")
  expect(overwrite).toContain("paramètres des comptes resteront inchangés")
  expect(
    fr(
      "Changing the embedding provider, model or dimension may require a memory index rebuild after saving, even at the same dimension. Rebuilding re-embeds existing content and may incur provider charges.",
    ),
  ).toContain("frais facturés par le fournisseur")
  expect(
    en(
      "Redémarrer {0} ? Le bureau sera réveillé si nécessaire et les connexions en cours seront interrompues.",
      "Demo",
    ),
  ).toContain("interrupt active connections")
  expect(
    translator("fr")(
      "Remove both speech providers and reset voice preferences?",
    ),
  ).toContain("réinitialiser les préférences vocales")
  expect(
    en(
      "Le script s’exécute d’abord; l’agent ne se réveille que si une ligne de sa sortie commence par [cron-agent]. Les exécutions silencieuses ne publient rien.",
    ),
  ).toContain("[cron-agent]. Silent runs publish nothing.")
  expect(
    en(
      "« {0} » disparaîtra de la liste et des mentions @projects. Les fichiers restent dans ce dossier. Vous pourrez le lier à nouveau.",
      "demo",
    ),
  ).toContain("@projects mentions. Files stay in this folder.")
})

test("French instructions use the same destinations as the controls", () => {
  const fr = translator("fr")
  expect(fr("Import and enable Team mode")).toContain("mode Équipe")
  expect(
    fr(
      "Everyone uses their own keys and providers. You can prepare shared settings before switching to Team mode.",
    ),
  ).toContain("mode Équipe")
  expect(
    fr(
      "Blank values inherit defaults. Use 0 for unlimited tokens or full disk. Disk changes only the Hardware display. RAM (0.5–64 GB) and CPU (0.5–",
    ),
  ).toContain(fr("Hardware"))
  expect(
    fr(
      "One real one-result search — the path openviking_find and openviking_search take",
    ),
  ).toEndWith("openviking_find et openviking_search")
  expect(
    fr(
      "Sign in at market.open-bot.app → Account to create an API key, then paste it here. Same keys as the Plugins tab's Policies section.",
    ),
  ).toContain("market.open-bot.app → Compte ")
})

test("both message catalogs preserve interpolation positions and literal ob-* names", () => {
  const slots = (message: string) =>
    message.match(/\{\d+\}|\bob-[a-z-]+\b/g)?.sort() ?? []
  for (const catalog of [english, french]) {
    for (const [original, translated] of Object.entries(catalog)) {
      expect([original, ...slots(translated)]).toEqual([
        original,
        ...slots(original),
      ])
    }
  }
})
