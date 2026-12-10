import { describe, expect, test } from "bun:test"
import { ApiHttpError } from "./api"
import {
  appTabFrameProps,
  appTabSandbox,
  filterTabs,
  frameProbeNeedsRemint,
  pluginTabs,
  pollFailure,
  retryableDelay,
} from "./plugin-tabs"
import type { InstalledPluginInfo } from "./plugin-ui"

function plugin(
  pluginId: string,
  name: string,
  tabs: InstalledPluginInfo["manifest"]["dashboard"],
): InstalledPluginInfo {
  return {
    id: pluginId,
    pluginId,
    version: "1.0.0",
    name,
    description: "",
    author: "",
    repo: "",
    enabled: true,
    permissions: [],
    manifest: { dashboard: tabs },
    readme: null,
    createdAt: 0,
    updatedAt: 0,
  }
}

describe("pluginTabs", () => {
  test("maps app and live page tabs with plugin names", () => {
    const off = plugin("off", "Off", {
      tabs: [{ id: "y", title: "Y", kind: "app" }],
    })
    off.enabled = false
    const tabs = pluginTabs([
      plugin("stock-pro", "Stock Pro", {
        pages: { entry: "server.js" },
        tabs: [
          { id: "stock", title: "Stock", kind: "app", path: "/manage" },
          {
            id: "summary",
            title: "Summary",
            kind: "page",
            dataUrl: "/api/summary",
            pollSeconds: 15,
            cards: [],
          },
        ],
      }),
      plugin("idle", "Idle", {
        tabs: [{ id: "x", title: "X", kind: "page", cards: [] }],
      }),
      off,
    ])
    expect(tabs).toHaveLength(3)
    expect(tabs[0]).toMatchObject({
      key: "stock-pro:stock",
      pluginId: "stock-pro",
      pluginName: "Stock Pro",
      kind: "app",
      path: "/manage",
    })
    expect(tabs[1]).toMatchObject({
      key: "stock-pro:summary",
      kind: "page",
      dataUrl: "/api/summary",
      pollSeconds: 15,
    })
    expect(tabs.some((tab) => tab.pluginId === "off")).toBe(false)
  })
})

describe("filterTabs", () => {
  const tabs = pluginTabs([
    plugin("stock-pro", "Stock Pro", {
      pages: { entry: "server.js" },
      tabs: [
        { id: "stock", title: "Stock", kind: "app", path: "/manage" },
        { id: "summary", title: "Summary", kind: "page", cards: [] },
      ],
    }),
    plugin("media", "Media Vault", {
      tabs: [{ id: "vault", title: "Vault", kind: "page", cards: [] }],
    }),
  ])

  test("empty or blank query returns all tabs", () => {
    expect(filterTabs(tabs, "")).toHaveLength(3)
    expect(filterTabs(tabs, "")).toBe(tabs)
    expect(filterTabs(tabs, "   ")).toHaveLength(3)
    expect(filterTabs(tabs, "   ")).toBe(tabs)
  })

  test("query is trimmed before matching", () => {
    expect(filterTabs(tabs, "  summa  ")).toHaveLength(1)
  })

  test("matches tab titles case-insensitively", () => {
    expect(filterTabs(tabs, "summa").map((tab) => tab.key)).toEqual([
      "stock-pro:summary",
    ])
    expect(filterTabs(tabs, "SUMMARY")).toHaveLength(1)
  })

  test("matches plugin names too", () => {
    expect(filterTabs(tabs, "media").map((tab) => tab.key)).toEqual([
      "media:vault",
    ])
    expect(filterTabs(tabs, "STOCK PRO")).toHaveLength(2)
  })

  test("no match returns an empty list", () => {
    expect(filterTabs(tabs, "zzz")).toEqual([])
  })

  test("same-host app frames do not keep the dashboard origin", () => {
    expect(appTabSandbox(false)).not.toContain("allow-same-origin")
    expect(appTabSandbox(true)).toContain("allow-same-origin")
  })

  test("app frames delegate device permissions regardless of embed mode", () => {
    for (const isolated of [false, true]) {
      const props = appTabFrameProps(isolated)
      expect(props.allow).toContain("microphone 'src'")
      expect(props.allow).toContain("camera 'src'")
      expect(props.allow).toContain("autoplay 'src'")
      expect(props.allow).not.toContain("*")
    }
    expect(appTabFrameProps(false).sandbox).toBe(appTabSandbox(false))
  })
})

describe("frameProbeNeedsRemint — keep-alive probe verdict", () => {
  test("only a dead frame token (401) justifies a remint", () => {
    expect(frameProbeNeedsRemint(401)).toBe(true)
  })

  test("a healthy probe never remints", () => {
    expect(frameProbeNeedsRemint(200)).toBe(false)
    expect(frameProbeNeedsRemint(204)).toBe(false)
  })

  test("plugin-server probe failures leave a working frame alone", () => {
    // Web Blueprint 404'd the shell's HEAD before the proxy answered HEAD
    // from the GET route; reminting reloaded the running app every 4 min.
    expect(frameProbeNeedsRemint(404)).toBe(false)
    expect(frameProbeNeedsRemint(405)).toBe(false)
    expect(frameProbeNeedsRemint(500)).toBe(false)
    // Asleep desktop / down page server: reminting cannot help either.
    expect(frameProbeNeedsRemint(502)).toBe(false)
    expect(frameProbeNeedsRemint(503)).toBe(false)
  })
})

describe("retryableDelay — when a failed poll asks again by itself", () => {
  test("a retryable refusal asks again when the server says", () => {
    const starting = new ApiHttpError("page server is starting", 503, {
      code: "plugin_page_starting",
      retryable: true,
      retryAfter: 2,
    })
    expect(retryableDelay(starting)).toBe(2_000)
    // No hint in the answer: the page proxy's own retry interval.
    expect(
      retryableDelay(
        new ApiHttpError("page server is starting", 503, { retryable: true }),
      ),
    ).toBe(2_000)
    // Never a hammer, whatever the server said.
    expect(
      retryableDelay(
        new ApiHttpError("starting", 503, { retryable: true, retryAfter: 0.2 }),
      ),
    ).toBe(1_000)
  })

  test("a backoff shows its reason and still asks again when told to", () => {
    const backoff = new ApiHttpError(
      "page server did not start (page server exited during startup); trying again in 37s",
      503,
      { code: "plugin_page_backoff", retryable: true, retryAfter: 37 },
    )
    // Not a start in progress: the reason is on screen, with Retry.
    expect(pollFailure(backoff)).toEqual({ again: 37_000, silent: false })
    expect(
      pollFailure(
        new ApiHttpError("page server is starting", 503, {
          code: "plugin_page_starting",
          retryable: true,
          retryAfter: 2,
        }),
      ),
    ).toEqual({ again: 2_000, silent: true })
    expect(
      pollFailure(
        new ApiHttpError("page server did not come up", 502, {
          code: "plugin_page",
        }),
      ),
    ).toEqual({ again: null, silent: false })
  })

  test("a definite failure keeps the poll — asking again cannot fix it", () => {
    expect(
      retryableDelay(
        new ApiHttpError("page server did not come up", 502, {
          code: "plugin_page",
        }),
      ),
    ).toBeNull()
    expect(retryableDelay(new TypeError("Failed to fetch"))).toBeNull()
    expect(retryableDelay(undefined)).toBeNull()
  })
})
