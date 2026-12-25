import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PageTarget } from "./cdp"
import {
  capText,
  closeTab,
  devOrigin,
  dialogExitCode,
  dialogPlan,
  dialogRequest,
  EVAL_TIMEOUT_MAX_MS,
  EVAL_TIMEOUT_MS,
  evalRequest,
  flagsFrom,
  matchTab,
  newTab,
  newTabSchemeError,
  nextActiveAfterClose,
  normalizeNewTabTarget,
  normalizeTarget,
  orderedTabs,
  parseConsoleScope,
  parseSince,
  recoveryAdvice,
  redactTabUrl,
  STATE_SCRIPT,
  schemeError,
  shapeIdbEntry,
  shapeState,
  storageRequest,
  tabArgError,
  tabsLine,
  USAGE,
  verbFrom,
  withHeal,
} from "./chrome"

test("Chrome and page commands refuse a retry or an in-flight result on sign-in", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-login-heal-"))
  const before = process.env.HOME
  try {
    process.env.HOME = home
    mkdirSync(join(home, ".open-bot/vnc"), { recursive: true })
    for (const session of ["retry", "result"]) {
      let calls = 0
      const command = () =>
        withHeal(session, async () => {
          calls++
          writeFileSync(join(home, ".open-bot/vnc", `${session}.login`), "")
          if (session === "retry") throw new Error("fetch failed")
          return "private"
        })
      await expect(command()).rejects.toThrow("user has this screen")
      await expect(command()).rejects.toThrow("user has this screen")
      expect(calls).toBe(1)
    }
  } finally {
    if (before === undefined) delete process.env.HOME
    else process.env.HOME = before
    rmSync(home, { recursive: true, force: true })
  }
})

test("navigate target adds the scheme to a bare domain", () => {
  expect(normalizeTarget("example.com")).toBe("https://example.com")
  expect(normalizeTarget("example.com/path?q=1")).toBe(
    "https://example.com/path?q=1",
  )
  expect(normalizeTarget("  https://example.test/  ")).toBe(
    "https://example.test/",
  )
  expect(normalizeTarget("http://localhost:4096/x")).toBe(
    "http://localhost:4096/x",
  )
})

test("navigate target rejects junk and empties", () => {
  expect(normalizeTarget("")).toBeNull()
  expect(normalizeTarget("   ")).toBeNull()
  expect(normalizeTarget("not a domain")).toBeNull()
  expect(normalizeTarget("javascript:alert(1)")).toBeNull()
})

test("navigate target passes file urls through", () => {
  expect(normalizeTarget("file:///tmp/x.html")).toBe("file:///tmp/x.html")
  expect(normalizeTarget("  FILE:///home/agent/page.html  ")).toBe(
    "FILE:///home/agent/page.html",
  )
})

test("scheme error explains unsupported schemes and passes known ones", () => {
  expect(schemeError("ftp://example.test/x")).toContain("ftp")
  expect(schemeError("ssh://example.test")).toContain("http(s):// or file://")
  expect(schemeError("javascript:alert(1)")).toContain("javascript")
  expect(schemeError("https://example.test/")).toBeNull()
  expect(schemeError("file:///tmp/x.html")).toBeNull()
  expect(schemeError("example.com")).toBeNull()
  expect(schemeError("")).toBeNull()
  // navigate keeps its scheme set; the in-page schemes point at tab new.
  expect(schemeError("data:text/html,<b>x</b>")).toContain("tab new")
  expect(schemeError("about:blank")).toContain("tab new")
})

test("tab new takes data: and about: pages and refuses the rest by name (#302)", () => {
  expect(normalizeNewTabTarget("data:text/html,<title>t</title><input>")).toBe(
    "data:text/html,<title>t</title><input>",
  )
  expect(normalizeNewTabTarget("about:blank")).toBe("about:blank")
  expect(normalizeNewTabTarget("  DATA:text/plain,hi  ")).toBe(
    "DATA:text/plain,hi",
  )
  expect(normalizeNewTabTarget("")).toBe("about:blank")
  expect(normalizeNewTabTarget("https://a.test/x")).toBe("https://a.test/x")
  expect(normalizeNewTabTarget("file:///tmp/x.html")).toBe("file:///tmp/x.html")
  expect(normalizeNewTabTarget("example.com/p")).toBe("https://example.com/p")
  expect(normalizeNewTabTarget("javascript:alert(1)")).toBeNull()
  expect(normalizeNewTabTarget("not a domain")).toBeNull()
  expect(newTabSchemeError("javascript:alert(1)")).toContain(
    "unsupported URL scheme 'javascript:'",
  )
  expect(newTabSchemeError("javascript:alert(1)")).toContain("data:")
  expect(newTabSchemeError("vbscript:x")).toContain("vbscript")
  expect(newTabSchemeError("data:text/html,x")).toBeNull()
  expect(newTabSchemeError("about:blank")).toBeNull()
  expect(newTabSchemeError("https://a.test/")).toBeNull()
  expect(newTabSchemeError("not a domain")).toBeNull()
})

