import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { builtins } from "../../control/src/tour-lessons"
import {
  automationGroup,
  clip,
  prerequisiteIndex,
  resumeIndex,
  visitPath,
  watchTargets,
} from "./tour-targets"

test("resume goes back through nested editor prerequisites; separate automation drafts stay independent", () => {
  const steps = [
    "mcp.new",
    "mcp.name",
    "mcp.type",
    "mcp.connection",
    "mcp.save",
  ].map((target) => ({
    id: target,
    page: "/config/mcp",
    title: target,
    description: target,
    target,
  }))
  expect(prerequisiteIndex(steps, 4)).toBe(0)
  expect(prerequisiteIndex(steps, 3)).toBe(0)
  const jobs = ["job.form", "job.create", "job.form", "job.create"].map(
    (target) => ({ ...steps[0], target, page: "/automations?job=new" }),
  )
  expect(automationGroup(jobs, 0)).toBe(automationGroup(jobs, 1))
  expect(automationGroup(jobs, 2)).not.toBe(automationGroup(jobs, 1))
  const pluginControls = {
    "plugin.shop.item.add": { action: "click" as const, risk: "none" as const },
    "plugin.shop.item.drawer": {
      action: "toggle" as const,
      risk: "none" as const,
    },
    "plugin.shop.item.kind": {
      action: "select" as const,
      risk: "none" as const,
      requires: ["plugin.shop.item.add"],
    },
    "plugin.shop.item.name": {
      action: "input" as const,
      risk: "none" as const,
      requires: ["plugin.shop.item.kind"],
    },
    "plugin.shop.item.note": {
      action: "input" as const,
      risk: "none" as const,
      requires: ["plugin.shop.item.drawer"],
    },
    "plugin.shop.item.save": {
      action: "click" as const,
      risk: "write" as const,
      requires: ["plugin.shop.item.name"],
    },
  }
  const pluginSteps = [
    "item.add",
    "item.kind",
    "item.name",
    "item.save",
    "item.add",
    "item.name",
  ].map((target, i) => ({
    id: `p-${i}`,
    page: "/shop:inventory",
    title: target,
    description: target,
    target,
  }))
  expect(prerequisiteIndex(pluginSteps, 2, pluginControls)).toBe(0)
  expect(prerequisiteIndex(pluginSteps, 3, pluginControls)).toBe(0)
  // Never cross an earlier write step into a previous dialog.
  expect(prerequisiteIndex(pluginSteps, 5, pluginControls)).toBe(4)
  // Multi-target write steps stop recovery too.
  const multiWrite = [
    { id: "m-0", page: "/shop:inventory", title: "add", description: "add", target: "item.add" },
    { id: "m-1", page: "/shop:inventory", title: "both", description: "both", target: "item.name", targets: ["item.save"] },
    { id: "m-2", page: "/shop:inventory", title: "name", description: "name", target: "item.name" },
  ]
  expect(prerequisiteIndex(multiWrite, 2, pluginControls)).toBe(2)
  // Toggle controls act as safe openers when risk is none.
  const toggleSteps = [
    { id: "t-0", page: "/shop:inventory", title: "drawer", description: "drawer", target: "item.drawer" },
    { id: "t-1", page: "/shop:inventory", title: "note", description: "note", target: "item.note" },
  ]
  expect(prerequisiteIndex(toggleSteps, 1, pluginControls)).toBe(0)
  // Missing metadata or out-of-bounds index stays safe instead of guessing.
  expect(prerequisiteIndex(pluginSteps, 2)).toBe(2)
  expect(prerequisiteIndex(pluginSteps, 99, pluginControls)).toBe(99)
})

