import { GlobalRegistrator } from "@happy-dom/global-registrator"

// A DOM for this file only. Bun orders test files by size, and a file that
// server-renders (header.render.test.tsx) relies on `document` being
// undefined — mui-lite portals as soon as a DOM exists — so what this file
// registers, it unregisters.
const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterAll, expect, test } from "bun:test"
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import {
  useQuestions,
  QuestionsDialog,
  QuestionsProvider,
  ThreadQuestionCards,
  ThreadQuestions,
  ThreadWaitingMark,
} from "./AgentQuestions"
import { CouncilRail } from "./CouncilView"
import { noticeFromQuestionEvent } from "./notices"
import { setNoticeFocus } from "./notify"
import { trustedClick } from "./test-trusted"

/**
 * A conversation's agent files a request (`ob-ask`): it is answered in
 * place at the end of the conversation and its card leaves, the thread
 * list and bar say the conversation waits, and the request center gathers
 * every request with its history.
 */

const now = Date.now()
const spec = {
  kind: "approval",
  title: "Publier le rapport",
  context: "Le brouillon est prêt",
  question: "Publier le rapport de décembre pour l’équipe ?",
  options: [] as string[],
  recommended: null,
}
const question = (overrides: Record<string, unknown> = {}) => ({
  id: "q1",
  label: "Rapport",
  threadId: "ses_a",
  source: "thread",
  createdAt: now,
  expiresAt: now + 60_000,
  spec,
  ...overrides,
})

/** Assert-or-throw: keeps the lint clean without non-null assertions. */
function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("expected element to exist")
  return value
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function flush(ms = 60) {
  await act(async () => {
    await sleep(ms)
  })
}
const buttons = (scope: ParentNode) =>
  [...scope.querySelectorAll("button")] as HTMLButtonElement[]
const button = (scope: ParentNode, label: string) =>
  must(buttons(scope).find((b) => b.textContent?.includes(label)))

type Call = { path: string; body: unknown }

/** The control plane: the owed requests (an answer retires its own), the
 * history, and every write the dashboard makes. */
function install(owed: unknown[], history?: unknown, claimed: string[] = []) {
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  const realFocus = document.hasFocus
  document.hasFocus = () => true
  ;(globalThis as any).WebSocket = class {
    close() {}
  } as unknown as typeof WebSocket
  const calls: Call[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    const method = init?.method ?? "GET"
    if (method !== "GET") {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null
      calls.push({ path, body })
      if (path === "/api/questions/history" && method === "POST") {
        history = { items: [] }
        return Response.json({ ok: true })
      }
      // What the answer route does: an answered request leaves the inbox.
      if (path.endsWith("/answer")) {
        const id = path.split("/").at(-2)
        const at = owed.findIndex((q) => (q as { id: string }).id === id)
        if (at >= 0) owed.splice(at, 1)
      }
    }
    if (path === "/api/questions" || path === "/api/questions/claim")
      return Response.json({
        questions: owed,
        claimed: method === "POST" ? claimed : [],
      })
    if (path === "/api/questions/history") return Response.json(history)
    return Response.json({ ok: true })
  }) as typeof fetch
  return {
    calls,
    restore() {
      globalThis.fetch = realFetch
      ;(globalThis as any).WebSocket = realSocket
      document.hasFocus = realFocus
    },
  }
}

async function mount(node: ReactNode) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => root.render(node))
  await flush()
  return {
    container,
    async close() {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

test("a conversation's request is answered in place, marks the thread, and its card leaves", async () => {
  const net = install([question()])
  const view = await mount(
    <QuestionsProvider>
      <ThreadWaitingMark threadId="ses_a" />
      <ThreadWaitingMark threadId="ses_b" />
      <ThreadQuestions threadId="ses_a" />
      <ThreadQuestionCards threadId="ses_a" />
    </QuestionsProvider>,
  )
  try {
    const { container } = view
    // The conversation waits: one mark and one way in, for its own thread.
    expect(
      container.querySelectorAll('[aria-label="En attente de votre réponse"]'),
    ).toHaveLength(1)
    expect(button(container, "Répondre à la demande").textContent).toBe(
      "Répondre à la demande (1)",
    )
    // The card sits in the conversation, and reading it says so: no popup.
    expect(container.textContent).toContain("Publier le rapport de décembre")
    expect(container.textContent).not.toContain("Arrêter cette exécution")
    expect(net.calls).toEqual([
      { path: "/api/questions/shown", body: { ids: ["q1"] } },
    ])
    await act(async () => trustedClick(button(container, "Approuver une fois")))
    await flush()
    // Approved, exactly so.
    expect(net.calls.at(-1)).toEqual({
      path: "/api/questions/q1/answer",
      body: { action: "approve" },
    })
    expect(container.textContent).not.toContain(
      "Publier le rapport de décembre",
    )
    expect(container.textContent).not.toContain("Répondre à la demande")
    expect(
      container.querySelector('[aria-label="En attente de votre réponse"]'),
    ).toBeNull()
    // The card leaves at once: what became of the answer is the thread's
    // own continuation message, never a stuck box in the conversation.
    expect(container.querySelector(".ob-thread-questions")).toBeNull()
    expect(container.textContent).not.toContain("Votre réponse")
  } finally {
    await view.close()
    net.restore()
  }
})

for (const [lang, label, answer] of [
  ["en", "Show me how", { action: "choice", index: 0 }],
  ["fr", "Faites-le pour moi", { action: "choice", index: 1 }],
  ["en", "Cancel request", { action: "reject" }],
] as const) {
  test(`help mode: ${label} sends one answer directly from the chat card`, async () => {
    const net = install([
      question({
        spec: {
          ...spec,
          kind: "decision",
          helpMode: lang,
          context: "",
          options:
            lang === "en"
              ? ["Show me how", "Do it for me"]
              : ["Montrez-moi comment faire", "Faites-le pour moi"],
        },
      }),
    ])
    const view = await mount(
      <QuestionsProvider>
        <ThreadQuestionCards threadId="ses_a" />
      </QuestionsProvider>,
    )
    try {
      const card = must(view.container.querySelector("article"))
      expect(card.lang).toBe(lang)
      expect(card.querySelector("input,textarea")).toBeNull()
      expect(buttons(card)).toHaveLength(3)
      await act(async () => trustedClick(button(card, label)))
      await flush()
      expect(net.calls.filter((c) => c.path.endsWith("/answer"))).toEqual([
        { path: "/api/questions/q1/answer", body: answer },
      ])
      expect(view.container.querySelector("article")).toBeNull()
    } finally {
      await view.close()
      net.restore()
    }
  })
}

test("help mode buttons show in-flight sending and cancelling states", async () => {
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  const realFocus = document.hasFocus
  document.hasFocus = () => true
  ;(globalThis as any).WebSocket = class {
    close() {}
  } as unknown as typeof WebSocket
  let release: (() => void) | undefined
  const owed = [
    question({
      spec: {
        ...spec,
        kind: "decision",
        helpMode: "en",
        context: "",
        options: ["Show me how", "Do it for me"],
      },
    }),
  ]
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path.endsWith("/answer")) {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      owed.length = 0
      return Response.json({ ok: true })
    }
    if (path === "/api/questions" || path === "/api/questions/claim")
      return Response.json({ questions: owed, claimed: [] })
    return Response.json({ ok: true })
  }) as typeof fetch
  const view = await mount(
    <QuestionsProvider>
      <ThreadQuestionCards threadId="ses_a" />
    </QuestionsProvider>,
  )
  try {
    const card = must(view.container.querySelector("article"))
    await act(async () => {
      trustedClick(button(card, "Show me how"))
    })
    const clicked = button(card, "Show me how")
    expect(clicked.disabled).toBe(true)
    expect(clicked.getAttribute("aria-busy")).toBe("true")
    expect(clicked.textContent).toContain("Sending…")
    expect(button(card, "Do it for me").disabled).toBe(true)
    expect(button(card, "Cancel request").disabled).toBe(true)
    release?.()
    await flush()
    expect(view.container.querySelector("article")).toBeNull()
  } finally {
    await view.close()
    globalThis.fetch = realFetch
    ;(globalThis as any).WebSocket = realSocket
    document.hasFocus = realFocus
  }
})