test("verbs parse positional and --url forms", () => {
  expect(verbFrom(["navigate", "https://a.test/"])).toEqual({
    verb: "navigate",
    url: "https://a.test/",
  })
  expect(verbFrom(["navigate", "--url", "https://b.test/"])).toEqual({
    verb: "navigate",
    url: "https://b.test/",
  })
  expect(verbFrom(["navigate", "--url=https://c.test/"])).toEqual({
    verb: "navigate",
    url: "https://c.test/",
  })
  expect(verbFrom(["newtab", "https://d.test/"])).toEqual({
    verb: "newtab",
    url: "https://d.test/",
  })
  expect(verbFrom(["newtab"])).toEqual({ verb: "newtab", url: "" })
  expect(verbFrom(["switch", "2"])).toEqual({ verb: "switch", arg: "2" })
  expect(verbFrom(["closetab", "example.test"])).toEqual({
    verb: "closetab",
    arg: "example.test",
  })
  expect(verbFrom(["closetab"])).toEqual({ verb: "closetab", arg: "" })
  // viewport passes through untouched: it parses its own argv tail.
  expect(verbFrom(["viewport", "mobile"])).toEqual({ verb: "viewport" })
  expect(verbFrom(["url"])).toEqual({ verb: "url" })
  expect(verbFrom(["back"])).toEqual({ verb: "back" })
  expect(verbFrom(["forward"])).toEqual({ verb: "forward" })
  expect(verbFrom(["reload"])).toEqual({ verb: "reload" })
  expect(verbFrom([])).toEqual({ verb: "" })
  expect(verbFrom(["browse"])).toEqual({ verb: "browse" })
})

test("tab namespace maps onto the flat tab verbs", () => {
  expect(verbFrom(["tab"])).toEqual({ verb: "tabs" })
  expect(verbFrom(["tab", "list"])).toEqual({ verb: "tabs" })
  expect(verbFrom(["tab", "new", "https://a.test/"])).toEqual({
    verb: "newtab",
    url: "https://a.test/",
  })
  expect(verbFrom(["tab", "new"])).toEqual({ verb: "newtab", url: "" })
  expect(verbFrom(["tab", "open", "--url", "https://b.test/"])).toEqual({
    verb: "newtab",
    url: "https://b.test/",
  })
  expect(verbFrom(["tab", "close"])).toEqual({ verb: "closetab", arg: "" })
  expect(verbFrom(["tab", "close", "2"])).toEqual({
    verb: "closetab",
    arg: "2",
  })
  expect(verbFrom(["tab", "switch", "3"])).toEqual({ verb: "switch", arg: "3" })
  expect(verbFrom(["tab", "select", "docs"])).toEqual({
    verb: "switch",
    arg: "docs",
  })
  expect(verbFrom(["tab", "bogus"])).toEqual({ verb: "tab" })
  // `--last` is a flag, never the tab argument.
  expect(verbFrom(["tab", "close", "--last"])).toEqual({
    verb: "closetab",
    arg: "",
  })
  expect(verbFrom(["tab", "close", "2", "--last"])).toEqual({
    verb: "closetab",
    arg: "2",
  })
  expect(verbFrom(["closetab", "--last"])).toEqual({
    verb: "closetab",
    arg: "",
  })
  expect(verbFrom(["dialog", "stay"])).toEqual({ verb: "dialog" })
  expect(verbFrom(["dialog", "leave", "--text", "ok"])).toEqual({
    verb: "dialog",
  })
})

