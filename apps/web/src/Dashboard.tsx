import { useDashboardText } from "./dashboard-language"
import { useCallback, useEffect, useRef, useState } from "react"
import { questionListLabel, useQuestions } from "./AgentQuestions"
import { api, type DesktopStatus, type Me, type QuotaState } from "./api"
import {
  favoriteTabs,
  readFavorites,
  readRecents,
  recentTabs,
} from "./apps-grid"
import {
  buildAlerts,
  buildChecklist,
  checklistComplete,
  formatFrAgo,
  formatFrNamedAgo,
  formatFrWhen,
  jobDeepLink,
  parseJobs,
  parseRecentThreads,
  pickUpcomingJobs,
  splitJobProblems,
} from "./dashboard-data"
import { useEventStream } from "./hooks"
import { AppTileIcon, ChatIcon, FolderIcon, FullscreenIcon } from "./icons"
import { usePluginEmbedsOptional } from "./plugin-embed-context"
import { HomeEmbeddedBoard } from "./plugin-embeds"
import type { PluginTab } from "./plugin-tabs"
import { CHAT_PATH, HELP_PATH, pluginPath, workspacePath } from "./routes"
import { DashboardSubscriptionSection } from "./SubscriptionUsage"
import {
  useNow,
  useProviderAccounts,
  useSubscriptionUsage,
} from "./subscription-usage"
import "./dashboard.css"



// Each section refreshes independently. Only its newest request may replace
// the last successful snapshot, including across StrictMode effect replays.
function useSnapshot<T>(read: () => Promise<T>) {
  const [state, setState] = useState<{ data?: T; at: number; failed: boolean }>(
    { at: 0, failed: false },
  )
  const sequence = useRef(0)
  const reload = useCallback(async () => {
    const id = ++sequence.current
    try {
      const data = await read()
      if (sequence.current === id)
        setState({ data, at: Date.now(), failed: false })
    } catch {
      if (sequence.current === id)
        setState((previous) => ({ ...previous, failed: true }))
    }
  }, [read])
  useEffect(() => {
    void reload()
    return () => {
      sequence.current++
    }
  }, [reload])
  return { ...state, reload }
}

const readThreads = async () =>
  parseRecentThreads(await api("/api/threads/recent"))
const readJobs = async () => parseJobs(await api("/api/cron"))
const readQuota = () => api<QuotaState>("/api/quota")
const readProjects = async () => {
  const { projects } = await api<{ projects?: unknown[] }>("/api/projects")
  return Array.isArray(projects) ? projects.length : 0
}

function ActivityList({
  source,
  label,
  error,
  children,
}: {
  source: { failed: boolean; at: number; reload: () => void }
  label: string
  error: string
  children: React.ReactNode
}) {
  const { tr } = useDashboardText()
  return (
    <div className="dash-list">
      {source.failed && (
        <div className="dash-line" aria-live="polite">
          <span>
            {source.at
              ? tr("Actualisation impossible. Dernière mise à jour : {0}.", formatFrWhen(source.at, tr))
              : error}
          </span>
          <button type="button" onClick={source.reload}>
            {tr("Réessayer")}
          </button>
        </div>
      )}
      {source.at
        ? children
        : !source.failed && (
            <div aria-busy="true" className="dash-loading">
              <output className="ob-sr-status">{label}</output>
              <div className="ob-skeleton" />
              <div className="ob-skeleton" />
              <div className="ob-skeleton" />
            </div>
          )}
    </div>
  )
}

const progressLabels = {
  queued: "En attente de capacité",
  provisioning: "Préparation du serveur",
  prepared: "Serveur préparé, en attente d’attribution",
}

