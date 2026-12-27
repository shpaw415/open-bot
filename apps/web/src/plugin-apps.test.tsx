import { GlobalRegistrator } from "@happy-dom/global-registrator"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

import { afterAll, describe, expect, test } from "bun:test"
import { act } from "react"
import type { Root } from "react-dom/client"

const { createRoot } = await import("react-dom/client")
import { type PaneNav, PaneNavContext } from "./back-nav"
import { registerOverlay, unregisterOverlay } from "./dialog-a11y"
import {
  buildAppCatalog,
  EMBED_SANDBOX,
  normalizeExtension,
  resetPluginModalRateLimitsForTest,
  resolveAppTarget,
  tabExtensions,
} from "./plugin-apps"
import {
  type DashboardModalRequest,
  PluginEmbedsContext,
  type PluginEmbedsContextValue,
} from "./plugin-embed-context"
import { HandoffProvider } from "./plugin-handoff"
import { AppTab, pluginTabs, type PluginTab } from "./plugin-tabs"
import { FrameTheme } from "./plugin-theme"
import { resolveTheme } from "../../../packages/plugin-kit/src/theme"
import { type InstalledPluginInfo, PluginsProvider } from "./plugin-ui"
import { WindowContext, type WindowHost } from "./plugin-window"
import { trustedClick } from "./test-trusted"

afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

const samplePlugins: InstalledPluginInfo[] = [
  {
    id: "inst-files",
    pluginId: "files",
    version: "1.0.0",
    name: "File Manager",
    description: "Browse workspace files",
    author: "open-bot",
    repo: "open-bot/files",
    enabled: true,
    permissions: [],
    manifest: {
      dashboard: {
        pages: { entry: "server.ts" },
        tabs: [
          { id: "explorer", title: "Files", kind: "app", path: "/" },
          { id: "detail", title: "Detail", kind: "app", path: "/detail" },
        ],
      },
    },
    readme: null,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "inst-pdf",
    pluginId: "pdf-viewer",
    version: "1.0.0",
    name: "PDF Viewer",
    description: "Read PDF and EPUB documents",
    author: "open-bot",
    repo: "open-bot/pdf-viewer",
    enabled: true,
    permissions: [],
    manifest: {
      dashboard: {
        pages: { entry: "server.ts" },
        tabs: [
          {
            id: "viewer",
            title: "Document",
            icon: "picture_as_pdf",
            kind: "app",
            path: "/view",
            extensions: [".pdf", ".epub"],
          },
        ],
      },
    },
    readme: null,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "inst-stock",
    pluginId: "stock-dashboard",
    version: "1.0.0",
    name: "Stock Dashboard",
    description: "CSV inventory",
    author: "open-bot",
    repo: "open-bot/stock",
    enabled: true,
    permissions: [],
    manifest: {
      dashboard: {
        pages: { entry: "server.ts" },
        tabs: [
          { id: "stock", title: "Stock", kind: "app", extensions: [".tsv"] },
          { id: "summary", title: "Summary", kind: "page", cards: [] },
        ],
        commands: [{ id: "inventory", title: "Open inventory", tab: "stock" }],
        fileHandlers: [
          { command: "inventory", extensions: [".csv", ".tsv"], mode: "open" },
        ],
      },
    },
    readme: null,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "inst-sheet",
    pluginId: "sheet-pro",
    version: "1.0.0",
    name: "Sheet Pro",
    description: "Spreadsheet editor",
    author: "open-bot",
    repo: "open-bot/sheet",
    enabled: true,
    permissions: [],
    manifest: {
      dashboard: {
        pages: { entry: "server.ts" },
        tabs: [
          {
            id: "editor",
            title: "Sheets",
            kind: "app",
            path: "/sheet",
            extensions: [".csv", ".xlsx"],
          },
        ],
      },
    },
    readme: null,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "inst-disabled",
    pluginId: "disabled-pdf",
    version: "1.0.0",
    name: "Disabled PDF",
    description: "Should not appear",
    author: "open-bot",
    repo: "open-bot/disabled",
    enabled: false,
    permissions: [],
    manifest: {
      dashboard: {
        pages: { entry: "server.ts" },
        tabs: [
          { id: "viewer", title: "Hidden", kind: "app", extensions: [".pdf"] },
        ],
      },
    },
    readme: null,
    createdAt: 1,
    updatedAt: 1,
  },
]

