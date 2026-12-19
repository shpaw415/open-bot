import { api } from "./api"
import { startRealtime } from "./companion-realtime"
import { tourTool } from "./companion-tours"
import { uiController } from "./ui-control/runtime"

export type CompanionAvailability = {
  available: boolean
  reason?: string
  billing: "subscription" | "payg"
  creditsPerMinute: number
  maxDurationSeconds: number
  personality: string
  voice: string
  language: "en" | "fr"
  instructions?: string
}

export type CompanionControls = {
  stop(): void
  mute(value: boolean): void
  interrupt(): void
  notify?(text: string): void
}

export type CompanionSessionOptions = {
  availability: CompanionAvailability
  pluginId?: string
  instructions?: string
  tools: boolean
  maxDurationSeconds: number
  threadId?: string
  emit: (type: string, data?: unknown) => void
  confirm: (name: string, description: string) => Promise<boolean>
}

type TaskReceipt = {
  taskId: string
  threadId: string
  status: "running" | "done" | "failed" | "cancelled" | "waiting" | "unknown"
  text?: string
  tourId?: string
  target?: string
}

type RealtimeFactory = typeof startRealtime
type TourExecutor = typeof tourTool

const ACTIVE_STATUSES = new Set(["running", "waiting", "unknown"])
const TASK_POLL_MS = 3000

const TOUR_TOOLS = new Set([
  "dashboard_context",
  "dashboard_navigate",
  "dashboard_highlight",
  "tour_search",
  "tour_start",
  "tour_next",
  "tour_previous",
  "tour_pause",
  "tour_resume",
  "tour_stop",
])

const TASK_TOOLS = new Set([
  "agent_ask",
  "agent_follow_up",
  "agent_status",
  "agent_result",
  "agent_cancel",
  "agent_list",
  "tour_create",
  "thread_context",
  "thread_summary",
  "thread_message",
])

const READ_THREAD_TOOLS = new Set(["thread_context", "thread_summary"])

const TASK_FIELDS: Record<string, readonly string[]> = {
  agent_ask: ["message"],
  agent_follow_up: ["taskId", "message"],
  agent_status: ["taskId"],
  agent_result: ["taskId"],
  agent_cancel: ["taskId"],
  agent_list: [],
  tour_create: ["message"],
  thread_context: [],
  thread_summary: [],
  thread_message: ["message"],
}

const CONTEXT_TOOLS = new Set([
  "user_preferences",
  "plugins_list",
  "plugins_search",
  "memory_recall",
  "memory_remember",
])

const UI_TOOLS = new Set([
  "ui_state",
  "ui_read",
  "ui_navigate",
  "ui_click",
  "ui_type",
  "ui_select",
  "ui_scroll",
  "ui_key",
  "ui_wait",
])

