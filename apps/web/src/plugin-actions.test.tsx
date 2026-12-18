import { GlobalRegistrator } from "@happy-dom/global-registrator"

// A DOM for this file only. Bun orders test files by size, and a file that
// server-renders (header.render.test.tsx) relies on `document` being
// undefined — mui-lite portals as soon as a DOM exists — so what this file
// registers, it unregisters.
const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { createRoot } from "react-dom/client"
import {
  type PluginAction,
  PluginActionRow,
  pluginActionsOf,
  pluginActionUrl,
} from "./plugin-actions"
import { type PluginTab, pluginTabs } from "./plugin-tabs"
import type { InstalledPluginInfo } from "./plugin-ui"

afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

// A plugin's chat action buttons (`dashboard.actions`): what they open,
// when they wait for a conversation, and what the pane is told.

const plugin = (overrides: {
  id?: string
  enabled?: boolean
  actions?: unknown
  tabs?: unknown
}): InstalledPluginInfo =>
  ({
    id: "row",
    pluginId: overrides.id ?? "notes-pro",
    version: "1.0.0",
    name: "Notes",
    description: "",
    author: "a",
    repo: "a/b",
    enabled: overrides.enabled ?? true,
    permissions: [],
    manifest: {
      dashboard: {
        pages: { entry: "server.ts" },
        tabs: overrides.tabs ?? [
          { id: "board", title: "Board", kind: "app" },
          {
            id: "log",
            title: "Log",
            kind: "page",
            cards: [{ kind: "markdown", text: "x" }],
          },
        ],
        actions: overrides.actions ?? [
          {
            id: "open-board",
            label: "Board",
            icon: "📋",
            tab: "board",
            context: ["thread"],
          },
          {
            id: "tools",
            label: "Tools",
            tab: "board",
            path: "/tools",
            width: 0.4,
          },
        ],
      },
    },
    readme: null,
    createdAt: 0,
    updatedAt: 0,
  }) as unknown as InstalledPluginInfo

const tabsOf = (plugins: InstalledPluginInfo[]): PluginTab[] =>
  pluginTabs(plugins)

