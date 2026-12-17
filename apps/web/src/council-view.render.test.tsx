import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { describe, expect, test } from "bun:test"
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup as renderMarkup } from "react-dom/server"
import { QuestionsProvider } from "./AgentQuestions"
import { patchSearch, searchParam } from "./back-nav"
import {
  type CouncilData,
  CouncilGroupSwitcher,
  CouncilOverlay,
  CouncilPane,
  CouncilRail,
  CouncilStrip,
  CouncilTimeline,
  councilRunningIds,
  councilSwitchPatch,
  memberMetaText,
} from "./CouncilView"
import type { ChatMessage, ChatPart, StreamEvent } from "./chat-view"
import { ConversationsProvider } from "./conversations"

const renderToStaticMarkup = (node: ReactNode) =>
  renderMarkup(
    <ConversationsProvider identity="test-user">{node}</ConversationsProvider>,
  )

const data: CouncilData = {
  id: "c1",
  name: "auth-review",
  createdAt: 1,
  members: [
    {
      sessionId: "s1",
      role: "reviewer",
      title: "worker: reviewer-alice",
      createdAt: 1,
    },
    {
      sessionId: "s2",
      role: "implementer",
      title: "worker: builder-bob",
      createdAt: 2,
    },
  ],
  subagents: [
    { sessionId: "s3", parentId: "s1", title: "worker: scout", createdAt: 3 },
  ],
}

const baseProps = {
  data,
  selectedId: "s1",
  statusOf: (sessionId: string) =>
    sessionId === "s1" ? { type: "running" } : { type: "idle" },
  onClose: () => {},
  onSelect: () => {},
  subscribe: (_listener: (event: StreamEvent) => void) => () => {},
  live: false,
}

describe("memberMetaText", () => {
  test("joins role, persona, model, and effort picks", () => {
    expect(
      memberMetaText({
        sessionId: "s1",
        role: "Reviewer",
        title: "worker:Token storage",
        createdAt: 1,
        persona: "Software manager",
        model: "prov/reasoner",
        effort: "high",
      }),
    ).toBe("Reviewer · Software manager · prov/reasoner · effort: high")
  })

  test("defaults stay invisible and role-as-label is not repeated", () => {
    expect(
      memberMetaText({
        sessionId: "s1",
        role: "Reviewer",
        title: "",
        createdAt: 1,
      }),
    ).toBe("")
    expect(
      memberMetaText({
        sessionId: "s1",
        role: "",
        title: "worker:Scan",
        createdAt: 1,
        model: "prov/plain",
      }),
    ).toBe("prov/plain")
  })
})

