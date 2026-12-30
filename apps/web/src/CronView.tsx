import { sourceText } from "./translate"
import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Paper from "@shpaw415/mui-lite/Paper"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import Select from "@shpaw415/mui-lite/Select"
import Switch from "@shpaw415/mui-lite/Switch"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { questionListLabel, useQuestions } from "./AgentQuestions"
import { api, type DesktopStatus, type Me } from "./api"
import { patchSearch, usePaneNav } from "./back-nav"
import { PluginBadge } from "./ConfigList"
import { type CronResult, CronResultsDialog } from "./CronResults"
import { SelectedDestination } from "./dashboard-arrival"
import { Chip } from "./chip"
import { describeCronError } from "./cron-errors"
import { cronError } from "./cron-validation"
import {
  atMsToLocalInput,
  formatFrAgo,
  formatFrWhen,
  type JobLike,
  jobIdFromSearch,
  localInputToMs,
  parseJobs,
} from "./dashboard-data"
import { confirmDiscard, snapshotDirty } from "./discard-guard"
import { CatalogRecovery, useEditorCatalog } from "./EditorCatalog"
import { useDebounced, useEventStream, useMobile } from "./hooks"
import {
  AddIcon,
  ChatIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  DeleteIcon,
  EditIcon,
  PlayArrowIcon,
  RefreshIcon,
  ScheduleIcon,
  SearchIcon,
  SettingsIcon,
} from "./icons"
import { ModelSelect } from "./ModelSelect"
import Editor from "./MonacoEditor"
import type { PersonaInfo } from "./Personalities"
import { RecurrencePicker } from "./RecurrencePicker"
import { parsePreset } from "./recurrence"
import { PARAM_JOB } from "./routes"
import { normalizeSearchText } from "./search"
import Stack from "./stack"
import { TeachLauncher } from "./TeachLauncher"
import TextField from "./TextField"
import { Tip } from "./Tip"
import { useThemeMode } from "./theme"
import "./automations.css"

export type CronJobInfo = JobLike & {
  message: string
  kind: "cron" | "every" | "at"
  cronExpr: string | null
  everySeconds: number | null
  atMs: number | null
  sessionId: string | null
  createdAt: number
  lastRunAt: number | null
  runCount: number
  providerId: string | null
  modelId: string | null
  personaId: string | null
  runKind?: "prompt" | "script" | "both" | "auto"
  script?: string | null
  teamPack?: string
  aliases?: string[]
}

type CronNotice = CronResult & { viewedAt: number | null }

const teachPrefix = /^\[teach:(supervised|autonomous)\]\n/

export function taughtMode(message: string) {
  return message?.match(teachPrefix)?.[1] ?? null
}

export function recentCronResults(
  results: readonly CronNotice[],
  scope?: readonly Pick<CronJobInfo, "id">[],
  unreadOnly = false,
) {
  const ids = scope && new Set(scope.map((job) => job.id))
  return results
    .filter(
      (row) =>
        (!ids || ids.has(row.jobId)) && (!unreadOnly || row.viewedAt == null),
    )
    .sort((a, b) => b.createdAt - a.createdAt)
}

const statuses = {
  all: "Toutes",
  active: "Actives",
  paused: "En pause",
  failed: "En échec",
  unread: "Avec résultat non lu",
}
type Status = keyof typeof statuses
const statusKeys = Object.keys(statuses) as Status[]
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone

type ScheduleKind = "once" | "interval" | "cron"
type IntervalUnit = "seconds" | "minutes" | "hours" | "days"

type Model = { providerID: string; modelID: string; name?: string }

async function readModels(signal: AbortSignal) {
  const desktop = await api<DesktopStatus>("/api/desktop", { signal })
  if (desktop.error) throw new Error(desktop.error)
  if (desktop.phase !== "running" || signal.aborted) return null
  const body = await api<{ models: Model[] }>("/api/models", { signal })
  return body.models.filter((item) => item.providerID && item.modelID)
}

const MIN_EVERY_SECONDS = 60
const MAX_EVERY_SECONDS = 31_536_000

/** Persisted open state of the plugin-guards collapsible (absent = closed). */
const GUARDS_OPEN_KEY = "ob-cron-guards-open"

const UNIT_SECONDS: Record<IntervalUnit, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3600,
  days: 86_400,
}

/**
 * Bounded value+unit → everySeconds. 0 (or a value below one minute) is an
 * invalid state the caller reports; the cap matches the server contract.
 */
export function everySecondsFrom(
  value: string,
  unit: IntervalUnit,
): number | null {
  if (!/^\d+$/.test(value.trim())) return null
  const seconds = Number(value) * UNIT_SECONDS[unit]
  if (!Number.isSafeInteger(seconds)) return null
  if (seconds < MIN_EVERY_SECONDS || seconds > MAX_EVERY_SECONDS) return null
  return seconds
}

/** Inverse: express seconds with the largest honest unit, or null. */
export function intervalFromSeconds(
  seconds: number | null | undefined,
): { value: string; unit: IntervalUnit } | null {
  if (seconds == null || everySecondsFrom(String(seconds), "seconds") == null)
    return null
  if (seconds % UNIT_SECONDS.days === 0)
    return { value: String(seconds / UNIT_SECONDS.days), unit: "days" }
  if (seconds % UNIT_SECONDS.hours === 0)
    return { value: String(seconds / UNIT_SECONDS.hours), unit: "hours" }
  if (seconds % UNIT_SECONDS.minutes === 0)
    return { value: String(seconds / UNIT_SECONDS.minutes), unit: "minutes" }
  return { value: String(seconds), unit: "seconds" }
}

/** "Tous les 2 jours" / "Toutes les heures" — real French, no "les 1". */
export function intervalLabel(seconds: number, tr = sourceText): string {
  const interval = intervalFromSeconds(seconds)
  if (!tr.fr) {
    if (!interval) return `Every ${seconds} seconds`
    return interval.value === "1" ? "Every " + interval.unit.slice(0, -1) : `Every ${interval.value} ${interval.unit}`
  }
  if (!interval || interval.unit === "seconds") return tr("Toutes les {0} secondes", seconds)
  const n = Number(interval.value)
  if (interval.unit === "days")
    return n > 1 ? tr("Tous les {0} jours", n) : tr("Tous les jours")
  const unit = interval.unit === "hours" ? "heures" : "minutes"
  return n > 1 ? tr("Toutes les {0} {1}", n, unit) : tr("Toutes les {0}", unit)
}

function cronRunLabel(kind: CronJobInfo["runKind"], tr = sourceText): string {
  if (kind === "script") return "script"
  if (kind === "both") return tr("script puis instruction")
  if (kind === "auto") return tr("script, agent si sollicité")
  return tr.fr ? "instruction" : "prompt"
}

function cronModelValue(job: {
  providerId: string | null
  modelId: string | null
}): string {
  return job.providerId && job.modelId ? `${job.providerId}/${job.modelId}` : ""
}

function cronModelLabel(job: CronJobInfo, models: Model[], tr = sourceText): string {
  if (!job.providerId || !job.modelId) return tr("modèle par défaut")
  const match = models.find(
    (item) =>
      item.providerID === job.providerId && item.modelID === job.modelId,
  )
  return match?.name ?? `${job.providerId}/${job.modelId}`
}

/**
 * Plugin publish guards: one auto-created job per published plugin, named
 * `plugin:<id>:guard` — the same name contract the control plane keys on
 * (`GUARD_JOB_RE` in apps/control/src/cron.ts). Machine jobs, not the
 * user's own automations.
 */
export function isGuardJob(job: Pick<CronJobInfo, "name">): boolean {
  return /^plugin:.+:guard$/.test(job.name)
}

type GuardActiveIssue = {
  id: string
  kind: string
  title: string
  hits: number
  note: string | null
  threadId: string | null
  threadDeleted: boolean
  mode: "fix" | "plan" | null
}

