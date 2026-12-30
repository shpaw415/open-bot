import { sourceText } from "./translate"
/**
 * Session-scoped notification center behind the header bell.
 *
 * The control plane has no server-side notification backlog — /api/events is
 * live-only — so this store deliberately holds one session's history in
 * memory. It is capped, dedupeable, and wiped when the signed-in account
 * changes, so one user's notices can never leak into another's view.
 */
import type { NotifyChannel } from "../../../packages/notify-policy"

export type NoticeKind =
  | "reply"
  | "plugin"
  | "security"
  | "hardware"
  | "permission"
  | "question"
  | "subscription"

type PluginDestination = {
  command?: string
  installId?: string
  progress?: number
}

export type NoticeItem = PluginDestination & {
  id: string
  kind: NoticeKind
  /**
   * The native-notification policy this notice is decided by (Config →
   * Notifications). The bell entry and the toast never depend on it. Absent
   * on a hand-built entry: not policy-managed, so its alert is allowed.
   */
  channel?: NotifyChannel
  title: string
  body: string
  at: number
  /** Reply notices: the conversation to open. */
  sessionId?: string
  /** Only set when a real destination exists (e.g. security → Watchdog). */
  href?: string
  read: boolean
  /** Internal: repeats inside the dedupe window refresh this entry. */
  dedupeKey?: string
}

export type NoticeInput = PluginDestination & {
  id: string
  kind: NoticeKind
  channel?: NotifyChannel
  title: string
  body: string
  at?: number
  sessionId?: string
  href?: string
  /** Collapses repeats of the same event inside the dedupe window. */
  dedupeKey?: string
}

export const NOTICE_CAP = 50
export const NOTICE_DEDUPE_MS = 10 * 60 * 1000

const listeners = new Set<() => void>()
let items: NoticeItem[] = []

function emit() {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // a broken listener must not break the store
    }
  }
}

export function readNotices(): readonly NoticeItem[] {
  return items
}

export function unreadNoticeCount(): number {
  return items.reduce((total, item) => (item.read ? total : total + 1), 0)
}

export function subscribeNotices(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Wipe everything — called when the signed-in account changes. */
export function clearNotices() {
  if (items.length === 0) return
  items = []
  emit()
}

/**
 * Add a notice. A repeat of the same `dedupeKey` inside the dedupe window
 * refreshes the existing entry (time + body) instead of stacking a duplicate;
 * the entry stays unread so the count keeps meaning. The list is capped at
 * NOTICE_CAP by dropping the oldest read entries first, then the oldest.
 */
export function pushNotice(input: NoticeInput, now = Date.now()): NoticeItem {
  const at = input.at ?? now
  if (input.dedupeKey) {
    const existing = items.find(
      (item) =>
        item.dedupeKey === input.dedupeKey &&
        (input.dedupeKey?.startsWith("plugin-job:") ||
          now - item.at < NOTICE_DEDUPE_MS),
    )
    if (existing) {
      const updated: NoticeItem = {
        ...existing,
        title: input.title,
        body: input.body,
        at,
        sessionId: input.sessionId ?? existing.sessionId,
        href: input.href ?? existing.href,
        channel: input.channel ?? existing.channel,
        ...(input.kind === "plugin" && {
          command: input.command,
          installId: input.installId,
          progress: input.progress,
        }),
        ...(input.progress === 100 &&
          existing.progress !== 100 && { read: false }),
      }
      items = [updated, ...items.filter((item) => item !== existing)]
      emit()
      return updated
    }
  }
  const notice: NoticeItem = {
    id: input.id,
    kind: input.kind,
    ...(input.channel && { channel: input.channel }),
    title: input.title,
    body: input.body,
    at,
    sessionId: input.sessionId,
    href: input.href,
    read: false,
    dedupeKey: input.dedupeKey,
    ...(input.command && {
      command: input.command,
      installId: input.installId,
    }),
    ...(input.progress !== undefined && { progress: input.progress }),
  }
  items = [notice, ...items]
  if (items.length > NOTICE_CAP) {
    // Prefer dropping read history; unread entries survive the cap longer.
    const readIndexes: number[] = []
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index].read) readIndexes.push(index)
      if (readIndexes.length >= items.length - NOTICE_CAP) break
    }
    const drop = new Set(readIndexes)
    let trimmed = items.filter((_, index) => !drop.has(index))
    if (trimmed.length > NOTICE_CAP) trimmed = trimmed.slice(0, NOTICE_CAP)
    items = trimmed
  }
  emit()
  return notice
}

