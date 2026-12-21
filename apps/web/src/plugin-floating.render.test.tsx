import { afterAll, afterEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act, type ComponentProps } from "react"
import { createRoot, type Root } from "react-dom/client"
import { FloatingPreferences, PluginFloating } from "./PluginFloating"
import type { InstalledPluginInfo } from "./plugin-ui"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

const account = "floating-test"
const pluginId = "assistant"
const field = {
  key: "show_orb",
  type: "bool" as const,
  label: "Show orb",
  def: "false",
}
const enabledWhen = { setting: field.key, equals: true }
const orb = { id: "orb", title: "Orb", path: "/orb" }
type Props = ComponentProps<typeof PluginFloating>
type Dashboard = NonNullable<InstalledPluginInfo["manifest"]["dashboard"]>
const host = document.createElement("div")
let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  localStorage.removeItem(`ob-floating:${account}`)
})

function render(
  dashboard: Dashboard,
  options: {
    saved?: string
    visible?: boolean
    id?: string
    thread?: string
    configs?: InstalledPluginInfo["manifest"]["configs"]
  } = {},
) {
  const plugin = {
    id: "install",
    pluginId,
    enabled: true,
    name: "Assistant",
    settings: options.saved === undefined ? {} : { show_orb: options.saved },
    manifest: { dashboard, configs: options.configs ?? [field] },
  } as InstalledPluginInfo
  const widgets: Props["widgets"] =
    options.visible === undefined
      ? []
      : [
          {
            pluginId,
            id: options.id ?? orb.id,
            patch: { visible: options.visible },
          },
        ]
  root ??= createRoot(host)
  const view = root
  act(() =>
    view.render(
      <PluginFloating
        account={account}
        plugins={[plugin]}
        page="chat"
        thread={options.thread ?? null}
        awake={false}
        widgets={widgets}
        run={() => {}}
      />,
    ),
  )
  return host.querySelector(".pf-item:not([hidden])")
}

test("a saved opt-in mounts the orb and reverting it removes the entire control despite fab.show", () => {
  const dashboard = {
    floating: [{ ...orb, enabledByDefault: false, enabledWhen }],
  }
  expect(render(dashboard)).toBeNull()
  expect(host.querySelector(".pf-item")).toBeNull()
  expect(render(dashboard, { saved: "true" })).toBeTruthy()
  expect(render(dashboard, { saved: "true", visible: false })).toBeNull()
  expect(render(dashboard, { saved: "true", visible: true })).toBeTruthy()
  expect(render(dashboard, { saved: "false", visible: true })).toBeNull()
  expect(host.querySelector(".pf-item")).toBeNull()
  expect(render(dashboard, { visible: true })).toBeNull()
  expect(
    render(dashboard, { configs: [{ ...field, def: "true" }] }),
  ).toBeTruthy()
  expect(render(dashboard, { configs: [], saved: "true" })).toBeNull()
  expect(
    render(dashboard, { configs: [{ ...field, secret: true }], saved: "true" }),
  ).toBeNull()
})

test("a dormant widget follows show, hide and reset while user hiding still wins", () => {
  const dashboard = { floating: [{ ...orb, enabledByDefault: false }] }
  expect(render({ floating: [orb] })).toBeTruthy()
  expect(render(dashboard)).toBeNull()
  expect(render(dashboard, { visible: true })).toBeTruthy()
  expect(render(dashboard, { visible: false })).toBeNull()
  expect(render(dashboard, { visible: true })).toBeTruthy()
  expect(render(dashboard)).toBeNull()
  localStorage.setItem(
    `ob-floating:${account}`,
    JSON.stringify({ hidden: ["assistant:orb"] }),
  )
  expect(render(dashboard, { visible: true })).toBeNull()
})

test("floating actions honor inverted settings and thread filters without affecting the widget count", () => {
  const dashboard: Dashboard = {
    floating: [orb],
    commands: [{ id: "quick", title: "Quick", endpoint: "/quick" }],
    contributions: [
      {
        slot: "floating.action",
        command: "quick",
        enabledWhen: { ...enabledWhen, equals: false },
        visibility: { requiresThread: true },
      },
    ],
  }
  const launcher = () => host.querySelector(".pf-launcher")?.textContent
  expect(render(dashboard, { id: "quick", visible: true })).toBeTruthy()
  expect(launcher()).toBeUndefined()
  render(dashboard, { thread: "chat" })
  expect(launcher()).toBe("2")
  render(dashboard, {
    thread: "chat",
    saved: "true",
    id: "quick",
    visible: true,
  })
  expect(launcher()).toBeUndefined()
  render(dashboard, { thread: "chat", id: "quick", visible: false })
  expect(launcher()).toBeUndefined()
})

test("layout preferences explain how a user can activate each allowed control", () => {
  const plugin = {
    id: "install",
    pluginId,
    enabled: true,
    name: "Assistant",
    manifest: {
      configs: [field],
      dashboard: {
        floating: [
          { ...orb, enabledWhen },
          { ...orb, id: "timer", title: "Timer", enabledByDefault: false },
        ],
      },
    },
  } as InstalledPluginInfo
  root = createRoot(host)
  const view = root
  act(() =>
    view.render(<FloatingPreferences account={account} plugins={[plugin]} />),
  )
  expect(host.textContent).toContain(
    "Shown when “Show orb” is on in plugin settings.",
  )
  expect(host.textContent).toContain("Appears when the plugin requests it.")
})
