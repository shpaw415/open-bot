import { expect, test } from "bun:test"
import { getOpenBot, isOpenBotError, type OpenBot } from "@open-bot/plugin-kit/sdk"
import { pluginFrameBridge } from "../../../apps/control/src/plugin-frame-bridge"

function bridgeFixture() {
  const frame = new EventTarget() as EventTarget & { openbot?: OpenBot }
  const requests: { id: string; scope?: string; type: string }[] = []
  const ports = new Map<string, MessagePort>()
  const host = { postMessage: (message: typeof requests[number], _origin?: string, transfer?: MessagePort[]) => {
    requests.push(message)
    if (message.type === "dashboard-action" && transfer?.length === 1) ports.set(message.id, transfer[0])
  } }
  function send(data: object) {
    frame.dispatchEvent(Object.assign(new Event("message"), {
      source: host,
      data: { source: "open-bot-shell", ...data },
    }))
  }
  function inject() {
    const html = pluginFrameBridge({ db: false })
    for (const [, script] of html.matchAll(/<script[^>]*>(.*?)<\/script>/gs)) {
      new Function("window", "document", "parent", "location", "XMLHttpRequest", script)(
        frame, new EventTarget(), host, { search: "?lang=en" }, class {},
      )
    }
  }
  return { frame, send, requests, inject, ports }
}

test("the plugin-creator Desktop Mode example handles discovery, refusal and cleanup", async () => {
  const card = await Bun.file(new URL(
    "../../../images/opencode/seed/skills/plugin-creator/desktop-mode.md", import.meta.url,
  )).text()
  const source = /```ts\n([\s\S]*?)\n```/.exec(card)?.[1]
  if (!source) throw new Error("Missing desktop-mode.md example")
  const button = Object.assign(new EventTarget(), { hidden: false, disabled: false })
  const message = { textContent: "" }
  const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
  const bindSnap = new Function(compiled + "\nreturn bindSnap")() as (
    api: OpenBot | undefined, element: typeof button, status: typeof message,
  ) => Promise<() => void>
  const { frame, send, requests, inject } = bridgeFixture()
  const preview = await bindSnap(undefined, button, message)
  expect(button.hidden).toBe(true)
  preview()
  inject()
  send({ type: "ob-capabilities", capabilities: [] })
  const classic = await bindSnap(frame.openbot, button, message)
  expect(button.hidden).toBe(true)
  classic()

  send({ type: "ob-capabilities", capabilities: ["window.snap"] })
  const state = { mode: "desktop", active: true, visible: true, split: false }
  send({ type: "ob-window", state })
  const dispose = await bindSnap(frame.openbot, button, message)
  expect(button.hidden).toBe(false)
  expect(button.disabled).toBe(false)
  button.dispatchEvent(new Event("click"))
  expect(requests.at(-1)).toMatchObject({ type: "pane-snap", placement: "right" })
  send({ id: requests.at(-1)?.id, ok: false, error: { code: "pane_refused" } })
  await Promise.resolve()
  expect(message.textContent).not.toBe("")
  button.dispatchEvent(new Event("click"))
  send({ id: requests.at(-1)?.id, ok: true, value: true })
  await Promise.resolve()
  expect(message.textContent).toBe("")
  send({ type: "ob-window", state: { ...state, active: false } })
  expect(button.disabled).toBe(true)
  dispose()
  const count = requests.length
  send({ type: "ob-window", state })
  expect(button.disabled).toBe(true)
  button.dispatchEvent(new Event("click"))
  expect(requests).toHaveLength(count)
})

