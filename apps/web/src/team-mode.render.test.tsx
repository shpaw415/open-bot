import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { beforeEach, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import type { Me, TeamInfo } from "./api"
import { Config } from "./Config"
import { modelEvents } from "./model-events.fixture"
import { PERSONAL_TEAM, resetTeamModeCache, useTeamMode } from "./team"
import { CONFIG_CHAT } from "./texts"

// The team mode and its locks are read once per page session
// (`useTeamMode`). These pin the other half: a reset — after the admin
// saves the team config, or on the control plane's `team.changed` — must
// reach views that are already mounted, so an unlocked model picker never
// stays "Verrouillé" until a reload.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms = 40) {
  await act(async () => {
    await sleep(ms)
  })
}

const state = {
  team: { ...PERSONAL_TEAM } as TeamInfo,
  failKeys: false,
  keysReads: 0,
  failure: "",
  removed: false,
}

function installFetch() {
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "")
    const ok = (body: unknown) =>
      Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
    if (state.failure === path)
      return Promise.resolve(Response.json({error: `failed ${path}`}, {status: 502}))
    if (path === "/api/keys") {
      state.keysReads += 1
      return state.failKeys
        ? Promise.resolve(new Response("nope", { status: 502 }))
        : ok({ team: state.team })
    }
    if (path === "/api/models?passive=1")
      return ok({
        models: [
          { providerID: "openai", modelID: "gpt-x", name: "GPT test" },
          ...state.removed ? [] : [{ providerID: "zai-coding-plan", modelID: "glm", name: "GLM test", variants: ["high"] }],
        ],
        connected: ["openai", "zai-coding-plan"],
      })
    return ok({})
  }) as typeof fetch
  return () => {
    globalThis.fetch = realFetch
  }
}

function Probe({ label }: { label: string }) {
  const team = useTeamMode()
  return (
    <output data-probe={label}>
      {team.mode}:{String(team.lockModelPicker)}
    </output>
  )
}

async function mount(node: React.ReactElement) {
  const events = modelEvents()
  const restore = installFetch()
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(node))
  await flush()
  return {
    container,
    events,
    cleanup: async () => {
      act(() => root.unmount())
      events.restore()
      container.remove()
      restore()
    },
  }
}

const me = (role: Me["role"]): Me => ({
  id: role,
  email: `${role}@example.com`,
  role,
  language: "fr",
  desktop: "running",
  model: {
    providerID: "zai-coding-plan",
    modelID: "glm",
    thinkingEffort: null,
  },
})

const chatConfig = (role: Me["role"]) => (
  <Config me={me(role)} tab="chat" onTab={() => {}} onChanged={() => {}} />
)

function defaultModel(container: HTMLElement) {
  const input = container.querySelector("#ob-model-default-model")
  const text = container.innerText ?? ""
  const at = text.indexOf(CONFIG_CHAT.modelTitle)
  const section = text.slice(at, at + 400)
  return {
    present: Boolean(input),
    disabled: input instanceof HTMLInputElement ? input.disabled : null,
    lockedStatus: section.includes(CONFIG_CHAT.locked),
    adminText: section.includes("Choisi par votre administrateur"),
  }
}

beforeEach(() => {
  state.team = { ...PERSONAL_TEAM }
  state.failKeys = false
  state.keysReads = 0
  state.failure = ""
  state.removed = false
  resetTeamModeCache()
})

describe("useTeamMode", () => {
  test("a reset re-reads the team state on already-mounted views", async () => {
    state.team = { mode: "team", lockModelPicker: true, lockWatchdog: false }
    const first = await mount(
      <>
        <Probe label="a" />
        <Probe label="b" />
      </>,
    )
    try {
      const text = () =>
        [...first.container.querySelectorAll("output")].map(
          (node) => node.textContent,
        )
      expect(text()).toEqual(["team:true", "team:true"])
      const reads = state.keysReads

      state.team = { ...state.team, lockModelPicker: false }
      act(() => {
        resetTeamModeCache()
      })
      await flush()
      expect(text()).toEqual(["team:false", "team:false"])
      // One read serves every mounted view.
      expect(state.keysReads).toBe(reads + 1)
    } finally {
      await first.cleanup()
    }
  })

  test("failed reads lock the picker until an automatic retry succeeds", async () => {
    state.failKeys = true
    const view = await mount(<Probe label="a" />)
    try {
      expect(view.container.textContent).toBe("team:true")

      state.failKeys = false
      await flush(1100)
      expect(view.container.textContent).toBe("personal:false")
    } finally {
      await view.cleanup()
    }
  })
})

describe("Config default conversation model in team mode", () => {
  test("catalog changes preserve dirty effort and keep write and refresh errors separate", async () => {
    const { container, events, cleanup } = await mount(chatConfig("user"))
    try {
      const effort = () => container.querySelector<HTMLInputElement>('input[name="thinking-effort"]')?.value
      const save = () => [...container.querySelectorAll("button")].find(b => b.textContent === "Enregistrer")!
      act(() => container.querySelector<HTMLInputElement>('input[aria-haspopup="listbox"]:not(#ob-model-default-model)')!.click())
      await flush()
      act(() => document.querySelector<HTMLElement>('[e-value="high"]')!.click())
      await flush()
      expect(effort()).toBe("high")
      state.failure = "/api/thinking"
      act(() => save().click())
      await flush()
      state.failure = "/api/models?passive=1"
      act(events.changed)
      await flush()
      expect(container.textContent).toContain("failed /api/thinking")
      expect(container.textContent).toContain("failed /api/models")
      expect(save().disabled).toBe(false)
      state.failure = "/api/me"
      state.removed = true
      act(events.changed)
      await flush()
      expect(effort()).toBe("high")
      expect(save().disabled).toBe(true)
      state.removed = false
      act(events.changed)
      await flush()
      act(() => save().click())
      await flush()
      expect(container.textContent).toContain("Enregistrement accepté")
      expect(container.textContent).toContain("failed /api/me")
    } finally {
      await cleanup()
    }
  })

  test("the team lock binds members only, not the admin", async () => {
    state.team = { mode: "team", lockModelPicker: true, lockWatchdog: false }
    const admin = await mount(chatConfig("admin"))
    const member = await mount(chatConfig("user"))
    try {
      // The server exempts admins (effectiveSelection, PUT /api/model).
      expect(defaultModel(admin.container)).toEqual({
        present: true,
        disabled: false,
        lockedStatus: false,
        adminText: false,
      })
      expect(defaultModel(member.container)).toEqual({
        present: true,
        disabled: true,
        lockedStatus: true,
        adminText: true,
      })
    } finally {
      await admin.cleanup()
      await member.cleanup()
    }
  })

  test("unlocking reaches a Config page that is already open", async () => {
    state.team = { mode: "team", lockModelPicker: true, lockWatchdog: false }
    const view = await mount(chatConfig("user"))
    try {
      expect(defaultModel(view.container)).toEqual({
        present: true,
        disabled: true,
        lockedStatus: true,
        adminText: true,
      })

      // The admin turns the lock off: same page session, no reload.
      state.team = { ...state.team, lockModelPicker: false }
      act(() => {
        resetTeamModeCache()
      })
      await flush()
      expect(defaultModel(view.container)).toEqual({
        present: true,
        disabled: false,
        lockedStatus: false,
        adminText: false,
      })
    } finally {
      await view.cleanup()
    }
  })
})
