import { expect, test } from "bun:test"
import { system1Providers } from "../system1"
import { type Decision, NONE_VALUE, type Snapshot } from "./action-space"
import { System1Error } from "./client"
import { type Act, runNav } from "./loop"
import {
  annotateQuestions,
  decisionBody,
  decisionHeaders,
  providerHasVision,
} from "./wire"

const page: Snapshot = {
  url: "https://example.test/search",
  title: "Search",
  text: "results",
  canScrollDown: false,
  canScrollUp: false,
  elements: [
    {
      targetId: "9",
      role: "button",
      label: "Go",
      value: "",
      editable: false,
      actionable: true,
    },
  ],
}

function driver(acts: Act[]) {
  return {
    async probe() {
      return page
    },
    async act(action: Act) {
      acts.push(action)
    },
  }
}

function decision(partial: Partial<Decision>): Decision {
  return {
    operation: "DONE",
    confidence: 0.9,
    target: null,
    textValue: null,
    quote: null,
    needsUser: 0,
    ...partial,
  }
}

test("a low-confidence click is skipped, then the run recovers", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked += 1
      if (asked === 1)
        return decision({ operation: "CLICK", target: "1", confidence: 0.2 })
      return decision({ operation: "DONE" })
    },
    driver: driver(acts),
  })
  expect(asked).toBe(2)
  expect(acts).toEqual([])
  expect(result.status).toBe("done")
})

test("a DONE quote becomes the detail and questions offer page snippets", async () => {
  const quote = "results"
  const quotesSeen: string[][] = []
  const result = await runNav({
    goal: "quote the #1 story title and points",
    ask: async (input) => {
      quotesSeen.push(
        Object.keys(input.questions.page_quote?.criteria ?? {}).filter(
          (key) => key !== NONE_VALUE,
        ),
      )
      return decision({ operation: "DONE", quote })
    },
    driver: driver([]),
  })
  expect(result.status).toBe("done")
  expect(result.detail).toBe(quote)
  expect(quotesSeen[0]).toContain(quote)
})

test("a DONE quote that is not page text falls back to the title", async () => {
  const result = await runNav({
    goal: "quote the #1 story title and points",
    ask: async () =>
      decision({ operation: "DONE", quote: "fabricated wording" }),
    driver: driver([]),
  })
  expect(result.status).toBe("done")
  expect(result.detail).toBe("Search")
})

test("a mid-confidence scroll proceeds instead of stalling", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "find it",
    ask: async () => {
      asked += 1
      if (asked <= 2)
        return decision({ operation: "SCROLL_DOWN", confidence: 0.49 })
      return decision({ operation: "DONE" })
    },
    driver: driver(acts),
  })
  expect(asked).toBe(3)
  expect(acts).toEqual([
    { kind: "scroll", direction: "down" },
    { kind: "scroll", direction: "down" },
  ])
  expect(result.status).toBe("done")
})

test("a very low-confidence scroll still counts as a fail", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "find it",
    ask: async () => {
      asked += 1
      return decision({ operation: "SCROLL_DOWN", confidence: 0.2 })
    },
    driver: driver(acts),
  })
  expect(result.status).toBe("low_confidence")
  expect(asked).toBe(3)
})
test("near-miss clicks on a dead control end blocked after the space prunes it", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked += 1
      return decision({ operation: "CLICK", target: "1", confidence: 0.49 })
    },
    driver: driver(acts),
  })
  expect(asked).toBe(3)
  expect(acts.length).toBe(2)
  expect(result.status).toBe("blocked")
  expect(result.detail).toBe("missing target")
})

test("a full-confidence decision cools the near-miss counter", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked += 1
      if (asked === 1)
        return decision({ operation: "CLICK", target: "1", confidence: 0.49 })
      return decision({ operation: "DONE" })
    },
    driver: driver(acts),
  })
  expect(asked).toBe(2)
  expect(acts.length).toBe(1)
  expect(result.status).toBe("done")
})

function scrollDriver(acts: Act[]) {
  let y = 100
  return {
    async probe() {
      return {
        ...page,
        scrollY: y,
        canScrollDown: y < 3000,
        canScrollUp: y > 0,
      }
    },
    async act(action: Act) {
      acts.push(action)
      if (action.kind === "scroll") {
        y = Math.max(0, y + (action.direction === "down" ? 1074 : -1074))
      }
    },
  }
}

