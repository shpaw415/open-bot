import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { usePluginIntents } from "./plugin-intents"
import { trustedClick } from "./test-trusted"

const ownDom = !GlobalRegistrator.isRegistered
if (ownDom) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const cleanup: (() => void)[] = []
afterEach(() => {
  setSystemTime()
  for (const dispose of cleanup.splice(0)) dispose()
})
afterAll(() => {
  if (ownDom) GlobalRegistrator.unregister()
})

const intent = "data.import"
const mdPayload = { format: "text/markdown", data: { markdown: "# Draft", title: "Note" } }
const plainPayload = { format: "text/plain", data: { text: "Draft", title: "Note" } }
const csvPayload = { format: "text/csv", data: { csv: "a,b\n1,2", hasHeader: true } }

const registerMd = {
  type: "apps-register",
  registration: "current",
  intent,
  spec: {
    description: "Import Markdown or text notes",
    accepts: [{ format: "text/markdown" }, { format: "text/plain" }],
  },
}
const registerCsv = {
  type: "apps-register",
  registration: "current",
  intent,
  spec: {
    description: "Import CSV tables",
    accepts: [{ format: "text/csv" }],
  },
}
const singleRequest = {
  type: "apps-request",
  id: "r",
  request: { intent, payload: mdPayload },
}

function app(pluginId: string, account = "me", split = true) {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const messages: Record<string, unknown>[] = []
  const source = { postMessage: (message: Record<string, unknown>) => messages.push(message) }
  const ref = { current: document.createElement("iframe") }
  Object.defineProperty(ref.current, "contentWindow", { value: source })
  function Host({ installId }: { installId: string }) {
    return usePluginIntents(
      { pluginId, installId, title: pluginId, tabId: "main" },
      account,
      ref,
      "/",
      split,
    )
  }
  const install = (id: string) => act(() => root.render(<Host installId={id} />))
  install(pluginId)
  cleanup.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  function send(data: object) {
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: source as unknown as Window,
          data: { source: "open-bot-frame", ...data },
        }),
      )
    })
  }
  return { send, messages, install }
}

function click(text: string) {
  const button = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text),
  )
  expect(button).toBeDefined()
  act(() => {
    if (button) trustedClick(button)
  })
}

test("only the chosen frame receives approved canonical payload; only its first valid receipt can be reviewed", () => {
  const a = app("sender")
  const b = app("notes")
  const c = app("other")
  b.send(registerMd)
  c.send(registerMd)
  a.send(singleRequest)
  expect(document.querySelector("pre")?.textContent).toContain("# Draft")
  expect(b.messages).toHaveLength(0)
  click("notes:main")
  expect(c.messages).toHaveLength(0)
  const token = b.messages[0]?.token
  expect(typeof token).toBe("string")
  expect(b.messages).toEqual([
    {
      source: "open-bot-shell",
      type: "ob-intent",
      registration: "current",
      token,
      intent,
      from: "sender:main",
      fromPluginId: "sender",
      input: mdPayload,
    },
  ])
  const result = {
    type: "apps-result",
    token,
    ok: true,
    value: { ok: true, count: 1, summary: "saved" },
  }
  c.send(result)
  b.send({ ...result, token: "wrong" })
  expect(document.querySelector("pre")).toBeNull()
  b.send(result)
  b.send({ ...result, value: { ok: true, summary: "replacement" } })
  expect(document.querySelector("pre")?.textContent).toContain("saved")
  expect(a.messages).toHaveLength(0)
  click("sender:main")
  expect(a.messages).toEqual([
    { source: "open-bot-shell", id: "r", ok: true, value: result.value },
  ])
})