test("page state shapes to a flat json line", () => {
  expect(
    shapeState({ url: "https://a.test/", title: "A", heading: "H", text: "x" }),
  ).toEqual({ url: "https://a.test/", title: "A", heading: "H", text: "x" })
  expect(shapeState(null)).toEqual({
    url: "",
    title: "",
    heading: "",
    text: "",
  })
  expect(shapeState({ url: 5 })).toEqual({
    url: "5",
    title: "",
    heading: "",
    text: "",
  })
})

test("state script reports the first rendered h1, not a hidden one (#136)", () => {
  const el = (text: string, visible: boolean) => ({
    textContent: text,
    checkVisibility: () => visible,
    getClientRects: () => (visible ? [{}] : []),
  })
  const run = new Function(
    "document",
    "location",
    `return ${STATE_SCRIPT}`,
  ) as (doc: unknown, loc: unknown) => { heading: string }
  const doc = (h1s: ReturnType<typeof el>[]) => ({
    title: "T",
    body: { innerText: "body" },
    querySelector: (s: string) => (s === "h1" ? (h1s[0] ?? null) : null),
    querySelectorAll: (s: string) => (s === "h1" ? h1s : []),
  })
  expect(
    run(doc([el("Hidden route", false), el("Active route", true)]), {
      href: "https://x.test/",
    }).heading,
  ).toBe("Active route")
  expect(
    run(doc([el("Hidden only", false)]), { href: "https://x.test/" }).heading,
  ).toBe("")
})

test("usage names every verb", () => {
  for (const verb of [
    "navigate",
    "tab",
    "newtab",
    "tabs",
    "switch",
    "closetab",
    "url",
    "back",
    "forward",
    "reload",
    "console",
    "network",
    "metrics",
    "dom",
    "eval",
    "cache",
    "viewport",
    "dialog",
  ]) {
    expect(USAGE).toContain(verb)
  }
  // The new contracts are named where the agent reads them.
  expect(USAGE).toContain("dialog stay|leave [--text TEXT]")
  expect(USAGE).toContain("close [N] [--last]")
  expect(USAGE).toContain("--all | --since ISO|+5m] [--origin URL]")
})

test("capText truncates with a marker flag only when needed", () => {
  expect(capText("hello", 10)).toEqual({ text: "hello" })
  expect(capText("hello world", 5)).toEqual({ text: "hello", truncated: true })
  expect(capText("abc", 3).truncated).toBeUndefined()
})

test("devOrigin reduces urls and bare domains to scheme+host origins", () => {
  expect(devOrigin("https://app.test/a/b?x=1")).toBe("https://app.test")
  expect(devOrigin("http://127.0.0.1:8124/page.html")).toBe(
    "http://127.0.0.1:8124",
  )
  expect(devOrigin("example.test")).toBe("https://example.test")
  expect(devOrigin("  Example.Test/path  ")).toBe("https://example.test")
  // Only http(s) origins are usable for per-origin clears; file:/about:
  // report the literal origin "null".
  expect(devOrigin("file:///tmp/x.html")).toBeNull()
  expect(devOrigin("not a domain")).toBeNull()
  expect(devOrigin("")).toBeNull()
})

test("devtools flags parse values, bare flags and positionals", () => {
  // The verb itself arrives as the first positional; main strips it before
  // the network index is read.
  expect(flagsFrom(["console", "--level", "error"])).toEqual({
    positional: ["console"],
    flags: { level: "error" },
  })
  expect(flagsFrom(["network", "3", "--body"])).toEqual({
    positional: ["network", "3"],
    flags: { body: true },
  })
  expect(flagsFrom(["network", "--filter=api", "--limit", "5"])).toEqual({
    positional: ["network"],
    flags: { filter: "api", limit: "5" },
  })
  expect(flagsFrom(["console", "--clear"])).toEqual({
    positional: ["console"],
    flags: { clear: true },
  })
  // A flag consuming the next token must not swallow a later positional.
  expect(flagsFrom(["network", "--limit", "5", "2"])).toEqual({
    positional: ["network", "2"],
    flags: { limit: "5" },
  })
})

test("eval request separates --raw from the expression in both positions", () => {
  expect(evalRequest(["({mode:1})"], {})).toEqual({
    expression: "({mode:1})",
    raw: false,
    timeoutMs: EVAL_TIMEOUT_MS,
  })
  // Trailing --raw parses as a bare flag.
  const trailing = flagsFrom(["eval", "({mode:1})", "--raw"])
  expect(evalRequest(trailing.positional.slice(1), trailing.flags)).toEqual({
    expression: "({mode:1})",
    raw: true,
    timeoutMs: EVAL_TIMEOUT_MS,
  })
  // Leading --raw eats the first expression token as its "value" in the
  // generic parser; evalRequest hands it back.
  const leading = flagsFrom(["eval", "--raw", "document.title"])
  expect(evalRequest(leading.positional.slice(1), leading.flags)).toEqual({
    expression: "document.title",
    raw: true,
    timeoutMs: EVAL_TIMEOUT_MS,
  })
})