describe("CouncilOverlay — render", () => {
  test("mobile renders the chip strip above a full-width transcript", () => {
    const html = renderToStaticMarkup(<CouncilOverlay {...baseProps} mobile />)
    expect(html).toContain("ob-council-strip")
    // Strip order: members first, subagents last.
    const alice = html.indexOf("reviewer-alice")
    const bob = html.indexOf("builder-bob")
    const scout = html.indexOf("scout")
    expect(alice).toBeGreaterThanOrEqual(0)
    expect(bob).toBeGreaterThan(alice)
    expect(scout).toBeGreaterThan(bob)
    expect(html).toContain("Subagents")
  })

  test("desktop keeps the rail + transcript row without the strip", () => {
    const html = renderToStaticMarkup(
      <CouncilOverlay {...baseProps} mobile={false} />,
    )
    expect(html).not.toContain("ob-council-strip")
    expect(html).toContain("reviewer-alice")
    expect(html).toContain("builder-bob")
  })

  const groups = [
    { name: "auth-review", members: 2, running: 1 },
    { name: "perf-check", members: 3, running: 0 },
  ]

  test("council groups render above the members so switching stays in the viewer", () => {
    for (const mobile of [false, true]) {
      const html = renderToStaticMarkup(
        <CouncilOverlay
          {...baseProps}
          mobile={mobile}
          councils={groups}
          selectedCouncilName="auth-review"
          onSelectCouncil={() => {}}
        />,
      )
      expect(html).toContain("ob-council-groups")
      // Group order first, member group below it (rail or chip strip).
      const group = html.indexOf("perf-check")
      const member = html.indexOf("reviewer-alice")
      expect(group).toBeGreaterThanOrEqual(0)
      expect(member).toBeGreaterThan(group)
      // The open council is the pressed chip; the other stays switchable.
      expect(html).toContain('aria-pressed="true"')
      expect(html).toContain('aria-pressed="false"')
    }
  })

  test("the desktop pane puts the groups over the member rail too", () => {
    const html = renderToStaticMarkup(
      <CouncilPane
        {...baseProps}
        mobile={false}
        width={1200}
        paneRef={() => {}}
        onFullscreen={() => {}}
        onDrag={() => {}}
        councils={groups}
        selectedCouncilName="perf-check"
        onSelectCouncil={() => {}}
      />,
    )
    expect(html).toContain("ob-council-groups")
    expect(html.indexOf("auth-review · 2")).toBeLessThan(
      html.indexOf("reviewer-alice"),
    )
  })

  test("a single council needs no switcher", () => {
    const html = renderToStaticMarkup(
      <CouncilGroupSwitcher
        councils={[{ name: "auth-review", members: 2, running: 0 }]}
        selectedName="auth-review"
        onSelect={() => {}}
      />,
    )
    expect(html).toBe("")
    const overlay = renderToStaticMarkup(
      <CouncilOverlay {...baseProps} mobile={false} />,
    )
    expect(overlay).not.toContain("ob-council-groups")
  })

  test("group switch patch moves ?council= and clears the old member", () => {
    // The viewer syncs the open council from ?council= (Workspace), so a
    // group switch that only changed local state would be reverted by
    // that sync. The patch must carry the new council and drop the
    // previous council's member, leaving other params alone.
    const next = patchSearch(
      "?thread=t1&council=auth-review&member=s1",
      councilSwitchPatch("perf-check"),
    )
    expect(searchParam(next, "council")).toBe("perf-check")
    expect(searchParam(next, "member")).toBe("")
    expect(searchParam(next, "thread")).toBe("t1")
    // Many councils: every group stays a switchable chip, one pressed.
    const many = Array.from({ length: 6 }, (_, i) => ({
      name: `team-${i + 1}`,
      members: i + 1,
      running: 0,
    }))
    const html = renderToStaticMarkup(
      <CouncilGroupSwitcher
        councils={many}
        selectedName="team-1"
        onSelect={() => {}}
      />,
    )
    for (const group of many) expect(html).toContain(group.name)
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1)
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(5)
  })

  test("stop button shows only with a handler and a running member", () => {
    const stop = async () => {}
    // baseProps has s1 running: both surfaces offer the stop.
    const overlay = renderToStaticMarkup(
      <CouncilOverlay {...baseProps} mobile={false} onStop={stop} />,
    )
    expect(overlay).toContain("Stop council")
    const pane = renderToStaticMarkup(
      <CouncilPane
        {...baseProps}
        mobile={false}
        width={420}
        paneRef={() => {}}
        onFullscreen={() => {}}
        onDrag={() => {}}
        onStop={stop}
      />,
    )
    expect(pane).toContain("Stop council")
    // Nobody running: nothing to stop.
    const idle = renderToStaticMarkup(
      <CouncilOverlay
        {...baseProps}
        mobile={false}
        statusOf={() => ({ type: "idle" })}
        onStop={stop}
      />,
    )
    expect(idle).not.toContain("Stop council")
    // No handler wired (read-only embed): no dead button.
    const unwired = renderToStaticMarkup(
      <CouncilOverlay {...baseProps} mobile={false} />,
    )
    expect(unwired).not.toContain("Stop council")
  })

  test("councilRunningIds collects running members then subagents", () => {
    expect(councilRunningIds(data, baseProps.statusOf)).toEqual(["s1"])
    expect(
      councilRunningIds(data, (id) =>
        id === "s2" || id === "s3" ? { type: "busy" } : { type: "idle" },
      ),
    ).toEqual(["s2", "s3"])
    expect(councilRunningIds(data, () => undefined)).toEqual([])
  })

  test("mobile strip says so when the council has no members", () => {
    const html = renderToStaticMarkup(
      <CouncilOverlay
        {...baseProps}
        data={{ ...data, members: [], subagents: [] }}
        mobile
      />,
    )
    expect(html).toContain("No members in this council.")
  })
})