test("help mode history keeps language and distinguishes cancellation", async () => {
  const history = {
    items: [
      {
        id: "h-en-ans",
        label: "Weekly reminder",
        threadId: "ses_a",
        source: "thread",
        spec: {
          kind: "decision",
          helpMode: "en",
          title: "Schedule a weekly reminder",
          context: "",
          question: "How would you like me to help?",
          options: ["Show me how", "Do it for me"],
          recommended: null,
        },
        answer: "Show me how",
        state: "resumed",
        createdAt: now - 4000,
        answeredAt: now - 3000,
      },
      {
        id: "h-en-can",
        label: "Weekly reminder",
        threadId: "ses_b",
        source: "thread",
        spec: {
          kind: "decision",
          helpMode: "en",
          title: "Add an MCP server",
          context: "",
          question: "How would you like me to help?",
          options: ["Show me how", "Do it for me"],
          recommended: null,
        },
        answer: null,
        state: "rejected",
        createdAt: now - 2000,
        answeredAt: now - 1000,
      },
      {
        id: "h-fr-can",
        label: "Rappel",
        threadId: "ses_c",
        source: "thread",
        spec: {
          kind: "decision",
          helpMode: "fr",
          title: "Planifier un rappel",
          context: "",
          question: "Comment puis-je vous aider ?",
          options: ["Montrez-moi comment faire", "Faites-le pour moi"],
          recommended: null,
        },
        answer: null,
        state: "rejected",
        createdAt: now - 500,
        answeredAt: now - 200,
      },
    ],
  }
  const net = install([], history)
  const view = await mount(
    <QuestionsProvider>
      <QuestionsDialog
        open
        tab="history"
        onClose={() => {}}
        onOpenThread={() => {}}
      />
    </QuestionsProvider>,
  )
  try {
    const dialog = must(document.querySelector('[role="dialog"]'))
    expect(dialog.textContent).toContain("Answer: Show me how")
    expect(dialog.textContent).toContain("Cancelled")
    expect(dialog.textContent).toContain("Open conversation")
    expect(dialog.textContent).toContain("Annulée")
    expect(dialog.textContent).not.toContain("Refusée")
  } finally {
    await view.close()
    net.restore()
  }
})

test("a choice is sent as chosen, and an automation's request keeps its wording", async () => {
  const net = install([
    question({
      id: "qc",
      spec: {
        kind: "decision",
        title: "Fournisseur",
        context: "",
        question: "Lequel contacter ?",
        options: ["A", "B"],
        recommended: 2,
      },
    }),
  ])
  const view = await mount(
    <QuestionsProvider>
      <ThreadQuestionCards threadId="ses_a" />
    </QuestionsProvider>,
  )
  try {
    const { container } = view
    expect(button(container, "Envoyer la réponse").disabled).toBe(true)
    expect(container.textContent).toContain("B · Recommandé")
    act(() =>
      must(
        container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1],
      ).click(),
    )
    await act(async () => trustedClick(button(container, "Envoyer la réponse")))
    await flush()
    expect(net.calls.at(-1)).toEqual({
      path: "/api/questions/qc/answer",
      body: { action: "choice", index: 1 },
    })
    expect(container.querySelector(".ob-thread-questions")).toBeNull()
  } finally {
    await view.close()
    net.restore()
  }
  // An automation's run asked for a decision: its card still stops the run.
  const cron = install([
    question({
      id: "qr",
      source: "cron",
      threadId: "ses_run",
      spec: {
        kind: "decision",
        title: "Source indisponible",
        context: "",
        question: "Quelle source utiliser ?",
        options: ["Sauvegarde", "Passer"],
        recommended: 1,
      },
    }),
  ])
  const other = await mount(
    <QuestionsProvider>
      <ThreadQuestions threadId="ses_run" />
      <ThreadQuestionCards threadId="ses_run" />
    </QuestionsProvider>,
  )
  try {
    const { container } = other
    expect(container.textContent).toContain("Répondre à l’automatisation (1)")
    expect(container.textContent).toContain("Arrêter cette exécution")
    await act(async () => button(container, "Arrêter cette exécution").click())
    await flush()
    expect(cron.calls.at(-1)).toEqual({
      path: "/api/questions/qr/answer",
      body: { action: "reject" },
    })
    expect(container.querySelector(".ob-thread-questions")).toBeNull()
  } finally {
    await other.close()
    cron.restore()
  }
})

