import { describe, expect, test } from "bun:test"
import { act, StrictMode } from "react"
import { QuestionsProvider, ThreadQuestions } from "./AgentQuestions"
import type { Me } from "./api"
import { NewCronResults } from "./CronResults"
import { CronView } from "./CronView"
import { atMsToLocalInput } from "./dashboard-data"
import { setupReactDom } from "./test-support/react-dom"
import { trustedClick } from "./test-trusted"

const { createRoot } = await setupReactDom()

/**
 * R04 rendered contract: opening the edit form of an existing one-shot job
 * pre-fills its instant (in the viewer's zone), leaves the advanced options
 * collapsed for a simple job, and a name-only save sends NO schedule keys —
 * the stored instant must survive untouched.
 */

const HOUR = 3_600_000
const AT_MS = Date.now() + 26 * HOUR

const me: Me = {
  id: "u1",
  email: "c@example.com",
  role: "user",
  language: "fr",
}

const oneShotJob = {
  id: "j1",
  name: "Rappel facture",
  enabled: true,
  nextRunAt: AT_MS,
  lastError: null,
  message: "Rappelle-moi la facture",
  kind: "at",
  cronExpr: null,
  everySeconds: null,
  atMs: AT_MS,
  sessionId: null,
  createdAt: Date.now() - HOUR,
  lastRunAt: null,
  runCount: 0,
  providerId: null,
  modelId: null,
  personaId: null,
  runKind: "prompt",
  script: null,
}

const requests: { path: string; method: string; body: string }[] = []

function installFetch(
  overrides: { job?: unknown; jobs?: unknown[]; notices?: unknown[] } = {},
) {
  const real = (globalThis as any).fetch
  ;(globalThis as any).fetch = (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "")
    const method = init?.method ?? "GET"
    if (method !== "GET") {
      requests.push({
        path,
        method,
        body: typeof init?.body === "string" ? init.body : "",
      })
    }
    const body = path.startsWith("/api/cron/notices")
      ? (overrides.notices ?? [])
      : path === "/api/cron"
        ? (overrides.jobs ?? [overrides.job ?? oneShotJob])
        : path === "/api/models"
          ? { models: [] }
          : path === "/api/personas"
            ? { personas: [] }
            : {}
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
  }
  return () => {
    ;(globalThis as any).fetch = real
  }
}

/** Assert-or-throw: keeps the lint clean without non-null assertions. */
function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("expected element to exist")
  return value
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms: number) {
  await act(async () => {
    await sleep(ms)
  })
}

function buttons(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll("button")] as HTMLButtonElement[]
}

test("parallel runs lock only their own job and a late refresh cannot roll back the list", async () => {
  const jobs = [oneShotJob, { ...oneShotJob, id: "j2", name: "Deux" }]
  const restore = installFetch({ jobs })
  const fallback = globalThis.fetch
  const socket = globalThis.WebSocket
  ;(globalThis as any).WebSocket = class { close() {} }
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  try {
    act(() => root.render(<CronView me={me} />))
    await flush(40)
    const reads: Array<ReturnType<typeof Promise.withResolvers<Response>>> = []
    ;(globalThis as any).fetch = (url: string, init?: RequestInit) => {
      if (url.endsWith("/run")) return Promise.resolve(Response.json({ ok: true }))
      if (url !== "/api/cron") return fallback(url, init)
      const read = Promise.withResolvers<Response>()
      reads.push(read)
      return read.promise
    }
    const runs = buttons(container).filter(b => b.textContent === "Exécuter maintenant")
    await act(async () => must(runs[0]).click())
    expect(must(runs[0]).disabled).toBe(true)
    expect(must(runs[1]).disabled).toBe(false)
    await act(async () => must(runs[1]).click())
    expect(reads).toHaveLength(2)
    await act(async () => must(reads[1]).resolve(Response.json([jobs[1]])))
    expect(container.querySelectorAll(".automation-card")).toHaveLength(1)
    expect(must(runs[1]).disabled).toBe(false)
    await act(async () => must(reads[0]).resolve(Response.json(jobs)))
    expect(container.querySelectorAll(".automation-card")).toHaveLength(1)
  } finally {
    act(() => root.unmount())
    container.remove()
    restore()
    globalThis.WebSocket = socket
  }
})