export function companionTools(allowTools: boolean, allowThread: boolean) {
  const list: Record<string, unknown>[] = []
  if (allowTools) {
    list.push(
      {
        type: "function",
        name: "dashboard_context",
        description: "Read the current dashboard page, layout, visible controls and active tour state.",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "dashboard_navigate",
        description: "Navigate the dashboard to an allowed page path (/, /chat, /apps, /automations, /projects, /media, /help, /config/voice, /config/memory, /config/chat, /config/personas, /config/skills, /config/media, /config/language).",
        parameters: {
          type: "object",
          properties: { path: { type: "string", description: "Target dashboard path starting with /." } },
          required: ["path"],
        },
      },
      {
        type: "function",
        name: "dashboard_highlight",
        description: "Visually highlight a single dashboard control by its catalog target ID (from tour_search).",
        parameters: {
          type: "object",
          properties: { target: { type: "string", description: "Catalog target ID (e.g. chat.write, job.new)." } },
          required: ["target"],
        },
      },
      {
        type: "function",
        name: "tour_search",
        description: "Search dashboard controls and existing guided tours matching a user question.",
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "Keywords describing the button, feature or task." } },
          required: ["query"],
        },
      },
      {
        type: "function",
        name: "tour_start",
        description: "Start a validated guided tour by ID (from tour_search or a completed tour_create task).",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Tour ID." },
            step: { type: "string", description: "Optional step ID to start at." },
          },
          required: ["id"],
        },
      },
      {
        type: "function",
        name: "tour_next",
        description: "Advance the active guided tour to the next step.",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "tour_previous",
        description: "Return to the previous step of the active guided tour.",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "tour_pause",
        description: "Pause the active guided tour.",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "tour_resume",
        description: "Resume the paused guided tour.",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "tour_stop",
        description: "End the active guided tour.",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "agent_ask",
        description: "Delegate a question, lookup or multi-step task to the background chat agent while continuing the voice conversation.",
        parameters: {
          type: "object",
          properties: { message: { type: "string", description: "Clear task or question for the chat agent." } },
          required: ["message"],
        },
      },
      {
        type: "function",
        name: "agent_follow_up",
        description: "Send a follow-up instruction to an existing delegated chat agent task.",
        parameters: {
          type: "object",
          properties: {
            taskId: { type: "string", description: "Task ID returned by agent_ask or tour_create." },
            message: { type: "string", description: "Follow-up message." },
          },
          required: ["taskId", "message"],
        },
      },
      {
        type: "function",
        name: "agent_status",
        description: "Check the current status of a delegated background task.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string", description: "Task ID." } },
          required: ["taskId"],
        },
      },
      {
        type: "function",
        name: "agent_result",
        description: "Retrieve the completed text or tour result of a delegated task.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string", description: "Task ID." } },
          required: ["taskId"],
        },
      },
      {
        type: "function",
        name: "agent_cancel",
        description: "Cancel a running delegated background task.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string", description: "Task ID to cancel." } },
          required: ["taskId"],
        },
      },
      {
        type: "function",
        name: "agent_list",
        description: "List recent delegated background tasks and their statuses.",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "tour_create",
        description: "Ask the chat agent to build and validate a personalized guided tour for the user's specific goal.",
        parameters: {
          type: "object",
          properties: { message: { type: "string", description: "What the user wants to learn or be guided through." } },
          required: ["message"],
        },
      },
      {
        type: "function",
        name: "user_preferences",
        description: "Read the user's non-secret preferences (language, chosen assistant personality and setup state).",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "plugins_list",
        description: "List currently installed and enabled plugins, their tabs, floating widgets and declared modals.",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "plugins_search",
        description: "Search the Open-bot plugin marketplace for plugins matching a topic or capability.",
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "Search keywords." } },
          required: ["query"],
        },
      },
      {
        type: "function",
        name: "memory_recall",
        description: "Search the user's personal OpenViking memory for relevant preferences or prior notes.",
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "What to look up in personal memory." } },
          required: ["query"],
        },
      },
      {
        type: "function",
        name: "memory_remember",
        description: "Save a non-secret user preference to personal memory (requires user approval).",
        parameters: {
          type: "object",
          properties: { fact: { type: "string", description: "Short preference or fact to remember." } },
          required: ["fact"],
        },
      },
      {
        type: "function",
        name: "modal_open",
        description: "Open a declared custom modal belonging to an installed plugin (requires user approval).",
        parameters: {
          type: "object",
          properties: {
            pluginId: { type: "string", description: "Installed plugin ID." },
            id: { type: "string", description: "Declared modal ID." },
            data: { type: "object", description: "Optional JSON payload for the modal." },
          },
          required: ["pluginId", "id"],
        },
      },
      {
        type: "function",
        name: "ui_state",
        description: "Read the current dashboard tab state (routes, split screen, focus, hold, mounted plugin frames).",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "ui_read",
        description: "Inspect visible controls, text, and stable element IDs (n1, n2, ...) on the current dashboard page or inside a plugin iframe.",
        parameters: {
          type: "object",
          properties: {
            pane: { type: "string", enum: ["primary", "secondary", "auto"] },
            frame: { type: ["boolean", "string"], description: "Target a mounted plugin iframe (true for first, or plugin slug/title)." },
            selector: { type: "string", description: "Optional CSS selector filter." },
            name: { type: "string", description: "Optional accessible-name substring filter." },
          },
        },
      },
      {
        type: "function",
        name: "ui_navigate",
        description: "Navigate a dashboard pane to a safe route path (never blocked security/admin/key routes).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Dashboard route path starting with /." },
            pane: { type: "string", enum: ["primary", "secondary"] },
          },
          required: ["path"],
        },
      },
      {
        type: "function",
        name: "ui_click",
        description: "Click a visible dashboard or plugin-iframe control by its stable targetId from ui_read (prompts user on screen).",
        parameters: {
          type: "object",
          properties: {
            targetId: { type: "string" },
            pane: { type: "string", enum: ["primary", "secondary", "auto"] },
            frame: { type: ["boolean", "string"] },
          },
          required: ["targetId"],
        },
      },
      {
        type: "function",
        name: "ui_type",
        description: "Type text into a non-sensitive editable field by targetId from ui_read (prompts user on screen).",
        parameters: {
          type: "object",
          properties: {
            targetId: { type: "string" },
            text: { type: "string" },
            pane: { type: "string", enum: ["primary", "secondary", "auto"] },
            frame: { type: ["boolean", "string"] },
          },
          required: ["targetId", "text"],
        },
      },
      {
        type: "function",
        name: "ui_select",
        description: "Select an option in a native select or dropdown combobox by targetId (prompts user on screen).",
        parameters: {
          type: "object",
          properties: {
            targetId: { type: "string" },
            option: { type: "string" },
            pane: { type: "string", enum: ["primary", "secondary", "auto"] },
            frame: { type: ["boolean", "string"] },
          },
          required: ["targetId", "option"],
        },
      },
      {
        type: "function",
        name: "ui_scroll",
        description: "Scroll the active dashboard pane or modal container up or down.",
        parameters: {
          type: "object",
          properties: {
            direction: { type: "string", enum: ["up", "down"] },
            pages: { type: "number" },
            pane: { type: "string", enum: ["primary", "secondary", "auto"] },
            frame: { type: ["boolean", "string"] },
          },
          required: ["direction"],
        },
      },
      {
        type: "function",
        name: "ui_key",
        description: "Send an allowlisted navigation/control key (Enter, Escape, Tab, ArrowUp/Down/Left/Right, Space, Backspace, Home, End, PageUp, PageDown).",
        parameters: {
          type: "object",
          properties: {
            key: { type: "string" },
            pane: { type: "string", enum: ["primary", "secondary", "auto"] },
            frame: { type: ["boolean", "string"] },
          },
          required: ["key"],
        },
      },
      {
        type: "function",
        name: "ui_wait",
        description: "Wait briefly for a route or visible control to appear.",
        parameters: {
          type: "object",
          properties: {
            pane: { type: "string", enum: ["primary", "secondary", "auto"] },
            selector: { type: "string" },
            name: { type: "string" },
            route: { type: "string" },
            timeoutMs: { type: "number" },
          },
        },
      },
    )
  }
  if (allowThread) {
    list.push(
      {
        type: "function",
        name: "thread_context",
        description: "Read recent redacted messages from the user's selected conversation.",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "thread_summary",
        description: "Read a brief summary of the user's selected conversation.",
        parameters: { type: "object", properties: {} },
      },
    )
    if (allowTools) {
      list.push({
        type: "function",
        name: "thread_message",
        description: "Send a message to the user's selected conversation (requires user approval).",
        parameters: {
          type: "object",
          properties: { message: { type: "string", description: "Message to send to the selected conversation." } },
          required: ["message"],
        },
      })
    }
  }
  return list
}