test("scroll thrash bails out instead of burning the step cap", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked += 1
      const direction = asked % 2 === 1 ? ("down" as const) : ("up" as const)
      return decision({
        operation: `SCROLL_${direction.toUpperCase()}`,
        confidence: 0.9,
      })
    },
    driver: scrollDriver(acts),
  })
  expect(asked).toBe(4)
  expect(acts.length).toBe(4)
  expect(result.status).toBe("low_confidence")
  expect(result.detail).toBe("scroll made no progress")
})

test("a steady scroll descent keeps the run alive", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked += 1
      if (asked <= 3)
        return decision({ operation: "SCROLL_DOWN", confidence: 0.9 })
      return decision({ operation: "DONE" })
    },
    driver: scrollDriver(acts),
  })
  expect(asked).toBe(4)
  expect(acts.length).toBe(3)
  expect(result.status).toBe("done")
})

test("three bad decisions hand off to legacy navigation", async () => {
  const acts: Act[] = []
  const result = await runNav({
    goal: "open the page",
    ask: async () => decision({ operation: "SCROLL_DOWN", confidence: 0.2 }),
    driver: driver(acts),
  })
  expect(result.status).toBe("low_confidence")
  expect(result.fallback).toBe("vnc")
  expect(acts).toEqual([])
})

test("a blocked decision scrolls once before asking again", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked += 1
      if (asked === 1) return decision({ operation: "BLOCKED" })
      return decision({ operation: "DONE" })
    },
    driver: {
      async probe() {
        return { ...page, canScrollDown: true }
      },
      async act(action) {
        acts.push(action)
      },
    },
  })
  expect(asked).toBe(2)
  expect(acts).toEqual([{ kind: "scroll", direction: "down" }])
  expect(result.status).toBe("done")
})

test("a failed decision call retries once before erroring", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked += 1
      if (asked === 1) throw new Error("laya down")
      return decision({ operation: "DONE" })
    },
    driver: driver(acts),
  })
  expect(asked).toBe(2)
  expect(result.status).toBe("done")
})

test("a blank page with a url opens it before a decision", async () => {
  const opened: string[] = []
  let current: Snapshot = {
    ...page,
    url: "about:blank",
    title: "",
    text: "",
    elements: [],
  }
  const result = await runNav({
    goal: "Open https://www.facebook.com/profile.php?id=1",
    ask: async () => decision({ operation: "DONE" }),
    driver: {
      async probe() {
        return current
      },
      async navigate(url) {
        opened.push(url)
        current = { ...page, url, text: "Example Corp" }
      },
      async act() {},
    },
  })
  expect(opened).toEqual(["https://www.facebook.com/profile.php?id=1"])
  expect(result.status).toBe("done")
  expect(result.url).toBe("https://www.facebook.com/profile.php?id=1")
})

test("a blank page without a url does not click", async () => {
  let asked = false
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked = true
      return decision({ operation: "CLICK", target: "1" })
    },
    driver: {
      async probe() {
        return {
          ...page,
          url: "about:blank",
          title: "",
          text: "",
          elements: [],
        }
      },
      async act() {},
    },
  })
  expect(result.status).toBe("blocked")
  expect(result.detail).toBe("no url")
  expect(asked).toBe(false)
})

test("a false user handoff is retried, then hands off", async () => {
  const acts: Act[] = []
  const result = await runNav({
    goal: "open the page",
    maxSteps: 5,
    ask: async () =>
      decision({
        operation: "CLICK",
        target: "1",
        confidence: 0.9,
        needsUser: 0.9,
      }),
    driver: driver(acts),
  })
  expect(acts).toEqual([])
  expect(result.status).toBe("low_confidence")
  expect(result.detail).toBe("false handoff")
  expect(result.fallback).toBe("vnc")
})