function Environment({
  initial,
  visible,
  onError,
}: {
  initial: DesktopStatus["phase"]
  visible: boolean
  onError: (error: string) => void
}) {
  const { DESKTOP_STATE_TEXT, tr } = useDashboardText()
  const [phase, setPhase] = useState(initial)
  const [confirmed, setConfirmed] = useState(false)
  const [waking, setWaking] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const expiry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const seq = useRef(0)
  const checking = useRef(false)
  const unconfirm = useCallback(() => {
    clearTimeout(expiry.current)
    setProgress(null)
    setConfirmed(false)
  }, [])
  const probe = useCallback(async () => {
    if (checking.current) return
    checking.current = true
    const id = ++seq.current
    const started = performance.now()
    try {
      const status = await api<DesktopStatus>("/api/desktop", {
        signal: AbortSignal.timeout(15000),
      })
      if (id !== seq.current) return
      clearTimeout(expiry.current)
      setPhase(status.phase)
      onError(status.phase === "running" ? "" : status.error || "")
      const info = status.provisioning
      if (status.phase === "starting" && info !== undefined) {
        if (
          status.error ||
          !info ||
          typeof info.stage !== "string" ||
          !Object.hasOwn(progressLabels, info.stage) ||
          !Number.isSafeInteger(info.validForMs) ||
          info.validForMs > 15000
        )
          return unconfirm()
        const remaining = info.validForMs - (performance.now() - started)
        if (remaining <= 0) return unconfirm()
        setProgress(info.stage)
        expiry.current = setTimeout(unconfirm, remaining)
      } else setProgress(null)
      setConfirmed(true)
    } catch {
      if (id === seq.current) unconfirm()
    } finally {
      if (id === seq.current) checking.current = false
    }
  }, [onError, unconfirm])
  useEffect(() => {
    if (visible) void probe()
    else unconfirm()
    return () => {
      clearTimeout(expiry.current)
      checking.current = false
      seq.current++
    }
  }, [visible, probe, unconfirm])
  useEffect(() => {
    if (!visible || waking) return
    const timer =
      phase !== "running"
        ? setInterval(probe, phase === "starting" ? 2000 : 10000)
        : undefined
    return () => {
      clearInterval(timer)
    }
  }, [phase, visible, waking, probe])

  async function wake() {
    if (waking || phase !== "sleeping") return
    seq.current++
    checking.current = false
    setWaking(true)
    onError("")
    try {
      await api("/api/desktop/start", { method: "POST" })
      setPhase("starting")
    } catch (error) {
      onError(error instanceof Error ? error.message : tr("démarrage impossible"))
    } finally {
      setWaking(false)
    }
  }
  const current = waking ? "starting" : phase
  const desktop = DESKTOP_STATE_TEXT[current]
  const stage = progress && (tr.fr ? progressLabels : { queued: "Waiting for capacity", provisioning: "Preparing server", prepared: "Server ready, waiting for assignment" })[progress as keyof typeof progressLabels]
  return (
    <div className="dash-status">
      <span
        data-phase={confirmed ? current : undefined}
        title={confirmed ? (stage ?? desktop.detail) : undefined}
        aria-live="polite"
      >
        {stage ?? desktop.label}
        {!confirmed ? tr(" — état à confirmer") : current === "starting" ? "…" : ""}
      </span>
      {current === "sleeping" && (
        <button type="button" onClick={wake}>
          {tr("Démarrer l’environnement")}
        </button>
      )}
    </div>
  )
}

function HomePrompt({ onNewThread }: { onNewThread: (seed?: string) => void }) {
  const { tr } = useDashboardText()
  const EXAMPLES = [
  {
    label: tr("Résumer un document"),
    seed: tr("Résume les points clés de ce document : "),
  },
  {
    label: tr("Rédiger un courriel"),
    seed: tr("Rédige un courriel à propos de : "),
  },
  {
    label: tr("Préparer un plan"),
    seed: tr("Prépare un plan étape par étape pour : "),
  },
]
  const field = useRef<HTMLInputElement>(null)
  return (
    <>
      <h1>{tr.label("home.title")}</h1>
      <form
        className="dash-ask"
        data-ob-tour="home.prompt"
        onSubmit={(event) => {
          event.preventDefault()
          onNewThread(field.current?.value.trim() || undefined)
        }}
      >
        <input
          ref={field}
          autoComplete="off"
          aria-label={tr.label("home.prompt")}
          placeholder={tr.label("home.placeholder")}
          enterKeyHint="go"
        />
        <button
          type="submit"
          className="dash-primary"
          data-ob-tour="home.start"
          aria-label={tr.label("chat.new")}
          title={tr("Continuer dans une nouvelle conversation")}
        >
          <svg
            aria-hidden="true"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 20V4m-7 7 7-7 7 7" />
          </svg>
        </button>
      </form>
      <div className="dash-actions">
        {EXAMPLES.map((example) => (
          <button
            type="button"
            key={example.label}
            onClick={() => {
              const input = field.current
              if (!input) return
              const previous = EXAMPLES.find((item) =>
                input.value.startsWith(item.seed),
              )
              input.value =
                example.seed +
                input.value.slice(previous?.seed.length ?? 0).trimStart()
              input.focus()
              input.setSelectionRange(input.value.length, input.value.length)
            }}
          >
            {example.label}
          </button>
        ))}
      </div>
    </>
  )
}

