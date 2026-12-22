import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import type { Me } from "./api"
import { Config, matchingSettings } from "./Config"
import { dirtyForms } from "./dirty-form"
import { resetTeamModeCache } from "./team"

const ownsDom = !GlobalRegistrator.isRegistered
if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister()
})

test("settings search handles aliases, accents and compound queries", () => {
  const results = (query: string) =>
    matchingSettings(query).flatMap((group) => group.tabs)
  expect(results("MEMOIRE embedding")).toEqual(["memory"])
  for (const query of ["Recherche Web", "web search", "Brave", "ob-web-search"])
    expect(results(query)).toEqual(["providers"])
  expect(results("2fa")).toEqual(["account"])
  expect(results("webhook")).toEqual(["workers", "endpoints"])
  expect(results("supabase sqlite")).toEqual(["workers"])
  expect(results("team projects")).toEqual(["team-projects"])
  expect(results("projets partages")).toEqual(["team-projects"])
  expect(results("cron")).toEqual(["cron"])
  expect(results("speech")).toEqual(["voice"])
  expect(results("nonexistent-option")).toEqual([])
})

import { modelEvents } from "./model-events.fixture"
import { acceptNotifyPolicy, resetNotifyPolicyStore } from "./notify-policy"

test("overview is passive; a clean model pane follows changes from a sibling pane", async () => {
  const events = modelEvents()
  const original = globalThis.fetch
  const calls: string[] = []
  resetTeamModeCache()
  globalThis.fetch = (async (input) => {
    calls.push(String(input))
    if (String(input).endsWith("/api/keys"))
      return Response.json({ team: { mode: "personal", lockModelPicker: false, lockWatchdog: false } })
    return Response.json({
      models: [
        { providerID: "demo", modelID: "one", variants: ["low", "high"] },
        { providerID: "demo", modelID: "two" },
      ],
    })
  }) as typeof fetch
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const me: Me = {
    id: "test",
    role: "user",
    email: "test@example.org",
    language: "fr",
    model: { providerID: "demo", modelID: "one", thinkingEffort: "low" },
  }
  const render = async (tab: "" | "chat") =>
    act(async () =>
      root.render(
        <Config
          tab={tab}
          me={{ ...me }}
          onChanged={() => {}}
          onTab={() => {}}
        />,
      ),
    )
  try {
    await render("")
    expect(calls.every((url) => url.endsWith("/api/keys"))).toBe(true)
    await render("chat")
    expect(calls.filter((url) => url.endsWith("/api/models?passive=1"))).toHaveLength(1)
    me.model = { providerID: "demo", modelID: "two" }
    await render("chat")
    expect(host.textContent).toContain("two")
    expect(dirtyForms.hasDirty()).toBe(false)
  } finally {
    await act(async () => root.unmount())
    events.restore()
    host.remove()
    globalThis.fetch = original
    resetTeamModeCache()
  }
})

test("the overview notes how many notification types are muted, and still fetches nothing but the team rules", async () => {
  resetNotifyPolicyStore()
  const original = globalThis.fetch
  const calls: string[] = []
  resetTeamModeCache()
  globalThis.fetch = (async (input) => {
    calls.push(String(input))
    if (String(input).endsWith("/api/keys"))
      return Response.json({ team: { mode: "personal", lockModelPicker: false, lockWatchdog: false } })
    return Response.json({ models: [] })
  }) as typeof fetch
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const me: Me = {
    id: "test",
    role: "user",
    email: "test@example.org",
    language: "fr",
  }
  try {
    await act(async () =>
      root.render(
        <Config tab="" me={me} onChanged={() => {}} onTab={() => {}} />,
      ),
    )
    expect(host.textContent).toContain("Notifications")
    // Nothing muted yet: no note — and still nothing fetched but the team rules.
    expect(host.textContent).not.toContain("coupé")
    expect(calls.every((url) => url.endsWith("/api/keys"))).toBe(true)
    // The server's copy lands after the first render (a direct load of the
    // overview): the note follows it, with no re-render of the shell's own.
    await act(async () => {
      acceptNotifyPolicy({ types: { reply: false, cron: false } })
    })
    expect(host.textContent).toContain("2 types coupés")
    // English accounts read English, and an untouched policy notes nothing.
    acceptNotifyPolicy({ types: { reply: false } })
    await act(async () =>
      root.render(
        <Config
          tab=""
          me={{ ...me, language: "en" }}
          onChanged={() => {}}
          onTab={() => {}}
        />,
      ),
    )
    expect(host.textContent).toContain("1 muted")
    acceptNotifyPolicy({ types: {} })
    await act(async () =>
      root.render(
        <Config tab="" me={{ ...me }} onChanged={() => {}} onTab={() => {}} />,
      ),
    )
    expect(host.textContent).not.toContain("coupé")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = original
    resetTeamModeCache()
    resetNotifyPolicyStore()
  }
})

test("team admins open project management beside packs and members never load admin data", async () => {
  const original = globalThis.fetch
  const events = modelEvents()
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const adminCalls: string[] = []
  let teamMode = false
  let chosen = ""
  globalThis.fetch = (async (input) => {
    const url = String(input)
    if (url.endsWith("/api/keys"))
      return Response.json({
        team: {
          mode: teamMode ? "team" : "personal",
          lockModelPicker: false,
          lockWatchdog: false,
        },
      })
    adminCalls.push(url)
    return Response.json({ active: true, projects: [], users: [] })
  }) as typeof fetch
  const render = (role: Me["role"], tab: "" | "team-projects") =>
    act(async () => root.render(
      <Config
        tab={tab}
        me={{ id: role, role, email: "test@example.org", language: "fr" }}
        onChanged={() => {}}
        onTab={(next) => { chosen = next }}
      />,
    ))
  try {
    resetTeamModeCache()
    await render("admin", "")
    expect(host.textContent).not.toContain("Projets d’équipe")
    teamMode = true
    await act(async () => resetTeamModeCache())
    await render("user", "")
    expect(host.textContent).toContain("Packs d’équipe")
    expect(host.textContent).not.toContain("Projets d’équipe")
    await render("user", "team-projects")
    expect(host.textContent).not.toContain("Nouveau projet")
    await render("admin", "")
    expect(adminCalls).toEqual([])
    const tiles = [...host.querySelectorAll(".ob-settings-grid button")]
    const packs = tiles.findIndex((tile) => tile.textContent?.includes("Packs d’équipe"))
    expect(packs).toBeGreaterThanOrEqual(0)
    const manager = tiles[packs + 1] as HTMLButtonElement
    expect(manager.textContent).toContain("Projets d’équipe")
    expect(manager.dataset.obUiProtected).toBe("true")
    await act(async () => manager.click())
    expect(chosen).toBe("team-projects")
    await render("admin", "team-projects")
    expect(adminCalls).toContain("/api/admin/team/viking/projects")
    expect(host.textContent).toContain("Nouveau projet")
    expect(host.textContent).toContain("Aucun projet d’équipe")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    events.restore()
    globalThis.fetch = original
    resetTeamModeCache()
  }
})