test("eval request parses a bounded --timeout in seconds (#107/#112)", () => {
  const leading = flagsFrom(["eval", "--timeout", "90", "work()"])
  expect(evalRequest(leading.positional.slice(1), leading.flags)).toEqual({
    expression: "work()",
    raw: false,
    timeoutMs: 90_000,
  })
  const trailing = flagsFrom(["eval", "work()", "--timeout=5"])
  expect(
    evalRequest(trailing.positional.slice(1), trailing.flags).timeoutMs,
  ).toBe(5_000)
  // Past the documented ceiling clamps instead of hanging the CLI.
  const over = flagsFrom(["eval", "--timeout", "9999", "work()"])
  expect(evalRequest(over.positional.slice(1), over.flags).timeoutMs).toBe(
    EVAL_TIMEOUT_MAX_MS,
  )
  expect(() => evalRequest(["work()"], { timeout: "soon" })).toThrow(
    "--timeout",
  )
  expect(() => evalRequest(["work()"], { timeout: "0" })).toThrow("--timeout")
})

test("storage request parses a read-only idb export (#109)", () => {
  expect(storageRequest(["idb", "http://127.0.0.1:4702/game"], {})).toEqual({
    origin: "http://127.0.0.1:4702",
    database: "",
    store: "",
    limit: 50,
  })
  expect(
    storageRequest(["idb", "https://x.test", "saves", "slots"], {
      limit: "9999",
    }),
  ).toEqual({
    origin: "https://x.test",
    database: "saves",
    store: "slots",
    limit: 500,
  })
  expect(() => storageRequest(["idb"], {})).toThrow("origin")
  expect(() => storageRequest(["idb", "file:///etc"], {})).toThrow("origin")
  expect(() => storageRequest(["local", "https://x.test"], {})).toThrow(
    "usage:",
  )
})

test("idb entries shape to bounded provenance rows (#109)", () => {
  const row = shapeIdbEntry({
    key: { type: "string", value: "slot1" },
    primaryKey: { type: "string", value: "slot1" },
    value: { type: "object", value: { hp: 10 } },
  })
  expect(row.key).toBe("slot1")
  expect(row.value).toEqual({ hp: 10 })
  expect(row.valueBytes).toBe(JSON.stringify({ hp: 10 }).length)
  expect(row.valueSha256).toMatch(/^[0-9a-f]{64}$/)
  // An unserializable remote object keeps its description, never invents data.
  const opaque = shapeIdbEntry({
    key: { type: "number", value: 3 },
    value: { type: "object", className: "Blob", description: "Blob" },
  })
  expect(opaque.value).toBeUndefined()
  expect(opaque.note).toContain("Blob")
})

test("an eval timeout never gets navigate-and-replay advice (#107/#112)", () => {
  const evalTimeout =
    "eval timed out after 30s — the expression may still be running"
  expect(recoveryAdvice(evalTimeout)).toBe(evalTimeout)
  expect(recoveryAdvice(evalTimeout)).not.toContain("navigate URL")
  // A timeout on another verb is not crash proof either: a beforeunload
  // confirmation or a lost acknowledgement can block the same observation.
  expect(recoveryAdvice("cdp call timed out: Page.navigate")).toContain(
    "Outcome is unverified",
  )
  expect(recoveryAdvice("cdp call timed out: Page.navigate")).not.toContain(
    "navigate URL",
  )
  expect(recoveryAdvice("no element 3 on this page")).toBe(
    "no element 3 on this page",
  )
})

const tabTargets: PageTarget[] = [
  {
    id: "t1",
    url: "https://a.test/",
    title: "First",
    webSocketDebuggerUrl: "ws://a",
  },
  {
    id: "t2",
    url: "https://b.test/docs",
    title: "Docs",
    webSocketDebuggerUrl: "ws://b",
  },
  { id: "t3", url: "about:blank", title: "", webSocketDebuggerUrl: "ws://c" },
]