function preview(text: unknown, max = 180) {
  if (typeof text !== "string") return ""
  const clean = text.replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function confirmationFor(
  name: string,
  args: Record<string, unknown>,
  fr: boolean,
): { title: string; description: string } | null {
  switch (name) {
    case "agent_ask":
      return {
        title: fr ? "Déléguer une tâche à l’agent" : "Delegate task to chat agent",
        description: preview(args.message),
      }
    case "agent_follow_up":
      return {
        title: fr ? "Poursuivre une tâche de l’agent" : "Follow up on agent task",
        description: preview(args.message),
      }
    case "agent_cancel":
      return {
        title: fr ? "Annuler une tâche en cours" : "Cancel running task",
        description: fr
          ? `Arrêter la tâche ${preview(args.taskId, 60)}`
          : `Stop task ${preview(args.taskId, 60)}`,
      }
    case "tour_create":
      return {
        title: fr ? "Créer une visite guidée personnalisée" : "Create a personalized guided tour",
        description: preview(args.message),
      }
    case "thread_message":
      return {
        title: fr ? "Envoyer un message dans la conversation" : "Send message to selected conversation",
        description: preview(args.message),
      }
    case "memory_remember":
      return {
        title: fr ? "Enregistrer une préférence en mémoire" : "Save preference to memory",
        description: preview(args.fact),
      }
    case "modal_open":
      return {
        title: fr ? "Ouvrir une fenêtre d’extension" : "Open plugin modal",
        description: `${preview(args.pluginId, 64)} · ${preview(args.id, 64)}`,
      }
    default:
      return null
  }
}

function formatTourEvent(detail: Record<string, unknown>): string | null {
  const type = typeof detail.type === "string" ? detail.type : ""
  if (!type.startsWith("tour.")) return null
  const tourId = typeof detail.tourId === "string" ? detail.tourId : ""
  const stepId = typeof detail.stepId === "string" ? detail.stepId : ""
  const title = typeof detail.title === "string" ? preview(detail.title, 120) : ""
  const description = typeof detail.description === "string" ? preview(detail.description, 260) : ""
  switch (type) {
    case "tour.started":
      return `[Dashboard confirmed] Tour "${tourId}" started at step "${stepId}" (${title}).`
    case "tour.step.visible":
      return `[Dashboard confirmed] Highlight is now visible for step "${stepId}" (${title}). Guidance: ${description}`
    case "tour.step.completed":
      return `[Dashboard confirmed] The user completed step "${stepId}" (${title}).`
    case "tour.target.missing":
      return `[Dashboard event] The target for step "${stepId}" (${title}) is not visible on the page right now. Adapt and help the user.`
    case "tour.paused":
      return `[Dashboard event] Tour "${tourId}" is paused.`
    case "tour.resumed":
      return `[Dashboard event] Tour "${tourId}" resumed at step "${stepId}" (${title}).`
    case "tour.completed":
      return `[Dashboard confirmed] The user completed the entire tour "${tourId}".`
    case "tour.stopped":
      return `[Dashboard event] Tour "${tourId}" ended.`
    default:
      return null
  }
}

function isReceipt(value: unknown): value is TaskReceipt {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return typeof v.taskId === "string" && typeof v.status === "string"
}

function formatTaskUpdate(receipt: TaskReceipt): string {
  const summary = receipt.text ? preview(receipt.text, 500) : ""
  if (receipt.status === "done") {
    if (receipt.tourId) {
      return `[Background task completed] Personalized tour "${receipt.tourId}" was created and validated. You can call tour_start with id "${receipt.tourId}" now.${summary ? ` Agent note: ${summary}` : ""}`
    }
    if (receipt.target) {
      return `[Background task completed] Located dashboard control "${receipt.target}". You can call dashboard_highlight with target "${receipt.target}" now.${summary ? ` Agent note: ${summary}` : ""}`
    }
    return `[Background task completed] ${summary || "The chat agent finished the task."}`
  }
  if (receipt.status === "waiting") {
    return `[Background task waiting] The chat agent needs the user to answer a question in the dashboard before continuing.`
  }
  if (receipt.status === "cancelled") {
    return `[Background task cancelled] Task ${receipt.taskId} was cancelled.`
  }
  return `[Background task failed] Task ${receipt.taskId} could not be completed.`
}

function taskDockLabel(receipt: TaskReceipt, fr: boolean): string {
  if (receipt.status === "running" || receipt.status === "unknown") {
    return fr ? "L’agent travaille en arrière-plan…" : "Chat agent working in background…"
  }
  if (receipt.status === "waiting") {
    return fr ? "En attente de votre réponse dans le fil." : "Waiting for your answer in chat."
  }
  if (receipt.status === "done") {
    if (receipt.tourId) return fr ? "Visite guidée prête." : "Guided tour ready."
    if (receipt.target) return fr ? "Élément repéré sur le tableau de bord." : "Dashboard control located."
    return preview(receipt.text, 160) || (fr ? "Tâche terminée." : "Task completed.")
  }
  if (receipt.status === "cancelled") return fr ? "Tâche annulée." : "Task cancelled."
  return fr ? "La tâche n’a pas abouti." : "Task failed."
}

export function startCompanion(
  options: CompanionSessionOptions,
  deps?: { realtime?: RealtimeFactory; tour?: TourExecutor },
): CompanionControls {
  const fr = options.availability.language === "fr"
  const allowTools = !options.pluginId && options.tools
  const allowThread = !options.pluginId && !!options.threadId
  const controller = new AbortController()
  const { signal } = controller
  const tracked = new Map<string, TaskReceipt>()
  const announcedDock = new Map<string, string>()
  const resultRetries = new Map<string, number>()
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let polling = false
  let stopped = false
  let liveFlag = false

  const wsUrl = new URL("/api/companion/ws", window.location.href)
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:"
  wsUrl.searchParams.set("billing", options.availability.billing)
  wsUrl.searchParams.set("rate", String(options.availability.creditsPerMinute))
  wsUrl.searchParams.set("maxDurationSeconds", String(options.maxDurationSeconds))
  if (allowTools) wsUrl.searchParams.set("tools", "1")
  if (allowThread) wsUrl.searchParams.set("thread", "1")
  if (options.pluginId) wsUrl.searchParams.set("pluginId", options.pluginId)

  const tools = companionTools(allowTools, allowThread)
  const runTour = deps?.tour ?? tourTool
  const createRealtime = deps?.realtime ?? startRealtime

  function setLive(value: boolean) {
    if (liveFlag === value) return
    liveFlag = value
    window.dispatchEvent(new CustomEvent("ob-companion-live", { detail: value }))
  }

  function clearPolling() {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer)
      pollTimer = undefined
    }
  }

  function schedulePoll() {
    if (stopped || pollTimer !== undefined || ![...tracked.values()].some(t => ACTIVE_STATUSES.has(t.status))) return
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      void pollTasks()
    }, TASK_POLL_MS)
  }

  async function postTask(name: string, args: Record<string, unknown>): Promise<unknown> {
    const allowed = TASK_FIELDS[name] ?? []
    const cleanArgs: Record<string, unknown> = {}
    for (const key of allowed) {
      if (args[key] !== undefined) cleanArgs[key] = args[key]
    }
    const body: Record<string, unknown> = { name, args: cleanArgs }
    if (allowThread && options.threadId) body.threadId = options.threadId
    return api("/api/companion/tasks", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
      cache: "no-store",
    })
  }

  function trackReceipt(receipt: TaskReceipt, announceIfChanged: boolean) {
    const previous = tracked.get(receipt.taskId)
    tracked.set(receipt.taskId, receipt)
    const text = taskDockLabel(receipt, fr)
    const sig = `${receipt.status}:${text}:${receipt.threadId ?? ""}`
    if (announcedDock.get(receipt.taskId) !== sig) {
      announcedDock.set(receipt.taskId, sig)
      options.emit("task", {
        taskId: receipt.taskId,
        threadId: receipt.threadId,
        status: receipt.status,
        text,
      })
    }
    if (announceIfChanged && previous?.status !== receipt.status &&
        (receipt.status === "waiting" || !ACTIVE_STATUSES.has(receipt.status))) {
      realtime.notify(formatTaskUpdate(receipt))
    }
    if (ACTIVE_STATUSES.has(receipt.status)) schedulePoll()
  }

  async function pollTasks() {
    if (stopped || polling) return
    const activeIds = new Set([...tracked.values()].filter(t => ACTIVE_STATUSES.has(t.status)).map(t => t.taskId))
    if (!activeIds.size) return
    polling = true
    try {
      const listed = await postTask("agent_list", {}).catch(() => null) as { tasks?: unknown[] } | null
      if (stopped || !listed || !Array.isArray(listed.tasks)) return
      for (const item of listed.tasks) {
        if (stopped || !isReceipt(item) || !activeIds.has(item.taskId)) continue
        const prev = tracked.get(item.taskId)
        if (item.status === prev?.status) continue
        if (item.status === "done") {
          const full = await postTask("agent_result", { taskId: item.taskId }).catch(() => null)
          if (!stopped && isReceipt(full)) {
            resultRetries.delete(item.taskId)
            trackReceipt(full, true)
            continue
          }
          const attempts = (resultRetries.get(item.taskId) ?? 0) + 1
          resultRetries.set(item.taskId, attempts)
          if (attempts < 3) continue
        }
        if (!stopped) {
          resultRetries.delete(item.taskId)
          trackReceipt(item, true)
        }
      }
    } finally {
      polling = false
      schedulePoll()
    }
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (stopped) return { ok: false, error: "tools_disabled" }
    const isReadThread = READ_THREAD_TOOLS.has(name)
    if (isReadThread) {
      if (!allowThread) return { ok: false, error: "thread_not_shared" }
    } else if (!allowTools) {
      return { ok: false, error: "tools_disabled" }
    }

    const prompt = confirmationFor(name, args, fr)
    if (prompt) {
      const approved = await options.confirm(prompt.title, prompt.description)
      if (!approved || stopped) return { ok: false, error: "denied_by_user" }
    }

    if (TOUR_TOOLS.has(name)) {
      return runTour(name, args, signal)
    }

    if (UI_TOOLS.has(name)) {
      const actor = {
        kind: "companion" as const,
        id: "companion",
        label: options.availability.personality || "Voice Companion",
        allowThread,
        companionThreadId: options.threadId,
      }
      if (name === "ui_state") return uiController.runLocal(actor, "state", {}, 15_000, signal)
      if (name === "ui_read") {
        return uiController.runLocal(
          actor,
          "read",
          {
            pane: args.pane,
            frame: args.frame,
            selector: args.selector,
            name: args.name,
          },
          15_000,
          signal,
        )
      }
      if (name === "ui_navigate") {
        return uiController.runLocal(
          actor,
          "navigate",
          {
            path: args.path,
            pane: args.pane,
          },
          15_000,
          signal,
        )
      }
      if (name === "ui_wait") {
        return uiController.runLocal(
          actor,
          "wait",
          {
            pane: args.pane,
            selector: args.selector,
            name: args.name,
            route: args.route,
            timeoutMs: args.timeoutMs,
          },
          60_000,
          signal,
        )
      }
      const kind = name.slice(3)
      return uiController.runLocal(
        actor,
        "act",
        {
          pane: args.pane,
          frame: args.frame,
          action: {
            kind,
            ...(args.targetId !== undefined ? { targetId: args.targetId } : {}),
            ...(args.text !== undefined ? { text: args.text } : {}),
            ...(args.option !== undefined ? { option: args.option } : {}),
            ...(args.direction !== undefined ? { direction: args.direction } : {}),
            ...(args.pages !== undefined ? { pages: args.pages } : {}),
            ...(args.key !== undefined ? { key: args.key } : {}),
          },
        },
        15_000,
        signal,
      )
    }

    if (TASK_TOOLS.has(name)) {
      if (name.startsWith("thread_") && !allowThread) {
        return { ok: false, error: "thread_not_shared" }
      }
      try {
        const result = await postTask(name, args)
        if (isReceipt(result) && ["agent_ask", "agent_follow_up", "tour_create", "thread_message", "agent_cancel", "agent_status", "agent_result"].includes(name)) {
          trackReceipt(result, false)
        }
        return result
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "task_failed" }
      }
    }

    if (CONTEXT_TOOLS.has(name)) {
      try {
        return await api("/api/companion/context", {
          method: "POST",
          body: JSON.stringify({ name, args }),
          signal,
          cache: "no-store",
        })
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "context_failed" }
      }
    }

    if (name === "modal_open") {
      const pluginId = typeof args.pluginId === "string" ? args.pluginId.trim() : ""
      const id = typeof args.id === "string" ? args.id.trim() : ""
      if (!pluginId || !id) return { ok: false, error: "invalid_modal" }
      try {
        return await api("/api/plugins/interactions", {
          method: "POST",
          body: JSON.stringify({
            op: "open",
            pluginId,
            id,
            ...(args.data !== undefined ? { data: args.data } : {}),
          }),
          signal,
          cache: "no-store",
        })
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "modal_failed" }
      }
    }

    return { ok: false, error: "unknown_tool" }
  }

  function onTourEvent(event: Event) {
    if (stopped || !allowTools) return
    const detail = (event as CustomEvent).detail
    if (!detail || typeof detail !== "object") return
    const notice = formatTourEvent(detail as Record<string, unknown>)
    if (notice) realtime.notify(notice)
  }

  function cleanup() {
    if (stopped) return
    stopped = true
    clearPolling()
    controller.abort()
    window.removeEventListener("ob-companion-tour", onTourEvent)
    uiController.releaseActor("companion")
    setLive(false)
  }

  window.addEventListener("ob-companion-tour", onTourEvent)

  const realtime = createRealtime({
    url: wsUrl.toString(),
    voice: options.availability.voice,
    instructions: options.pluginId ? (options.instructions ?? "") : (options.availability.instructions ?? ""),
    tools,
    call: callTool,
    emit(type, data) {
      if (type === "ready") setLive(true)
      if (type === "ended" || type === "error") cleanup()
      options.emit(type, data)
    },
  })

  return {
    stop() {
      cleanup()
      realtime.stop()
    },
    mute(value: boolean) {
      if (!stopped) realtime.mute(value)
    },
    interrupt() {
      if (!stopped) realtime.interrupt()
    },
    notify(text: string) {
      if (!stopped) realtime.notify(text)
    },
  }
}
