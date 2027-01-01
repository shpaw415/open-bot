import { sourceText } from "./translate"
import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  createContext,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import type { AgentUI } from "../../../packages/agent-ui"
import { type PluginPlan, planAnswer } from "../../../packages/agent-ui/plugin-plan"
import { AgentDialog } from "./AgentDialog"
import AccessibleDialog from "./AccessibleDialog"
import { ApiHttpError, api } from "./api"
import { ChatMarkdown } from "./chat-markdown"
import { formatFrWhen } from "./dashboard-data"
import { useEventStream } from "./hooks"
import { ChatIcon, CloseIcon, HelpIcon, LockIcon, ScheduleIcon } from "./icons"
import { ControlRecovery } from "./mobile-vnc/control"
import { AttentionViewer } from "./mobile-vnc/Viewer"
import { getNoticeFocus } from "./notify"
import { ScreenTakeover } from "./ScreenView"

export type GuardQuestionSpec = {
  pluginId: string
  issueId: string
  hits: number
  issueKind: string
  issueTitle: string
  issueDetail: string
  verdict: "fix" | "no_fix"
  codeGrounded: boolean
  checkoutPath?: string
  revision?: string
  summary: string
  solution: string
  steps: string[]
  files: string[]
  verification: string
  reason?: string
}

export type Question = {
  id: string
  label: string
  threadId: string
  createdAt: number
  expiresAt: number
  /** An automation (`cron`), conversation (`thread`) or informational view (`display`). */
  source: string
  /** The conversation coordinating this thread (a council member's): the
   * request is shown there too, since that is where the user already is. */
  coordinator?: string
  spec: {
    kind: "approval" | "decision" | "information"
    title: string
    context: string
    question: string
    options: string[]
    recommended: number | null
    ui?: AgentUI
    pluginPlan?: PluginPlan
    helpMode?: "en" | "fr"
    /** The user's hands are needed on the asking thread's screen. */
    screen?: boolean
    guard?: GuardQuestionSpec
  }
}

/** Whether a request is this conversation's: asked by its own agent, or by
 * a member of one of its councils. */
export function askedOf(question: Question, threadId: string): boolean {
  return question.threadId === threadId || question.coordinator === threadId
}

/** Informational views share the inbox but never require an answer. */
export function questionListLabel(items: Question[], fallback: string, tr = sourceText) {
  const views = items.filter((item) => item.source === "display").length
  if (!views) return fallback
  if (views < items.length) return tr("Demandes et vues")
  return views === 1 ? tr("Vue de l’agent") : tr("Vues des agents")
}

// A dashboard reloaded before control finishes updating can still receive
// old website requests. They must never appear as ordinary approval cards.
function supportedQuestion({ spec }: Pick<Question, "spec">) {
  return !Object.hasOwn(spec, "signIn")
}

/** A request no longer waiting: what became of the user's answer. */
export type SettledQuestion = Omit<Question, "expiresAt"> & {
  hasForm?: boolean
  state: string
  answer: string | null
  answeredAt: number | null
}

const SETTLED_LABEL: Record<string, string> = {
  answered: "Réponse enregistrée",
  sending: "Reprise en cours",
  resumed: "Agent relancé",
  failed: "Reprise non confirmée — vérifiez le fil",
  rejected: "Refusée",
  expired: "Expirée",
}

const SETTLED_LABEL_EN: Record<string, string> = {
  answered: "Answer recorded",
  sending: "Resuming",
  resumed: "Agent resumed",
  failed: "Resume not confirmed — check the conversation",
  rejected: "Cancelled",
  expired: "Expired",
}