test("switch and closetab match by 1-based index or url/text substring", () => {
  expect(matchTab(tabTargets, "2")?.id).toBe("t2")
  expect(matchTab(tabTargets, "9")).toBeNull()
  expect(matchTab(tabTargets, "b.test")?.id).toBe("t2")
  expect(matchTab(tabTargets, "docs")?.id).toBe("t2")
  expect(matchTab(tabTargets, "DOCS")?.id).toBe("t2")
  expect(matchTab(tabTargets, "nope")).toBeNull()
  expect(matchTab(tabTargets, "")).toBeNull()
})

test("positional numbers are oldest-first so a new tab cannot steal them (#215)", () => {
  // /json/list is newest-first; the tab namespace reverses it. With the new
  // tab active at the front, `tab close 1` still resolves the agent's first
  // tab — the id remains the durable handle.
  const newestFirst = [tabTargets[2], tabTargets[1], tabTargets[0]]
  const ordered = orderedTabs(newestFirst)
  expect(ordered.map((target) => target.id)).toEqual(["t1", "t2", "t3"])
  expect(matchTab(ordered, "1")?.id).toBe("t1")
  expect(matchTab(orderedTabs([tabTargets[0]]), "1")?.id).toBe("t1")
})

test("switch and closetab prefer the stable tab id from tab list", () => {
  // The id survives tabs opening/closing around it; the numeric order does
  // not, so `tab list` prints it and the verbs accept it.
  expect(matchTab(tabTargets, "t2")?.id).toBe("t2")
  expect(matchTab(tabTargets, "T2")?.id).toBe("t2")
  expect(matchTab(tabTargets, "t9")).toBeNull()
})

test("tab list rows carry the stable id beside the 1-based index", async () => {
  const real = globalThis.fetch
  globalThis.fetch = (async () =>
    Response.json([
      {
        type: "page",
        id: "t1",
        url: "https://a.test/",
        title: "First",
        webSocketDebuggerUrl: "ws://a",
      },
      {
        type: "page",
        id: "t2",
        url: "https://b.test/",
        title: "Second",
        webSocketDebuggerUrl: "ws://b",
      },
    ])) as unknown as typeof fetch
  try {
    const line = await tabsLine(9222, undefined)
    // /json/list is newest-first; the listing numbers oldest-first (#215),
    // so t2 (created first) is index 1 and the active t1 appends.
    expect(line.tabs[0]).toMatchObject({
      index: 1,
      id: "t2",
      active: false,
    })
    expect(line.tabs[1]).toMatchObject({ index: 2, id: "t1", active: true })
  } finally {
    globalThis.fetch = real
  }
})

test("tab list redacts query and fragment by default, --full opts in (#155)", async () => {
  const real = globalThis.fetch
  globalThis.fetch = (async () =>
    Response.json([
      {
        type: "page",
        id: "t1",
        url: "https://fixture.test/work",
        title: "Fixture",
        webSocketDebuggerUrl: "ws://a",
      },
      {
        type: "page",
        id: "t2",
        url: "https://accounts.test/signin?state=opaque-token&next=%2Fhome#frag",
        title: "Sign in",
        webSocketDebuggerUrl: "ws://b",
      },
    ])) as unknown as typeof fetch
  try {
    const line = await tabsLine(9222, undefined)
    expect(line.tabs[0]).toMatchObject({
      index: 1,
      id: "t2",
      url: "https://accounts.test/signin",
      active: false,
    })
    expect(JSON.stringify(line)).not.toContain("opaque-token")
    const full = await tabsLine(9222, undefined, { full: true })
    expect(full.tabs[0]?.url).toContain("state=opaque-token")
  } finally {
    globalThis.fetch = real
  }
})

test("redactTabUrl keeps origin and path, drops query and fragment (#155)", () => {
  expect(redactTabUrl("https://a.test/p?q=1#h")).toBe("https://a.test/p")
  expect(redactTabUrl("https://a.test/")).toBe("https://a.test/")
  expect(redactTabUrl("about:blank")).toBe("about:blank")
  expect(redactTabUrl("chrome://extensions/?id=x")).toBe("chrome://extensions/")
  expect(redactTabUrl("not a url?x=1")).toBe("not a url")
})