test("the request center gathers every request, answers from there, and keeps the history", async () => {
  const history = {
    items: [
      {
        id: "old",
        label: "Rapport",
        threadId: "ses_b",
        spec,
        answer: "Approved once",
        state: "resumed",
        createdAt: now - 5000,
        answeredAt: now - 4000,
      },
      {
        id: "bad",
        label: "Rapport",
        threadId: "ses_c",
        spec,
        answer: "yes",
        state: "failed",
        createdAt: now - 3000,
        answeredAt: now - 2000,
      },
      {
        id: "newer",
        label: "Rapport",
        threadId: "ses_d",
        spec,
        answer: null,
        state: "a-state-this-dashboard-does-not-know",
        createdAt: now - 1000,
        answeredAt: now - 500,
      },
    ],
  }
  const net = install(
    [question(), question({ id: "q2", label: "Bilan", threadId: "ses_b" })],
    history,
  )
  const opened: string[] = []
  let closed = 0
  const view = await mount(
    <QuestionsProvider>
      <QuestionsDialog
        open
        tab="pending"
        onClose={() => {
          closed++
        }}
        onOpenThread={(id) => opened.push(id)}
      />
    </QuestionsProvider>,
  )
  const dialog = () => must(document.querySelector('[role="dialog"]'))
  try {
    // Both conversations' requests, each with a way back to its thread.
    expect(dialog().textContent).toContain("À traiter (2)")
    const links = buttons(dialog()).filter(
      (b) => b.textContent === "Ouvrir le fil",
    )
    expect(links).toHaveLength(2)
    // Answered from here: the request of the second conversation.
    const approve = buttons(dialog()).filter(
      (b) => b.textContent === "Approuver une fois",
    )
    expect(approve).toHaveLength(2)
    await act(async () => trustedClick(must(approve[1])))
    await flush()
    expect(net.calls.at(-1)).toEqual({
      path: "/api/questions/q2/answer",
      body: { action: "approve" },
    })
    expect(dialog().textContent).toContain("À traiter (1)")
    // Opening a conversation closes the center.
    await act(async () =>
      must(
        buttons(dialog()).find((b) => b.textContent === "Ouvrir le fil"),
      ).click(),
    )
    expect(opened).toEqual(["ses_a"])
    expect(closed).toBe(1)
  } finally {
    await view.close()
  }
  // The history: what became of each request, in words this dashboard
  // knows — and an unknown state is shown as unknown, never thrown.
  const again = install([], history)
  const second = await mount(
    <QuestionsProvider>
      <QuestionsDialog
        open
        tab="history"
        onClose={() => {}}
        onOpenThread={() => {}}
      />
    </QuestionsProvider>,
  )
  try {
    expect(dialog().textContent).toContain("Réponse : Approved once")
    expect(dialog().textContent).toContain(
      "Reprise non confirmée — vérifiez le fil",
    )
    expect(dialog().textContent).toContain("État inconnu")
    // A failed resume is not presented as an answer that went through.
    expect(dialog().textContent).not.toContain("Réponse : yes")
    await act(async () => button(dialog(), "Vider l’historique").click())
    expect(dialog().querySelectorAll("article")).toHaveLength(0)
    await act(async () => button(dialog(), "À traiter").click())
    await act(async () => button(dialog(), "Historique").click())
    await flush()
    expect(dialog().textContent).toContain("Aucune demande traitée")
    expect(again.calls).toEqual([
      { path: "/api/questions/history", body: { action: "clear" } },
    ])
  } finally {
    await second.close()
    again.restore()
  }
})

test("a council member's request is the coordinator conversation's too: its log, its bar and its mark", async () => {
  const owed = [
    question({
      id: "qm",
      label: "auth-review · Reviewer",
      threadId: "ses_member",
      coordinator: "ses_a",
      spec: { ...spec, title: "Publish the reviewed branch?" },
    }),
  ]
  const net = install(owed)
  const opened: string[] = []
  const view = await mount(
    <QuestionsProvider>
      <ThreadWaitingMark threadId="ses_a" />
      <ThreadWaitingMark threadId="ses_b" />
      <ThreadQuestions threadId="ses_a" />
      <ThreadQuestionCards threadId="ses_a" />
      <QuestionsDialog
        open
        tab="pending"
        onClose={() => {}}
        onOpenThread={(id) => opened.push(id)}
      />
    </QuestionsProvider>,
  )
  try {
    const { container } = view
    const dialog = () => must(document.querySelector('[role="dialog"]'))
    // The conversation that coordinates the council waits, and says so.
    expect(
      container.querySelectorAll('[aria-label="En attente de votre réponse"]'),
    ).toHaveLength(1)
    expect(button(container, "Répondre à la demande").textContent).toBe(
      "Répondre à la demande (1)",
    )
    // The member's card, by its council and role, at the end of that log.
    expect(container.textContent).toContain("auth-review · Reviewer")
    expect(container.textContent).toContain("Publish the reviewed branch?")
    // "Its thread" is the conversation the user is in, never the hidden one.
    await act(async () =>
      must(
        buttons(dialog()).find((b) => b.textContent === "Ouvrir le fil"),
      ).click(),
    )
    expect(opened).toEqual(["ses_a"])
    await act(async () => trustedClick(button(dialog(), "Approuver une fois")))
    await flush()
    expect(net.calls.at(-1)).toEqual({
      path: "/api/questions/qm/answer",
      body: { action: "approve" },
    })
    // Answered from the center, the card leaves that log too.
    expect(container.querySelector(".ob-thread-questions")).toBeNull()
    expect(container.textContent).not.toContain("Votre réponse")
    expect(
      container.querySelector('[aria-label="En attente de votre réponse"]'),
    ).toBeNull()
  } finally {
    await view.close()
    net.restore()
  }
})

test("the council rail marks a member that waits for the user, not as running nor idle-grey", async () => {
  const net = install([
    question({
      id: "qm",
      threadId: "ses_member",
      coordinator: "ses_a",
      spec: { ...spec, kind: "information" },
    }),
  ])
  const data = {
    id: "c1",
    name: "auth-review",
    createdAt: now,
    members: [
      { sessionId: "ses_member", role: "Reviewer", title: "", createdAt: now },
      { sessionId: "ses_other", role: "Auditor", title: "", createdAt: now },
    ],
  }
  const view = await mount(
    <QuestionsProvider>
      <CouncilRail
        data={data}
        selectedId=""
        statusOf={() => undefined}
        onSelect={() => {}}
      />
    </QuestionsProvider>,
  )
  try {
    const { container } = view
    const marks = container.querySelectorAll(
      '[aria-label="En attente de votre réponse"]',
    )
    // Only the asking member; its idle sibling stays an unmarked grey dot.
    expect(marks).toHaveLength(1)
    expect(marks[0]?.closest("button")?.textContent).toContain("Reviewer")
    expect(net.calls).toEqual([])
  } finally {
    await view.close()
    net.restore()
  }
})

test("an attention request hands over the agent's screen, then takes what the user did as its answer", async () => {
  const owed = [question({ id: "qs", spec: { ...spec, screen: true } })]
  const net = install(owed)
  // The screen of the asking thread, and the hold on it.
  const realFetch = globalThis.fetch
  const inner = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    // No live path: happy-dom refuses to load a framed page, and the hold
    // is what this test is about.
    if (path.startsWith("/api/desktop/screen")) {
      if ((init?.method ?? "GET") !== "GET")
        net.calls.push({
          path,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        })
      return Response.json({ sessionId: "ses_a", path: "", held: true })
    }
    return (inner as typeof fetch)(input, init)
  }) as typeof fetch
  const view = await mount(
    <QuestionsProvider>
      <ThreadQuestionCards threadId="ses_a" />
    </QuestionsProvider>,
  )
  const holds = () =>
    net.calls.filter((call) => call.path === "/api/desktop/screen/hold")
  const stage = () => document.querySelector(".ob-screen-takeover")
  try {
    const { container } = view
    // The screen is what is asked for: no reply field, and "done" waits
    // until the screen was taken and given back.
    expect(container.querySelector("textarea")).toBeNull()
    expect(container.textContent).toContain(
      "a arrêté son travail sur cet écran",
    )
    expect(button(container, "C’est fait, à toi").disabled).toBe(true)
    await act(async () => button(container, "Prenez le contrôle").click())
    await flush(120)
    expect(stage()).not.toBeNull()
    // Control was taken, for that thread, once its screen was opened.
    expect(
      net.calls
        .filter((call) => call.path.startsWith("/api/desktop/screen"))
        .map((call) => call.path),
    ).toEqual(["/api/desktop/screen", "/api/desktop/screen/hold"])
    expect(holds().at(-1)?.body).toEqual({ sessionId: "ses_a" })
    // The screen is handed back with the stage.
    await act(async () =>
      button(stage() ?? container, "Fermer l’écran").click(),
    )
    await flush(120)
    expect(stage()).toBeNull()
    expect(button(container, "C’est fait, à toi").disabled).toBe(false)
    await act(async () => trustedClick(button(container, "C’est fait, à toi")))
    await flush()
    expect(net.calls.at(-1)).toEqual({
      path: "/api/questions/qs/answer",
      body: {
        action: "reply",
        text: "L’utilisateur a pris l’écran et indique avoir fait ce qui était demandé.",
      },
    })
    expect(container.querySelector(".ob-thread-questions")).toBeNull()
  } finally {
    await view.close()
    net.restore()
    globalThis.fetch = realFetch
  }
})

