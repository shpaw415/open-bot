import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import AccessibleDialog from "./AccessibleDialog"
import { ApiHttpError, api } from "./api"
import { ChatMarkdown } from "./chat-markdown"
import { formatFrWhen } from "./dashboard-data"
import { useEventStream } from "./hooks"
import { ChatIcon, CloseIcon, HelpIcon, LockIcon, ScheduleIcon } from "./icons"
import { ScreenTakeover } from "./ScreenView"
import { SecureSignIn } from "./SecureSignIn"
import { THREADS_UI } from "./texts"

export type Question = {
  id: string
  label: string
  threadId: string
  createdAt: number
  expiresAt: number
  /** `cron` (an automation's run) or `thread` (a conversation's or a
   * managed thread's own agent). */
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
    helpMode?: "en" | "fr"
    /** The user's hands are needed on the asking thread's screen. */
    screen?: boolean
    signIn?: { origin: string; report: string; recovery?: string }
  }
}

/** Whether a request is this conversation's: asked by its own agent, or by
 * a member of one of its councils. */
export function askedOf(question: Question, threadId: string): boolean {
  return question.threadId === threadId || question.coordinator === threadId
}

/** A request no longer waiting: what became of the user's answer. */
export type SettledQuestion = Omit<Question, "expiresAt"> & {
  state: string
  answer: string | null
  answeredAt: number | null
}

const SETTLED_LABEL: Record<string, string> = {
  sending: "Reprise en cours",
  resumed: "Agent relancé",
  failed: "Reprise non confirmée — vérifiez le fil",
  rejected: "Refusée",
  expired: "Expirée",
}

