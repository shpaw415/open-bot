import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import { clearNotices, noticeFromPluginEvent, pushNotice } from "./notices"
import {
  commandEntries,
  shellRegistry,
  useShellCommands,
} from "./plugin-commands"
import {
  CardActions,
  ChatSharing,
  createHandoff,
  Handoff,
  useMessageSharing,
} from "./plugin-handoff"
import { pluginTabs } from "./plugin-tabs"
import { applyShellColors, pluginThemes } from "./plugin-theme"
import { resolveTheme } from "../../../packages/plugin-kit/src/theme"
import { trustedClick } from "./test-trusted"
import { type InstalledPluginInfo, PluginsProvider } from "./plugin-ui"
import {
  dockPair,
  HomeWidgets,
  useAppStatus,
  WorkspaceBar,
} from "./plugin-workspace"
import { runSearch } from "./search"
import { parseSplit } from "./split"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})
const plugin = {
  id: "active-install",
  pluginId: stock.id,
  name: stock.name,
  enabled: true,
  manifest: stock,
  shortcuts: [{ kind: "keyboard", index: 0, name: "Alt+Shift+O" }],
} as unknown as InstalledPluginInfo
const registry = shellRegistry([plugin], pluginTabs([plugin]))

test("commands reject unsafe routes, missing modals and ambiguous targets", () => {
  const commands = [
    ...["https://other.test", "//other.test", "/\\host", "/../admin", "/%2e%2e/api", "/a\nb", "/a#b"]
      .map(endpoint => ({ id: "bad", title: "Bad", endpoint })),
    { id: "missing", title: "Missing", modal: "unknown" },
    { id: "both", title: "Both", modal: "unknown", endpoint: "/valid" },
  ]
  const invalid = { ...plugin, manifest: { dashboard: { commands } } } as unknown as InstalledPluginInfo
  expect(shellRegistry([invalid], []).commands).toEqual([])
})

test("floating and palette commands use local ids and expose no conversation to the endpoint", async () => {
  const { pluginId } = plugin
  const shell = shellRegistry([{ ...plugin, manifest: { ...plugin.manifest, dashboard: {
    ...plugin.manifest.dashboard,
    actions: [],
    modals: [{ id: "details", title: "Details", path: "/details" }],
    commands: [
      { id: "save", title: "Save", endpoint: "/save?quick=1" },
      { id: "show", title: "Show", modal: "details" },
    ],
    contributions: [
      { slot: "floating.action", command: "save" },
      { slot: "chat.toolbar", command: "show" },
    ],
  } } }], [])
  const prior = globalThis.fetch
  const requests: { url: string; init: RequestInit }[] = []
  const events: unknown[] = []
  const record = (event: Event) => events.push((event as CustomEvent).detail)
  const patch = { label: "Saved" }
  globalThis.fetch = (async (url, init) => {
    requests.push({ url: String(url), init: init! })
    return Response.json({ modal: { id: "details", data: { n: 2 } }, button: patch, toast: { message: "Done" } })
  }) as typeof fetch
  window.addEventListener("ob-plugin-open-modal", record)
  window.addEventListener("ob-plugin-command-toast", record)
  try {
    const entries = commandEntries(shell.commands, "ses_private", () => { throw Error("unexpected navigation") })
    expect(shell.floating[0].id).toBe(`${pluginId}:save`)
    const direct = shell.toolbar[0]
    if (!("run" in direct)) throw Error("missing modal")
    direct.run()
    expect(requests).toHaveLength(0)
    await entries[0].run?.()
    expect(events).toEqual([
      { pluginId, id: "details", data: undefined },
      { pluginId, id: "details", data: { n: 2 } }, `${pluginId} · Done`,
    ])
    expect(requests.map(r => r.url)).toEqual([`/api/pages/${pluginId}/save?quick=1`, "/api/plugins/interactions"])
    expect(requests[0].init).toMatchObject({ method: "POST", credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer" })
    expect(requests[0].init.headers).toEqual({ "content-type": "application/json" })
    expect(requests.map(r => JSON.parse(String(r.init.body)))).toEqual([
      { command: "save" }, { op: "update", pluginId, id: "save", patch },
    ])
  } finally {
    globalThis.fetch = prior
    window.removeEventListener("ob-plugin-open-modal", record)
    window.removeEventListener("ob-plugin-command-toast", record)
  }
})

test("Desktop modal commands explain Classic without queuing a hidden overlay", () => {
  const { commands } = shellRegistry([{
    ...plugin,
    manifest: { dashboard: {
      modals: [{ id: "details", title: "Details", path: "/details" }],
      commands: [{ id: "show", title: "Show", modal: "details" }],
    } },
  }], [])
  const before = location.href
  const events: string[] = []
  const record = (event: Event) => events.push(event.type)
  window.addEventListener("ob-plugin-open-modal", record)
  window.addEventListener("ob-plugin-command-toast", record)
  try {
    history.replaceState(null, "", "/desk")
    const [entry] = commandEntries(commands, "", () => {})
    entry.run?.()
    expect(events).toEqual(["ob-plugin-command-toast"])
    history.replaceState(null, "", "/desktop")
    entry.run?.()
    expect(events).toEqual(["ob-plugin-command-toast", "ob-plugin-open-modal"])
  } finally {
    history.replaceState(null, "", before)
    window.removeEventListener("ob-plugin-open-modal", record)
    window.removeEventListener("ob-plugin-command-toast", record)
  }
})

test("Workspace persists a pin, exposes it after refresh and launches it from the bar", async () => {
  const priorFetch = globalThis.fetch
  const priorSocket = globalThis.WebSocket
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const launched: string[] = []
  const edits: unknown[] = []
  let pin = "default"
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith("/api/plugins/overrides")) {
      const edit = JSON.parse(String(init?.body))
      edits.push(edit)
      pin = edit.alias
      return Response.json({ verified: true })
    }
    return Response.json({
      plugins: [plugin],
      dock: { name: pin, choices: ["default", "stock-dashboard:notes"] },
      layout: { name: "right-40", choices: ["right-40", "left-30"] },
    })
  }) as typeof fetch
  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="account">
          <WorkspaceBar
            commands={registry.commands}
            statuses={new Map()}
            go={() => {}}
            fr={false}
            thread="ses_a"
            openDock={(cmd) => launched.push(cmd.id)}
          />
        </PluginsProvider>,
      ),
    )
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')
        ?.click(),
    )
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[aria-label="Pin Stock notes"]')
        ?.click(),
    )
    expect(edits).toEqual([
      {
        action: "set",
        key: "dock",
        expected: "default",
        alias: "stock-dashboard:notes",
      },
    ])
    await act(async () =>
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent === "Close")
        ?.click(),
    )
    await act(async () =>
      [...host.querySelectorAll<HTMLButtonElement>(".ob-workspace-bar button")]
        .find((b) => b.textContent === "Stock notes")
        ?.click(),
    )
    expect(launched).toEqual(["stock-dashboard:notes"])
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = priorFetch
    globalThis.WebSocket = priorSocket
  }
})

