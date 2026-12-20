/**
 * Native-notification policy — the one contract shared by the control plane
 * (server Web Push) and the dashboard (in-tab browser notifications).
 *
 * A native notification is what leaves the page: the browser or system
 * notification (`showNotification`, Web Push when no tab is open) and the
 * alert sound that goes with it. The policy says which kinds may reach the
 * user, per type and per conversation. The bell's history, the unread marks
 * and the in-page toasts are not notifications in this sense and never
 * depend on it.
 *
 * Pure and dependency-free: both sides run the same precedence rule, so an
 * alert muted in a tab is muted in a push, and the reverse.
 */

export const NOTIFY_CHANNELS = [
  "reply",
  "question",
  "reminder",
  "cron",
  "plugin",
  "trust",
  "security",
  "permission",
  "hardware",
  "subscription",
  "reset",
] as const

export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number]

export type ThreadNotifyRule = "allow" | "mute"

export type NotifyPolicy = {
  /** Per type. An absent type is allowed (the default). */
  types: Partial<Record<NotifyChannel, boolean>>
  /** Per conversation. An absent conversation follows its type's rule. */
  threads: Record<string, ThreadNotifyRule>
}

/**
 * The channels whose notice can name a conversation. A conversation rule
 * reaches only these; the others have no conversation to be about.
 */
export const THREAD_SCOPED_CHANNELS: ReadonlySet<NotifyChannel> = new Set([
  "reply",
  "question",
  "reminder",
  "cron",
  "plugin",
  "permission",
])

export type NotifyChannelSpec = {
  key: NotifyChannel
  threadScoped: boolean
  label: { fr: string; en: string }
  hint: { fr: string; en: string }
}

/** Every channel, in the order the settings page lists them. */
export const NOTIFY_CHANNEL_SPECS: readonly NotifyChannelSpec[] = [
  {
    key: "reply",
    threadScoped: true,
    label: { fr: "Réponse terminée", en: "Reply finished" },
    hint: {
      fr: "Une conversation a fini de répondre pendant que vous étiez ailleurs.",
      en: "A conversation finished answering while you were elsewhere.",
    },
  },
  {
    key: "question",
    threadScoped: true,
    label: { fr: "Demande de l’agent", en: "Agent request" },
    hint: {
      fr: "L’agent s’est arrêté et attend votre réponse (ob-ask : question, choix, confirmation, attention demandée).",
      en: "The agent stopped and waits for your answer (ob-ask: question, choice, confirmation, attention requested).",
    },
  },
  {
    key: "reminder",
    threadScoped: true,
    label: { fr: "Relance d’une demande", en: "Request reminder" },
    hint: {
      fr: "Nouveaux rappels tant qu’une demande de l’agent reste sans réponse.",
      en: "Further alerts while an agent request is still unanswered.",
    },
  },
  {
    key: "cron",
    threadScoped: true,
    label: { fr: "Résultat d’automatisation", en: "Automation result" },
    hint: {
      fr: "Une tâche planifiée (ou la garde des extensions) a publié un résultat.",
      en: "A scheduled job (or the plugin guard) published a result.",
    },
  },
  {
    key: "plugin",
    threadScoped: true,
    label: { fr: "Extensions", en: "Plugins" },
    hint: {
      fr: "Notifications et fin de tâche des extensions (ob-plugin notify).",
      en: "Plugin notices and finished jobs (ob-plugin notify).",
    },
  },
  {
    key: "trust",
    threadScoped: false,
    label: { fr: "Avis de fiabilité", en: "Trust rating request" },
    hint: {
      fr: "L’agent propose de publier un avis de fiabilité sur une extension.",
      en: "The agent proposes publishing a trust rating for a plugin.",
    },
  },
  {
    key: "security",
    threadScoped: false,
    label: { fr: "Protection de l’agent", en: "Agent watchdog" },
    hint: {
      fr: "Le watchdog signale un échange suspect (un tour peut être arrêté).",
      en: "The watchdog reports a suspicious exchange (a turn may be stopped).",
    },
  },
  {
    key: "permission",
    threadScoped: true,
    label: { fr: "Autorisation refusée", en: "Permission refused" },
    hint: {
      fr: "Une demande d’autorisation hors écran a été refusée.",
      en: "A headless permission request was refused.",
    },
  },
  {
    key: "hardware",
    threadScoped: false,
    label: { fr: "Ressources", en: "Resources" },
    hint: {
      fr: "Disque, mémoire ou processeur proches de la limite.",
      en: "Disk, memory or CPU close to the limit.",
    },
  },
  {
    key: "subscription",
    threadScoped: false,
    label: { fr: "Limite d’abonnement", en: "Subscription limit" },
    hint: {
      fr: "Un abonnement IA atteint sa limite de 5 heures ou hebdomadaire.",
      en: "An AI subscription reaches its 5-hour or weekly limit.",
    },
  },
  {
    key: "reset",
    threadScoped: false,
    label: { fr: "Approbation requise", en: "Approval required" },
    hint: {
      fr: "L’agent demande votre mot de passe pour réinitialiser ou restaurer l’environnement.",
      en: "The agent asks for your password to reset or restore the desktop.",
    },
  },
]