test("a reminder opens the conversation the request is answered in, and is its own bell entry", () => {
  expect(
    noticeFromQuestionEvent(
      {
        id: "q",
        title: "Which branch?",
        threadId: "ses_member",
        coordinator: "ses_a",
      },
      "n1",
    ),
  ).toEqual({
    id: "n1",
    kind: "question",
    channel: "reminder",
    dedupeKey: "question-reminder:q",
    title: "L’agent attend toujours votre réponse : Which branch?",
    body: expect.stringContaining("À traiter"),
    sessionId: "ses_a",
  })
  // A conversation's own request opens that conversation.
  expect(
    noticeFromQuestionEvent({ title: "T", threadId: "ses_a" }, "n2").sessionId,
  ).toBe("ses_a")
  // A malformed event still names a request.
  expect(noticeFromQuestionEvent(undefined, "n3").title).toContain(
    "une demande",
  )
})

test("structured Plugin Guard card renders proposed solution, literal untrusted text, 3 direct buttons, and navigates on Review the plan / Accept", async () => {
  const realFetch = globalThis.fetch
  const opened: string[] = []
  const calls: { path: string; body?: unknown }[] = []
  let failOnce = true
  const fixQuestion = {
    id: "q-guard-fix",
    label: "plugin:weather-pro:guard",
    threadId: "ses_guard",
    createdAt: Date.now() - 60_000,
    expiresAt: Date.now() + 86_400_000,
    source: "cron",
    spec: {
      kind: "decision" as const,
      title: "weather-pro · Crash on empty payload",
      context: "fallback context",
      question: "Choose an action",
      options: ["Accept", "Review the plan", "Won't fix"],
      recommended: 1,
      guard: {
        pluginId: "weather-pro",
        issueId: "11111111-1111-1111-1111-111111111111",
        hits: 3,
        issueKind: "bug",
        issueTitle: "Crash on empty payload",
        issueDetail: "Payload with [evil link](https://evil.invalid) crashes",
        verdict: "fix" as const,
        codeGrounded: true,
        summary: "Missing empty-body check",
        solution: "Validate payload before JSON.parse and return HTTP 400.",
        steps: ["Check body length", "Add unit test"],
        files: ["server.ts"],
        verification: "bun test",
      },
    },
  }
  const noFixQuestion = {
    id: "q-guard-nofix",
    label: "plugin:weather-pro:guard",
    threadId: "ses_guard",
    createdAt: Date.now() - 30_000,
    expiresAt: Date.now() + 86_400_000,
    source: "cron",
    spec: {
      kind: "decision" as const,
      title: "weather-pro · Duplicate report",
      context: "fallback",
      question: "Choose",
      options: ["Won't fix", "Review the plan"],
      recommended: 1,
      guard: {
        pluginId: "weather-pro",
        issueId: "22222222-2222-2222-2222-222222222222",
        hits: 1,
        issueKind: "friction",
        issueTitle: "Duplicate report",
        issueDetail: "Already handled",
        verdict: "no_fix" as const,
        codeGrounded: false,
        summary: "Already fixed",
        solution: "",
        steps: [],
        files: [],
        verification: "",
        reason: "Behavior is already documented in CONFIG.md.",
      },
    },
  }
  let inboxItems = [fixQuestion, noFixQuestion]
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, body })
    if (path === "/api/questions" || path === "/api/questions/claim")
      return Response.json({ questions: inboxItems, claimed: [] })
    if (path === "/api/questions/shown") return Response.json({ ok: true })
    if (path === "/api/questions/q-guard-fix/answer") {
      if (failOnce) {
        failOnce = false
        return Response.json({ error: "Marketplace indisponible" }, { status: 502 })
      }
      inboxItems = inboxItems.filter((item) => item.id !== "q-guard-fix")
      return Response.json({
        ok: true,
        threadId: "ses_plan_42",
        openThread: true,
      })
    }
    return Response.json({ ok: true })
  }) as unknown as typeof fetch

  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        <QuestionsProvider lang="en">
          <ThreadQuestionCards
            threadId="ses_guard"
            onOpenThread={(id) => opened.push(id)}
          />
        </QuestionsProvider>,
      )
    })
    // No radio buttons, no "Arrêter cette exécution", no Markdown links from untrusted issueDetail!
    expect(host.querySelectorAll('input[type="radio"]')).toHaveLength(0)
    expect(host.querySelectorAll('a[href="https://evil.invalid"]')).toHaveLength(0)
    expect(host.textContent).toContain("Validate payload before JSON.parse")
    expect(host.textContent).toContain("Behavior is already documented in CONFIG.md.")
    expect(host.textContent).toContain("Text-only triage")

    const actionLabels = [...host.querySelectorAll("button")].map((b) =>
      b.textContent?.trim(),
    )
    expect(actionLabels).toEqual([
      "Accept & fix",
      "Review the plan",
      "Won't fix",
      "Won't fix",
      "Discuss anyway",
    ])

    // Untrusted synthetic .click() must be ignored
    const reviewBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Review the plan",
    )!
    await act(async () => {
      reviewBtn.click()
    })
    expect(
      calls.filter((c) => c.path === "/api/questions/q-guard-fix/answer"),
    ).toHaveLength(0)

    // First trusted click hits transient 502 -> card stays open with inline alert for retry
    await act(async () => {
      trustedClick(reviewBtn)
    })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "Marketplace indisponible",
    )
    expect(opened).toEqual([])

    // Second trusted click succeeds -> removes card and calls onOpenThread("ses_plan_42")
    await act(async () => {
      trustedClick(reviewBtn)
    })
    expect(
      calls.filter((c) => c.path === "/api/questions/q-guard-fix/answer"),
    ).toEqual([
      { path: "/api/questions/q-guard-fix/answer", body: { action: "choice", index: 1 } },
      { path: "/api/questions/q-guard-fix/answer", body: { action: "choice", index: 1 } },
    ])
    expect(opened).toEqual(["ses_plan_42"])
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    globalThis.fetch = realFetch
  }
})

