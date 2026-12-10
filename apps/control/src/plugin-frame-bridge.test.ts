import { describe, expect, test } from "bun:test"
import {
  applyThreadContext,
  pluginFrameBridge,
  THREAD_HEADER,
  THREAD_HEADERS,
  THREAD_PERSONA_HEADER,
  THREAD_TITLE_HEADER,
  threadContextOf,
} from "./plugin-frame-bridge"
import { pluginDeclaresDatabase } from "./plugin-pages"
import { rewritePreviewHtml } from "./preview"

const bodies = (html: string) =>
  [...html.matchAll(/<script data-cfasync="false">([\s\S]*?)<\/script>/g)].map(
    (match) => match[1] ?? "",
  )

// The injected script, run for real against a small fake of what a frame
// has: a window, a location, a document, the parent and an XHR.
function run(search: string, db: boolean) {
  const posted: Record<string, unknown>[] = []
  const listeners: ((event: { data: unknown }) => void)[] = []
  const xhrHeaders: [string, string][] = []
  const fetchCalls: { input: unknown; init: RequestInit | undefined }[] = []
  class FakeXHR {
    __obUrl = ""
    __obHeaders: Record<string, boolean> = {}
    open(_method: string, url: string) {
      this.__obUrl = url
    }
    setRequestHeader(name: string, value: string) {
      xhrHeaders.push([name, value])
      this.__obHeaders[name.toLowerCase()] = true
    }
    send() {}
  }
  const window: Record<string, unknown> = {
    __openBotBoot: { db },
    addEventListener(
      type: string,
      listener: (event: { data: unknown }) => void,
    ) {
      if (type === "message") listeners.push(listener)
    },
    fetch: (input: unknown, init?: RequestInit) => {
      fetchCalls.push({ input, init })
      return Promise.resolve({ ok: true })
    },
  }
  const location = {
    search,
    origin: "http://localhost",
    href: `http://localhost/api/pages/_frame/tok/page${search}`,
  }
  const document = { baseURI: "http://localhost/api/pages/_frame/tok/" }
  const parent = {
    postMessage(message: Record<string, unknown>, target: string) {
      posted.push({ ...message, target })
    },
  }
  const body = bodies(pluginFrameBridge({ db }))[1]
  if (!body) throw new Error("the bridge script is missing")
  new Function(
    "window",
    "location",
    "document",
    "parent",
    "XMLHttpRequest",
    body,
  )(window, location, document, parent, FakeXHR)
  const answer = (data: Record<string, unknown>) => {
    for (const listener of [...listeners]) listener({ data })
  }
  return {
    posted,
    fetchCalls,
    xhrHeaders,
    fetch: window.fetch as (
      input: unknown,
      init?: RequestInit,
    ) => Promise<unknown>,
    api: window.openbot as Api,
    XHR: FakeXHR,
    answer,
    reply: (type: string, value: unknown) => {
      const ask = posted.find((message) => message.type === type && message.id)
      if (!ask) throw new Error(`no ${type} was asked`)
      answer({ source: "open-bot-shell", id: ask.id, ok: true, value })
    },
  }
}

