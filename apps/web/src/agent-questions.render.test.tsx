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
  QuestionsDialog,
  QuestionsProvider,
  ThreadQuestionCards,
  ThreadQuestions,
  ThreadWaitingMark,
} from "./AgentQuestions"

/**
 * A conversation's agent files a request (`ob-ask`): it is answered in
 * place at the end of the conversation and leaves a receipt, the thread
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
function install(owed: unknown[], history?: unknown) {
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
      // What the answer route does: an answered request leaves the inbox.
      if (path.endsWith("/answer")) {
        const id = path.split("/").at(-2)
        const at = owed.findIndex((q) => (q as { id: string }).id === id)
        if (at >= 0) owed.splice(at, 1)
      }
    }
    if (path === "/api/questions" || path === "/api/questions/claim")
      return Response.json({ questions: owed, claimed: [] })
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

test("a conversation's request is answered in place, marks the thread, and leaves a receipt", async () => {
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
    await act(async () => button(container, "Approuver une fois").click())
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
    // The card leaves the request's title and the answer behind instead of
    // vanishing.
    expect(view.container.querySelector("article")?.textContent).toBe(
      "Publier le rapportVotre réponse : approuvé une fois",
    )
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
    await act(async () => button(container, "Envoyer la réponse").click())
    await flush()
    expect(net.calls.at(-1)).toEqual({
      path: "/api/questions/qc/answer",
      body: { action: "choice", index: 1 },
    })
    expect(container.textContent).toContain("Votre réponse : B")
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
    expect(container.textContent).toContain("Votre réponse : refusé")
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
    await act(async () => must(approve[1]).click())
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
  } finally {
    await second.close()
    again.restore()
  }
})
