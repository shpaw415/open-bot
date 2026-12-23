import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { trustedClick } from "./test-trusted"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import { shellRegistry } from "./plugin-commands"
import { createHandoff, Handoff } from "./plugin-handoff"
import {
  destinations,
  FileActions,
  MediaFileActions,
  offeredFile,
  ResourcePane,
  ResourceProvider,
  useResourceFrame,
} from "./plugin-resources"
import { type PluginTab, pluginTabs } from "./plugin-tabs"
import { type InstalledPluginInfo, PluginsProvider } from "./plugin-ui"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

const apps = ["stock-dashboard", "other"].map(
  (pluginId) =>
    ({
      id: `install-${pluginId}`,
      pluginId,
      name: pluginId,
      enabled: true,
      manifest: stock,
    }) as unknown as InstalledPluginInfo,
)
const tabs = pluginTabs(apps)
const { commands } = shellRegistry(apps, tabs)
const file = {
  name: "list.CSV",
  mime: "text/csv",
  bytes: new TextEncoder().encode("name,qty\ngear,3").buffer,
}

test("viewers rank ahead of send actions and offers are bounded file copies", () => {
  expect(destinations(commands, file.name, "other:inventory")[0].cmd.id).toBe(
    "other:inventory",
  )
  expect(destinations(commands, "list.tsv")).toHaveLength(0)
  for (const patch of [
    { name: "../list.csv" },
    { bytes: "data" },
    { bytes: new ArrayBuffer(25 * 1024 * 1024 + 1) },
  ])
    expect(offeredFile("other", { ...file, ...patch })).toBeNull()
})

const sender: PluginTab = {
  ...tabs[0],
  resources: ["pickFile", "pickFolder", "share"],
}

function mount(mediaBytes?: number) {
  const host = createHandoff()
  const posted: Record<string, unknown>[] = []
  const source = {
    postMessage: (message: Record<string, unknown>) => posted.push(message),
  }
  const frame = { current: document.createElement("iframe") }
  Object.defineProperty(frame.current, "contentWindow", {
    value: source,
    configurable: true,
  })
  function Sender() {
    useResourceFrame(sender, frame, "test-frame")
    return null
  }
  const opened: { url: string; from: number }[] = []
  const fetched: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: string) => {
    fetched.push(url)
    if (url.startsWith("/api/opencode/file?"))
      return Response.json([
        { name: "list.csv" },
        { name: ".hidden.csv" },
        { name: "ignored.csv", absolute: "/elsewhere/ignored.csv" },
        { name: "docs", type: "directory" },
      ])
    return new Response(file.bytes, { headers: { "Content-Type": "text/csv" } })
  }) as typeof fetch
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() =>
    root.render(
      <PluginsProvider active={false} identity="u">
        <Handoff.Provider value={host}>
          <ResourceProvider
            commands={commands}
            open={(url, _width, from) => {
              opened.push({ url, from })
              return true
            }}
          >
            <ResourcePane.Provider value={2}>
              <Sender />
              {mediaBytes === undefined
                ? <FileActions path="/home/agent/workspace/list.csv" />
                : <MediaFileActions item={{id:"media-id",name:"stored.csv",bytes:mediaBytes}} />}
            </ResourcePane.Provider>
          </ResourceProvider>
        </Handoff.Provider>
      </PluginsProvider>,
    ),
  )
  return {
    host,
    opened,
    posted,
    fetched,
    async send(type: string, extra: object = {}) {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: source as never,
            data: {
              source: "open-bot-frame",
              type: `resource-${type}`,
              id: type,
              ...extra,
            },
          }),
        )
      })
    },
    async click(label: string) {
      const btn = Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes(label),
      )
      if (!btn)
        throw new Error(`Missing ${label}: ${document.body.textContent}`)
      await act(async () => trustedClick(btn))
    },
    close() {
      act(() => root.unmount())
      container.remove()
      globalThis.fetch = realFetch
      host.clear()
    },
  }
}