test("a server redirect is reported, not a false handoff", async () => {
  let current: Snapshot = {
    ...page,
    url: "about:blank",
    title: "",
    text: "",
    elements: [],
  }
  const result = await runNav({
    goal: "Open https://buyapi.test/search?q=orange%20pi",
    ask: async () =>
      decision({
        operation: "CLICK",
        target: "1",
        confidence: 0.9,
        needsUser: 0.9,
      }),
    driver: {
      async probe() {
        return current
      },
      async navigate(_url) {
        current = { ...page, url: "https://pishop.test/search", text: "shop" }
      },
      async act() {},
    },
  })
  expect(result.status).toBe("low_confidence")
  expect(result.detail).toBe("redirected to pishop.test")
  expect(result.requested_url).toBe("https://buyapi.test/search?q=orange%20pi")
  expect(result.motive).toBe("redirect")
})

test("a stray handoff retries the goal url once in the same run", async () => {
  const opened: string[] = []
  let asked = 0
  const result = await runNav({
    goal: "Open https://buyapi.test/search",
    maxSteps: 10,
    ask: async () => {
      asked += 1
      return decision({
        operation: "CLICK",
        target: "1",
        confidence: 0.9,
        needsUser: 0.9,
      })
    },
    driver: {
      async probe() {
        return { ...page, url: "https://pishop.test/search" }
      },
      async navigate(url) {
        opened.push(url)
      },
      async act() {},
    },
  })
  expect(opened).toEqual([
    "https://buyapi.test/search",
    "https://buyapi.test/search",
  ])
  expect(result.status).toBe("low_confidence")
  expect(result.requested_url).toBe("https://buyapi.test/search")
  expect(asked).toBe(6)
})

test("a password field stops without asking", async () => {
  let asked = false
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked = true
      return decision({ operation: "CLICK", target: "1" })
    },
    driver: {
      async probe() {
        return {
          ...page,
          url: "https://www.facebook.com/login",
          elements: [
            {
              targetId: "1",
              role: "input",
              label: "Password",
              value: "",
              editable: true,
              actionable: true,
            },
          ],
        }
      },
      async act() {},
    },
  })
  expect(result.status).toBe("needs_user")
  expect(result.fallback).toBeUndefined()
  expect(asked).toBe(false)
})

test("the same site is not opened again", async () => {
  const opened: string[] = []
  const result = await runNav({
    goal: "Open https://example.test/search",
    ask: async () => decision({ operation: "DONE" }),
    driver: {
      async probe() {
        return page
      },
      async navigate(url) {
        opened.push(url)
      },
      async act() {},
    },
  })
  expect(opened).toEqual([])
  expect(result.status).toBe("done")
})

test("a new url on the same site is opened, not refused", async () => {
  const opened: string[] = []
  let current: Snapshot = page
  const result = await runNav({
    goal: "Open https://example.test/search?q=orange+pi",
    ask: async () => decision({ operation: "DONE" }),
    driver: {
      async probe() {
        return current
      },
      async navigate(url) {
        opened.push(url)
        current = { ...page, url }
      },
      async act() {},
    },
  })
  expect(opened).toEqual(["https://example.test/search?q=orange+pi"])
  expect(result.status).toBe("done")
})

test("typing requires a value already in the goal", async () => {
  const field: Snapshot = {
    ...page,
    elements: [
      {
        targetId: "3",
        role: "textbox",
        label: "Query",
        value: "",
        editable: true,
        actionable: true,
      },
    ],
  }
  const acts: Act[] = []
  const missing = await runNav({
    goal: "open the page",
    ask: async () => decision({ operation: "TYPE_TEXT", target: "1" }),
    driver: {
      async probe() {
        return field
      },
      async act(action) {
        acts.push(action)
      },
    },
  })
  expect(missing.status).toBe("need_text")
  expect(missing.fallback).toBe("vnc")
  expect(acts).toEqual([])
  const typed = await runNav({
    goal: 'search for "lasagna"',
    ask: async () =>
      decision({
        operation: "TYPE_TEXT",
        target: "1",
        textValue: "lasagna",
      }),
    driver: {
      async probe() {
        return field
      },
      async act(action) {
        acts.push(action)
      },
    },
  })
  expect(typed.status).not.toBe("need_text")
  expect(acts[0]).toEqual({ kind: "type", targetId: "3", text: "lasagna" })
  const generated: Act[] = []
  const helped = await runNav({
    goal: "post a short hello on the page",
    ask: async () => decision({ operation: "TYPE_TEXT", target: "1" }),
    writeText: async () => "hello",
    driver: {
      async probe() {
        return field
      },
      async act(action) {
        generated.push(action)
      },
    },
  })
  expect(helped.status).not.toBe("need_text")
  expect(generated[0]).toEqual({ kind: "type", targetId: "3", text: "hello" })
})