test("QuestionsDialog shows in-flight progress text, blocks close while submitting, and opens thread on Accept", async () => {
  const realFetch = globalThis.fetch
  const opened: string[] = []
  let closed = 0
  let resolveAnswer: ((r: Response) => void) | null = null
  const fixQuestion = {
    id: "q-dialog-guard",
    label: "plugin:weather-pro:guard",
    threadId: "ses_guard",
    createdAt: Date.now() - 60_000,
    expiresAt: Date.now() + 86_400_000,
    source: "cron",
    spec: {
      kind: "decision" as const,
      title: "weather-pro · Crash",
      context: "fallback",
      question: "Choose",
      options: ["Accept", "Review the plan", "Won't fix"],
      recommended: 1,
      guard: {
        pluginId: "weather-pro",
        issueId: "33333333-3333-3333-3333-333333333333",
        hits: 1,
        issueKind: "bug",
        issueTitle: "Crash",
        issueDetail: "Empty input",
        verdict: "fix" as const,
        codeGrounded: true,
        summary: "Guard empty",
        solution: "Validate input.",
        steps: [],
        files: [],
        verification: "bun test",
      },
    },
  }
  let items = [fixQuestion]
  globalThis.fetch = (async (input: string | URL) => {
    const path = new URL(String(input), "http://localhost").pathname
    if (path === "/api/questions" || path === "/api/questions/claim")
      return Response.json({ questions: items, claimed: [] })
    if (path === "/api/questions/q-dialog-guard/answer") {
      return await new Promise<Response>((resolve) => {
        resolveAnswer = (r) => {
          items = []
          resolve(r)
        }
      })
    }
    return Response.json({ ok: true })
  }) as unknown as typeof fetch

  const view = await mount(
    <QuestionsProvider lang="en">
      <QuestionsDialog
        open
        tab="pending"
        onClose={() => {
          closed++
        }}
        onOpenThread={(id) => opened.push(id)}
      />
    </QuestionsProvider>,
  )
  try {
    const dlg = must(document.querySelector('[role="dialog"]'))
    const acceptBtn = button(dlg, "Accept & fix")
    await act(async () => {
      trustedClick(acceptBtn)
    })
    expect(dlg.textContent).toContain("Starting & opening…")
    const closeBtn = dlg.querySelector('button[aria-label="Fermer"]') as HTMLButtonElement
    expect(closeBtn.disabled).toBe(true)

    await act(async () => {
      resolveAnswer?.(
        Response.json({
          ok: true,
          threadId: "ses_fix_99",
          openThread: true,
        }),
      )
    })
    await flush()
    expect(opened).toEqual(["ses_fix_99"])
    expect(closed).toBe(1)
  } finally {
    await view.close()
    globalThis.fetch = realFetch
  }
})

test("a vault request uses the protected owner surface and requires review before sharing a saved login", async () => {
  const realFetch = globalThis.fetch
  const secure = Object.getOwnPropertyDescriptor(window, "isSecureContext")
  Object.defineProperty(window, "isSecureContext", {
    value: true,
    configurable: true,
  })
  const calls: Record<string, unknown>[] = []
  const { WebsiteLogin } = await import("./WebsiteLogin")
  const states: Record<string, string> = {
    status: "ready",
    open: "review",
    share: "shared",
  }
  globalThis.fetch = (async (url, init) => {
    expect(String(url)).toBe("/api/questions/q1/website")
    expect(new Headers(init?.headers).get("x-open-bot-sign-in")).toBe("1")
    const body = JSON.parse(String(init?.body))
    calls.push(body)
    return Response.json({
      state: states[body.action],
      loginPath: "/blog/wp-login.php",
      fields: "credentials",
      revision: String(calls.length),
      saved: true,
      image: body.action === "open" ? "abcd" : undefined,
    })
  }) as typeof fetch
  let receipt = ""
  const item = {
    ...question(),
    spec: {
      ...spec,
      kind: "information" as const,
      signIn: {
        chrome: true,
        origin: "https://shop.example.org",
        report: "Chrome",
      },
    },
  }
  const view = await mount(
    <WebsiteLogin
      item={item}
      answered={(id) => {
        receipt = id
      }}
    />,
  )
  try {
    const { container } = view
    const click = async (label: string) => {
      const button = must(
        Array.from(container.querySelectorAll("button")).find((b) =>
          b.textContent?.includes(label),
        ),
      )
      await act(async () => button.click())
      await flush(5)
    }
    expect(
      container.querySelector('[data-ob-ui-protected="true"]'),
    ).toBeTruthy()
    expect(container.querySelector("h3")?.textContent).toBe(
      "https://shop.example.org/blog/wp-login.php",
    )
    expect(container.querySelector("input")).toBeNull()
    await click("Utiliser un autre compte")
    expect(container.querySelector('input[name="username"]')).toBeTruthy()
    expect(container.querySelector('input[type="password"]')).toBeTruthy()
    expect(calls.length).toBe(1)
    await click("Revenir au compte enregistré")
    expect(container.querySelector("input")).toBeNull()
    await click("Se connecter avec ce compte")
    expect(calls[1]).toEqual({ action: "open", saved: true, revision: "1" })
    expect(container.querySelector("input")).toBeNull()
    expect(container.textContent).toContain("Est-ce le bon compte")
    expect(receipt).toBe("")
    await click("Confirmer ce compte")
    expect(calls[2]).toEqual({ action: "share", save: false, revision: "2" })
    expect(receipt).toBe("q1")
  } finally {
    await view.close()
    globalThis.fetch = realFetch
    if (secure) Object.defineProperty(window, "isSecureContext", secure)
    else Reflect.deleteProperty(window, "isSecureContext")
  }
})

test("foreground claim opens the active conversation dialog, later and reopen preserve the request", async () => {
  const form = {
    ...spec,
    kind: "information",
    ui: {
      size: "medium",
      displayOnly: false,
      engine: "json",
      components: [
        {
          id: "theme",
          type: "select",
          label: "Theme",
          options: ["Dark", "Light"],
          default: "Dark",
        },
      ],
    },
  }
  const net = install(
    [
      question({ spec: form }),
      question({ id: "q2", threadId: "ses_b", spec: form }),
    ],
    undefined,
    ["q1", "q2"],
  )
  function Claim() {
    const { claim } = useQuestions()
    return (
      <button type="button" onClick={claim}>
        Claim
      </button>
    )
  }
  setNoticeFocus({ tab: "chat", sessionId: "ses_a" })
  const view = await mount(
    <QuestionsProvider lang="en">
      <ThreadQuestionCards threadId="ses_a" />
      <Claim />
    </QuestionsProvider>,
  )
  try {
    await act(async () => trustedClick(button(view.container, "Claim")))
    await flush()
    expect(document.querySelectorAll(".ob-agent-dialog")).toHaveLength(1)
    expect(
      document
        .querySelector(".ob-agent-dialog")
        ?.closest("[data-ob-ui-protected]"),
    ).toBeTruthy()
    await act(async () => trustedClick(button(document.body, "Later")))
    expect(net.calls.some((c) => c.path.endsWith("/answer"))).toBe(false)
    await act(async () => trustedClick(button(view.container, "Open dialog")))
    await act(async () => trustedClick(button(document.body, "Send response")))
    await flush()
    expect(net.calls.filter((c) => c.path.endsWith("/answer"))).toEqual([
      {
        path: "/api/questions/q1/answer",
        body: { action: "submit", data: { theme: "Dark" } },
      },
    ])
    expect(document.querySelector(".ob-agent-dialog")).toBeNull()
  } finally {
    setNoticeFocus({ tab: "", sessionId: "" })
    await view.close()
    net.restore()
  }
})