const SETTLED_LABEL_EN: Record<string, string> = {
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

function settledSummary(q: SettledQuestion): string {
  const help = q.spec.helpMode
  const en = help === "en"
  if (q.state === "failed" || q.state === "sending" || !q.answer) {
    if (help && q.state === "rejected") return en ? "Cancelled" : "Annulée"
    if (en) return SETTLED_LABEL_EN[q.state] ?? "Unknown status"
    return SETTLED_LABEL[q.state] ?? "État inconnu"
  }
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
  /** Requests whose screen the user took and gave back: the card now asks
   * whether what was needed is done. */
  handedBack: readonly string[]
  open: (threadId?: string) => void
  defer: () => void
  claim: () => Promise<void>
  /** The user is reading these requests where they stand: no popup. */
  markShown: (ids: string[]) => void
  /** Hands the user the asking thread's screen, over everything. */
  takeScreen: (question: Question) => void
  answered: (id: string, receipt?: string) => void
}

const Inbox = createContext<InboxValue>({
  pending: [],
  visible: [],
  revision: 0,
  handedBack: [],
  open: () => {},
  defer: () => {},
  claim: async () => {},
  markShown: () => {},
  takeScreen: () => {},
  answered: () => {},
})
export const useQuestions = () => useContext(Inbox)

export function QuestionsProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Question[]>([])
  const [shown, setShown] = useState<string[]>([])
  const [revision, setRevision] = useState(0)
  const [receipt, setReceipt] = useState("")
  useEffect(() => {
    if (!receipt) return
    const timer = setTimeout(() => setReceipt(""), 6500)
    return () => clearTimeout(timer)
  }, [receipt])
  const [takeover, setTakeover] = useState<Takeover>(null)
  const [handedBack, setHandedBack] = useState<string[]>([])
  const { subscribe, reconnects } = useEventStream(true)
  const version = useRef(0)
  const sync = useCallback(async (claim: boolean) => {
    const seq = ++version.current
    const response = await api<{ questions: Question[]; claimed: string[] }>(
      claim ? "/api/questions/claim" : "/api/questions",
      { method: claim ? "POST" : "GET" },
    )
    if (!Array.isArray(response.questions)) return
    if (seq === version.current) {
      setPending(response.questions)
      setRevision((count) => count + 1)
    }
    if (claim && response.claimed?.length)
      setShown((ids) => [...ids, ...response.claimed])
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
    document.addEventListener("visibilitychange", refresh)
    return () => {
      unsubscribe()
      document.removeEventListener("visibilitychange", refresh)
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
  // The card leaves the conversation once the answer is accepted: what
  // became of it is the thread's own continuation message and the request
  // center's history — never a stuck box at the bottom of the chat.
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
        handedBack,
        claim,
        markShown,
        answered,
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
      <output className="ob-private-receipt" aria-live="polite">
        {receipt}
      </output>
      {takeover ? (
        <ScreenTakeover
          sessionId={takeover.question.threadId}
          title={takeover.question.spec.title}
          onClose={() => {
            // The screen is back with the agent; the request's card now
            // asks whether what was needed is done.
            setHandedBack((ids) =>
              ids.includes(takeover.question.id)
                ? ids
                : [...ids, takeover.question.id],
            )
            setTakeover(null)
          }}
        />
      ) : null}
    </Inbox.Provider>
  )
}

export function ThreadQuestions({ threadId }: { threadId: string }) {
  const { pending, open } = useQuestions()
  const own = pending.filter((q) => askedOf(q, threadId))
  if (!own.length) return null
  return (
    <Button size="small" variant="outlined" onClick={() => open(threadId)}>
      {own.some((q) => q.source === "thread")
        ? "Répondre à la demande"
        : "Répondre à l’automatisation"}{" "}
      ({own.length})
    </Button>
  )
}

/** The open conversation's requests — its own agent's and its councils'
 * members' — answered in place at the end of its log. Reading a card is
 * seeing it: it is marked shown so the notification popup does not repeat
 * it. An answered card leaves at once; the answer's readable trace is the
 * thread's own continuation message. */
export function ThreadQuestionCards({ threadId }: { threadId: string }) {
  const { pending, markShown } = useQuestions()
  const own = pending.filter((q) => askedOf(q, threadId))
  const key = own.map((q) => q.id).join("\n")
  useEffect(() => {
    if (key) markShown(key.split("\n"))
  }, [key, markShown])
  if (!own.length) return null
  return (
    <div className="ob-thread-questions">
      {own.map((q) => (
        <QuestionCard key={q.id} item={q} />
      ))}
    </div>
  )
}

/** The thread list's mark: this conversation waits for the user — its own
 * request, or one of its councils' members'. */
export function ThreadWaitingMark({ threadId }: { threadId: string }) {
  const { pending } = useQuestions()
  if (!pending.some((q) => askedOf(q, threadId))) return null
  return (
    <span
      className="ob-waiting-dot"
      role="img"
      aria-label="En attente de votre réponse"
    />
  )
}

/** What a screen request's "done" answer says: the agent is told the user
 * took the screen and reports it done — and to check before going on. */
const SCREEN_DONE_TEXT =
  "L’utilisateur a pris l’écran et indique avoir fait ce qui était demandé."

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
  const { answered, takeScreen, handedBack } = useQuestions()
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
  const en = help === "en"
  const when = (value: number) => formatQuestionWhen(value, en)
  const inCenter = !!onScreen
  const Icon = approval ? LockIcon : HelpIcon
  // Only fold a standalone digest after the context separator, never prose.
  const digest = inCenter && spec.context?.match(/ · ([a-f0-9]{64})$/i)
  const followUp =
    inCenter && approval ? spec.question.search(/\? (?=\p{Lu})/u) : -1
  // A screen request is answered by what the user did, not in words.
  const screen = spec.screen === true
  const free = !screen && (spec.kind === "information" || choice === -1)
  const guard = item.source === "cron" && /^plugin:.+:guard$/.test(item.label)
  const gaveBack = screen && handedBack.includes(item.id)
  if (spec.signIn)
    return (
      <SecureSignIn
        key={item.id}
        item={item}
        site={spec.signIn}
        answered={answered}
        onOpenThread={onOpenThread}
      />
    )
  async function send(
    action: "approve" | "reject" | "reply" | "choice",
    index = choice,
  ) {
    if (busy) return
    setBusy(true)
    setPendingAction(
      action === "choice" ? index : action === "reject" ? "reject" : null,
    )
    setError("")
    try {
      const body =
        action === "reply"
          ? { action, text: screen ? SCREEN_DONE_TEXT : text }
          : action === "choice"
            ? { action, index }
            : { action }
      await api(`/api/questions/${item.id}/answer`, {
        method: "POST",
        body: JSON.stringify(body),
      })
      answered(item.id)
    } catch (e) {
      if (e instanceof ApiHttpError && (e.status === 409 || e.status === 404))
        answered(item.id)
      else
        setError(
          en
            ? "Couldn't send your answer. Please try again."
            : e instanceof Error
              ? e.message
              : "Envoi impossible",
        )
    } finally {
      setBusy(false)
      setPendingAction(null)
    }
  }
  return (
    <article className="ob-question" aria-labelledby={name} lang={help}>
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
                Empreinte <code>{digest[1]?.slice(0, 8)}…</code>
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
              onClick={() => void send("choice", i)}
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
          <legend>Votre choix</legend>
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
                {spec.recommended === i + 1 ? " · Recommandé" : ""}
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
              Autre réponse
            </label>
          )}
        </fieldset>
      )}
      {free && (
        <label>
          Votre réponse (sans mot de passe ni clé)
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
          {approval ? "Autorisation limitée à cette action. " : ""}
          {screen
            ? "L’agent a arrêté son travail sur cet écran et attend. "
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
              Je ne peux pas
            </Button>
            {/* What was needed is done — said only once the screen was
                taken and given back. */}
            <Button
              variant="contained"
              disabled={busy || !gaveBack}
              onClick={() => void send("reply")}
            >
              {busy ? "Envoi…" : THREADS_UI.screenDoneYours}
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
                ? "Refuser"
                : "Arrêter cette exécution"}
            </Button>
            <Button
              variant="contained"
              disabled={
                busy || (!approval && (free ? !text.trim() : choice === null))
              }
              onClick={() =>
                void send(approval ? "approve" : free ? "reply" : "choice")
              }
            >
              {busy
                ? "Envoi…"
                : approval
                  ? "Approuver une fois"
                  : "Envoyer la réponse"}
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
  const inbox = useQuestions()
  const [view, setView] = useState(tab)
  const title = useId()
  useEffect(() => {
    if (open) setView(tab)
  }, [open, tab])
  const close = () => {
    // Nothing stays claimed: a request left unanswered keeps its badge.
    inbox.defer()
    onClose()
  }
  const jump = onOpenThread
    ? (id: string) => {
        close()
        onOpenThread(id)
      }
    : undefined
  return (
    <AccessibleDialog
      open={open}
      onClose={close}
      aria-labelledby={title}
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
          <h2 id={title}>Demandes des agents</h2>
          <button type="button" aria-label="Fermer" onClick={close}>
            <CloseIcon width={20} height={20} />
          </button>
        </div>
        <div className="ob-question-tabs">
          <button
            type="button"
            aria-pressed={view === "pending"}
            onClick={() => setView("pending")}
          >
            À traiter ({inbox.pending.length})
          </button>
          <button
            type="button"
            aria-pressed={view === "history"}
            onClick={() => setView("history")}
          >
            Historique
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
              <p>Aucune demande en attente.</p>
            )
          ) : (
            <QuestionHistory onOpenThread={jump} />
          )}
        </div>
      </div>
    </AccessibleDialog>
  )
}

function QuestionHistory({
  onOpenThread,
}: {
  onOpenThread?: (id: string) => void
}) {
  const { revision } = useQuestions()
  const [rows, setRows] = useState<SettledQuestion[] | null>(null)
  const [failed, setFailed] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision reloads the settled requests after every inbox change
  useEffect(() => {
    let live = true
    api<{ items: SettledQuestion[] }>("/api/questions/history")
      .then((response) => {
        if (!live) return
        setRows(Array.isArray(response?.items) ? response.items : [])
        setFailed(false)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [revision])
  if (!rows) return <p>{failed ? "Historique indisponible." : "Chargement…"}</p>
  if (!rows.length) return <p>Aucune demande traitée pour l’instant.</p>
  return (
    <>
      {rows.map((q) => {
        const en = q.spec.helpMode === "en"
        return (
          <article
            className="ob-question ob-question-receipt"
            key={q.id}
            lang={q.spec.helpMode}
          >
            <div className="ob-request-note">
              {q.label} · {formatQuestionWhen(q.answeredAt ?? q.createdAt, en)}
            </div>
            <h3>{q.spec.title}</h3>
            <p>{q.spec.question}</p>
            <p>{settledSummary(q)}</p>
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