const userMsg = (id: string, text: string, at: number): ChatMessage => ({
  info: { id, role: "user", time: { created: at } },
  parts: [{ type: "text", text }],
})

const assistantMsg = (
  id: string,
  created: number,
  completed: number | undefined,
  parts: ChatPart[],
): ChatMessage => ({
  info: {
    id,
    role: "assistant",
    time: completed ? { created, completed } : { created },
  },
  parts,
})

const toolPart = (name: string, title?: string): ChatPart => ({
  type: "tool",
  tool: name,
  state: { status: "completed", ...(title ? { title } : {}) },
})

describe("CouncilTimeline — main-thread parity", () => {
  const messages = [
    userMsg("u1", "review the auth code", 1_000),
    assistantMsg("a1", 2_000, 5_000, [
      toolPart("read", "src/auth.ts"),
      { type: "text", text: "checking" },
    ]),
    assistantMsg("a2", 5_500, 62_000, [
      toolPart("grep", "token"),
      { type: "text", text: "found it" },
    ]),
  ]

  test("renders the main thread's bubbles with a per-turn work row", () => {
    const html = renderToStaticMarkup(
      <CouncilTimeline messages={messages} startUserCount={0} />,
    )
    // Same bubble DOM as Workspace's MessageBubble.
    expect(html).toContain("ob-msg ob-msg-user")
    expect(html).toContain("ob-bubble ob-bubble-user")
    expect(html).toContain("ob-msg ob-msg-assistant")
    expect(html).toContain("ob-bubble ob-bubble-assistant")
    expect(html).toContain("ob-msg-meta")
    // Burst merging: the two assistant replies are one bubble.
    expect(html.match(/ob-msg-assistant/g)).toHaveLength(1)
    expect(html).toContain("checking")
    expect(html).toContain("found it")
    // Tool work the old transcript dropped: one summary row for the turn.
    expect(html).toContain("ob-work-head")
    expect(html).toContain("2 étapes")
    // The work row lands after its turn's bubble, like the main log.
    expect(html.indexOf("found it")).toBeLessThan(html.indexOf("ob-work"))
  })

  test("a tool-only live turn still shows its running work row", () => {
    const html = renderToStaticMarkup(
      <CouncilTimeline
        messages={[
          userMsg("u1", "scan", 1_000),
          assistantMsg("a1", 2_000, undefined, [toolPart("bash", "ls")]),
        ]}
        startUserCount={0}
        running
      />,
    )
    expect(html).not.toContain("ob-msg-assistant")
    expect(html).toContain("ob-work-head")
    expect(html).toContain("En cours")
    expect(html).toContain("ob-work-dot")
  })

  test("attached images render inside the bubble, not dropped", () => {
    const html = renderToStaticMarkup(
      <CouncilTimeline
        messages={[
          assistantMsg("a1", 2_000, 3_000, [
            {
              type: "file",
              mime: "image/png",
              url: "data:image/png;base64,iVBORw0KGgo=",
            },
          ]),
        ]}
        startUserCount={0}
      />,
    )
    expect(html).toContain("data:image/png;base64")
  })
})

const paneProps = {
  ...baseProps,
  paneRef: () => {},
  onFullscreen: () => {},
  onDrag: () => {},
}

const renderPane = (width: number, mobile = false) =>
  renderToStaticMarkup(
    <CouncilPane {...paneProps} mobile={mobile} width={width} />,
  )