test("90-second edit displays the exact draft and locks controls until PATCH settles", async () => {
  const restore = installFetch({ job: { ...oneShotJob, kind: "every", everySeconds: 90, atMs: null } })
  const fallback = globalThis.fetch
  const socket = globalThis.WebSocket
  ;(globalThis as any).WebSocket = class { close() {} }
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const patch = Promise.withResolvers<Response>()
  try {
    act(() => root.render(<CronView me={me} />))
    await flush(40)
    const button = (label: string) => must(buttons(container).find(b => b.textContent === label))
    await act(async () => button("Modifier").click())
    const dialog = must(container.querySelector('[role="dialog"]'))
    expect(dialog.textContent).toContain("Toutes les 90 secondes")
    const interval = must([...dialog.querySelectorAll("input")].find(input => input.value === "90"))
    ;(globalThis as any).fetch = (url: string, init?: RequestInit) =>
      init?.method === "PATCH" ? patch.promise : fallback(url, init)
    act(() => button("Enregistrer").click())
    expect(interval.disabled).toBe(true)
    expect(button("Annuler").disabled).toBe(true)
    expect(button("Options avancées").disabled).toBe(true)
    await act(async () => patch.resolve(Response.json({ error: "retry" }, { status: 400 })))
    expect(interval.disabled).toBe(false)
    expect(interval.value).toBe("90")
    act(() => button("Annuler").click())
    await flush(20)
  } finally {
    act(() => root.unmount())
    container.remove()
    restore()
    globalThis.WebSocket = socket
  }
})

test("defer a decision, reopen from its thread and explicitly submit a choice", async () => {
  const realSocket = globalThis.WebSocket
  const realFetch = globalThis.fetch
  const hasFocus = document.hasFocus
  document.hasFocus = () => true
  globalThis.WebSocket = class {
    close() {}
  } as unknown as typeof WebSocket
  const question = {
    id: "q",
    label: "Bilan",
    threadId: "thread",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
    spec: {
      kind: "decision",
      title: "Source indisponible",
      context: "Deux essais",
      question: "Quelle source utiliser ?",
      options: ["Sauvegarde", "Autre site"],
      recommended: 1,
    },
  }
  const answers: unknown[] = []
  let fresh = true
  globalThis.fetch = (async (url, init) => {
    if (url === "/api/questions/q/answer")
      answers.push(JSON.parse(String(init?.body)))
    if (url === "/api/questions" || url === "/api/questions/claim") {
      const claimed = url === "/api/questions/claim" && fresh ? ["q"] : []
      if (claimed.length) fresh = false
      return Response.json({
        questions: answers.length ? [] : [question],
        claimed,
      })
    }
    return Response.json([])
  }) as typeof fetch
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  const button = (label: string) =>
    must(buttons(container).find((b) => b.textContent?.includes(label)))
  try {
    act(() =>
      root.render(
        <StrictMode>
          <QuestionsProvider>
            <ThreadQuestions threadId="thread" />
            <NewCronResults onOpenThread={() => {}} />
          </QuestionsProvider>
        </StrictMode>,
      ),
    )
    await flush(180)
    expect(container.textContent).toContain("Sauvegarde · Recommandé")
    expect(button("Envoyer la réponse").disabled).toBe(true)
    act(() => button("Décider plus tard").click())
    window.dispatchEvent(new Event("focus"))
    await flush(180)
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(answers).toEqual([])
    act(() => button("Répondre à l’automatisation").click())
    act(() =>
      must(
        container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1],
      ).click(),
    )
    await act(async () => button("Envoyer la réponse").click())
    expect(answers).toEqual([])
    await act(async () => trustedClick(button("Envoyer la réponse")))
    expect(answers).toEqual([{ action: "choice", index: 1 }])
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(container.textContent).not.toContain("Répondre à l’automatisation")
  } finally {
    await act(async () => root.unmount())
    container.remove()
    document.hasFocus = hasFocus
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})

