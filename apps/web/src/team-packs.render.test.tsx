import { expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { type Data, delivery, diff, mergeReceipts } from "./pack-ui"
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
    if (own) await GlobalRegistrator.unregister()
  }
})
