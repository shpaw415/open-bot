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
import { pluginDeliveryPrompt } from "../../../packages/message-sync/plugin-delivery"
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

  test("a fragmented plugin setup notice has no user bubble or copy action", () => {
    const text = pluginDeliveryPrompt("stock-tracker")
    const message = userMsg("delivery", text.slice(0, 25), 1_000)
    message.parts!.push({ type: "text", text: text.slice(25) })
    const html = renderToStaticMarkup(
      <CouncilTimeline messages={[message]} startUserCount={0} lang="en" />,
    )
    expect(html).toContain("stock-tracker")
    expect(html).toContain("Plugin setup")
    expect(html).not.toContain("ob-bubble-user")
    expect(html).not.toContain("ob-plugin configure")
    expect(html).not.toContain("button")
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
      expect(
        container.querySelector('button[aria-label="Restore"]'),
      ).not.toBeNull()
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

  function stubNet(
    handler: (url: string) => Response = () =>
      Response.json({
        messages: [],
        hasMore: false,
        nextBefore: null,
        startUserCount: 0,
      }),
  ): () => void {
    const prevFetch = globalThis.fetch
    const prevSocket = globalThis.WebSocket
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      handler(String(input))) as typeof fetch
    ;(globalThis as any).WebSocket = class {
      close() {}
    } as unknown as typeof WebSocket
    return () => {
      globalThis.fetch = prevFetch
      globalThis.WebSocket = prevSocket
    }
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
    expect(html).toContain('role="region"')
    // SelectedMemberBar dot is decorative so screen readers do not double-announce status.
    const barIdx = html.indexOf("ob-council-member-bar")
    const barSlice = html.slice(barIdx, barIdx + 500)
    expect(barSlice).toContain('aria-hidden="true"')
    expect(barSlice).not.toContain('role="img"')
  })

  test("minPaneWidth 280px uses compact Stop label so header never clips Close/Fullscreen", () => {
    const html = renderToStaticMarkup(
      <CouncilPane
        {...paneProps}
        data={richData}
        selectedId="s1"
        mobile={false}
        width={280}
        onStop={async () => {}}
      />,
    )
    expect(html).toContain('aria-label="Stop council"')
    expect(html).not.toContain(">Stop council<")
    expect(html).toContain('aria-label="Full screen"')
    expect(html).toContain('aria-label="Close"')
  })

  test("subagent lineage links back to its parent member (and supports nested/orphan subagents)", async () => {
    const restoreFetch = stubNet()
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

      // Nested subagent (parent is another subagent) + orphan subagent fallback.
      const nested: CouncilData = {
        ...richData,
        subagents: [
          ...(richData.subagents ?? []),
          {
            sessionId: "s4",
            parentId: "s3",
            title: "worker: deep-scout",
            createdAt: 4,
          },
          {
            sessionId: "s5",
            parentId: "unknown-parent",
            title: "worker: orphan-scout",
            createdAt: 5,
          },
        ],
      }
      const nestedHtml = renderToStaticMarkup(
        <CouncilPane
          {...paneProps}
          data={nested}
          selectedId="s4"
          mobile={false}
          width={420}
        />,
      )
      expect(nestedHtml).toContain("Subagent of token-scout")
      const orphanHtml = renderToStaticMarkup(
        <CouncilPane
          {...paneProps}
          data={nested}
          selectedId="s5"
          mobile={false}
          width={420}
        />,
      )
      expect(orphanHtml).toContain(">Subagent<")
    } finally {
      await act(async () => root.unmount())
      restoreFetch()
    }
  })

  test("Stop council requires confirmation, disarms on document Escape/outside pointerdown, and resets across council switch", async () => {
    const restoreFetch = stubNet()
    let calls = 0
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    const mountPane = (councilData: CouncilData) =>
      act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <CouncilPane
              {...paneProps}
              data={councilData}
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
    try {
      await mountPane(richData)
      const stopBtn = () =>
        Array.from(container.querySelectorAll("button")).find(
          (b) =>
            b.textContent?.includes("Stop council") ||
            b.textContent?.includes("Confirm?"),
        )
      await act(async () => {
        stopBtn()?.click()
      })
      expect(calls).toBe(0)
      expect(stopBtn()?.textContent).toContain("Confirm?")

      // Document-level Escape disarms even when button is not focused (Safari fix).
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        )
      })
      expect(stopBtn()?.textContent).toContain("Stop council")
      expect(calls).toBe(0)

      // Outside pointerdown disarms too.
      await act(async () => {
        stopBtn()?.click()
      })
      expect(stopBtn()?.textContent).toContain("Confirm?")
      await act(async () => {
        document.body.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true }),
        )
      })
      expect(stopBtn()?.textContent).toContain("Stop council")

      // Switching councils resets armed state (keyed by council id).
      await act(async () => {
        stopBtn()?.click()
      })
      expect(stopBtn()?.textContent).toContain("Confirm?")
      await mountPane({ ...richData, id: "c3", name: "other-council" })
      expect(stopBtn()?.textContent).toContain("Stop council")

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
      container.remove()
      restoreFetch()
    }
  })

  test("per-member stop button isolates in-flight state across member switches", async () => {
    const restoreFetch = stubNet()
    const resolvers = new Map<string, () => void>()
    const stopped: string[] = []
    const container = document.createElement("div")
    const root = createRoot(container)
    const bothRunning = () => ({ type: "running" })
    const mountSelected = (id: string) =>
      act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <CouncilPane
              {...paneProps}
              data={richData}
              selectedId={id}
              statusOf={bothRunning}
              mobile={false}
              width={420}
              onStopMember={(sid) => {
                stopped.push(sid)
                return new Promise<void>((resolve) => {
                  resolvers.set(sid, resolve)
                })
              }}
            />
          </ConversationsProvider>,
        )
      })
    try {
      await mountSelected("s1")
      const btn1 = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop reviewer-alice"]',
      )
      await act(async () => {
        btn1?.click()
      })
      expect(btn1?.textContent).toContain("Stopping…")

      // Switch to s2 and start stopping s2 while s1's request is still in flight.
      await mountSelected("s2")
      const btn2 = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop builder-bob"]',
      )
      expect(btn2?.textContent).toContain("Stop")
      await act(async () => {
        btn2?.click()
      })
      expect(btn2?.textContent).toContain("Stopping…")

      // s1 settles first: s2 must remain in "Stopping…"!
      await act(async () => {
        resolvers.get("s1")?.()
        await Promise.resolve()
      })
      expect(btn2?.textContent).toContain("Stopping…")
      expect(stopped).toEqual(["s1", "s2"])

      // s2 settles: button returns to Stop.
      await act(async () => {
        resolvers.get("s2")?.()
        await Promise.resolve()
      })
      expect(btn2?.textContent).toContain("Stop")
    } finally {
      await act(async () => root.unmount())
      restoreFetch()
    }
  })

  test("inline actionError renders inside overlay, dismisses, and CouncilOverlay handles loading placeholder", async () => {
    const restoreFetch = stubNet()
    let dismissed = 0
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <CouncilOverlay
              {...baseProps}
              data={null}
              selectedCouncilName="auth-review"
              placeholder={<p>Loading team…</p>}
              mobile
              actionError="Could not stop 1 of 2 council members"
              onDismissActionError={() => {
                dismissed += 1
              }}
            />
          </ConversationsProvider>,
        )
      })
      const dialog = container.querySelector('[role="dialog"]')
      expect(dialog?.getAttribute("aria-modal")).toBe("true")
      expect(dialog?.textContent).toContain("Loading team…")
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
      restoreFetch()
    }
  })

  test("roster keyboard arrows move focus across CouncilRail and CouncilStrip", async () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <CouncilRail
            data={richData}
            selectedId="s1"
            statusOf={() => ({ type: "idle" })}
            onSelect={() => {}}
          />,
        )
      })
      const railButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>(".ob-council-rail button"),
      )
      expect(railButtons).toHaveLength(3)
      railButtons[0]?.focus()
      await act(async () => {
        railButtons[0]?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
        )
      })
      expect(document.activeElement).toBe(railButtons[1])
      await act(async () => {
        railButtons[1]?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "End", bubbles: true }),
        )
      })
      expect(document.activeElement).toBe(railButtons[2])

      await act(async () => {
        root.render(
          <CouncilStrip
            data={richData}
            selectedId="s1"
            statusOf={() => ({ type: "idle" })}
            onSelect={() => {}}
          />,
        )
      })
      const stripButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          ".ob-council-strip button",
        ),
      )
      expect(stripButtons).toHaveLength(3)
      stripButtons[0]?.focus()
      await act(async () => {
        stripButtons[0]?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
        )
      })
      expect(document.activeElement).toBe(stripButtons[1])
      await act(async () => {
        stripButtons[1]?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
        )
      })
      expect(document.activeElement).toBe(stripButtons[0])
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  test("subagent pending question marks subagent amber in both CouncilRail and CouncilStrip and updates header badge", async () => {
    const now = Date.now()
    const restoreFetch = stubNet((url) => {
      if (url.includes("/api/questions")) {
        return Response.json({
          questions: [
            {
              id: "q_sub",
              label: "scout",
              threadId: "s3",
              source: "thread",
              createdAt: now,
              expiresAt: now + 60_000,
              spec: {
                kind: "decision",
                title: "Confirm token scope",
                context: "",
                question: "Include refresh tokens?",
                options: ["Yes", "No"],
                recommended: 0,
              },
            },
          ],
        })
      }
      return Response.json({
        messages: [],
        hasMore: false,
        nextBefore: null,
        startUserCount: 0,
      })
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <QuestionsProvider lang="en">
              <CouncilPane
                {...paneProps}
                data={richData}
                selectedId="s1"
                statusOf={() => ({ type: "idle" })}
                mobile={false}
                width={1100}
                lang="en"
              />
            </QuestionsProvider>
          </ConversationsProvider>,
        )
      })
      await flush(60)
      const railWaiting = container.querySelectorAll(
        '.ob-council-rail [aria-label="Waiting for your reply"]',
      )
      expect(railWaiting).toHaveLength(1)
      expect(railWaiting[0]?.closest("button")?.textContent).toContain(
        "token-scout",
      )
      expect(
        container.querySelector(".ob-council-badge-waiting")?.textContent,
      ).toContain("1 waiting")

      // Strip mode also marks the subagent waiting dot.
      await act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <QuestionsProvider lang="en">
              <CouncilStrip
                data={richData}
                selectedId="s1"
                statusOf={() => ({ type: "idle" })}
                onSelect={() => {}}
                lang="en"
              />
            </QuestionsProvider>
          </ConversationsProvider>,
        )
      })
      await flush(60)
      const stripWaiting = container.querySelectorAll(
        '.ob-council-strip [aria-label="Waiting for your reply"]',
      )
      expect(stripWaiting).toHaveLength(1)
      expect(stripWaiting[0]?.closest("button")?.textContent).toContain(
        "token-scout",
      )
    } finally {
      await act(async () => root.unmount())
      restoreFetch()
    }
  })

  test("MemberTranscript recovers from load failure via Retry and renders stalled state cleanly", async () => {
    let attempts = 0
    const restoreFetch = stubNet((path) => {
      if (path === "/api/thread-deletions") return Response.json({ job: null })
      attempts += 1
      if (attempts === 1) {
        return new Response("upstream down", { status: 502 })
      }
      return Response.json({
        messages: [],
        hasMore: false,
        nextBefore: null,
        startUserCount: 0,
      })
    })
    const firstMember = richData.members[0]
    if (!firstMember) throw new Error("expected richData member")
    const stalledData: CouncilData = {
      ...richData,
      members: [
        {
          ...firstMember,
          briefAt: Date.now() - 700_000,
        },
      ],
      subagents: [],
    }
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <ConversationsProvider identity="test-user">
            <CouncilPane
              {...paneProps}
              data={stalledData}
              selectedId="s1"
              statusOf={() => ({ type: "idle" })}
              mobile={false}
              width={420}
              live
              lang="en"
            />
          </ConversationsProvider>,
        )
      })
      await flush(40)
      expect(container.textContent).toContain(
        "Could not load this member's thread.",
      )
      const retryBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Retry",
      )
      expect(retryBtn).toBeDefined()
      await act(async () => {
        retryBtn?.click()
      })
      await flush(40)
      expect(container.textContent).toContain("Never started")
      expect(container.textContent).not.toContain("ob-thread post")
    } finally {
      await act(async () => root.unmount())
      restoreFetch()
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
            { name: "security-audit", members: 2, running: 1, waiting: 1 },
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
    expect(html).toContain('aria-label="Plein écran"')
    expect(html).toContain('aria-label="Fermer"')
    expect(html).toContain("ob-council-dot-waiting")
    expect(html).not.toContain("Stop council")
    expect(html).not.toContain("Full screen")
  })

  test("CouncilTimeline drops misleading You/Agent tooltips, distinguishes Brief vs Coordinator, and localizes WorkLine & receipts in EN", () => {
    const html = renderToStaticMarkup(
      <CouncilTimeline
        messages={[
          userMsg("u1", "Check auth tokens", 1_000),
          assistantMsg("a1", 2_000, 62_000, [
            toolPart("read", "src/auth.ts"),
            toolPart("grep", "token"),
            { type: "text", text: "Done" },
          ]),
          userMsg("u2", "Now verify refresh rotation", 63_000),
          userMsg(
            "u3",
            "[council: auth-review] All 2 members finished their work.\n\nThis is an automatic wake-up, not a user reply.",
            64_000,
          ),
        ]}
        startUserCount={0}
        lang="en"
      />,
    )
    expect(html).not.toContain('title="You"')
    expect(html).not.toContain('title="Agent"')
    expect(html).toContain(">Brief<")
    expect(html).toContain(">Coordinator<")
    expect(html).toContain("2 steps")
    expect(html).toContain("2 members finished")
    expect(html).not.toContain("étapes")
    expect(html).not.toContain("membres ont terminé")

    // Omitting `lang` defaults CouncilTimeline to English, including council receipts.
    const defaultHtml = renderToStaticMarkup(
      <CouncilTimeline
        messages={[
          userMsg(
            "u3",
            "[council: auth-review] All 2 members finished their work.\n\nThis is an automatic wake-up, not a user reply.",
            64_000,
          ),
        ]}
        startUserCount={0}
      />,
    )
    expect(defaultHtml).toContain("2 members finished")
    expect(defaultHtml).not.toContain("membres ont terminé")
  })

  test("CouncilBubble copy button writes clipboard and flips to Copied feedback", async () => {
    const copied: string[] = []
    const prevClipboard = navigator.clipboard
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text)
        },
      },
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <CouncilTimeline
            messages={[
              assistantMsg("a1", 2_000, 3_000, [
                { type: "text", text: "Audit complete" },
              ]),
            ]}
            startUserCount={0}
            lang="en"
          />,
        )
      })
      const btn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy message"]',
      )
      expect(btn).not.toBeNull()
      await act(async () => {
        btn?.click()
        await Promise.resolve()
      })
      expect(copied).toEqual(["Audit complete"])
      expect(
        container.querySelector('button[aria-label="Copied"]'),
      ).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: prevClipboard,
      })
    }
  })

  test("CouncilOverlay and CSS enforce theme-safe surfaces and preserve error outlined button color", () => {
    const html = renderToStaticMarkup(
      <CouncilOverlay {...baseProps} mobile />,
    )
    expect(html).toContain("ob-council-overlay")
    expect(html).not.toContain("color:#fff")
    const css = readFileSync(resolve(import.meta.dir, "app.css"), "utf8")
    expect(css).toMatch(
      /\.ob-preview-overlay\.ob-council-overlay\s*\{[^}]*background:\s*var\(--ob-surface\)/,
    )
    expect(css).toContain(
      ".MUI_Button_outlined.MUI_Button_outlined:not(",
    )
    expect(css).toContain(".MUI_Button_outlined.MUI_Button_outlined._error")
  })
})