test("display-only views have no waiting mark or request for an answer and show a dismissal receipt", async () => {
  const item = question({
    source: "display",
    spec: {
      ...spec,
      kind: "information",
      ui: { engine: "html", html: "<p>Preview</p>", displayOnly: true, size: "small" },
    },
  })
  const net = install([item], {
    items: [{ ...item, spec, state: "rejected", answer: null, answeredAt: now }],
  })
  const view = await mount(
    <QuestionsProvider>
      <ThreadWaitingMark threadId="ses_a" />
      <ThreadQuestions threadId="ses_a" />
      <QuestionsDialog open tab="pending" onClose={() => {}} />
    </QuestionsProvider>,
  )
  try {
    expect(view.container.querySelector(".ob-waiting-dot")).toBeNull()
    expect(view.container.textContent).toContain("Voir la demande")
    expect(document.body.textContent).toContain("Vue de l’agent (1)")
    expect(document.body.textContent).not.toContain("À traiter")
    await act(async () => button(document.body, "Historique").click())
    await flush()
    expect(document.body.textContent).toContain("Fermée")
    expect(document.body.textContent).not.toContain("Refusée")
  } finally {
    await view.close()
    net.restore()
  }
})

async function privateWebsite(
  reply: (action: string) => Record<string, unknown>,
  test: (
    element: HTMLElement,
    calls: Record<string, unknown>[],
  ) => Promise<void>,
  { en = true, secondSurface = false } = {},
) {
  const previous = globalThis.fetch
  const secure = Object.getOwnPropertyDescriptor(window, "isSecureContext")
  Object.defineProperty(window, "isSecureContext", {
    value: true,
    configurable: true,
  })
  const { WebsiteLogin } = await import("./WebsiteLogin")
  const calls: Record<string, unknown>[] = []
  globalThis.fetch = (async (url, init) => {
    expect(String(url)).toBe("/api/questions/q1/website")
    expect(init?.mode).toBe("same-origin")
    expect(new Headers(init?.headers).get("x-open-bot-website-viewer")).toBe("1")
    const body = JSON.parse(String(init?.body))
    calls.push(body)
    return Response.json({
      privateLogin: true,
      revision: String(calls.length),
      recipient: "https://accounts.example.org",
      siteName: "Example",
      fields: "credentials",
      siteError: "never-display-this-raw-page-message",
      ...reply(body.action),
    })
  }) as typeof fetch
  const card = (
    <WebsiteLogin
      en={en}
      item={{
        ...question(),
        expiresAt: Date.now() + 60000,
        spec: {
          ...spec,
          kind: "information" as const,
          signIn: {
            chrome: true,
            origin: "https://shop.example.org",
            report: "Chrome",
          },
        },
      }}
      answered={() => {}}
    />
  )
  const view = await mount(
    <>
      {card}
      {secondSurface && (
        <div role="dialog" aria-label="Requests">
          {card}
        </div>
      )}
    </>,
  )
  try {
    await flush(10)
    expect(view.container.textContent).not.toContain(
      "never-display-this-raw-page-message",
    )
    expect(
      view.container.querySelector(
        "input:not([type=checkbox]),textarea,[contenteditable=true]",
      ),
    ).toBeNull()
    expect(
      view.container.querySelector('[data-ob-ui-protected="true"]'),
    ).toBeTruthy()
    await test(view.container, calls)
  } finally {
    await view.close()
    globalThis.fetch = previous
    if (secure) Object.defineProperty(window, "isSecureContext", secure)
    else Reflect.deleteProperty(window, "isSecureContext")
  }
}

test("private Chrome offers one deliberate saved login, gives the precise reason and never guesses from an uncertain result", async () => {
  await privateWebsite(
    (action) =>
      action === "status"
        ? { state: "ready", saved: true, hint: "m•••" }
        : action === "open"
          ? { state: "rejected", reason: "password", attemptsUsed: 1 }
          : {
              state: "manual_ready",
              attemptsUsed: 2,
              reason: "unknown",
              canManual: true,
            },
    async (element, calls) => {
      expect(element.textContent).toContain("https://shop.example.org")
      expect(element.textContent).toContain("https://accounts.example.org")
      const useSaved = button(element, "Use saved Example account")
      await act(async () => useSaved.click())
      expect(calls).toHaveLength(1)
      await act(async () => trustedClick(useSaved))
      expect(calls[1]).toEqual({ action: "open", revision: "1", saved: true })
      expect(element.textContent).toContain("didn’t accept that password")
      expect(element.textContent).toContain("one try left")
      expect(element.textContent).not.toContain("m•••")
      await act(async () => trustedClick(button(element, "Check my details")))
      expect(element.textContent).toContain(
        "couldn’t tell whether Example signed you in",
      )
      expect(element.textContent).not.toMatch(
        /password|one try left|Check my details|m•••/,
      )
      expect(button(element, "Finish signing in yourself")).toBeTruthy()
      expect(element.querySelector("input,form")).toBeNull()
      expect(calls.map((c) => c.action)).toEqual(["status", "open", "correct"])
    },
  )
})

test("the active Requests copy alone attaches a private editor, without a local form or automatic retry", async () => {
  await privateWebsite(
    (action) =>
      action === "status" ? { state: "ready" } : { state: "offline" },
    async (element, calls) => {
      expect(
        element.querySelectorAll('canvas[data-private-viewer="guided"]'),
      ).toHaveLength(2)
      expect(calls.filter((c) => c.action === "attach")).toEqual([
        { action: "attach", en: false, revision: "1" },
      ])
      expect(element.querySelector('[role="dialog"]')?.textContent).toContain(
        "Reconnecter",
      )
      expect(calls.some((c) => c.action === "commit")).toBe(false)
      expect(element.querySelector("input,form")).toBeNull()
    },
    { en: false, secondSurface: true },
  )
})

test("a lock ends private Chrome submissions and no manual handoff is offered", async () => {
  await privateWebsite(
    () => ({ state: "stopped", reason: "locked", attemptsUsed: 2 }),
    async (element, calls) => {
      expect(element.textContent).toContain("a verrouillé ce compte")
      expect(buttons(element).map((b) => b.textContent)).toEqual(["Annuler"])
      expect(calls).toHaveLength(1)
    },
    { en: false },
  )
})

test("manual account review needs a trusted grant, cannot save and never falls back to the dashboard password form", async () => {
  await privateWebsite(
    (action) =>
      action === "status"
        ? {
            state: "review",
            manual: true,
            identity: "Account A",
            canSave: true,
          }
        : { state: "ready", privateLogin: false },
    async (element, calls) => {
      expect(element.textContent).toContain("Account A")
      expect(element.querySelector("input")).toBeNull()
      const grant = button(element, "Allow access")
      await act(async () => grant.click())
      expect(calls).toHaveLength(1)
      await act(async () => trustedClick(grant))
      expect(calls[1]).toEqual({ action: "share", revision: "1", save: false })
      expect(element.textContent).toContain("Request a new sign-in")
      expect(element.querySelector("form,input")).toBeNull()
    },
  )
})