test("a numeric tab miss names the recovery instead of a bare no-match", () => {
  expect(tabArgError("9")).toContain("tab 9 no longer exists")
  expect(tabArgError("9")).toContain("tab list")
  expect(tabArgError(" 3 ")).toContain("tab 3 no longer exists")
  expect(tabArgError("nope")).toBe("no tab matches nope")
})

const singleTab = (id = "t1", url = "https://a.test/") => [
  {
    type: "page",
    id,
    url,
    title: "First",
    webSocketDebuggerUrl: "ws://a",
  },
]

// /json/list for one tab whose close may or may not take the browser with
// it; `closes` counts the /json/close hits.
function closeFixture(targets: unknown[], onClose: () => Response) {
  const real = globalThis.fetch
  let closes = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith("/json/list")) {
      // Chromium exits with its last tab: once a close went out, the
      // listing that verifies it is unreachable.
      if (closes > 0 && targets.length <= 1)
        throw new Error("Unable to connect")
      return Response.json(targets)
    }
    if (url.includes("/json/close/")) {
      closes += 1
      return onClose()
    }
    throw new Error(`unexpected ${url}`)
  }) as unknown as typeof fetch
  return {
    closes: () => closes,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

test("a bare close of the last tab is a typed refusal and closes nothing (#302)", async () => {
  const fixture = closeFixture(singleTab(), () => new Response("nope"))
  try {
    const state = await closeTab(9222, undefined, "")
    expect(fixture.closes()).toBe(0)
    expect(state).toMatchObject({
      url: "https://a.test/",
      title: "First",
      refused: true,
      code: "last_tab",
      dispatch: "not_sent",
      tabs: 1,
      nextAction: "tab close --last",
    })
    expect(state.browserClosed).toBeUndefined()
    // The indexed form of the same close is guarded the same way.
    const indexed = await closeTab(9222, undefined, "1")
    expect(fixture.closes()).toBe(0)
    expect(indexed).toMatchObject({ refused: true, code: "last_tab" })
  } finally {
    fixture.restore()
  }
})

test("an unreadable target list never authorizes a close, --last or not", async () => {
  const real = globalThis.fetch
  let closes = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/json/close/")) closes += 1
    throw new Error("fetch failed")
  }) as unknown as typeof fetch
  try {
    await expect(closeTab(9222, undefined, "")).rejects.toThrow("fetch failed")
    await expect(
      closeTab(9222, undefined, "1", { last: true }),
    ).rejects.toThrow("fetch failed")
    expect(closes).toBe(0)
  } finally {
    globalThis.fetch = real
  }
})

test("tab close --last closes the last tab and reports browserClosed", async () => {
  const fixture = closeFixture(singleTab(), () => {
    throw new Error("Unable to connect")
  })
  try {
    const state = await closeTab(9222, undefined, "", { last: true })
    expect(fixture.closes()).toBe(1)
    expect(state.browserClosed).toBe(true)
    expect(state.url).toBe("")
    expect((state as Record<string, unknown>).refused).toBeUndefined()
  } finally {
    fixture.restore()
  }
})

test("an indexed close of a non-last tab is unchanged", async () => {
  const two = [
    ...singleTab("t2", "https://b.test/"),
    ...singleTab("t1", "https://a.test/?q=SYNTHETIC#f"),
  ]
  const fixture = closeFixture(two, () => new Response("nope", { status: 500 }))
  try {
    // The listing keeps showing both tabs, so the close did not land.
    await expect(closeTab(9222, undefined, "1")).rejects.toThrow(
      "tab did not close",
    )
    expect(fixture.closes()).toBe(1)
  } finally {
    fixture.restore()
  }
})

test("closing a tab keeps the previously active survivor active (#24)", () => {
  const targets = [
    {
      id: "t1",
      url: "https://a.test/",
      title: "A",
      webSocketDebuggerUrl: "ws://a",
    },
    {
      id: "t2",
      url: "https://b.test/",
      title: "B",
      webSocketDebuggerUrl: "ws://b",
    },
    {
      id: "t3",
      url: "https://c.test/",
      title: "C",
      webSocketDebuggerUrl: "ws://c",
    },
  ]
  // Closing inactive t3 must not steal focus from active t2 to t1.
  expect(nextActiveAfterClose(targets.slice(0, 2), "t2")?.id).toBe("t2")
  // Closing the active tab falls back to the first real survivor.
  expect(nextActiveAfterClose([targets[0], targets[2]], "t2")?.id).toBe("t1")
  expect(nextActiveAfterClose([], "t2")).toBeNull()
})