test("apps-list-intents discovers live peers and filters by intent, format, and MIME type", () => {
  const sender = app("sender")
  const notes = app("notes")
  const pdf = app("pdf-viewer")
  app("foreign", "someone").send(registerMd)
  app("solo", "me", false).send(registerMd)

  notes.send(registerMd)
  pdf.send({
    type: "apps-register",
    registration: "current",
    intent: "data.open",
    spec: {
      description: "View PDF",
      accepts: [{ format: "file/ref", mimeTypes: ["application/pdf"] }],
    },
  })

  sender.send({ type: "apps-list-intents", id: "all", filter: {} })
  expect(sender.messages.pop()).toEqual({
    source: "open-bot-shell",
    id: "all",
    ok: true,
    value: [
      {
        intent: "data.import",
        app: "notes:main",
        pluginId: "notes",
        tabId: "main",
        title: "notes",
        description: "Import Markdown or text notes",
        accepts: [{ format: "text/markdown" }, { format: "text/plain" }],
        produces: [],
      },
      {
        intent: "data.open",
        app: "pdf-viewer:main",
        pluginId: "pdf-viewer",
        tabId: "main",
        title: "pdf-viewer",
        description: "View PDF",
        accepts: [{ format: "file/ref", mimeTypes: ["application/pdf"] }],
        produces: [],
      },
    ],
  })

  sender.send({
    type: "apps-list-intents",
    id: "pdf-only",
    filter: { accepts: { format: "file/ref", mime: "application/pdf" } },
  })
  expect(sender.messages.pop()?.value).toHaveLength(1)

  sender.send({
    type: "apps-list-intents",
    id: "png-none",
    filter: { accepts: { format: "file/ref", mime: "image/png" } },
  })
  expect(sender.messages.pop()?.value).toEqual([])
})

test("multi-format offers negotiate per receiver with WYSIWYG preview switching and reject unsupported formats", () => {
  const sender = app("sender")
  const notes = app("notes")
  const sheets = app("sheets")
  const gallery = app("gallery")

  notes.send(registerMd)
  sheets.send(registerCsv)
  gallery.send({
    type: "apps-register",
    registration: "current",
    intent,
    spec: { accepts: [{ format: "file/ref", mimeTypes: ["image/*"] }] },
  })

  // Offers match notes (markdown) and sheets (csv), excluding gallery (image/*)
  sender.send({
    type: "apps-request",
    id: "neg",
    request: {
      intent,
      offers: [plainPayload, csvPayload, mdPayload],
    },
  })

  // Default preview shows first candidate (notes: text/markdown, receiver preference over text/plain)
  expect(document.querySelector("pre")?.textContent).toContain("# Draft")
  expect([...document.querySelectorAll("button")].some((b) => b.textContent?.includes("gallery"))).toBe(false)

  // Switching candidate tab to sheets updates WYSIWYG preview to CSV payload
  click("sheets (sheets:main) (text/csv)")
  expect(document.querySelector("pre")?.textContent).toContain("a,b\\n1,2")

  // Approving sends ONLY the negotiated CSV payload to sheets
  click("Envoyer à sheets (sheets:main) (text/csv)")
  expect(notes.messages).toHaveLength(0)
  const msg = sheets.messages.pop()
  expect(msg).toMatchObject({
    type: "ob-intent",
    intent,
    input: csvPayload,
  })
  sheets.send({ type: "apps-result", token: msg?.token, ok: true, value: { ok: true, count: 1 } })
  click("sender:main")
  expect(sender.messages.pop()).toMatchObject({ id: "neg", ok: true, value: { ok: true, count: 1 } })

  // Unsupported format error names available formats cleanly
  sender.send({
    type: "apps-request",
    id: "bad-fmt",
    request: {
      intent,
      payload: { format: "link/url", data: { url: "https://example.com" } },
    },
  })
  const err = sender.messages.pop() as { ok: boolean; error: { code: string; message: string } }
  expect(err.ok).toBe(false)
  expect(err.error.code).toBe("apps_unsupported_format")
  expect(err.error.message).toContain("text/markdown")
  expect(err.error.message).toContain("text/csv")
})