test("only the foreground dashboard requests output and live results join the same dialog", async () => {
  const realSocket = globalThis.WebSocket
  const realFetch = globalThis.fetch
  const hasFocus = document.hasFocus
  let focused = false
  document.hasFocus = () => focused
  let emit = () => {}
  class Socket {
    onmessage?: (event: { data: string }) => void
    constructor() {
      emit = () => this.onmessage?.({ data: '{"type":"cron.notices"}' })
    }
    close() {}
  }
  globalThis.WebSocket = Socket as unknown as typeof WebSocket
  const result = {
    id: "first",
    jobName: "Bilan",
    jobId: "j1",
    summary: "**Premier rapport**",
    createdAt: Date.now(),
    deliverySessionId: "thread",
  }
  const batches = [
    [result, { ...result, id: "second", summary: "Autre rapport" }],
    [{ ...result, id: "live", jobName: "Veille", summary: "Mise à jour" }],
  ]
  globalThis.fetch = (async (url, init) => {
    if (url !== "/api/cron/notices/claim" || init?.method !== "POST")
      return Response.json({})
    return Response.json(batches.shift() ?? [])
  }) as typeof fetch
  const opened: string[] = []
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    act(() => {
      root.render(
        <StrictMode>
          <NewCronResults onOpenThread={(id) => opened.push(id)} />
        </StrictMode>,
      )
    })
    await flush(150)
    expect(batches).toHaveLength(2)
    focused = true
    window.dispatchEvent(new Event("focus"))
    await flush(150)
    expect(container.querySelector("strong")?.textContent).toBe(
      "Premier rapport",
    )
    expect(container.textContent).toContain("Autre rapport")
    emit()
    await flush(150)
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    expect(container.querySelectorAll("article")).toHaveLength(3)
    expect(container.textContent).toContain("Mise à jour")
    const openThread =
      container.querySelector<HTMLButtonElement>("article button")
    act(() => must(openThread).click())
    expect(opened).toEqual(["thread"])
    window.dispatchEvent(new Event("focus"))
    await flush(150)
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    container.remove()
    document.hasFocus = hasFocus
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})

describe("CronView — search field (rendered)", () => {
  test("failed filter reveals matching guards and editing a past job preserves its schedule", async () => {
    const socket = globalThis.WebSocket
    globalThis.WebSocket = class {
      close() {}
    } as unknown as typeof WebSocket
    const restore = installFetch({
      jobs: [
        oneShotJob,
        {
          ...oneShotJob,
          id: "past",
          name: "plugin:demo:guard",
          enabled: false,
          atMs: Date.now() - HOUR,
          lastError: "Erreur de synchronisation",
        },
      ],
    })
    const host = document.body.appendChild(document.createElement("div"))
    const root = createRoot(host)
    try {
      await act(async () => root.render(<CronView me={me} />))
      await flush(60)
      const click = async (text: string) =>
        act(async () =>
          must(
            buttons(host).find((b) => b.textContent?.startsWith(text)),
          ).click(),
        )
      await click("En échec")
      expect(host.textContent).toContain("Erreur de synchronisation")
      expect(host.textContent).not.toContain("Rappel facture")
      await click("Modifier")
      requests.length = 0
      await click("Enregistrer")
      const patch = must(requests.find((r) => r.method === "PATCH"))
      expect(patch.path).toBe("/api/cron/past")
      expect(JSON.parse(patch.body).atMs).toBeUndefined()
    } finally {
      await act(async () => root.unmount())
      host.remove()
      restore()
      globalThis.WebSocket = socket
    }
  })
  test("loaded jobs come with a search field above the list", async () => {
    const RealSocket = (globalThis as any).WebSocket
    ;(globalThis as any).WebSocket = class {
      close() {}
    }
    const restoreFetch = installFetch()
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        <StrictMode>
          <CronView me={me} />
        </StrictMode>,
      )
    })
    try {
      await flush(60)
      expect(container.textContent).toContain("Rappel facture")
      const field = container.querySelector(
        'input[type="search"]',
      ) as HTMLInputElement | null
      expect(field).toBeTruthy()
      expect(must(field).getAttribute("aria-label")).toBe(
        "Filtrer les automatisations",
      )
      expect(must(field).getAttribute("placeholder")).toBe(
        "Filtrer les automatisations",
      )
    } finally {
      await act(async () => root.unmount())
      container.remove()
      restoreFetch()
      ;(globalThis as any).WebSocket = RealSocket
    }
  })
})

