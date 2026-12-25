import { expect, test } from "bun:test"
import stock from "../examples/stock-dashboard/open-bot.plugin.json"
import { resolveTheme } from "../packages/plugin-kit/src/theme"
import { devShell } from "./plugin-dev-shell"

function simulate(html: string) {
  const replies: unknown[] = []
  const requests: unknown[] = []
  const controls = new Map<string, any>()
  function el(id: string) {
    if (!controls.has(id))
      controls.set(id, { value: "allow", append() {}, prepend() {}, style: {} })
    return controls.get(id)
  }
  Object.assign(el("thread"), {
    value: "dev-a",
    selectedOptions: [{ text: "Launch plan", dataset: { persona: "assistant" } }],
  })
  el("agent").value = "deny"
  el("theme").value = "light"
  el("viewport").value = "100%"
  el("storage").value = "allow"
  el("database").value = "allow"
  el("modal").value = "allow"
  el("vault").value = "allow"
  el("resources").value = "cancel"
  const frame = {
    src: "",
    style: { width: "100%" },
    contentWindow: { postMessage: (data: unknown) => replies.push(data) },
    cloneNode: () => ({ ...frame, style: { ...frame.style } }),
    replaceWith(next: { src: string }) {
      frame.src = next.src
    },
  }
  const document = {
    getElementById: el,
    querySelector: () => frame,
    createElement: el,
    addEventListener() {},
  }
  let receive!: (event: object) => Promise<void>
  const window = {
    addEventListener(_: string, listener: typeof receive) {
      receive = listener
    },
  }
  const fetch = async (path: string, init: RequestInit) => {
    requests.push([path, init.credentials, JSON.parse(String(init.body))])
    return Response.json({ ok: true, value: [] })
  }
  const script = html.match(/<script>(.*?)<\/script>/s)![1]!
  new Function("window", "document", "fetch", script)(window, document, fetch)
  const send = (data: object, source: object = frame.contentWindow) =>
    receive({ source, data: { source: "open-bot-frame", ...data } })
  return { replies, requests, el, frame, send }
}

const options = {
  pluginId: "notes",
  actionId: "edit",
  hasDatabase: true,
  frozen: true,
}

test("single Bun bundle boots safely, enforces production sandbox, and only accepts its own frame", async () => {
  const build = await Bun.build({
    entrypoints: [import.meta.dir + "/plugin-dev-shell.ts"],
    target: "bun",
  })
  expect(build.outputs).toHaveLength(1)
  const bundled = await import(
    "data:text/javascript;base64," +
      Buffer.from(await build.outputs[0]!.text()).toString("base64")
  )
  const pluginId = "</script>&x=1"
  const html = bundled.devShell({ ...options, pluginId })
  expect(html).toContain('sandbox="allow-scripts allow-forms allow-popups"')
  const { frame, send, replies, el, requests } = simulate(html)
  expect(new URL(frame.src, "http://localhost/").searchParams.get("obplugin")).toBe(
    pluginId,
  )
  await send({ type: "db-write", id: "fake" }, {})
  expect(replies).toHaveLength(0)
  await send({ type: "ob-ready" })
  const caps = replies.find(
    (r) => (r as { type?: string }).type === "ob-capabilities",
  ) as { capabilities?: string[] }
  expect(caps?.capabilities).toContain("pane.navigate")
  expect(caps?.capabilities).toContain("modal.open")
  expect(caps?.capabilities).toContain("fab.update")
  expect(caps?.capabilities).toContain("user.presence")
  expect(caps?.capabilities).toContain("vault.request")
  const ctx = replies.find(
    (r) => (r as { type?: string }).type === "ob-context",
  ) as { context?: { thread?: { folder?: { id: string }; project?: { slug: string } } } }
  expect(ctx?.context?.thread?.folder?.id).toBe("fld-launch")
  expect(ctx?.context?.thread?.project?.slug).toBe("launch-app")

  el("pause").onclick()
  expect(replies.at(-1)).toMatchObject({
    type: "ob-window",
    state: { visible: false },
  })
  const request = { type: "agent-request", id: "1", thread: "dev-a", text: "Hello" }
  await send(request)
  expect(replies.at(-1)).toMatchObject({ ok: false })
  el("agent").value = "queued"
  await send(request)
  expect(replies.at(-1)).toEqual({
    source: "open-bot-shell",
    id: "1",
    ok: true,
    value: { status: "queued" },
  })
  expect(requests).toHaveLength(0)
})