test("data.pick and data.convert enforce strict return formats and reject invalid receiver outputs", () => {
  const sender = app("sender")
  const converter = app("converter")

  converter.send({
    type: "apps-register",
    registration: "current",
    intent: "data.convert",
    spec: {
      accepts: ["text/markdown"],
      produces: ["text/html", "text/plain"],
    },
  })

  sender.send({
    type: "apps-request",
    id: "conv",
    request: {
      intent: "data.convert",
      payload: mdPayload,
      returns: ["text/html"],
    },
  })
  click("converter:main")
  const sent = converter.messages.pop()
  expect(sent).toMatchObject({
    type: "ob-intent",
    intent: "data.convert",
    input: mdPayload,
    returns: [{ format: "text/html" }],
  })

  // Returning a format not in caller's `returns` is rejected before return consent
  converter.send({
    type: "apps-result",
    token: sent?.token,
    ok: true,
    value: plainPayload,
  })
  expect(sender.messages.pop()).toMatchObject({
    id: "conv",
    ok: false,
    error: { code: "apps_unsupported_format" },
  })

  // Valid return passes strict check and opens return consent
  sender.send({
    type: "apps-request",
    id: "conv-ok",
    request: {
      intent: "data.convert",
      payload: mdPayload,
      returns: ["text/html"],
    },
  })
  click("converter:main")
  const sent2 = converter.messages.pop()
  const htmlOut = { format: "text/html", data: { html: "<h1>Draft</h1>" } }
  converter.send({ type: "apps-result", token: sent2?.token, ok: true, value: htmlOut })
  expect(document.querySelector("pre")?.textContent).toContain("<h1>Draft</h1>")
  click("sender:main")
  expect(sender.messages.pop()).toEqual({
    source: "open-bot-shell",
    id: "conv-ok",
    ok: true,
    value: htmlOut,
  })
})

test("account, split, installation and registration gate discovery; reload cancels pending delivery", () => {
  const a = app("sender")
  const b = app("notes")
  app("foreign", "someone").send(registerMd)
  app("solo", "me", false).send(registerMd)
  app("").send(registerMd)
  a.send(registerMd)
  b.send(registerMd)
  b.send({ type: "apps-unregister", registration: "current", intent })
  a.send(singleRequest)
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_unavailable" } })
  b.send(registerMd)
  a.send(singleRequest)
  b.install("replacement")
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_cancelled" } })
  b.send(registerMd)
  a.send(singleRequest)
  click("notes:main")
  b.send({ type: "ob-ready" })
  b.send({ type: "apps-result", token: b.messages[0]?.token, ok: true, value: { ok: true } })
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_cancelled" } })
  expect(document.querySelector("pre")).toBeNull()
})

test("strict payload rejection, refusal in both directions, and single 60s deadline", () => {
  const a = app("sender")
  const b = app("notes")
  b.send(registerMd)

  // Invalid custom intent / closed-key violation / oversized payload
  a.send({ type: "apps-request", id: "inv-intent", request: { intent: "custom.x", payload: mdPayload } })
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_invalid" } })

  a.send({
    type: "apps-request",
    id: "inv-key",
    request: { intent, payload: { format: "text/markdown", data: { markdown: "x", extra: 1 } } },
  })
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_invalid_payload" } })

  a.send({
    type: "apps-request",
    id: "too-big",
    request: { intent, payload: { format: "text/plain", data: { text: "é".repeat(33000) } } },
  })
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_invalid_payload" } })

  // Cancel outgoing consent
  a.send(singleRequest)
  click("Annuler")
  expect(b.messages).toHaveLength(0)

  // Receiver returns invalid receipt shape -> rejected without prompting
  a.send(singleRequest)
  click("notes:main")
  b.send({ type: "apps-result", token: b.messages.pop()?.token, ok: true, value: { bad: 1 } })
  expect(a.messages.pop()).toMatchObject({ ok: false, error: { code: "apps_invalid_payload" } })

  // Cancel return consent
  a.send(singleRequest)
  click("notes:main")
  b.send({ type: "apps-result", token: b.messages.pop()?.token, ok: true, value: { ok: true, summary: "private" } })
  click("Annuler")
  expect(a.messages.pop()).toMatchObject({ ok: false, error: { code: "apps_cancelled" } })

  // Single 60s deadline
  a.send(singleRequest)
  setSystemTime(Date.now() + 61000)
  click("notes:main")
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_timeout" } })
  expect(b.messages).toHaveLength(0)
})