function GuardActiveIssues({
  pluginId,
  onOpenThread,
}: {
  pluginId: string
  onOpenThread?: (id: string) => void
}) {
  const { tr } = useDashboardText()
  const [issues, setIssues] = useState<GuardActiveIssue[] | null>(null)
  const [loadError, setLoadError] = useState("")
  const [reloadSeq, setReloadSeq] = useState(0)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState("")
  const { subscribe } = useEventStream(true)

  useEffect(() => {
    return subscribe(({ type }) => {
      if (type === "cron.changed") setReloadSeq((n) => n + 1)
    })
  }, [subscribe])

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadSeq triggers manual/SSE refreshes
  useEffect(() => {
    let live = true
    setLoadError("")
    api<{ issues: GuardActiveIssue[] }>(
      `/api/plugins/${encodeURIComponent(pluginId)}/guard/active`,
    )
      .then((res) => {
        if (live) setIssues(Array.isArray(res?.issues) ? res.issues : [])
      })
      .catch((e: unknown) => {
        if (live) {
          setIssues([])
          setLoadError(
            e instanceof Error && e.message
              ? e.message
              : tr("Impossible de charger les signalements en cours."),
          )
        }
      })
    return () => {
      live = false
    }
  }, [pluginId, reloadSeq])

  async function act(
    issueId: string,
    action: "reopen" | "resolve" | "wontfix",
  ) {
    if (busyId) return
    setBusyId(issueId)
    setError("")
    try {
      await api(
        `/api/plugins/${encodeURIComponent(pluginId)}/guard/issues/${encodeURIComponent(issueId)}`,
        {
          method: "POST",
          body: JSON.stringify({ action }),
        },
      )
      setIssues((prev) => (prev ?? []).filter((item) => item.id !== issueId))
    } catch (e) {
      setError(e instanceof Error ? e.message : tr("Action impossible"))
    } finally {
      setBusyId(null)
    }
  }

  if (issues === null && !loadError) {
    return (
      <div className="ob-guard-active" data-ob-ui-protected="true">
        <Typography variant="caption" color="textSecondary">
          {tr("Chargement des signalements en cours…")}
        </Typography>
      </div>
    )
  }
  if (loadError) {
    return (
      <div className="ob-guard-active" data-ob-ui-protected="true">
        <Typography variant="caption" color="error">
          {loadError}
        </Typography>
        <div className="ob-guard-active-actions">
          <Button
            size="small"
            variant="text"
            onClick={() => setReloadSeq((n) => n + 1)}
          >
            {tr("Réessayer")}
          </Button>
        </div>
      </div>
    )
  }
  if (!issues || issues.length === 0) return null
  const anyBusy = busyId !== null
  return (
    <div className="ob-guard-active" data-ob-ui-protected="true">
      <Typography variant="caption" color="textSecondary">
        {tr("Signalements en cours (")}{issues.length})
      </Typography>
      {error ? (
        <Typography variant="caption" color="error">
          {error}
        </Typography>
      ) : null}
      {issues.map((item) => (
        <div key={item.id} className="ob-guard-active-row">
          <Typography variant="body2">
            <strong>{item.title}</strong> · {item.kind} · {item.hits}×
            {item.threadDeleted ? tr(" · fil supprimé") : ""}
          </Typography>
          <div className="ob-guard-active-actions">
            {item.threadId && onOpenThread ? (
              <Button
                size="small"
                variant="text"
                disabled={anyBusy}
                onClick={() => onOpenThread(item.threadId!)}
              >
                {tr("Ouvrir le fil")}
              </Button>
            ) : null}
            <Button
              size="small"
              variant="outlined"
              disabled={anyBusy}
              onClick={(e) => {
                if (!e.isTrusted) return
                void act(item.id, "reopen")
              }}
            >
              {tr("Rouvrir")}
            </Button>
            <Button
              size="small"
              variant="outlined"
              disabled={anyBusy}
              onClick={(e) => {
                if (!e.isTrusted) return
                void act(item.id, "resolve")
              }}
            >
              {tr("Marquer résolu")}
            </Button>
            <Button
              size="small"
              variant="text"
              color="error"
              disabled={anyBusy}
              onClick={(e) => {
                if (!e.isTrusted) return
                void act(item.id, "wontfix")
              }}
            >
              {tr("Ne pas corriger")}
            </Button>
          </div>
        </div>
      ))}
    </div>
  )
}

/**
 * Split the list into the user's automations and the plugin guards, each
 * side keeping its loaded order. The guards render together under one
 * « Garde des plugins » collapsible (the shared guard thread's title)
 * instead of one card per published plugin in the main list.
 */
export function partitionGuardJobs(jobs: CronJobInfo[]): {
  regular: CronJobInfo[]
  guards: CronJobInfo[]
} {
  const regular: CronJobInfo[] = []
  const guards: CronJobInfo[] = []
  for (const job of jobs) (isGuardJob(job) ? guards : regular).push(job)
  return { regular, guards }
}

function cronDisplayName(job: CronJobInfo): string {
  if (isGuardJob(job))
    // Stripping the plugin prefix leaves every guard titled "guard";
    // inside the guards section the plugin is the identity that matters.
    return (
      job.plugin?.name ?? job.name.slice("plugin:".length, -":guard".length)
    )
  return job.plugin ? job.name.replace(/^plugin:[^:]+:/, "") : job.name
}

/**
 * Search-field filter over the loaded jobs: displayed name, instruction,
 * script, cron expression and owning plugin. Accents and case are
 * ignored like the global search; a blank query keeps the full list.
 */
export function filterCronJobs(
  jobs: CronJobInfo[],
  query: string,
): CronJobInfo[] {
  const q = normalizeSearchText(query.trim())
  if (!q) return jobs
  return jobs.filter((job) =>
    [
      cronDisplayName(job),
      job.name,
      job.message,
      job.script ?? "",
      job.cronExpr ?? "",
      job.plugin?.name ?? "",
      job.plugin?.id ?? "",
    ].some((text) => normalizeSearchText(text).includes(q)),
  )
}

/**
 * Human schedule summary. The engine runs cron in UTC and intervals as
 * durations — the label says exactly that, with the zone named for dates.
 */
function jobScheduleSummary(job: CronJobInfo, tr = sourceText): string {
  const preset = job.kind === "cron" && parsePreset(job.cronExpr ?? "")
  if (!preset) return cronScheduleLabel(job, tr)
  const days = !tr.fr ? ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] : ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"]
  const frequency = {
    daily: tr("Tous les jours"),
    weekdays: tr("Du lundi au vendredi"),
    weekly: `${tr.fr ? "Chaque" : "Every"} ${days[preset.weekday]}`,
    monthly: tr("Le {0} du mois", preset.monthDay),
  }[preset.kind]
  return `${frequency} ${tr.fr ? "à" : "at"} ${preset.time} UTC`
}

export function cronScheduleLabel(job: CronJobInfo, tr = sourceText): string {
  if (job.kind === "cron")
    return tr("Expression cron (UTC) : {0}", job.cronExpr ?? "")
  if (job.kind === "every") return intervalLabel(job.everySeconds ?? 0, tr)
  return tr("Une seule fois, le {0}", formatFrWhen(job.atMs, tr))
}

/** Full, accessible date for the summary line. */
function formatFrFull(ts: number | null, tr = sourceText): string {
  if (!ts) return "—"
  return formatFrWhen(ts, tr)
}