test("third-party plugin tour resumes to its closed-dialog opener in Player without crossing writes", async () => {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { Player } = await import("./TourPlayer")
  const main = document.createElement("div")
  main.id = "ob-main"
  const frame = document.createElement("iframe")
  frame.dataset.tourFrame = "shop"
  frame.dataset.tourTab = "shop:inventory"
  frame.getClientRects = () => [{ width: 400, height: 300 }] as unknown as DOMRectList
  frame.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 400, height: 300, top: 0, left: 0, right: 400, bottom: 300, toJSON() {} }) as DOMRect
  let lastToken = ""
  const fakeWindow = {
    postMessage(msg: { type?: string; token?: string; stop?: boolean }) {
      if (msg?.type === "ob-tour-watch" && !msg.stop && msg.token) lastToken = msg.token
    },
  }
  Object.defineProperty(frame, "contentWindow", { value: fakeWindow })
  main.append(frame)
  const host = document.createElement("div")
  document.body.append(main, host)
  const prevUrl = location.pathname + location.search
  history.replaceState(null, "", "/shop:inventory")
  const root = createRoot(host)
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const pluginControls = {
    "plugin.shop.item.add": { action: "click" as const, risk: "none" as const },
    "plugin.shop.item.name": {
      action: "input" as const,
      risk: "none" as const,
      requires: ["plugin.shop.item.add"],
    },
    "plugin.shop.item.save": {
      action: "click" as const,
      risk: "write" as const,
      requires: ["plugin.shop.item.name"],
    },
  }
  const tour = {
    id: "plugin.shop.add-item",
    group: "plugins",
    plugin: "shop",
    version: 1,
    title: "Add an item",
    steps: [
      { id: "open", page: "/shop:inventory", target: "item.add", title: "Open dialog", description: "Click Add." },
      { id: "name", page: "/shop:inventory", target: "item.name", title: "Item name", description: "Enter a name." },
      { id: "save", page: "/shop:inventory", target: "item.save", title: "Save item", description: "Click Save." },
    ],
  }
  try {
    await act(async () => {
      root.render(
        <Player
          tour={tour}
          steps={tour.steps}
          step="name"
          mode="guide"
          fr={false}
          pluginControls={pluginControls}
          go={() => {}}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      )
    })
    expect(host.textContent).toContain("Item name")
    expect(lastToken).not.toBe("")
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow as unknown as Window,
          data: {
            source: "open-bot-frame",
            type: "ob-tour-report",
            token: lastToken,
            kind: "error",
          },
        }),
      )
    })
    expect(host.textContent).toContain("Open dialog")
  } finally {
    await act(() => root.unmount())
    main.remove()
    host.remove()
    history.replaceState(null, "", prevUrl)
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

import type { Me } from "./api"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

test("floating voice uses the selected recording, stops it on pause and returns to the edited sample", async () => {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { Player } = await import("./TourPlayer")
  const { line } = await import("./narration")
  const tour = builtins.find((t) => t.id === "openbot.floating-voice")!
  const assistant = { guide: "Ero", variant: "female", lang: "fr" } as const
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host),
    original = globalThis.Audio,
    played: string[] = []
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  let silent = true
  globalThis.Audio = class {
    constructor(public path: string) {}
    play() {
      silent = false
      played.push(this.path)
      return Promise.resolve()
    }
    pause() {
      silent = true
    }
    removeAttribute() {}
  } as unknown as typeof Audio
  const click = async (selector: string) =>
    act(() => host.querySelector<HTMLButtonElement>(selector)?.click())
  try {
    await act(() =>
      root.render(
        <Player
          tour={tour}
          steps={tour.steps}
          assistant={assistant}
          fr
          mode="guide"
          go={() => {
            throw Error("live navigation")
          }}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      ),
    )
    const field = host.querySelector("textarea")!
    field.value = "Mon brouillon…"
    await click(".tv-orb")
    expect(played).toEqual(["/first-login/Elena/preview-fr.mp3"])
    await click(".tour-pause")
    expect(silent).toBe(true)
    await click("footer .primary")
    expect(silent).toBe(false)
    await click("footer .primary")
    expect(silent).toBe(true)
    for (const cue of ["preview", "style"] as const)
      expect(host.querySelector(".tv-modal")?.textContent).toContain(
        line(assistant, "fr", cue).caption,
      )
    await click(".tv-modal button")
    expect(document.activeElement).toBe(field)
    expect(field.value).toBe("Mon brouillon…")
  } finally {
    await act(() => root.unmount())
    host.remove()
    globalThis.Audio = original
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

test("clip framed highlights and exclude unavailable branches", () => {
  expect(
    clip([-50, 10, 85, 25], { x: 10, y: 30, width: 200, height: 20 }),
  ).toEqual({ x: 10, y: 40, width: 35, height: 10 })
  const [one, two, three] = builtins[0].steps
  expect(
    visitPath(
      [{ ...one, when: "admin", alternate: three.id }, two, three],
      false,
      true,
      true,
    ),
  ).toEqual([three])
  expect(resumeIndex([one, two, three], [one, three], two.id)).toBe(1)
  expect(resumeIndex([one, two, three], [one, two], three.id)).toBe(1)
})

test("practice validates every field without advancing mid-entry or during composition", async () => {
  const inputs = ["first", "second"].map((key) => {
    const el = document.createElement("input")
    el.dataset.obTour = key
    el.getClientRects = () =>
      [el.getBoundingClientRect()] as unknown as DOMRectList
    document.body.append(el)
    return el
  })
  let valid = false,
    advanced = false
  const stop = watchTargets(
    {
      ...builtins[0].steps[0],
      page: location.pathname,
      target: "first",
      targets: ["second"],
      advance: "input",
    },
    undefined,
    "guide",
    () => {},
    () => {
      advanced = true
    },
    () => {},
    (v) => {
      valid = v
    },
  )
  try {
    inputs[0].value = "a"
    inputs[0].dispatchEvent(new Event("input", { bubbles: true }))
    expect(valid).toBe(false)
    inputs[1].value = "b"
    inputs[1].dispatchEvent(new Event("compositionstart", { bubbles: true }))
    expect(valid).toBe(false)
    inputs[1].dispatchEvent(new Event("compositionend", { bubbles: true }))
    expect(valid).toBe(true)
    inputs[0].value = " "
    inputs[0].dispatchEvent(new Event("input", { bubbles: true }))
    expect(valid).toBe(false)
    expect(advanced).toBe(false)
  } finally {
    stop()
    inputs.forEach((i) => i.remove())
  }
})

test("resume the saved step in French, pause for help and cancel without sending a follow-up", async () => {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { Tours } = await import("./Tours")
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT,
    original = globalThis.fetch,
    originalURL = location.href
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host),
    requests: string[] = [],
    states: string[] = []
  const me = { language: "fr", id: "test", role: "user" } as Me
  const go = (path: string) => history.replaceState(null, "", path)
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(String(url))
    if (init?.body) {
      states.push(JSON.parse(String(init.body)).status)
      return Response.json({})
    }
    return Response.json({
      tours: [builtins[0]],
      auto: false,
      seen: [],
      team: false,
      progress: {
        "openbot.discover@1": {
          step: "schedule",
          mode: "guide",
          status: "paused",
        },
      },
    })
  }) as typeof fetch
  const click = async (label: string) => {
    const button = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".ob-tour button"),
    ).find(
      (b) => b.textContent === label || b.getAttribute("aria-label") === label,
    )
    expect(button).toBeDefined()
    await act(async () => button?.click())
  }
  try {
    go("/help")
    await act(async () =>
      root.render(<Tours me={me} path="/help" plugins={[]} go={go} />),
    )
    await act(async () => {
      window.dispatchEvent(new Event("ob-tour"))
    })
    await click("Reprendre")
    expect(location.pathname).toBe("/automations")
    expect(document.querySelector(".tour-card h3")?.textContent).toBe(
      "Recevez un rappel chaque semaine",
    )
    await click("Demander à Laya")
    await click("Reprendre")
    await click("Terminer la visite")
    expect(location.pathname).toBe("/help")
    expect(states).toEqual(["running", "paused", "running", "ended"])
    expect(requests.every((s) => s.endsWith("/api/tours"))).toBe(true)
    expect(document.querySelector(".tour-card")).toBeNull()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    go(originalURL)
    globalThis.fetch = original
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

test("full-page first step stays uncollapsed and slides smoothly to the next step position", async () => {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { Player } = await import("./TourPlayer")
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  const prevWidth = window.innerWidth
  const prevHeight = window.innerHeight
  const prevUrl = location.pathname + location.search
  globals.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true })
  Object.defineProperty(window, "innerHeight", { value: 860, configurable: true })
  history.replaceState(null, "", "/demo-page")

  const makeTarget = (name: string, rect: { x: number; y: number; width: number; height: number }) => {
    const el = document.createElement("div")
    el.dataset.obTour = name
    const domRect = {
      ...rect,
      top: rect.y,
      left: rect.x,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
      toJSON() {},
    } as DOMRect
    el.getBoundingClientRect = () => domRect
    el.getClientRects = () => [domRect] as unknown as DOMRectList
    document.body.append(el)
    return el
  }

  const pageEl = makeTarget("page", { x: 240, y: 48, width: 1040, height: 812 })
  const buttonEl = makeTarget("step.two", { x: 260, y: 140, width: 140, height: 40 })
  const host = document.createElement("div")
  host.className = "ob-tour"
  document.body.append(host)
  const root = createRoot(host)

  const tour = {
    id: "plugin.sellbird.welcome",
    group: "plugins",
    plugin: "sellbird",
    version: 1,
    title: { en: "Welcome to Sellbird", fr: "Bienvenue dans Sellbird — la visite complète" },
    steps: [
      {
        id: "intro",
        page: "/demo-page",
        target: "page",
        title: { en: "Overview", fr: "Vue d’ensemble" },
        description: {
          en: "Explore the full workspace with sample data.",
          fr: "Découvrez tout l’espace de travail avec des données d’exemple.",
        },
      },
      {
        id: "action",
        page: "/demo-page",
        target: "step.two",
        title: { en: "Next control", fr: "Commande suivante" },
        description: {
          en: "Select this control to begin.",
          fr: "Sélectionnez cette commande pour commencer.",
        },
      },
    ],
  }

  try {
    await act(async () => {
      root.render(
        <Player
          tour={tour}
          steps={tour.steps}
          mode="show"
          fr
          go={() => {}}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      )
    })

    const card = host.querySelector<HTMLElement>(".tour-card")!
    expect(card).not.toBeNull()
    expect(card.dataset.placement).toBe("floating")
    expect(card.dataset.sliding).toBeUndefined()
    expect(Number.parseInt(card.style.maxHeight, 10)).toBeGreaterThanOrEqual(480)
    const step1Transform = card.style.transform
    expect(step1Transform).toContain("translate3d(")
    const liveRegion = host.querySelector<HTMLElement>('.tour-copy > [aria-live="polite"]')!
    expect(liveRegion).not.toBeNull()

    // Allow the double-rAF settle so sliding is armed after first settled paint.
    await act(async () => {
      await Bun.sleep(50)
    })

    // Toggling "Les étapes" keeps data-sliding active immediately on frame 1 (no snap).
    const stepsBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".tour-links button")).find(
      (b) => b.textContent === "Les étapes",
    )!
    await act(async () => {
      stepsBtn.click()
    })
    expect(card.dataset.sliding).toBe("true")
    await act(async () => {
      stepsBtn.click()
    })

    const nextBtn = host.querySelector<HTMLButtonElement>("footer .primary")!
    await act(async () => {
      nextBtn.click()
    })

    expect(card.dataset.sliding).toBe("true")
    expect(card.dataset.dir).toBe("next")
    expect(card.dataset.placement).toBe("right")
    expect(card.style.transform).not.toBe(step1Transform)
    expect(card.style.transform).toContain("translate3d(420px,")
    // Live region wrapper must remain persistent across step changes and menu toggles for screen readers.
    expect(host.querySelector('.tour-copy > [aria-live="polite"]') === liveRegion).toBe(true)

    // Queued async scroll event from scrollIntoView (~20ms later) must NOT cancel the active slide.
    await act(async () => {
      await Bun.sleep(20)
      window.dispatchEvent(new Event("scroll"))
    })
    expect(card.dataset.sliding).toBe("true")

    // Manual scroll after the 420ms transition grace window must snap cleanly without lag.
    await act(async () => {
      await Bun.sleep(440)
      window.dispatchEvent(new Event("scroll"))
    })
    expect(card.dataset.sliding).toBeUndefined()
    await act(async () => {
      await Bun.sleep(180)
    })
    expect(card.dataset.sliding).toBe("true")

    // Going back slides smoothly back toward Step 1.
    const backBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("footer button")).find(
      (b) => b.textContent === "Retour",
    )!
    await act(async () => {
      backBtn.click()
    })

    expect(card.dataset.sliding).toBe("true")
    expect(card.dataset.dir).toBe("back")
    expect(card.dataset.placement).toBe("floating")
    expect(card.style.transform).toBe(step1Transform)

    // Window resize disables sliding so resizing stays crisp, then re-enables once settled.
    await act(async () => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(card.dataset.sliding).toBeUndefined()
    await act(async () => {
      await Bun.sleep(180)
    })
    expect(card.dataset.sliding).toBe("true")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    pageEl.remove()
    buttonEl.remove()
    history.replaceState(null, "", prevUrl)
    Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true })
    Object.defineProperty(window, "innerHeight", { value: prevHeight, configurable: true })
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