test("file/ref intents verify desktop file existence on both send and return and reject missing files", async () => {
  const realFetch = globalThis.fetch
  const checked: string[][] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    if (url.pathname === "/api/workspace/files/exists") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { paths?: string[] }
      const paths = body.paths ?? []
      checked.push(paths)
      if (paths.every((p) => p === "/home/agent/workspace/ok.pdf")) {
        return new Response(JSON.stringify({ ok: true, exists: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(
        JSON.stringify({
          ok: false,
          exists: false,
          code: "file_not_found",
          error: "the file does not exists",
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      )
    }
    return new Response("{}", { status: 200 })
  }) as typeof fetch

  try {
    const sender = app("sender")
    const pdf = app("pdf")
    pdf.send({
      type: "apps-register",
      registration: "current",
      intent: "data.open",
      spec: { accepts: [{ format: "file/ref", mimeTypes: ["application/pdf"] }] },
    })
    pdf.send({
      type: "apps-register",
      registration: "current",
      intent: "data.pick",
      spec: { produces: [{ format: "file/ref", mimeTypes: ["application/pdf"] }] },
    })

    // 1. Missing desktop file fails before consent
    sender.send({
      type: "apps-request",
      id: "fp-missing",
      request: {
        intent: "data.open",
        payload: {
          format: "file/ref",
          data: { path: "filepath:/home/agent/workspace/missing.pdf", mime: "application/pdf" },
        },
      },
    })
    await act(async () => {
      await Bun.sleep(15)
    })
    expect(checked).toEqual([["/home/agent/workspace/missing.pdf"]])
    expect(sender.messages.pop()).toMatchObject({
      id: "fp-missing",
      ok: false,
      error: { code: "file_not_found", message: "the file does not exists" },
    })
    expect(pdf.messages).toHaveLength(0)

    // 2. Existing file passes verification and forwards
    const okFilePayload = {
      format: "file/ref",
      data: { path: "filepath:/home/agent/workspace/ok.pdf", mime: "application/pdf" },
    }
    sender.send({
      type: "apps-request",
      id: "fp-ok",
      request: { intent: "data.open", payload: okFilePayload },
    })
    await act(async () => {
      await Bun.sleep(15)
    })
    click("pdf:main")
    const forwarded = pdf.messages.pop()
    expect(forwarded).toMatchObject({ type: "ob-intent", intent: "data.open", input: okFilePayload })
    pdf.send({ type: "apps-result", token: forwarded?.token, ok: true, value: { ok: true } })
    click("sender:main")
    expect(sender.messages.pop()).toMatchObject({ id: "fp-ok", ok: true, value: { ok: true } })

    // 3. data.pick returning a missing file/ref is rejected before return consent
    sender.send({
      type: "apps-request",
      id: "pick-missing",
      request: {
        intent: "data.pick",
        returns: [{ format: "file/ref", mimeTypes: ["application/pdf"] }],
      },
    })
    click("pdf:main")
    const pickMsg = pdf.messages.pop()
    pdf.send({
      type: "apps-result",
      token: pickMsg?.token,
      ok: true,
      value: {
        format: "file/ref",
        data: { path: "filepath:/home/agent/workspace/nope.pdf", mime: "application/pdf" },
      },
    })
    await act(async () => {
      await Bun.sleep(15)
    })
    expect(sender.messages.pop()).toMatchObject({
      id: "pick-missing",
      ok: false,
      error: { code: "file_not_found", message: "the file does not exists" },
    })
  } finally {
    globalThis.fetch = realFetch
  }
})

test("a replacement cancels the pending review, even if the intent name stays the same", () => {
  const a = app("sender")
  const b = app("notes")
  b.send(registerMd)
  a.send(singleRequest)
  expect(document.querySelector("pre")?.textContent).toContain("# Draft")
  b.send({ ...registerCsv, registration: "replacement" })
  expect(document.querySelector("pre")).toBeNull()
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_cancelled" } })
  expect(b.messages).toHaveLength(0)
  b.send({ type: "apps-unregister", intent, registration: "current" })
  a.send(singleRequest)
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_unsupported_format" } })
})

test("a file check cannot authorize a different offer or a newly registered receiver", async () => {
  const original = globalThis.fetch
  const check = Promise.withResolvers<void>()
  const checked: string[][] = []
  globalThis.fetch = (async (_input, init) => {
    checked.push(JSON.parse(String(init?.body)).paths)
    await check.promise
    return Response.json({ exists: true })
  }) as typeof fetch
  try {
    const a = app("sender")
    const b = app("reader")
    const c = app("late")
    const file = { format: "file/ref", data: { path: "filepath:/home/agent/a.pdf" } }
    const files = { format: "file/refs", data: { files: [{ path: "filepath:/home/agent/b.pdf" }] } }
    const req = { type: "apps-request", id: "files", request: { intent, offers: [file, files] } }
    const single = { type: "apps-register", intent, registration: "one", spec: { accepts: ["file/ref"] } }
    const many = { ...single, registration: "two", spec: { accepts: ["file/refs"] } }
    b.send(single)
    a.send(req)
    expect(checked).toEqual([["/home/agent/a.pdf"]])
    b.send(many)
    expect(a.messages.pop()).toMatchObject({ error: { code: "apps_cancelled" } })
    b.send(single)
    a.send(req)
    c.send(many)
    await act(async () => { check.resolve() })
    expect(document.body.textContent).not.toContain("late:main")
    expect(document.querySelector("pre")?.textContent).toContain("a.pdf")
    click("reader:main")
    expect(b.messages.pop()).toMatchObject({ input: file, registration: "one" })
    expect(c.messages).toHaveLength(0)
    expect(checked).toEqual([["/home/agent/a.pdf"], ["/home/agent/a.pdf"]])
  } finally {
    globalThis.fetch = original
  }
})

test("identical pick prompts show the selected receiver's description and negotiated return formats", () => {
  const a = app("sender")
  const b = app("notes")
  const c = app("files")
  const pick = { type: "apps-register", intent: "data.pick", registration: "pick" }
  b.send({ ...pick, spec: { description: "Choose a note", produces: ["text/plain"] } })
  c.send({ ...pick, spec: { description: "Choose a file", produces: ["file/ref"] } })
  a.send({ type: "apps-request", id: "pick", request: { intent: "data.pick", returns: ["text/plain", "file/ref"] } })
  expect(document.body.textContent).toContain("Choose a note")
  expect(document.body.textContent).toContain("text/plain")
  click("files:main")
  expect(c.messages).toHaveLength(0)
  expect(document.body.textContent).toContain("Choose a file")
  expect(document.body.textContent).toContain("file/ref")
  expect(document.body.textContent).not.toContain("Choose a note")
  click("Envoyer à files")
  expect(c.messages.pop()).toMatchObject({ returns: [{ format: "file/ref" }] })
  expect(b.messages).toHaveLength(0)
})

test("flat requests and incomplete registrations cannot reach or replace a canonical handler", () => {
  const sender = app("sender")
  const notes = app("notes")
  notes.send({ type: "apps-register", intent })
  notes.send({ type: "apps-register", intent, registration: "no-spec" })
  notes.send({ type: "apps-register", intent, spec: registerMd.spec })
  notes.send({ ...registerMd, intent: "notes.create" })
  sender.send({ type: "apps-list-intents", id: "empty" })
  expect(sender.messages.pop()?.value).toEqual([])

  notes.send(registerMd)
  const flat = { type: "apps-request", id: "old", intent, input: mdPayload }
  for (const message of [
    flat,
    { ...flat, intent: "notes.create" },
    { ...flat, request: singleRequest.request },
    { ...singleRequest, request: { intent, input: mdPayload } },
  ]) {
    sender.send(message)
    expect(sender.messages.pop()).toMatchObject({ error: { code: "apps_invalid" } })
    expect(document.querySelector("pre")).toBeNull()
  }
  expect(notes.messages).toHaveLength(0)
  sender.send(singleRequest)
  notes.send({ type: "apps-register", intent })
  notes.send({ type: "apps-unregister", intent })
  click("notes:main")
  expect(notes.messages.pop()).toMatchObject({ registration: "current", input: mdPayload })
})

test("invalid responses settle privately and immediately release the account", () => {
  const sender = app("sender")
  const picker = app("picker")
  picker.send({ type: "apps-register", registration: "pick", intent: "data.pick", spec: { produces: ["text/plain"] } })
  const request = { type: "apps-request", id: "pick", request: { intent: "data.pick", returns: ["text/plain"] } }
  for (const format of ["private text", { toString: "private text" }]) {
    sender.send(request)
    click("picker:main")
    picker.send({ type: "apps-result", token: picker.messages.pop()?.token, ok: true, value: { format, data: {} } })
    expect(document.querySelector("pre")).toBeNull()
    expect(sender.messages.pop()).toEqual({
      source: "open-bot-shell", id: "pick", ok: false,
      error: { code: "apps_invalid_payload", message: "Invalid intent response" },
    })
  }
  sender.send(request)
  expect(document.querySelector("pre")).not.toBeNull()
  click("Annuler")
})
