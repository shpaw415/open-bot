import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Switch from "@shpaw415/mui-lite/Switch"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useState } from "react"
import type { Me } from "./api"
import { ConfigSection } from "./ConfigSection"
import { NotificationsIcon } from "./icons"
import { NativeNoticeToggle, SoundToggleRow } from "./NativeNoticeControls"
import {
  NOTIFY_CHANNEL_SPECS,
  type NotifyChannel,
  type NotifyPolicy,
  notifyPolicyUnsupported,
  refreshNotifyPolicy,
  resetNotifyRules,
  setNotifyType,
  setThreadRule,
  type ThreadNotifyRule,
  typeRule,
  useNotifyPolicy,
} from "./notify-policy"
import "./notification-settings.css"
import Stack from "./stack"

const TEXT = {
  fr: {
    title: "Alertes natives",
    description:
      "Ce qu’Open-bot peut afficher hors de la page : la notification du navigateur ou du système (y compris quand l’onglet est fermé) et le son d’alerte. L’historique sous la cloche, les pastilles non lues et les bandeaux dans la page ne changent pas.",
    device: "Cet appareil",
    deviceHint:
      "L’autorisation du navigateur et le son valent pour ce navigateur seulement. Les règles ci-dessous suivent votre compte, sur tous vos appareils.",
    types: "Par type",
    typesHint:
      "Coupez ce qui ne doit pas vous interrompre — par exemple garder les demandes de l’agent (ob-ask) et couper les réponses terminées.",
    conversations: "Conversations",
    automation: "Automatisations et extensions",
    system: "Système et sécurité",
    threads: "Par conversation",
    threadsHint:
      "Une règle de conversation prime sur celle du type. Elle se règle aussi depuis le menu ⋯ d’une conversation.",
    threadsNone: "Aucune conversation ne possède sa propre règle.",
    inherit: "Comme le type",
    always: "Toujours",
    never: "Jamais",
    untitled: "Sans titre",
    titlesLoading: "Chargement des titres…",
    titlesUnavailable:
      "Environnement en veille : les titres des conversations s’affichent à son réveil.",
    ruleFor: (name: string) => `Règle de notification pour ${name}`,
    reset: "Rétablir les réglages par défaut",
    resetHint:
      "Réautorise tout, pour tous les types et toutes les conversations.",
    confirm: "Tout réautoriser ?",
    cancel: "Annuler",
    error: "Impossible d’enregistrer le réglage : ",
    unsupported:
      "Le serveur open-bot doit être mis à jour avant d’enregistrer ces réglages.",
  },
  en: {
    title: "Native alerts",
    description:
      "What Open-bot may show outside the page: the browser or system notification (with the tab closed too) and the alert sound. The bell’s history, the unread dots and the in-page toasts do not change.",
    device: "This device",
    deviceHint:
      "The browser permission and the sound apply to this browser only. The rules below follow your account, on every device.",
    types: "By type",
    typesHint:
      "Turn off what should not interrupt you — keep agent requests (ob-ask), for instance, and mute finished replies.",
    conversations: "Conversations",
    automation: "Automations and plugins",
    system: "System and security",
    threads: "By conversation",
    threadsHint:
      "A conversation’s rule overrides its type’s. It is also set from a conversation’s ⋯ menu.",
    threadsNone: "No conversation has a rule of its own.",
    inherit: "Like the type",
    always: "Always",
    never: "Never",
    untitled: "Untitled",
    titlesLoading: "Loading titles…",
    titlesUnavailable:
      "Desktop asleep: conversation titles show once it wakes.",
    ruleFor: (name: string) => `Notification rule for ${name}`,
    reset: "Restore the defaults",
    resetHint:
      "Allows everything again, for every type and every conversation.",
    confirm: "Allow everything?",
    cancel: "Cancel",
    error: "The setting could not be saved: ",
    unsupported:
      "The open-bot server must be updated before these settings can be saved.",
  },
} as const

type Text = (typeof TEXT)[keyof typeof TEXT]

const GROUPS: {
  key: "conversations" | "automation" | "system"
  channels: NotifyChannel[]
}[] = [
  { key: "conversations", channels: ["reply", "question", "reminder"] },
  { key: "automation", channels: ["cron", "plugin", "trust"] },
  {
    key: "system",
    channels: ["security", "permission", "hardware", "subscription", "reset"],
  },
]

/** The three states of a conversation rule; `null` returns it to the type. */
const RULE_CHOICES: [
  string,
  ThreadNotifyRule | null,
  "inherit" | "always" | "never",
][] = [
  ["inherit", null, "inherit"],
  ["allow", "allow", "always"],
  ["mute", "mute", "never"],
]

type Titles = {
  state: "loading" | "ready" | "unavailable"
  byId: Record<string, string>
}

const NO_TITLES: Titles = { state: "unavailable", byId: {} }

/**
 * Conversation titles for the rules list, read passively: a sleeping desktop
 * stays asleep and its answer is "unavailable", never an error shown.
 */
function useThreadTitles(ids: string): Titles {
  const [titles, setTitles] = useState<Titles>(NO_TITLES)
  useEffect(() => {
    if (!ids) {
      setTitles(NO_TITLES)
      return
    }
    let active = true
    setTitles({ state: "loading", byId: {} })
    fetch("/api/opencode/session?passive=1")
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json() as Promise<unknown>
      })
      .then((list) => {
        if (!active) return
        const byId: Record<string, string> = {}
        for (const item of Array.isArray(list) ? list : []) {
          const row = item as { id?: unknown; title?: unknown } | null
          if (
            row &&
            typeof row.id === "string" &&
            typeof row.title === "string"
          )
            byId[row.id] = row.title
        }
        setTitles({ state: "ready", byId })
      })
      .catch(() => {
        if (active) setTitles({ state: "unavailable", byId: {} })
      })
    return () => {
      active = false
    }
  }, [ids])
  return titles
}

