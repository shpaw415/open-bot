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