export const MAX_THREAD_NOTIFY_RULES = 200

// Session ids are opaque here; this is the charset the daemons issue them in
// (the hub's presence record slices one to the same length).
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,160}$/
const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"])

export function isNotifyChannel(value: unknown): value is NotifyChannel {
  return (
    typeof value === "string" &&
    (NOTIFY_CHANNELS as readonly string[]).includes(value)
  )
}

export function isThreadScopedChannel(channel: NotifyChannel): boolean {
  return THREAD_SCOPED_CHANNELS.has(channel)
}

export function validNotifySessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SESSION_ID_RE.test(value) &&
    !RESERVED_OBJECT_KEYS.has(value)
  )
}

export function emptyNotifyPolicy(): NotifyPolicy {
  return { types: {}, threads: {} }
}

export function isNotifyPolicyEmpty(policy: NotifyPolicy): boolean {
  return (
    Object.keys(policy.types).length === 0 &&
    Object.keys(policy.threads).length === 0
  )
}

/**
 * Reads a policy out of stored or submitted JSON. A rule that is not valid is
 * dropped, never thrown on: a damaged row must not refuse every notification,
 * and the valid rules around it keep applying. Own properties are built, so a
 * key such as `__proto__` can never reach the prototype.
 */
export function parseNotifyPolicy(raw: unknown): NotifyPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return emptyNotifyPolicy()
  const source = raw as { types?: unknown; threads?: unknown }
  const types: [NotifyChannel, boolean][] = []
  if (isPlainObject(source.types)) {
    for (const [key, value] of Object.entries(source.types)) {
      if (isNotifyChannel(key) && typeof value === "boolean")
        types.push([key, value])
    }
  }
  const threads: [string, ThreadNotifyRule][] = []
  if (isPlainObject(source.threads)) {
    for (const [id, rule] of Object.entries(source.threads)) {
      if (validNotifySessionId(id) && (rule === "allow" || rule === "mute"))
        threads.push([id, rule])
    }
  }
  return {
    types: Object.fromEntries(types),
    threads: Object.fromEntries(threads),
  }
}

/**
 * The one precedence rule, run by both delivery paths: a conversation's own
 * rule decides first, then the type's, then the default (allowed). A
 * conversation rule only reaches the channels that can name a conversation.
 */
export function channelAllowed(
  policy: NotifyPolicy,
  channel: NotifyChannel,
  sessionId?: string,
): boolean {
  if (sessionId && isThreadScopedChannel(channel)) {
    const rule = Object.hasOwn(policy.threads, sessionId)
      ? policy.threads[sessionId]
      : undefined
    if (rule === "allow") return true
    if (rule === "mute") return false
  }
  return policy.types[channel] !== false
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
