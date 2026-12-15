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
  expect(results("2fa")).toEqual(["account"])
  expect(results("webhook")).toEqual(["endpoints"])
  expect(results("cron")).toEqual(["cron"])
  expect(results("speech")).toEqual(["voice"])
  expect(results("nonexistent-option")).toEqual([])
})

import { modelEvents } from "./model-events.fixture"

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