test("eval gets a documented longer budget than ordinary CDP calls (#67)", () => {
  expect(EVAL_TIMEOUT_MS).toBe(30_000)
})

test("eval timeout flag is bounded and defaults to the eval ceiling (#107)", async () => {
  const { parseEvalTimeoutMs, EVAL_TIMEOUT_MS } = await import("./chrome")
  expect(parseEvalTimeoutMs({})).toBe(EVAL_TIMEOUT_MS)
  expect(parseEvalTimeoutMs({ timeout: "45" })).toBe(45_000)
  expect(parseEvalTimeoutMs({ timeout: "9999" })).toBe(180_000)
  expect(parseEvalTimeoutMs({ timeout: "0" })).toBe(1_000)
  expect(parseEvalTimeoutMs({ timeout: "junk" })).toBe(EVAL_TIMEOUT_MS)
})

// ---- #293 console scope ----

test("--since parses relative spans and absolute times, and refuses the rest", () => {
  const now = Date.parse("2026-12-08T15:30:00Z")
  expect(parseSince("+5m", now)).toBe(now - 5 * 60_000)
  expect(parseSince("+90s", now)).toBe(now - 90_000)
  expect(parseSince("+2h", now)).toBe(now - 2 * 3_600_000)
  expect(parseSince("+3d", now)).toBe(now - 3 * 86_400_000)
  expect(parseSince("2026-12-08T10:00:00Z", now)).toBe(
    Date.parse("2026-12-08T10:00:00Z"),
  )
  expect(parseSince("2026-12-08T10:00:00-05:00", now)).toBe(
    Date.parse("2026-12-08T15:00:00Z"),
  )
  // A zone-less date-time is UTC on this desktop, never the host's local
  // zone: the answer must not depend on where the CLI runs.
  expect(parseSince("2026-12-08T10:00:00", now)).toBe(
    Date.parse("2026-12-08T10:00:00Z"),
  )
  expect(parseSince("2026-12-08", now)).toBe(Date.parse("2026-12-08T00:00:00Z"))
  expect(() => parseSince("soon", now)).toThrow("--since")
  expect(() => parseSince("+5", now)).toThrow("--since")
  expect(() => parseSince("+5w", now)).toThrow("--since")
  expect(() => parseSince("2026-13-40", now)).toThrow("--since")
})

test("console scope defaults to the current document; --all, --since and --origin refine it", () => {
  const now = Date.parse("2026-12-08T15:30:00Z")
  expect(parseConsoleScope({}, now)).toEqual({ scope: "document" })
  const { flags } = flagsFrom(["console", "--all"])
  expect(parseConsoleScope(flags, now)).toEqual({ scope: "all" })
  const since = flagsFrom(["console", "--since", "+5m"]).flags
  expect(parseConsoleScope(since, now)).toEqual({
    scope: "since",
    since: now - 5 * 60_000,
  })
  const { flags: iso } = flagsFrom([
    "console",
    "--since=2026-12-08T15:00:00Z",
    "--level",
    "error",
  ])
  expect(parseConsoleScope(iso, now)).toEqual({
    scope: "since",
    since: Date.parse("2026-12-08T15:00:00Z"),
  })
  const origin = flagsFrom(["console", "--origin", "127.0.0.1:33753"]).flags
  expect(parseConsoleScope(origin, now)).toEqual({
    scope: "document",
    origin: "http://127.0.0.1:33753",
  })
  const both = flagsFrom([
    "console",
    "--all",
    "--origin=https://a.test/path",
    "--since",
    "+1h",
  ]).flags
  expect(parseConsoleScope(both, now)).toEqual({
    scope: "since",
    since: now - 3_600_000,
    origin: "https://a.test",
  })
  expect(() =>
    parseConsoleScope(
      flagsFrom(["console", "--origin", "not a url"]).flags,
      now,
    ),
  ).toThrow("--origin")
  expect(() =>
    parseConsoleScope(
      flagsFrom(["console", "--origin", "file:///tmp/x"]).flags,
      now,
    ),
  ).toThrow("--origin")
  expect(() =>
    parseConsoleScope(flagsFrom(["console", "--since", "soon"]).flags, now),
  ).toThrow("--since")
})

// ---- #282 dialog ----