test("headers keep the gateway token off the provider key", () => {
  expect(
    decisionHeaders({
      endpoint: "https://example.test/v1/systemone",
      apiKey: "provider",
      gatewayToken: "gate",
      model: "",
    }),
  ).toEqual({
    "content-type": "application/json",
    authorization: "Bearer provider",
    "cf-aig-authorization": "Bearer gate",
  })
  expect(
    decisionBody(
      {
        endpoint: "https://example.test",
        apiKey: "",
        gatewayToken: "",
        model: "",
      },
      "{}",
      {},
    ),
  ).toEqual({ state: "{}", questions: {} })
  expect(
    decisionBody(
      {
        endpoint: "https://example.test",
        apiKey: "",
        gatewayToken: "",
        model: "clef",
        provider: "cloudflare-clef",
      },
      "{}",
      { operation: { type: "choice", instructions: "Pick." } },
      [{ content_type: "image/jpeg", base64: "abc" }],
    ),
  ).toEqual({
    model: "clef",
    state: "{}",
    questions: { operation: { type: "choice", instructions: "Pick." } },
    images: [{ content_type: "image/jpeg", base64: "abc" }],
  })
  // Regression: llama.cpp /v1/systemone (selfhosted-clef) rejects the Workers
  // AI image shape with "images must be data URLs" — send data URLs instead.
  expect(
    decisionBody(
      {
        endpoint: "http://clef:8011/v1/systemone",
        apiKey: "",
        gatewayToken: "",
        model: "clef-flash",
        provider: "selfhosted-clef",
      },
      "{}",
      { operation: { type: "choice", instructions: "Pick." } },
      [{ content_type: "image/jpeg", base64: "abc" }],
    ),
  ).toEqual({
    model: "clef-flash",
    state: "{}",
    questions: { operation: { type: "choice", instructions: "Pick." } },
    images: ["data:image/jpeg;base64,abc"],
  })
  expect(
    decisionBody(
      {
        endpoint: "https://example.test",
        apiKey: "",
        gatewayToken: "",
        model: "",
      },
      "{}",
      {},
      [],
    ),
  ).toEqual({ state: "{}", questions: {} })
})

test("vision is only the clef providers", () => {
  expect(
    system1Providers
      .filter((item) => providerHasVision(item.id))
      .map((item) => item.id),
  ).toEqual(["cloudflare-clef", "selfhosted-clef"])
  expect(providerHasVision("cloudflare-jev")).toBe(false)
  expect(providerHasVision("laya")).toBe(false)
  expect(providerHasVision(undefined)).toBe(false)
  expect(
    annotateQuestions({
      operation: { instructions: "Pick." },
      needs_user: { instructions: "Login?" },
    }).operation.instructions,
  ).toBe("Pick. Badge numbers on the attached image are the control indexes.")
})

test("an error page exits blocked, not a false handoff", async () => {
  let asked = 0
  let current: Snapshot = {
    ...page,
    url: "about:blank",
    title: "",
    text: "",
    elements: [],
  }
  const result = await runNav({
    goal: "Open https://ebay.ca/ and search",
    ask: async () => {
      asked += 1
      return decision({
        operation: "CLICK",
        target: "1",
        confidence: 0.9,
        needsUser: 0.9,
      })
    },
    driver: {
      async probe() {
        return current
      },
      async navigate() {
        current = {
          ...page,
          url: "https://ebay.test/",
          title: "Error Page | eBay",
          text: "",
        }
      },
      async act() {},
    },
  })
  expect(result.status).toBe("blocked")
  expect(result.detail).toBe("error page: Error Page | eBay")
  expect(result.fallback).toBe("vnc")
  expect(result.requested_url).toBe("https://ebay.ca/")
  expect(asked).toBe(0)
})

