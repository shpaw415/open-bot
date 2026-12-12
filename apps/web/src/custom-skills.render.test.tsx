import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { describe, expect, test } from "bun:test"
import { act, StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { CustomSkills, filterSkills, skillStatus } from "./CustomSkills"

test("pending receipts never imply a confirmed upstream save", () => {
  expect(skillStatus({ state: "accepted" })).toContain("pending")
  for (const status of [
    "blocked",
    "retrying",
    "awaiting_confirmation",
    "in_progress",
  ]) {
    const label = skillStatus({
      state: "accepted",
      sync: { status, attempts: 2, lastError: "timeout" },
    })
    expect(label).toContain(status.replaceAll("_", " "))
    expect(label).toContain("Last attempt: timeout")
    expect(label).not.toContain("Synced")
  }
  expect(skillStatus({ state: "synced" })).toContain("Synced")
})

test("owner and text filters intersect", () => {
  const custom = { name: "draft", description: "Mémo", pending: true }
  const plugin = {
    name: "other",
    description: "",
    plugin: { id: "memo", name: "Notes" },
  }
  const skills = [
    custom,
    plugin,
    { name: "desktop", description: "", seed: true },
  ]
  expect(filterSkills(skills, "memo", "custom")).toEqual([custom])
  expect(filterSkills(skills, "memo", "plugin")).toEqual([plugin])
  expect(filterSkills(skills, "memo", "builtin")).toEqual([])
})

/**
 * Rendered contract for the skills search field: once skills load, the
 * page offers the same native filter field as the threads/apps lists
 * (type=search, Filter skills). Typing itself is covered by the pure
 * filterSkills tests — controlled-input typing is not simulatable
 * under happy-dom + React 19.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms: number) {
  await act(async () => {
    await sleep(ms)
  })
}

function installFetch() {
  const real = (globalThis as any).fetch
  ;(globalThis as any).fetch = (input: RequestInfo | URL) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "")
    const body = path.startsWith("/api/catalog/dirs")
      ? { dirs: [], items: [] }
      : path === "/api/skills"
        ? {
            partial: true,
            note: "Catalog offline",
            skills: [
              {
                name: "mémo-vocal",
                description: "Dicter des notes",
                pending: true,
              },
              {
                name: "web-research",
                description: "Deep web research",
                pending: true,
              },
            ],
          }
        : {}
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
  }
  return () => {
    ;(globalThis as any).fetch = real
  }
}

describe("CustomSkills — search field (rendered)", () => {
  test("loaded skills come with a search field above the list", async () => {
    const RealSocket = (globalThis as any).WebSocket
    ;(globalThis as any).WebSocket = class {
      close() {}
    }
    const restoreFetch = installFetch()
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        <StrictMode>
          <CustomSkills />
        </StrictMode>,
      )
    })
    try {
      await flush(80)
      expect(container.textContent).toContain("mémo-vocal")
      expect(container.textContent).toContain("web-research")
      expect(container.textContent).toContain("Catalog offline")
      expect(container.textContent).toContain("Pending sync")
      const field = container.querySelector(
        'input[type="search"]',
      ) as HTMLInputElement | null
      expect(field).toBeTruthy()
      expect(field?.getAttribute("aria-label")).toBe("Filter skills")
      expect(field?.getAttribute("placeholder")).toBe("Filter skills")
    } finally {
      await act(async () => root.unmount())
      container.remove()
      restoreFetch()
      ;(globalThis as any).WebSocket = RealSocket
    }
  })
})