export function markNoticeRead(id: string, read = true) {
  const item = items.find((entry) => entry.id === id)
  if (!item || item.read === read) return
  items = items.map((entry) => (entry.id === id ? { ...entry, read } : entry))
  emit()
}

export function markAllNoticesRead() {
  if (items.every((item) => item.read)) return
  items = items.map((item) => (item.read ? item : { ...item, read: true }))
  emit()
}

/**
 * Opening a conversation by any path (notice, threads panel, link) clears
 * that thread's reply notices — read state must agree with the view.
 */
export function markNoticesForSession(sessionId: string) {
  if (!sessionId) return
  if (!items.some((item) => item.sessionId === sessionId && !item.read)) return
  items = items.map((item) =>
    item.sessionId === sessionId ? { ...item, read: true } : item,
  )
  emit()
}

// ---- Event → notice mapping (pure, unit-tested) ---------------------------

export type SecurityNoticeProps = {
  findingId?: unknown
  severity?: unknown
  title?: unknown
  action?: unknown
}

/**
 * Watchdog finding → notice. The destination is the Watchdog settings tab,
 * which exists for every signed-in user; no finding content is acted on.
 */
export function noticeFromSecurityEvent(
  props: SecurityNoticeProps | undefined,
  id: string,
  tr = sourceText,
): NoticeInput {
  const severity =
    typeof props?.severity === "string" ? props.severity : "finding"
  const title =
    typeof props?.title === "string" && props.title.trim()
      ? props.title.trim().slice(0, 160)
      : tr("suspicious activity detected")
  const stopped = props?.action === "stopped"
  const findingId = String(props?.findingId ?? "x")
  return {
    id,
    kind: "security",
    channel: "security",
    title: tr.base === "fr" ? `Surveillance (${severity})${stopped ? " — tour arrêté" : ""}` : `Watchdog (${severity})${stopped ? " — turn stopped" : ""}`,
    body: title,
    dedupeKey: `security:${findingId}`,
    href: "/config/security",
  }
}

export type PluginNoticeProps = {
  command?: unknown
  installId?: unknown
  tag?: unknown
  progress?: unknown
  pluginId?: unknown
  name?: unknown
  title?: unknown
  body?: unknown
  sessionId?: unknown
}

/** Only command ids cross this boundary. The shell resolves them at click time. */
export function noticeFromPluginEvent(
  props: PluginNoticeProps | undefined,
  id: string,
): NoticeInput {
  const name =
    typeof props?.name === "string" && props.name.trim()
      ? props.name.trim()
      : typeof props?.pluginId === "string"
        ? props.pluginId
        : "plugin"
  const heading =
    typeof props?.title === "string" && props.title.trim()
      ? props.title.trim().slice(0, 120)
      : "notification"
  const detail =
    typeof props?.body === "string" && props.body.trim()
      ? props.body.trim().slice(0, 500)
      : ""
  const pluginId = String(props?.pluginId ?? "x")
  return {
    id,
    kind: "plugin",
    channel: "plugin",
    title: `${name}: ${heading}`,
    body: detail,
    dedupeKey:
      typeof props?.tag === "string" && props.tag
        ? `plugin-job:${pluginId}:${props.tag}`
        : `plugin-notice:${pluginId}:${heading}`,
    ...(typeof props?.command === "string" &&
      typeof props.installId === "string" && {
        command: `${pluginId}:${props.command}`,
        installId: props.installId,
      }),
    ...(typeof props?.progress === "number" &&
      Number.isInteger(props.progress) &&
      props.progress >= 0 &&
      props.progress <= 100 && { progress: props.progress }),
    ...(typeof props?.sessionId === "string" &&
      props.sessionId.trim() && { sessionId: props.sessionId.trim() }),
  }
}

export type HardwareNoticeProps = {
  title?: unknown
  body?: unknown
  percent?: unknown
}

/**
 * Hardware pressure (sampler) → notice. Informational; the Hardware tab is
 * the destination for the numbers.
 */