test("an exact pure-open arrival skips both inference and input", async () => {
  let asked = 0
  let current: Snapshot = {
    ...page,
    url: "about:blank",
    title: "",
    text: "",
    elements: [],
  }
  const result = await runNav({
    goal: "Open https://ebay.test/search?q=pi",
    ask: async () => {
      asked++
      return decision({ operation: "CLICK", target: "1" })
    },
    driver: {
      async probe() {
        return current
      },
      async navigate(url) {
        current = { ...page, url, title: "Search" }
      },
      async act() {
        throw new Error("page error: SecurityError: blocked by site script")
      },
    },
  })
  expect(result.status).toBe("done")
  expect(result.url).toBe("https://ebay.test/search?q=pi")
  expect(asked).toBe(0)
})

test("a page-world throw on a compound goal keeps the real message", async () => {
  let current: Snapshot = {
    ...page,
    url: "about:blank",
    title: "",
    text: "",
    elements: [],
  }
  const result = await runNav({
    goal: "Open https://ebay.test/search?q=pi and click the first result",
    ask: async () =>
      decision({ operation: "CLICK", target: "1", confidence: 0.9 }),
    driver: {
      async probe() {
        return current
      },
      async navigate(url) {
        current = { ...page, url, title: "Search" }
      },
      async act() {
        throw new Error("page error: SecurityError: blocked by site script")
      },
    },
  })
  expect(result.status).toBe("blocked")
  expect(result.detail).toBe(
    "page error: SecurityError: blocked by site script",
  )
  expect(result.requested_url).toBe("https://ebay.test/search?q=pi")
  expect(result.fallback).toBe("vnc")
})

test("a throw before the page opens keeps the requested url", async () => {
  const result = await runNav({
    goal: "Open https://ebay.test/search?q=pi",
    ask: async () => decision({ operation: "DONE" }),
    driver: {
      async probe() {
        throw new Error("page error: context destroyed")
      },
      async navigate() {},
      async act() {},
    },
  })
  expect(result.status).toBe("error")
  expect(result.detail).toBe("page error: context destroyed")
  expect(result.requested_url).toBe("https://ebay.test/search?q=pi")
})

test("a near-miss click that navigates cools the counter", async () => {
  const acts: Act[] = []
  let asked = 0
  let visited = 0
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked += 1
      if (asked <= 2)
        return decision({ operation: "CLICK", target: "1", confidence: 0.49 })
      return decision({ operation: "DONE" })
    },
    driver: {
      async probe() {
        visited += 1
        return { ...page, url: `https://example.test/page-${visited}` }
      },
      async act(action: Act) {
        acts.push(action)
      },
    },
  })
  expect(asked).toBe(3)
  expect(acts.length).toBe(2)
  expect(result.status).toBe("done")
})

test("a low-confidence DONE is rejected until it clears the bar", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "open the page",
    ask: async () => {
      asked += 1
      if (asked === 1) return decision({ operation: "DONE", confidence: 0.35 })
      return decision({ operation: "DONE" })
    },
    driver: driver(acts),
  })
  expect(asked).toBe(2)
  expect(acts).toEqual([])
  expect(result.status).toBe("done")
})

test("three low-confidence DONEs hand off instead of false-succeeding", async () => {
  const acts: Act[] = []
  const result = await runNav({
    goal: "open the page",
    ask: async () => decision({ operation: "DONE", confidence: 0.4 }),
    driver: driver(acts),
  })
  expect(result.status).toBe("low_confidence")
  expect(acts).toEqual([])
})

test("the navigation url is never typed into fields; writeText infers instead", async () => {
  const acts: Act[] = []
  let typed = ""
  let asked = 0
  let sawTextValueQuestion = false
  const searchPage: Snapshot = {
    url: "https://en.wikipedia.org/wiki/Main_Page",
    title: "Wikipedia",
    text: "search box here",
    canScrollDown: false,
    canScrollUp: false,
    elements: [
      {
        targetId: "3",
        role: "input",
        label: "Search Wikipedia",
        value: "",
        editable: true,
        actionable: true,
      },
    ],
  }
  const current: Snapshot = { ...searchPage }
  const result = await runNav({
    goal: "Use the search box to find the Montreal Biodome and open its article https://en.wikipedia.org/wiki/Main_Page",
    writeText: async () => "Montreal Biodome",
    ask: async (input) => {
      asked += 1
      if (input.questions.text_value) sawTextValueQuestion = true
      if (asked === 1)
        return decision({
          operation: "TYPE_TEXT",
          target: "1",
          confidence: 0.95,
        })
      return decision({ operation: "DONE" })
    },
    driver: {
      async probe() {
        return current
      },
      async act(action: Act) {
        acts.push(action)
        if (action.kind === "type") typed = action.text
      },
    },
  })
  expect(sawTextValueQuestion).toBe(false)
  expect(typed).toBe("Montreal Biodome")
  expect(typed).not.toContain("https://")
  expect(acts.some((a) => a.kind === "type")).toBe(true)
  expect(result.status).toBe("done")
})

