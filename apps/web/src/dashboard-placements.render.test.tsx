import { expect, test, afterAll } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { SHELL_SLOTS } from "../../../packages/plugin-kit/src/shell"
import { DASHBOARD_ACTIONS } from "../../../packages/plugin-kit/src/dashboard-actions"
import { checkArrival, SelectedDestination } from "./dashboard-arrival"
import { DashboardHost } from "./dashboard-host"
import { useDashboardFrame } from "./dashboard-frame"
import {
  dashboardEntries,
  DashboardPins,
  PlacementButtons,
  slotOwners,
} from "./dashboard-placements"
import type { InstalledPluginInfo } from "./plugin-ui"
import type { PluginTab } from "./plugin-tabs"
import { shellRegistry } from "./plugin-commands"
import { trustedClick } from "./test-trusted"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "https://host.test/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(() => {
  if (own) GlobalRegistrator.unregister()
})

const plugin = {
  id: "install",
  frameRevision: "current",
  pluginId: "helper",
  enabled: true,
  name: "Helper",
  shortcuts: [{ kind: "keyboard", name: "Alt+Shift+T", index: 1 }],
  manifest: {
    permissions: { dashboardActions: DASHBOARD_ACTIONS },
    dashboard: {
      commands: [{ id: "notes", title: "Notes", tab: "start" }],
      nativeCommands: [
        { id: "talk", action: "open.chat", shortcut: "Alt+Shift+A" },
        { id: "media", action: "open.media" },
        { id: "read", action: "chat.readMessage" },
        { id: "listen", action: "chat.dictate" },
      ],
      contributions: [
        { slot: "nav.item", command: "talk" },
        { slot: "nav.item", command: "media" },
        { slot: "page.actions", page: "help", command: "notes" },
        { slot: "page.actions", page: "help", command: "talk" },
        { slot: "page.actions", page: "voice", command: "media" },
        { slot: "page.actions", page: "home", command: "listen" },
        { slot: "chat.header.actions", command: "notes" },
        { slot: "chat.message.controls", command: "read" },
        { slot: "chat.composer.actions", command: "listen" },
        { slot: "status.tray", command: "media" },
        { slot: "home.widget", command: "talk" },
        { slot: "workspace.dock", command: "talk" },
        { slot: "chat.toolbar", command: "media" },
        { slot: "thread.contextMenu", command: "talk" },
      ],
    },
  },
} as unknown as InstalledPluginInfo
const tab = {
  key: "helper:start",
  tabId: "start",
  pluginId: "helper",
  title: "Start",
  pluginName: "Helper",
  kind: "app",
  installId: plugin.id,
  frameRevision: "current",
} as PluginTab
const options = { plugins: [plugin], fr: false }

test("all shell slots have an owner. Only granted open actions enter search and shortcuts", () => {
  expect(Object.keys(slotOwners).sort()).toEqual([...SHELL_SLOTS].sort())
  const registry = shellRegistry([plugin], [tab])
  expect(registry.commands.map((command) => command.id)).toEqual([
    "helper:notes",
  ])
  const searchable = dashboardEntries(options, "search")
  expect(searchable.map((e) => e.id)).toEqual(["talk", "media"])
  expect(searchable[0].shortcut).toBe("Alt+Shift+T")
  expect(
    dashboardEntries(
      { ...options, plugins: [{ ...plugin, enabled: false }] },
      "search",
    ),
  ).toEqual([])
  expect(
    dashboardEntries(
      {
        ...options,
        plugins: [
          { ...plugin, manifest: { ...plugin.manifest, permissions: {} } },
        ],
      },
      "search",
    ),
  ).toEqual([])
  expect(
    dashboardEntries(
      { ...options, plugins: [{ ...plugin, frameRevision: undefined }] },
      "search",
    ),
  ).toEqual([])
  for (const slot of [
    "status.tray",
    "home.widget",
    "workspace.dock",
    "chat.toolbar",
    "thread.contextMenu",
  ] as const) {
    expect(dashboardEntries(options, slot)).toHaveLength(1)
  }
  expect(dashboardEntries(options, "message.actions")).toHaveLength(0)
  expect(dashboardEntries(options, "chat.message.controls")[0].id).toBe("read")
})

test("scoped page actions and chat header combine own app tabs with safe native placements", () => {
  const { commands } = shellRegistry([plugin], [tab])
  const opened: string[] = []
  const source = {
    ...options,
    commands,
    open: (url: string) => opened.push(url),
  }
  const entries = dashboardEntries({ ...source, page: "help" }, "page.actions")
  expect(entries.map((e) => e.id)).toEqual(["talk", "notes"])
  for (const page of [null, "voice", "language", "home", "media"] as const) {
    expect(dashboardEntries({ ...source, page }, "page.actions")).toEqual([])
  }
  const header = dashboardEntries(source, "chat.header.actions")
  expect(header).toHaveLength(1)
  header[0].activate(new Event("click"))
  expect(opened[0]).toContain("/helper:start")
})

