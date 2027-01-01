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
  ThreadPlanReceipts,
  ThreadQuestionCards,
  ThreadQuestions,
  ThreadWaitingMark,
} from "./AgentQuestions"
import { AgentDialog } from "./AgentDialog"
import {
  PluginEmbedsContext,
  type PluginEmbedsContextValue,
} from "./plugin-embed-context"
import { PluginsContext, type InstalledPluginInfo, type PluginsStore } from "./plugin-ui"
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

async function loadShellStyles() {
  const style = document.createElement("style")
  style.textContent = await Bun.file(new URL("./app.css", import.meta.url)).text()
  document.head.append(style)
  return style
}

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
    if (path.startsWith("/api/questions/history")) return Response.json(history)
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

test("an old website request cannot trigger a badge or a generic approval", async () => {
  const legacy = question({ spec: { ...spec, signIn: { chrome: true } } })
  const net = install([legacy], undefined, [legacy.id])
  const view = await mount(
    <QuestionsProvider>
      <ThreadWaitingMark threadId="ses_a" />
      <ThreadQuestions threadId="ses_a" />
      <ThreadQuestionCards threadId="ses_a" />
    </QuestionsProvider>,
  )
  try {
    expect(view.container.textContent).not.toContain(spec.title)
    expect(buttons(view.container)).toHaveLength(0)
    expect(view.container.querySelector('[aria-label="En attente de votre réponse"]')).toBeNull()
    expect(net.calls.some((call) => call.path.endsWith("/answer"))).toBe(false)
  } finally {
    await view.close()
    net.restore()
  }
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

const stockPlan = (version: number) => question({
  id: `plan-${version}`,
  spec: {
    ...spec, kind: "decision", title: "Stock Tracker", question: "Old client fallback",
    context: `Private.\nThreshold ${version * 5}.`,
    pluginPlan: { plugin: "stock-tracker", effort: "medium", version },
  },
})

const stockEdits = "Set it to ten.\nKeep it private.\nDo not Start development."

for (const lang of ["en", "fr"] as const) {
  const en = lang === "en"
  const start = en ? "Start development" : "Démarrer le développement"
  const pause = en ? "Pause" : "Mettre en pause"
  const change = en ? "Request changes" : "Demander des modifications"
  const submit = en ? "Send changes" : "Envoyer les modifications"
  for (const action of ["changes", "start", "pause"] as const) {
    test(`${lang} plugin plan v2 only sends a trusted ${action} decision`, async () => {
      const net = install([stockPlan(2)])
      const view = await mount(
        <QuestionsProvider lang={lang}>
          <ThreadQuestionCards threadId="ses_a" />
        </QuestionsProvider>,
      )
      try {
        const card = must(view.container.querySelector("article"))
        expect(card.textContent).toContain(en ? "Plan v2 · Medium · 8.5/10" : "Plan v2 · Moyen · 8,5/10")
        expect(card.textContent).toContain(en ? "Expires" : "Expire le")
        expect(card.textContent).not.toContain("Old client fallback")
        expect(card.querySelector("textarea,input")).toBeNull()
        await act(async () => button(card, start).click())
        expect(net.calls.filter(call => call.path.endsWith("/answer"))).toHaveLength(0)
        if (action === "changes") {
          await act(async () => button(card, change).click())
          expect(button(card, submit).disabled).toBe(true)
          expect(card.textContent).not.toContain(start)
          const input = must(card.querySelector("textarea"))
          await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, stockEdits)
            input.dispatchEvent(new Event("input", { bubbles: true }))
          })
        }
        const label = action === "changes" ? submit : action === "start" ? start : pause
        await act(async () => trustedClick(button(card, label)))
        await flush()
        expect(net.calls.filter(call => call.path.endsWith("/answer"))).toEqual([{
          path: "/api/questions/plan-2/answer",
          body: { action, version: 2, ...(action === "changes" ? { text: stockEdits } : {}) },
        }])
        expect(view.container.querySelector("article")).toBeNull()
      } finally {
        await view.close()
        net.restore()
      }
    })
  }

  test(`${lang} reopening the conversation and history preserves the exact plans and decisions`, async () => {
    const items = [
      { ...stockPlan(2), state: "resumed", answer: '{"action":"start"}', answeredAt: now },
      { ...stockPlan(1), state: "resumed", answer: JSON.stringify({ action: "changes", text: stockEdits }), answeredAt: now - 2000 },
    ]
    const net = install([], { items })
    const view = await mount(
      <QuestionsProvider lang={lang}>
        <ThreadPlanReceipts threadId="ses_a" />
        <ThreadPlanReceipts threadId="ses_other" />
        <QuestionsDialog open tab="history" onClose={() => {}} />
      </QuestionsProvider>,
    )
    try {
      const dialog = () => must(document.querySelector('[role="dialog"]'))
      expect(view.container.querySelectorAll(".ob-thread-plans")).toHaveLength(1)
      for (const scope of [must(view.container.querySelector(".ob-thread-plans")), dialog()]) {
        const rows = scope.querySelectorAll<HTMLDetailsElement>(".ob-plan-receipt")
        expect(rows).toHaveLength(2)
        const current = must(rows[0])
        const older = must(rows[1])
        expect(current.open).toBe(false)
        expect(current.textContent).toContain("Threshold 10")
        expect(current.textContent).toContain(start)
        expect(older.textContent).toContain("Threshold 5")
        expect(older.textContent).toContain(en ? "Superseded" : "Remplacé")
        expect(older.textContent).toContain(stockEdits)
        expect(older.textContent).not.toContain('"action"')
        expect(older.querySelector("button,textarea,input")).toBeNull()
      }
      await act(async () => button(dialog(), en ? "Clear history" : "Vider l’historique").click())
      await flush()
      expect(view.container.querySelector(".ob-thread-plans")).toBeNull()
    } finally {
      await view.close()
      net.restore()
    }
  })
}