test("dialog request takes stay or leave and --text only as a string", () => {
  const parse = (argv: string[]) => {
    const { positional, flags } = flagsFrom(argv)
    return dialogRequest(positional.slice(1), flags)
  }
  expect(parse(["dialog", "stay"])).toEqual({ action: "stay" })
  expect(parse(["dialog", "leave"])).toEqual({ action: "leave" })
  expect(parse(["dialog", "leave", "--text", "the answer"])).toEqual({
    action: "leave",
    text: "the answer",
  })
  expect(parse(["dialog", "stay", "--text=ignored"])).toEqual({
    action: "stay",
    text: "ignored",
  })
  expect(() => parse(["dialog"])).toThrow("usage: dialog stay | leave")
  expect(() => parse(["dialog", "accept"])).toThrow(
    "usage: dialog stay | leave",
  )
  expect(() => parse(["dialog", "leave", "now"])).toThrow("usage: dialog")
})

test("dialog plan maps the answer onto the dialog type", () => {
  expect(dialogPlan({ action: "stay" }, "beforeunload")).toEqual({
    params: { accept: false },
  })
  expect(dialogPlan({ action: "stay", text: "x" }, "prompt")).toEqual({
    params: { accept: false },
  })
  expect(dialogPlan({ action: "leave" }, "beforeunload")).toEqual({
    params: { accept: true },
  })
  expect(dialogPlan({ action: "leave" }, "confirm")).toEqual({
    params: { accept: true },
  })
  expect(dialogPlan({ action: "leave" }, "alert")).toEqual({
    params: { accept: true },
  })
  expect(dialogPlan({ action: "leave", text: "" }, "prompt")).toEqual({
    params: { accept: true, promptText: "" },
  })
  // --text only ever reaches a prompt.
  expect(dialogPlan({ action: "leave", text: "x" }, "confirm")).toEqual({
    params: { accept: true },
  })
  expect(dialogPlan({ action: "leave" }, "prompt")).toMatchObject({
    code: "prompt_text_required",
  })
  expect(dialogPlan({ action: "stay" }, "alert")).toMatchObject({
    code: "alert_only_leave",
  })
  // An unclassified dialog is cancelled, never accepted.
  expect(dialogPlan({ action: "stay" }, "unknown")).toEqual({
    params: { accept: false },
  })
  expect(dialogPlan({ action: "leave", text: "x" }, "unknown")).toMatchObject({
    code: "dialog_type_unknown",
  })
})

test("dialog exit codes follow the receipt, not the navigation outcome", () => {
  const base = {
    url: "",
    title: "",
    action: "stay" as const,
    dialog: null,
  }
  const navigation = {
    outcome: "ready" as const,
    dispatch: "acknowledged" as const,
    targetId: "t",
    browserEpoch: "e",
    elapsedMs: 1,
    nextAction: "none" as const,
  }
  expect(dialogExitCode({ ...base, state: "closed", navigation })).toBe(0)
  // A closed dialog whose released navigation is still loading is still a
  // confirmed close.
  expect(
    dialogExitCode({
      ...base,
      state: "closed",
      navigation: { ...navigation, outcome: "loading", nextAction: "wait" },
    }),
  ).toBe(0)
  expect(dialogExitCode({ ...base, state: "open", navigation })).toBe(2)
  expect(dialogExitCode({ ...base, state: "unknown", navigation })).toBe(2)
  expect(
    dialogExitCode({
      ...base,
      state: "open",
      refused: true,
      code: "no_dialog",
      navigation: { ...navigation, dispatch: "not_sent" },
    }),
  ).toBe(1)
})

test("a refused tab new prints a typed receipt and creates no target (#302)", async () => {
  const real = globalThis.fetch
  let created = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/json/new")) created += 1
    throw new Error(`unexpected ${String(input)}`)
  }) as unknown as typeof fetch
  try {
    const state = await newTab(
      9222,
      undefined,
      "javascript:alert(document.cookie)",
    )
    expect(created).toBe(0)
    expect(state).toMatchObject({
      url: "",
      via: "new-tab",
      navigation: {
        outcome: "failed",
        dispatch: "not_sent",
        code: "unsupported_url_scheme",
        nextAction: "none",
      },
    })
    expect((state.navigation as { detail?: string }).detail).toContain(
      "'javascript:'",
    )
    await expect(newTab(9222, undefined, "not a domain")).rejects.toThrow(
      "usage:",
    )
    expect(created).toBe(0)
  } finally {
    globalThis.fetch = real
  }
})