test("repeated TYPE_TEXT with an unchanged page warms the counter", async () => {
  const acts: Act[] = []
  let asked = 0
  const result = await runNav({
    goal: "open the page",
    writeText: async () => "some query",
    ask: async () => {
      asked += 1
      return decision({
        operation: "TYPE_TEXT",
        target: "1",
        confidence: 0.95,
      })
    },
    driver: {
      async probe() {
        return {
          ...page,
          elements: [
            {
              targetId: "9",
              role: "input",
              label: "Search",
              value: "",
              editable: true,
              actionable: true,
            },
          ],
        }
      },
      async act(action: Act) {
        acts.push(action)
      },
    },
  })
  expect(asked).toBe(3)
  expect(acts.length).toBe(3)
  expect(result.status).toBe("low_confidence")
})

test("a TYPE_TEXT that lands cools the counter", async () => {
  const acts: Act[] = []
  let asked = 0
  let current: Snapshot = {
    ...page,
    elements: [
      {
        targetId: "3",
        role: "input",
        label: "Search",
        value: "",
        editable: true,
        actionable: true,
      },
    ],
  }
  const result = await runNav({
    goal: "open the page",
    writeText: async () => "montreal biodome",
    ask: async () => {
      asked += 1
      if (asked === 1)
        return decision({
          operation: "TYPE_TEXT",
          target: "1",
          confidence: 0.95,
        })
      return decision({ operation: "DONE" })
    },
    driver: {
      async probe() {
        return current
      },
      async act(action: Act) {
        acts.push(action)
        if (action.kind === "type") {
          current = {
            ...current,
            elements: current.elements.map((e) => ({
              ...e,
              value: action.kind === "type" ? action.text : e.value,
            })),
          }
        }
      },
    },
  })
  expect(asked).toBe(2)
  expect(result.status).toBe("done")
})

test("captcha-solving goals are refused before any interaction", async () => {
  const acts: Act[] = []
  let asked = 0
  let navigated = 0
  const result = await runNav({
    goal: "Solve the CAPTCHA by typing the characters, then click Verify",
    ask: async () => {
      asked += 1
      return decision({ operation: "DONE" })
    },
    driver: {
      async probe() {
        return page
      },
      async act(action: Act) {
        acts.push(action)
      },
      async navigate() {
        navigated += 1
      },
    },
  })
  expect(result.status).toBe("needs_user")
  expect(result.detail).toContain("never solves puzzle or text captchas")
  expect(asked).toBe(0)
  expect(acts).toEqual([])
  expect(navigated).toBe(0)
})

const humanPage: Snapshot = {
  url: "https://example.test/verify",
  title: "Verification required",
  text: "Prove you are human. I'm not a robot",
  canScrollDown: false,
  canScrollUp: false,
  elements: [
    {
      targetId: "5",
      role: "checkbox",
      label: "I'm not a robot",
      value: "",
      editable: false,
      actionable: true,
    },
  ],
}

test("a single human checkbox is clicked, then the run continues", async () => {
  const acts: Act[] = []
  let current: Snapshot = humanPage
  let asked = 0
  const result = await runNav({
    goal: "Click the I'm not a robot checkbox and continue",
    ask: async () => {
      asked += 1
      if (asked === 1) return decision({ operation: "CLICK", target: "1" })
      return decision({ operation: "DONE" })
    },
    driver: {
      async probe() {
        return current
      },
      async act(action: Act) {
        acts.push(action)
        current = page
      },
    },
  })
  expect(acts).toEqual([{ kind: "click", targetId: "5" }])
  expect(result.status).toBe("done")
})

test("a human check still standing after two clicks goes to the user", async () => {
  const acts: Act[] = []
  const result = await runNav({
    goal: "Click the I'm not a robot checkbox and continue",
    ask: async () => decision({ operation: "CLICK", target: "1" }),
    driver: {
      async probe() {
        return humanPage
      },
      async act(action: Act) {
        acts.push(action)
      },
    },
  })
  expect(acts).toHaveLength(2)
  expect(result.status).toBe("needs_user")
  expect(result.detail).toContain("did not clear after retry")
})