test("delayed iframe Step 1 does not fly in on mount, and slow Step 2 arrival holds anchor and slides cleanly", async () => {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { Player } = await import("./TourPlayer")
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  const prevWidth = window.innerWidth
  const prevHeight = window.innerHeight
  const prevUrl = location.pathname + location.search
  globals.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true })
  Object.defineProperty(window, "innerHeight", { value: 860, configurable: true })
  history.replaceState(null, "", "/sellbird:home")

  const main = document.createElement("div")
  main.id = "ob-main"
  const frame = document.createElement("iframe")
  frame.dataset.tourFrame = "sellbird"
  frame.dataset.tourTab = "sellbird:home"
  const frameRect = {
    x: 240,
    y: 48,
    width: 1040,
    height: 812,
    top: 48,
    left: 240,
    right: 1280,
    bottom: 860,
    toJSON() {},
  } as DOMRect
  frame.getClientRects = () => [frameRect] as unknown as DOMRectList
  frame.getBoundingClientRect = () => frameRect
  let lastToken = ""
  const fakeWindow = {
    postMessage(msg: { type?: string; token?: string; stop?: boolean }) {
      if (msg?.type === "ob-tour-watch" && !msg.stop && msg.token) lastToken = msg.token
    },
  }
  Object.defineProperty(frame, "contentWindow", { value: fakeWindow })
  main.append(frame)

  const host = document.createElement("div")
  host.className = "ob-tour"
  document.body.append(main, host)
  const root = createRoot(host)

  const tour = {
    id: "plugin.sellbird.walkthrough",
    group: "plugins",
    plugin: "sellbird",
    version: 1,
    title: "Sellbird",
    steps: [
      { id: "s1", page: "/sellbird:home", target: "#hero", title: "Step 1", description: "Intro." },
      { id: "s2", page: "/sellbird:home", target: "#cta", title: "Step 2", description: "Action." },
    ],
  }

  const reportBoxes = async (boxes: number[][]) => {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow as unknown as Window,
          data: {
            source: "open-bot-frame",
            type: "ob-tour-report",
            token: lastToken,
            kind: "measure",
            boxes,
          },
        }),
      )
      await Bun.sleep(140)
    })
  }

  try {
    await act(async () => {
      root.render(
        <Player
          tour={tour}
          steps={tour.steps}
          mode="show"
          fr={false}
          go={() => {}}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      )
    })
    const card = host.querySelector<HTMLElement>(".tour-card")!
    // Even after waiting >30ms before the iframe reports Step 1's box, sliding must NOT arm yet.
    await act(async () => {
      await Bun.sleep(40)
    })
    expect(card.dataset.sliding).toBeUndefined()

    // Step 1 reports a target on the left inside the iframe -> renders settled without flying in.
    await reportBoxes([[20, 100, 140, 44]])
    expect(card.dataset.placement).toBe("right")
    const step1Transform = card.style.transform

    // After the post-settle double-rAF, sliding arms cleanly.
    await act(async () => {
      await Bun.sleep(50)
    })
    expect(card.dataset.sliding).toBe("true")

    // Advance to Step 2 and simulate a slow 700ms iframe arrival.
    const nextBtn = host.querySelector<HTMLButtonElement>("footer .primary")!
    await act(async () => {
      nextBtn.click()
    })
    await act(async () => {
      await Bun.sleep(700)
    })
    // Anchor and spotlight scrim stay calmly held during slow arrival (no corner jump or scrim flash).
    expect(card.style.transform).toBe(step1Transform)
    expect(card.dataset.sliding).toBe("true")
    expect(host.querySelector(".tour-art")).not.toBeNull()

    // Now Step 2 finally reports its box on the right side -> glides smoothly into left placement!
    await reportBoxes([[820, 220, 160, 44]])
    expect(card.dataset.sliding).toBe("true")
    expect(card.dataset.placement).toBe("left")
    expect(card.style.transform).not.toBe(step1Transform)
  } finally {
    await act(async () => root.unmount())
    main.remove()
    host.remove()
    history.replaceState(null, "", prevUrl)
    Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true })
    Object.defineProperty(window, "innerHeight", { value: prevHeight, configurable: true })
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