describe("plugin chat actions", () => {
  test("only requests a scoped badge with a thread and hides empty counts", async () => {
    const plugins = [
      plugin({
        actions: [
          {
            id: "notes",
            label: "Notes",
            tab: "board",
            context: ["thread"],
            badge: true,
          },
        ],
      }),
    ]
    const actions = pluginActionsOf(plugins, tabsOf(plugins))
    const host = document.createElement("div")
    const root = createRoot(host)
    const original = globalThis.fetch
    const seen: (string | null)[] = []
    globalThis.fetch = (async (_url, init) => {
      const thread = new Headers(init?.headers).get("x-open-bot-thread")
      seen.push(thread)
      return Response.json({ count: thread === "a" ? 3 : 0 })
    }) as typeof fetch
    const show = (threadId: string) =>
      act(async () => {
        root.render(
          <PluginActionRow
            userId="u"
            actions={actions}
            threadId={threadId}
            onOpen={() => {}}
          />,
        )
      })
    try {
      await show("")
      await show("a")
      expect(host.querySelector(".ob-plugin-action-badge")?.textContent).toBe(
        "3",
      )
      await show("b")
      expect(host.querySelector(".ob-plugin-action-badge")).toBeNull()
      expect(seen).toEqual(["a", "b"])
    } finally {
      globalThis.fetch = original
      act(() => root.unmount())
    }
  })
  test("the shortcut targets only the focused composer and Escape restores its draft", async () => {
    const actions = pluginActionsOf([plugin({})], tabsOf([plugin({})]))
    const host = document.body.appendChild(document.createElement("div"))
    const root = createRoot(host)
    try {
      act(() => root.render(<>{["left", "right"].map(threadId => (
        <div className="ob-composer" key={threadId}>
          <textarea defaultValue="draft" />
          <PluginActionRow actions={actions} userId="test" threadId={threadId} onOpen={() => {}} />
        </div>
      ))}</>))
      const input = host.querySelectorAll("textarea")[1]!
      input.focus()
      act(() => {input.dispatchEvent(new KeyboardEvent("keydown", {code:"Space", metaKey:true, shiftKey:true, bubbles:true}))})
      await new Promise(resolve => setTimeout(resolve, 5))
      expect(Array.from(host.querySelectorAll(".ob-toolbox"), item => item.getAttribute("aria-expanded"))).toEqual(["false", "true"])
      act(() => {window.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape"}))})
      expect(document.querySelector(".ob-plugin-dropdown")).toBeNull()
      expect(document.activeElement === input).toBe(true)
      expect(input.value).toBe("draft")
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })

  test("the composer shortcut opens favorites first for its account", () => {
    const plugins = [
      plugin({
        actions: Array.from("ABCDE", (label) => ({
          id: label,
          label,
          tab: "board",
        })),
      }),
    ]
    const actions = pluginActionsOf(plugins, tabsOf(plugins))
    const host = document.body.appendChild(document.createElement("div"))
    host.className = "ob-composer"
    const root = createRoot(host)
    const opened: string[] = []
    function render(userId: string, count = 5) {
      act(() =>
        root.render(
          <PluginActionRow
            key={userId}
            userId={userId}
            actions={actions.slice(0, count)}
            threadId=""
            onOpen={(url) => opened.push(url)}
          />,
        ),
      )
    }
    function click(selector: string) {
      const button = document.querySelector<HTMLButtonElement>(selector)
      if (!button) throw Error(selector)
      act(() => button.click())
    }
    const main = () =>
      Array.from(
        document.querySelectorAll(".ob-plugin-dropdown .ob-plugin-action-label"),
        (el) => el.firstChild?.textContent,
      ).join("")
    function open() {
      act(() => { window.dispatchEvent(new KeyboardEvent('keydown', {key:' ', shiftKey:true, ctrlKey:true})) })
    }
    render("first")
    open()
    expect(main()).toBe("ABCDE")
    click('.ob-plugin-option:last-of-type .ob-plugin-star')
    expect(main()).toBe("EABCD")
    expect(opened).toEqual([])
    click(".ob-plugin-dropdown .ob-plugin-action")
    expect(opened).toEqual(["/notes-pro:board?obaction=E"])
    render("second")
    open()
    expect(main()).toBe("ABCDE")
    render("first")
    open()
    expect(main()).toBe("EABCD")
    render("single", 1)
    open()
    expect(main()).toBe("A")
    expect(opened).toHaveLength(1)
    act(() => root.unmount())
    host.remove()
    localStorage.removeItem("ob-plugin-action-favorites:first")
  })

  test("come from enabled plugins, and only for a tab the pane can render", () => {
    const actions = pluginActionsOf([plugin({})], tabsOf([plugin({})]))
    expect(actions).toEqual([
      {
        key: "notes-pro:open-board",
        pluginId: "notes-pro",
        pluginName: "Notes",
        label: "Board",
        icon: "📋",
        tabKey: "notes-pro:board",
        path: null,
        thread: true,
        width: null,
      },
      {
        key: "notes-pro:tools",
        pluginId: "notes-pro",
        pluginName: "Notes",
        label: "Tools",
        icon: undefined,
        tabKey: "notes-pro:board",
        path: "/tools",
        thread: false,
        width: 0.4,
      },
    ])
    expect(
      pluginActionsOf([plugin({ enabled: false })], tabsOf([plugin({})])),
    ).toEqual([])
    // A page tab, or a tab of another plugin, is not a page a pane renders.
    expect(
      pluginActionsOf(
        [
          plugin({
            actions: [
              { id: "a", label: "A", tab: "log" },
              { id: "b", label: "B", tab: "other:board" },
            ],
          }),
        ],
        tabsOf([plugin({})]),
      ),
    ).toEqual([])
    // A width outside the window's bounds is the default, not an error.
    expect(
      pluginActionsOf(
        [
          plugin({
            actions: [{ id: "a", label: "A", tab: "board", width: 0.95 }],
          }),
        ],
        tabsOf([plugin({})]),
      )[0]?.width,
    ).toBeNull()
  })

  test("open the pane for the conversation when the action asked for it", () => {
    const actions = pluginActionsOf([plugin({})], tabsOf([plugin({})]))
    const bound = actions[0] as PluginAction
    const unbound = actions[1] as PluginAction
    expect(pluginActionUrl(bound, "ses_a")).toBe(
      "/notes-pro:board?obthread=ses_a&obaction=open-board",
    )
    expect(pluginActionUrl(unbound, "ses_a")).toBe(
      "/notes-pro:board?obpath=%2Ftools&obaction=tools",
    )
  })

  test("wait for a conversation when they need one", async () => {
    const actions = pluginActionsOf([plugin({})], tabsOf([plugin({})]))
    const opened: [string, number | null][] = []
    const container = document.createElement("div")
    const root = createRoot(container)
    const render = (threadId: string) => {
      act(() => {
        root.render(
          <PluginActionRow
            userId="test"
            actions={actions}
            threadId={threadId}
            onOpen={(url, width) => opened.push([url, width])}
          />,
        )
      })
    }
    const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".ob-plugin-dropdown .ob-plugin-action"))
    const open = () => act(() => { container.querySelector('button')?.click() })
    const click = (label: string) => {
      const target = buttons().find((button) =>
        button.textContent?.includes(label),
      )
      if (!target) throw new Error(`${label} did not render`)
      act(() => {
        target.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      })
    }
    render("")
    open()
    expect(buttons()).toHaveLength(2)
    expect(buttons()[0]?.disabled).toBe(true)
    expect(buttons()[0]?.title).toContain("Ouvrez une conversation")
    expect(buttons()[1]?.disabled).toBe(false)
    click("Board")
    click("Tools")
    // The one that needs a conversation did not open; the other did.
    expect(opened).toEqual([
      ["/notes-pro:board?obpath=%2Ftools&obaction=tools", 0.4],
    ])
    render("ses_a")
    open()
    expect(buttons()[0]?.disabled).toBe(false)
    click("Board")
    expect(opened.at(-1)).toEqual([
      "/notes-pro:board?obthread=ses_a&obaction=open-board",
      null,
    ])
    act(() => root.unmount())
    // No actions: nothing to show.
    const empty = document.createElement("div")
    const emptyRoot = createRoot(empty)
    act(() => {
      emptyRoot.render(
        <PluginActionRow
          userId="test"
          actions={[]}
          threadId=""
          onOpen={() => {}}
        />,
      )
    })
    expect(empty.childNodes).toHaveLength(0)
    act(() => emptyRoot.unmount())
  })

  test("left-aligns quick tool names and truncates long subtitles", () => {
    const css = readFileSync(join(import.meta.dir, "app.css"), "utf8")
    const ruleBody = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      return css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? ""
    }
    expect(ruleBody(".ob-plugin-action")).toMatch(/text-align:\s*(?:left|start)\b/)
    expect(ruleBody(".ob-plugin-action-label")).toMatch(/min-width:\s*0\b/)
    expect(ruleBody(".ob-plugin-action-label small")).toMatch(/text-overflow:\s*ellipsis\b/)
    expect(ruleBody(".ob-plugin-option .ob-plugin-action")).toMatch(/width:\s*100%;/)
  })
})