function formatQuestionWhen(value: number, en: boolean) {
  return en
    ? new Date(value).toLocaleString("en", {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : formatFrWhen(value)
}

function settledSummary(q: SettledQuestion, en: boolean): string {
  const help = q.spec.helpMode
  if (q.source === "display" && q.state === "rejected")
    return en ? "Dismissed" : "Fermée"
  if (q.hasForm && q.state === "resumed") return en ? "Form submitted" : "Formulaire envoyé"
  if (q.state === "failed" || q.state === "sending" || !q.answer || q.hasForm) {
    if (help && q.state === "rejected") return en ? "Cancelled" : "Annulée"
    if (en) return SETTLED_LABEL_EN[q.state] ?? "Unknown status"
    return SETTLED_LABEL[q.state] ?? "État inconnu"
  }
  if (q.spec.kind === "approval") return en ? "Approved once" : "Approuvée une fois"
  return en ? `Answer: ${q.answer}` : `Réponse : ${q.answer}`
}

/** A screen the user was handed for a request, and gave back. */
type Takeover = { question: Question } | null

type InboxValue = {
  pending: Question[]
  /** Pending requests claimed since the last visit: the popup's list. */
  visible: Question[]
  /** Counts inbox reads: views of settled requests refetch on it. */
  revision: number
  /** UI language for cards and receipts ("fr" default). */
  lang: "en" | "fr"
  /** Count of answer submissions currently in flight (blocks accidental dismiss). */
  inFlight: number
  beginSubmit: () => void
  endSubmit: () => void
  /** Requests whose screen the user took and gave back: the card now asks
   * whether what was needed is done. */
  handedBack: readonly string[]
  open: (threadId?: string) => void
  defer: () => void
  claim: () => Promise<void>
  refresh: () => Promise<void>
  /** The user is reading these requests where they stand: no popup. */
  markShown: (ids: string[]) => void
  /** Opens the specified agent dialog modal. */
  showDialog: (id: string) => void
  /** Currently active agent UI dialog, rendered by QuestionsProvider (default) or QuestionsDialogHost. */
  activeDialog?: Question
  closeDialog: () => void
  account: string
  /** Hands the user the asking thread's screen, over everything. */
  takeScreen: (question: Question) => void
  answered: (id: string, receipt?: string) => void
}

const Inbox = createContext<InboxValue>({
  pending: [],
  visible: [],
  revision: 0,
  lang: "fr",
  inFlight: 0,
  beginSubmit: () => {},
  endSubmit: () => {},
  handedBack: [],
  open: () => {},
  defer: () => {},
  claim: async () => {},
  refresh: async () => {},
  markShown: () => {},
  showDialog: () => {},
  activeDialog: undefined,
  closeDialog: () => {},
  account: "",
  takeScreen: () => {},
  answered: () => {},
})
export const useQuestions = () => useContext(Inbox)

export function QuestionsProvider({
  children,
  lang = "fr",
  account = "",
  renderDialog = true,
}: {
  children: ReactNode
  lang?: "en" | "fr"
  account?: string
  /** When false, caller mounts `<QuestionsDialogHost />` inside `<PluginEmbedsProvider>` so AgentDialog shares plugin & embed context. */
  renderDialog?: boolean
}) {
  const [pending, setPending] = useState<Question[]>([])
  const [dialogId, showDialog] = useState("")
  const dialog = pending.find((q) => q.id === dialogId)
  const closeDialog = useCallback(() => showDialog(""), [])
  const [shown, setShown] = useState<string[]>([])
  const [revision, setRevision] = useState(0)
  const [inFlight, setInFlight] = useState(0)
  const [receipt, setReceipt] = useState("")
  const beginSubmit = useCallback(() => setInFlight((n) => n + 1), [])
  const endSubmit = useCallback(() => setInFlight((n) => Math.max(0, n - 1)), [])
  useEffect(() => {
    if (!receipt) return
    const timer = setTimeout(() => setReceipt(""), 6500)
    return () => clearTimeout(timer)
  }, [receipt])
  const [takeover, setTakeover] = useState<Takeover>(null)
  const [handedBack, setHandedBack] = useState<string[]>([])
  const closeScreen = (returned: boolean) => {
    if (!takeover) return
    const id = takeover.question.id
    if (returned)
      setHandedBack((ids) => (ids.includes(id) ? ids : [...ids, id]))
    setTakeover((current) => (current === takeover ? null : current))
  }
  const { subscribe, reconnects } = useEventStream(true)
  const version = useRef(0)
  const sync = useCallback(async (claim: boolean) => {
    const seq = ++version.current
    const response = await api<{ questions: Question[]; claimed: string[] }>(
      claim ? "/api/questions/claim" : "/api/questions",
      { method: claim ? "POST" : "GET" },
    )
    if (!Array.isArray(response.questions)) return
    const questions = response.questions.filter(supportedQuestion)
    if (seq === version.current) {
      setPending(questions)
      setRevision((count) => count + 1)
      if (claim && response.claimed?.length) {
        const focus = getNoticeFocus()
        // Only foreground claims for this conversation may open a generated
        // dialog. Other threads stay in the inbox. HTML still needs a click.
        const active = questions.find(
          (q) =>
            q.spec.ui &&
            !document.hidden &&
            document.hasFocus() &&
            response.claimed.includes(q.id) &&
            focus.tab === "chat" &&
            askedOf(q, focus.sessionId),
        )
        showDialog((id) =>
          questions.some((q) => q.id === id) ? id : (active?.id ?? ""),
        )
        const dialogs = new Set(
          questions.filter((q) => q.spec.ui).map((q) => q.id),
        )
        const inlineIds =
          focus.tab === "chat" && focus.sessionId
            ? new Set(
                questions
                  .filter(
                    (q) =>
                      q.source === "thread" && q.threadId === focus.sessionId,
                  )
                  .map((q) => q.id),
              )
            : null
        const toAdd = response.claimed.filter(
          (id) => !dialogs.has(id) && !inlineIds?.has(id),
        )
        if (toAdd.length) {
          setShown((ids) => {
            const seen = new Set(ids)
            const fresh = toAdd.filter((id) => !seen.has(id))
            return fresh.length ? [...ids, ...fresh] : ids
          })
        }
      }
    }
  }, [])
  const claim = useCallback(() => sync(true), [sync])
  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnects re-runs the load after a reconnect
  useEffect(() => {
    const refresh = () => void sync(false).catch(() => {})
    refresh()
    const unsubscribe = subscribe(({ type }) => {
      if (
        type === "questions.changed" ||
        type === "cron.changed" ||
        // A deleted conversation takes its requests along.
        type === "threads.changed" ||
        type === "question.reminder" ||
        type === "opencode.up" ||
        type === "opencode.down"
      )
        refresh()
    })
    // A page frozen in the background (a phone with its screen off) misses
    // events: coming back reads the inbox again.
    const refreshOnReturn = () => {
      if (!document.hidden) refresh()
    }
    document.addEventListener("visibilitychange", refreshOnReturn)
    return () => {
      unsubscribe()
      document.removeEventListener("visibilitychange", refreshOnReturn)
    }
  }, [subscribe, sync, reconnects])
  const markShown = useCallback((ids: string[]) => {
    if (!ids.length) return
    setShown((current) => current.filter((id) => !ids.includes(id)))
    void api("/api/questions/shown", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }).catch(() => {})
  }, [])
  // Retire the live controls immediately. History and plan receipts refresh below.
  function answered(id: string, result?: string) {
    if (result) setReceipt(result)
    version.current++
    setPending((items) => items.filter((q) => q.id !== id))
    setShown((ids) => ids.filter((key) => key !== id))
    setRevision((count) => count + 1)
    void sync(false).catch(() => {})
  }
  return (
    <Inbox.Provider
      value={{
        pending,
        visible: pending.filter((q) => shown.includes(q.id)),
        revision,
        lang,
        inFlight,
        beginSubmit,
        endSubmit,
        handedBack,
        claim,
        refresh: () => sync(false),
        markShown,
        answered,
        showDialog,
        activeDialog: dialog,
        closeDialog,
        account,
        takeScreen: (question) => setTakeover({ question }),
        open: (threadId) => {
          const items = pending.filter((q) => !threadId || askedOf(q, threadId))
          const ids = items.map((q) => q.id)
          setShown(ids)
          // A manual open can beat the debounced automatic visit. Mark only
          // these cards shown, leaving other threads eligible for a popup.
          void api("/api/questions/shown", {
            method: "POST",
            body: JSON.stringify({ ids }),
          }).catch(() => {})
        },
        defer: () => setShown([]),
      }}
    >
      {children}
      {renderDialog && dialog?.spec.ui && (
        <AgentDialog
          key={`${account}:${dialog.id}`}
          account={account}
          item={dialog}
          ui={dialog.spec.ui}
          en={lang === "en"}
          answered={answered}
          onClose={closeDialog}
        />
      )}
      <output className="ob-question-toast" aria-live="polite" data-ob-ui-protected="true">
        {receipt}
      </output>
      {account && <ControlRecovery account={account} fr={lang === "fr"} />}
      {takeover ? (
        <AttentionViewer
          key={takeover.question.id}
          account={account}
          fr={lang === "fr"}
          sessionId={takeover.question.threadId}
          title={takeover.question.spec.title}
          done={closeScreen}
          classic={
            <ScreenTakeover
              sessionId={takeover.question.threadId}
              title={takeover.question.spec.title}
              onClose={() => closeScreen(true)}
            />
          }
        />
      ) : null}
    </Inbox.Provider>
  )
}

/**
 * Mounts the active AgentDialog inside `<PluginEmbedsProvider>` (so it inherits
 * `PluginsContext`, `PluginEmbedsContext`, and paints below `UniversalDashboardModal`).
 */
export function QuestionsDialogHost() {
  const { activeDialog, closeDialog, answered, lang, account } = useQuestions()
  if (!activeDialog?.spec.ui) return null
  return (
    <AgentDialog
      key={`${account}:${activeDialog.id}`}
      account={account}
      item={activeDialog}
      ui={activeDialog.spec.ui}
      en={lang === "en"}
      answered={answered}
      onClose={closeDialog}
    />
  )
}

export function ThreadQuestions({ threadId }: { threadId: string }) {
  const { tr } = useDashboardText()
  const { pending, open } = useQuestions()
  const own = pending.filter((q) => askedOf(q, threadId))
  if (!own.length) return null
  return (
    <Button size="small" variant="outlined" onClick={() => open(threadId)}>
      {own.every((q) => q.source === "display")
        ? tr("Voir la demande")
        : own.some((q) => q.source === "thread")
          ? tr("Répondre à la demande")
          : tr("Répondre à l’automatisation")}{" "}
      ({own.length})
    </Button>
  )
}

/** The open conversation's requests — its own agent's and its councils'
 * members' — answered in place at the end of its log. Reading a card is
 * seeing it: it is marked shown so the notification popup does not repeat
 * it. Settled plugin plans are shown separately as read-only receipts. */
export function ThreadQuestionCards({
  threadId,
  onOpenThread,
  pendingRef,
}: {
  threadId: string
  onOpenThread?: (id: string) => void
  pendingRef?: Ref<HTMLDivElement>
}) {
  const { pending, markShown } = useQuestions()
  const own = pending.filter((q) => askedOf(q, threadId))
  const key = own
    .filter((q) => !q.spec.ui)
    .map((q) => q.id)
    .join("\n")
  useEffect(() => {
    if (key) markShown(key.split("\n"))
  }, [key, markShown])
  if (!own.length) return null
  return (
    <div className="ob-thread-questions" data-ob-ui-protected="true">
      {own.map((q) => {
        const card = <QuestionCard key={q.id} item={q} onOpenThread={onOpenThread} />
        return pendingRef && q.source === "thread" && q.threadId === threadId
          ? <div key={q.id} tabIndex={-1} ref={pendingRef}>{card}</div>
          : card
      })}
    </div>
  )
}

/** The thread list's mark: this conversation waits for the user — its own
 * request, or one of its councils' members'. */
export function ThreadWaitingMark({ threadId }: { threadId: string }) {
  const { tr } = useDashboardText()
  const { pending } = useQuestions()
  if (!pending.some((q) => q.source !== "display" && askedOf(q, threadId)))
    return null
  return (
    <span
      className="ob-waiting-dot"
      role="img"
      aria-label={tr("En attente de votre réponse")}
    />
  )
}

/** What a screen request's "done" answer says: the agent is told the user
 * took the screen and reports it done — and to check before going on. */
const SCREEN_DONE_TEXT =
  "L’utilisateur a pris l’écran et indique avoir fait ce qui était demandé."

function guardButtonLabel(
  option: string,
  verdict: "fix" | "no_fix",
  en: boolean,
  pending: boolean,
): string {
  if (option === "Accept") {
    if (pending) return en ? "Starting & opening…" : "Démarrage et ouverture…"
    return en ? "Accept & fix" : "Accepter et corriger"
  }
  if (option === "Review the plan") {
    if (pending) return en ? "Opening plan…" : "Ouverture du plan…"
    if (verdict === "no_fix")
      return en ? "Discuss anyway" : "En discuter quand même"
    return en ? "Review the plan" : "Revoir le plan"
  }
  if (option === "Won't fix") {
    if (pending) return en ? "Closing…" : "Fermeture…"
    return en ? "Won't fix" : "Ne pas corriger"
  }
  return option
}

export function QuestionCard({
  item,
  onOpenThread,
  onScreen,
}: {
  item: Question
  onOpenThread?: (id: string) => void
  /** The screen was handed over: a view that would cover it closes. */
  onScreen?: () => void
}) {
  const { THREADS_UI, tr } = useDashboardText()
  const {
    answered,
    takeScreen,
    handedBack,
    lang,
    beginSubmit,
    endSubmit,
    showDialog,
    defer,
  } = useQuestions()
  const { spec } = item
  const name = useId()
  const [choice, setChoice] = useState<number | null>(null)
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [pendingAction, setPendingAction] = useState<number | "reject" | null>(
    null,
  )
  const [error, setError] = useState("")
  const approval = spec.kind === "approval"
  const help = spec.helpMode
  const guardSpec = spec.guard
  const en = (help ?? lang) === "en"
  const plan = spec.pluginPlan
  const [editing, setEditing] = useState(false)
  const when = (value: number) => formatQuestionWhen(value, en)
  const inCenter = !!onScreen
  const Icon = approval ? LockIcon : HelpIcon
  // Only fold a standalone digest after the context separator, never prose.
  const digest = inCenter && spec.context?.match(/ · ([a-f0-9]{64})$/i)
  const followUp =
    inCenter && approval ? spec.question.search(/\? (?=\p{Lu})/u) : -1
  // A screen request is answered by what the user did, not in words.
  const screen = spec.screen === true
  const free =
    !screen && !guardSpec && (spec.kind === "information" || choice === -1)
  const guard = item.source === "cron" && /^plugin:.+:guard$/.test(item.label)
  const gaveBack = screen && handedBack.includes(item.id)
  if (spec.ui)
    return (
      <article className="ob-question" data-ob-ui-protected="true">
        <small>{item.label}</small>
        <h3>{spec.title}</h3>
        {spec.question && <p>{spec.question}</p>}
        <Button
          variant="outlined"
          onClick={() => {
            onScreen?.()
            defer()
            showDialog(item.id)
          }}
        >
          {lang === "en" ? "Open dialog" : "Ouvrir la fenêtre"}
        </Button>
      </article>
    )
  async function send(
    action: "approve" | "reject" | "reply" | "choice" | "start" | "changes" | "pause",
    index = choice,
  ) {
    if (busy) return
    setBusy(true)
    beginSubmit()
    setPendingAction(
      action === "choice" ? index : action === "reject" ? "reject" : null,
    )
    setError("")
    try {
      const body = plan
        ? { action, version: plan.version, ...(action === "changes" ? { text } : {}) }
        : action === "reply"
          ? { action, text: screen ? SCREEN_DONE_TEXT : text }
          : action === "choice"
            ? { action, index }
            : { action }
      const response = await api<{
        ok?: boolean
        threadId?: string
        openThread?: boolean
        warning?: string
      }>(`/api/questions/${item.id}/answer`, {
        method: "POST",
        body: JSON.stringify(body),
      })
      answered(item.id, response?.warning)
      if (response?.openThread && response.threadId && onOpenThread) {
        onOpenThread(response.threadId)
      }
    } catch (e) {
      if (e instanceof ApiHttpError && (e.status === 409 || e.status === 404))
        answered(item.id, en ? "This request closed or expired." : "Cette demande est close ou expirée.")
      else if (plan)
        setError(en ? "Couldn’t send your decision. Check for private information and try again." : "Envoi impossible. Vérifiez les informations privées et réessayez.")
      else
        setError(
          en
            ? e instanceof Error && e.message
              ? e.message
              : "Couldn't send your answer. Please try again."
            : e instanceof Error && e.message
              ? e.message
              : "Envoi impossible",
        )
    } finally {
      endSubmit()
      setBusy(false)
      setPendingAction(null)
    }
  }
  if (plan) {
    return (
      <article className="ob-question ob-plugin-plan" data-ob-ui-protected="true"
        aria-labelledby={name} aria-busy={busy} lang={lang}>
        <small>{item.label} · {planLabel(plan, en)}</small>
        <h3 id={name}>{spec.title}</h3>
        <p>{spec.context}</p>
        <small>{en
          ? "Starting covers this version only. Installation and publishing stay separate."
          : "Le démarrage concerne uniquement cette version. L’installation et la publication restent séparées."}</small>
        <small>{en ? "Expires" : "Expire le"} {when(item.expiresAt)}</small>
        {editing && (
          <label>
            {en ? "What should change?" : "Que faut-il modifier ?"}
            <textarea autoFocus required maxLength={2000} rows={4} disabled={busy}
              value={text} onInput={(e) => setText(e.currentTarget.value)} />
          </label>
        )}
        {error && <div role="alert">{error}</div>}
        <footer>
          {onOpenThread && inCenter && (
            <Button size="small" disabled={busy} onClick={() => onOpenThread(item.threadId)}>
              {en ? "Open conversation" : "Ouvrir le fil"}
            </Button>
          )}
          {editing ? <>
            <Button disabled={busy} onClick={() => { setError(""); setEditing(false) }}>{en ? "Back" : "Retour"}</Button>
            <Button variant="contained" disabled={busy || !text.trim()}
              onClick={(e) => { if (e.isTrusted) void send("changes") }}>
              {en ? "Send changes" : "Envoyer les modifications"}
            </Button>
          </> : <>
            <Button disabled={busy} onClick={(e) => { if (e.isTrusted) void send("pause") }}>
              {en ? "Pause" : "Mettre en pause"}
            </Button>
            <Button variant="outlined" disabled={busy} onClick={() => { setError(""); setEditing(true) }}>
              {en ? "Request changes" : "Demander des modifications"}
            </Button>
            <Button variant="contained" disabled={busy}
              onClick={(e) => { if (e.isTrusted) void send("start") }}>
              {en ? "Start development" : "Démarrer le développement"}
            </Button>
          </>}
        </footer>
      </article>
    )
  }
  if (guardSpec) {
    const isFix = guardSpec.verdict === "fix"
    const hasDetails =
      guardSpec.steps.length > 0 ||
      guardSpec.files.length > 0 ||
      Boolean(guardSpec.verification)
    return (
      <article
        className="ob-question ob-guard-card"
        data-ob-ui-protected="true"
        aria-labelledby={name}
        lang={en ? "en" : "fr"}
      >
        <div className="ob-request-heading">
          <Icon width={20} height={20} />
          <div>
            <h3 id={name}>{guardSpec.issueTitle}</h3>
            <div className="ob-guard-meta">
              <span className="ob-guard-badge">{guardSpec.pluginId}</span>
              <span className="ob-guard-badge">
                {guardSpec.issueKind} · {guardSpec.hits}×
              </span>
              {!guardSpec.codeGrounded && (
                <span className="ob-guard-badge ob-guard-badge-muted">
                  {en ? "Text-only triage" : "Analyse sans code local"}
                </span>
              )}
              <span className="ob-request-date">{when(item.createdAt)}</span>
            </div>
          </div>
        </div>
        <div className="ob-guard-issue">
          <p>{guardSpec.issueDetail}</p>
        </div>
        <div
          className={
            isFix ? "ob-guard-solution" : "ob-guard-solution ob-guard-nofix"
          }
        >
          <strong>
            {isFix
              ? en
                ? "Proposed solution"
                : "Solution proposée"
              : en
                ? "Reviewer assessment — no fix recommended"
                : "Avis du réviseur — aucune modification recommandée"}
          </strong>
          <p>
            {isFix ? guardSpec.solution : guardSpec.reason || guardSpec.summary}
          </p>
          {isFix && hasDetails && (
            <details className="ob-guard-details">
              <summary>{en ? "Plan details" : "Détails du plan"}</summary>
              {guardSpec.steps.length > 0 && (
                <ol>
                  {guardSpec.steps.map((step, i) => (
                    <li key={`${i}-${step}`}>{step}</li>
                  ))}
                </ol>
              )}
              {guardSpec.files.length > 0 && (
                <p className="ob-guard-files">
                  <strong>{en ? "Files: " : "Fichiers : "}</strong>
                  {guardSpec.files.join(", ")}
                </p>
              )}
              {guardSpec.verification && (
                <p className="ob-guard-verify">
                  <strong>{en ? "Check: " : "Vérification : "}</strong>
                  {guardSpec.verification}
                </p>
              )}
            </details>
          )}
        </div>
        <div className="ob-request-note">
          {inCenter && <ScheduleIcon width={16} height={16} />}
          <span>
            {isFix
              ? en
                ? "Accept starts a Plugin Creator fix and asks before publishing. "
                : "Accepter lance un correctif Plugin Creator et demande confirmation avant publication. "
              : en
                ? "No code change is started unless you choose to discuss it. "
                : "Aucune modification n’est lancée sauf si vous choisissez d’en discuter. "}
            <span className="ob-request-expiry">
              {en ? "Expires" : "Expire le"} {when(item.expiresAt)}.
            </span>
          </span>
        </div>
        {error && <div role="alert">{error}</div>}
        <footer className="ob-guard-actions" aria-busy={busy}>
          {spec.options.map((option, i) => {
            const isPending = busy && pendingAction === i
            const variant =
              spec.recommended === i + 1 ? "contained" : "outlined"
            const color =
              option === "Won't fix" && isFix ? "error" : undefined
            return (
              <Button
                key={option}
                variant={variant}
                color={color}
                disabled={busy}
                aria-busy={isPending}
                onClick={(e) => {
                  if (!e.isTrusted) return
                  void send("choice", i)
                }}
              >
                {guardButtonLabel(option, guardSpec.verdict, en, isPending)}
              </Button>
            )
          })}
        </footer>
      </article>
    )
  }
  return (
    <article
      className="ob-question"
      data-ob-ui-protected="true"
      aria-labelledby={name}
      lang={help}
    >
      {inCenter ? (
        <div className="ob-request-heading">
          <Icon width={20} height={20} />
          <div>
            <h3 id={name}>{spec.title}</h3>
            <div>
              {item.label}{" "}
              <span className="ob-request-date">{when(item.createdAt)}</span>
            </div>
          </div>
        </div>
      ) : (
        <>
          <Typography variant="caption" color="textSecondary">
            {item.label} · {when(item.createdAt)}
          </Typography>
          <Typography id={name} variant="subtitle1" component="h3">
            {spec.title}
          </Typography>
        </>
      )}
      {spec.context && (
        <div className="ob-request-context">
          <div className="ob-md">
            <ChatMarkdown
              text={digest ? spec.context.slice(0, digest.index) : spec.context}
            />
          </div>
          {digest && (
            <details>
              <summary>
                {tr("Empreinte ")}<code>{digest[1]?.slice(0, 8)}…</code>
              </summary>
              <code>{digest[1]}</code>
            </details>
          )}
        </div>
      )}
      <strong>
        {followUp < 0 ? (
          spec.question
        ) : (
          <>
            {spec.question.slice(0, followUp + 1)}
            <span>{spec.question.slice(followUp + 2)}</span>
          </>
        )}
      </strong>
      {help && (
        <div
          className="ob-help-options"
          role="group"
          aria-label={spec.question}
          aria-busy={busy}
        >
          {spec.options.map((option, i) => (
            <button
              key={option}
              type="button"
              disabled={busy}
              aria-busy={busy && pendingAction === i}
              onClick={(e) => {
                if (!e.isTrusted) return
                void send("choice", i)
              }}
            >
              <strong>{option}</strong>
              <span>
                {busy && pendingAction === i
                  ? en
                    ? "Sending…"
                    : "Envoi…"
                  : i === 0
                    ? en
                      ? "I’ll explain each step. You make the changes."
                      : "Je vous guide pas à pas. Vous faites les changements."
                    : en
                      ? "I’ll handle this task and check the result."
                      : "Je m’en occupe et je vérifie le résultat."}
              </span>
            </button>
          ))}
        </div>
      )}
      {!help && spec.kind === "decision" && (
        <fieldset disabled={busy}>
          <legend>{tr("Votre choix")}</legend>
          {spec.options.map((option, i) => (
            <label key={option}>
              <input
                type="radio"
                name={name}
                checked={choice === i}
                onChange={() => setChoice(i)}
              />
              <span>
                {option}
                {spec.recommended === i + 1 ? tr(" · Recommandé") : ""}
              </span>
            </label>
          ))}
          {!guard && (
            <label>
              <input
                type="radio"
                name={name}
                checked={choice === -1}
                onChange={() => setChoice(-1)}
              />
              {tr("Autre réponse")}
            </label>
          )}
        </fieldset>
      )}
      {free && (
        <label>
          {tr("Votre réponse (sans mot de passe ni clé)")}
          <textarea
            rows={3}
            maxLength={2000}
            disabled={busy}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
      )}
      <div className="ob-request-note">
        {inCenter && <ScheduleIcon width={16} height={16} />}
        <span>
          {help &&
            (en
              ? "This choice applies only to this task. "
              : "Ce choix vaut uniquement pour cette tâche. ")}
          {approval ? tr("Autorisation limitée à cette action. ") : ""}
          {screen
            ? tr("L’agent a arrêté son travail sur cet écran et attend. ")
            : ""}
          <span className="ob-request-expiry">
            {en ? "Expires" : "Expire le"} {when(item.expiresAt)}.
          </span>
        </span>
      </div>
      {error && <div role="alert">{error}</div>}
      <footer>
        {onOpenThread && (
          <Button
            variant="text"
            className="ob-request-thread"
            size="small"
            disabled={busy}
            onClick={() => onOpenThread(item.coordinator ?? item.threadId)}
          >
            <ChatIcon width={16} height={16} />
            {en ? "Open conversation" : "Ouvrir le fil"}
          </Button>
        )}
        {help ? (
          <Button
            variant="text"
            disabled={busy}
            aria-busy={busy && pendingAction === "reject"}
            onClick={() => void send("reject")}
          >
            {busy && pendingAction === "reject"
              ? en
                ? "Cancelling…"
                : "Annulation…"
              : en
                ? "Cancel request"
                : "Annuler la demande"}
          </Button>
        ) : screen ? (
          <>
            <Button
              size="small"
              variant="outlined"
              disabled={busy}
              onClick={() => {
                takeScreen(item)
                onScreen?.()
              }}
            >
              {gaveBack
                ? THREADS_UI.screenOpenStage
                : THREADS_UI.screenStepTake}
            </Button>
            <Button
              variant="outlined"
              className="ob-request-reject"
              color="error"
              disabled={busy}
              onClick={() => void send("reject")}
            >
              {tr("Je ne peux pas")}
            </Button>
            {/* What was needed is done — said only once the screen was
                taken and given back. */}
            <Button
              variant="contained"
              disabled={busy || !gaveBack}
              onClick={(e) => {
                if (!e.isTrusted) return
                void send("reply")
              }}
            >
              {busy ? tr("Envoi…") : THREADS_UI.screenDoneYours}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="outlined"
              className="ob-request-reject"
              color="error"
              disabled={busy}
              onClick={() => void send("reject")}
            >
              {approval || item.source === "thread"
                ? tr("Refuser")
                : tr("Arrêter cette exécution")}
            </Button>
            <Button
              variant="contained"
              disabled={
                busy || (!approval && (free ? !text.trim() : choice === null))
              }
              onClick={(e) => {
                if (!e.isTrusted) return
                void send(approval ? "approve" : free ? "reply" : "choice")
              }}
            >
              {busy
                ? tr("Envoi…")
                : approval
                  ? tr("Approuver une fois")
                  : tr("Envoyer la réponse")}
            </Button>
          </>
        )}
      </footer>
    </article>
  )
}

/** Every request in one place: those still owed an answer, answered from
 * here, and the history of what became of the others. */
export function QuestionsDialog({
  open,
  tab,
  onClose,
  onOpenThread,
}: {
  open: boolean
  tab: "pending" | "history"
  onClose: () => void
  onOpenThread?: (id: string) => void
}) {
  const { tr } = useDashboardText()
  const inbox = useQuestions()
  const [view, setView] = useState(tab)
  const title = useId()
  useEffect(() => {
    if (open) setView(tab)
  }, [open, tab])
  const close = () => {
    if (inbox.inFlight > 0) return
    // Nothing stays claimed: a request left unanswered keeps its badge.
    inbox.defer()
    onClose()
  }
  const jump = onOpenThread
    ? (id: string) => {
        inbox.defer()
        onClose()
        onOpenThread(id)
      }
    : undefined
  return (
    <AccessibleDialog
      open={open}
      onClose={close}
      aria-labelledby={title}
      uiProtected
      slotProps={{
        paper: {
          style: {
            width: "640px",
            maxWidth: "calc(100vw - 24px)",
            maxHeight: "calc(100dvh - 32px)",
            margin: 0,
            borderRadius: 18,
            background: "var(--ob-surface)",
            color: "var(--ob-text)",
            overflow: "hidden",
          },
        },
      }}
    >
      <div className="ob-request-center">
        <div className="ob-request-header">
          <h2 id={title}>{tr("Demandes des agents")}</h2>
          <button
            type="button"
            aria-label={tr("Fermer")}
            disabled={inbox.inFlight > 0}
            onClick={close}
          >
            <CloseIcon width={20} height={20} />
          </button>
        </div>
        <div className="ob-question-tabs">
          <button
            type="button"
            aria-pressed={view === "pending"}
            onClick={() => setView("pending")}
          >
            {questionListLabel(inbox.pending, tr("À traiter"), tr)} ({inbox.pending.length})
          </button>
          <button
            type="button"
            aria-pressed={view === "history"}
            onClick={() => setView("history")}
          >
            {tr("Historique")}
          </button>
        </div>
        <div className="ob-request-list" key={view}>
          {view === "pending" ? (
            inbox.pending.length ? (
              inbox.pending.map((q) => (
                <QuestionCard
                  key={q.id}
                  item={q}
                  onOpenThread={jump}
                  // The screen takes the whole window: this closes under it.
                  onScreen={close}
                />
              ))
            ) : (
              <p>{tr("Aucune demande en attente.")}</p>
            )
          ) : (
            <QuestionHistory onOpenThread={jump} />
          )}
        </div>
      </div>
    </AccessibleDialog>
  )
}

function planLabel(plan: PluginPlan, en: boolean) {
  const effort = {
    minimal: "Minimal · 7/10",
    medium: en ? "Medium · 8.5/10" : "Moyen · 8,5/10",
    high: en ? "High · 10/10" : "Élevé · 10/10",
  }
  return `Plan v${plan.version} · ${effort[plan.effort]}`
}

function PlanReceipt({ item, rows }: { item: SettledQuestion; rows: SettledQuestion[] }) {
  const { lang, pending } = useQuestions()
  const en = lang === "en"
  const plan = item.spec.pluginPlan
  if (!plan) return null
  const newer = (q: Question | SettledQuestion) =>
    q.threadId === item.threadId && q.spec.pluginPlan?.plugin === plan.plugin &&
    q.spec.pluginPlan.version > plan.version
  const superseded = rows.some(newer) || pending.some(newer)
  const answer = planAnswer(item.answer)
  const status = item.state === "rejected"
    ? en ? "Paused" : "En pause"
    : (en ? SETTLED_LABEL_EN : SETTLED_LABEL)[item.state] ?? (en ? "Unknown status" : "État inconnu")
  return (
    <details className="ob-plan-receipt" lang={lang} data-ob-ui-protected="true">
      <summary>
        <strong>{item.spec.title}</strong> · {planLabel(plan, en)}
        {superseded && <span> · {en ? "Superseded" : "Remplacé"}</span>}
        <span> · {status}</span>
      </summary>
      <small>{formatQuestionWhen(item.answeredAt ?? item.createdAt, en)}</small>
      <p>{item.spec.context}</p>
      {answer && <p><strong>{answer.action === "start"
        ? en ? "Start development" : "Démarrer le développement"
        : en ? "Changes requested" : "Modifications demandées"}</strong>
        {answer.action === "changes" && `\n${answer.text}`}</p>}
    </details>
  )
}

/** Key by account and thread. Late reads must never land in a different conversation. */
export function ThreadPlanReceipts({ threadId }: { threadId: string }) {
  const { revision, lang } = useQuestions()
  const [items, setItems] = useState<SettledQuestion[]>([])
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    api<{ items: SettledQuestion[] }>(`/api/questions/history?plansFor=${encodeURIComponent(threadId)}`)
      .then(({ items }) => {
        if (!live) return
        // Older servers can ignore the filter.
        setItems((items ?? []).filter(q => q.threadId === threadId && q.source === "thread" &&
          supportedQuestion(q) && q.spec.pluginPlan))
        setFailed(false)
      })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [revision, threadId])
  if (!items.length) return null
  return (
    <div className="ob-thread-plans">
      {failed && <small>{lang === "en" ? "History may be out of date" : "L’historique peut être incomplet"}</small>}
      {items.map(q => <PlanReceipt key={q.id} item={q} rows={items} />)}
    </div>
  )
}