test("the simulator advertises no intent capability and names why apps.request fails", async () => {
  const { send, replies } = simulate(devShell(options))
  await send({ type: "ob-ready" })
  const caps = (
    replies.find(
      (r) => (r as { type?: string }).type === "ob-capabilities",
    ) as { capabilities: string[] }
  ).capabilities
  expect(caps.toSorted()).toEqual([
    "pane pane.navigate pane.setWidth pane.close",
    "window window.open window.focus window.maximize window.close window.save window.restore window.status",
    "apps apps.list apps.open apps.embed apps.render",
    "storage storage.get storage.set storage.remove storage.keys",
    "modal modal.open modal.getData modal.submit modal.close",
    "floating floating.expand floating.collapse floating.resize floating.hide floating.onExpand floating.onCollapse floating.onVisibilityChange",
    "fab fab.update fab.hide fab.show fab.reset",
    "presence user user.presence",
    "vault vault.request",
    "resources resources.pickFile resources.pickFolder resources.share",
  ].flatMap((group) => group.split(" ")).sort())
  for (const type of ["apps-request", "apps-list-intents"]) {
    await send({ type, id: type })
    expect(replies.at(-1)).toMatchObject({
      id: type,
      ok: false,
      error: {
        code: "apps_unavailable",
        message: expect.stringContaining(
          "no peer app; open a second app in a split view in the installed dashboard",
        ),
      },
    })
  }
})

test("storage uses host thread, DB receives raw message and notifies after write", async () => {
  const { send, requests, replies, el } = simulate(devShell(options))
  el("thread").value = "dev-b"
  el("thread").onchange()
  const message = {
    source: "open-bot-frame",
    type: "storage-keys",
    id: "1",
    thread: "dev-a",
  }
  const write = { source: "open-bot-frame", type: "db-write", id: "2", stmts: [] }
  await send(message)
  await send(write)
  expect(requests).toEqual([
    ["./storage", "omit", { message, thread: "dev-b" }],
    ["./db", "omit", write],
  ])
  expect(replies.at(-1)).toMatchObject({ type: "db-changed", seq: 1 })
})

test("chromeless stageOnly mode, ob-surface ops, pane-navigate, and vault-request work", async () => {
  const html = devShell({
    ...options,
    framePrefix: "/api/pages/_frame/tok123/",
    initialState: { stageOnly: true, path: "/notes", language: "fr" },
  })
  expect(html).toContain('<body data-stage="1">')
  const { frame, send, replies } = simulate(html)
  expect(frame.src).toContain("/api/pages/_frame/tok123/notes?")
  expect(frame.src).toContain("lang=fr")

  await send({ type: "ob-surface", id: "s1", op: "open", opts: { id: "confirm", data: { a: 1 } } })
  expect(replies.at(-1)).toMatchObject({ id: "s1", ok: true, value: { status: "submitted", data: { a: 1 } } })

  await send({ type: "ob-surface", id: "s2", op: "update", opts: { id: "fab1", patch: { visible: true } } })
  expect(replies.at(-1)).toMatchObject({ id: "s2", ok: true })

  await send({ type: "ob-surface", id: "s3", op: "presence" })
  expect(replies.at(-1)).toMatchObject({ id: "s3", ok: true, value: { online: true, active: true } })

  await send({
    type: "vault-request",
    id: "v1",
    spec: { slug: "notes", mode: "append-binding", destination: "https://api.example", permissions: ["read"], binding: { id: "b1" } },
  })
  expect(replies.at(-1)).toMatchObject({ id: "v1", ok: true, value: { ok: true, bindingId: "b1" } })

  await send({ type: "pane-navigate", id: "p1", path: "/settings?tab=keys#sec" })
  expect(replies.at(-1)).toMatchObject({ id: "p1", ok: true })
  await Promise.resolve()
  expect(frame.src).toContain("/api/pages/_frame/tok123/settings?tab=keys&")
  expect(frame.src).toContain("#sec")
  expect(frame.src).not.toContain("?tab=keys?")

  // Verify "presence" alias is advertised in capabilities() alongside user.presence.
  await send({ type: "ob-ready" })
  const caps = replies.findLast(
    (r) => (r as { type?: string }).type === "ob-capabilities",
  ) as { capabilities?: string[] }
  expect(caps?.capabilities).toContain("presence")
  expect(caps?.capabilities).toContain("user.presence")
})