test("preview detection follows injection and preserves live bridge getters", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window")
  const { frame, send, requests, inject } = bridgeFixture()
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: frame })
    expect(getOpenBot()).toBeUndefined()
    inject()
    const api = getOpenBot()
    if (!api) throw new Error("bridge missing")
    expect(window.openbot).toBe(api)
    expect(api.db).toBeUndefined()
    send({ type: "ob-capabilities", capabilities: ["storage.get"] })
    const info = await api.system.info()
    expect(info.apiVersion).toBe("1.11.0")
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

    // Pack shared DB live listener + watch toggle
    expect(api.packDb).toBeDefined()
    const packEvents: {
      packId: string
      dbId: string
      seq: number
      tables: string[]
      source?: string
    }[] = []
    const offPack = api.packDb!.onChange(
      "pack-1",
      "ops-sync",
      { tables: ["tasks"], excludeSource: "self" },
      (ev) => packEvents.push(ev),
    )
    expect(requests.at(-1)).toMatchObject({ type: "pack-db-watch", active: true })
    send({
      type: "pack-db-changed",
      packId: "pack-1",
      dbId: "ops-sync",
      seq: 1,
      tables: ["other"],
      changeSource: "peer",
    })
    send({
      type: "pack-db-changed",
      packId: "pack-1",
      dbId: "ops-sync",
      seq: 2,
      tables: ["tasks"],
      changeSource: "self",
    })
    send({
      type: "pack-db-changed",
      packId: "pack-1",
      dbId: "ops-sync",
      seq: 3,
      tables: ["tasks"],
      changeSource: "peer",
    })
    expect(packEvents).toEqual([
      { packId: "pack-1", dbId: "ops-sync", seq: 3, tables: ["tasks"], source: "peer" },
    ])
    offPack()
    expect(requests.at(-1)).toMatchObject({ type: "pack-db-watch", active: false })
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original)
    else Reflect.deleteProperty(globalThis, "window")
  }
})