test("plugin tour keeps CSS selector fallback when Voice Companion is live and inspect picker resolves plugin iframe hits", async () => {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { Player } = await import("./TourPlayer")
  const { Tours } = await import("./Tours")
  const { matchesTourPage } = await import("./tour-targets")
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const prevUrl = location.pathname + location.search
  const originalFetch = globalThis.fetch

  // Encoded colon and trailing slash still match plugin tour routes.
  expect(
    matchesTourPage(
      { page: "/sellbird:home" },
      { pathname: "/sellbird%3Ahome/", search: "" } as Location,
    ),
  ).toBe(true)

  const main = document.createElement("div")
  main.id = "ob-main"
  const frame = document.createElement("iframe")
  frame.dataset.tourFrame = "sellbird"
  frame.dataset.tourTab = "sellbird:home"
  const frameRect = {
    x: 100,
    y: 40,
    width: 900,
    height: 700,
    top: 40,
    left: 100,
    right: 1000,
    bottom: 740,
    toJSON() {},
  } as DOMRect
  frame.getClientRects = () => [frameRect] as unknown as DOMRectList
  frame.getBoundingClientRect = () => frameRect
  const received: Array<Record<string, unknown>> = []
  const fakeWindow = {
    postMessage(msg: Record<string, unknown>) {
      received.push(msg)
    },
  }
  Object.defineProperty(frame, "contentWindow", { value: fakeWindow })
  main.append(frame)
  const host = document.createElement("div")
  document.body.append(main, host)
  history.replaceState(null, "", "/sellbird:home")
  const root = createRoot(host)

  const pluginTour = {
    id: "plugin.sellbird.walkthrough",
    group: "plugins",
    plugin: "sellbird",
    version: 1,
    title: "Sellbird",
    steps: [
      { id: "discover", page: "/sellbird:home", target: "#discover-run", title: "Discovery", description: "Run discovery." },
    ],
  }

  try {
    // 1. Live Voice Companion does NOT force strict=true on plugin-owned iframe steps,
    //    but personal tours targeting plugin frames MUST still send strict=true.
    await act(async () => {
      root.render(
        <Player
          tour={pluginTour}
          steps={pluginTour.steps}
          mode="show"
          live
          fr={false}
          go={() => {}}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      )
    })
    const watchMsg = received.find((m) => m.type === "ob-tour-watch" && !m.stop)
    expect(watchMsg).toBeDefined()
    expect(watchMsg?.strict).toBe(false)
    expect(watchMsg?.scroll).toBe(true)
    await act(async () => root.unmount())

    received.length = 0
    const personalRoot = createRoot(host)
    const personalPluginTour = {
      id: "personal.sellbird.guide",
      group: "personal",
      version: 1,
      title: "Personal Sellbird",
      steps: [
        { id: "s1", page: "/sellbird:home", target: "discover.city", title: "City", description: "Enter cities." },
      ],
    }
    await act(async () => {
      personalRoot.render(
        <Player
          tour={personalPluginTour}
          steps={personalPluginTour.steps}
          mode="guide"
          live
          fr={false}
          go={() => {}}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      )
    })
    expect(received.find((m) => m.type === "ob-tour-watch" && !m.stop)?.strict).toBe(true)
    await act(async () => personalRoot.unmount())

    // Stack cross-plugin tours MUST also enforce strict: true inside plugin iframes (no CSS selector fallback).
    received.length = 0
    const stackRoot = createRoot(host)
    const stackPluginTour = {
      id: "stack.market-desk.workflow",
      group: "stack",
      stack: "market-desk",
      version: 1,
      title: "Market Desk Workflow",
      steps: [
        { id: "s1", page: "/sellbird:home", target: "discover.city", title: "City", description: "Enter cities." },
      ],
    }
    await act(async () => {
      stackRoot.render(
        <Player
          tour={stackPluginTour}
          steps={stackPluginTour.steps}
          mode="guide"
          fr={false}
          go={() => {}}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      )
    })
    expect(received.find((m) => m.type === "ob-tour-watch" && !m.stop)?.strict).toBe(true)
    await act(async () => stackRoot.unmount())

    // 2. "What is this?" inspect picker sends ob-tour-inspect to the plugin iframe, ignores forged/stale hits,
    //    clears stale error alerts on valid picks, handles Escape cancel from iframe, and cleans up hidden frames.
    received.length = 0
    const highlightRequests: string[] = []
    const catalog = {
      tours: [pluginTour],
      progress: {},
      seen: ["welcome"],
      auto: false,
      fresh: false,
      team: false,
    }
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith("/api/tours?ui=highlight&q=")) {
        highlightRequests.push(decodeURIComponent(url.split("q=")[1] ?? ""))
        return Response.json({
          id: "target.plugin.sellbird.discover.city",
          group: "personal",
          version: 1,
          title: "City input",
          steps: [{ id: "help", page: "/sellbird:home", target: "discover.city", title: "City input", description: "Enter cities." }],
        })
      }
      if (url === "/api/tours") return Response.json(catalog)
      return Response.json({})
    }) as typeof fetch

    const toursRoot = createRoot(host)
    try {
      await act(async () => {
        toursRoot.render(
          <Tours
            me={{ id: "u1", email: "u@example.com", role: "admin", language: "en" } as Me}
            path="/sellbird:home"
            go={() => {}}
            plugins={[]}
          />,
        )
      })
      await act(async () => {
        window.dispatchEvent(new CustomEvent("ob-tour", { detail: { id: "library" } }))
        await Bun.sleep(20)
      })
      const inspectBtn = Array.from(document.querySelectorAll<HTMLButtonElement>(".ob-tour button")).find((b) =>
        b.textContent?.includes("What is this?"),
      )
      expect(inspectBtn).toBeDefined()
      await act(async () => {
        inspectBtn!.click()
        await Bun.sleep(20)
      })
      const startInspect = received.find((m) => m.type === "ob-tour-inspect" && m.active === true)
      expect(startInspect).toBeDefined()
      expect(typeof startInspect?.token).toBe("string")

      // Forged source and wrong token must be ignored.
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: {} as Window,
            data: { source: "open-bot-frame", type: "ob-tour-inspect-hit", token: startInspect!.token, target: "discover.city" },
          }),
        )
        window.dispatchEvent(
          new MessageEvent("message", {
            source: fakeWindow as unknown as Window,
            data: { source: "open-bot-frame", type: "ob-tour-inspect-hit", token: "stale-token", target: "discover.city" },
          }),
        )
        await Bun.sleep(20)
      })
      expect(highlightRequests).toEqual([])

      // Empty target sets the hint error, and a valid pick clears it cleanly!
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: fakeWindow as unknown as Window,
            data: { source: "open-bot-frame", type: "ob-tour-inspect-hit", token: startInspect!.token, target: "" },
          }),
        )
        await Bun.sleep(20)
      })
      expect(document.querySelector(".tour-error")?.textContent).toContain("Select an outlined control")

      // Hide the frame right before resolving so cleanup must still deactivate the previously notified frame.
      frame.getClientRects = () => [] as unknown as DOMRectList
      await act(async () => {
        // Restore visibility for the hit delivery, then hide before unmount/exit cleanup runs.
        frame.getClientRects = () => [frameRect] as unknown as DOMRectList
        window.dispatchEvent(
          new MessageEvent("message", {
            source: fakeWindow as unknown as Window,
            data: {
              source: "open-bot-frame",
              type: "ob-tour-inspect-hit",
              token: startInspect!.token,
              target: "discover.city",
            },
          }),
        )
        frame.getClientRects = () => [] as unknown as DOMRectList
        await Bun.sleep(40)
      })
      expect(highlightRequests).toEqual(["plugin.sellbird.discover.city"])
      const stopInspect = received.find((m) => m.type === "ob-tour-inspect" && m.active === false && m.token === startInspect!.token)
      expect(stopInspect).toBeDefined()
      expect(document.querySelector(".tour-error")).toBeNull()
      expect(document.querySelector(".tour-card")?.textContent).toContain("City input")
    } finally {
      await act(async () => toursRoot.unmount())
    }

    // 3. Stack tour with missingPlugins cannot be launched via ob-tour and shows Re-sync action in library.
    const missingCatalog = {
      tours: [
        {
          id: "stack.broken-desk.workflow",
          group: "stack",
          stack: "broken-desk",
          missingPlugins: ["sellbird"],
          version: 1,
          title: "Broken Stack Tour",
          steps: [
            { id: "s1", page: "/sellbird:home", title: "Home", description: "Open Sellbird." },
          ],
        },
      ],
      progress: {},
      seen: ["welcome"],
      auto: false,
      fresh: false,
      team: false,
    }
    globalThis.fetch = (async () => Response.json(missingCatalog)) as unknown as typeof fetch
    let navigatedTo = ""
    const brokenRoot = createRoot(host)
    try {
      await act(async () => {
        brokenRoot.render(
          <Tours
            me={{ id: "u1", role: "user", language: "en", email: "u@example.com" } as never}
            path="/apps"
            go={(dest) => {
              navigatedTo = dest
            }}
            plugins={[]}
          />,
        )
      })
      await act(async () => {
        window.dispatchEvent(new CustomEvent("ob-tour", { detail: { id: "stack.broken-desk.workflow" } }))
        await Bun.sleep(30)
      })
      expect(document.querySelector(".tour-error")?.textContent).toContain("sellbird")
      const topicBtn = document.querySelector<HTMLButtonElement>(".tour-topic")
      expect(topicBtn?.disabled).toBe(true)
      const resyncBtn = Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Re-sync stack"),
      )
      expect(resyncBtn).toBeDefined()
      await act(async () => {
        resyncBtn!.click()
      })
      expect(navigatedTo).toBe("/config/plugins?tab=stacks")
    } finally {
      await act(async () => brokenRoot.unmount())
    }
  } finally {
    globalThis.fetch = originalFetch
    main.remove()
    host.remove()
    history.replaceState(null, "", prevUrl)
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

test("switching pages shows the navigation trail, flags page switches, and illuminates sidebar + rail + mobile nav landmarks", async () => {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { Player } = await import("./TourPlayer")
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  const prevWidth = window.innerWidth
  const prevHeight = window.innerHeight
  const prevUrl = location.pathname + location.search
  globals.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true })
  Object.defineProperty(window, "innerHeight", { value: 860, configurable: true })

  const mockRect = (
    el: HTMLElement,
    rect: { x: number; y: number; width: number; height: number },
  ) => {
    const domRect = {
      ...rect,
      top: rect.y,
      left: rect.x,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
      toJSON() {},
    } as DOMRect
    el.getBoundingClientRect = () => domRect
    el.getClientRects = () => [domRect] as unknown as DOMRectList
  }

  const header = document.createElement("header")
  header.className = "ob-header"
  const menuBtn = document.createElement("button")
  menuBtn.dataset.obNavTrigger = "true"
  mockRect(menuBtn, { x: 8, y: 8, width: 40, height: 40 })
  header.append(menuBtn)

  const sidebar = document.createElement("aside")
  sidebar.className = "ob-sidebar"
  mockRect(sidebar, { x: 0, y: 64, width: 264, height: 796 })

  const navHome = document.createElement("a")
  navHome.dataset.obNav = "home"
  mockRect(navHome, { x: 10, y: 74, width: 244, height: 38 })

  const navChat = document.createElement("a")
  navChat.dataset.obNav = "workspace:chat"
  mockRect(navChat, { x: 10, y: 116, width: 244, height: 38 })

  const navConfig = document.createElement("a")
  navConfig.dataset.obNav = "config"
  mockRect(navConfig, { x: 10, y: 310, width: 244, height: 38 })

  const sideContext = document.createElement("div")
  sideContext.className = "ob-side-context"
  mockRect(sideContext, { x: 10, y: 380, width: 244, height: 300 })

  const subSkills = document.createElement("a")
  subSkills.dataset.obNavSub = "skills"
  mockRect(subSkills, { x: 16, y: 430, width: 230, height: 30 })
  let subScrolled = false
  subSkills.scrollIntoView = () => {
    subScrolled = true
  }
  sideContext.append(subSkills)
  sidebar.append(navHome, navChat, navConfig, sideContext)

  const makeTarget = (name: string) => {
    const el = document.createElement("div")
    el.dataset.obTour = name
    mockRect(el, { x: 340, y: 180, width: 220, height: 44 })
    return el
  }
  const tHome = makeTarget("home.prompt")
  const tChat = makeTarget("chat.write")
  const tSkills = makeTarget("skill.new")

  const host = document.createElement("div")
  host.className = "ob-tour"
  document.body.append(header, sidebar, tHome, tChat, tSkills, host)
  history.replaceState(null, "", "/")
  const root = createRoot(host)

  const tour = {
    id: "openbot.test-nav",
    group: "start",
    version: 1,
    title: { en: "Navigation tour", fr: "Visite de navigation" },
    steps: [
      { id: "s1", page: "/", target: "home.prompt", title: "Start", description: "On home." },
      { id: "s2", page: "/chat", target: "chat.write", title: "Chat", description: "On chat." },
      { id: "s3", page: "/config/skills", target: "skill.new", title: "Skills", description: "On skills." },
    ],
  }

  try {
    await act(async () => {
      root.render(
        <Player
          tour={tour}
          steps={tour.steps}
          origin="/"
          mode="guide"
          uiFr={true}
          fr={false}
          go={(dest) => history.replaceState(null, "", dest)}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      )
      await Bun.sleep(40)
    })

    // Step 1: same page as origin -> location shows Accueil (Home) without switched flag, sidebar Home illuminated.
    const loc1 = host.querySelector<HTMLElement>(".tour-location")!
    expect(loc1).not.toBeNull()
    expect(loc1.dataset.pageSwitched).toBeUndefined()
    expect(loc1.querySelector("ol.tour-location-trail")).not.toBeNull()
    expect(loc1.textContent).toContain("Accueil")
    expect(loc1.textContent).toContain("Home")
    expect(host.querySelectorAll(".tour-cut-nav").length).toBe(1)
    expect(host.querySelectorAll(".tour-nav-ring").length).toBe(1)
    expect(host.querySelector(".tour-nav-ring-switched")).toBeNull()

    // Advance to Step 2 (/chat): switched page banner + arrival nav ring on Conversations.
    await act(async () => {
      host.querySelector<HTMLButtonElement>("footer .primary")?.click()
      await Bun.sleep(160)
    })
    const loc2 = host.querySelector<HTMLElement>(".tour-location")!
    expect(loc2.dataset.pageSwitched).toBe("true")
    expect(loc2.textContent).toContain("Switched page")
    expect(loc2.textContent).toContain("Conversations")
    expect(host.querySelectorAll(".tour-nav-ring-switched").length).toBe(1)

    // Advance to Step 3 (/config/skills): shows real shell labels + English gloss and illuminates BOTH Settings and Skills.
    await act(async () => {
      host.querySelector<HTMLButtonElement>("footer .primary")?.click()
      await Bun.sleep(180)
    })
    const loc3 = host.querySelector<HTMLElement>(".tour-location")!
    expect(loc3.dataset.pageSwitched).toBe("true")
    expect(loc3.textContent).toContain("Paramètres")
    expect(loc3.textContent).toContain("Settings")
    expect(loc3.textContent).toContain("Assistant")
    expect(loc3.textContent).toContain("Compétences")
    expect(loc3.textContent).toContain("Skills")
    expect(subScrolled).toBe(true)
    expect(host.querySelectorAll(".tour-cut-nav").length).toBe(2)
    expect(host.querySelectorAll(".tour-nav-ring-switched").length).toBe(2)

    // Collapsed rail shows the two-line callout with non-truncating destination leaf beside the highlighted icon.
    sidebar.classList.add("ob-rail")
    mockRect(sidebar, { x: 0, y: 64, width: 64, height: 796 })
    mockRect(navConfig, { x: 8, y: 310, width: 48, height: 38 })
    await act(async () => {
      window.dispatchEvent(new Event("resize"))
      await Bun.sleep(180)
    })
    const callout = host.querySelector<HTMLElement>(".tour-nav-callout")
    expect(callout).not.toBeNull()
    expect(callout?.querySelector(".tour-nav-callout-parent")?.textContent).toBe(
      "Paramètres › Assistant",
    )
    expect(callout?.querySelector(".tour-nav-callout-leaf")?.textContent).toBe(
      "Compétences (Skills)",
    )

    // "All steps" table of contents shows each step's UI-accurate page trail for multi-page tours.
    const allStepsBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>(".tour-links button"),
    ).find((b) => b.textContent === "All steps")!
    await act(async () => {
      allStepsBtn.click()
    })
    const pageLabels = Array.from(host.querySelectorAll(".tour-option-page")).map(
      (el) => el.textContent,
    )
    expect(pageLabels).toEqual([
      "Accueil (Home)",
      "Conversations",
      "Paramètres (Settings) › Assistant › Compétences (Skills)",
    ])
    await act(async () => {
      allStepsBtn.click()
    })

    // Mobile viewport hides sidebar, omits Settings group heading for compactness, prefixes Menu ›, illuminates header menu button, and shows nested top orientation pill.
    sidebar.getClientRects = () => [] as unknown as DOMRectList
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true })
    await act(async () => {
      window.dispatchEvent(new Event("resize"))
      await Bun.sleep(180)
    })
    const mobileLoc = host.querySelector<HTMLElement>(".tour-location")!
    expect(mobileLoc.textContent).toContain("Menu")
    expect(mobileLoc.textContent).toContain("Paramètres")
    expect(mobileLoc.textContent).not.toContain("Assistant")
    expect(mobileLoc.textContent).toContain("Compétences")
    expect(host.querySelectorAll(".tour-cut-nav").length).toBe(1)
    const mobilePill = host.querySelector<HTMLElement>(".tour-mobile-nav-pill")
    expect(mobilePill).not.toBeNull()
    expect(mobilePill?.textContent).toContain("Menu › Paramètres › ")
    expect(mobilePill?.textContent).toContain("Compétences (Skills)")

    // Opening the mobile navigation Drawer compacts the bottom sheet to a slim peek button,
    // clears --tour-room, ignores Escape so the Drawer can close without aborting the tour,
    // and suppresses the background scrim so all drawer links stay unobstructed.
    const drawer = document.createElement("div")
    drawer.setAttribute("aria-label", "Navigation")
    mockRect(drawer, { x: 0, y: 0, width: 300, height: 860 })
    const dConfig = document.createElement("a")
    dConfig.dataset.obNav = "config"
    mockRect(dConfig, { x: 12, y: 200, width: 270, height: 38 })
    const dSkills = document.createElement("a")
    dSkills.dataset.obNavSub = "skills"
    mockRect(dSkills, { x: 18, y: 420, width: 260, height: 30 })
    drawer.append(dConfig, dSkills)
    document.body.append(drawer)
    try {
      await act(async () => {
        await Bun.sleep(180)
      })
      expect(host.querySelector(".tour-drawer-peek")).not.toBeNull()
      expect(host.querySelector(".tour-card")).toBeNull()
      expect(host.querySelector("rect[mask='url(#tour-cut)']")).toBeNull()
      expect(host.querySelectorAll(".tour-nav-ring").length).toBe(2)
      expect(document.documentElement.style.getPropertyValue("--tour-room")).toBe("")

      // Pressing Escape while the Drawer is open must NOT end the tour.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
        await Bun.sleep(20)
      })
      expect(host.querySelector(".tour-drawer-peek")).not.toBeNull()
    } finally {
      drawer.remove()
    }
  } finally {
    await act(async () => root.unmount())
    header.remove()
    sidebar.remove()
    tHome.remove()
    tChat.remove()
    tSkills.remove()
    host.remove()
    history.replaceState(null, "", prevUrl)
    Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true })
    Object.defineProperty(window, "innerHeight", { value: prevHeight, configurable: true })
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