test("frameUrlForCurrent merges query+hash cleanly and control-update syncs select-less permissions without double reload", async () => {
  let reloads = 0
  let sseHandler: ((ev: { data: string }) => void) | null = null
  const replies: unknown[] = []
  const controls = new Map<string, any>()
  function el(id: string) {
    if (!controls.has(id))
      controls.set(id, { value: "allow", append() {}, prepend() {}, style: {} })
    return controls.get(id)
  }
  Object.assign(el("thread"), {
    value: "dev-a",
    selectedOptions: [{ text: "Launch plan", dataset: { persona: "assistant" } }],
  })
  el("agent").value = "deny"
  el("theme").value = "light"
  el("viewport").value = "100%"
  el("storage").value = "allow"
  el("database").value = "allow"
  el("modal").value = "allow"
  el("vault").value = "allow"
  el("resources").value = "cancel"
  const frame = {
    src: "",
    style: { width: "100%" },
    contentWindow: { postMessage: (data: unknown) => replies.push(data) },
    cloneNode: () => ({ ...frame, style: { ...frame.style } }),
    replaceWith(next: { src: string }) {
      reloads++
      frame.src = next.src
    },
  }
  const document = {
    body: { dataset: { stage: "" } },
    getElementById: el,
    querySelector: () => frame,
    createElement: el,
    addEventListener() {},
  }
  let receive!: (event: object) => Promise<void>
  const window = {
    location: { search: "?stage=1" },
    addEventListener(_: string, listener: typeof receive) {
      receive = listener
    },
  }
  class FakeEventSource {
    set onmessage(fn: (ev: { data: string }) => void) {
      sseHandler = fn
    }
    constructor(_url: string) {}
  }
  const html = devShell({
    ...options,
    framePrefix: "/api/pages/_frame/tok123/",
    eventsUrl: "./events",
    controlUrl: "./control",
    initialState: { path: "/notes?view=compact#bottom" },
  })
  const script = html.match(/<script>(.*?)<\/script>/s)![1]!
  const postedControls: Record<string, unknown>[] = []
  new Function("window", "document", "fetch", "EventSource", script)(
    window,
    document,
    async (_url: string, init?: { body?: string }) => {
      if (init?.body) postedControls.push(JSON.parse(init.body))
      return Response.json({ ok: true })
    },
    FakeEventSource,
  )
  expect(reloads).toBe(1)
  expect(frame.src).toMatch(/^\/api\/pages\/_frame\/tok123\/notes\?view=compact&.*#bottom$/)

  // Simulate select-less permission denial via SSE control-update (floating + presence).
  const baseState = {
    path: "/notes?view=compact#bottom",
    actionId: "edit",
    authMode: "owner",
    language: "en",
    thread: "dev-a",
    theme: "light",
    viewport: "100%",
    stageOnly: false,
    permissions: {
      storage: "allow",
      database: "allow",
      agent: "deny",
      modal: "allow",
      floating: "deny",
      vault: "allow",
      resources: "cancel",
      media: "deny",
      presence: "deny",
    },
  }
  sseHandler!({
    data: JSON.stringify({
      type: "control-update",
      reload: false,
      state: baseState,
    }),
  })
  await receive({
    source: frame.contentWindow,
    data: { source: "open-bot-frame", type: "ob-surface", id: "p-deny", op: "presence" },
  })
  expect(replies.at(-1)).toMatchObject({ id: "p-deny", ok: false, error: { code: "permission_denied" } })

  // Live mode/palette updates keep an explicit stage preview full size.
  sseHandler!({
    data: JSON.stringify({
      type: "control-update",
      state: { ...baseState, theme: "dark", viewport: "390px" },
    }),
  })
  expect(document.body.dataset.stage).toBe("1")
  expect(reloads).toBe(1)

  // Language select change triggers local reload once; echoed SSE control-update with matching clientEventId must NOT double-reload.
  const before = reloads
  el("language").value = "fr"
  el("language").onchange()
  expect(reloads).toBe(before + 1)
  const langEventId = postedControls.at(-1)?.clientEventId
  expect(typeof langEventId).toBe("string")
  sseHandler!({
    data: JSON.stringify({
      type: "control-update",
      reload: true,
      clientEventId: langEventId,
      state: { ...baseState, language: "fr" },
    }),
  })
  expect(reloads).toBe(before + 1)

  // pane-navigate rejects percent-encoded traversal and control characters without reloading.
  await receive({
    source: frame.contentWindow,
    data: { source: "open-bot-frame", type: "pane-navigate", id: "bad-enc", path: "/%2e%2e/secret" },
  })
  expect(replies.at(-1)).toMatchObject({ id: "bad-enc", ok: false, error: { code: "invalid_request" } })
  await receive({
    source: frame.contentWindow,
    data: { source: "open-bot-frame", type: "pane-navigate", id: "bad-c0", path: "/%09/evil" },
  })
  expect(replies.at(-1)).toMatchObject({ id: "bad-c0", ok: false, error: { code: "invalid_request" } })

  // pane-navigate to same path broadcasts reload:false; subsequent external control-update MUST still reload (no sticky latch).
  await receive({
    source: frame.contentWindow,
    data: { source: "open-bot-frame", type: "pane-navigate", id: "same-path", path: "/notes?view=compact#bottom" },
  })
  await Promise.resolve()
  const navEventId = postedControls.at(-1)?.clientEventId
  expect(typeof navEventId).toBe("string")
  sseHandler!({
    data: JSON.stringify({
      type: "control-update",
      reload: false,
      clientEventId: navEventId,
      state: { ...baseState, language: "fr" },
    }),
  })
  const beforeExternal = reloads
  sseHandler!({
    data: JSON.stringify({
      type: "control-update",
      reload: true,
      state: { ...baseState, path: "/other", language: "fr" },
    }),
  })
  expect(reloads).toBe(beforeExternal + 1)
})

test("changing the simulated palette sends the same live colors as the dashboard", async () => {
  const themes = stock.dashboard.themes
  const { replies, send, frame, el } = simulate(devShell({ ...options, themes }))
  const initial = frame.src
  await send({ type: "ob-ready" })
  const last = () => replies.findLast(r => (r as { type?: string }).type === "ob-theme")
  expect(last()).toMatchObject({ mode: "light", tokens: resolveTheme("light").tokens })
  el("theme").value = "dark"
  el("theme").onchange()
  expect(last()).toMatchObject({ mode: "dark", tokens: resolveTheme("dark").tokens })
  el("palette").value = "forest"
  el("palette").onchange()
  expect(last()).toMatchObject({ mode: "dark", tokens: resolveTheme("dark", themes[0]!.dark).tokens })
  el("palette").value = ""
  el("palette").onchange()
  expect(last()).toMatchObject({ mode: "dark", tokens: resolveTheme("dark").tokens })
  expect(frame.src).toBe(initial)
})

test("simulated dashboard grants support denial, handles and cancellation without microphone or network", async () => {
  const {send, replies, el, requests} = simulate(devShell({...options, dashboardActions:["chat.dictate", "open.chat", "chat.autoRead"]}))
  await send({type:"ob-ready"})
  expect(replies.at(-1)).toMatchObject({capabilities:expect.arrayContaining(["chat.stt.start","navigation.open"])})
  const run = (action: string, options = {}) => send({type:"dashboard-action",id:"id",request:{action,...options}})
  el("dashboardMode").value = "deny"
  await run("chat.dictate")
  expect(replies.at(-1)).toMatchObject({ok:false,error:{code:"denied"}})
  el("dashboardMode").value = "allow"
  await run("open.media")
  expect(replies.at(-1)).toMatchObject({ok:false,error:{code:"unsupported"}})
  await run("open.chat", {path:"/admin"})
  expect(replies.at(-1)).toMatchObject({ok:false,error:{code:"invalid_request"}})
  await run("chat.dictate")
  expect(replies.at(-1)).toMatchObject({ok:true,value:{status:"accepted",handle:"mock-1"}})
  await run("chat.dictate",{op:"stop",handle:"mock-1"})
  expect(replies.at(-1)).toMatchObject({ok:true,value:{status:"accepted"}})
  await run("chat.dictate")
  el("thread").onchange()
  await run("chat.dictate",{op:"cancel",handle:"mock-2"})
  expect(replies.at(-1)).toMatchObject({ok:false,error:{code:"stale_context"}})
  await run("chat.autoRead",{enabled:true})
  expect(replies.at(-1)).toMatchObject({ok:true,value:{status:"accepted",handle:"mock-3"}})
  await run("chat.autoRead",{enabled:true})
  expect(replies.at(-1)).toMatchObject({ok:false,error:{code:"busy"}})
  await run("chat.autoRead",{enabled:false})
  expect(replies.at(-1)).toMatchObject({ok:true,value:{status:"completed"}})
  await run("chat.autoRead",{enabled:false})
  expect(replies.at(-1)).toMatchObject({ok:false,error:{code:"stale_context"}})
  expect(requests).toEqual([])
})

test("simulated providerAccounts advertises grants, lists mock accounts, and defaults switch to deny", async () => {
  const html = devShell({
    ...options,
    providerAccounts: ["read", "switch"],
  })
  expect(html).toContain('id="accountsMode"')
  const { send, replies, el } = simulate(html)
  await send({ type: "ob-ready" })
  expect(replies.at(-1)).toMatchObject({
    capabilities: expect.arrayContaining([
      "accounts.list",
      "accounts.requestSwitch",
    ]),
  })
  await send({
    type: "ob-accounts-request",
    id: "acc-1",
    request: { op: "list", provider: "codex" },
  })
  const listReply = replies.at(-1) as {
    ok: boolean
    value: { accounts: Array<{ accountId: string; provider: string }> }
  }
  expect(listReply.ok).toBe(true)
  expect(listReply.value.accounts.length).toBeGreaterThanOrEqual(1)
  const targetId = listReply.value.accounts[0]!.accountId

  // Deny mode refuses switch
  el("accountsMode").value = "deny"
  await send({
    type: "ob-accounts-request",
    id: "acc-2",
    request: { op: "switch", provider: "codex", accountId: targetId },
  })
  expect(replies.at(-1)).toMatchObject({
    ok: true,
    value: { status: "denied" },
  })

  // Allow mode approves switch
  el("accountsMode").value = "allow"
  await send({
    type: "ob-accounts-request",
    id: "acc-3",
    request: { op: "switch", provider: "codex", accountId: targetId },
  })
  expect(replies.at(-1)).toMatchObject({
    ok: true,
    value: { status: "completed" },
  })
})