describe("plugin app catalog and extension matching", () => {
  test("normalizes raw extensions, file paths, URLs, base64/data URIs, MIME types, and formats", () => {
    expect(normalizeExtension(".pdf")).toBe(".pdf")
    expect(normalizeExtension(".PDF")).toBe(".pdf")
    expect(normalizeExtension("csv")).toBe("csv")
    expect(normalizeExtension("report.CSV")).toBe(".csv")
    expect(normalizeExtension("/home/agent/workspace/report.pdf")).toBe(".pdf")
    expect(normalizeExtension("C:\\docs\\sheet.xlsx")).toBe(".xlsx")
    expect(normalizeExtension("https://example.com/docs")).toBe("url:https")
    expect(normalizeExtension("mailto:alice@example.com")).toBe("url:mailto")
    expect(normalizeExtension("url")).toBe("url")
    expect(normalizeExtension("url:https")).toBe("url:https")
    expect(normalizeExtension("base64")).toBe("base64")
    expect(normalizeExtension("data:image/png;base64,iVBORw0KGgo=")).toBe("base64")
    expect(normalizeExtension("data:text/plain,hello")).toBe("data-url")
    expect(normalizeExtension("image/*")).toBe("image/*")
    expect(normalizeExtension("application/pdf")).toBe("application/pdf")
    expect(normalizeExtension("jwt")).toBe("jwt")
    expect(normalizeExtension("/home/agent/workspace/.gitignore")).toBeNull()
    expect(normalizeExtension("/home/agent/workspace/README")).toBeNull()
    expect(normalizeExtension("")).toBeNull()
    expect(normalizeExtension("*")).toBeNull()
    expect(normalizeExtension("*/*")).toBeNull()
  })

  test("matches URLs, URI schemes, base64/data URIs, MIME types, and custom formats", () => {
    const richPlugins: InstalledPluginInfo[] = [
      ...samplePlugins,
      {
        id: "inst-web",
        pluginId: "web-preview",
        version: "1.0.0",
        name: "Web Preview",
        description: "Preview links and HTML",
        author: "open-bot",
        repo: "open-bot/web-preview",
        enabled: true,
        permissions: [],
        manifest: {
          dashboard: {
            pages: { entry: "server.ts" },
            tabs: [
              {
                id: "browser",
                title: "Preview",
                kind: "app",
                extensions: ["url:https", "url:http", "text/html"],
              },
            ],
          },
        },
        readme: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "inst-b64",
        pluginId: "b64-inspector",
        version: "1.0.0",
        name: "Base64 Inspector",
        description: "Decode base64 and JWTs",
        author: "open-bot",
        repo: "open-bot/b64",
        enabled: true,
        permissions: [],
        manifest: {
          dashboard: {
            pages: { entry: "server.ts" },
            tabs: [
              {
                id: "decode",
                title: "Decoder",
                kind: "app",
                extensions: ["base64", "data-url", "jwt"],
              },
            ],
          },
        },
        readme: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "inst-img",
        pluginId: "image-studio",
        version: "1.0.0",
        name: "Image Studio",
        description: "Edit any image",
        author: "open-bot",
        repo: "open-bot/image-studio",
        enabled: true,
        permissions: [],
        manifest: {
          dashboard: {
            pages: { entry: "server.ts" },
            tabs: [
              {
                id: "canvas",
                title: "Canvas",
                kind: "app",
                extensions: ["image/*", "base64:image"],
              },
            ],
          },
        },
        readme: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ]

    // Full HTTPS URL matches url:https (and never mistakenly matches .com)
    expect(
      buildAppCatalog(richPlugins, undefined, {
        extension: "https://example.com",
      }).map((a) => a.app),
    ).toEqual(["web-preview:browser"])

    // Broad "url" format query matches url:https apps
    expect(
      buildAppCatalog(richPlugins, undefined, { format: "url" }).map((a) => a.app),
    ).toEqual(["web-preview:browser"])

    // mailto: does NOT match an https-only previewer
    expect(
      buildAppCatalog(richPlugins, undefined, {
        extension: "mailto:alice@example.com",
      }),
    ).toEqual([])

    // data:image/png;base64,... matches BOTH Base64 Inspector and Image Studio!
    expect(
      buildAppCatalog(richPlugins, undefined, {
        format: "data:image/png;base64,iVBORw0KGgo=",
      }).map((a) => a.app),
    ).toEqual(["b64-inspector:decode", "image-studio:canvas"])

    // Plain "base64" query matches both base64 and base64:image handlers
    expect(
      buildAppCatalog(richPlugins, undefined, { format: "base64" }).map((a) => a.app),
    ).toEqual(["b64-inspector:decode", "image-studio:canvas"])

    // Workspace .png file automatically matches "image/*" handler
    expect(
      buildAppCatalog(richPlugins, undefined, {
        extension: "/home/agent/workspace/photo.png",
      }).map((a) => a.app),
    ).toEqual(["image-studio:canvas"])

    // MIME query "application/pdf" automatically matches ".pdf" handler
    expect(
      buildAppCatalog(richPlugins, undefined, {
        format: "application/pdf",
      }).map((a) => a.app),
    ).toEqual(["pdf-viewer:viewer"])

    // Custom format token "jwt" matches exact format handler
    expect(
      buildAppCatalog(richPlugins, undefined, { format: "jwt" }).map((a) => a.app),
    ).toEqual(["b64-inspector:decode"])

    // MIME & data-URI queries match apps declaring bare format aliases ("json", "markdown", "csv")
    const aliasPlugins: InstalledPluginInfo[] = [
      {
        id: "i-json-alias",
        pluginId: "json-alias",
        name: "JSON Alias",
        version: "1.0.0",
        description: "",
        author: "open-bot",
        repo: "open-bot/json-alias",
        enabled: true,
        permissions: [],
        manifest: {
          dashboard: {
            pages: { entry: "server.ts" },
            tabs: [{ id: "view", title: "JSON", kind: "app", path: "/", extensions: ["json"] }],
          },
        },
        readme: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "i-md-alias",
        pluginId: "md-alias",
        name: "MD Alias",
        version: "1.0.0",
        description: "",
        author: "open-bot",
        repo: "open-bot/md-alias",
        enabled: true,
        permissions: [],
        manifest: {
          dashboard: {
            pages: { entry: "server.ts" },
            tabs: [{ id: "edit", title: "MD", kind: "app", path: "/", extensions: ["markdown"] }],
          },
        },
        readme: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    expect(
      buildAppCatalog(aliasPlugins, undefined, { format: "application/json" }).map((a) => a.app),
    ).toEqual(["json-alias:view"])
    expect(
      buildAppCatalog(aliasPlugins, undefined, {
        format: "data:application/json;base64,e30=",
      }).map((a) => a.app),
    ).toEqual(["json-alias:view"])
    expect(
      buildAppCatalog(aliasPlugins, undefined, { format: "text/*" }).map((a) => a.app),
    ).toEqual(["md-alias:edit"])

    // Sibling image/audio extensions MUST NOT cross-match via wildcard aliases
    const makeMediaPlugin = (
      pluginId: string,
      name: string,
      tabId: string,
      title: string,
      extensions: string[],
    ): InstalledPluginInfo => ({
      id: `inst-${pluginId}`,
      pluginId,
      name,
      version: "1.0.0",
      description: "",
      author: "open-bot",
      repo: `open-bot/${pluginId}`,
      enabled: true,
      permissions: [],
      manifest: {
        dashboard: {
          pages: { entry: "server.ts" },
          tabs: [{ id: tabId, title, kind: "app", path: "/", extensions }],
        },
      },
      readme: null,
      createdAt: 1,
      updatedAt: 1,
    })
    const exactMediaPlugins: InstalledPluginInfo[] = [
      makeMediaPlugin("png-only", "PNG Editor", "edit", "PNG", [".png"]),
      makeMediaPlugin("svg-only", "SVG Editor", "edit", "SVG", [".svg"]),
      makeMediaPlugin("any-img", "Image Viewer", "view", "Images", ["image/*"]),
      makeMediaPlugin("wav-only", "WAV Editor", "edit", "WAV", [".wav"]),
    ]
    expect(
      buildAppCatalog(exactMediaPlugins, undefined, { extension: ".jpg" }).map((a) => a.app),
    ).toEqual(["any-img:view"])
    expect(
      buildAppCatalog(exactMediaPlugins, undefined, { extension: ".png" }).map((a) => a.app),
    ).toEqual(["png-only:edit", "any-img:view"])
    expect(
      buildAppCatalog(exactMediaPlugins, undefined, { format: "image/*" }).map((a) => a.app),
    ).toEqual(["png-only:edit", "svg-only:edit", "any-img:view"])
    expect(
      buildAppCatalog(exactMediaPlugins, undefined, { extension: ".mp3" }).map((a) => a.app),
    ).toEqual([])

    // Opaque URIs, filepath:<abs-path>, and colon-containing filenames parse accurately
    expect(normalizeExtension("filepath:/home/agent/workspace/report.pdf")).toBe(".pdf")
    expect(normalizeExtension("filepath:relative.pdf")).toBeNull()
    expect(normalizeExtension("mailto:root")).toBe("url:mailto")
    expect(normalizeExtension("about:blank")).toBe("url:about")
    expect(normalizeExtension("report:final.pdf")).toBe(".pdf")
    expect(normalizeExtension("C:foo.csv")).toBe(".csv")
  })

  test("combines dashboard.tabs[].extensions with dashboard.fileHandlers without duplicates", () => {
    const stock = samplePlugins[2]!
    expect(tabExtensions(stock, "stock")).toEqual([".tsv", ".csv"])
    expect(tabExtensions(stock, "summary")).toEqual([])
    const tabs = pluginTabs(samplePlugins)
    expect(tabs.find((t) => t.key === "stock-dashboard:stock")?.extensions).toEqual([
      ".tsv",
      ".csv",
    ])
  })

  test("filters by extension or pluginId and sorts preferred app first", () => {
    const fileDefaults = [
      {
        key: "file:.csv",
        name: "stock-dashboard:inventory",
        source: "user" as const,
        choices: ["default", "stock-dashboard:inventory"],
      },
    ]
    const csvApps = buildAppCatalog(samplePlugins, fileDefaults, {
      extension: "/home/agent/workspace/budget.CSV",
    })
    expect(csvApps.map((a) => a.app)).toEqual([
      "stock-dashboard:stock",
      "sheet-pro:editor",
    ])
    expect(csvApps[0]?.preferred).toBe(true)
    expect(csvApps[1]?.preferred).toBeUndefined()

    const pdfApps = buildAppCatalog(samplePlugins, fileDefaults, {
      extension: ".pdf",
    })
    expect(pdfApps.map((a) => a.app)).toEqual(["pdf-viewer:viewer"])

    expect(
      resolveAppTarget(buildAppCatalog(samplePlugins), "files", {
        tab: "detail",
      })?.app,
    ).toBe("files:detail")
    expect(
      resolveAppTarget(buildAppCatalog(samplePlugins), "files", {
        pluginId: "pdf-viewer",
      })?.app,
    ).toBe("pdf-viewer:viewer")
  })
})

describe("usePluginAppBridge host RPCs", () => {
  function mountHost(options: { passive?: boolean; windowHost?: WindowHost } = {}) {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    const posted: Record<string, unknown>[] = []
    const frameRequests: { url: string; body: Record<string, unknown> }[] = []
    const realFetch = globalThis.fetch
    const realWebSocket = globalThis.WebSocket

    class FakeSocket {
      onopen: (() => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      close() {}
    }
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost")
      if (url.pathname === "/api/plugins/installed") {
        return new Response(
          JSON.stringify({
            plugins: samplePlugins,
            fileDefaults: [
              {
                key: "file:.csv",
                name: "stock-dashboard:inventory",
                source: "user",
                choices: ["default", "stock-dashboard:inventory"],
              },
            ],
            policy: "manual",
            configured: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.pathname === "/api/pages/frame") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >
        frameRequests.push({ url: url.pathname, body })
        if (body.embed === true) {
          return new Response(
            JSON.stringify({
              embedUrl: "/api/pages/_embed/ticket-abc12345678901234567890123456789012345678",
              expiresAt: Date.now() + 60_000,
              isolated: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response(
          JSON.stringify({
            frameUrl: "/api/pages/_frame/tok1234567890123456789012345678901234567890123/",
            isolated: false,
            passive: body.passive === true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 200 })
    }) as typeof fetch

    const fakeWindow = {
      postMessage(data: Record<string, unknown>) {
        posted.push(data)
      },
    } as unknown as Window

    const paneNav: PaneNav = {
      pathname: "/files:explorer",
      search: "",
      active: true,
      pushSearch: () => true,
      backOr: () => {},
    }

    const callerTab: PluginTab = {
      key: "files:explorer",
      pluginId: "files",
      installId: "inst-files",
      pluginName: "File Manager",
      tabId: "explorer",
      title: "Files",
      kind: "app",
      path: "/",
    }

    const render = async () => {
      await act(async () => {
        root.render(
          <HandoffProvider fr={false}>
            <FrameTheme.Provider
              value={{
                mode: "dark",
                tokens: resolveTheme("dark", {
                  background: "#111111",
                  surface: "#222222",
                  text: "#eeeeee",
                  muted: "#999999",
                  border: "#333333",
                  accent: "#60a5fa",
                  primary: "#2563eb",
                }).tokens,
              }}
            >
              <PluginsProvider active identity="u1">
                <PaneNavContext.Provider value={paneNav}>
                  <WindowContext.Provider value={options.windowHost ?? null}>
                    <AppTab
                      tab={callerTab}
                      identity="u1"
                      passive={options.passive}
                    />
                  </WindowContext.Provider>
                </PaneNavContext.Provider>
              </PluginsProvider>
            </FrameTheme.Provider>
          </HandoffProvider>,
        )
      })
      await act(async () => {
        await Bun.sleep(20)
      })
      const iframe = container.querySelector("iframe")
      if (iframe) {
        Object.defineProperty(iframe, "contentWindow", {
          configurable: true,
          value: fakeWindow,
        })
      }
    }

    const send = async (data: Record<string, unknown>) => {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { source: "open-bot-frame", ...data },
            source: fakeWindow,
          }),
        )
      })
      await act(async () => {
        await Bun.sleep(10)
      })
    }

    return {
      container,
      posted,
      frameRequests,
      render,
      send,
      replyFor(id: string) {
        return posted.find((msg) => msg.id === id)
      },
      async close() {
        await act(async () => root.unmount())
        container.remove()
        globalThis.fetch = realFetch
        globalThis.WebSocket = realWebSocket
      },
    }
  }

  test("handles apps-list, apps-open (direct + chooser), apps-embed, and pane-open with params", async () => {
    const openedSplit: { url: string; width: number | null }[] = []
    const openedCurrent: string[] = []
    const openedWindow: { key: string; launch?: unknown }[] = []
    const winHost: WindowHost = {
      focus: () => {},
      publish: () => {},
      open: (key, launch) => {
        openedWindow.push({ key, launch })
        return true
      },
      openSplit: (url, width) => {
        openedSplit.push({ url, width })
        return true
      },
      openCurrent: (url) => {
        openedCurrent.push(url)
        return true
      },
    }

    const view = mountHost({ windowHost: winHost })
    try {
      await view.render()

      // 1. apps-list filtered by extension (from file path)
      await view.send({
        type: "apps-list",
        id: "list-csv",
        filter: { extension: "/home/agent/workspace/q4.csv" },
      })
      expect(view.replyFor("list-csv")).toMatchObject({
        ok: true,
        value: [
          expect.objectContaining({
            app: "stock-dashboard:stock",
            preferred: true,
            extensions: [".tsv", ".csv"],
          }),
          expect.objectContaining({
            app: "sheet-pro:editor",
            extensions: [".csv", ".xlsx"],
          }),
        ],
      })

      // 2. apps-open explicit target in split pane with path + params
      await view.send({
        type: "apps-open",
        id: "open-pdf",
        app: "pdf-viewer:viewer",
        path: "/annotated",
        params: { file: "/home/agent/workspace/report.pdf", page: 3 },
        target: "split",
        width: 0.5,
      })
      expect(view.replyFor("open-pdf")).toMatchObject({
        ok: true,
        value: {
          status: "opened",
          app: "pdf-viewer:viewer",
          pluginId: "pdf-viewer",
          tabId: "viewer",
          path: "/annotated",
          params: { file: "/home/agent/workspace/report.pdf", page: 3 },
        },
      })
      expect(openedSplit).toHaveLength(1)
      expect(openedSplit[0]?.width).toBe(0.5)
      const splitUrl = new URL(openedSplit[0]!.url, "http://localhost")
      expect(splitUrl.pathname).toBe("/pdf-viewer:viewer")
      expect(splitUrl.searchParams.get("obpath")).toBe("/annotated")
      expect(JSON.parse(splitUrl.searchParams.get("obparams") ?? "null")).toEqual({
        file: "/home/agent/workspace/report.pdf",
        page: 3,
      })

      // 3. apps-open target: "current"
      await view.send({
        type: "apps-open",
        id: "open-cur",
        app: "sheet-pro:editor",
        params: { file: "/home/agent/workspace/q4.csv" },
        target: "current",
      })
      expect(view.replyFor("open-cur")).toMatchObject({
        ok: true,
        value: { status: "opened", app: "sheet-pro:editor" },
      })
      expect(openedCurrent).toHaveLength(1)
      expect(openedCurrent[0]).toContain("/sheet-pro:editor?obparams=")

      // 4. apps-open with extension only opens the native "Open with…" chooser dialog
      await view.send({
        type: "apps-open",
        id: "open-chooser",
        extension: ".csv",
        params: { file: "/home/agent/workspace/q4.csv" },
      })
      expect(view.replyFor("open-chooser")).toBeUndefined()
      const buttons = [...document.querySelectorAll("button")]
      const sheetBtn = buttons.find((b) => b.textContent?.includes("Sheet Pro"))
      expect(sheetBtn).toBeDefined()
      await act(async () => {
        trustedClick(sheetBtn!)
      })
      expect(view.replyFor("open-chooser")).toMatchObject({
        ok: true,
        value: { status: "opened", app: "sheet-pro:editor" },
      })
      expect(openedSplit).toHaveLength(2)
      expect(openedSplit[1]?.url).toContain("/sheet-pro:editor?obparams=")

      // 5. apps-embed mints one-time embed URL with params + theme
      await view.send({
        type: "apps-embed",
        id: "embed-pdf",
        extension: "/home/agent/workspace/report.pdf",
        params: { file: "/home/agent/workspace/report.pdf", page: 1 },
      })
      const embedReply = view.replyFor("embed-pdf") as {
        ok: boolean
        value: Record<string, unknown>
      }
      expect(embedReply.ok).toBe(true)
      expect(embedReply.value).toMatchObject({
        status: "embedded",
        url: "http://localhost/api/pages/_embed/ticket-abc12345678901234567890123456789012345678",
        sandbox: EMBED_SANDBOX,
        referrerPolicy: "no-referrer",
        app: "pdf-viewer:viewer",
        pluginId: "pdf-viewer",
        tabId: "viewer",
        title: "Document",
        path: "/view",
        params: { file: "/home/agent/workspace/report.pdf", page: 1 },
      })
      expect(view.frameRequests.at(-1)?.body).toMatchObject({
        pluginId: "pdf-viewer",
        path: "/view",
        embed: true,
        params: { file: "/home/agent/workspace/report.pdf", page: 1 },
        theme: "dark",
      })

      // 6. pane-open (window.open) supports optional path and params
      await view.send({
        type: "pane-open",
        id: "win-open",
        tab: "detail",
        path: "/item",
        params: { id: "123" },
      })
      expect(view.replyFor("win-open")).toMatchObject({ ok: true, value: true })
      expect(openedWindow).toEqual([
        { key: "files:detail", launch: { path: "/item", params: { id: "123" } } },
      ])
    } finally {
      await view.close()
    }
  })

  test("refuses apps-list, apps-open, and apps-embed on passive frames", async () => {
    const view = mountHost({ passive: true })
    try {
      await view.render()
      await view.send({ type: "apps-list", id: "p-list", filter: {} })
      expect(view.replyFor("p-list")).toMatchObject({
        ok: false,
        error: { code: "unavailable" },
      })
      await view.send({
        type: "apps-embed",
        id: "p-embed",
        app: "pdf-viewer:viewer",
      })
      expect(view.replyFor("p-embed")).toMatchObject({
        ok: false,
        error: { code: "unavailable" },
      })
    } finally {
      await view.close()
    }
  })

  test("delivers live via ob-app-open and returns status already_open when target is open in split screen", async () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    const callerPosted: Record<string, unknown>[] = []
    const targetPosted: Record<string, unknown>[] = []
    const embedMints: Record<string, unknown>[] = []
    const openedSplit: string[] = []
    const realFetch = globalThis.fetch
    const realWebSocket = globalThis.WebSocket

    class FakeSocket {
      onopen: (() => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      close() {}
    }
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost")
      if (url.pathname === "/api/plugins/installed") {
        return new Response(
          JSON.stringify({
            plugins: samplePlugins,
            policy: "manual",
            configured: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.pathname === "/api/pages/frame") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        if (body.embed === true) {
          embedMints.push(body)
          return new Response(
            JSON.stringify({
              embedUrl: "/api/pages/_embed/ticket-forced123456789012345678901234567890123456",
              expiresAt: Date.now() + 60_000,
              isolated: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response(
          JSON.stringify({
            frameUrl: `/api/pages/_frame/tok-${String(body.pluginId)}-${"a".repeat(40)}/`,
            isolated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 200 })
    }) as typeof fetch

    const callerWin = {
      postMessage: (data: Record<string, unknown>) => callerPosted.push(data),
    } as unknown as Window
    const targetWin = {
      postMessage: (data: Record<string, unknown>) => targetPosted.push(data),
    } as unknown as Window

    const paneNav: PaneNav = {
      pathname: "/files:explorer",
      search: "",
      active: true,
      pushSearch: () => true,
      backOr: () => {},
    }
    const winHost: WindowHost = {
      focus: () => {},
      publish: () => {},
      open: () => true,
      openSplit: (url) => {
        openedSplit.push(url)
        return true
      },
    }
    const callerTab: PluginTab = {
      key: "files:explorer",
      pluginId: "files",
      installId: "inst-files",
      pluginName: "File Manager",
      tabId: "explorer",
      title: "Files",
      kind: "app",
      path: "/",
    }
    const targetTab: PluginTab = {
      key: "pdf-viewer:viewer",
      pluginId: "pdf-viewer",
      installId: "inst-pdf",
      pluginName: "PDF Viewer",
      tabId: "viewer",
      title: "Document",
      kind: "app",
      path: "/view",
    }

    try {
      await act(async () => {
        root.render(
          <HandoffProvider fr={false}>
            <PluginsProvider active identity="u1">
              <PaneNavContext.Provider value={paneNav}>
                <WindowContext.Provider value={winHost}>
                  <AppTab tab={callerTab} identity="u1" onPaneWidth={() => {}} />
                  <AppTab tab={targetTab} identity="u1" onPaneWidth={() => {}} />
                </WindowContext.Provider>
              </PaneNavContext.Provider>
            </PluginsProvider>
          </HandoffProvider>,
        )
      })
      await act(async () => {
        await Bun.sleep(25)
      })
      const iframes = container.querySelectorAll("iframe")
      expect(iframes).toHaveLength(2)
      Object.defineProperty(iframes[0]!, "contentWindow", {
        configurable: true,
        value: callerWin,
      })
      Object.defineProperty(iframes[1]!, "contentWindow", {
        configurable: true,
        value: targetWin,
      })

      const sendFromCaller = async (data: Record<string, unknown>) => {
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: { source: "open-bot-frame", ...data },
              source: callerWin,
            }),
          )
        })
        await act(async () => {
          await Bun.sleep(10)
        })
      }

      // 0. Before target split pane announces ob-ready (cold start), apps-embed does NOT drop
      //    the handoff by prematurely returning already_open
      await sendFromCaller({
        type: "apps-embed",
        id: "embed-before-ready",
        app: "pdf-viewer:viewer",
        params: { file: "/home/agent/workspace/early.pdf" },
      })
      expect(embedMints).toHaveLength(1)
      expect(embedMints[0]).toMatchObject({
        fromPluginId: "files",
        tabId: "viewer",
      })
      expect(callerPosted.find((m) => m.id === "embed-before-ready")).toMatchObject({
        ok: true,
        value: { status: "embedded" },
      })
      embedMints.length = 0

      // Target split pane announces ob-ready -> now live handoffs reuse it without refresh
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { source: "open-bot-frame", type: "ob-ready" },
            source: targetWin,
          }),
        )
      })
      await act(async () => {
        await Bun.sleep(10)
      })

      // 1. apps-embed detects pdf-viewer:viewer is already open in split screen:
      //    returns status: "already_open", url: null, mints NO embed ticket, delivers live via ob-app-open
      await sendFromCaller({
        type: "apps-embed",
        id: "embed-live",
        extension: "/home/agent/workspace/contract.pdf",
        params: { file: "/home/agent/workspace/contract.pdf", page: 4 },
      })
      expect(embedMints).toHaveLength(0)
      expect(callerPosted.find((m) => m.id === "embed-live")).toMatchObject({
        ok: true,
        value: {
          status: "already_open",
          url: null,
          expiresAt: null,
          app: "pdf-viewer:viewer",
          params: { file: "/home/agent/workspace/contract.pdf", page: 4 },
        },
      })
      expect(targetPosted.find((m) => m.type === "ob-app-open")).toEqual({
        source: "open-bot-shell",
        type: "ob-app-open",
        event: {
          from: "files",
          tabId: "viewer",
          path: "/view",
          params: { file: "/home/agent/workspace/contract.pdf", page: 4 },
          live: true,
        },
      })

      // 2. apps-open also delivers live without refreshing or navigating split pane
      await sendFromCaller({
        type: "apps-open",
        id: "open-live",
        app: "pdf-viewer:viewer",
        params: { file: "/home/agent/workspace/second.pdf" },
      })
      expect(openedSplit).toHaveLength(0)
      expect(callerPosted.find((m) => m.id === "open-live")).toMatchObject({
        ok: true,
        value: {
          status: "already_open",
          app: "pdf-viewer:viewer",
          params: { file: "/home/agent/workspace/second.pdf" },
        },
      })
      expect(targetPosted.filter((m) => m.type === "ob-app-open")).toHaveLength(2)

      // 3. forceEmbed: true bypasses already_open and mints an embedded iframe anyway
      await sendFromCaller({
        type: "apps-embed",
        id: "embed-forced",
        app: "pdf-viewer:viewer",
        params: { file: "/home/agent/workspace/inline.pdf" },
        forceEmbed: true,
      })
      expect(embedMints).toHaveLength(1)
      expect(callerPosted.find((m) => m.id === "embed-forced")).toMatchObject({
        ok: true,
        value: {
          status: "embedded",
          url: "http://localhost/api/pages/_embed/ticket-forced123456789012345678901234567890123456",
        },
      })

      // 4. Route mismatch (/settings requested while /view is open) does NOT falsely reuse
      await sendFromCaller({
        type: "apps-open",
        id: "open-different-route",
        app: "pdf-viewer:viewer",
        path: "/settings",
        params: { file: "/home/agent/workspace/other.pdf" },
      })
      expect(openedSplit).toHaveLength(1)
      expect(openedSplit[0]).toContain("obpath=%2Fsettings")
      expect(callerPosted.find((m) => m.id === "open-different-route")).toMatchObject({
        ok: true,
        value: { status: "opened", path: "/settings" },
      })

      // 5. Chooser dialog picking an already-open split app returns already_open, and a second chooser returns apps_busy
      await sendFromCaller({
        type: "apps-open",
        id: "open-with-pdf",
        extension: ".pdf",
        params: { file: "/home/agent/workspace/from-chooser.pdf" },
      })
      const dialog = document.querySelector("[role='dialog']")
      expect(dialog).not.toBeNull()
      // Concurrent chooser request from same or another pane is rejected with apps_busy
      await sendFromCaller({
        type: "apps-open",
        id: "open-with-busy",
        extension: ".csv",
      })
      expect(callerPosted.find((m) => m.id === "open-with-busy")).toMatchObject({
        ok: false,
        error: { code: "apps_busy" },
      })
      // Clicking Cancel cancels the chooser cleanly
      const cancelBtn = Array.from(document.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Cancel",
      )
      expect(cancelBtn).toBeDefined()
      await act(async () => {
        cancelBtn!.click()
      })
      await act(async () => {
        await Bun.sleep(10)
      })
      expect(callerPosted.find((m) => m.id === "open-with-pdf")).toMatchObject({
        ok: false,
        error: { code: "cancelled" },
      })
    } finally {
      await act(async () => root.unmount())
      container.remove()
      globalThis.fetch = realFetch
      globalThis.WebSocket = realWebSocket
    }
  })

  test("refuses apps-open when pane is unfocused and refuses apps-embed while an overlay is open", async () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    const posted: Record<string, unknown>[] = []
    const realFetch = globalThis.fetch
    const realWebSocket = globalThis.WebSocket

    class FakeSocket {
      close() {}
    }
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost")
      if (url.pathname === "/api/plugins/installed") {
        return new Response(
          JSON.stringify({ plugins: samplePlugins, fileDefaults: [], policy: "manual", configured: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.pathname === "/api/pages/frame") {
        return new Response(
          JSON.stringify({
            frameUrl: "/api/pages/_frame/tok1234567890123456789012345678901234567890123/",
            isolated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 200 })
    }) as typeof fetch

    const fakeWin = {
      postMessage(data: Record<string, unknown>) {
        posted.push(data)
      },
    } as unknown as Window
    const inactivePaneNav: PaneNav = {
      pathname: "/files:explorer",
      search: "",
      active: false,
      pushSearch: () => true,
      backOr: () => {},
    }
    const winHost: WindowHost = {
      windowId: 1,
      focus() {},
      publish() {},
      open: () => true,
      openSplit: () => true,
    }
    const callerTab: PluginTab = {
      key: "files:explorer",
      pluginId: "files",
      installId: "inst-files",
      pluginName: "File Manager",
      tabId: "explorer",
      title: "Files",
      kind: "app",
      path: "/",
    }

    try {
      await act(async () => {
        root.render(
          <HandoffProvider fr={false}>
            <PluginsProvider active identity="u1">
              <PaneNavContext.Provider value={inactivePaneNav}>
                <WindowContext.Provider value={winHost}>
                  <AppTab tab={callerTab} identity="u1" />
                </WindowContext.Provider>
              </PaneNavContext.Provider>
            </PluginsProvider>
          </HandoffProvider>,
        )
      })
      await act(async () => {
        await Bun.sleep(20)
      })
      const iframe = container.querySelector("iframe")!
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin })

      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { source: "open-bot-frame", type: "apps-open", id: "unfocused", app: "pdf-viewer:viewer" },
            source: fakeWin,
          }),
        )
      })
      await act(async () => {
        await Bun.sleep(10)
      })
      expect(posted.find((m) => m.id === "unfocused")).toMatchObject({
        ok: false,
        error: { code: "unavailable" },
      })

      // Also verify apps-embed is refused while an overlay dialog is open
      const overlayId = Symbol("test-overlay")
      registerOverlay(overlayId)
      try {
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: { source: "open-bot-frame", type: "apps-embed", id: "embed-under-overlay", app: "pdf-viewer:viewer" },
              source: fakeWin,
            }),
          )
        })
        await act(async () => {
          await Bun.sleep(10)
        })
        expect(posted.find((m) => m.id === "embed-under-overlay")).toMatchObject({
          ok: false,
          error: { code: "unavailable" },
        })
      } finally {
        unregisterOverlay(overlayId)
      }
      // Also verify apps-embed propagates 429 rate_limited cleanly when not under overlay
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://localhost")
        if (url.pathname === "/api/pages/frame") {
          return new Response(
            JSON.stringify({ error: "too many embed requests", code: "rate_limited" }),
            { status: 429, headers: { "content-type": "application/json" } },
          )
        }
        return new Response("{}", { status: 200 })
      }) as typeof fetch
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { source: "open-bot-frame", type: "apps-embed", id: "embed-rate-limited", app: "pdf-viewer:viewer" },
            source: fakeWin,
          }),
        )
      })
      await act(async () => {
        await Bun.sleep(10)
      })
      expect(posted.find((m) => m.id === "embed-rate-limited")).toMatchObject({
        ok: false,
        error: { code: "rate_limited" },
      })
    } finally {
      await act(async () => root.unmount())
      container.remove()
      globalThis.fetch = realFetch
      globalThis.WebSocket = realWebSocket
    }
  })

  test("chooser click returns apps_unavailable if candidate plugin is disabled while dialog is open", async () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    const posted: Record<string, unknown>[] = []
    const realFetch = globalThis.fetch
    const realWebSocket = globalThis.WebSocket
    let pdfEnabled = true
    let wsInstance: { onmessage: ((ev: { data: string }) => void) | null } | null = null

    class FakeSocket {
      onopen: (() => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((ev: { data: string }) => void) | null = null
      constructor() {
        wsInstance = this
      }
      close() {}
    }
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost")
      if (url.pathname === "/api/plugins/installed") {
        const list = samplePlugins.map((p) =>
          p.pluginId === "pdf-viewer" ? { ...p, enabled: pdfEnabled } : p,
        )
        return new Response(
          JSON.stringify({ plugins: list, fileDefaults: [], policy: "manual", configured: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.pathname === "/api/pages/frame") {
        return new Response(
          JSON.stringify({
            frameUrl: "/api/pages/_frame/tok1234567890123456789012345678901234567890123/",
            isolated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 200 })
    }) as typeof fetch

    const fakeWin = {
      postMessage(data: Record<string, unknown>) {
        posted.push(data)
      },
    } as unknown as Window
    const paneNav: PaneNav = {
      pathname: "/files:explorer",
      search: "",
      active: true,
      pushSearch: () => true,
      backOr: () => {},
    }
    const winHost: WindowHost = {
      windowId: 1,
      focus() {},
      publish() {},
      open: () => true,
      openSplit: () => true,
    }
    const callerTab: PluginTab = {
      key: "files:explorer",
      pluginId: "files",
      installId: "inst-files",
      pluginName: "File Manager",
      tabId: "explorer",
      title: "Files",
      kind: "app",
      path: "/",
    }

    try {
      await act(async () => {
        root.render(
          <HandoffProvider fr={false}>
            <PluginsProvider active identity="u1">
              <PaneNavContext.Provider value={paneNav}>
                <WindowContext.Provider value={winHost}>
                  <AppTab tab={callerTab} identity="u1" />
                </WindowContext.Provider>
              </PaneNavContext.Provider>
            </PluginsProvider>
          </HandoffProvider>,
        )
      })
      await act(async () => {
        await Bun.sleep(20)
      })
      const iframe = container.querySelector("iframe")!
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin })

      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { source: "open-bot-frame", type: "apps-open", id: "open-race", extension: ".pdf" },
            source: fakeWin,
          }),
        )
      })
      await act(async () => {
        await Bun.sleep(10)
      })
      const btn = Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("PDF Viewer"),
      )
      expect(btn).toBeDefined()

      // Disable pdf-viewer and trigger plugins.changed refresh while chooser stays open
      pdfEnabled = false
      await act(async () => {
        wsInstance?.onmessage?.({ data: JSON.stringify({ type: "plugins.changed" }) })
        await Bun.sleep(25)
      })

      await act(async () => {
        trustedClick(btn!)
      })
      await act(async () => {
        await Bun.sleep(10)
      })
      expect(posted.find((m) => m.id === "open-race")).toMatchObject({
        ok: false,
        error: { code: "apps_unavailable" },
      })
    } finally {
      await act(async () => root.unmount())
      container.remove()
      globalThis.fetch = realFetch
      globalThis.WebSocket = realWebSocket
    }
  })

  test("verifies filepath:<absolute-filepath> existence before forwarding apps-open, apps-embed, and apps-verify-files", async () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    const posted: Record<string, unknown>[] = []
    const openedSplit: string[] = []
    const verifiedBatches: string[][] = []
    const realFetch = globalThis.fetch
    const realWebSocket = globalThis.WebSocket

    class FakeSocket {
      close() {}
    }
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost")
      if (url.pathname === "/api/plugins/installed") {
        return new Response(
          JSON.stringify({ plugins: samplePlugins, fileDefaults: [], policy: "manual", configured: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.pathname === "/api/workspace/files/exists") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { paths?: string[] }
        const paths = body.paths ?? []
        verifiedBatches.push(paths)
        if (paths.every((p) => p === "/home/agent/workspace/exists.pdf")) {
          return new Response(JSON.stringify({ ok: true, exists: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        return new Response(
          JSON.stringify({ ok: false, exists: false, code: "file_not_found", error: "the file does not exists" }),
          { status: 404, headers: { "content-type": "application/json" } },
        )
      }
      if (url.pathname === "/api/pages/frame") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { embed?: boolean }
        if (body.embed) {
          return new Response(
            JSON.stringify({
              embedUrl: "/api/pages/_embed/ticket-fp1234567890123456789012345678901234567890",
              expiresAt: Date.now() + 60_000,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response(
          JSON.stringify({
            frameUrl: "/api/pages/_frame/tok1234567890123456789012345678901234567890123/",
            isolated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 200 })
    }) as typeof fetch

    const fakeWin = {
      postMessage(data: Record<string, unknown>) {
        posted.push(data)
      },
    } as unknown as Window
    const paneNav: PaneNav = {
      pathname: "/files:explorer",
      search: "",
      active: true,
      pushSearch: () => true,
      backOr: () => {},
    }
    const winHost: WindowHost = {
      windowId: 1,
      focus() {},
      publish() {},
      open: () => true,
      openSplit: (url) => {
        openedSplit.push(url)
        return true
      },
    }
    const callerTab: PluginTab = {
      key: "files:explorer",
      pluginId: "files",
      installId: "inst-files",
      pluginName: "File Manager",
      tabId: "explorer",
      title: "Files",
      kind: "app",
      path: "/",
    }

    try {
      await act(async () => {
        root.render(
          <HandoffProvider fr={false}>
            <PluginsProvider active identity="u1">
              <PaneNavContext.Provider value={paneNav}>
                <WindowContext.Provider value={winHost}>
                  <AppTab tab={callerTab} identity="u1" />
                </WindowContext.Provider>
              </PaneNavContext.Provider>
            </PluginsProvider>
          </HandoffProvider>,
        )
      })
      await act(async () => {
        await Bun.sleep(20)
      })
      const iframe = container.querySelector("iframe")!
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin })

      const send = async (data: Record<string, unknown>) => {
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: { source: "open-bot-frame", ...data },
              source: fakeWin,
            }),
          )
        })
        await act(async () => {
          await Bun.sleep(15)
        })
      }

      // 1. Malformed relative filepath: rejected immediately without server fetch
      await send({
        type: "apps-open",
        id: "fp-rel",
        app: "pdf-viewer:viewer",
        params: { file: "filepath:relative.pdf" },
      })
      expect(verifiedBatches).toHaveLength(0)
      expect(openedSplit).toHaveLength(0)
      expect(posted.find((m) => m.id === "fp-rel")).toMatchObject({
        ok: false,
        error: { code: "file_not_found", message: "the file does not exists" },
      })

      // 2. Non-existent desktop file returns exact error and never opens target
      await send({
        type: "apps-open",
        id: "fp-missing",
        app: "pdf-viewer:viewer",
        params: { file: "filepath:/home/agent/workspace/missing.pdf" },
      })
      expect(verifiedBatches).toEqual([["/home/agent/workspace/missing.pdf"]])
      expect(openedSplit).toHaveLength(0)
      expect(posted.find((m) => m.id === "fp-missing")).toMatchObject({
        ok: false,
        error: { code: "file_not_found", message: "the file does not exists" },
      })

      // 3. Existing desktop file passes verification and forwards to target app
      await send({
        type: "apps-open",
        id: "fp-ok",
        app: "pdf-viewer:viewer",
        params: { file: "filepath:/home/agent/workspace/exists.pdf" },
      })
      expect(openedSplit).toHaveLength(1)
      expect(posted.find((m) => m.id === "fp-ok")).toMatchObject({
        ok: true,
        value: {
          status: "opened",
          params: { file: "filepath:/home/agent/workspace/exists.pdf" },
        },
      })

      // 4. Plain non-filepath string skips file existence check completely
      const batchesBeforePlain = verifiedBatches.length
      await send({
        type: "apps-open",
        id: "plain-str",
        app: "pdf-viewer:viewer",
        params: { label: "just a simple string" },
      })
      expect(verifiedBatches.length).toBe(batchesBeforePlain)
      expect(posted.find((m) => m.id === "plain-str")).toMatchObject({
        ok: true,
        value: { status: "opened" },
      })

      // 5. apps-embed and apps-verify-files reject missing files too
      await send({
        type: "apps-embed",
        id: "embed-missing",
        app: "pdf-viewer:viewer",
        params: { file: "filepath:/home/agent/workspace/missing.pdf" },
      })
      expect(posted.find((m) => m.id === "embed-missing")).toMatchObject({
        ok: false,
        error: { code: "file_not_found", message: "the file does not exists" },
      })

      await send({
        type: "apps-verify-files",
        id: "verify-ok",
        params: { file: "filepath:/home/agent/workspace/exists.pdf" },
      })
      expect(posted.find((m) => m.id === "verify-ok")).toMatchObject({
        ok: true,
        value: true,
      })
    } finally {
      await act(async () => root.unmount())
      container.remove()
      globalThis.fetch = realFetch
      globalThis.WebSocket = realWebSocket
    }
  })

  test("apps.open({ target: 'modal' }) enforces same-plugin fast path, cross-plugin consent, cooldown, rate limit, autoPopupAllowed, and surface lockdown", async () => {
    resetPluginModalRateLimitsForTest()
    const realFetch = globalThis.fetch
    const realWebSocket = globalThis.WebSocket
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    const posted: Record<string, unknown>[] = []
    const openedModals: DashboardModalRequest[] = []
    let dismissedAt = 0

    globalThis.WebSocket = class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
      send() {}
    } as unknown as typeof WebSocket

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("/api/plugins/installed")) {
        return new Response(
          JSON.stringify({
            plugins: samplePlugins.map((p) => ({ ...p, frameRevision: "rev-1" })),
            fileDefaults: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/api/pages/frame")) {
        return new Response(
          JSON.stringify({
            frameUrl: "/api/pages/_frame/modal-test-tok/",
            expiresAt: Date.now() + 60_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 200 })
    }) as typeof fetch

    const fakeWin = {
      postMessage(data: Record<string, unknown>) {
        posted.push(data)
      },
    } as unknown as Window
    const paneNav: PaneNav = {
      pathname: "/files:explorer",
      search: "",
      active: true,
      pushSearch: () => true,
      backOr: () => {},
    }
    const winHost: WindowHost = {
      windowId: 1,
      focus() {},
      publish() {},
      open: () => true,
      openSplit: () => true,
    }
    const embedsCtx: PluginEmbedsContextValue = {
      account: "u1",
      protectedForModal: false,
      layout: { v: 1, dockEdge: "bottom", dockSize: "medium", entries: [] },
      revision: 0,
      loading: false,
      desktopPhase: "running",
      waking: false,
      wakeDesktop: async () => true,
      dockOpen: false,
      setDockOpen: () => {},
      toggleDock: () => {},
      modal: null,
      openModal: (req) => {
        openedModals.push(req)
        return true
      },
      closeModal: () => {},
      lastDismissedAt: () => dismissedAt,
      pin: async () => true,
      unpin: async () => true,
      move: async () => true,
      updateEntry: async () => true,
      setDockEdge: async () => true,
      setDockSize: async () => true,
      openPicker: () => {},
      openFullApp: () => true,
      openInSplit: () => true,
      onDesk: false,
      fr: false,
    }
    const callerTab: PluginTab = {
      key: "files:explorer",
      pluginId: "files",
      installId: "inst-files",
      frameRevision: "rev-1",
      pluginName: "File Manager",
      tabId: "explorer",
      title: "Files",
      kind: "app",
      path: "/",
    }

    try {
      await act(async () => {
        root.render(
          <HandoffProvider fr={false}>
            <PluginsProvider active identity="u1">
              <PluginEmbedsContext.Provider value={embedsCtx}>
                <PaneNavContext.Provider value={paneNav}>
                  <WindowContext.Provider value={winHost}>
                    <AppTab tab={callerTab} identity="u1" />
                  </WindowContext.Provider>
                </PaneNavContext.Provider>
              </PluginEmbedsContext.Provider>
            </PluginsProvider>
          </HandoffProvider>,
        )
      })
      await act(async () => {
        await Bun.sleep(20)
      })
      const iframe = container.querySelector("iframe")!
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin })

      const send = async (data: Record<string, unknown>) => {
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: { source: "open-bot-frame", ...data },
              source: fakeWin,
            }),
          )
        })
        await act(async () => {
          await Bun.sleep(15)
        })
      }

      // 1. Same-plugin target: "modal" opens directly with modalSize and strips reserved ob* params
      await send({
        type: "apps-open",
        id: "m-self",
        tab: "detail",
        target: "modal",
        modalSize: "compact",
        path: "/detail?view=1&obthread=evil",
      })
      expect(openedModals).toHaveLength(1)
      expect(openedModals[0]).toMatchObject({
        tabKey: "files:detail",
        size: "compact",
        path: "/detail?view=1",
        openedByPluginId: "files",
      })
      expect(posted.find((m) => m.id === "m-self")).toMatchObject({
        ok: true,
        value: { status: "opened", app: "files:detail" },
      })

      // 2. Invalid modalSize or width with target: "modal" is rejected
      await send({
        type: "apps-open",
        id: "m-bad-size",
        tab: "detail",
        target: "modal",
        modalSize: "fullscreen",
      })
      expect(posted.find((m) => m.id === "m-bad-size")).toMatchObject({
        ok: false,
        error: { code: "invalid_request" },
      })
      await send({
        type: "apps-open",
        id: "m-bad-width",
        tab: "detail",
        target: "modal",
        width: 0.5,
      })
      expect(posted.find((m) => m.id === "m-bad-width")).toMatchObject({
        ok: false,
        error: { code: "invalid_request" },
      })

      // 3. Cross-plugin target: "modal" requires trusted soleReview consent dialog
      await send({
        type: "apps-open",
        id: "m-cross",
        app: "pdf-viewer:viewer",
        target: "modal",
        modalSize: "medium",
      })
      const dialog = document.querySelector('[role="dialog"][data-ob-ui-protected="true"]')
      expect(dialog).not.toBeNull()
      expect(openedModals).toHaveLength(1)
      const approveBtn = Array.from(dialog!.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("PDF Viewer"),
      )
      expect(approveBtn).toBeDefined()
      // Untrusted click ignored
      act(() => approveBtn!.click())
      expect(openedModals).toHaveLength(1)
      // Extra overlay blocks soleReview
      const extraOverlay = Symbol("extra")
      registerOverlay(extraOverlay)
      act(() => trustedClick(approveBtn!))
      expect(openedModals).toHaveLength(1)
      unregisterOverlay(extraOverlay)
      // Trusted soleReview click approves and opens modal
      await act(async () => {
        trustedClick(approveBtn!)
      })
      expect(openedModals).toHaveLength(2)
      expect(openedModals[1]).toMatchObject({
        tabKey: "pdf-viewer:viewer",
        size: "medium",
      })
      expect(posted.find((m) => m.id === "m-cross")).toMatchObject({
        ok: true,
        value: { status: "opened", app: "pdf-viewer:viewer" },
      })

      // 4. Dismissal cooldown rejects before consuming rate-limit budget
      dismissedAt = Date.now()
      await send({
        type: "apps-open",
        id: "m-cool",
        tab: "detail",
        target: "modal",
      })
      expect(posted.find((m) => m.id === "m-cool")).toMatchObject({
        ok: false,
        error: { code: "rate_limited", message: "Modal recently dismissed" },
      })
      dismissedAt = 0

      // 5. Remaining 3 slots succeed (total 5/min), 6th hits rate_limited
      for (const id of ["m-3", "m-4", "m-5"]) {
        await send({ type: "apps-open", id, tab: "detail", target: "modal" })
        expect(posted.find((m) => m.id === id)).toMatchObject({ ok: true })
      }
      await send({ type: "apps-open", id: "m-6", tab: "detail", target: "modal" })
      expect(posted.find((m) => m.id === "m-6")).toMatchObject({
        ok: false,
        error: { code: "rate_limited", message: "Too many modal requests" },
      })

      // 6. Disabling autoPopup denies modal opens
      resetPluginModalRateLimitsForTest()
      localStorage.setItem("ob-floating:u1", JSON.stringify({ blocked: ["files"] }))
      await send({ type: "apps-open", id: "m-nopop", tab: "detail", target: "modal" })
      expect(posted.find((m) => m.id === "m-nopop")).toMatchObject({
        ok: false,
        error: { code: "denied" },
      })
      localStorage.removeItem("ob-floating:u1")
    } finally {
      localStorage.removeItem("ob-floating:u1")
      resetPluginModalRateLimitsForTest()
      await act(async () => root.unmount())
      container.remove()
      globalThis.fetch = realFetch
      globalThis.WebSocket = realWebSocket
    }
  })
})
