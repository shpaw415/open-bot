import { expect, test } from "bun:test"
import {
  normalize,
  OBNAV_FP_FN,
  OBNAV_SELECTOR,
  obnavFindExpr,
  PROBE,
  targetedProbe,
} from "./cdp"
import {
  parsePageAction,
  parseReadFlags,
  parseTypeSecretArgs,
  parseUploadArgs,
  readSecretInput,
  secretOriginError,
  shapeView,
} from "./page"
import { readExpression } from "./page-state"

test("ordinary type distinguishes empty text from absent argv (#176)", () => {
  for (const text of ["", "  ", "é🙂", "--literal"])
    expect(parsePageAction("type", ["n3", text])).toEqual({
      kind: "type",
      targetId: "n3",
      text,
    })
  expect(() => parsePageAction("type", ["n3"])).toThrow("usage:")
  expect(() => parsePageAction("type", ["n3", "", "extra"])).toThrow("usage:")
  expect(() => parsePageAction("click", ["n3", "extra"])).toThrow("usage:")
})

const probe = {
  url: "https://example.test/",
  title: "Example",
  text: "hello",
  canScrollDown: true,
  canScrollUp: false,
  elementsTruncated: true,
  elements: [
    {
      targetId: "n7",
      role: "button",
      label: "Go",
      value: "",
      editable: false,
      actionable: true,
    },
  ],
}

test("read shapes probe plus viewport into one json line", () => {
  const view = shapeView(probe, {
    width: 1920,
    height: 1200,
    scrollY: 2400,
    scrollHeight: 9000,
  })
  expect(view.url).toBe("https://example.test/")
  expect(view.text).toBe("hello")
  expect(view.viewport).toEqual({ width: 1920, height: 1200 })
  expect(view.scrollY).toBe(2400)
  expect(view.canScrollDown).toBe(true)
  expect(view.elementsTruncated).toBe(true)
  expect(view.elements[0]).toEqual({
    id: "n7",
    role: "button",
    label: "Go",
    value: "",
    editable: false,
    sensitive: false,
    options: undefined,
  })
  expect(JSON.parse(JSON.stringify(view))).toEqual(view)
})

test("a raw page-world probe keeps ids and scroll flags after normalize", () => {
  const raw = {
    url: "https://fr.wikipedia.org/wiki/Raspberry_Pi_5",
    title: "Raspberry Pi 5",
    text: "specs",
    can_scroll_down: true,
    can_scroll_up: false,
    elements_truncated: false,
    elements: [
      {
        target_id: "n3",
        role: "input",
        label: "Rechercher sur Wikipédia",
        value: "",
        editable: true,
        actionable: true,
      },
    ],
  }
  const view = shapeView(normalize(raw), {
    width: 1911,
    height: 1074,
    scrollY: 0,
    scrollHeight: 1074,
  })
  expect(view.elements[0]?.id).toBe("n3")
  expect(view.canScrollDown).toBe(true)
  expect(JSON.stringify(view)).toContain('"id":"n3"')
})

test("read view carries the mask, never the password value (#123)", () => {
  const view = shapeView(
    normalize({
      elements: [
        {
          target_id: "n9",
          role: "input",
          label: "Password",
          value: "autofilled-secret",
          editable: true,
          sensitive: true,
        },
      ],
    }),
    { width: 800, height: 600, scrollY: 0, scrollHeight: 600 },
  )
  expect(JSON.stringify(view)).not.toContain("autofilled-secret")
  expect(view.elements[0]?.value).toBe("••••••••")
  expect(view.elements[0]?.sensitive).toBe(true)
})

test("read flags stay explicit and bounded (#268)", () => {
  // No flags = the ordinary whole-page read.
  expect(parseReadFlags([])).toEqual({ selector: null, name: null })
  expect(parseReadFlags(["--selector", "input[type=checkbox]"])).toEqual({
    selector: "input[type=checkbox]",
    name: null,
  })
  expect(parseReadFlags(["--name=Export"])).toEqual({
    selector: null,
    name: "Export",
  })
  expect(
    parseReadFlags(["--selector", "button", "--name", "Download"]),
  ).toEqual({ selector: "button", name: "Download" })
  expect(() => parseReadFlags(["--selector"])).toThrow("usage:")
  expect(() => parseReadFlags(["--name"])).toThrow("usage:")
  expect(() => parseReadFlags(["--selector", ""])).toThrow(
    "needs a CSS selector",
  )
  expect(() => parseReadFlags(["--name", ""])).toThrow("needs text to match")
  expect(() => parseReadFlags(["--selector", "x".repeat(201)])).toThrow(
    "too long",
  )
  expect(() => parseReadFlags(["--bogus"])).toThrow("usage:")
})