function QuestionHistory({
  onOpenThread,
}: {
  onOpenThread?: (id: string) => void
}) {
  const { tr } = useDashboardText()
  const { revision, lang, refresh } = useQuestions()
  const [rows, setRows] = useState<SettledQuestion[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [clearFailed, setClearFailed] = useState(false)
  async function clearHistory() {
    setClearing(true)
    setClearFailed(false)
    try {
      await api("/api/questions/history", {
        method: "POST",
        body: JSON.stringify({ action: "clear" }),
      })
      setRows([])
      void refresh().catch(() => {})
    } catch {
      setClearFailed(true)
    } finally {
      setClearing(false)
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision reloads the settled requests after every inbox change
  useEffect(() => {
    if (clearing) return
    let live = true
    api<{ items: SettledQuestion[] }>("/api/questions/history")
      .then((response) => {
        if (!live) return
        setRows(Array.isArray(response?.items) ? response.items.filter(supportedQuestion) : [])
        setFailed(false)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [revision, clearing])
  if (!rows) return <p>{failed ? tr("Historique indisponible.") : tr("Chargement…")}</p>
  if (!rows.length) return <p>{tr("Aucune demande traitée pour l’instant.")}</p>
  return (
    <>
      <div style={{ textAlign: "right", padding: "8px var(--inset) 0" }}>
        {clearFailed && (
          <span role="alert">
            {lang === "en"
              ? "Couldn’t clear history."
              : "Impossible de vider l’historique."}
          </span>
        )}
        <Button size="small" disabled={clearing} onClick={clearHistory}>
          {lang === "en" ? "Clear history" : "Vider l’historique"}
        </Button>
      </div>
      {rows.map((q) => {
        const en = (q.spec.helpMode ?? lang) === "en"
        return (
          <article
            className="ob-question ob-question-receipt"
            key={q.id}
            lang={q.spec.helpMode}
          >
            <div className="ob-request-note">
              {q.label} · {formatQuestionWhen(q.answeredAt ?? q.createdAt, en)}
            </div>
            {q.spec.pluginPlan ? <PlanReceipt item={q} rows={rows} /> : <>
              <h3>{q.spec.title}</h3>
              {q.spec.context && <details>
                <summary>{en ? "Details" : "Détails"}</summary>
                <p>{q.spec.context}</p>
              </details>}
              <p>{q.spec.question}</p>
              <p>{settledSummary(q, en)}</p>
            </>}
            {onOpenThread && (
              <Button
                variant="text"
                className="ob-request-thread"
                size="small"
                onClick={() => onOpenThread(q.coordinator ?? q.threadId)}
              >
                {en ? "Open conversation" : "Ouvrir le fil"}
              </Button>
            )}
          </article>
        )
      })}
    </>
  )
}
