import { expect, test } from "bun:test"
import { getOpenBot, isOpenBotError, type OpenBot } from "@open-bot/plugin-kit/sdk"
import { pluginFrameBridge } from "../../../apps/control/src/plugin-frame-bridge"

test("preview detection follows injection and preserves live bridge getters", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window")
  const frame = new EventTarget()
  const requests: { id: string; scope: string }[] = []
  const host = { postMessage: (message: typeof requests[number]) => requests.push(message) }
  function send(data: object) {
    frame.dispatchEvent(Object.assign(new Event("message"), {
      source: host,
      data: { source: "open-bot-shell", ...data },
    }))
  }
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: frame })
    expect(getOpenBot()).toBeUndefined()
    const html = pluginFrameBridge({ db: false })
    for (const [, script] of html.matchAll(/<script[^>]*>(.*?)<\/script>/gs)) {
      new Function("window", "document", "parent", "location", "XMLHttpRequest", script)(
        frame, new EventTarget(), host, { search: "?lang=en" }, class {},
      )
    }
    const api = getOpenBot()
    if (!api) throw new Error("bridge missing")
    expect(window.openbot).toBe(api)
    expect(api.db).toBeUndefined()
    send({ type: "ob-capabilities", capabilities: ["storage.get"] })
    const info = await api.system.info()
    expect(info.apiVersion).toBe("1.0.0")
    expect(info.language).toBe("en")
    expect(info.theme).toBe(api.theme)
    expect(api.supports("storage.get")).toBe(true)
    const changes: string[] = []
    const off = api.lifecycle.on("contextChanged", ({ plugin }) => {
      if (plugin.id) changes.push(plugin.id)
    })
    const context = { ...api.context, plugin: { id: "demo" } }
    send({ type: "ob-context", context })
    off()
    send({ type: "ob-context", context })
    expect(changes).toEqual(["demo"])
    expect(api.context).toEqual(context)
    const missing = api.storage.get("draft")
    expect(requests.at(-1)?.scope).toBe("user")
    send({ id: requests.at(-1)?.id, ok: true })
    expect(await missing).toBeNull()
    const denied = api.storage.get("draft", "thread")
    send({ id: requests.at(-1)?.id, ok: false, error: { code: "storage_thread" } })
    const error: unknown = await denied.catch((reason) => reason)
    expect(isOpenBotError(error) && error.code).toBe("storage_thread")
    expect(isOpenBotError(new Error())).toBe(false)
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original)
    else Reflect.deleteProperty(globalThis, "window")
  }
})

// Compile-only consumer checks via the public subpath.
function contract(api: OpenBot) {
  api.apps.handle("notes.pick", async input => ({ input }))()
  api.apps.request<string>({ intent: "notes.pick", input: null }) satisfies Promise<string>
  api.agent.extract("note", ["title"], { resultType: "note" }) satisfies Promise<{ status: "sent" | "queued" }>
  // @ts-expect-error Intent handlers must return JSON
  api.apps.handle("notes.pick", () => {})
  // @ts-expect-error Classification requires a list of labels
  api.agent.classify("note", "title")
  // @ts-expect-error Reviewed requests return receipts, not model text
  api.agent.translate("note", "fr") satisfies Promise<string>
  api.supports("db") satisfies boolean
  api.storage.set("draft", { lines: [1, null] }, "window") satisfies Promise<void>
  api.storage.remove("draft", "session") satisfies Promise<void>
  api.storage.keys("thread") satisfies Promise<string[]>
  api.storage.get<string>("draft") satisfies Promise<string | null>
  api.lifecycle.on("beforeClose", () => {})()
  const projectSlug: string | undefined = api.context.thread?.project?.slug
  const folderName: string | undefined = api.context.thread?.folder?.name
  void projectSlug
  void folderName
  // @ts-expect-error No global scope
  api.storage.keys("global")
  // @ts-expect-error Only JSON values
  api.storage.set("draft", { fn: () => {} })
  // @ts-expect-error Only contextChanged receives context
  api.lifecycle.on("resume", (context: OpenBot["context"]) => context)
  // @ts-expect-error The plugin might not declare a database
  api.db.sync()
}
void contract