test("pins preserve the order chosen and vanish for a different account or installation", async () => {
  const node = document.body.appendChild(document.createElement("div"))
  const root = createRoot(node)
  const render = (account: string, info = plugin) =>
    act(() =>
      root.render(
        <DashboardPins
          key={account}
          account={account}
          plugins={[info]}
          fr={false}
          rail={false}
          close={() => {}}
        />,
      ),
    )
  try {
    render("alice")
    await act(async () => trustedClick(node.querySelector("button")!))
    const inputs = document.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    )
    expect(inputs).toHaveLength(2)
    await act(async () => inputs[1].click())
    await act(async () => inputs[0].click())
    const labels = () =>
      [...node.querySelectorAll("button")].map((b) =>
        b.getAttribute("aria-label"),
      )
    expect(labels().slice(0, 2)).toEqual([
      "Open Media · Helper",
      "Open Chat · Helper",
    ])
    render("bob")
    expect(labels()).toEqual(["Pin app actions"])
    render("alice", { ...plugin, id: "new-install" })
    expect(labels()).toEqual(["Pin app actions"])
    render("alice")
    expect(labels().slice(0, 2)).toEqual([
      "Open Media · Helper",
      "Open Chat · Helper",
    ])
  } finally {
    act(() => root.unmount())
    node.remove()
    localStorage.removeItem("ob-navigation-pins:alice")
  }
})

test("Classic, mobile and Desktop share capability discovery. Hidden, passive and retired frames get none", () => {
  const node = document.body.appendChild(document.createElement("div"))
  const root = createRoot(node)
  const frame = { current: document.createElement("iframe") }
  const methods = [
    "navigation.open",
    "chat.stt.start",
    "chat.stt.stop",
    "chat.stt.cancel",
    "chat.tts.speak",
    "chat.tts.stop",
    "chat.tts.setAutoRead",
    "chat.composer.insert",
  ]
  let caps: string[] = []
  function Sample({
    windowId,
    eligible,
  }: {
    windowId: 1 | 2 | "desk:abc"
    eligible: boolean
  }) {
    caps = useDashboardFrame(
      frame,
      "https://host.test/api/pages/_frame/reviewed",
      true,
      tab,
      "user",
      eligible,
      undefined,
      windowId,
    )
    return <PlacementButtons {...options} slot="home.widget" />
  }
  function render(
    windowId: 1 | 2 | "desk:abc",
    eligible: boolean,
    info = plugin,
  ) {
    act(() =>
      root.render(
        <DashboardHost
          fr={false}
          identity="user"
          tourActive={false}
          plugins={[info]}
          navigate={async () => "accepted"}
        >
          <Sample windowId={windowId} eligible={eligible} />
        </DashboardHost>,
      ),
    )
  }
  try {
    for (const id of [1, 2, "desk:abc"] as const) {
      render(id, true)
      expect(caps).toEqual(methods)
      render(id, false)
      expect(caps).toEqual([])
      render(id, true, { ...plugin, enabled: false })
      expect(caps).toEqual([])
      render(id, true, { ...plugin, frameRevision: "other" })
      expect(caps).toEqual([])
    }
  } finally {
    act(() => root.unmount())
    node.remove()
  }
})

test("a mounted pane must match the selection before reporting completion", async () => {
  const node = document.body.appendChild(document.createElement("main"))
  node.id = "ob-main"
  node.dataset.dashboardPage = "media"
  const root = createRoot(node)
  const choice = { destination: "media", id: "album", child: "photo" } as const
  const here = location.pathname + location.search
  try {
    act(() =>
      root.render(
        <>
          <SelectedDestination
            page="projects"
            id={choice.id}
            child={choice.child}
          />
          <div hidden>
            <SelectedDestination
              page="media"
              id={choice.id}
              child={choice.child}
            />
          </div>
        </>,
      ),
    )
    const pending = checkArrival("media", 1, here, choice)
    let finished = false
    void pending.then(() => {
      finished = true
    })
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(finished).toBe(false)
    act(() =>
      root.render(
        <SelectedDestination
          page="media"
          id={choice.id}
          child={choice.child}
        />,
      ),
    )
    expect(await pending).toBe("completed")
    expect(await checkArrival("media", 1, "/somewhere-else", choice)).toBe(
      "accepted",
    )
  } finally {
    act(() => root.unmount())
    node.remove()
  }
})

test("the host thread menu opens the reviewed thread only while it remains accessible", async () => {
  const node = document.body.appendChild(document.createElement("div"))
  const root = createRoot(node)
  const previous = globalThis.fetch
  const opened: unknown[] = []
  let accessible = true
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url === "/api/opencode/session?passive=1")
      return Response.json(
        accessible ? [{ id: "chosen", title: "Selected" }] : [],
      )
    const body = JSON.parse(String(init.body))
    return Response.json(
      body.op === "review" ? { token: "opaque" } : { ok: true },
    )
  }) as unknown as typeof fetch
  const menuPlugin = {
    ...plugin,
    manifest: {
      ...plugin.manifest,
      dashboard: {
        ...plugin.manifest.dashboard,
        contributions: [
          { slot: "thread.contextMenu" as const, command: "talk" },
        ],
      },
    },
  }
  try {
    await act(async () =>
      root.render(
        <DashboardHost
          identity="alice"
          plugins={[menuPlugin]}
          fr={false}
          tourActive={false}
          navigate={async (_destination, _target, _window, selection) => {
            opened.push(selection)
            return "accepted"
          }}
        >
          <PlacementButtons
            plugins={[menuPlugin]}
            fr={false}
            slot="thread.contextMenu"
            menuThread={{ id: "chosen", title: "Selected" }}
          />
        </DashboardHost>,
      ),
    )
    for (const allowed of [true, false]) {
      accessible = true
      await act(async () => {
        trustedClick(node.querySelector("button")!)
        await new Promise((resolve) => setTimeout(resolve, 15))
      })
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        "Selected",
      )
      accessible = allowed
      const allow = [...document.querySelectorAll("button")].find(
        (button) => button.textContent === "Allow",
      )
      await act(async () => trustedClick(allow!))
      expect(opened).toEqual([{ destination: "chat", id: "chosen" }])
    }
  } finally {
    act(() => root.unmount())
    node.remove()
    globalThis.fetch = previous
  }
})