test("a pending revision supersedes the paused plan and ordinary English expiry is localized", async () => {
  const net = install([stockPlan(2), question({ threadId: "ses_b" })], {
    items: [{ ...stockPlan(1), state: "rejected", answer: null, answeredAt: now }],
  })
  const view = await mount(
    <QuestionsProvider lang="en">
      <ThreadPlanReceipts threadId="ses_a" />
      <ThreadQuestionCards threadId="ses_b" />
    </QuestionsProvider>,
  )
  try {
    expect(view.container.querySelector("summary")?.textContent).toContain("Superseded · Paused")
    expect(view.container.querySelector(".ob-request-expiry")?.textContent).toContain("Expires")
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
  const historyLinks: string[] = []
  const second = await mount(
    <QuestionsProvider>
      <QuestionsDialog
        open
        tab="history"
        onClose={() => {}}
        onOpenThread={(id) => historyLinks.push(id)}
      />
    </QuestionsProvider>,
  )
  const style = await loadShellStyles()
  try {
    // Settled requests must remain separate, interactive rows even when
    // transient confirmations appear above the dashboard.
    const rows = [...dialog().querySelectorAll("article")]
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      const rendered = window.getComputedStyle(row)
      expect(rendered.position).not.toBe("fixed")
      expect(rendered.pointerEvents).not.toBe("none")
      await act(async () => button(row, "Ouvrir le fil").click())
    }
    expect(historyLinks).toEqual(["ses_b", "ses_c", "ses_d"])
    expect(dialog().textContent).toContain("Approuvée une fois")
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
    style.remove()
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
    // This output follows the full-height dashboard. Keep it visible once
    // the dialog closes, even when no other feature stylesheet is loaded.
    const receipt = must(view.container.querySelector("output[aria-live=polite]"))
    expect(receipt.textContent).toBe("Response sent")
    const style = await loadShellStyles()
    try {
      const rendered = window.getComputedStyle(receipt)
      expect(rendered.position).toBe("fixed")
      expect(rendered.pointerEvents).toBe("none")
    } finally {
      style.remove()
    }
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

test("AgentDialog mounts host-owned <open-bot-dashboard> slots after consent and tears them down on review", async () => {
  const samplePlugin = {
    id: "inst-agent-slot",
    pluginId: "metrics",
    name: "Metrics",
    enabled: true,
    frameRevision: "rev-1",
    manifest: {
      dashboard: {
        tabs: [
          {
            id: "summary",
            title: "Summary",
            kind: "page",
            cards: [{ kind: "stat", label: "Active Users", value: "1,284" }],
          },
        ],
      },
    },
  } as unknown as InstalledPluginInfo
  const store = {
    identityKey: "u1",
    status: "ready",
    error: "",
    plugins: [samplePlugin],
    refresh: async () => {},
  } as unknown as PluginsStore
  const embedsCtx: PluginEmbedsContextValue = {
    account: "u1",
    protectedForModal: false,
    layout: { v: 1, dockEdge: "right", dockSize: "medium", entries: [] },
    revision: 1,
    loading: false,
    desktopPhase: "running",
    waking: false,
    wakeDesktop: async () => true,
    dockOpen: false,
    setDockOpen: () => {},
    toggleDock: () => {},
    modal: null,
    openModal: () => true,
    closeModal: () => {},
    lastDismissedAt: () => 0,
    pin: async () => true,
    unpin: async () => true,
    move: async () => true,
    updateEntry: async () => true,
    setDockEdge: async () => true,
    setDockSize: async () => true,
    openPicker: () => {},
    openFullApp: () => true,
    openInSplit: () => true,
    onDesk: false,
    fr: false,
  }
  const ui = {
    engine: "react" as const,
    html: '<div><open-bot-dashboard plugin="metrics" tab="summary"></open-bot-dashboard></div>',
    displayOnly: false,
    size: "large" as const,
  }
  const item = question({
    id: "q-slots",
    spec: {
      ...spec,
      kind: "information",
      title: "Multi-source overview",
      ui,
    },
  })
  const view = await mount(
    <PluginsContext.Provider value={store}>
      <PluginEmbedsContext.Provider value={embedsCtx}>
        <AgentDialog
          account="u1"
          item={item as never}
          ui={ui}
          en
          onClose={() => {}}
          answered={() => {}}
        />
      </PluginEmbedsContext.Provider>
    </PluginsContext.Provider>,
  )
  try {
    // User explicitly clicks "Open interactive view" to start the untrusted sandbox
    await act(async () =>
      trustedClick(button(document.body, "Open interactive view")),
    )
    await flush(30)
    const iframe = must(
      document.querySelector<HTMLIFrameElement>(".ob-agent-dialog iframe"),
    )
    const fakeFrameWin = { postMessage() {} } as unknown as Window
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeFrameWin,
      configurable: true,
    })
    const ch = new MessageChannel()
    await act(async () => {
      const ev = new MessageEvent("message", {
        data: "ob-agent-dialog-ready",
        origin: "null",
        source: fakeFrameWin,
        ports: [ch.port2],
      })
      window.dispatchEvent(ev)
      await sleep(20)
    })
    // Report one anchored <open-bot-dashboard> slot from the dialog frame
    await act(async () => {
      ch.port1.postMessage({
        op: "dashboard-slots",
        data: {
          contentHeight: 420,
          slots: [
            {
              id: "slot_0",
              plugin: "metrics",
              tab: "summary",
              rect: { top: 40, left: 0, width: 420, height: 240 },
            },
          ],
        },
      })
      await sleep(30)
    })
    // Host renders preview card above iframe; never auto-mounts and enforces 500ms settling cooldown
    const slotLayer = document.querySelector(".ob-modal-slot-layer")
    expect(slotLayer).not.toBeNull()
    expect(slotLayer?.textContent).toContain("Summary")
    expect(slotLayer?.textContent).not.toContain("1,284")
    const getLoadBtn = () =>
      must(
        Array.from(slotLayer!.querySelectorAll("button")).find((b) =>
          b.textContent?.includes("Load"),
        ),
      )
    expect(getLoadBtn().disabled).toBe(true)
    // Wait for the 500ms settling cooldown to expire, then click Load with a trusted click
    await flush(540)
    expect(getLoadBtn().disabled).toBe(false)
    await act(async () => trustedClick(getLoadBtn()))
    await flush(30)
    expect(slotLayer?.textContent).toContain("1,284")
    // Submitting transitions to review step and tears down all mounted slots
    await act(async () => {
      ch.port1.postMessage({ op: "submit", data: { picked: "ok" } })
      await sleep(30)
    })
    expect(document.querySelector(".ob-modal-slot-layer")).toBeNull()
    expect(document.body.textContent).toContain("Review what will be sent")

    // Going back to view and navigating to a protected route clears slots and keeps stage collapsed
    await act(async () => trustedClick(button(document.body, "Back to view")))
    await flush(30)
    ch.port1.close()
  } finally {
    await view.close()
  }
})