describe("CouncilPane — its format follows its own width", () => {
  test("a phone-narrow pane is in the strip format from the first render", () => {
    // The styled width seeds the measurement: nothing has been measured
    // yet (static markup runs no effect), exactly like the paint that
    // opens the pane — and the strip is already there.
    const html = renderPane(420)
    expect(html).toContain("ob-council-strip")
    expect(html).toContain("ob-council-narrow")
    expect(html).not.toContain("ob-council-rail")
  })

  test("the boundary is the mobile breakpoint, inclusive", () => {
    expect(renderPane(899)).toContain("ob-council-strip")
    expect(renderPane(899)).not.toContain("ob-council-rail")
    const wide = renderPane(900)
    expect(wide).toContain("ob-council-rail")
    expect(wide).not.toContain("ob-council-strip")
    expect(wide).not.toContain("ob-council-narrow")
  })

  test("a small-screen workspace forces the strip whatever the width", () => {
    const html = renderPane(1600, true)
    expect(html).toContain("ob-council-strip")
    expect(html).toContain("ob-council-narrow")
  })
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function flush(ms = 20) {
  await act(async () => {
    await sleep(ms)
  })
}

type RoCallback = (entries: unknown[], observer: unknown) => void

class FakeResizeObserver {
  static callbacks = new Set<RoCallback>()
  #cb: RoCallback
  constructor(cb: RoCallback) {
    this.#cb = cb
    FakeResizeObserver.callbacks.add(cb)
  }
  observe() {}
  unobserve() {}
  disconnect() {
    FakeResizeObserver.callbacks.delete(this.#cb)
  }
  static fire() {
    for (const cb of [...FakeResizeObserver.callbacks]) cb([], {})
  }
}

/** Script every element's clientWidth and the ResizeObserver. Restores. */
function stubPaneWidth(getWidth: () => number): () => void {
  const proto = window.HTMLElement.prototype
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    proto,
    "clientWidth",
  )
  const originalRo = (globalThis as any).ResizeObserver
  Object.defineProperty(proto, "clientWidth", {
    configurable: true,
    get: getWidth,
  })
  ;(globalThis as any).ResizeObserver = FakeResizeObserver
  return () => {
    if (originalDescriptor)
      Object.defineProperty(proto, "clientWidth", originalDescriptor)
    else delete (proto as any).clientWidth
    ;(globalThis as any).ResizeObserver = originalRo
  }
}

/** The text-only element carrying exactly this text, if any. */
function leafWithText(root: ParentNode, text: string): Element | null {
  for (const el of root.querySelectorAll("*")) {
    if (el.children.length === 0 && el.textContent?.trim() === text) return el
  }
  return null
}

describe("CouncilPane — resizing the split", () => {
  test("keyboard resizes within budget and loading keeps the fullscreen target", async () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    const sizes: number[] = []
    const render = (loaded: boolean) =>
      act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <CouncilPane
              {...paneProps}
              data={loaded ? paneProps.data : null}
              selectedId="nobody"
              mobile={false}
              width={420}
              maxWidth={430}
              onResize={(w) => sizes.push(w)}
              maximized={loaded}
            />
          </ConversationsProvider>,
        )
      })
    try {
      await render(false)
      const target = container.querySelector(".ob-council-pane")
      const divider = container.querySelector('[role="separator"]')
      for (const key of ["ArrowLeft", "ArrowRight", "Home", "End"]) {
        divider?.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true }),
        )
      }
      expect(sizes).toEqual([430, 400, 280, 430])
      await render(true)
      expect(container.querySelector(".ob-preview-overlay")).toBe(target)
      expect(container.textContent).toContain("Restore")
      await render(false)
      expect(container.querySelector(".ob-council-pane")).toBe(target)
    } finally {
      await act(async () => root.unmount())
    }
  })
  test("crossing the breakpoint swaps the rail for the strip without remounting the transcript", async () => {
    const placeholder = "Select a member to see what it is doing."
    let paneWidth = 1200
    const restore = stubPaneWidth(() => paneWidth)
    const container = document.createElement("div")
    document.body.appendChild(container)
    let root: Root | null = null
    await act(async () => {
      root = createRoot(container)
      root.render(
        <ConversationsProvider identity="test-user">
          <CouncilPane
            {...paneProps}
            selectedId="nobody"
            mobile={false}
            width={1200}
          />
        </ConversationsProvider>,
      )
    })
    await flush()
    const resize = async (width: number) => {
      paneWidth = width
      await act(async () => {
        FakeResizeObserver.fire()
      })
      await flush()
    }
    try {
      expect(container.querySelector(".ob-council-rail")).not.toBeNull()
      const transcript = leafWithText(container, placeholder)
      if (!transcript) throw new Error("the pane shows no transcript slot")

      // Dragged small while the window stays wide: strip format, and the
      // transcript keeps its node (a remount would drop loaded pages).
      await resize(420)
      expect(container.querySelector(".ob-council-rail")).toBeNull()
      expect(container.querySelector(".ob-council-strip")).not.toBeNull()
      expect(container.querySelector(".ob-preview-pane")?.className).toContain(
        "ob-council-narrow",
      )
      expect(transcript.isConnected).toBe(true)
      expect(leafWithText(container, placeholder)).toBe(transcript)

      // Dragged wide again: the rail returns around the same transcript.
      await resize(1300)
      expect(container.querySelector(".ob-council-rail")).not.toBeNull()
      expect(container.querySelector(".ob-council-strip")).toBeNull()
      expect(leafWithText(container, placeholder)).toBe(transcript)
    } finally {
      await act(async () => root?.unmount())
      container.remove()
      restore()
    }
  })
})