// A probe is parsed and run the way `readExpression` sends it to the page —
// in expression position — never through `new Function(probe)`, a statement
// context where leading `const` declarations are legal (#316).
type FakeControl = {
  tagName: string
  innerText: string
  ownerDocument: unknown
  getAttribute: (name: string) => string | null
  setAttribute: (name: string, value: string) => void
  getBoundingClientRect: () => {
    left: number
    top: number
    right: number
    bottom: number
    width: number
    height: number
  }
  contains: () => boolean
  [key: string]: unknown
}
type PageSample = {
  observation: Record<string, unknown>
  value: {
    elements: Record<string, unknown>[]
    total_matches: number
    elements_truncated: boolean
    error: string | null
  }
}

// One page: a "Zero Trust" button and an "Export" checkbox, the two controls
// the issue's commands were looking for.
function pageGlobals() {
  const rect = { left: 0, top: 0, right: 40, bottom: 20, width: 40, height: 20 }
  function control(
    tagName: string,
    attrs: Record<string, string>,
    extra: Record<string, unknown> = {},
  ): FakeControl {
    const stored = { ...attrs }
    return {
      tagName,
      innerText: "",
      ownerDocument: null,
      matches: () => false,
      getAttribute: (name) => stored[name] ?? null,
      setAttribute: (name, value) => {
        stored[name] = value
      },
      getBoundingClientRect: () => rect,
      contains: () => false,
      ...extra,
    }
  }
  const button = control("BUTTON", {
    type: "button",
    "aria-label": "Zero Trust",
  })
  const checkbox = control(
    "INPUT",
    { type: "checkbox", "aria-label": "Export" },
    {
      value: "",
      disabled: false,
      readOnly: false,
      matches: (selector: string) => selector.startsWith("input"),
    },
  )
  const elements = [button, checkbox]
  const bySelector: Record<string, FakeControl[]> = {
    "*": elements,
    [OBNAV_SELECTOR]: elements,
    "table tbody tr:nth-child(2) button": [button],
  }
  const document = {
    title: "Dashboard",
    readyState: "complete",
    documentElement: {},
    body: {},
    contentType: "text/html",
    querySelectorAll: (selector: string) => bySelector[selector] ?? [],
    querySelector: (selector: string) => {
      const id = /^\[data-obnav="([^"]+)"\]$/.exec(selector)?.[1]
      return id
        ? (elements.find((el) => el.getAttribute("data-obnav") === id) ?? null)
        : null
    },
    getElementById: () => null,
    elementFromPoint: () => button,
  }
  for (const el of elements) el.ownerDocument = document
  const window = { innerWidth: 640, innerHeight: 480 }
  const run = (probe: string) =>
    new Function(
      "document",
      "location",
      "window",
      "getComputedStyle",
      `return ${readExpression(probe)}`,
    )(document, { href: "https://dash.example.test/" }, window, () => ({
      visibility: "visible",
      display: "block",
    })) as PageSample
  return { run, button }
}

test("every probe the page reader receives is one expression (#316)", () => {
  const probes = [
    PROBE,
    targetedProbe(
      JSON.stringify("table tbody tr:nth-child(2) button"),
      JSON.stringify(""),
    ),
    targetedProbe(JSON.stringify(OBNAV_SELECTOR), JSON.stringify("Zero Trust")),
    obnavFindExpr(JSON.stringify("n1")),
  ]
  for (const probe of probes)
    expect(() => new Function(`return ${readExpression(probe)}`)).not.toThrow()
  // What the focused read used to build: its helpers ahead of the IIFE.
  expect(
    () =>
      new Function(`return ${readExpression(`${OBNAV_FP_FN}\n(() => 1)()`)}`),
  ).toThrow(SyntaxError)
})

test("the focused read runs and stamps ids an action re-resolves (#268 #316)", () => {
  // ob-page read --selector "table tbody tr:nth-child(2) button"
  const bySelector = pageGlobals()
  const focused = bySelector.run(
    targetedProbe(
      JSON.stringify("table tbody tr:nth-child(2) button"),
      JSON.stringify(""),
    ),
  )
  expect(focused.observation.url).toBe("https://dash.example.test/")
  expect(focused.value.total_matches).toBe(1)
  expect(focused.value.elements).toEqual([
    {
      target_id: "n1",
      role: "button",
      label: "Zero Trust",
      value: "",
      editable: false,
      actionable: true,
      sensitive: false,
      offscreen: false,
    },
  ])
  // Same helper block and bag as the full probe: the ids it stamps are the
  // ids obnavFindExpr re-resolves for click/type/upload.
  const resolved: unknown = bySelector.run(
    obnavFindExpr(JSON.stringify("n1")),
  ).value
  expect(resolved).toBe(bySelector.button)

  // ob-page read --name "Zero Trust"
  const byName = pageGlobals()
  const named = byName.run(
    targetedProbe(JSON.stringify(OBNAV_SELECTOR), JSON.stringify("Zero Trust")),
  )
  expect(named.value.total_matches).toBe(1)
  expect(named.value.elements[0]).toMatchObject({
    target_id: "n1",
    role: "button",
    label: "Zero Trust",
  })

  // The no-selector form falls back to the full probe's control selector.
  expect(
    pageGlobals().run(
      targetedProbe(JSON.stringify(OBNAV_SELECTOR), JSON.stringify("Export")),
    ).value.elements[0],
  ).toMatchObject({ target_id: "n1", role: "input", label: "Export" })
})