test("highlight mode suppresses navigation noise, while manual off-page steps illuminate the destination sidebar item", async () => {
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { Player } = await import("./TourPlayer")
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  const prevWidth = window.innerWidth
  const prevHeight = window.innerHeight
  const prevUrl = location.pathname + location.search
  globals.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true })
  Object.defineProperty(window, "innerHeight", { value: 860, configurable: true })

  const mockRect = (
    el: HTMLElement,
    rect: { x: number; y: number; width: number; height: number },
  ) => {
    const domRect = {
      ...rect,
      top: rect.y,
      left: rect.x,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
      toJSON() {},
    } as DOMRect
    el.getBoundingClientRect = () => domRect
    el.getClientRects = () => [domRect] as unknown as DOMRectList
  }

  const sidebar = document.createElement("aside")
  sidebar.className = "ob-sidebar"
  mockRect(sidebar, { x: 0, y: 64, width: 264, height: 796 })
  const navAuto = document.createElement("a")
  navAuto.dataset.obNav = "automations"
  mockRect(navAuto, { x: 10, y: 196, width: 244, height: 38 })
  sidebar.append(navAuto)
  const target = document.createElement("div")
  target.dataset.obTour = "job.new"
  mockRect(target, { x: 340, y: 160, width: 160, height: 40 })
  const host = document.createElement("div")
  host.className = "ob-tour"
  document.body.append(sidebar, target, host)
  history.replaceState(null, "", "/automations")

  const tour = {
    id: "openbot.auto-test",
    group: "work",
    version: 1,
    title: "Automations",
    steps: [
      { id: "s1", page: "/automations", target: "job.new", title: "New", description: "Create a task." },
    ],
  }

  try {
    // 1. Highlight ("What is this?") hides location chrome and nav rings.
    const r1 = createRoot(host)
    await act(async () => {
      r1.render(
        <Player
          tour={tour}
          steps={tour.steps}
          mode="explore"
          highlight
          fr={false}
          go={() => {}}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      )
      await Bun.sleep(60)
    })
    expect(host.querySelector(".tour-location")).toBeNull()
    expect(host.querySelector(".tour-nav-ring")).toBeNull()
    await act(async () => r1.unmount())

    // 2. Manual navigation step while user is STILL on "/" actively illuminates Automations in the sidebar.
    target.remove()
    history.replaceState(null, "", "/")
    const manualTour = {
      ...tour,
      steps: [
        { id: "s1", page: "/automations", target: "job.new", navigate: "manual" as const, title: "New", description: "Open automations." },
      ],
    }
    const r2 = createRoot(host)
    await act(async () => {
      r2.render(
        <Player
          tour={manualTour}
          steps={manualTour.steps}
          origin="/"
          mode="guide"
          fr={false}
          go={() => {}}
          save={() => {}}
          browse={() => {}}
          end={() => {}}
        />,
      )
      await Bun.sleep(60)
    })
    expect(host.querySelectorAll(".tour-nav-ring").length).toBe(1)
    expect(host.querySelector("rect[mask='url(#tour-cut)']")).toBeNull()
    await act(async () => r2.unmount())

    // 3. Mobile Explore mode also yields to .tour-drawer-peek when the user opens the Navigation Drawer.
    sidebar.getClientRects = () => [] as unknown as DOMRectList
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true })
    history.replaceState(null, "", "/automations")
    let ended = false
    const r3 = createRoot(host)
    const exploreDrawer = document.createElement("div")
    exploreDrawer.setAttribute("aria-label", "Navigation")
    mockRect(exploreDrawer, { x: 0, y: 0, width: 300, height: 860 })
    document.body.append(exploreDrawer)
    try {
      await act(async () => {
        r3.render(
          <Player
            tour={tour}
            steps={tour.steps}
            mode="explore"
            fr={false}
            go={() => {}}
            save={() => {}}
            browse={() => {}}
            end={() => {
              ended = true
            }}
          />,
        )
        await Bun.sleep(60)
      })
      expect(host.querySelector(".tour-drawer-peek")).not.toBeNull()
      expect(host.querySelector(".tour-card")).toBeNull()
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
        await Bun.sleep(20)
      })
      expect(ended).toBe(false)
      await act(async () => r3.unmount())
    } finally {
      exploreDrawer.remove()
    }
  } finally {
    sidebar.remove()
    target.remove()
    host.remove()
    history.replaceState(null, "", prevUrl)
    Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true })
    Object.defineProperty(window, "innerHeight", { value: prevHeight, configurable: true })
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})
