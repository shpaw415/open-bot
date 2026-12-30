import { expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { type Data, delivery, diff, mergeReceipts } from "./pack-ui"
import { DashboardTextProvider } from "./dashboard-language"
import { TeamPacks } from "./TeamPacks"
import { PERSONAL_TEAM, resetTeamModeCache } from "./team"

const draft = {
  name: "Guide",
  description: "",
  priority: 0,
  dependencies: [],
  resources: {},
  plugins: [],
  personas: [{ id: "opaque", name: "Alice", instruction: "initial" }],
}
const pack = {
  id: "p",
  ...draft,
  draft,
  mode: "required" as const,
  active: true,
  offered: true,
  requested: false,
  revision: 2,
  policy: {
    targets: [],
    editors: [],
    managers: [],
    requests: [],
    inherit: [],
    auto: true,
    discoverable: false,
  },
}
const data: Data = {
  me: "a",
  admin: true,
  version: 1,
  canCreate: true,
  users: [],
  groups: [{ id: "g", name: "QA", members: [] }],
  packs: [pack],
  projects: [],
  creators: [],
  audit: [],
}

test("receipt refresh never adopts a different draft or advances the write version", () => {
  const sync = { target: "p@2", applied: "p@1", time: 1, state: "pending wake" }
  const next = {
    ...data,
    sync,
    packs: [{ ...pack, draft: { ...draft, name: "Other" } }],
  }
  expect(mergeReceipts(data, next).packs[0]?.draft).toBe(draft)
  expect(mergeReceipts(data, { ...next, version: 2 })).toBe(data)
  expect(delivery(pack, sync)).toContain("réveil")
  expect(delivery(pack, { ...sync, state: "synced" })).not.toContain("Installé")
  expect(delivery(pack, { ...sync, state: "failed" })).toContain("Échec")
  expect(
    delivery(pack, { ...sync, state: "synced", applied: "p@2" }),
  ).toContain("Installé")
  const changes = diff(draft, {
    ...draft,
    personas: [{ id: "opaque", name: "Alice", instruction: "private" }],
    priority: 3,
  })
  expect(changes).toContain("Alice : Instructions")
  expect(changes).toContain("Priorité")
  expect(changes).not.toContain("private")
})

test("409 preserves edits and test group through review and explicit draft-only save", async () => {
  const own = !GlobalRegistrator.isRegistered
  if (own) GlobalRegistrator.register({ url: "http://localhost/" })
  const original = globalThis.fetch
  const env = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const prior = env.IS_REACT_ACT_ENVIRONMENT
  env.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.body.appendChild(document.createElement("div")),
    root = createRoot(host)
  const posts: object[] = []
  globalThis.fetch = new Proxy(original, {
    apply(_, __, [url, init]) {
      if (String(url).endsWith("/api/keys"))
        return Promise.resolve(
          Response.json({ team: { ...PERSONAL_TEAM, mode: "team" } }),
        )
      if (init?.method === "POST") {
        posts.push(JSON.parse(init.body))
        if (posts.length === 1)
          return Promise.resolve(
            Response.json({ error: "stale" }, { status: 409 }),
          )
      }
      return Promise.resolve(
        Response.json(
          posts.length
            ? {
                ...data,
                version: posts.length + 1,
                packs: [{ ...pack, draft: { ...draft, name: "Remote" } }],
              }
            : data,
        ),
      )
    },
  })
  async function click(text: string) {
    const button = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes(text),
    )
    if (!button) throw Error(`Missing ${text}: ${host.textContent}`)
    await act(async () => button.click())
  }
  try {
    resetTeamModeCache()
    await act(async () => root.render(<TeamPacks />))
    await click("Gérer")
    expect(document.activeElement?.tagName).toBe("H2")
    await click("Déploiement")
    const select = host.querySelectorAll("select")[1]
    if (!select) throw Error()
    await act(async () => {
      select.value = "g"
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await click("Général")
    await act(async () =>
      host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click(),
    )
    await click("Enregistrer sans publier")
    expect(host.textContent).toContain("Exporter mes modifications locales")
    await click("Conserver mes modifications")
    expect(posts).toHaveLength(1)
    expect(
      host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked,
    ).toBe(true)
    await click("Enregistrer sans publier")
    expect(posts[1]).toMatchObject({
      op: "save",
      version: 2,
      draftOnly: true,
      draft: { name: "Guide", essential: true },
    })
    expect(host.textContent).toContain("Publier le test")
    await click("Retour à la liste")
    expect(document.activeElement?.textContent).toContain("Gérer")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = original
    env.IS_REACT_ACT_ENVIRONMENT = prior
    resetTeamModeCache()
    // Flush the queued team notification before Happy DOM cancels its microtasks.
    await Promise.resolve()
    if (own) await GlobalRegistrator.unregister()
  }
})

const frozen = { id: "frozen", version: "3.0.0", snapshot: "a".repeat(64) }
const pinned = {
  ...pack,
  draft: {
    ...draft,
    plugins: [
      { id: "weather", version: "1.0.0" },
      frozen,
      { id: "rain", version: "1.0.0" },
      { id: "fresh", version: "1.5.0" },
    ],
  },
  // v2 is in production: the next revision is v3.
  history: [
    { content: draft, actor: "a", at: 1 },
    { content: draft, actor: "a", at: 2 },
  ],
}
const listing = {
  id: "p",
  plugins: [
    {
      id: "weather",
      current: "1.0.0",
      latest: "2.0.0",
      releases: [
        { version: "2.0.0", createdAt: 2, eligible: true },
        { version: "1.1.0", createdAt: 2, eligible: false },
        { version: "1.0.0", createdAt: 1, eligible: true },
      ],
    },
    { id: "frozen", current: "3.0.0", frozen: true },
    // One listing the marketplace could not answer for.
    {
      id: "rain",
      current: "1.0.0",
      error: "marketplace unreachable: connection refused",
    },
    // `fresh` was added to the draft since the listing was read.
  ],
}
// The editor over a pack holding marketplace pins and a frozen one; what the
// dashboard reads and writes, and what it asks, is recorded.
function editor(admin: boolean, net: { failReleases?: boolean } = {}) {
  const own = !GlobalRegistrator.isRegistered
  if (own) GlobalRegistrator.register({ url: "http://localhost/" })
  const original = globalThis.fetch,
    originalConfirm = globalThis.confirm
  const env = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const prior = env.IS_REACT_ACT_ENVIRONMENT
  env.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.body.appendChild(document.createElement("div")),
    root = createRoot(host)
  const reads: string[] = [],
    posts: object[] = [],
    confirms: string[] = []
  globalThis.confirm = ((message?: string) => {
    confirms.push(message ?? "")
    return true
  }) as typeof confirm
  globalThis.fetch = new Proxy(original, {
    apply(_, __, [url, init]) {
      const at = String(url)
      reads.push(`${init?.method ?? "GET"} ${at}`)
      if (at.endsWith("/api/keys"))
        return Promise.resolve(
          Response.json({ team: { ...PERSONAL_TEAM, mode: "team" } }),
        )
      if (at.includes("/api/team-packs?releases="))
        return net.failReleases
          ? Promise.resolve(
              Response.json(
                { error: "marketplace unreachable" },
                { status: 502 },
              ),
            )
          : Promise.resolve(Response.json(listing))
      const view = { ...data, admin, packs: [pinned] }
      if (init?.method === "POST") {
        posts.push(JSON.parse(init.body))
        return Promise.resolve(
          Response.json({
            ...view,
            version: 2,
            packs: [
              {
                ...pinned,
                revision: 3,
                draft: {
                  ...pinned.draft,
                  plugins: [
                    { id: "weather", version: "2.0.0" },
                    frozen,
                    { id: "rain", version: "1.0.0" },
                    { id: "fresh", version: "1.5.0" },
                  ],
                },
              },
            ],
          }),
        )
      }
      return Promise.resolve(Response.json(view))
    },
  })
  const flush = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
  async function click(text: string) {
    const button = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes(text),
    )
    if (!button) throw Error(`Missing ${text}: ${host.textContent}`)
    await act(async () => button.click())
  }
  return {
    host,
    reads,
    posts,
    confirms,
    flush,
    click,
    overview: async (base: string) => {
      await act(async () => root.render(
        <DashboardTextProvider base={base}>
          <TeamPacks />
        </DashboardTextProvider>,
      ))
    },
    start: async () => {
      resetTeamModeCache()
      await act(async () => root.render(<TeamPacks />))
      await click("Gérer")
    },
    end: async () => {
      await act(async () => root.unmount())
      host.remove()
      globalThis.fetch = original
      globalThis.confirm = originalConfirm
      env.IS_REACT_ACT_ENVIRONMENT = prior
      resetTeamModeCache()
      // Flush the queued team notification before Happy DOM cancels its microtasks.
      await Promise.resolve()
      if (own) await GlobalRegistrator.unregister()
    },
  }
}

test("English admin tabs retain stable Team Pack panel IDs across language changes", async () => {
  const fx = editor(true)
  try {
    resetTeamModeCache()
    await fx.overview("en")
    for (const [tab, panel] of [
      ["Team", "Pack builders"],
      ["Sync", "Synchronize everyone"],
      ["Activity", "No activity"],
    ] as const) {
      const button = [...fx.host.querySelectorAll<HTMLButtonElement>(".tp-tabs button")]
        .find((b) => b.textContent?.trim() === tab)
      expect(button).toBeDefined()
      await act(async () => button!.click())
      expect(fx.host.textContent).toContain(panel)
    }
    await fx.overview("fr")
    expect(fx.host.textContent).toContain("Aucune activité")
    expect(fx.posts).toHaveLength(0)
  } finally {
    await fx.end()
  }
})

test("an administrator sees the releases of a pack plugin and moves it for everyone", async () => {
  const fx = editor(true)
  const button = (text: string) =>
    Array.from(fx.host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes(text),
    )
  try {
    await fx.start()
    // Nothing is asked of the marketplace before the contents are shown.
    expect(fx.reads.some((r) => r.includes("?releases="))).toBe(false)
    await fx.click("Contenu")
    await fx.flush()
    expect(fx.reads.filter((r) => r.includes("?releases=p"))).toHaveLength(1)
    expect(fx.host.textContent).toContain("Mise à jour disponible · v2.0.0")
    // Only the releases a pack may pin are offered; the frozen pin is named
    // as what it is and never offered a marketplace release.
    const select = fx.host.querySelector<HTMLSelectElement>(
      'select[aria-label="Version cible de weather"]',
    )
    expect(Array.from(select?.options ?? []).map((o) => o.textContent)).toEqual(
      ["2.0.0 (dernière)", "1.0.0 (actuelle)"],
    )
    expect(fx.host.textContent).toContain("Instantané local figé")
    expect(
      fx.host.querySelector('select[aria-label="Version cible de frozen"]'),
    ).toBeNull()
    // A listing the marketplace could not answer for carries its reason; a
    // pin added since the listing was read is unread, not unreadable, and
    // asks to be read rather than failing.
    expect(fx.host.textContent).toContain(
      "Impossible de lire les versions au marketplace : marketplace unreachable: connection refused",
    )
    expect(button("Vérifier les mises à jour")).toBeTruthy()
    expect(fx.host.textContent).not.toContain("Réessayez")
    expect(fx.reads.filter((r) => r.includes("?releases=p"))).toHaveLength(1)
    // Unsaved edits hold the move: it is written to the saved draft.
    await fx.click("+ Paramètre non secret")
    expect(button("Mettre à jour et publier")?.disabled).toBe(true)
    expect(fx.host.textContent).toContain(
      "Enregistrez vos modifications avant de mettre à jour un plugin.",
    )
    await fx.click("Annuler")
    expect(button("Mettre à jour et publier")?.disabled).toBe(false)
    expect(fx.posts).toHaveLength(0)
    // The move names the release and the revision it publishes.
    await fx.click("Mettre à jour et publier")
    await fx.flush()
    expect(fx.confirms.at(-1)).toContain(
      "Mettre à jour weather · v1.0.0 → v2.0.0 et publier « Guide » en v3",
    )
    expect(fx.posts).toEqual([
      {
        op: "update",
        id: "p",
        plugin: "weather",
        target: "2.0.0",
        publish: true,
        version: 1,
      },
    ])
    expect(fx.host.textContent).toContain("Mise à jour publiée")
    expect(fx.host.textContent).toContain(
      "À jour · v2.0.0 est la dernière version approuvée",
    )
    // What moved is on the record.
    expect(
      Array.from(
        fx.host.querySelectorAll(
          'select[aria-label="Version cible de weather"] option',
        ),
      ).map((o) => o.textContent),
    ).toEqual(["2.0.0 (dernière, actuelle)", "1.0.0"])
  } finally {
    await fx.end()
  }
})

test("an unreadable marketplace is said, and a retry reads it", async () => {
  const net = { failReleases: true }
  const fx = editor(true, net)
  try {
    await fx.start()
    await fx.click("Contenu")
    await fx.flush()
    expect(fx.reads.filter((r) => r.includes("?releases=p"))).toHaveLength(1)
    expect(fx.host.textContent).toContain(
      "Impossible de lire les versions au marketplace. Réessayez.",
    )
    expect(fx.host.textContent).not.toContain("Mettre à jour")
    expect(fx.host.textContent).not.toContain("Vérifier les mises à jour")
    expect(fx.posts).toHaveLength(0)
    net.failReleases = false
    await fx.click("Revérifier")
    await fx.flush()
    expect(fx.reads.filter((r) => r.includes("?releases=p"))).toHaveLength(2)
    expect(fx.host.textContent).toContain("Mise à jour disponible · v2.0.0")
    expect(fx.host.textContent).not.toContain("Réessayez")
  } finally {
    await fx.end()
  }
})

test("a manager edits the draft of a pack plugin and is never offered its releases", async () => {
  const fx = editor(false)
  try {
    await fx.start()
    await fx.click("Contenu")
    await fx.flush()
    expect(fx.reads.some((r) => r.includes("?releases="))).toBe(false)
    expect(fx.host.textContent).toContain("weather · 1.0.0")
    expect(fx.host.textContent).not.toContain("Revérifier")
    expect(fx.host.textContent).not.toContain("Instantané local figé")
    expect(fx.host.textContent).not.toContain("Mettre à jour")
  } finally {
    await fx.end()
  }
})