export function Dashboard({
  me,
  widgets,
  tabs,
  go,
  onOpenThread,
  onNewThread,
}: {
  me: Me
  widgets?: React.ReactNode
  tabs: PluginTab[]
  go: (path: string) => void
  onOpenThread: (sessionId: string) => void
  onNewThread: (seed?: string) => void
}) {
  const { NAV, tr } = useDashboardText()
  const { subscribe } = useEventStream(true)
  const embeds = usePluginEmbedsOptional()
  const questions = useQuestions()
  const needsAnswer = questions.pending.some((q) => q.source !== "display")
  const threads = useSnapshot(readThreads)
  const jobs = useSnapshot(readJobs)
  const quota = useSnapshot(readQuota)
  const projects = useSnapshot(readProjects)
  const subscription = useSubscriptionUsage(true)
  const providerAccounts = useProviderAccounts(true)
  const subNow = useNow(
    30_000,
    subscription.items.length > 0 || providerAccounts.accounts.length > 0,
  )
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || !document.hidden,
  )
  const [startError, setStartError] = useState("")
  const { reload: loadThreads } = threads
  const { reload: loadJobs } = jobs
  const { reload: loadSubUsage } = subscription
  useEffect(() => {
    function visibilityChanged() {
      setVisible(!document.hidden)
      if (!document.hidden) {
        void loadThreads()
        void loadJobs()
        loadSubUsage()
      }
    }
    document.addEventListener("visibilitychange", visibilityChanged)
    return () =>
      document.removeEventListener("visibilitychange", visibilityChanged)
  }, [loadThreads, loadJobs, loadSubUsage])
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "cron.changed") void loadJobs()
        if (event.type === "threads.changed") void loadThreads()
      }),
    [subscribe, loadJobs, loadThreads],
  )

  const recent = threads.data?.threads ?? []
  const full = threads.data?.coverage === "full"
  // An empty title index does not establish that this is a new account.
  const firstVisit = full && !threads.failed && !recent.length
  const checklist = buildChecklist({
    hasModel: Boolean(me.model?.modelID),
    hasThreads: recent.length > 0,
    threadsKnown: !threads.failed && (full || recent.length > 0),
  })
  const guideKey = `ob-home-guide-hidden:${me.id}`
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(guideKey) === "1"
    } catch {
      return false
    }
  })
  function toggleGuide() {
    setHidden(!hidden)
    try {
      if (hidden) localStorage.removeItem(guideKey)
      else localStorage.setItem(guideKey, "1")
    } catch {
      /* session only */
    }
  }

  const { failed, overdue } = splitJobProblems(
    jobs.failed ? [] : (jobs.data ?? []),
  )
  const alerts = buildAlerts({
    desktopError: startError,
    quota: quota.failed ? null : (quota.data ?? null),
    subscriptionUsage: subscription.items,
    subscriptionThreshold: subscription.thresholdPercent,
    now: subNow,
    failedJobs: failed,
    overdueJobs: overdue,
  }, tr)
  const upcoming = pickUpcomingJobs(jobs.data ?? [])
  const shortcuts = [
    ...new Set([
      ...favoriteTabs(tabs, readFavorites()),
      ...recentTabs(tabs, readRecents()),
      ...tabs,
    ]),
  ].slice(0, 4)

  return (
    <div className="ob-scroll ob-view-enter ob-dashboard">
      <div className="dash-inner">
        <header className="dash-head dash-assistant">
          <Environment
            key={me.id}
            initial={me.desktop ?? "sleeping"}
            visible={visible}
            onError={setStartError}
          />
          <HomePrompt onNewThread={onNewThread} />
        </header>

        {(alerts.length > 0 || questions.pending.length > 0) && (
          <section
            aria-label={
              alerts.length || needsAnswer
                ? tr("Attention requise")
                : tr("Vues des agents")
            }
            className="dash-list"
          >
            {questions.pending.length > 0 && (
              <button
                type="button"
                className="dash-row"
                data-level={needsAnswer ? "warning" : undefined}
                onClick={() => questions.open()}
              >
                <strong>
                  {questionListLabel(questions.pending, tr("Demandes en attente"), tr)}{" "}
                  ({questions.pending.length})
                </strong>
                <span>{needsAnswer ? tr("À traiter") : tr("Voir")} →</span>
              </button>
            )}
            {alerts.map((alert) => (
              <button
                type="button"
                key={alert.id}
                className="dash-row"
                data-level={alert.severity}
                onClick={() => go(alert.actionPath)}
              >
                <strong>{alert.text}</strong>
                <span>{alert.actionLabel} →</span>
              </button>
            ))}
          </section>
        )}

        <div className="dash-activity">
          <section>
            <div className="dash-head">
              <h2>{tr.label("home.recent")}</h2>
              <button
                type="button"
                aria-label={tr("Voir toutes les conversations")}
                onClick={() => go(CHAT_PATH)}
              >
                {tr.label("home.viewAll") + " →"}
              </button>
            </div>
            <ActivityList
              source={threads}
              label={tr("Chargement des conversations")}
              error={tr("Impossible de charger vos conversations récentes.")}
            >
              {recent.length > 0 ? (
                <>
                  {!full && (
                    <p>
                      {tr("Aperçu partiel — seules les conversations nommées apparaissent ici.")}
                    </p>
                  )}
                  {recent.map((thread) => (
                    <button
                      type="button"
                      className="dash-row dash-thread"
                      key={thread.sessionId}
                      onClick={() => onOpenThread(thread.sessionId)}
                    >
                      <ChatIcon width={17} height={17} />
                      <strong className="dash-title" title={thread.title}>
                        {thread.title}
                      </strong>
                      <small>
                        {full
                          ? tr("activité {0}", formatFrAgo(thread.createdAt, undefined, tr))
                          : formatFrNamedAgo(thread.createdAt, undefined, tr)}
                      </small>
                    </button>
                  ))}
                </>
              ) : firstVisit ? (
                <p>
                  {tr("Aucune conversation pour l’instant. Décrivez une tâche ou choisissez un exemple ci-dessus.")}
                </p>
              ) : (
                <div className="dash-line">
                  <span>
                    {tr("Votre historique n’est pas disponible dans cet aperçu.")}
                  </span>
                  <button type="button" onClick={() => go(CHAT_PATH)}>
                    {tr("Ouvrir les conversations")}
                  </button>
                </div>
              )}
            </ActivityList>
          </section>
          <section>
            <div className="dash-head">
              <h2>{tr.label("home.upcoming")}</h2>
              <button type="button" onClick={() => go("/automations")}>
                {NAV.automations} →
              </button>
            </div>
            <ActivityList
              source={jobs}
              label={tr("Chargement des automatisations")}
              error={tr("Impossible de charger les automatisations.")}
            >
              {upcoming.length
                ? upcoming.map((job) => (
                    <button
                      type="button"
                      className="dash-row dash-job"
                      key={job.id}
                      onClick={() => go(jobDeepLink(job.id))}
                    >
                      <strong className="dash-title" title={job.name}>
                        {job.name}
                      </strong>
                      <small>{formatFrWhen(job.nextRunAt, tr)}</small>
                    </button>
                  ))
                : !jobs.failed && (
                    <div className="dash-line">
                      <span>{tr.label("home.noJobs")}</span>
                      <button
                        type="button"
                        onClick={() => go(jobDeepLink("new"))}
                      >
                        {tr("Planifier une tâche")}
                      </button>
                    </div>
                  )}
            </ActivityList>
          </section>
        </div>

        <DashboardSubscriptionSection
          items={subscription.items}
          accounts={providerAccounts.accounts}
          pendingSwitches={providerAccounts.pendingSwitches}
          switchingId={providerAccounts.switchingId}
          notice={providerAccounts.notice}
          switchError={providerAccounts.error}
          threshold={subscription.thresholdPercent}
          refreshing={subscription.refreshing || providerAccounts.refreshing}
          error={subscription.error}
          onRefresh={() => {
            subscription.refresh()
          }}
          onSwitchAccount={(accountId) =>
            void providerAccounts.switchAccount(accountId, { fr: tr.fr })
          }
          onManage={() => go("/config/providers")}
          now={subNow}
          fr={tr.fr}
        />

        {widgets}
        <HomeEmbeddedBoard account={me.id} tabs={tabs} />
        <section>
          <div className="dash-head">
            <h2>{tr.label("nav.apps")}</h2>
            <div className="dash-actions">
              <button type="button" onClick={() => go("/config/plugins")}>
                {tr("Ajouter")}
              </button>
              <button type="button" onClick={() => go("/apps")}>
                {tr.label("apps.all") + " →"}
              </button>
            </div>
          </div>
          {shortcuts.length ? (
            <div className="dash-apps">
              {shortcuts.map((tab) => (
                <div className="ob-app-tile-wrap" key={tab.key}>
                  <button
                    type="button"
                    className="ob-app-tile"
                    onClick={() => go(pluginPath(tab))}
                  >
                    <AppTileIcon icon={tab.icon} name={tab.title} size={22} />
                    <strong className="dash-title" title={tab.title}>
                      {tab.title}
                    </strong>
                  </button>
                  {embeds?.openModal && (
                    <button
                      type="button"
                      className="ob-app-tile-modal-btn"
                      aria-label={
                        embeds.fr
                          ? `Ouvrir ${tab.title} en modale`
                          : `Open ${tab.title} in modal`
                      }
                      title={
                        embeds.fr
                          ? "Ouvrir en modale"
                          : "Open in modal"
                      }
                      onClick={() => embeds.openModal({ tabKey: tab.key })}
                    >
                      <FullscreenIcon width={15} height={15} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p>{tr.label("home.noApps")}</p>
          )}
        </section>

        {!checklistComplete(checklist) && !hidden && (
          <details className="dash-list" open={firstVisit}>
            <summary>
              {tr.label("home.getStarted") + " · "}{checklist.filter((step) => step.done).length}/
              {checklist.length}
            </summary>
            {checklist.map((step) => (
              <div className="dash-line" key={step.id}>
                <span>
                  {step.id === "model"
                    ? tr("Choisir un modèle")
                    : step.state === "unknown"
                      ? tr("Historique à vérifier")
                      : tr("Démarrer une première conversation")}
                  {step.done && tr(" — fait")}
                </span>
                {step.state === "todo" &&
                  (step.id === "model" ? (
                    <button type="button" onClick={() => go("/config/chat")}>
                      {tr("Ouvrir les paramètres")}
                    </button>
                  ) : (
                    <button type="button" onClick={() => onNewThread()}>
                      {tr.label("chat.new")}
                    </button>
                  ))}
              </div>
            ))}
            <button type="button" onClick={toggleGuide}>
              {tr("Masquer")}
            </button>
          </details>
        )}
        <nav className="dash-actions" aria-label={tr.label("home.shortcuts")}>
          <button type="button" onClick={() => go(workspacePath("projects"))}>
            <FolderIcon width={16} height={16} />
            {NAV.projects}
            {!projects.failed && projects.data ? ` (${projects.data})` : ""}
          </button>
          <button type="button" onClick={() => go(workspacePath("media"))}>
            {NAV.media}
          </button>
          <button type="button" onClick={() => go(HELP_PATH)}>
            {NAV.help}
          </button>
          {hidden && !checklistComplete(checklist) && (
            <button type="button" onClick={toggleGuide}>
              {tr("Revoir le guide de démarrage")}
            </button>
          )}
        </nav>
      </div>
    </div>
  )
}
