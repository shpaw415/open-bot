import { describe, expect, test } from "bun:test"
import type { PluginManifest } from "./manifest"
import {
  parseStackAppPage,
  parseStackTour,
  type PluginStackManifest,
  validatePluginStackAgainstManifests,
  validatePluginStackManifest,
} from "./stack"

const stockManifest: Pick<PluginManifest, "id" | "configs" | "dashboard"> = {
  id: "stock-desk",
  configs: [
    { key: "currency", label: "Currency", def: "USD", type: "enum", options: ["USD", "EUR"] },
    { key: "api_key", label: "API Key", def: "", type: "secret" },
  ],
  dashboard: {
    tabs: [{ id: "board", title: "Board", kind: "app" }],
    tourTargets: [
      {
        page: "app:board",
        target: "ticker.add",
        purpose: "Add a ticker",
        behavior: "Adds a ticker to the watchlist",
        action: "click",
        risk: "write",
      },
    ],
  },
}

const notesManifest: Pick<PluginManifest, "id" | "configs" | "dashboard"> = {
  id: "research-notes",
  configs: [{ key: "folder", label: "Folder", def: "", type: "string" }],
  dashboard: {
    tabs: [{ id: "notes", title: "Notes", kind: "app" }],
  },
}

const validStack: PluginStackManifest = {
  schemaVersion: 1,
  id: "daily-market-desk",
  name: "Daily Market Desk",
  version: "1.0.0",
  description: "Track equities and synthesize daily research notes.",
  author: "alice",
  category: "finance",
  tags: ["stocks", "research"],
  icon: "📈",
  layoutFolder: "Market Desk",
  workflowGuide: "## How to use\nStart in Stock Desk then capture notes.",
  plugins: [
    {
      pluginId: "stock-desk",
      version: "1.2.0",
      role: "Watchlist and live quotes",
      defaultSettings: { currency: "USD" },
    },
    {
      pluginId: "research-notes",
      optional: true,
      role: "Daily thesis log",
    },
  ],
  tours: [
    {
      id: "workflow",
      version: 1,
      title: { en: "Market Desk workflow", fr: "Flux Market Desk" },
      trigger: "install",
      steps: [
        {
          id: "intro",
          page: "/apps",
          title: "Your workflow apps",
          description: "Open Stock Desk from Apps.",
        },
        {
          id: "ticker",
          page: "/stock-desk:board",
          target: "ticker.add",
          title: "Add a ticker",
          description: "Track your first symbol.",
        },
        {
          id: "notes",
          page: "/research-notes:notes",
          title: "Capture notes",
          description: "Whole-page tour stop works even without tourTargets.",
        },
      ],
    },
  ],
}