type ThreadContext = { id: string; title: string; persona: string | null }
type Api = {
  context: {
    plugin: { id: string | null }
    action: { id: string | null }
    thread: ThreadContext | null
  }
  db?: {
    get(
      sql: string,
      params?: unknown[],
    ): Promise<Record<string, unknown> | undefined>
    all(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>
    run(sql: string, params?: unknown[]): Promise<{ changes: number }>
    tx(stmts: unknown[]): Promise<{ changes: number }[]>
    sync(): Promise<unknown>
    onChange(listener: (seq: number) => void): () => void
    status: string
  }
  pane: {
    navigate(path: string): Promise<unknown>
    close(): Promise<unknown>
    setWidth(width: number): Promise<unknown>
  }
  onContext(listener: (context: Api["context"]) => void): () => void
}

const SEARCH =
  "?obthread=ses_1&obtitle=Notes%20de%20r%C3%A9union&obpersona=Assistant&obaction=open-board&obplugin=notes-pro"

describe("the plugin frame bridge (window.openbot)", () => {
  test("is two scripts that parse, booting with the database flag", () => {
    const boot = bodies(pluginFrameBridge({ db: true }))[0]
    expect(boot).toBe('window.__openBotBoot={"db":true};')
    expect(bodies(pluginFrameBridge({ db: false }))[0]).toBe(
      'window.__openBotBoot={"db":false};',
    )
    expect(bodies(pluginFrameBridge({ db: true }))).toHaveLength(2)
    // The bridge itself is valid script, whatever it was given.
    expect(
      () => new Function(bodies(pluginFrameBridge({ db: true }))[1] ?? ""),
    ).not.toThrow()
    expect(pluginFrameBridge({ db: true })).not.toContain("${")
  })

  test("tells the page what it was opened for, from the frame URL", () => {
    const frame = run(SEARCH, false)
    expect(frame.posted[0]).toEqual({
      type: "ob-ready",
      source: "open-bot-frame",
      target: "*",
    })
    expect(frame.api.context).toEqual({
      plugin: { id: "notes-pro" },
      action: { id: "open-board" },
      thread: { id: "ses_1", title: "Notes de réunion", persona: "Assistant" },
    })
    // No database declared: there is no database to reach.
    expect(frame.api.db).toBeUndefined()
    // Follows the conversation the shell says is open now.
    let seen: unknown = null
    frame.api.onContext((context) => {
      seen = context
    })()
    frame.api.onContext((context) => {
      seen = context
    })
    frame.answer({
      source: "open-bot-shell",
      type: "ob-context",
      context: {
        plugin: { id: "notes-pro" },
        action: { id: "open-board" },
        thread: { id: "ses_2", title: "Autre", persona: null },
      },
    })
    expect(frame.api.context.thread?.id).toBe("ses_2")
    expect(seen).toEqual(frame.api.context)
    // A frame without a thread says so, never an empty one.
    expect(run("", false).api.context).toEqual({
      plugin: { id: null },
      action: { id: null },
      thread: null,
    })
  })

  test("the page's own requests carry the conversation it holds", async () => {
    const frame = run(SEARCH, false)
    frame.fetch("/api/pages/_frame/tok/api/notes", {})
    const init = frame.fetchCalls[0]?.init as RequestInit
    const headers = new Headers(init.headers)
    expect(headers.get(THREAD_HEADER)).toBe("ses_1")
    expect(headers.get(THREAD_TITLE_HEADER)).toBe("Notes%20de%20r%C3%A9union")
    expect(headers.get(THREAD_PERSONA_HEADER)).toBe("Assistant")
    // Another origin's request carries nothing about the conversation.
    frame.fetch("https://elsewhere.example/x", {})
    expect(
      new Headers(frame.fetchCalls[1]?.init?.headers).get(THREAD_HEADER),
    ).toBeNull()
    // What the page set itself is left alone.
    frame.fetch("/api/pages/_frame/tok/api/notes", {
      headers: { [THREAD_HEADER]: "chosen-by-the-page" },
    })
    expect(
      new Headers(frame.fetchCalls[2]?.init?.headers).get(THREAD_HEADER),
    ).toBe("chosen-by-the-page")
    // The original init object is not mutated.
    const original: RequestInit = {}
    await frame.fetch("/x", original)
    expect(original.headers).toBeUndefined()

    const xhr = new frame.XHR()
    xhr.open("GET", "/api/pages/_frame/tok/api/notes")
    xhr.send()
    expect(frame.xhrHeaders).toEqual([
      [THREAD_HEADER, "ses_1"],
      [THREAD_TITLE_HEADER, "Notes%20de%20r%C3%A9union"],
      [THREAD_PERSONA_HEADER, "Assistant"],
    ])
    const elsewhere = new frame.XHR()
    elsewhere.open("GET", "https://elsewhere.example/x")
    elsewhere.send()
    expect(frame.xhrHeaders).toHaveLength(3)
    const chosen = new frame.XHR()
    chosen.open("GET", "/api/pages/_frame/tok/api/notes")
    chosen.setRequestHeader(THREAD_HEADER, "mine")
    chosen.send()
    expect(frame.xhrHeaders.slice(3)).toEqual([
      [THREAD_HEADER, "mine"],
      [THREAD_TITLE_HEADER, "Notes%20de%20r%C3%A9union"],
      [THREAD_PERSONA_HEADER, "Assistant"],
    ])
  })

  test("asks the shell for the pane and for the database, and keeps its word", async () => {
    const frame = run(SEARCH, true)
    expect(typeof frame.api.db?.run).toBe("function")
    expect(frame.api.db?.status).toBe("starting")
    frame.reply("db-status", { status: "ready" })
    await Promise.resolve()
    expect(frame.api.db?.status).toBe("ready")

    const rows = frame.api.db?.all("SELECT * FROM notes", ["a"])
    const ask = frame.posted.find((message) => message.type === "db-query")
    expect(ask).toMatchObject({
      source: "open-bot-frame",
      sql: "SELECT * FROM notes",
      params: ["a"],
    })
    frame.answer({
      source: "open-bot-shell",
      id: ask?.id,
      ok: true,
      value: [{ id: "a" }],
    })
    expect(await rows).toEqual([{ id: "a" }])

    // A refusal arrives as the shell's own words.
    const refused =
      frame.api.db?.run("DELETE FROM notes") ??
      Promise.resolve("no database in this frame")
    const write = frame.posted.find((message) => message.type === "db-write")
    frame.answer({
      source: "open-bot-shell",
      id: write?.id,
      ok: false,
      error: {
        code: "plugin_db_sql",
        message: "no declared table is named notes",
      },
    })
    expect(
      await refused.then(
        () => "it resolved",
        (error: unknown) => error,
      ),
    ).toMatchObject({
      code: "plugin_db_sql",
      message: "no declared table is named notes",
    })

    // Another message source is not the shell.
    const ignored = frame.api.pane.navigate("/board")
    frame.answer({
      source: "someone-else",
      id: frame.posted.at(-1)?.id,
      ok: true,
      value: true,
    })
    let settled = false
    void Promise.race([
      ignored,
      new Promise((resolve) => setTimeout(resolve, 20, "pending")),
    ]).then((value) => {
      settled = value !== "pending"
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(settled).toBe(false)
  })
})

describe("thread context headers", () => {
  test("only a well-shaped thread reaches the page server", () => {
    const of = (headers: Record<string, string>) =>
      threadContextOf(new Headers(headers))
    expect(
      of({ [THREAD_HEADER]: "ses_1", [THREAD_TITLE_HEADER]: "A%20B" }),
    ).toEqual({
      thread: "ses_1",
      title: "A%20B",
      persona: "",
    })
    expect(of({})).toBeNull()
    expect(of({ [THREAD_HEADER]: "" })).toBeNull()
    expect(of({ [THREAD_HEADER]: "two words" })).toBeNull()
    expect(of({ [THREAD_HEADER]: " ses_1" })).toEqual({
      thread: "ses_1",
      title: "",
      persona: "",
    })
    expect(of({ [THREAD_HEADER]: "x".repeat(201) })).toBeNull()
    // A title too long to be a title is dropped, the thread stays.
    expect(
      of({ [THREAD_HEADER]: "ses_1", [THREAD_TITLE_HEADER]: "x".repeat(1801) }),
    ).toEqual({
      thread: "ses_1",
      title: "",
      persona: "",
    })
    const out = new Headers()
    applyThreadContext(
      out,
      of({ [THREAD_HEADER]: "ses_1", [THREAD_PERSONA_HEADER]: "P" }),
    )
    expect([...out.keys()]).toEqual([THREAD_HEADER, THREAD_PERSONA_HEADER])
    applyThreadContext(out, null)
    expect([...out.keys()]).toEqual([THREAD_HEADER, THREAD_PERSONA_HEADER])
    expect(THREAD_HEADERS).toHaveLength(3)
  })

  test("sit after the storage shim and ahead of the page's scripts", () => {
    const html = rewritePreviewHtml(
      "<html><head><script>window.page=1</script></head><body></body></html>",
      "/api/pages/_frame/tok",
      true,
      pluginFrameBridge({ db: true }),
    )
    const shimAt = html.indexOf("FRAME")
    const bootAt = html.indexOf("__openBotBoot")
    const pageAt = html.indexOf("window.page=1")
    const baseAt = html.indexOf('<base href="/api/pages/_frame/tok/">')
    expect(shimAt).toBeLessThan(bootAt)
    expect(bootAt).toBeGreaterThan(0)
    expect(bootAt).toBeLessThan(pageAt)
    expect(baseAt).toBeLessThan(pageAt)
    // Without the extra head nothing changes for the other callers.
    const plain = rewritePreviewHtml("<html><head></head><html>", "/p", false)
    expect(plain).toBe('<html><head><base href="/p/"></head><html>')
  })

  test("a stored manifest declares a database by its shape", () => {
    expect(
      pluginDeclaresDatabase({
        dashboard: { database: { tables: [{ name: "t" }] } },
      }),
    ).toBe(true)
    expect(
      pluginDeclaresDatabase({ dashboard: { database: { tables: [] } } }),
    ).toBe(false)
    expect(pluginDeclaresDatabase({ dashboard: { database: true } })).toBe(
      false,
    )
    expect(pluginDeclaresDatabase(null)).toBe(false)
    expect(pluginDeclaresDatabase({})).toBe(false)
  })
})