/** A title when the desktop answered one; the id's tail otherwise. */
function threadName(id: string, titles: Titles, t: Text): string {
  const title = titles.byId[id]?.trim()
  if (title) return title
  return `${t.untitled} · ${id.length > 8 ? id.slice(-6) : id}`
}

export function NotificationSettings({ me }: { me: Me }) {
  const policy = useNotifyPolicy()
  const fr = me.language !== "en"
  const t: Text = fr ? TEXT.fr : TEXT.en
  const lang = fr ? "fr" : "en"
  const [error, setError] = useState("")
  const [confirmReset, setConfirmReset] = useState(false)
  const entries = Object.entries(policy.threads)
  const threadIds = entries
    .map(([id]) => id)
    .sort()
    .join("\n")
  const titles = useThreadTitles(threadIds)
  const hasRule = entries.length > 0 || Object.keys(policy.types).length > 0

  // The page shows the server's rules even when the copy loaded at sign-in is
  // stale (a change made offline elsewhere, a socket that dropped an echo).
  useEffect(() => {
    void refreshNotifyPolicy()
  }, [])

  async function apply(run: () => Promise<NotifyPolicy>) {
    setError("")
    setConfirmReset(false)
    try {
      await run()
    } catch (caught) {
      setError(
        notifyPolicyUnsupported(caught)
          ? t.unsupported
          : `${t.error}${caught instanceof Error ? caught.message : String(caught)}`,
      )
    }
  }

  return (
    <ConfigSection
      icon={<NotificationsIcon />}
      title={t.title}
      description={t.description}
    >
      <Stack spacing={2}>
        {error ? <Alert severity="error">{error}</Alert> : null}

        <Stack spacing={0.25}>
          <Typography variant="subtitle2">{t.device}</Typography>
          <NativeNoticeToggle fr={fr} />
          <SoundToggleRow fr={fr} />
          <Typography variant="caption" color="textSecondary">
            {t.deviceHint}
          </Typography>
        </Stack>

        <Stack spacing={0.5}>
          <Typography variant="subtitle2">{t.types}</Typography>
          <Typography variant="body2" color="textSecondary">
            {t.typesHint}
          </Typography>
          {GROUPS.map((group) => (
            <div key={group.key}>
              <Typography variant="caption" color="textSecondary">
                {t[group.key]}
              </Typography>
              <div className="ob-notify-group">
                {group.channels.map((channel) => {
                  const spec = NOTIFY_CHANNEL_SPECS.find(
                    (entry) => entry.key === channel,
                  )
                  if (!spec) return null
                  return (
                    // biome-ignore lint/a11y/noLabelWithoutControl: the control is the <Switch /> rendered inside the label — the whole row is its click target
                    <label key={channel} className="ob-notify-row">
                      <Switch
                        checked={typeRule(channel) !== false}
                        onChange={(event) =>
                          void apply(() =>
                            setNotifyType(channel, event.currentTarget.checked),
                          )
                        }
                      />
                      <span className="ob-notify-row-text">
                        <strong>{spec.label[lang]}</strong>
                        <small>{spec.hint[lang]}</small>
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>
          ))}
        </Stack>

        <Stack spacing={1}>
          <Typography variant="subtitle2">{t.threads}</Typography>
          <Typography variant="body2" color="textSecondary">
            {t.threadsHint}
          </Typography>
          {entries.length === 0 ? (
            <Typography variant="body2" color="textSecondary">
              {t.threadsNone}
            </Typography>
          ) : (
            <div className="ob-notify-group">
              {entries.map(([id, rule]) => {
                const name = threadName(id, titles, t)
                return (
                  <div key={id} className="ob-notify-row ob-notify-thread">
                    <span className="ob-notify-row-text">
                      <strong>{name}</strong>
                    </span>
                    <fieldset className="ob-notify-segment">
                      <legend className="ob-sr-only">{t.ruleFor(name)}</legend>
                      {RULE_CHOICES.map(([key, value, label]) => (
                        <button
                          key={key}
                          type="button"
                          aria-pressed={rule === value}
                          onClick={() =>
                            void apply(() => setThreadRule(id, value))
                          }
                        >
                          {t[label]}
                        </button>
                      ))}
                    </fieldset>
                  </div>
                )
              })}
            </div>
          )}
          {entries.length > 0 && titles.state !== "ready" ? (
            <Typography variant="caption" color="textSecondary" role="status">
              {titles.state === "loading"
                ? t.titlesLoading
                : t.titlesUnavailable}
            </Typography>
          ) : null}
        </Stack>

        {hasRule ? (
          <Stack spacing={0.5}>
            <Stack direction="row" spacing={1} alignItems="center">
              <Button
                variant="outlined"
                color={confirmReset ? "warning" : "primary"}
                onClick={() => {
                  if (!confirmReset) {
                    setConfirmReset(true)
                    return
                  }
                  void apply(() => resetNotifyRules())
                }}
              >
                {confirmReset ? t.confirm : t.reset}
              </Button>
              {confirmReset ? (
                <Button onClick={() => setConfirmReset(false)}>
                  {t.cancel}
                </Button>
              ) : null}
            </Stack>
            <Typography variant="caption" color="textSecondary">
              {t.resetHint}
            </Typography>
          </Stack>
        ) : null}
      </Stack>
    </ConfigSection>
  )
}
