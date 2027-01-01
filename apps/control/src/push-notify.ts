import type { Db } from "@open-bot/db"
import { splitScreenHandoff } from "../../../packages/message-sync/chat-text"
import { isKeyReply, keyApprovalIds } from "../../../packages/message-sync/plugin-key"
import type { NotifyChannel } from "../../../packages/notify-policy"
import type { HubEvent, Upstream } from "./events"
import { nativeNotificationAllowed } from "./notify-policy"
import { redactSecrets } from "./watchdog-rules"
import {
  type DnsResolver,
  hasPushSubscriptions,
  sendWebPushToUser,
  type WebPushPayload,
} from "./web-push"

const PREVIEW_LIMIT = 120
// Control plane and desktop container share the host clock; keep skew tight so
// an aborted turn right after reading an earlier reply never re-announces it.
const SERVER_FRESH_SKEW_MS = 2_000
const SENT_CACHE_CAP = 500
const ARMED_TTL_MS = 2 * 60 * 60 * 1000
const ARMED_CAP = 500
const REPLY_FETCH_TIMEOUT_MS = 10_000

export type PushPresenceLookup = {
  hasFocusedClient(userId: string): boolean
  isWatchingSession(userId: string, sessionId: string): boolean
}

function preview(text: string, limit = PREVIEW_LIMIT): string {
  const flat = redactSecrets(text).replace(/\s+/g, " ").trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, limit - 1).trimEnd()}…`
}

/** Matches apps/web/src/notices.ts heading normalization for exact tag parity. */
function rawHeading(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, 120)
    : fallback
}

function threadUrl(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined
  return `/chat?thread=${encodeURIComponent(sessionId)}`
}

function sessionIdOf(event: HubEvent): string {
  const props = event.properties
  if (!props || typeof props !== "object") return ""
  const record = props as {
    sessionID?: unknown
    info?: { sessionID?: unknown; id?: unknown }
    part?: { sessionID?: unknown }
  }
  for (const id of [
    record.sessionID,
    record.part?.sessionID,
    record.info?.sessionID,
  ]) {
    if (typeof id === "string" && id) return id
  }
  if (event.type === "session.deleted" && typeof record.info?.id === "string") {
    return record.info.id
  }
  return ""
}

function isArmingEvent(event: HubEvent): string {
  const id = sessionIdOf(event)
  if (!id) return ""
  if (event.type === "message.part.updated") return id
  if (event.type === "message.updated") {
    const info = (event.properties as { info?: { role?: unknown } } | undefined)
      ?.info
    return info?.role === "assistant" ? id : ""
  }
  if (event.type !== "session.status") return ""
  const status = (
    event.properties as { status?: { type?: unknown } } | undefined
  )?.status
  const type = status && typeof status === "object" ? status.type : ""
  return typeof type === "string" && type && type !== "idle" ? id : ""
}

function isIdleEvent(event: HubEvent): string {
  if (event.type === "session.idle") return sessionIdOf(event)
  if (event.type === "session.status") {
    const status = (
      event.properties as { status?: { type?: unknown } } | undefined
    )?.status
    if (status && typeof status === "object" && status.type === "idle") {
      return sessionIdOf(event)
    }
  }
  return ""
}

type OpencodeMessage = {
  info?: {
    id?: unknown
    sessionID?: unknown
    role?: unknown
    parentID?: unknown
    summary?: unknown
    time?: { created?: unknown; completed?: unknown }
  }
  parts?: {
    type?: unknown
    text?: unknown
    synthetic?: unknown
    ignored?: unknown
  }[]
}

function visibleAssistantText(message: OpencodeMessage): string {
  if (message.info?.summary === true) return ""
  const parts = Array.isArray(message.parts) ? message.parts : []
  return parts
    .filter(
      (part) =>
        !part.synthetic &&
        !part.ignored &&
        (!part.type || part.type === "text") &&
        typeof part.text === "string" &&
        part.text.length > 0,
    )
    .map((part) => part.text as string)
    .join("\n\n")
}

export function pickFreshReply(
  messages: unknown,
  armedAt: number,
  sessionId: string,
): { id: string; text: string; completedAt: number } | null {
  if (!Array.isArray(messages)) return null
  let best: { id: string; text: string; completedAt: number } | null = null
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    const msg = raw as OpencodeMessage
    if (msg.info?.role !== "assistant" || msg.info.summary === true) continue
    if (msg.info.sessionID !== undefined && msg.info.sessionID !== sessionId)
      continue
    const completed = msg.info.time?.completed
    if (
      typeof completed !== "number" ||
      !Number.isFinite(completed) ||
      completed < armedAt - SERVER_FRESH_SKEW_MS
    ) {
      continue
    }
    const created = msg.info.time?.created
    if (
      typeof created === "number" &&
      Number.isFinite(created) &&
      created < armedAt - SERVER_FRESH_SKEW_MS &&
      completed < armedAt
    ) {
      continue
    }
    const rawText = visibleAssistantText(msg)
    let text = preview(rawText)
    if (rawText.includes("open-bot://screen") && splitScreenHandoff(rawText).handoff) {
      const parents = messages.filter(row => row?.info?.role === "user" &&
        (row.info.sessionID === undefined || row.info.sessionID === sessionId))
      if (isKeyReply(msg, keyApprovalIds(parents))) continue
      // Web Push reads the daemon's last five messages directly. If the
      // parent is outside that window, let Chat resolve the handoff.
      const parent = msg.info.parentID
      if (parent && !parents.some(row => row.info.id === parent))
        text = "Open the conversation to view this reply."
    }
    if (!text) continue
    const id = typeof msg.info.id === "string" ? msg.info.id : ""
    if (!id) continue
    if (!best || completed >= best.completedAt) {
      best = { id, text, completedAt: completed }
    }
  }
  return best
}

/**
 * The policy channel a noticed event belongs to. The completed-reply push is
 * not an emitted event; it is gated as "reply" where it is sent.
 */
export function notifyChannelForEvent(type: string): NotifyChannel | null {
  switch (type) {
    case "security.notice":
      return "security"
    case "plugin.notice":
      return "plugin"
    case "hardware.notice":
      return "hardware"
    case "subscription.notice":
      return "subscription"
    case "permission.notice":
      return "permission"
    case "question.reminder":
      return "reminder"
    case "questions.changed":
      return "question"
    case "cron.notices":
      return "cron"
    case "reset.request":
      return "reset"
    case "plugin.trustRequest":
      return "trust"
    default:
      return null
  }
}

/**
 * Convert an emitted EventHub event into a Web Push payload, or null if the
 * event does not warrant a browser push notification. The `channel` is what
 * the user's notification policy decides on.
 *
 * Tags match `nativeNoticeTag()` in `apps/web/src/notify.ts` so in-tab
 * notifications and Web Push deliveries deduplicate cleanly per notice.
 */
export function pushPayloadFromEvent(
  event: HubEvent,
  now = Date.now(),
  lang: "en" | "fr" = "fr",
): {
  payload: WebPushPayload
  urgency: "normal" | "high"
  channel: NotifyChannel
} | null {
  const channel = notifyChannelForEvent(event.type)
  if (!channel) return null
  const built = buildPushPayload(event, now, lang)
  return built ? { ...built, channel } : null
}

function buildPushPayload(
  event: HubEvent,
  now: number,
  lang: "en" | "fr",
): { payload: WebPushPayload; urgency: "normal" | "high" } | null {
  const en = lang === "en"
  const props =
    event.properties && typeof event.properties === "object"
      ? (event.properties as Record<string, unknown>)
      : undefined

  if (event.type === "security.notice") {
    const severity =
      typeof props?.severity === "string" ? props.severity : "finding"
    const detail =
      typeof props?.title === "string" && props.title.trim()
        ? preview(props.title, 160)
        : en
          ? "Suspicious activity detected"
          : "Activité suspecte détectée"
    const stopped = props?.action === "stopped"
    const findingId = String(props?.findingId ?? now)
    return {
      urgency: "high",
      payload: {
        id: `security:${findingId}`,
        tag: `ob-security:${findingId}`,
        kind: "security",
        title: `Watchdog (${severity})${stopped ? (en ? " — turn stopped" : " — tour arrêté") : ""}`,
        body: detail,
        href: "/config/security",
        url: "/config/security",
        at: now,
      },
    }
  }

  if (event.type === "plugin.notice") {
    const progress =
      typeof props?.progress === "number" && Number.isInteger(props.progress)
        ? props.progress
        : undefined
    // Progress ticks stay silent; only completion or plain notices push.
    if (progress !== undefined && progress < 100) return null
    const rawName =
      typeof props?.name === "string" && props.name.trim()
        ? props.name.trim()
        : typeof props?.pluginId === "string"
          ? props.pluginId
          : "plugin"
    const safeName = preview(rawName, 60) || "plugin"
    const headingKey = rawHeading(props?.title, "notification")
    const safeHeading = preview(headingKey, 120) || "notification"
    const detail =
      typeof props?.body === "string" && props.body.trim()
        ? preview(props.body, 300)
        : ""
    const pluginId = String(props?.pluginId ?? "x")
    const sessionId =
      typeof props?.sessionId === "string" && props.sessionId.trim()
        ? props.sessionId.trim()
        : undefined
    const dedupeKey =
      typeof props?.tag === "string" && props.tag
        ? `plugin-job:${pluginId}:${props.tag}`
        : `plugin-notice:${pluginId}:${headingKey}`
    return {
      urgency: "normal",
      payload: {
        id: dedupeKey,
        tag: `ob-${dedupeKey}`,
        kind: "plugin",
        title: `${safeName}: ${safeHeading}`,
        body: detail,
        sessionId,
        url: threadUrl(sessionId) ?? "/",
        ...(typeof props?.command === "string" &&
          typeof props?.installId === "string" && {
            command: `${pluginId}:${props.command}`,
            installId: props.installId,
          }),
        at: now,
      },
    }
  }

  if (event.type === "hardware.notice") {
    const headingKey = rawHeading(props?.title, "hardware notice")
    const safeHeading = preview(headingKey, 120) || "hardware notice"
    const detail =
      typeof props?.body === "string" && props.body.trim()
        ? preview(props.body, 300)
        : ""
    const percent = Number(props?.percent)
    const pctKey = Number.isFinite(percent) ? Math.round(percent) : "x"
    const dedupeKey = `hardware:${headingKey}:${pctKey}`
    return {
      urgency: "normal",
      payload: {
        id: dedupeKey,
        tag: `ob-${dedupeKey}`,
        kind: "hardware",
        title: Number.isFinite(percent)
          ? `${safeHeading} (${Math.round(percent)}%)`
          : safeHeading,
        body: detail,
        href: "/config/hardware",
        url: "/config/hardware",
        at: now,
      },
    }
  }

  if (event.type === "subscription.notice") {
    const provider =
      typeof props?.provider === "string" && props.provider.trim()
        ? props.provider.trim()
        : "subscription"
    const label =
      typeof props?.label === "string" && props.label.trim()
        ? preview(props.label, 80)
        : provider
    const scope = props?.scope === "team" ? "team" : "personal"
    const win = props?.window === "weekly" ? "weekly" : "five_hour"
    const winShort = win === "weekly" ? (en ? "7d" : "7 j") : en ? "5h" : "5 h"
    const remaining =
      typeof props?.remainingPercent === "number" &&
      Number.isFinite(props.remainingPercent)
        ? Math.max(0, Math.min(100, props.remainingPercent))
        : null
    const resetsAt =
      typeof props?.resetsAt === "number" &&
      Number.isFinite(props.resetsAt) &&
      props.resetsAt > 0
        ? props.resetsAt
        : null
    const exhausted = remaining !== null && remaining <= 0
    const title = en
      ? exhausted
        ? `Limit reached · ${label} (${winShort})`
        : remaining !== null
          ? `Subscription alert · ${label} (${winShort}) — ${Math.round(remaining)}% left`
          : `Subscription alert · ${label} (${winShort})`
      : exhausted
        ? `Limite atteinte · ${label} (${winShort})`
        : remaining !== null
          ? `Alerte abonnement · ${label} (${winShort}) — ${Math.round(remaining)} % restant`
          : `Alerte abonnement · ${label} (${winShort})`
    const body = en
      ? exhausted
        ? `Your limit for ${label} is exhausted.`
        : `Your limit for ${label} is almost reached.`
      : exhausted
        ? `Votre limite pour ${label} est épuisée.`
        : `Votre limite pour ${label} est presque atteinte.`
    const dedupeKey = `sub:${scope}:${provider}:${win}:${resetsAt ?? "x"}`
    return {
      urgency: "normal",
      payload: {
        id: dedupeKey,
        tag: `ob-${dedupeKey}`,
        kind: "subscription",
        title,
        body,
        href: "/config/providers",
        url: "/config/providers",
        at: now,
      },
    }
  }

  if (event.type === "permission.notice") {
    const headingKey = rawHeading(props?.title, "permission request")
    const safeHeading = preview(headingKey, 120) || "permission request"
    const detail =
      typeof props?.body === "string" && props.body.trim()
        ? preview(props.body, 300)
        : ""
    const sessionId =
      typeof props?.sessionId === "string" && props.sessionId
        ? props.sessionId
        : undefined
    const dedupeKey = `permission:${headingKey}`
    return {
      urgency: "high",
      payload: {
        id: dedupeKey,
        tag: `ob-${dedupeKey}`,
        kind: "permission",
        title: safeHeading,
        body: detail,
        sessionId,
        url: threadUrl(sessionId) ?? "/",
        at: now,
      },
    }
  }

  if (event.type === "question.reminder") {
    const qid =
      typeof props?.id === "string" && props.id ? props.id : String(now)
    const heading =
      typeof props?.title === "string" && props.title.trim()
        ? preview(props.title, 120)
        : en
          ? "a request"
          : "une demande"
    const own =
      typeof props?.threadId === "string" && props.threadId
        ? props.threadId
        : undefined
    const sessionId =
      typeof props?.coordinator === "string" && props.coordinator
        ? props.coordinator
        : own
    return {
      urgency: "high",
      payload: {
        id: `question-reminder:${qid}`,
        tag: `ob-question-reminder:${qid}`,
        kind: "question",
        title: en
          ? `Agent is still waiting for your answer: ${heading}`
          : `L’agent attend toujours votre réponse : ${heading}`,
        body: en
          ? "Answer the request to resume work."
          : "Répondez à la demande pour reprendre le travail.",
        sessionId,
        url: threadUrl(sessionId) ?? "/",
        at: now,
      },
    }
  }

  if (event.type === "questions.changed") {
    const created = props?.created as
      | {
          id?: unknown
          title?: unknown
          threadId?: unknown
          coordinator?: unknown
        }
      | undefined
    if (
      !created ||
      typeof created !== "object" ||
      typeof created.id !== "string" ||
      !created.id
    ) {
      return null
    }
    const heading =
      typeof created.title === "string" && created.title.trim()
        ? preview(created.title, 120)
        : en
          ? "a request"
          : "une demande"
    const own =
      typeof created.threadId === "string" && created.threadId
        ? created.threadId
        : undefined
    const sessionId =
      typeof created.coordinator === "string" && created.coordinator
        ? created.coordinator
        : own
    return {
      urgency: "high",
      payload: {
        id: `question:${created.id}`,
        tag: `ob-question:${created.id}`,
        kind: "question",
        title: en
          ? `Your answer is needed: ${heading}`
          : `Votre réponse est nécessaire : ${heading}`,
        body: en
          ? "The agent is waiting for your answer to continue."
          : "L’agent attend votre réponse pour continuer.",
        sessionId,
        url: threadUrl(sessionId) ?? "/",
        at: now,
      },
    }
  }

  if (event.type === "cron.notices") {
    // Bare `{ type: "cron.notices" }` (no `id`) and `{ viewed: true }` are
    // refresh-only signals — never synthesize a notification for them.
    if (props?.viewed) return null
    const id =
      typeof props?.id === "string" && props.id.trim() ? props.id.trim() : ""
    if (!id) return null
    const jobName =
      typeof props?.jobName === "string" && props.jobName.trim()
        ? preview(props.jobName, 100)
        : en
          ? "Automation"
          : "Automatisation"
    const summary =
      typeof props?.summary === "string" && props.summary.trim()
        ? preview(props.summary, 180)
        : en
          ? "New result available."
          : "Nouveau résultat disponible."
    const sessionId =
      typeof props?.deliverySessionId === "string" && props.deliverySessionId
        ? props.deliverySessionId
        : undefined
    return {
      urgency: "normal",
      payload: {
        id: `cron:${id}`,
        tag: `ob-cron:${id}`,
        kind: "cron",
        title: jobName,
        body: summary,
        sessionId,
        href: sessionId ? undefined : "/automations",
        url: threadUrl(sessionId) ?? "/automations",
        at: now,
      },
    }
  }

  if (event.type === "reset.request") {
    const id =
      typeof props?.id === "string" && props.id ? props.id : String(now)
    const isRestore = props?.kind === "restore"
    return {
      urgency: "high",
      payload: {
        id: `reset:${id}`,
        tag: `ob-reset:${id}`,
        kind: "reset",
        title: en
          ? `Approval required (${isRestore ? "restore" : "reset"})`
          : `Approbation requise (${isRestore ? "restauration" : "réinitialisation"})`,
        body: en
          ? "The agent requests your password confirmation."
          : "L’agent demande votre confirmation par mot de passe.",
        url: "/",
        at: now,
      },
    }
  }

  if (event.type === "plugin.trustRequest") {
    const id =
      typeof props?.id === "string" && props.id ? props.id : String(now)
    const pluginName =
      typeof props?.pluginName === "string" && props.pluginName.trim()
        ? preview(props.pluginName, 80)
        : en
          ? "Plugin"
          : "Extension"
    return {
      urgency: "normal",
      payload: {
        id: `trust:${id}`,
        tag: `ob-trust:${id}`,
        kind: "trust",
        title: en ? `Rate ${pluginName}?` : `Évaluer ${pluginName} ?`,
        body: en
          ? "The agent proposes publishing a community trust rating."
          : "L’agent vous propose de publier un avis de fiabilité.",
        href: "/config/plugins?tab=policies",
        url: "/config/plugins?tab=policies",
        at: now,
      },
    }
  }

  return null
}

/**
 * Coordinates server-side Web Push notifications for both EventHub-emitted
 * notices and completed assistant replies on desktop/sandbox sessions.
 */
export class PushNotifier {
  private readonly armed = new Map<string, number>()
  private readonly pending = new Map<AbortController, string>()
  private readonly sentReplyIds = new Set<string>()
  private presence: PushPresenceLookup | null = null

  constructor(
    private readonly db: Db,
    private readonly resolveUpstream: (
      userId: string,
    ) => Promise<Upstream | null>,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly pushOpts?: {
      resolveDns?: DnsResolver
      skipDnsCheck?: boolean
    },
  ) {}

  setPresenceLookup(lookup: PushPresenceLookup | null): void {
    this.presence = lookup
  }

  clearUser(userId: string): void {
    const prefix = `${userId}\0`
    for (const k of this.armed.keys()) {
      if (k.startsWith(prefix)) this.armed.delete(k)
    }
    for (const [task, key] of this.pending) {
      if (key.startsWith(prefix)) task.abort()
    }
  }

  private pruneArmed(now: number): void {
    for (const [k, at] of this.armed) {
      if (now - at <= ARMED_TTL_MS) break
      this.armed.delete(k)
    }
    while (this.armed.size >= ARMED_CAP) {
      const oldest = this.armed.keys().next().value
      if (oldest === undefined) break
      this.armed.delete(oldest)
    }
  }

  private rememberSent(key: string): boolean {
    if (this.sentReplyIds.has(key)) return false
    this.sentReplyIds.add(key)
    if (this.sentReplyIds.size > SENT_CACHE_CAP) {
      const oldest = this.sentReplyIds.values().next().value
      if (oldest !== undefined) this.sentReplyIds.delete(oldest)
    }
    return true
  }

  private armKey(userId: string, sessionId: string): string {
    return `${userId}\0${sessionId}`
  }

  private lang(): "en" | "fr" {
    return this.db.getSetting("language") === "en" ? "en" : "fr"
  }

  /** Called for control-plane events emitted through `EventHub.emit`. */
  observeEmitted(userId: string, event: HubEvent): void {
    if (!notifyChannelForEvent(event.type)) return
    if (!hasPushSubscriptions(this.db, userId)) return
    const built = pushPayloadFromEvent(event, Date.now(), this.lang())
    if (!built) return
    // The user's policy decides first: a muted type, or a muted conversation,
    // is not pushed whatever the presence below would say.
    const { kind, sessionId } = built.payload
    const canSend = () => {
      if (!nativeNotificationAllowed(this.db, userId, built.channel, sessionId))
        return false
      if (kind === "question" && sessionId)
        return !this.presence?.isWatchingSession(userId, sessionId)
      if (
        kind === "cron" ||
        kind === "reset" ||
        kind === "trust" ||
        kind === "question"
      )
        return !this.presence?.hasFocusedClient(userId)
      return true
    }
    if (!canSend()) return
    void sendWebPushToUser(this.db, userId, built.payload, {
      urgency: built.urgency,
      canSend,
      fetchImpl: this.fetchImpl,
      resolveDns: this.pushOpts?.resolveDns,
      skipDnsCheck: this.pushOpts?.skipDnsCheck,
    }).catch(() => {})
  }

  /** Called for upstream opencode SSE events (desktop or sandbox). */
  observeUpstream(
    userId: string,
    event: HubEvent,
    explicitUpstream?: Upstream,
  ): void {
    if (event.type === "session.deleted" || event.type === "session.error") {
      const sid = sessionIdOf(event)
      if (!sid) return
      const key = this.armKey(userId, sid)
      this.armed.delete(key)
      for (const [task, id] of this.pending) {
        if (id === key) task.abort()
      }
      return
    }
    const armId = isArmingEvent(event)
    if (armId) {
      const k = this.armKey(userId, armId)
      const now = Date.now()
      const started = this.armed.get(k)
      if (started !== undefined && now - started <= ARMED_TTL_MS) return
      // A stream stores only its start time. Check the current registration
      // at idle, including subscriptions changed by another control handle.
      this.armed.delete(k)
      this.pruneArmed(now)
      this.armed.set(k, now)
      return
    }
    const idleId = isIdleEvent(event)
    if (!idleId) return
    const k = this.armKey(userId, idleId)
    const armedAt = this.armed.get(k)
    if (armedAt === undefined) return
    this.armed.delete(k)
    if (Date.now() - armedAt > ARMED_TTL_MS) return
    if (!hasPushSubscriptions(this.db, userId)) return
    // One policy read per finished turn, never per streamed event: with
    // replies muted (for this conversation or everywhere) nothing is fetched.
    if (!nativeNotificationAllowed(this.db, userId, "reply", idleId)) return
    // Skip push completely if the user is actively focused on this thread right now.
    if (this.presence?.isWatchingSession(userId, idleId)) return
    // Keep in-flight work bounded even when many sessions finish together.
    if (this.pending.size >= ARMED_CAP) {
      const oldest = this.pending.keys().next().value
      if (oldest) {
        this.pending.delete(oldest)
        oldest.abort()
      }
    }
    const task = new AbortController()
    this.pending.set(task, k)
    void this.deliverReplyPush(
      userId,
      idleId,
      armedAt,
      task.signal,
      explicitUpstream,
    )
      .catch(() => {})
      .finally(() => this.pending.delete(task))
  }

  private async deliverReplyPush(
    userId: string,
    sessionId: string,
    armedAt: number,
    signal: AbortSignal,
    explicitUpstream?: Upstream,
  ): Promise<void> {
    const upstream =
      explicitUpstream ?? (await this.resolveUpstream(userId).catch(() => null))
    if (!upstream || signal.aborted) return
    const headers = { authorization: upstream.auth }
    const requestSignal = () =>
      AbortSignal.any([signal, AbortSignal.timeout(REPLY_FETCH_TIMEOUT_MS)])

    // Fail closed if session metadata cannot be verified — never push hidden
    // worker, cron-run, or subagent sessions.
    const sessionRes = await this.fetchImpl(
      `${upstream.base}/session/${encodeURIComponent(sessionId)}`,
      { headers, signal: requestSignal() },
    ).catch(() => null)
    if (!sessionRes?.ok || signal.aborted) {
      void sessionRes?.body?.cancel().catch(() => {})
      return
    }
    const body = (await sessionRes.json().catch(() => null)) as {
      id?: unknown
      parentID?: unknown
      title?: unknown
    } | null
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      signal.aborted
    )
      return
    if (body.id !== sessionId) return
    const rawTitle = typeof body.title === "string" ? body.title : ""
    if (
      body.parentID ||
      rawTitle.startsWith("worker:") ||
      rawTitle.startsWith("cron-run:")
    ) {
      return
    }
    const title = rawTitle.trim() ? preview(rawTitle, 100) : "open-bot"

    const msgRes = await this.fetchImpl(
      `${upstream.base}/session/${encodeURIComponent(sessionId)}/message?limit=5`,
      { headers, signal: requestSignal() },
    ).catch(() => null)
    if (!msgRes?.ok || signal.aborted) {
      void msgRes?.body?.cancel().catch(() => {})
      return
    }
    const rawMessages: unknown = await msgRes.json().catch(() => null)
    const list = Array.isArray(rawMessages)
      ? rawMessages
      : rawMessages &&
          typeof rawMessages === "object" &&
          Array.isArray((rawMessages as { messages?: unknown }).messages)
        ? (rawMessages as { messages: unknown[] }).messages
        : null
    const reply = pickFreshReply(list, armedAt, sessionId)
    if (!reply) return
    // Recheck after reading the reply and again just before browser delivery.
    const current = () =>
      !signal.aborted &&
      !this.presence?.isWatchingSession(userId, sessionId) &&
      nativeNotificationAllowed(this.db, userId, "reply", sessionId)
    const key = `${userId}:${reply.id}`
    if (this.sentReplyIds.has(key) || !current()) return
    let claimed = false

    await sendWebPushToUser(
      this.db,
      userId,
      {
        id: reply.id,
        tag: `ob-reply:${reply.id}`,
        kind: "reply",
        title,
        body: reply.text,
        sessionId,
        url: threadUrl(sessionId),
        at: reply.completedAt,
      },
      {
        urgency: "normal",
        canSend: () => {
          // One claim covers all of this turn's subscribed browsers.
          if (!current()) return false
          claimed ||= this.rememberSent(key)
          return claimed
        },
        fetchImpl: this.fetchImpl,
        resolveDns: this.pushOpts?.resolveDns,
        skipDnsCheck: this.pushOpts?.skipDnsCheck,
      },
    )
  }
}