test("docking left or right keeps the conversation address and panel width", () => {
  const chat = "/chat?thread=ses_x"
  const app = "/stock-dashboard:stock?obaction=open-notes&obthread=ses_x"
  for (const side of ["left", "right"]) {
    const result = dockPair(chat, app, `${side}-30`)
    expect(result.pane).toBe(side === "left" ? 1 : 2)
    expect(result.share).toBe(0.3)
    expect(parseSplit(new URL(result.url, "https://local.test").search)).toBe(
      side === "left" ? chat : app,
    )
  }
})

test("Home widgets use only the current installation's last status and navigate on click", () => {
  const container = document.createElement("div")
  const root = createRoot(container)
  const routes: string[] = []
  function Home() {
    const { statuses } = useAppStatus(registry.commands, [plugin])
    return (
      <HomeWidgets
        fr={false}
        go={(url) => routes.push(url)}
        commands={registry.commands}
        statuses={statuses}
      />
    )
  }
  try {
    act(() => root.render(<Home />))
    const update = (installId: string) =>
      act(() => {
        pushNotice(
          noticeFromPluginEvent(
            {
              pluginId: plugin.pluginId,
              installId,
              command: "inventory",
              body: "Checking stock",
              progress: 43,
            },
            "job",
          ),
        )
      })
    update("removed-install")
    expect(container.textContent).not.toContain("Checking stock")
    update(plugin.id)
    expect(container.textContent).toContain("Checking stock")
    expect(container.querySelector("progress")?.value).toBe(43)
    expect(routes).toEqual([])
    container.querySelector("button")?.click()
    expect(routes).toEqual(["/stock-dashboard:stock"])
  } finally {
    act(() => root.unmount())
    clearNotices()
  }
})