// Compile-only consumer checks via the public subpath.
function contract(api: OpenBot) {
  api.apps.handle(
    "data.import",
    { accepts: ["text/markdown", "text/plain"] },
    async (payload, ctx) => {
      const _from: string = ctx.from
      void _from
      if (payload.format === "text/markdown") {
        const _md: string = payload.data.markdown
        void _md
      } else {
        const _txt: string = payload.data.text
        void _txt
      }
      return { ok: true, count: 1 }
    },
  )()
  api.apps.handle(
    "data.pick",
    { produces: ["text/markdown", { format: "file/ref", mimeTypes: ["text/markdown"] }] },
    (_input, ctx) => {
      const _ret = ctx.returns[0]?.format
      void _ret
      return { format: "text/markdown", data: { markdown: "# Note" } }
    },
  )()
  api.apps.listIntents({ intent: "data.import", accepts: "text/markdown" }) satisfies Promise<
    readonly { intent: string; app: string; accepts: readonly { format: string }[] }[]
  >
  api.apps.request({
    intent: "data.import",
    offers: [
      { format: "text/markdown", data: { markdown: "# Draft" } },
      { format: "text/plain", data: { text: "Draft" } },
    ],
  }) satisfies Promise<{ ok: true; count?: number; summary?: string }>
  api.apps.request({
    intent: "data.pick",
    prompt: "Pick a file",
    returns: [{ format: "file/ref", mimeTypes: ["application/pdf"] }],
  }) satisfies Promise<{ format: "file/ref"; data: { path: `filepath:/${string}`; mime?: string; filename?: string } }>
  api.apps.list({ extension: ".pdf" }) satisfies Promise<readonly { app: string; extensions: readonly string[] }[]>
  api.apps.list({ format: "base64" }) satisfies Promise<readonly { app: string; extensions: readonly string[] }[]>
  api.apps.open({ app: "pdf-viewer:viewer", params: { file: "/a.pdf", page: 2 }, target: "split", width: 0.5 }) satisfies Promise<{ status: "opened" | "already_open"; app: string }>
  api.apps.open({ format: "url", params: { url: "https://example.com" } }) satisfies Promise<{ status: "opened" | "already_open"; app: string }>
  api.apps.embed({ extension: ".pdf", params: { file: "/a.pdf" }, forceEmbed: true }) satisfies Promise<{ status: "embedded" | "already_open"; url: string | null; sandbox: string }>
  api.apps.onOpen((ev) => { const _f = ev.params?.file; const _live: boolean = ev.live; void _f; void _live })()
  api.window.open("viewer", { path: "/doc", params: { file: "/a.md" } }) satisfies Promise<true>
  const launchParams = api.context.params
  const isEmbedded: boolean | undefined = api.context.embedded
  void launchParams
  void isEmbedded
  api.agent.extract("note", ["title"], { resultType: "note" }) satisfies Promise<{ status: "sent" | "queued" }>
  // @ts-expect-error Even canonical names require a format declaration
  api.apps.handle("data.open", () => ({ ok: true }))
  // @ts-expect-error The untyped input envelope has been removed
  api.apps.request({ intent: "data.open", input: { text: "draft" } })
  // @ts-expect-error Arbitrary custom intent names are rejected
  api.apps.handle("notes.pick", { accepts: ["text/plain"] }, () => ({ ok: true }))
  // @ts-expect-error data.import handlers must return IntentReceipt
  api.apps.handle("data.import", { accepts: ["text/plain"] }, () => ({ saved: true }))
  // @ts-expect-error Unknown intent format rejected
  api.apps.request({ intent: "data.open", payload: { format: "custom/foo", data: {} } })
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

test("dashboard SDK negotiates exact methods and sends strict dashboard-action requests", async () => {
  const {frame, inject, send, requests, ports} = bridgeFixture()
  inject()
  const api = frame.openbot!
  const chat = api.chat!
  const nav = api.navigation!
  await expect(chat.stt.start()).rejects.toMatchObject({code:"unsupported"})
  send({type:"ob-capabilities", capabilities:["navigation.open", "chat.stt.start", "chat.stt.stop",
    "chat.stt.cancel", "chat.tts.speak", "chat.tts.stop", "chat.tts.setAutoRead", "chat.composer.insert", "chat.send"]})
  await api.system.info()
  expect(api.supports("chat.send")).toBe(false)
  for (const [invoke, request] of [
    [() => nav.open({destination:"chat",target:"beside"}), {action:"open.chat",target:"beside"}],
    [() => chat.stt.start(), {action:"chat.dictate"}],
    [() => chat.stt.stop("abc"), {action:"chat.dictate",op:"stop",handle:"abc"}],
    [() => chat.stt.cancel("abc"), {action:"chat.dictate",op:"cancel",handle:"abc"}],
    [() => chat.tts.speak({target:"pick"}), {action:"chat.readMessage",target:"pick"}],
    [() => chat.tts.stop("abc"), {action:"chat.readMessage",op:"stop",handle:"abc"}],
    [() => chat.tts.setAutoRead(true), {action:"chat.autoRead",enabled:true}],
    [() => chat.composer.insert({text:"Hello"}), {action:"chat.insertDraft",text:"Hello"}],
  ] as const) {
    const promise = invoke()
    const message = requests.at(-1)
    expect(message).toMatchObject({type:"dashboard-action",request})
    send({id:message!.id,ok:true,value:{status:"forged"}})
    const port = ports.get(message!.id)!
    port.postMessage({source:"open-bot-shell",id:message!.id,ok:true,value:{status:"accepted"}})
    port.close()
    expect(await promise).toEqual({status:"accepted"})
  }
  const before = requests.length
  await expect(nav.open({destination:"admin" as "chat"})).rejects.toMatchObject({code:"invalid_request"})
  await expect(chat.stt.cancel("")).rejects.toMatchObject({code:"invalid_request"})
  await expect(chat.tts.speak({target:"pick", id:"x"} as {target:"pick"})).rejects.toMatchObject({code:"invalid_request"})
  send({type:"ob-capabilities",capabilities:[]})
  await expect(chat.stt.start()).rejects.toMatchObject({code:"unsupported"})
  expect(requests).toHaveLength(before)
})