test("type-secret takes only an element id and exact expected origin (#148)", () => {
  expect(
    parseTypeSecretArgs(["n3", "--origin", "https://accounts.example.test"]),
  ).toEqual({ id: "n3", origin: "https://accounts.example.test" })
  expect(() => parseTypeSecretArgs(["n3"])).toThrow("usage:")
  expect(() =>
    parseTypeSecretArgs(["n3", "--origin", "https://x.test", "123456"]),
  ).toThrow("usage:")
  expect(() => parseTypeSecretArgs(["n3", "--text", "123456"])).toThrow(
    "usage:",
  )
})

test("type-secret accepts an explicit field kind for plain OTP labels (#237)", () => {
  expect(
    parseTypeSecretArgs([
      "n3",
      "--origin",
      "https://team.example.test",
      "--kind",
      "otp",
    ]),
  ).toEqual({ id: "n3", origin: "https://team.example.test", kind: "otp" })
  expect(
    parseTypeSecretArgs([
      "n3",
      "--origin",
      "https://team.example.test",
      "--kind",
      "password",
    ]),
  ).toEqual({ id: "n3", origin: "https://team.example.test", kind: "password" })
  expect(() =>
    parseTypeSecretArgs(["n3", "--origin", "https://x.test", "--kind"]),
  ).toThrow("usage:")
  expect(() =>
    parseTypeSecretArgs([
      "n3",
      "--origin",
      "https://x.test",
      "--kind",
      "free-text",
    ]),
  ).toThrow("usage:")
})

test("secret origin check is exact and secure by default (#148)", () => {
  expect(
    secretOriginError(
      "https://accounts.example.test/login",
      "https://accounts.example.test/verify?next=1",
    ),
  ).toBeNull()
  expect(
    secretOriginError(
      "accounts.example.test",
      "https://accounts.example.test/",
    ),
  ).toBeNull()
  expect(
    secretOriginError("https://example.test", "https://evil.example.test/"),
  ).toContain("origin mismatch")
  expect(
    secretOriginError("http://example.test", "http://example.test/"),
  ).toContain("https")
  expect(
    secretOriginError("http://127.0.0.1:8131", "http://127.0.0.1:8131/login"),
  ).toBeNull()
  expect(secretOriginError("file:///tmp/a", "file:///tmp/a")).not.toBeNull()
})

test("secret stdin is bounded and errors never echo it (#148)", async () => {
  async function* chunks(...parts: string[]) {
    for (const part of parts) yield new TextEncoder().encode(part)
  }
  expect(await readSecretInput(chunks("123", "456\n"))).toBe("123456")
  expect(await readSecretInput(chunks(" pass phrase \n"))).toBe(" pass phrase ")
  await expect(readSecretInput(chunks(""))).rejects.toThrow("no secret")
  const secret = "SYNTHETIC-SECRET-148"
  await expect(
    readSecretInput(chunks(`${secret}\u0000tail`)),
  ).rejects.not.toThrow(secret)
  await expect(readSecretInput(chunks("x".repeat(2048)))).rejects.toThrow(
    "too long",
  )
})

test("upload args take an element id plus at least one file (#82)", () => {
  expect(parseUploadArgs(["n4", "/home/agent/save.json"])).toEqual({
    id: "n4",
    files: ["/home/agent/save.json"],
  })
  expect(parseUploadArgs(["n4", "a.png", "b.png"]).files).toEqual([
    "a.png",
    "b.png",
  ])
  expect(() => parseUploadArgs([])).toThrow("usage:")
  expect(() => parseUploadArgs(["n4"])).toThrow("usage:")
})

test("upload paths must be absolute files under the desktop home (#82)", async () => {
  const { uploadPathsError } = (await import("./page")) as {
    uploadPathsError: (paths: string[]) => string | null
  }
  expect(uploadPathsError(["/home/agent/workspace/a.png"])).toBeNull()
  expect(
    uploadPathsError(["/home/agent/a.png", "/home/agent/b.pdf"]),
  ).toBeNull()
  expect(uploadPathsError([])).not.toBeNull()
  expect(uploadPathsError(["relative.png"])).not.toBeNull()
  expect(uploadPathsError(["/etc/passwd"])).not.toBeNull()
  expect(uploadPathsError(["/home/agent/../etc/passwd"])).not.toBeNull()
})