export function noticeFromHardwareEvent(
  props: HardwareNoticeProps | undefined,
  id: string,
  tr = sourceText,
): NoticeInput {
  const heading =
    typeof props?.title === "string" && props.title.trim()
      ? props.title.trim().slice(0, 120)
      : tr("hardware notice")
  const detail =
    typeof props?.body === "string" && props.body.trim()
      ? props.body.trim().slice(0, 500)
      : ""
  const percent = Number(props?.percent)
  return {
    id,
    kind: "hardware",
    channel: "hardware",
    title: Number.isFinite(percent)
      ? `${heading} (${Math.round(percent)}%)`
      : heading,
    body: detail,
    dedupeKey: `hardware:${heading}:${Number.isFinite(percent) ? Math.round(percent) : "x"}`,
    href: "/config/hardware",
  }
}

export type PermissionNoticeProps = {
  title?: unknown
  body?: unknown
  sessionId?: unknown
}

/**
 * Permission ask auto-rejected on a headless desktop → notice. The entry
 * carries the session so it opens the thread where the ask happened.
 */
export function noticeFromPermissionEvent(
  props: PermissionNoticeProps | undefined,
  id: string,
  tr = sourceText,
): NoticeInput {
  const heading =
    typeof props?.title === "string" && props.title.trim()
      ? props.title.trim().slice(0, 120)
      : tr("permission request")
  const detail =
    typeof props?.body === "string" && props.body.trim()
      ? props.body.trim().slice(0, 500)
      : ""
  const sessionId =
    typeof props?.sessionId === "string" && props.sessionId
      ? props.sessionId
      : undefined
  return {
    id,
    kind: "permission",
    channel: "permission",
    title: heading,
    body: detail,
    sessionId,
    dedupeKey: `permission:${heading}`,
  }
}

export type QuestionNoticeProps = {
  id?: unknown
  title?: unknown
  threadId?: unknown
  coordinator?: unknown
}

/**
 * A request the user has not answered yet (`question.reminder`) → notice.
 * It opens the conversation the request is shown in: the coordinator's
 * when a council member asked, else the asking conversation's. Every
 * reminder is its own entry — the bell counts what is still owed.
 */
export function noticeFromQuestionEvent(
  props: QuestionNoticeProps | undefined,
  id: string,
  tr = sourceText,
): NoticeInput {
  const heading =
    typeof props?.title === "string" && props.title.trim()
      ? props.title.trim().slice(0, 120)
      : tr("une demande")
  const own =
    typeof props?.threadId === "string" && props.threadId
      ? props.threadId
      : undefined
  const sessionId =
    typeof props?.coordinator === "string" && props.coordinator
      ? props.coordinator
      : own
  const qid = typeof props?.id === "string" && props.id ? props.id : undefined
  return {
    id,
    kind: "question",
    channel: "reminder",
    title: tr.fr ? `L’agent attend toujours votre réponse : ${heading}` : `The agent is still waiting for your response: ${heading}`,
    body: tr("Répondez à la demande pour reprendre le travail — dans la conversation, ou sous la cloche (À traiter)."),
    sessionId,
    ...(qid ? { dedupeKey: `question-reminder:${qid}` } : {}),
  }
}

export function noticeFromNewQuestionEvent(
  props: QuestionNoticeProps | undefined,
  id: string,
  tr = sourceText,
): NoticeInput {
  const heading =
    typeof props?.title === "string" && props.title.trim()
      ? props.title.trim().slice(0, 120)
      : tr("une demande")
  const own =
    typeof props?.threadId === "string" && props.threadId
      ? props.threadId
      : undefined
  const sessionId =
    typeof props?.coordinator === "string" && props.coordinator
      ? props.coordinator
      : own
  const qid = typeof props?.id === "string" && props.id ? props.id : id
  return {
    id: `question:${qid}`,
    kind: "question",
    channel: "question",
    title: tr.fr ? `Votre réponse est nécessaire : ${heading}` : `Your response is required: ${heading}`,
    body: tr("L’agent attend votre réponse pour continuer."),
    sessionId,
    dedupeKey: `question:${qid}`,
  }
}

export type CronNoticeEventProps = {
  id?: unknown
  jobName?: unknown
  summary?: unknown
  deliverySessionId?: unknown
  viewed?: unknown
}