describe("PluginStack validation", () => {
  test("accepts valid stack and validates against member manifests", () => {
    const structural = validatePluginStackManifest(validStack)
    expect(structural.ok).toBe(true)
    if (!structural.ok) return

    const manifests = new Map([
      ["stock-desk", stockManifest],
      ["research-notes", notesManifest],
    ])
    const semantic = validatePluginStackAgainstManifests(structural.stack, manifests)
    expect(semantic.ok).toBe(true)
    if (!semantic.ok) return
    expect(semantic.tours).toHaveLength(1)
    expect(semantic.tours[0].id).toBe("stack.daily-market-desk.workflow")
    expect(semantic.tours[0].group).toBe("stack")
    expect(semantic.tours[0].stack).toBe("daily-market-desk")
    expect(semantic.tours[0].trigger).toBe("install")
  })

  test("rejects tours referencing plugins outside stack.plugins", () => {
    const bad = structuredClone(validStack)
    bad.tours![0].steps.push({
      id: "other",
      page: "/unrelated-plugin:main",
      title: "Sneaky",
      description: "Should fail",
    })
    const res = validatePluginStackManifest(bad)
    expect(res.ok).toBe(false)
  })

  test("rejects secret defaultSettings and undeclared tour targets", () => {
    const bad = structuredClone(validStack)
    bad.plugins[0].defaultSettings = { api_key: "sk-123" }
    bad.tours![0].steps[1].target = "nonexistent.control"

    const structural = validatePluginStackManifest(bad)
    expect(structural.ok).toBe(true)
    if (!structural.ok) return

    const manifests = new Map([
      ["stock-desk", stockManifest],
      ["research-notes", notesManifest],
    ])
    const semantic = validatePluginStackAgainstManifests(structural.stack, manifests)
    expect(semantic.ok).toBe(false)
    if (semantic.ok) return
    expect(semantic.issues.some((i) => i.path.includes("api_key"))).toBe(true)
    expect(semantic.issues.some((i) => i.path === "tours[0]")).toBe(true)
  })

  test("rejects arbitrary CSS selectors, callbacks, samples, and admin pages", () => {
    const manifests = new Map([["stock-desk", stockManifest]])
    expect(() =>
      parseStackTour(
        {
          id: "bad-css",
          version: 1,
          title: "Bad",
          steps: [
            {
              id: "s1",
              page: "/stock-desk:board",
              target: ".btn > span",
              title: "CSS",
              description: "Should fail",
            },
          ],
        },
        "daily-market-desk",
        manifests,
      ),
    ).toThrow()

    expect(() =>
      parseStackTour(
        {
          id: "bad-admin",
          version: 1,
          title: "Bad",
          steps: [
            {
              id: "s1",
              page: "/admin",
              title: "Admin",
              description: "Should fail",
            },
          ],
        },
        "daily-market-desk",
        manifests,
      ),
    ).toThrow()

    // Risky click advance, invalid event advance, and external media/open are rejected
    expect(() =>
      parseStackTour(
        {
          id: "bad-click",
          version: 1,
          title: "Bad click",
          steps: [
            {
              id: "s1",
              page: "/stock-desk:board",
              target: "ticker.add",
              advance: "click",
              title: "Write click",
              description: "Should fail because ticker.add is risk: write",
            },
          ],
        },
        "daily-market-desk",
        manifests,
      ),
    ).toThrow()

    expect(() =>
      parseStackTour(
        {
          id: "bad-image",
          version: 1,
          title: "Bad media",
          steps: [
            {
              id: "s1",
              page: "/apps",
              image: "https://tracker.example/pixel.png",
              title: "Tracker",
              description: "Should fail",
            },
          ],
        },
        "daily-market-desk",
        manifests,
      ),
    ).toThrow()

    // Prototype pollution key in defaultSettings rejected
    const protoBad = structuredClone(validStack)
    protoBad.plugins[0].defaultSettings = JSON.parse('{"__proto__":"bad"}')
    expect(validatePluginStackManifest(protoBad).ok).toBe(false)
  })

  test("rejects duplicate pluginIds and dev version pins", () => {
    const dup = structuredClone(validStack)
    dup.plugins.push({ pluginId: "stock-desk" })
    expect(validatePluginStackManifest(dup).ok).toBe(false)

    const devPin = structuredClone(validStack)
    devPin.plugins[0].version = "beta-1"
    expect(validatePluginStackManifest(devPin).ok).toBe(false)

    // Reserved control-plane route segments cannot be used as stack IDs
    const manifests = new Map([
      ["stock-desk", stockManifest],
      ["research-notes", notesManifest],
    ])
    for (const reserved of [
      "frame",
      "market",
      "tour-targets",
      "validate",
      "import",
      "preview",
      "install",
      "install-status",
    ]) {
      const badId = structuredClone(validStack)
      badId.id = reserved
      const res = validatePluginStackManifest(badId)
      expect(res.ok).toBe(false)
      expect(() =>
        parseStackTour(validStack.tours![0], reserved, manifests),
      ).toThrow("Invalid stack ID")
    }
  })

  test("parseStackAppPage parses obpath safely", () => {
    expect(parseStackAppPage("/stock-desk:board")).toEqual({
      pluginId: "stock-desk",
      tabId: "board",
    })
    expect(parseStackAppPage("/stock-desk:board?obpath=%2Fwatchlist%2F1")).toEqual({
      pluginId: "stock-desk",
      tabId: "board",
      obpath: "/watchlist/1",
    })
    expect(parseStackAppPage("/stock-desk:board?obpath=%2F..%2Fetc")).toBeNull()
    expect(parseStackAppPage("/frame:tab")).toBeNull()

    // Canonicalizes lowercase %2f or unencoded /sub obpath against declared tourTargets
    const subManifest: Pick<PluginManifest, "id" | "dashboard"> = {
      id: "stock-desk",
      dashboard: {
        tabs: [{ id: "board", title: "Board", kind: "app" }],
        tourTargets: [
          {
            page: "app:board/history",
            target: "history.filter",
            purpose: "Filter history",
            behavior: "Filters trade history",
            action: "click",
            risk: "none",
          },
        ],
      },
    }
    const tour = parseStackTour(
      {
        id: "hist",
        version: 1,
        title: "History",
        steps: [
          {
            id: "s1",
            page: "/stock-desk:board?obpath=%2fhistory",
            target: "history.filter",
            title: "Filter",
            description: "Use filter",
          },
        ],
      },
      "daily-market-desk",
      new Map([["stock-desk", subManifest]]),
    )
    expect(tour.steps[0].page).toBe("/stock-desk:board?obpath=%2Fhistory")
  })
})