const desktopPath = "desktop/view/websockify?token=ses_a&login=q1"
async function desktopWebsite(
  replies: (Record<string, unknown> | "lost")[],
  check: (element: HTMLElement, calls: unknown[]) => Promise<void>,
  { lang = "en" as "en" | "fr", center = false } = {},
) {
  const secure = Object.getOwnPropertyDescriptor(window, "isSecureContext")
  Object.defineProperty(window, "isSecureContext", {
    value: true,
    configurable: true,
  })
  // No network navigation here. The browser suite uses the real noVNC assets.
  const settings = (
    window as unknown as {
      happyDOM: {
        settings: {
          enableIframePageLoading: boolean
          fetch: { interceptor: unknown }
        }
      }
    }
  ).happyDOM.settings
  const previous = settings.enableIframePageLoading
  const interceptor = settings.fetch.interceptor
  settings.fetch.interceptor = {
    beforeAsyncRequest: async ({ window }: { window: typeof globalThis }) =>
      new window.Response("<html></html>"),
  }
  settings.enableIframePageLoading = true
  const owed = [
    question({
      expiresAt: Date.now() + 60000,
      spec: {
        ...spec,
        kind: "information",
        signIn: {
          chrome: true,
          desktop: "Amazon Canada",
          origin: "https://www.amazon.ca",
          report: "Chrome",
        },
      },
    }),
  ]
  const net = install(owed)
  const base = globalThis.fetch
  const calls: unknown[] = []
  const headers: string[][] = []
  globalThis.fetch = (async (url, init) => {
    if (String(url) !== "/api/questions/q1/website") return base(url, init)
    const h = new Headers(init?.headers)
    headers.push([
      h.get("x-open-bot-sign-in") ?? "",
      h.get("x-open-bot-desktop-login") ?? "",
      h.get("x-open-bot-website-viewer") ?? "",
    ])
    calls.push(JSON.parse(String(init?.body)))
    const reply = replies.shift()
    if (!reply || reply === "lost") throw new Error("lost response")
    if (reply.state === "cancelled" || reply.state === "completed")
      owed.length = 0
    return Response.json({
      siteError: "do-not-echo-website-copy",
      fields: "credentials",
      ...reply,
    })
  }) as typeof fetch
  const view = await mount(
    <QuestionsProvider lang={lang}>
      <ThreadQuestionCards threadId="ses_a" />
      {center && <QuestionsDialog open tab="pending" onClose={() => {}} />}
    </QuestionsProvider>,
  )
  try {
    expect(view.container.querySelector("article")?.lang).toBe(lang)
    await check(view.container, calls)
    expect(
      document.querySelector("input, textarea, [contenteditable=true]"),
    ).toBeNull()
    expect(document.body.textContent).not.toContain("do-not-echo-website-copy")
    expect(headers).toEqual(calls.map(() => ["1", "1", "1"]))
    expect(net.calls.filter((call) => !call.path.endsWith("/shown"))).toEqual(
      [],
    )
  } finally {
    await view.close()
    net.restore()
    settings.enableIframePageLoading = previous
    settings.fetch.interceptor = interceptor
    if (secure) Object.defineProperty(window, "isSecureContext", secure)
    else Reflect.deleteProperty(window, "isSecureContext")
  }
}

test("desktop login opens guided fields with consent, recovers lost replies by status and attaches only in Request Center", async () => {
  await desktopWebsite(
    [
      { state: "ready" },
      "lost",
      { state: "opening" },
      {
        state: "guided",
        stage: "credentials",
        revision: "r1",
        attemptsUsed: 0,
        error: "invalid_password",
      },
      { state: "busy" },
      { state: "cancelled" },
    ],
    async (chat, calls) => {
      const center = must(document.querySelector(".ob-request-list"))
      expect(chat.textContent).toContain("https://www.amazon.ca")
      expect(center.textContent).toContain("regular desktop")
      expect(center.textContent).toContain(
        "Agents and desktop apps can see this screen and use your account until you sign out",
      )
      expect(center.querySelector("input, textarea, iframe")).toBeNull()
      const open = button(center, "Start guided sign-in")
      await act(async () => open.click())
      expect(calls).toEqual([{ action: "status" }])
      await act(async () => trustedClick(open))
      expect(center.textContent).toContain("Response lost")
      await act(async () => trustedClick(button(center, "Check status")))
      expect(center.textContent).toContain("Opening Amazon Canada")
      expect(document.querySelector("iframe")).toBeNull()
      await flush(950)
      await flush(20)
      expect(document.querySelector("iframe, input")).toBeNull()
      expect(
        center.querySelector('[data-private-viewer="guided"]'),
      ).toBeTruthy()
      expect(center.textContent).toContain("Enter your password.")
      expect(center.textContent).not.toContain("one try left")
      expect(center.textContent).not.toContain("private window")
      await act(async () => trustedClick(button(center, "Cancel request")))
      expect(calls).toEqual([
        { action: "status" },
        { action: "open" },
        { action: "status" },
        { action: "status" },
        { action: "attach", revision: "r1", en: true },
        { action: "cancel" },
      ])
      expect(chat.querySelector("article")).toBeNull()
    },
    { center: true },
  )
})

test("a stale receipt unlocks only a status check, even with the same field revision", async () => {
  const fields = {
    state: "guided",
    stage: "password",
    revision: "r1",
    attemptsUsed: 0,
  }
  await desktopWebsite(
    [{ ...fields, error: "stale" }, fields, { state: "busy" }],
    async (card, calls) => {
      expect(card.textContent).toContain("Sign-in fields changed")
      expect(card.querySelector("iframe, input, canvas")).toBeNull()
      await act(async () => trustedClick(button(card, "Check status")))
      await flush(20)
      expect(card.textContent).toContain("Enter your Amazon Canada password")
      expect(calls).toEqual([
        { action: "status" },
        { action: "status" },
        { action: "attach", revision: "r1", en: true },
      ])
    },
  )
})

test("a confirmed refusal allows one explicit retry bound to the rejected revision", async () => {
  await desktopWebsite(
    [
      {
        state: "rejected",
        reason: "invalid_code",
        revision: "r1",
        attemptsUsed: 1,
        path: desktopPath,
      },
      { state: "guided", stage: "code", revision: "r2", attemptsUsed: 1 },
      { state: "busy" },
    ],
    async (card, calls) => {
      expect(card.textContent).toContain("didn’t accept that verification code")
      expect(card.textContent).toContain("one try left")
      const retry = button(card, "Check my details")
      await act(async () => retry.click())
      expect(calls).toEqual([{ action: "status" }])
      await act(async () => trustedClick(retry))
      await flush(20)
      expect(card.textContent).toContain(
        "Enter your Amazon Canada verification code",
      )
      expect(card.querySelector("iframe")).toBeNull()
      expect(card.textContent).not.toContain("Finish on desktop")
      expect(calls).toEqual([
        { action: "status" },
        { action: "retry", revision: "r1" },
        { action: "attach", revision: "r2", en: true },
      ])
    },
  )
})