test("review shares just the selected text or the chosen card's data, never an unrelated card", async () => {
  const host = createHandoff()
  const urls: string[] = []
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  function Message() {
    const sharing = useMessageSharing("one two three", true)
    return (
      <>
        <div ref={sharing.content}>one two three</div>
        {sharing.button}
      </>
    )
  }
  const block = {
    plugin: stock.id,
    type: "stock-note",
    data: { note: "Buy 12" },
  }
  const click = async (button: HTMLButtonElement | null | undefined) => {
    if (!button) throw new Error("Missing action")
    await act(async () => {
      trustedClick(button)
    })
  }
  const approve = () =>
    click(
      [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.startsWith("Send to"),
      ),
    )
  function take() {
    const url = new URL(urls.pop() ?? "", "http://localhost")
    return host.take(
      url.searchParams.get("obshare") ?? "",
      "stock-dashboard:stock",
      "stock-dashboard:open-notes",
      "ses_a",
    )
  }
  try {
    act(() =>
      root.render(
        <Handoff.Provider value={host}>
          <ChatSharing
            thread="ses_a"
            commands={registry.commands}
            open={(url) => urls.push(url)}
          >
            <Message />
            <CardActions block={block} commands={registry.commands} />
            <CardActions
              block={{ ...block, plugin: "other" }}
              commands={registry.commands}
            />
          </ChatSharing>
        </Handoff.Provider>,
      ),
    )
    const node = container.firstElementChild?.firstChild as Text
    const range = document.createRange()
    range.setStart(node, 4)
    range.setEnd(node, 7)
    window.getSelection()?.addRange(range)
    await click(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Share with an app"]',
      ),
    )
    expect(urls).toHaveLength(0)
    await approve()
    expect(take()).toMatchObject({ kind: "selection", text: "two" })
    const cards = [...container.querySelectorAll("button")].filter((b) =>
      b.textContent?.startsWith("Stock notes"),
    )
    expect(cards).toHaveLength(1)
    await click(cards[0])
    expect(urls).toHaveLength(0)
    await approve()
    expect(take()).toMatchObject({
      kind: "card",
      type: block.type,
      data: block.data,
    })
  } finally {
    window.getSelection()?.removeAllRanges()
    act(() => root.unmount())
    container.remove()
    host.clear()
  }
})

test("one scoped action serves the menu and search while a plain tab has no thread", () => {
  expect(registry.menu[0].target.key).toBe("stock-dashboard:open-notes")
  expect(registry.toolbar).toHaveLength(2)
  const opened: string[] = []
  const entries = commandEntries(registry.commands, "ses_a", (url) =>
    opened.push(url),
  )
  const hit = runSearch("inventaire", entries)[0].items[0]
  expect(hit.hint).toContain("Alt+Shift+O")
  hit.run?.()
  expect(opened[0]).toContain("obthread=ses_a")
  expect(opened[0]).toContain("obaction=open-notes")
  const blank = commandEntries(registry.commands, "", (url) => opened.push(url))
  expect(blank).toHaveLength(1)
  blank[0].run?.()
  expect(opened[1]).toBe("/stock-dashboard:stock")
  expect(shellRegistry([{ ...plugin, enabled: false }], []).commands).toEqual(
    [],
  )
})

test("only the resolved key opens the current thread, ignoring edits and unmounted panes", () => {
  const opened: string[] = []
  function Keys({ thread }: { thread: string }) {
    useShellCommands(registry, thread, (url) => opened.push(url))
    return null
  }
  const host = document.createElement("div")
  const input = document.createElement("input")
  document.body.append(host, input)
  const root = createRoot(host)
  function press(key: string, target: EventTarget = window) {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        altKey: true,
        shiftKey: true,
      }),
    )
  }
  try {
    act(() => root.render(<Keys thread="ses_a" />))
    press("N")
    press("O", input)
    expect(opened).toEqual([])
    act(() => root.render(<Keys thread="ses_b" />))
    press("O")
    expect(opened[0]).toContain("obthread=ses_b")
  } finally {
    act(() => root.unmount())
    host.remove()
    input.remove()
  }
  press("O")
  expect(opened).toHaveLength(1)
})

test("theme removal restores the stock shell CSS", () => {
  const themes = pluginThemes([plugin])
  const style = document.createElement("div").style
  const palette = resolveTheme("dark", themes[0].theme.dark).tokens
  const restore = applyShellColors(style, palette)
  for (const [key, color] of Object.entries(palette))
    expect(style.getPropertyValue("--ob-" + key)).toBe(color)
  expect(style.getPropertyValue("--ob-app-bg")).toBe(
    themes[0].theme.dark.background,
  )
  restore()
  expect(style.getPropertyValue("--ob-app-bg")).toBe("")
  expect(pluginThemes([{ ...plugin, enabled: false }])).toEqual([])
})