test("picker filters entries, cancellation reads no file, folder and file return different resources", async () => {
  const view = mount()
  try {
    await view.send("pickFile")
    expect(document.body.textContent).not.toContain("hidden.csv")
    expect(document.body.textContent).not.toContain("ignored.csv")
    await view.click("Cancel")
    expect(view.posted.at(-1)).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    })
    expect(view.fetched.some((url) => url.includes("/workspace/file"))).toBe(
      false,
    )
    await view.send("pickFolder")
    await view.click("docs")
    await view.click("Choose this folder")
    expect(view.posted.at(-1)?.value).toMatchObject({
      kind: "folder",
      path: "/home/agent/workspace/docs",
    })
    await view.send("pickFile")
    await view.click("list.csv")
    expect(view.posted.at(-1)?.value).toMatchObject({
      kind: "file",
      source: "workspace",
      name: "list.csv",
      bytes: file.bytes,
    })
  } finally {
    view.close()
  }
})

test("file preview reads the workspace copy only after the viewer is chosen", async () => {
  const view = mount()
  try {
    await view.click("Open with / Send to")
    expect(view.fetched).toHaveLength(0)
    await view.click("other · Open inventory")
    expect(view.fetched).toEqual([
      "/api/workspace/file?path=%2Fhome%2Fagent%2Fworkspace%2Flist.csv",
    ])
    expect(view.opened[0].url).toMatch(/^\/other:stock\?obshare=[\d-]+$/)
  } finally {
    view.close()
  }
})

test("an app shares a reviewed copy with another app without resolving its supplied path", async () => {
  const view = mount()
  try {
    await view.send("share", {
      file: { ...file, path: "/other", source: "unknown", uri: "ignored" },
    })
    expect(view.opened).toHaveLength(0)
    expect(document.querySelectorAll(".ob-resource-list button")).toHaveLength(
      2,
    )
    await view.click("other · Open inventory")
    expect(view.posted.at(-1)).toMatchObject({ ok: true, value: true })
    expect(view.fetched).toHaveLength(0)
    const { url, from } = view.opened[0]
    expect(from).toBe(2)
    const id =
      new URL(url, "http://localhost").searchParams.get("obshare") ?? ""
    const input = view.host.take(
      id,
      "other:stock",
      "other:",
      "",
      "install-other",
    )
    expect(input).toMatchObject({
      mode: "open",
      resource: { ...file, source: stock.id },
    })
    if (input?.kind !== "resource") throw new Error("Missing resource")
    expect(input.resource.uri).toStartWith("open-bot://resource/")
  } finally {
    view.close()
  }
})

test("a drop limits review to the chosen Send to handler and waits for confirmation", async () => {
  const view = mount()
  try {
    await view.send("drag", { key: "copy", file })
    const target = document.querySelectorAll(".ob-resource-drop button")[1]
    expect(target?.textContent).toContain("Send to")
    const drop = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(drop, "dataTransfer", {
      value: { getData: () => "copy" },
    })
    act(() => {
      target.dispatchEvent(drop)
    })
    expect(view.opened).toHaveLength(0)
    expect(document.querySelectorAll(".ob-resource-list button")).toHaveLength(
      1,
    )
    await view.click("other · Open inventory")
    const id =
      new URL(view.opened[0].url, "http://localhost").searchParams.get(
        "obshare",
      ) ?? ""
    expect(
      view.host.take(id, "other:stock", "other:", "", "install-other"),
    ).toMatchObject({ mode: "send" })
  } finally {
    view.close()
  }
})


test("media handoff reads the stored copy only after review and bounds the decoded stream", async () => {
  for (const bytes of [file.bytes.byteLength, file.bytes.byteLength - 1, file.bytes.byteLength + 1]) {
    const view = mount(bytes)
    try {
      await view.click("Open with / Send to")
      expect(view.fetched).toHaveLength(0)
      await view.click("other · Open inventory")
      expect(view.fetched).toEqual(["/api/media/items/media-id/stored.csv"])
      expect(view.opened.length).toBe(bytes === file.bytes.byteLength ? 1 : 0)
    } finally { view.close() }
  }
  const tooLarge = mount(25 * 1024 * 1024 + 1)
  try {
    expect(document.body.textContent).not.toContain("Open with / Send to")
    expect(tooLarge.fetched).toHaveLength(0)
  } finally { tooLarge.close() }
})
