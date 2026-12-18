import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { usePluginIntents } from "./plugin-intents"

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

const intent = "notes.create"
const request = { type: "apps-request", id: "r", intent, input: { title: "Draft" } }
const register = { type: "apps-register", intent }

function app(pluginId: string, account = "me", split = true) {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const messages: Record<string, unknown>[] = []
  const source = { postMessage: (message: Record<string, unknown>) => messages.push(message) }
  const ref = { current: document.createElement("iframe") }
  Object.defineProperty(ref.current, "contentWindow", { value: source })
  function Host({ installId }: { installId: string }) {
    return usePluginIntents({ pluginId, installId, title: pluginId, tabId: "main" }, account, ref, "/", split)
  }
  const install = (id: string) => act(() => root.render(<Host installId={id} />))
  install(pluginId)
  cleanup.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  function send(data: object) {
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: source as unknown as Window, data: { source: "open-bot-frame", ...data },
      }))
    })
  }
  return { send, messages, install }
}

import { trustedClick } from "./test-trusted"

function click(text: string) {
  const button = [...document.querySelectorAll("button")].find(b => b.textContent?.includes(text))
  expect(button).toBeDefined()
  act(() => { if (button) trustedClick(button) })
}

test("only the chosen frame receives approved JSON; only its first matching result can be reviewed", () => {
  const a = app("sender"), b = app("notes"), c = app("other")
  b.send(register)
  c.send(register)
  a.send(request)
  expect(document.querySelector("pre")?.textContent).toContain("Draft")
  expect(b.messages).toHaveLength(0)
  click("notes:main")
  expect(c.messages).toHaveLength(0)
  const token = b.messages[0]?.token
  expect(typeof token).toBe("string")
  expect(b.messages).toEqual([{ source: "open-bot-shell", type: "ob-intent", token, intent, input: request.input }])
  const result = { type: "apps-result", token, ok: true, value: [null, "saved"] }
  c.send(result)
  b.send({ ...result, token: "wrong" })
  expect(document.querySelector("pre")).toBeNull()
  b.send(result)
  b.send({ ...result, value: "replacement" })
  expect(document.querySelector("pre")?.textContent).toContain("saved")
  expect(a.messages).toHaveLength(0)
  click("sender:main")
  expect(a.messages).toEqual([{ source: "open-bot-shell", id: "r", ok: true, value: result.value }])
})

test("account, split, installation and registration gate discovery; reload cancels pending delivery", () => {
  const a = app("sender"), b = app("notes")
  app("foreign", "someone").send(register)
  app("solo", "me", false).send(register)
  app("").send(register)
  a.send(register)
  b.send(register)
  b.send({ type: "apps-unregister", intent })
  a.send(request)
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_unavailable" } })
  b.send(register)
  a.send(request)
  b.install("replacement")
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_cancelled" } })
  b.send(register)
  a.send(request)
  click("notes:main")
  b.send({ type: "ob-ready" })
  b.send({ type: "apps-result", token: b.messages[0]?.token, ok: true, value: 42 })
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_cancelled" } })
  expect(document.querySelector("pre")).toBeNull()
})

test("bounded JSON, refusal in both directions and a single deadline", () => {
  const a = app("sender"), b = app("notes")
  b.send(register)
  const cycle: unknown[] = []
  cycle.push(cycle)
  for (const input of [cycle, new Date(), NaN, "é".repeat(33000)]) {
    a.send({ ...request, input })
    expect(a.messages.pop()).toMatchObject({ error: { code: "apps_invalid_json" } })
  }
  a.send(request)
  click("Annuler")
  expect(b.messages).toHaveLength(0)
  for (const value of [new Map(), "private"]) {
    a.send(request)
    click("notes:main")
    b.send({ type: "apps-result", token: b.messages.pop()?.token, ok: true, value })
    if (value === "private") click("Annuler")
    expect(a.messages.pop()).toMatchObject({ ok: false })
  }
  a.send(request)
  setSystemTime(Date.now() + 61000)
  click("notes:main")
  expect(a.messages.pop()).toMatchObject({ error: { code: "apps_timeout" } })
  expect(b.messages).toHaveLength(0)
})

test("filepath:<absolute-filepath> intents verify file existence before forwarding and reject missing files", async () => {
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
    const a = app("sender"), b = app("notes")
    b.send(register)

    // 1. Non-existent filepath returns "the file does not exists" without prompting or forwarding
    a.send({ ...request, id: "fp-missing", input: { file: "filepath:/home/agent/workspace/missing.pdf" } })
    await act(async () => {
      await Bun.sleep(15)
    })
    expect(checked).toEqual([["/home/agent/workspace/missing.pdf"]])
    expect(a.messages.pop()).toMatchObject({
      id: "fp-missing",
      ok: false,
      error: { code: "file_not_found", message: "the file does not exists" },
    })
    expect(document.querySelector("pre")).toBeNull()
    expect(b.messages).toHaveLength(0)

    // 2. Malformed relative filepath fails synchronously without server fetch
    a.send({ ...request, id: "fp-rel", input: "filepath:relative.txt" })
    expect(a.messages.pop()).toMatchObject({
      id: "fp-rel",
      ok: false,
      error: { code: "file_not_found", message: "the file does not exists" },
    })
    expect(checked).toHaveLength(1)

    // 3. Existing filepath passes verification, prompts, and forwards ob-intent to destination plugin
    a.send({ ...request, id: "fp-ok", input: { file: "filepath:/home/agent/workspace/ok.pdf" } })
    await act(async () => {
      await Bun.sleep(15)
    })
    expect(checked).toEqual([
      ["/home/agent/workspace/missing.pdf"],
      ["/home/agent/workspace/ok.pdf"],
    ])
    click("notes:main")
    expect(b.messages.pop()).toMatchObject({
      type: "ob-intent",
      intent,
      input: { file: "filepath:/home/agent/workspace/ok.pdf" },
    })
  } finally {
    globalThis.fetch = realFetch
  }
})