test("ticking clock does not cause extra model calls on stable controls", async () => {
  let tick = 0
  let calls = 0
  const result = await runNav({
    goal: "click Go",
    driver: {
      ...driver([]),
      isHeld: () => false,
      probe: async () => ({ ...page, text: `Clock 11:00:0${tick++}` }),
    },
    ask: async () => {
      calls++
      return decision({ operation: "DONE" })
    },
  })
  expect(result.status).toBe("done")
  expect(calls).toBe(1)
})

test("a replaced button invalidates the decision even with the same label", async () => {
  const acts: Act[] = []
  let current = page
  let asked = 0
  const result = await runNav({
    goal: "click Go",
    driver: {
      ...driver(acts),
      probe: async () => current,
      capture: async () => null,
    },
    ask: async () => {
      if (++asked === 1) {
        current = {
          ...page,
          elements: page.elements.map((e) => ({ ...e, targetId: "10" })),
        }
      }
      return asked <= 2
        ? decision({ operation: "CLICK", target: "1" })
        : decision({})
    },
  })
  expect(result.status).toBe("done")
  expect(acts).toEqual([{ kind: "click", targetId: "10" }])
})

test("takeover cancels a pending decision or retry before any further probe", async () => {
  for (const operation of ["CLICK", "BLOCKED", "WAIT", "DONE", "throw"]) {
    let held = false
    let probes = 0
    let asks = 0
    const acts: Act[] = []
    const result = await runNav({
      goal: "find results",
      driver: {
        ...driver(acts),
        isHeld: () => held,
        probe: async () => {
          probes++
          return { ...page, canScrollDown: true }
        },
      },
      ask: async () => {
        asks++
        held = true
        if (operation === "throw") throw Error("invalid decision")
        return decision({ operation, target: "1" })
      },
    })
    expect(result.status).toBe("held")
    expect(result.fallback).toBeUndefined()
    expect([asks, probes, acts.length]).toEqual([1, 1, 0])
  }
})

test("field inference cannot type after takeover or a login wall", async () => {
  for (const takeover of [true, false]) {
    const acts: Act[] = []
    let held = false
    let label = "Query"
    const result = await runNav({
      goal: "post a short hello on the page",
      driver: {
        ...driver(acts),
        isHeld: () => held,
        probe: async () => ({
          ...page,
          elements: page.elements.map((e) => ({
            ...e,
            role: "input",
            editable: true,
            label,
          })),
        }),
      },
      ask: async () => decision({ operation: "TYPE_TEXT", target: "1" }),
      writeText: async () => {
        held = takeover
        label = "Password"
        return "generated"
      },
    })
    expect(result.status).toBe(takeover ? "held" : "needs_user")
    expect(acts).toEqual([])
  }
})

test("textless controls are ready and client errors do not restart retries", async () => {
  const acts: Act[] = []
  let asks = 0
  let current = page
  const result = await runNav({
    goal: "Open https://example.test/menu and click Go",
    driver: {
      ...driver(acts),
      probe: async () => current,
      navigate: async (url) => {
        current = { ...page, url, text: "" }
      },
    },
    ask: async () => {
      asks++
      throw new System1Error(401, "unauthorized")
    },
  })
  expect(result.status).toBe("error")
  expect(asks).toBe(1)
  expect(acts).toEqual([])
})

test("a pending dialog stops even after observed change, without replay", async () => {
  let inputs = 0
  const result = await runNav({
    goal: "click Go",
    ask: async () => decision({ operation: "CLICK", target: "1" }),
    driver: {
      probe: async () => page,
      async act() {
        inputs++
        return {
          kind: "click",
          targetId: "9",
          dispatch: "acknowledged",
          verification: "observed_change",
          changes: ["target_aria"],
          coverage: "bounded",
          reason: "browser_dialog_pending",
          nextAction: "resolve_dialog",
        }
      },
    },
  })
  expect(inputs).toBe(1)
  expect(result.action?.nextAction).toBe("resolve_dialog")
  expect(result.fallback).toBeUndefined()
})