test("device approval polls by status and waits for owner review in the same Chrome profile", async () => {
  await desktopWebsite(
    [
      {
        state: "checking",
        reason: "device",
        revision: "before",
        attemptsUsed: 1,
      },
      { state: "review", image: "YWJj", revision: "after", attemptsUsed: 1 },
      { state: "completed" },
    ],
    async (card, calls) => {
      expect(card.textContent).toContain("Approve sign-in on your device")
      expect(card.textContent).not.toContain("one try left")
      await flush(950)
      expect(card.textContent).toContain("continue in this Chrome profile")
      expect(card.querySelector("iframe, input, canvas")).toBeNull()
      const image = must(card.querySelector("img"))
      expect(image.src).toBe("data:image/jpeg;base64,YWJj")
      const confirm = button(card, "Confirm account")
      expect(confirm.disabled).toBe(false)
      await act(async () => confirm.click())
      expect(calls).toEqual([{ action: "status" }, { action: "status" }])
      await act(async () => trustedClick(confirm))
      expect(calls.at(-1)).toEqual({ action: "finish", revision: "after" })
      expect(card.querySelector("article")).toBeNull()
    },
  )
})

test("unsupported and uncertain outcomes can check status or cancel without another attempt or desktop fallback", async () => {
  const failures = {
    changed: "page changed",
    unknown: "couldn’t tell",
    destination: "unexpected site",
    locked: "locked this account",
    limited: "Too many attempts",
    denied: "approval was denied",
    recovery: "account recovery",
    unavailable: "Sign-in fields are unavailable",
    timeout: "sign-in check timed out",
  }
  for (const [reason, message] of Object.entries(failures)) {
    const refreshable = ["changed", "unknown", "timeout"].includes(reason)
    const stopped = {
      state: "unsupported",
      reason,
      attemptsUsed: 1,
      revision: "r1",
      path: desktopPath,
    }
    await desktopWebsite(
      [stopped, ...(refreshable ? [stopped] : []), { state: "cancelled" }],
      async (card, calls) => {
        expect(card.textContent).toContain(message)
        expect(card.querySelector("iframe, input, canvas")).toBeNull()
        expect(card.textContent).not.toContain("one try left")
        expect(card.textContent).not.toContain("Finish on desktop")
        if (refreshable)
          await act(async () => trustedClick(button(card, "Check status")))
        else expect(card.textContent).not.toContain("Check status")
        await act(async () => trustedClick(button(card, "Cancel request")))
        expect(calls).toEqual([
          { action: "status" },
          ...(refreshable ? [{ action: "refresh", revision: "r1" }] : []),
          { action: "cancel" },
        ])
      },
    )
  }
})

test("only two rejections and a separate owner click can mount one request-bound desktop viewer", async () => {
  await desktopWebsite(
    [
      ...[undefined, 0, 1, 3, 2].map((attemptsUsed) => ({
        state: "desktop",
        revision: "fallback",
        path: desktopPath,
        attemptsUsed,
        reason: "password",
      })),
      { state: "cancelled" },
    ],
    async (chat, calls) => {
      const center = must(document.querySelector(".ob-request-list"))
      for (let i = 0; i < 4; i++) {
        expect(center.textContent).not.toContain("Finish on desktop")
        expect(document.querySelector("iframe")).toBeNull()
        await act(async () => trustedClick(button(center, "Check status")))
      }
      expect(center.textContent).toContain("Both sign-in attempts failed")
      expect(center.textContent).toContain("didn’t accept that password")
      expect(document.querySelector("iframe, input, canvas")).toBeNull()
      await act(async () => trustedClick(button(center, "Finish on desktop")))
      expect(document.querySelectorAll("iframe")).toHaveLength(1)
      const dialog = must(center.querySelector("dialog[open]"))
      const frame = must(dialog.querySelector("iframe"))
      expect(new URL(frame.src).searchParams.get("path")).toBe(desktopPath)
      expect(frame.closest("[data-ob-ui-protected=true]")).toBeTruthy()
      expect(button(dialog, "Return control").disabled).toBe(true)
      await act(async () => trustedClick(button(dialog, "Minimize")))
      expect(document.querySelector("iframe")).toBeNull()
      await act(async () => trustedClick(button(center, "Finish on desktop")))
      expect(document.querySelectorAll("iframe")).toHaveLength(1)
      await act(async () =>
        trustedClick(
          button(must(center.querySelector("dialog")), "Cancel request"),
        ),
      )
      expect(calls).toEqual(
        ["status", "status", "status", "status", "status", "cancel"].map(
          (action) => ({
            action,
          }),
        ),
      )
      expect(chat.querySelector("article")).toBeNull()
    },
    { center: true },
  )
})

test("French desktop login handles an existing session, stale socket paths and a lost cancellation without replay", async () => {
  await desktopWebsite(
    [
      {
        state: "desktop",
        revision: "fallback",
        path: desktopPath.replace("q1", "old"),
        reason: "credentials",
        attemptsUsed: 2,
      },
      {
        state: "desktop",
        revision: "fallback",
        path: desktopPath,
        reason: "credentials",
        attemptsUsed: 2,
      },
      "lost",
      { state: "cancelled" },
    ],
    async (card, calls) => {
      expect(card.textContent).toContain("votre bureau habituel")
      expect(card.textContent).toContain("jusqu’à votre déconnexion")
      expect(card.textContent).not.toContain("Terminer sur le bureau")
      await act(async () => trustedClick(button(card, "Vérifier l’état")))
      expect(card.textContent).toContain("Terminer sur le bureau")
      expect(card.querySelector("iframe")).toBeNull()
      await act(async () => trustedClick(button(card, "Annuler la demande")))
      expect(card.textContent).toContain("Réponse perdue")
      await act(async () => trustedClick(button(card, "Vérifier l’état")))
      expect(card.querySelector("article")).toBeNull()
      expect(calls).toEqual(
        ["status", "status", "cancel", "status"].map((action) => ({ action })),
      )
    },
    { lang: "fr" },
  )
})

test("unavailable, recording, interrupted and other-device responses never fall back to a website form or viewer", async () => {
  await desktopWebsite(
    [
      "unavailable",
      "recording",
      "held",
      "interrupted",
      "otherDevice",
      "forbidden",
    ].map((state) => ({ state, path: desktopPath })),
    async (card, calls) => {
      for (const note of [
        "Desktop unavailable",
        "Stop screen recording",
        "Return control of this conversation’s screen first",
        "Sign-in interrupted",
        "device where you started",
      ]) {
        expect(card.textContent).toContain(note)
        expect(card.querySelector("iframe, input, textarea")).toBeNull()
        await act(async () =>
          trustedClick(
            button(
              card,
              note === "Sign-in interrupted" || note.startsWith("device")
                ? "Check status"
                : "Start guided sign-in",
            ),
          ),
        )
      }
      expect(card.textContent).toContain("secure window")
      expect(calls).toEqual(
        ["status", "open", "open", "open", "status", "status"].map(
          (action) => ({ action }),
        ),
      )
    },
  )
})