describe("CronView — plugin guards under one collapsible (rendered)", () => {
  const guardJob = (id: string, pluginId: string, pluginName: string) => ({
    ...oneShotJob,
    id,
    name: `plugin:${pluginId}:guard`,
    kind: "cron",
    cronExpr: "0 9 * * *",
    atMs: null,
    runKind: "auto",
    script: "check-updates",
    message: "guard",
    plugin: { id: pluginId, name: pluginName },
  })

  test("guards collapse by default; the header still signals result and error", async () => {
    const RealSocket = (globalThis as any).WebSocket
    ;(globalThis as any).WebSocket = class {
      close() {}
    }
    localStorage.removeItem("ob-cron-guards-open")
    const restoreFetch = installFetch({
      jobs: [
        oneShotJob,
        guardJob("g1", "weather-pro", "Weather Pro"),
        {
          ...guardJob("g2", "stock", "Stock"),
          lastError: "dépôt injoignable",
        },
      ],
      notices: [
        {
          id: "n1",
          jobId: "g1",
          jobName: "plugin:weather-pro:guard",
          summary: "Nouveau fil de discussion.",
          createdAt: Date.now() - HOUR,
          viewedAt: null,
        },
      ],
    })
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        <StrictMode>
          <CronView me={me} />
        </StrictMode>,
      )
    })
    try {
      await flush(60)
      // The user's own automation stays in the main list, expanded.
      expect(container.textContent).toContain("Rappel facture")
      const toggle = buttons(container).find((button) =>
        button.textContent?.includes("Garde des plugins"),
      )
      expect(toggle).toBeTruthy()
      expect(must(toggle).getAttribute("aria-expanded")).toBe("false")
      // Both guards count on the header, and their signals ride it too:
      // an unviewed guard result and a failed guard are never hidden.
      expect(must(toggle).textContent).toContain("2")
      expect(must(toggle).textContent).toContain("nouveau résultat")
      expect(must(toggle).textContent).toContain("échec")
      // Collapsed: no guard card (plugin title, error text) in the list.
      expect(container.textContent).not.toContain("Weather Pro")
      expect(container.textContent).not.toContain("dépôt injoignable")
      expect(
        buttons(container).filter((b) => b.textContent === "Modifier"),
      ).toHaveLength(1)
      // Expand: every guard gets its full card, titled by its plugin.
      await act(async () => {
        must(toggle).click()
        await sleep(20)
      })
      expect(must(toggle).getAttribute("aria-expanded")).toBe("true")
      expect(container.textContent).toContain("Weather Pro")
      expect(container.textContent).toContain("Stock")
      expect(container.textContent).toContain("dépôt injoignable")
      expect(
        buttons(container).filter((b) => b.textContent === "Modifier"),
      ).toHaveLength(3)
      // Collapse again: the cards leave with it.
      await act(async () => {
        must(toggle).click()
        await sleep(20)
      })
      expect(must(toggle).getAttribute("aria-expanded")).toBe("false")
      expect(container.textContent).not.toContain("Weather Pro")
    } finally {
      await act(async () => root.unmount())
      container.remove()
      restoreFetch()
      ;(globalThis as any).WebSocket = RealSocket
    }
  })
})