describe("CouncilPane — UI/UX enhancements", () => {
  const richData: CouncilData = {
    id: "c2",
    name: "security-audit",
    createdAt: 1,
    members: [
      {
        sessionId: "s1",
        role: "Security reviewer",
        title: "worker: reviewer-alice",
        createdAt: 1,
        persona: "AppSec",
        model: "anthropic/claude-opus",
        effort: "high",
      },
      {
        sessionId: "s2",
        role: "Builder",
        title: "worker: builder-bob",
        createdAt: 2,
      },
    ],
    subagents: [
      {
        sessionId: "s3",
        parentId: "s1",
        title: "worker: token-scout",
        createdAt: 3,
      },
    ],
  }

  test("compact 420px pane keeps member metadata, status badge, aria-pressed, and high-contrast selected dot", () => {
    const html = renderToStaticMarkup(
      <CouncilPane
        {...paneProps}
        data={richData}
        selectedId="s1"
        mobile={false}
        width={420}
        onStopMember={async () => {}}
      />,
    )
    expect(html).toContain("ob-council-member-bar")
    expect(html).toContain(
      "Security reviewer · AppSec · anthropic/claude-opus · effort: high",
    )
    expect(html).toContain("Working")
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('aria-pressed="false"')
    expect(html).toContain("ob-council-dot-selected")
    expect(html).toContain('aria-label="Stop reviewer-alice"')
  })

  test("subagent lineage links back to its parent member in the member bar and rail", async () => {
    const picked: string[] = []
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <CouncilPane
              {...paneProps}
              data={richData}
              selectedId="s3"
              mobile={false}
              width={1100}
              onSelect={(id) => picked.push(id)}
            />
          </ConversationsProvider>,
        )
      })
      expect(container.querySelector(".ob-council-rail")?.textContent).toContain(
        "↳ reviewer-alice",
      )
      const parentBtn = container.querySelector<HTMLButtonElement>(
        ".ob-council-parent-link",
      )
      expect(parentBtn?.textContent).toContain("Subagent of reviewer-alice")
      await act(async () => {
        parentBtn?.click()
      })
      expect(picked).toEqual(["s1"])
    } finally {
      await act(async () => root.unmount())
    }
  })

  test("Stop council requires a second confirmation click and Escape disarms it", async () => {
    let calls = 0
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <CouncilPane
              {...paneProps}
              data={richData}
              selectedId="s1"
              mobile={false}
              width={420}
              onStop={async () => {
                calls += 1
              }}
            />
          </ConversationsProvider>,
        )
      })
      const stopBtn = () =>
        Array.from(container.querySelectorAll("button")).find(
          (b) =>
            b.textContent?.includes("Stop council") ||
            b.textContent?.includes("Confirm stop?"),
        )
      await act(async () => {
        stopBtn()?.click()
      })
      expect(calls).toBe(0)
      expect(stopBtn()?.textContent).toContain("Confirm stop?")

      // Escape disarms without calling onStop.
      await act(async () => {
        stopBtn()?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        )
      })
      expect(stopBtn()?.textContent).toContain("Stop council")
      expect(calls).toBe(0)

      // Arm + confirm calls onStop once.
      await act(async () => {
        stopBtn()?.click()
      })
      await act(async () => {
        stopBtn()?.click()
      })
      expect(calls).toBe(1)
    } finally {
      await act(async () => root.unmount())
    }
  })

  test("per-member stop button aborts only the selected member", async () => {
    const stopped: string[] = []
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <CouncilPane
              {...paneProps}
              data={richData}
              selectedId="s1"
              mobile={false}
              width={420}
              onStopMember={async (id) => {
                stopped.push(id)
              }}
            />
          </ConversationsProvider>,
        )
      })
      const btn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop reviewer-alice"]',
      )
      await act(async () => {
        btn?.click()
      })
      expect(stopped).toEqual(["s1"])
    } finally {
      await act(async () => root.unmount())
    }
  })

  test("inline actionError renders inside pane and overlay, and dismisses", async () => {
    let dismissed = 0
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <CouncilOverlay
              {...baseProps}
              mobile
              actionError="Could not stop 1 of 2 council members"
              onDismissActionError={() => {
                dismissed += 1
              }}
            />
          </ConversationsProvider>,
        )
      })
      const alert = container.querySelector(".ob-council-alert")
      expect(alert?.getAttribute("role")).toBe("alert")
      expect(alert?.textContent).toContain("Could not stop 1 of 2")
      const closeBtn = alert?.querySelector("button")
      await act(async () => {
        closeBtn?.click()
      })
      expect(dismissed).toBe(1)
    } finally {
      await act(async () => root.unmount())
    }
  })

  test("French mode localizes all council chrome consistently without English bleed", () => {
    const html = renderToStaticMarkup(
      <QuestionsProvider lang="fr">
        <CouncilPane
          {...paneProps}
          data={richData}
          selectedId="s1"
          mobile={false}
          width={420}
          councils={[
            { name: "security-audit", members: 2, running: 1 },
            { name: "perf", members: 1, running: 0 },
          ]}
          selectedCouncilName="security-audit"
          onSelectCouncil={() => {}}
          onStop={async () => {}}
          onStopMember={async () => {}}
          lang="fr"
        />
      </QuestionsProvider>,
    )
    expect(html).toContain("Conseil security-audit")
    expect(html).toContain("1 actif")
    expect(html).toContain("Arrêter le conseil")
    expect(html).toContain("Sous-agents")
    expect(html).toContain("Plein écran")
    expect(html).toContain("Fermer")
    expect(html).not.toContain("Stop council")
    expect(html).not.toContain("Full screen")
  })

  test("CouncilTimeline drops misleading You/Agent bubble tooltips and labels briefs", () => {
    const html = renderToStaticMarkup(
      <CouncilTimeline
        messages={[
          userMsg("u1", "Check auth tokens", 1_000),
          assistantMsg("a1", 2_000, 3_000, [{ type: "text", text: "Done" }]),
        ]}
        startUserCount={0}
      />,
    )
    expect(html).not.toContain('title="You"')
    expect(html).not.toContain('title="Agent"')
    expect(html).toContain("ob-council-brief-label")
    expect(html).toContain("Brief")
  })

  test("CouncilOverlay uses theme-safe ob-council-overlay surface instead of hardcoded dark background", () => {
    const html = renderToStaticMarkup(
      <CouncilOverlay {...baseProps} mobile />,
    )
    expect(html).toContain("ob-council-overlay")
    expect(html).not.toContain("color:#fff")
    const css = readFileSync(resolve(import.meta.dir, "app.css"), "utf8")
    expect(css).toMatch(
      /\.ob-preview-overlay\.ob-council-overlay\s*\{[^}]*background:\s*var\(--ob-surface\)/,
    )
  })

  test("subagent dot receives sessionId in both CouncilRail and CouncilStrip", () => {
    // Subagents rendered alongside members must carry their own status dots and aria-pressed.
    const railHtml = renderToStaticMarkup(
      <CouncilRail
        data={richData}
        selectedId="s3"
        statusOf={(id) => (id === "s3" ? { type: "running" } : { type: "idle" })}
        onSelect={() => {}}
      />,
    )
    expect(railHtml).toContain("ob-council-dot-live ob-council-dot-selected")
    expect(railHtml).toContain("↳ reviewer-alice")

    const stripHtml = renderToStaticMarkup(
      <CouncilStrip
        data={richData}
        selectedId="s3"
        statusOf={(id) => (id === "s3" ? { type: "running" } : { type: "idle" })}
        onSelect={() => {}}
      />,
    )
    expect(stripHtml).toContain("ob-council-dot-live ob-council-dot-selected")
    expect(stripHtml).toContain("↳ token-scout")
  })
})