export function CronView({
  me,
  onOpenThread,
}: {
  me: Me
  /** Opens the job's delivery thread (where its results are published). */
  onOpenThread?: (sessionId: string) => void
}) {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const mobile = useMobile()
  const { subscribe } = useEventStream(true)
  const [jobs, setJobs] = useState<CronJobInfo[]>([])
  const questions = useQuestions()
  const [jobQuery, setJobQuery] = useState("")
  // Deferred like the threads filter: typing stays live, the list
  // recomputes off the critical path.
  const deferredJobQuery = useDeferredValue(jobQuery)
  const [notices, setNotices] = useState<CronNotice[]>([])
  const [status, setStatus] = useState<Status>("all")
  const [order, setOrder] = useState("default")
  const unread = useMemo(
    () => new Set(notices.filter((n) => n.viewedAt == null).map((n) => n.jobId)),
    [notices],
  )
  const [category, setCategory] = useState<"all" | "regular" | "guards" | "taught">("all")
  const searchResults = useMemo(
    () => filterCronJobs(jobs, deferredJobQuery),
    [jobs, deferredJobQuery],
  )
  const categories = useMemo(
    () => ({
      all: searchResults,
      taught: searchResults.filter((job) => taughtMode(job.message)),
      ...partitionGuardJobs(searchResults),
    }),
    [searchResults],
  )
  const matchedJobs = categories[category]
  const groups = useMemo(
    () => ({
      all: matchedJobs,
      active: matchedJobs.filter((j) => j.enabled),
      paused: matchedJobs.filter((j) => !j.enabled),
      failed: matchedJobs.filter((j) => j.lastError),
      unread: matchedJobs.filter((j) => unread.has(j.id)),
    }),
    [matchedJobs, unread],
  )
  const shownJobs = useMemo(() => {
    const rows = groups[status].slice()
    const next = (job: CronJobInfo) =>
      job.enabled && job.nextRunAt != null
        ? job.nextRunAt
        : Number.MAX_SAFE_INTEGER
    if (order === "next") rows.sort((a, b) => next(a) - next(b))
    if (order === "last")
      rows.sort((a, b) => (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0))
    if (order === "name")
      rows.sort((a, b) =>
        cronDisplayName(a).localeCompare(cronDisplayName(b), tr.locale, {
          numeric: true,
        }),
      )
    return rows
  }, [tr, groups, status, order])
  const searchingJobs =
    deferredJobQuery.trim() !== "" || status !== "all" || category !== "all"
  const historyRows = useMemo(
    () => recentCronResults(notices, searchingJobs ? shownJobs : undefined, status === "unread"),
    [notices, searchingJobs, shownJobs, status],
  )
  // Plugin guards (one machine job per published plugin) leave the main
  // list for a single collapsible after the user's own automations.
  const { regular: regularJobs, guards: guardJobs } = useMemo(
    () => partitionGuardJobs(shownJobs),
    [shownJobs],
  )
  // Collapsed by default so real automations come first; the user's
  // choice persists like the dashboard's other collapsibles.
  const [guardsOpen, setGuardsOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(GUARDS_OPEN_KEY) === "1"
    } catch {
      return false
    }
  })
  const guardsRegionId = useId()
  const [hideMatches, setHideMatches] = useState(false)
  const expanded = searchingJobs ? !hideMatches : guardsOpen

  function toggleGuards() {
    if (searchingJobs) {
      setHideMatches(!hideMatches)
      return
    }
    setGuardsOpen((open) => {
      try {
        localStorage.setItem(GUARDS_OPEN_KEY, open ? "0" : "1")
      } catch {
        // storage denied (sandboxed frame): the choice just does not persist
      }
      return !open
    })
  }

  const [feedback, setFeedback] = useState("")
  const [loading, setLoading] = useState(true)
  const jobsRequest = useRef(0)
  const noticesRequest = useRef(0)
  const [loadError, setLoadError] = useState("")
  const [noticesError, setNoticesError] = useState("")
  const pending = useRef(new Map<string, "run" | "toggle" | "delete" | "save">())
  const [busyJobs, setBusyJobs] = useState(() => new Map(pending.current))
  function beginJob(id: string, action: "run" | "toggle" | "delete" | "save") {
    if (pending.current.has(id)) return false
    pending.current.set(id, action)
    setBusyJobs(new Map(pending.current))
    return true
  }
  function endJob(id: string) {
    pending.current.delete(id)
    setBusyJobs(new Map(pending.current))
  }
  const [addOpen, setAddOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<CronJobInfo | null>(null)
  const deleting = !!deleteTarget && busyJobs.has(deleteTarget.id)
  const [deleteError, setDeleteError] = useState("")
  const addTitleId = useId()
  const deleteTitleId = useId()
  const [name, setName] = useState("")
  const [message, setMessage] = useState("")
  const [kind, setKind] = useState<ScheduleKind>("interval")
  const [everyValue, setEveryValue] = useState("1")
  const [everyUnit, setEveryUnit] = useState<IntervalUnit>("hours")
  const everySeconds = everySecondsFrom(everyValue, everyUnit)
  const [expr, setExpr] = useState("0 9 * * *")
  const [at, setAt] = useState("")
  const [model, setModel] = useState("")
  const [persona, setPersona] = useState("assistant")
  const [runKind, setRunKind] = useState<"prompt" | "script" | "both" | "auto">(
    "prompt",
  )
  const [script, setScript] = useState("")
  const { mode } = useThemeMode()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [formError, setFormError] = useState("")
  const [editId, setEditId] = useState<string | null>(null)
  const scheduleTarget = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const target = scheduleTarget.current
    if (!target || !addOpen || editId || saving) return
    function useWeeklyExample() {
      setKind('cron')
      setExpr('0 9 * * 1')
    }
    target.addEventListener('ob-tour-weekly-draft', useWeeklyExample)
    return () => target.removeEventListener('ob-tour-weekly-draft', useWeeklyExample)
  }, [addOpen, editId, saving])
  const lessonPrefix =
    jobs
      .find((j) => j.id === editId)
      ?.message?.match(teachPrefix)?.[0] ?? ""
  /** The job as it opened: closing asks before dropping real edits. */
  const [pristine, setPristine] = useState<Record<string, unknown> | null>(null)
  const [result, setResult] = useState<CronNotice | null>(null)
  const [error, setError] = useState("")
  const modelCatalog = useEditorCatalog(
    addOpen && runKind !== "script" ? (editId ?? "new") : null,
    readModels,
  )
  const models = modelCatalog.data ?? []
  const [personas, setPersonas] = useState<PersonaInfo[]>([])
  // The editor is a URL screen (?job=<id>|new): opening pushes, Back
  // closes it through the same discard confirm as Escape/Cancel.
  const paneNav = usePaneNav()
  const { pushSearch, backOr } = paneNav
  const locationSearch = paneNav.search
  const jobParam = jobIdFromSearch(locationSearch)
  const jobsLoadedRef = useRef(false)
  /** Param value the open form belongs to ("" = closed). */
  const formJobRef = useRef("")
  const addOpenRef = useRef(addOpen)
  addOpenRef.current = addOpen

  // All overlapping callers wait for the winning snapshot before unlocking.
  const refreshDone = useRef<ReturnType<typeof Promise.withResolvers<void>> | null>(null)
  const loadJobs = useCallback(() => {
    refreshDone.current ??= Promise.withResolvers<void>()
    const done = refreshDone.current
    const request = ++jobsRequest.current
    setLoading(true)
    void api<unknown>("/api/cron", { cache: "no-store" }).then((body) => {
      // A 200 with a wrong shape is a contract error with Retry — never a
      // silent "no automations".
      if (request !== jobsRequest.current) return
      setJobs(parseJobs(body) as CronJobInfo[])
      jobsLoadedRef.current = true
      setLoadError("")
    }).catch((caught) => {
      if (request !== jobsRequest.current) return
      // A failed load keeps the last good list and says so — never a fake
      // "no automations".
      setLoadError(
        caught instanceof Error
          ? describeCronError(caught.message, liveText.current.tr.fr ? "fr" : "en").message
          : liveText.current.tr("chargement impossible"),
      )
    }).finally(() => {
      if (request !== jobsRequest.current) return
      setLoading(false)
      refreshDone.current = null
      done.resolve()
    })
    return done.promise
  }, [liveText])

  const loadNotices = useCallback(async () => {
    const request = ++noticesRequest.current
    try {
      const body = await api<unknown>("/api/cron/notices", { cache: "no-store" })
      if (request !== noticesRequest.current) return
      if (!Array.isArray(body)) throw new Error(liveText.current.tr("unexpected response shape"))
      setNotices(body.filter((item) => item?.summary?.trim()))
      setNoticesError("")
    } catch (caught) {
      if (request !== noticesRequest.current) return
      setNoticesError(
        caught instanceof Error ? caught.message : liveText.current.tr("chargement impossible"),
      )
    }
  }, [liveText])

  const scheduleJobs = useDebounced(() => void loadJobs(), 300)
  const scheduleNotices = useDebounced(() => void loadNotices(), 300)

  useEffect(() => {
    void loadJobs()
    void loadNotices()
    void api<{ personas?: PersonaInfo[] }>("/api/personas")
      .then((body) => setPersonas(body.personas ?? []))
      .catch(() => {})
  }, [loadJobs, loadNotices])

  // The editor follows ?job= both ways: a deep link (dashboard alert),
  // a reload or Forward opens that job's editor once the list arrives;
  // Back removes the param and closes through the discard confirm. A
  // job that vanished resolves to the list — the param is stripped.
  // openForm/requestCloseForm read and write state only; re-running per
  // render is a no-op.
  // biome-ignore lint/correctness/useExhaustiveDependencies: param-driven effect; the form helpers are render-fresh closures over refs, state setters and the identity-stable pane nav
  useEffect(() => {
    if (jobParam === formJobRef.current) return
    if (saving && formJobRef.current) {
      pushSearch({ [PARAM_JOB]: formJobRef.current })
      return
    }
    if (!jobParam) {
      if (addOpenRef.current) requestCloseForm(true)
      return
    }
    if (jobParam === "new" && !jobs.some((item) => item.id === "new")) {
      openForm(undefined, { push: false })
      return
    }
    const job = jobs.find((item) => item.id === jobParam)
    if (job) {
      openForm(job, { push: false })
      return
    }
    if (jobsLoadedRef.current)
      pushSearch({ [PARAM_JOB]: null }, { replace: true })
  }, [jobParam, jobs])

  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "cron.changed") scheduleJobs()
      if (event.type === "cron.notices") scheduleNotices()
    })
  }, [subscribe, scheduleJobs, scheduleNotices])

  function personaName(id: string | undefined): string {
    if (!id || id === "assistant") return "Assistant"
    return personas.find((item) => item.id === id)?.name ?? id
  }

  function cronFormState(job?: CronJobInfo): Record<string, unknown> {
    const interval = job?.kind === "every"
      ? intervalFromSeconds(job.everySeconds) ?? { value: "", unit: "seconds" }
      : { value: "1", unit: "hours" }
    return {
      name: job?.name ?? "",
      message:
        job?.message?.replace(teachPrefix, "") ?? "",
      kind: job
        ? job.kind === "at"
          ? ("once" as ScheduleKind)
          : job.kind === "cron"
            ? ("cron" as ScheduleKind)
            : ("interval" as ScheduleKind)
        : ("interval" as ScheduleKind),
      everyValue: interval.value,
      everyUnit: interval.unit,
      expr: job?.cronExpr ?? "0 9 * * *",
      // A one-shot job opens with its real instant, rendered in the viewer's
      // zone — never toISOString().slice(0,16), which relabels UTC as local
      // and silently moves the run.
      at: job?.atMs ? atMsToLocalInput(job.atMs) : "",
      model: job ? cronModelValue(job) : "",
      persona: job?.personaId || "assistant",
      runKind: job?.runKind ?? "prompt",
      script: job?.script ?? "",
    }
  }

  function openForm(job?: CronJobInfo, opts?: { push?: boolean }) {
    const next = cronFormState(job)
    setEditId(job?.id ?? null)
    setName(next.name as string)
    setMessage(next.message as string)
    setKind(next.kind as ScheduleKind)
    setEveryValue(next.everyValue as string)
    setEveryUnit(next.everyUnit as IntervalUnit)
    setExpr(next.expr as string)
    setAt(next.at as string)
    setModel(next.model as string)
    setPersona(next.persona as string)
    setRunKind(next.runKind as "prompt" | "script" | "both" | "auto")
    setScript(next.script as string)
    setAdvancedOpen((job?.runKind ?? "prompt") !== "prompt")
    setFormError("")
    setPristine(next)
    setAddOpen(true)
    formJobRef.current = job?.id ?? "new"
    if (opts?.push !== false) pushSearch({ [PARAM_JOB]: job?.id ?? "new" })
  }

  /** Close + leave the ?job= entry (Back to the list entry). */
  function closeForm() {
    formJobRef.current = ""
    setAddOpen(false)
    backOr(
      paneNav.pathname + patchSearch(paneNav.search, { [PARAM_JOB]: null }),
    )
  }

  /**
   * Escape, backdrop, Cancel and Back share this: real edits ask first.
   * From a pop the entry is already left — a refused discard re-pushes
   * the editor's entry so the form (and its edits) stay exactly put.
   */
  function requestCloseForm(fromPop = false) {
    const restore = () => {
      if (fromPop && formJobRef.current)
        pushSearch({ [PARAM_JOB]: formJobRef.current })
    }
    if (saving) {
      restore()
      return
    }
    const current: Record<string, unknown> = {
      name,
      message,
      kind,
      everyValue,
      everyUnit,
      expr,
      at,
      model,
      persona,
      runKind,
      script,
    }
    if (snapshotDirty(pristine, current) && !confirmDiscard()) {
      restore()
      return
    }
    setPristine(null)
    if (fromPop) {
      formJobRef.current = ""
      setAddOpen(false)
    } else {
      closeForm()
    }
  }

  function openNotice(notice: CronNotice) {
    setResult(notice)
    if (notice.viewedAt != null) return
    void api("/api/cron/notices/view", {
      method: "POST",
      body: JSON.stringify({ id: notice.id }),
    }).then(loadNotices, loadNotices)
  }

  function openJobResult(job: CronJobInfo) {
    const notice =
      notices.find((item) => item.jobId === job.id && !item.viewedAt) ??
      notices.find((item) => item.jobId === job.id)
    if (notice) openNotice(notice)
  }

  /**
   * The thread this job publishes its results into (`job.sessionId`, set
   * when the delivery thread is created on the first run). Guard jobs
   * share one delivery thread, so several jobs can name the same id.
   */
  function openJobThread(job: CronJobInfo) {
    if (job.sessionId) onOpenThread?.(job.sessionId)
  }

  // The collapsed guards header carries the signals its hidden cards
  // would show: an unviewed guard result or a failed guard is never
  // discoverable only after expanding.
  const guardsHaveResult = guardJobs.some((job) =>
    notices.some((notice) => notice.jobId === job.id && !notice.viewedAt),
  )
  const guardsHaveError = guardJobs.some((job) => job.lastError)

  /** Honest one-line summary of what will be saved. */
  const scheduleSummary = useMemo(() => {
    if (kind === "once") {
      if (!at) return tr("Choisissez une date et une heure.")
      const ts = localInputToMs(at)
      if (ts == null) return tr("Date invalide.")
      if (ts <= Date.now()) return tr("La date choisie est dans le passé.")
      return tr("Une seule exécution, le {0} ({1}).", formatFrFull(ts, tr), localZone)
    }
    if (kind === "interval") {
      if (!everySeconds) return tr("Intervalle invalide — saisissez un nombre entier pour une durée de 1 minute à 1 an.")
      return tr("{0} — l’intervalle est une durée; il ne suit pas une heure fixe locale.", intervalLabel(everySeconds, tr))
    }
    if (cronError(expr)) return ""
    return tr("Horaire en UTC · Fuseau local : {0}.", localZone)
  }, [tr, kind, at, everySeconds, expr])

  /**
   * True when every schedule field still holds exactly what the form opened
   * with. An unchanged schedule is OMITTED from the PATCH — the server
   * keeps the stored instant to the millisecond, so renaming or rewriting
   * the instruction never shifts, truncates or DST-slides the run time.
   */
  function scheduleUnchanged(): boolean {
    if (!pristine || pristine.kind !== kind) return false
    if (kind === "once") return pristine.at === at
    if (kind === "cron") return pristine.expr === expr
    return everySeconds === everySecondsFrom(
      pristine.everyValue as string, pristine.everyUnit as IntervalUnit,
    )
  }

  const canSave = !saving && !(editId && busyJobs.has(editId)) && Boolean(name.trim()) &&
    (runKind === "script" || Boolean(message.trim())) &&
    (runKind === "prompt" || Boolean(script.trim())) &&
    (kind !== "interval" || everySeconds !== null) &&
    (kind !== "cron" || !cronError(expr))

  async function saveJob() {
    if (!canSave) return
    setFormError("")
    const split = model.indexOf("/")
    const providerID = split > 0 ? model.slice(0, split) : null
    const modelID = split > 0 ? model.slice(split + 1) : null

    // Schedule validation happens near the field, before the request.
    let schedule: Record<string, unknown>
    if (editId && scheduleUnchanged()) schedule = {}
    else if (kind === "once") {
      const ts = localInputToMs(at)
      if (!at || ts == null || atMsToLocalInput(ts) !== at) {
        setFormError(tr("Choisissez une date et une heure valides."))
        return
      }
      if (ts <= Date.now()) {
        setFormError(tr("La date choisie est dans le passé."))
        return
      }
      schedule = { kind: "at", atMs: ts }
    } else if (kind === "interval") {
      if (everySeconds == null) return
      schedule = { kind: "every", everySeconds }
    } else {
      schedule = { kind: "cron", cronExpr: expr.trim() }
    }

    const fields = {
      name: name.trim(),
      message: lessonPrefix + message.trim(),
      script: script.trim() || null,
      runKind,
      providerID,
      modelID,
      personaId: persona || "assistant",
    }
    if (editId && !beginJob(editId, "save")) return
    setSaving(true)
    try {
      if (editId) {
        // The PATCH contract is present-set/omitted-keep for the schedule:
        // an untouched schedule is simply not sent, so a name or
        // instruction edit re-sends no date at all. A real schedule change
        // goes through with the same contract as before.
        await api(`/api/cron/${editId}`, {
          method: "PATCH",
          body: JSON.stringify({ ...fields, ...schedule }),
        })
      } else {
        await api("/api/cron", {
          method: "POST",
          body: JSON.stringify({ ...fields, ...schedule }),
        })
        window.dispatchEvent(new CustomEvent('ob-tour-job-created',{detail:scheduleTarget.current?.closest('[role=dialog]')}))
      }
      setFeedback(
        tr.fr ? `« ${name.trim()} » : automatisation ${editId ? "mise à jour" : "créée"}.` : `“${name.trim()}”: automation ${editId ? "updated" : "created"}.`,
      )
      setPristine(null)
      closeForm()
      const refresh = loadJobs()
      if (editId) void refresh.then(() => endJob(editId))
    } catch (caught) {
      if (editId) endJob(editId)
      setFormError(
        caught instanceof Error
          ? describeCronError(caught.message, tr.fr ? "fr" : "en").message
          : editId
            ? tr("échec de la modification")
            : tr("échec de la création"),
      )
    } finally {
      setSaving(false)
    }
  }

  async function toggleJob(job: CronJobInfo) {
    if (!beginJob(job.id, "toggle")) return
    setError("")
    setFeedback("")
    try {
      await api(`/api/cron/${job.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !job.enabled }),
      })
      setFeedback(
        tr("« {0} » : {1} enregistrée.", cronDisplayName(job), job.enabled ? (tr.fr ? "mise en pause" : "pause") : (tr.fr ? "réactivation" : "resume")),
      )
      await loadJobs()
    } catch (caught) {
      setError(
        `« ${cronDisplayName(job)} » : ${caught instanceof Error ? describeCronError(caught.message, tr.fr ? "fr" : "en").message : tr("échec")}`,
      )
    } finally {
      endJob(job.id)
    }
  }

  async function runJob(job: CronJobInfo) {
    if (!beginJob(job.id, "run")) return
    setFeedback("")
    setError("")
    try {
      const response = await api<{ ok: boolean }>(`/api/cron/${job.id}/run`, {
        method: "POST",
      })
      if (!response?.ok) throw new Error(tr("Réponse inattendue du serveur."))
      setFeedback(tr("« {0} » : demande d’exécution acceptée.", cronDisplayName(job)))
    } catch (caught) {
      const detail =
        caught instanceof Error
          ? describeCronError(caught.message, tr.fr ? "fr" : "en").message
          : tr("Exécution non confirmée. Vérifiez les résultats avant de relancer.")
      setError(`« ${cronDisplayName(job)} » : ${detail}`)
    } finally {
      await Promise.all([loadJobs(), loadNotices()])
      endJob(job.id)
    }
  }

  async function removeJob() {
    const target = deleteTarget
    if (!target || !beginJob(target.id, "delete")) return
    setDeleteError("")
    setFeedback("")
    try {
      await api(`/api/cron/${target.id}`, { method: "DELETE" })
      setDeleteTarget(null)
      setFeedback(tr("« {0} » supprimée.", cronDisplayName(target)))
      await Promise.all([loadJobs(), loadNotices()])
    } catch (caught) {
      setDeleteError(
        caught instanceof Error
          ? describeCronError(caught.message, tr.fr ? "fr" : "en").message
          : tr("échec"),
      )
    } finally {
      endJob(target.id)
    }
  }

  /** One automation card — shared by the main list and the guards section. */
  function renderJobCard(job: CronJobInfo) {
    const busy = busyJobs.has(job.id)
    const mode = taughtMode(job.message)
    return (
      <Paper
        key={job.id}
        className="automation-card"
        variant="outlined"
        sx={{ p: 1.5 }}
      >
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography
            variant="subtitle2"
            sx={{
              flex: 1,
              minWidth: 0,
              overflowWrap: "anywhere",
            }}
          >
            {cronDisplayName(job)}
          </Typography>
          <span className="automation-state" data-active={job.enabled}>
            {job.enabled ? "Active" : tr("En pause")}
          </span>
          {busy ? (
            <CircularProgress size={1.2} />
          ) : (
            <Switch
              size="small"
              checked={job.enabled}
              aria-label={
                job.enabled
                  ? tr("Mettre en pause {0}", job.name)
                  : tr("Réactiver {0}", job.name)
              }
              onChange={() => void toggleJob(job)}
            />
          )}
        </Stack>
        <Stack
          direction="row"
          spacing={0.75}
          alignItems="center"
          sx={{ mt: 0.75, flexWrap: "wrap", rowGap: 0.75 }}
        >
          {job.plugin ? (
            <PluginBadge plugin={job.plugin} maxWidth={120} />
          ) : null}
          {unread.has(job.id) ? (
            <Chip size="small" color="primary">
              {tr("nouveau résultat")}
            </Chip>
          ) : null}
          <Chip size="small" variant="outlined">
            <span title={cronScheduleLabel(job, tr)}>{jobScheduleSummary(job, tr)}</span>
          </Chip>
          <Chip size="small" variant="outlined">
            {mode === "supervised"
              ? tr("Apprise · Avec approbation")
              : mode === "autonomous"
                ? tr("Apprise · Autonome")
                : cronRunLabel(job.runKind, tr)}
          </Chip>
        </Stack>
        <Typography
          variant="body2"
          color="textSecondary"
          sx={{
            mt: 0.5,
            overflow: "hidden",
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
          }}
        >
          {job.runKind === "script" || job.runKind === "auto"
            ? job.script
            : job.message?.replace(teachPrefix, "")}
        </Typography>
        <Typography
          variant="caption"
          color="textSecondary"
          sx={{ mt: 1, display: "block" }}
        >
          {job.enabled && job.nextRunAt
            ? tr("Prochaine exécution : {0}", formatFrWhen(job.nextRunAt, tr))
            : tr("Aucune exécution planifiée")}
          {job.runKind !== "script" &&
            ` · ${cronModelLabel(job, models, tr)} · ${personaName(job.personaId ?? undefined)}`}
          {tr(" · {0} exécution{1}", job.runCount, job.runCount === 1 ? "" : "s")}
        </Typography>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{
            mt: 1,
            flexWrap: "wrap",
            rowGap: 1,
          }}
        >
          <Chip
            size="small"
            variant="outlined"
            color={
              job.lastError ? "error" : job.lastRunAt ? "success" : undefined
            }
          >
            {job.lastError
              ? tr("échec")
              : job.lastRunAt
                ? tr("exécutée {0}", formatFrAgo(job.lastRunAt, undefined, tr))
                : tr("jamais exécutée")}
          </Chip>
          <Box sx={{ flex: 1 }} />
          <Button
            size="small"
            variant="text"
            startIcon={<EditIcon />}
            disabled={busy}
            onClick={() => openForm(job)}
          >
            {tr("Modifier")}
          </Button>
          <Tip title={tr("Exécute une fois maintenant; l’horaire habituel reste inchangé.")}>
            <Button
              size="small"
              variant="text"
              startIcon={<PlayArrowIcon />}
              disabled={busy}
              onClick={() => void runJob(job)}
            >
              {busyJobs.get(job.id) === "run" ? tr("Exécution…") : tr("Exécuter maintenant")}
            </Button>
          </Tip>
          {notices.some((notice) => notice.jobId === job.id) ? (
            <Button
              size="small"
              variant="text"
              startIcon={<ChatIcon />}
              disabled={busy}
              onClick={() => openJobResult(job)}
            >
              {tr("Résultat")}
            </Button>
          ) : null}
          {job.sessionId && onOpenThread ? (
            <Button
              size="small"
              variant="text"
              disabled={busy}
              onClick={() => openJobThread(job)}
            >
              {tr("Ouvrir le fil")}
            </Button>
          ) : null}
          <IconButton
            size="small"
            aria-label={tr("Supprimer {0}", job.name)}
            disabled={busy}
            onClick={() => {
              setDeleteError("")
              setDeleteTarget(job)
            }}
          >
            <DeleteIcon width={18} height={18} />
          </IconButton>
        </Stack>
        {job.lastError ? (() => {
          const summary = describeCronError(job.lastError, tr.fr ? "fr" : "en")
          return (
            <div className="automation-error">
              <Typography
                variant="caption"
                color="error"
                sx={{ display: "block" }}
              >
                {summary.message}
              </Typography>
              {summary.technical ? (
                <details className="automation-error-details">
                  <summary>
                    <ChevronRightIcon
                      className="ob-teach-help-chevron"
                      width={14}
                      height={14}
                      aria-hidden="true"
                    />
                    <span>{tr("Détails techniques")}</span>
                  </summary>
                  <code>{summary.technical}</code>
                </details>
              ) : null}
            </div>
          )
        })() : null}
        {isGuardJob(job) ? (
          <GuardActiveIssues
            pluginId={job.name.slice("plugin:".length, -":guard".length)}
            onOpenThread={onOpenThread}
          />
        ) : null}
      </Paper>
    )
  }

  return (
    <>
      <Stack spacing={1.5} className="automation-page">
        {!loading && !loadError && <SelectedDestination page="automations" id={addOpen ? editId : null} />}
        {feedback && <output>{feedback}</output>}
        {error && !deleteTarget ? (
          <Alert severity="error" onClose={() => setError("")}>
            {error}
          </Alert>
        ) : null}
        {loadError ? (
          <Alert severity="error">
            <Typography variant="body2">
              {tr("Impossible de charger les automatisations : ")}{loadError}
            </Typography>
            <Button size="small" onClick={() => void loadJobs()}>
              {tr("Réessayer")}
            </Button>
          </Alert>
        ) : null}
        <TeachLauncher
          me={me}
          onScheduled={() => {
            setJobQuery("")
            setStatus("all")
            setCategory("taught")
            setHideMatches(false)
            setFeedback(tr("Automatisation apprise et planifiée."))
            void loadJobs()
          }}
        >
          {({ trigger, panel }) => (
            <div className="automation-header">
              <div className="automation-tools" {...tourTarget('job.list')}>
                <span>{tr("Heure locale : ")}{localZone}{tr(" · Expressions cron en UTC")}</span>
                <div className="automation-actions">
                  <Button
                    size="small"
                    variant="contained"
                    startIcon={<AddIcon />}
                    {...tourTarget('job.new')}
                    onClick={() => openForm()}
                  >
                    {tr("Nouvelle automatisation")}
                  </Button>
                  {trigger}
                  <Tip title={tr("Recharger les automatisations")}>
                    <IconButton
                      size="small"
                      aria-label={tr("Recharger les automatisations")}
                      disabled={loading}
                      onClick={() => {
                        void loadJobs()
                        void loadNotices()
                      }}
                    >
                      <RefreshIcon />
                    </IconButton>
                  </Tip>
                </div>
              </div>
              {panel}
            </div>
          )}
        </TeachLauncher>
        {jobs.length > 0 ? (
          <>
            <fieldset className="automation-overview" aria-label={tr("Filtrer par état")}>
              {statusKeys.map((key) => (
                <button
                  type="button"
                  className="automation-filter"
                  key={key}
                  data-status={key}
                  aria-pressed={status === key}
                  onClick={() => {
                    setStatus(status === key ? "all" : key)
                    setHideMatches(false)
                  }}
                >
                  {tr.fr ? statuses[key] : ({ all: "All", active: "Active", paused: "Paused", failed: "Failed", unread: "Unread results" })[key]} <b>{groups[key].length}</b>
                </button>
              ))}
            </fieldset>
            <Stack direction="row" spacing={1} alignItems="center">
              {/* Native field like the threads/apps filters: real
                placeholder + aria-label, Escape or ✕ clears. It filters
                the jobs already loaded; it is not a server search. */}
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <div className="ob-filter-field">
                  <SearchIcon width={14} height={14} />
                  <input
                    value={jobQuery}
                    onChange={(event) => {
                      setHideMatches(false)
                      setJobQuery(event.currentTarget.value)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setJobQuery("")
                    }}
                    {...tourTarget('job.search')}
                    placeholder={tr("Filtrer les automatisations")}
                    aria-label={tr("Filtrer les automatisations")}
                    type="search"
                    autoComplete="off"
                  />
                  {jobQuery ? (
                    <button
                      type="button"
                      className="ob-filter-clear"
                      aria-label={tr("Effacer le filtre d’automatisations")}
                      onClick={() => setJobQuery("")}
                    >
                      <CloseIcon width={13} height={13} />
                    </button>
                  ) : null}
                </div>
              </Box>
              <output className="automation-count">
                {shownJobs.length} / {jobs.length}
                <span className="ob-sr-status">{tr(" automatisations affichées")}</span>
              </output>
            </Stack>
            <div className="automation-tools">
              <select
                aria-label={tr("Catégorie d’automatisation")}
                value={category}
                onChange={(event) => {
                  const value = event.currentTarget.value
                  if (
                    value === "all" ||
                    value === "regular" ||
                    value === "taught" ||
                    value === "guards"
                  )
                    setCategory(value)
                  setHideMatches(false)
                }}
              >
                <option value="all">
                  {tr("Toutes les catégories · ")}{categories.all.length}
                </option>
                <option value="regular">
                  {tr("Hors gardes · ")}{categories.regular.length}
                </option>
                <option value="taught">
                  {tr("Automatisations apprises · ")}{categories.taught.length}
                </option>
                <option value="guards">
                  {tr("Garde des plugins · ")}{categories.guards.length}
                </option>
              </select>
              <select
                aria-label={tr("Trier les automatisations")}
                value={order}
                onChange={(event) => setOrder(event.currentTarget.value)}
              >
                <option value="default">{tr("Ordre par défaut")}</option>
                <option value="next">{tr("Prochaine exécution")}</option>
                <option value="last">{tr("Dernière exécution")}</option>
                <option value="name">{tr("Nom A–Z")}</option>
              </select>
            </div>
          </>
        ) : null}
        <Box className="ob-cron-list">
          {questions.pending.length > 0 && (
            <Button variant="outlined" onClick={() => questions.open()}>
              {questionListLabel(questions.pending, tr("En attente de votre réponse"), tr)}{" "}
              ({questions.pending.length})
            </Button>
          )}
          {historyRows.length ? (
            <details className="ob-cron-history">
              <summary>
                {tr("Exécutions récentes · ")}{historyRows.length}{tr(" résultat")}{historyRows.length > 1 ? "s" : ""}
              </summary>
              {historyRows.map((notice) => (
                <button
                  key={notice.id}
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => openNotice(notice)}
                >
                  <span>
                    {notice.viewedAt == null && <b>{tr("Non lu · ")}</b>}
                    {notice.jobName}
                    <small className="automation-preview">{notice.summary.slice(0, 160)}</small>
                  </span>
                  <small>{formatFrFull(notice.createdAt, tr)}</small>
                </button>
              ))}
            </details>
          ) : null}
          {loading && !jobs.length ? (
            <>
              <output className="ob-sr-status">
                {tr("Chargement des automatisations")}
              </output>
              {[1, 2, 3].map((i) => (
                <div key={i} className="ob-skeleton automation-placeholder" />
              ))}
            </>
          ) : jobs.length === 0 && !loadError ? (
            <Stack
              alignItems="center"
              justifyContent="center"
              sx={{ minHeight: 160, textAlign: "center" }}
              spacing={1}
            >
              <ScheduleIcon width={40} height={40} style={{ opacity: 0.5 }} />
              <Typography variant="subtitle1">{tr("Aucune automatisation")}</Typography>
              <Typography variant="body2" color="textSecondary">
                {tr("Créez-en une avec le bouton ci-dessus, ou demandez à l’assistant de programmer une tâche récurrente.")}
              </Typography>
            </Stack>
          ) : jobs.length > 0 && searchingJobs && shownJobs.length === 0 ? (
            <Typography
              variant="body2"
              color="textSecondary"
              sx={{ p: 1.5, textAlign: "center" }}
            >
              {tr("Aucune automatisation ne correspond à ces filtres.")}{" "}
              <Button
                onClick={() => {
                  setJobQuery("")
                  setStatus("all")
                  setCategory("all")
                }}
              >
                {tr("Effacer les filtres")}
              </Button>
            </Typography>
          ) : (
            <>
              {regularJobs.map((job) => renderJobCard(job))}
              {category === "guards" ? (
                guardJobs.map(renderJobCard)
              ) : guardJobs.length > 0 ? (
                <Box
                  role="region"
                  aria-label={tr("Garde des plugins")}
                  id={guardsRegionId}
                >
                  <Stack
                    direction="row"
                    spacing={0.5}
                    alignItems="center"
                    sx={{ minHeight: 40 }}
                  >
                    <Button
                      variant="text"
                      onClick={toggleGuards}
                      aria-expanded={expanded}
                      aria-controls={guardsRegionId}
                      sx={{
                        flex: 1,
                        minWidth: 0,
                        justifyContent: "flex-start",
                        px: 1,
                        py: 0.5,
                        textTransform: "none",
                        textAlign: "left",
                        gap: 0.75,
                        color: "var(--text-secondary)",
                        "@media (pointer: coarse)": { minHeight: 44 },
                      }}
                    >
                      {expanded ? (
                        <ChevronDownIcon width={16} height={16} aria-hidden />
                      ) : (
                        <ChevronRightIcon width={16} height={16} aria-hidden />
                      )}
                      <Typography
                        variant="subtitle2"
                        component="span"
                        sx={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {tr("Garde des plugins")}
                      </Typography>
                      <Chip
                        size="small"
                        variant="outlined"
                        sx={{
                          height: 22,
                          borderRadius: "8px",
                          flexShrink: 0,
                          "& .MUI_Chip_Content": {
                            padding: 0,
                            paddingRight: "8px",
                          },
                        }}
                      >
                        {guardJobs.length}
                      </Chip>
                      {guardsHaveResult ? (
                        <Chip size="small" color="primary">
                          {tr("nouveau résultat")}
                        </Chip>
                      ) : null}
                      {guardsHaveError ? (
                        <Chip size="small" variant="outlined" color="error">
                          {tr("échec")}
                        </Chip>
                      ) : null}
                    </Button>
                  </Stack>
                  {expanded ? (
                    <Stack spacing={1} sx={{ mt: 0.5 }}>
                      {guardJobs.map((job) => renderJobCard(job))}
                    </Stack>
                  ) : null}
                </Box>
              ) : null}
            </>
          )}
        </Box>
        {noticesError ? (
          <Typography variant="caption" color="textSecondary">
            {tr("Résultats indisponibles : ")}{noticesError}
          </Typography>
        ) : null}
      </Stack>

      {addOpen ? (
        <AccessibleDialog
          open
          onClose={() => requestCloseForm()}
          disableBackClose
          suspendEscape={saving}
          aria-labelledby={addTitleId}
        >
          <DialogTitle id={addTitleId}>
            {editId ? tr("Modifier l’automatisation") : tr("Nouvelle automatisation")}
          </DialogTitle>
          <DialogContent>
            <Stack spacing={1.5} sx={{ mt: 1, minWidth: mobile ? 260 : 380 }}>
              <TextField
                label={tr("Nom")}
                disabled={saving}
                value={name}
                autoFocus
                {...tourTarget('job.form')}
                onChange={(event) => setName(event.currentTarget.value)}
              />
              {lessonPrefix && (
                <Typography variant="body2">
                  {lessonPrefix.includes("supervised")
                    ? tr("Approbation requise à chaque exécution")
                    : tr("Exécution autonome")}
                </Typography>
              )}
              {runKind !== "script" ? (
                <TextField
                  label={tr("Que doit faire Open-bot?")}
                  disabled={saving}
                  {...tourTarget('job.message')}
                  value={message}
                  multiline
                  rows={3}
                  onChange={(event) => setMessage(event.currentTarget.value)}
                />
              ) : null}
              <div ref={scheduleTarget} {...tourTarget('job.when')}>
                {mobile ? (
                  <label>
                    {tr("Quand?")}
                    <select
                      name="schedule-kind"
                      disabled={saving}
                      style={{ display: 'block', width: '100%', minHeight: 44, font: 'inherit', color: 'var(--ob-text)', background: 'var(--ob-surface)' }}
                      value={kind}
                      onChange={(event) => setKind(event.currentTarget.value as ScheduleKind)}
                    >
                      <option value="interval">{tr("À intervalle régulier")}</option>
                      <option value="once">{tr("Une seule fois")}</option>
                      <option value="cron">{tr("Calendrier récurrent (UTC)")}</option>
                    </select>
                  </label>
                ) : (
                  <Select
                    name="schedule-kind"
                    disabled={saving}
                    label={tr("Quand?")}
                    value={kind}
                    onSelect={(value) => setKind(value as ScheduleKind)}
                  >
                    <option value="interval">{tr("À intervalle régulier")}</option>
                    <option value="once">{tr("Une seule fois")}</option>
                    <option value="cron">{tr("Calendrier récurrent (UTC)")}</option>
                  </Select>
                )}
              </div>
              {kind === "interval" ? (
                <Stack direction="row" spacing={1}>
                  <TextField
                    {...tourTarget('job.interval')}
                    label={tr("Toutes les")}
                    disabled={saving}
                    aria-invalid={everySeconds == null}
                    value={everyValue}
                    inputMode="numeric"
                    onChange={(event) =>
                      setEveryValue(event.currentTarget.value)
                    }
                    sx={{ flex: 1 }}
                  />
                  <Select
                    name="every-unit"
                    disabled={saving}
                    label={tr("Unité")}
                    value={everyUnit}
                    onSelect={(value) => setEveryUnit(value as IntervalUnit)}
                    sx={{ flex: 1 }}
                  >
                    <option value="seconds">{tr("secondes")}</option>
                    <option value="minutes">minutes</option>
                    <option value="hours">{tr("heures")}</option>
                    <option value="days">{tr("jours")}</option>
                  </Select>
                </Stack>
              ) : kind === "once" ? (
                <TextField
                  {...tourTarget('job.once')}
                  label={tr("Date et heure")}
                  disabled={saving}
                  value={at}
                  type="datetime-local"
                  onChange={(event) => setAt(event.currentTarget.value)}
                  helpText={tr("Fuseau de votre environnement : {0}", localZone ?? "local")}
                />
              ) : (
                <div {...tourTarget('job.cron')} data-weekly-example={expr.trim().replace(/\s+/g,' ')==='0 9 * * 1'}>
                  <RecurrencePicker
                    value={expr}
                    onChange={setExpr}
                    disabled={saving}
                    language={tr.fr ? "fr" : "en"}
                  />
                </div>
              )}
              <Typography variant="caption" color="textSecondary" aria-live="polite">
                {editId &&
                kind === "once" &&
                scheduleUnchanged() &&
                (localInputToMs(at) ?? Infinity) <= Date.now()
                  ? tr("Date passée conservée. Choisissez une nouvelle date pour reprogrammer cette tâche.")
                  : scheduleSummary}
              </Typography>
              <Button
                size="small"
                variant="text"
                startIcon={<SettingsIcon width={16} height={16} />}
                disabled={saving}
                onClick={() => setAdvancedOpen((current) => !current)}
                sx={{ alignSelf: "flex-start" }}
                {...tourTarget('job.advanced')}
                aria-expanded={advancedOpen}
              >
                {advancedOpen
                  ? tr("Masquer les options avancées")
                  : tr("Options avancées")}
              </Button>
              {advancedOpen ? (
                <Stack spacing={1.5}>
                  <Select
                    name="run"
                    disabled={saving}
                    label={tr("Exécution")}
                    value={runKind}
                    onSelect={(value) =>
                      setRunKind(value as "prompt" | "script" | "both" | "auto")
                    }
                  >
                    <option value="prompt">{tr("Instruction (assistant)")}</option>
                    <option value="script">Script</option>
                    <option value="both">{tr("Script puis instruction")}</option>
                    <option value="auto">{tr("Script, agent si sollicité")}</option>
                  </Select>
                  {runKind !== "prompt" ? (
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant="body2">Script (Bash)</Typography>
                      <Editor
                        height="clamp(180px, 32dvh, 360px)"
                        language="shell"
                        theme={mode === "dark" ? "vs-dark" : "vs"}
                        value={script}
                        onChange={(value) => setScript(value ?? "")}
                        options={{
                          readOnly: saving,
                          ariaLabel: "Script (Bash)",
                          placeholder: "bash /home/agent/workspace/check.sh",
                          minimap: { enabled: false },
                          lineNumbersMinChars: 3,
                          scrollBeyondLastLine: false,
                          scrollbar: { alwaysConsumeMouseWheel: false },
                          wordWrap: "on",
                        }}
                      />
                    </Box>
                  ) : null}
                  {runKind === "auto" ? (
                    <Typography variant="caption" color="textSecondary">
                      {tr("Le script s’exécute d’abord; l’agent ne se réveille que si une ligne de sa sortie commence par [cron-agent]. Les exécutions silencieuses ne publient rien.")}
                    </Typography>
                  ) : null}
                  {runKind !== "script" ? (
                    <ModelSelect
                      name="cron-model"
                      label={tr("Modèle")}
                      models={models}
                      value={model}
                      disabled={saving || (models.length === 0 && !model)}
                      userId={me.id}
                      leading={{ id: "", title: tr("Modèle par défaut") }}
                      onSelect={setModel}
                    />
                  ) : null}
                  {runKind !== "script" && !saving ? (
                    <CatalogRecovery {...modelCatalog} subject={tr("des modèles")} />
                  ) : null}
                  {runKind !== "script" ? (
                    <Select
                      name="cron-persona"
                      disabled={saving}
                      label={tr("Assistant personnalisé")}
                      value={persona}
                      onSelect={setPersona}
                    >
                      {[
                        ...(personas.length
                          ? personas
                          : [
                              {
                                id: "assistant",
                                name: "Assistant",
                                instruction: "",
                                builtin: true,
                              },
                            ]
                        ).map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.name}
                          </option>
                        )),
                        ...(persona &&
                        !personas.some((item) => item.id === persona) &&
                        persona !== "assistant"
                          ? [
                              <option key={persona} value={persona}>
                                {personaName(persona)}
                              </option>,
                            ]
                          : []),
                      ]}
                    </Select>
                  ) : null}
                  <Typography variant="caption" color="textSecondary">
                    {runKind === "script"
                      ? tr("S’exécute sur le bureau dans /home/agent/workspace. La sortie est publiée dans le fil de cette automatisation.")
                      : runKind === "both"
                        ? tr("Le script s’exécute d’abord; sa sortie est ajoutée à l’instruction, et le résultat de l’agent est publié dans le fil.")
                        : tr("Le modèle et l’assistant personnalisé exécutent une session temporaire; le résultat est publié dans le fil.")}
                    {runKind !== "script" && modelCatalog.data?.length === 0
                      ? tr(" Aucun modèle connecté.")
                      : ""}
                  </Typography>
                </Stack>
              ) : null}
              {formError ? (
                <Typography variant="caption" color="error" role="alert">
                  {formError}
                </Typography>
              ) : null}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button variant="text" disabled={saving} onClick={() => requestCloseForm()}>
              {tr("Annuler")}
            </Button>
            <Button
              variant="contained"
              disabled={!canSave}
              onClick={() => void saveJob()}
              {...(!editId && tourTarget('job.create'))}
            >
              {saving ? "…" : editId ? tr("Enregistrer") : tr("Créer")}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      ) : null}

      {deleteTarget ? (
        <AccessibleDialog
          open
          suspendEscape={deleting}
          onClose={() => !deleting && setDeleteTarget(null)}
          aria-labelledby={deleteTitleId}
        >
          <DialogTitle id={deleteTitleId}>
            {tr("Supprimer cette automatisation?")}
          </DialogTitle>
          <DialogContent>
            <Typography variant="body2">
              {tr("Supprimer définitivement « ")}{deleteTarget.name} » (
              {jobScheduleSummary(deleteTarget, tr)}{tr(") et ses résultats ? Pour conserver cette automatisation, mettez-la en pause.")}
            </Typography>
            {deleteError && <Alert severity="error">{deleteError}</Alert>}
          </DialogContent>
          <DialogActions>
            <Button
              variant="text"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              {tr("Annuler")}
            </Button>
            <Button
              color="error"
              variant="contained"
              disabled={deleting}
              startIcon={<DeleteIcon />}
              onClick={() => void removeJob()}
            >
              {tr("Supprimer")}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      ) : null}

      {result ? (
        <CronResultsDialog
          results={[
            {
              ...result,
              deliverySessionId:
                result.deliverySessionId ??
                jobs.find((item) => item.id === result.jobId)?.sessionId,
            },
          ]}
          onClose={() => setResult(null)}
          onOpenThread={onOpenThread}
        />
      ) : null}
    </>
  )
}