export function noticeFromCronEvent(
  props: CronNoticeEventProps | undefined,
  id: string,
  tr = sourceText,
): NoticeInput {
  const jobName =
    typeof props?.jobName === "string" && props.jobName.trim()
      ? props.jobName.trim().slice(0, 100)
      : tr("Automatisation")
  const rawSummary =
    typeof props?.summary === "string" && props.summary.trim()
      ? props.summary.replace(/\s+/g, " ").trim()
      : tr("Nouveau résultat disponible.")
  const body =
    rawSummary.length <= 180
      ? rawSummary
      : `${rawSummary.slice(0, 179).trimEnd()}…`
  const sessionId =
    typeof props?.deliverySessionId === "string" && props.deliverySessionId
      ? props.deliverySessionId
      : undefined
  const noticeId =
    typeof props?.id === "string" && props.id ? props.id : id
  return {
    id: `cron:${noticeId}`,
    kind: "plugin",
    // An automation result rings as itself, not as a plugin's notice.
    channel: "cron",
    title: jobName,
    body,
    sessionId,
    href: sessionId ? undefined : "/automations",
    dedupeKey: `cron:${noticeId}`,
  }
}

export type SubscriptionNoticeProps = {
  provider?: unknown
  label?: unknown
  scope?: unknown
  window?: unknown
  remainingPercent?: unknown
  usedPercent?: unknown
  resetsAt?: unknown
}

/**
 * Subscription limit alert (`subscription.notice`) → notice when a 5-hour or
 * weekly window reaches ≤ 5% remaining. Links to Config → Services IA.
 */
export function noticeFromSubscriptionEvent(
  props: SubscriptionNoticeProps | undefined,
  id: string,
  now = Date.now(),
  tr = sourceText,
): NoticeInput {
  const provider =
    typeof props?.provider === "string" && props.provider.trim()
      ? props.provider.trim()
      : "subscription"
  const label =
    typeof props?.label === "string" && props.label.trim()
      ? props.label.trim().slice(0, 80)
      : provider
  const scope = props?.scope === "team" ? "team" : "personal"
  const win = props?.window === "weekly" ? "weekly" : "five_hour"
  const winShort = win === "weekly" ? (tr.fr ? "7 j" : "7 d") : "5 h"
  const winLabel = win === "weekly" ? tr("hebdomadaire (7 j)") : tr("de 5 heures")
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
  const remLabel =
    remaining === null
      ? null
      : remaining > 0 && remaining < 5 && Math.abs(remaining % 1) >= 0.05
        ? `${remaining.toFixed(1).replace(".", tr.fr ? "," : ".")} %`
        : `${Math.round(remaining)} %`
  const scopePrefix = scope === "team" ? tr("Abonnement d’équipe · ") : ""
  const exhausted = remaining !== null && remaining <= 0
  const title = !tr.fr
    ? exhausted ? `Limit reached · ${label} (${winShort})` : `Subscription alert · ${label} (${winShort}) — ${remLabel ? remLabel + " remaining" : "near limit"}`
    : exhausted
    ? `Limite atteinte · ${label} (${winShort})`
    : remLabel
      ? `Alerte abonnement · ${label} (${winShort}) — ${remLabel} restant`
      : `Alerte abonnement · ${label} (${winShort}) — limite presque atteinte`
  let resetText = ""
  if (resetsAt) {
    const resetDate = new Date(resetsAt)
    const sameDay = resetDate.toDateString() === new Date(now).toDateString()
    resetText = !tr.fr ? ` Resets ${resetDate.toLocaleString(tr.locale, { dateStyle: "medium", timeStyle: "short" })}.` : sameDay
      ? ` Réinitialisation prévue à ${resetDate.toLocaleTimeString("fr-CA", {
          hour: "2-digit",
          minute: "2-digit",
        })}.`
      : ` Réinitialisation prévue le ${resetDate.toLocaleString("fr-CA", {
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })}.`
  }
  const body = !tr.fr
    ? exhausted
      ? `${scopePrefix}You’ve reached the ${winLabel} limit for ${label}.${resetText} Switch models or wait for the reset.`
      : `${scopePrefix}You’re near the ${winLabel} limit for ${label}${remLabel ? " — " + remLabel + " remaining" : ""}.${resetText}`
    : exhausted
    ? `${scopePrefix}Votre limite ${winLabel} pour ${label} est épuisée.${resetText} Changez de modèle ou attendez la réinitialisation.`
    : remLabel
      ? `${scopePrefix}Il reste ${remLabel} sur votre limite ${winLabel} pour ${label}.${resetText}`
      : `${scopePrefix}Votre limite ${winLabel} pour ${label} est presque atteinte.${resetText}`
  return {
    id,
    kind: "subscription",
    channel: "subscription",
    title,
    body,
    href: "/config/providers",
    dedupeKey: `sub:${scope}:${provider}:${win}:${resetsAt ?? "x"}`,
  }
}