describe("CronView — one-shot edit (R04, rendered)", () => {
  test("pre-filled date, collapsed advanced, name-only save sends no schedule", async () => {
    // WebSocket (event stream) must not connect for real.
    const RealSocket = (globalThis as any).WebSocket
    ;(globalThis as any).WebSocket = class {
      close() {}
    }
    const restoreFetch = installFetch()
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        <StrictMode>
          <CronView me={me} />
        </StrictMode>,
      )
    })
    try {
      await flush(60)
      const edit = buttons(container).find(
        (button) => button.textContent === "Modifier",
      )
      expect(edit).toBeTruthy()
      await act(async () => {
        must(edit).click()
        await sleep(20)
      })
      // the datetime field holds the job's instant in the viewer's zone —
      // not empty, not a UTC relabel
      const dateInput = container.querySelector(
        'input[type="datetime-local"]',
      ) as HTMLInputElement | null
      expect(dateInput).toBeTruthy()
      expect(must(dateInput).value).toBe(atMsToLocalInput(AT_MS))
      // a simple one-shot job keeps the advanced options collapsed
      const advanced = buttons(container).find((button) =>
        button.textContent?.includes("Options avancées"),
      )
      expect(advanced).toBeTruthy()
      expect(must(advanced).getAttribute("aria-expanded")).toBe("false")
      // Saving the untouched form is the same wire contract a name-only
      // edit takes: scheduleUnchanged() omits every schedule key, so the
      // server keeps the stored instant to the millisecond. (Typing into a
      // controlled input is not simulatable under happy-dom + React 19 —
      // React's delegated input listener never sees programmatic events —
      // so the name change itself is exercised by scheduleUnchanged's
      // purity: any field the user DID touch would be re-sent with its
      // schedule, as pinned in cron-helpers/dashboard-data tests.)
      requests.length = 0
      const save = buttons(container).find(
        (button) => button.textContent === "Enregistrer",
      )
      expect(save).toBeTruthy()
      await act(async () => {
        must(save).click()
        await sleep(40)
      })
      const patch = requests.find((request) => request.method === "PATCH")
      expect(patch).toBeTruthy()
      expect(must(patch).path).toBe("/api/cron/j1")
      const sent = JSON.parse(must(patch).body) as Record<string, unknown>
      expect(sent.name).toBe("Rappel facture")
      // the schedule is OMITTED: the server keeps the stored instant
      expect(sent.kind).toBeUndefined()
      expect(sent.atMs).toBeUndefined()
      expect(sent.cronExpr).toBeUndefined()
      expect(sent.everySeconds).toBeUndefined()
    } finally {
      await act(async () => root.unmount())
      container.remove()
      restoreFetch()
      ;(globalThis as any).WebSocket = RealSocket
    }
  })

  test("the result opens in the thread the job created", async () => {
    const RealSocket = (globalThis as any).WebSocket
    ;(globalThis as any).WebSocket = class {
      close() {}
    }
    const job = {
      ...oneShotJob,
      sessionId: "ses_delivery",
      lastRunAt: Date.now() - HOUR,
      runCount: 1,
    }
    const restoreFetch = installFetch({
      job,
      notices: [
        {
          id: "n1",
          jobId: "j1",
          jobName: "Rappel facture",
          summary: "La facture est prête.",
          createdAt: Date.now() - HOUR,
          viewedAt: null,
        },
      ],
    })
    const opened: string[] = []
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        <StrictMode>
          <CronView
            me={me}
            onOpenThread={(sessionId) => opened.push(sessionId)}
          />
        </StrictMode>,
      )
    })
    try {
      await flush(60)
      // The job card names the delivery thread it publishes into.
      const cardThread = buttons(container).find(
        (button) => button.textContent === "Ouvrir le fil",
      )
      expect(cardThread).toBeTruthy()
      await act(async () => {
        must(cardThread).click()
        await sleep(20)
      })
      expect(opened).toEqual(["ses_delivery"])
      // The result dialog offers the same thread, and leaves for it.
      const resultButton = buttons(container).find(
        (button) => button.textContent === "Résultat",
      )
      expect(resultButton).toBeTruthy()
      await act(async () => {
        must(resultButton).click()
        await sleep(20)
      })
      const dialog = container.querySelector('[role="dialog"]')
      expect(dialog).toBeTruthy()
      expect(must(dialog).textContent).toContain("La facture est prête.")
      const dialogThread = buttons(must(dialog) as HTMLElement).find(
        (button) => button.textContent === "Ouvrir le fil",
      )
      expect(dialogThread).toBeTruthy()
      await act(async () => {
        must(dialogThread).click()
        await sleep(20)
      })
      expect(opened).toEqual(["ses_delivery", "ses_delivery"])
      expect(container.querySelector('[role="dialog"]')).toBeFalsy()
    } finally {
      await act(async () => root.unmount())
      container.remove()
      restoreFetch()
      ;(globalThis as any).WebSocket = RealSocket
    }
  })

  test("the dashboard alert deep link (?job=ID) opens that job's editor", async () => {
    const RealSocket = (globalThis as any).WebSocket
    ;(globalThis as any).WebSocket = class {
      close() {}
    }
    const restoreFetch = installFetch()
    history.replaceState(null, "", "/automations?job=j1")
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        <StrictMode>
          <CronView me={me} />
        </StrictMode>,
      )
    })
    try {
      await flush(80)
      expect(container.querySelector("[data-dashboard-ready]")).toBeTruthy()
      // the dialog opened by itself with the right job
      expect(container.querySelector('[role="dialog"]')).toBeTruthy()
      const dateInput = container.querySelector(
        'input[type="datetime-local"]',
      ) as HTMLInputElement | null
      expect(dateInput).toBeTruthy()
      expect(must(dateInput).value).toBe(atMsToLocalInput(AT_MS))
      // App-stack contract: the editor IS the ?job= screen while open —
      // Back closes it (instead of skipping past it), a reload restores
      // it, and Cancel leaves the entry, clearing the param.
      expect(location.search).toBe("?job=j1")
      const cancel = buttons(container).find(
        (button) => button.textContent?.trim() === "Annuler",
      )
      await act(async () => {
        must(cancel).dispatchEvent(
          new window.MouseEvent("click", { bubbles: true }),
        )
      })
      await flush(20)
      expect(container.querySelector('[role="dialog"]')).toBeFalsy()
      expect(location.search).toBe("")
      // an unknown id stays closed (the list is the answer)
    } finally {
      await act(async () => root.unmount())
      container.remove()
      restoreFetch()
      history.replaceState(null, "", "/")
      ;(globalThis as any).WebSocket = RealSocket
    }
  })

  test("toolbar aligns action buttons together, places desktop help below, and simplifies technical job errors", async () => {
    const RealSocket = (globalThis as any).WebSocket
    ;(globalThis as any).WebSocket = class {
      close() {}
    }
    const rawError =
      "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"
    const restoreFetch = installFetch({
      jobs: [
        {
          ...oneShotJob,
          id: "j-net",
          name: "veille-ia",
          lastError: rawError,
        },
        {
          ...oneShotJob,
          id: "j-plain",
          name: "sync-docs",
          lastError: "Erreur de synchronisation",
        },
      ],
    })
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        <StrictMode>
          <CronView me={{ ...me, language: "fr" }} />
        </StrictMode>,
      )
    })
    try {
      await flush(80)
      const tools = must(container.querySelector(".automation-tools"))
      const actions = must(tools.querySelector(".automation-actions"))
      const actionLabels = Array.from(actions.querySelectorAll("button")).map(
        (b) => b.getAttribute("aria-label") || b.textContent?.trim(),
      )
      expect(actionLabels).toEqual([
        "Nouvelle automatisation",
        "Enseigner par écrit",
        "Recharger les automatisations",
      ])
      // The collapsible desktop help lives outside the horizontal toolbar row.
      expect(tools.querySelector("details.ob-teach-help")).toBeNull()
      const help = must(
        container.querySelector(".ob-teach-panel details.ob-teach-help"),
      )
      expect(help.hasAttribute("open")).toBe(false)
      expect(help.querySelector("summary")?.textContent).toContain(
        "Comment faire une démonstration sur le bureau",
      )

      // Technical errors show a plain-language message first and tuck raw details in a collapsed disclosure.
      const cards = Array.from(container.querySelectorAll(".automation-card"))
      const netCard = must(
        cards.find((c) => c.textContent?.includes("veille-ia")),
      )
      const primaryError = must(
        netCard.querySelector(".automation-error > span, .automation-error > p"),
      )
      expect(primaryError.textContent).toBe(
        "La connexion avec l’assistant a été interrompue. Réessayez maintenant ou attendez la prochaine exécution.",
      )
      const techDetails = must(
        netCard.querySelector("details.automation-error-details"),
      )
      expect(techDetails.hasAttribute("open")).toBe(false)
      expect(techDetails.querySelector("code")?.textContent).toBe(rawError)

      // Already-plain errors render directly without a technical details toggle.
      const plainCard = must(
        cards.find((c) => c.textContent?.includes("sync-docs")),
      )
      expect(plainCard.textContent).toContain("Erreur de synchronisation")
      expect(plainCard.querySelector("details.automation-error-details")).toBeNull()
    } finally {
      await act(async () => root.unmount())
      container.remove()
      restoreFetch()
      ;(globalThis as any).WebSocket = RealSocket
    }
  })
})
