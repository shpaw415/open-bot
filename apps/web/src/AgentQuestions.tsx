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
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { ApiHttpError, api } from "./api"
import { ChatMarkdown } from "./chat-markdown"
import { formatFrWhen } from "./dashboard-data"
import { useEventStream } from "./hooks"
import { ScreenTakeover } from "./ScreenView"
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
    /** The user's hands are needed on the asking thread's screen. */
    screen?: boolean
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

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max)}…` : value

/** What the user answered on this visit: a card answered in place leaves a
 * line behind instead of vanishing from the conversation. */
export type AnswerReceipt = {
  id: string
  threadId: string
  /** The conversation the request was shown in (its coordinator's, if any). */
  owner: string
  title: string
  text: string
}

/** A screen the user was handed for a request, and gave back. */
type Takeover = { question: Question } | null

type InboxValue = {
  pending: Question[]
  /** Pending requests claimed since the last visit: the popup's list. */
  visible: Question[]
  receipts: AnswerReceipt[]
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
  answered: (id: string, text?: string) => void
}

const Inbox = createContext<InboxValue>({
  pending: [],
  visible: [],
  receipts: [],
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
  const [receipts, setReceipts] = useState<AnswerReceipt[]>([])
  const [revision, setRevision] = useState(0)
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
  function answered(id: string, text = "") {
    const request = pending.find((q) => q.id === id)
    version.current++
    setPending((items) => items.filter((q) => q.id !== id))
    setShown((ids) => ids.filter((key) => key !== id))
    setRevision((count) => count + 1)
    if (request)
      setReceipts((rows) =>
        [
          ...rows.filter((row) => row.id !== id),
          {
            id,
            threadId: request.threadId,
            owner: request.coordinator ?? request.threadId,
            title: request.spec.title,
            text,
          },
        ].slice(-20),
      )
    void sync(false).catch(() => {})
  }
  return (
    <Inbox.Provider
      value={{
        pending,
        visible: pending.filter((q) => shown.includes(q.id)),
        receipts,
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
 * members' — answered in place at the end of its log, with what was
 * answered on this visit. Reading a card is seeing it: it is marked shown
 * so the notification popup does not repeat it. */
export function ThreadQuestionCards({ threadId }: { threadId: string }) {
  const { pending, receipts, markShown } = useQuestions()
  const own = pending.filter((q) => askedOf(q, threadId))
  const key = own.map((q) => q.id).join("\n")
  useEffect(() => {
    if (key) markShown(key.split("\n"))
  }, [key, markShown])
  const done = receipts.filter(
    (row) => row.owner === threadId || row.threadId === threadId,
  )
  if (!own.length && !done.length) return null
  return (
    <div className="ob-thread-questions">
      {own.map((q) => (
        <QuestionCard key={q.id} item={q} />
      ))}
      {done.map((row) => (
        <article className="ob-question ob-question-receipt" key={row.id}>
          <Typography variant="subtitle1" component="h3">
            {row.title}
          </Typography>
          <p>Votre réponse : {row.text}</p>
        </article>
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
  const [error, setError] = useState("")
  const approval = spec.kind === "approval"
  // A screen request is answered by what the user did, not in words.
  const screen = spec.screen === true
  const free = !screen && (spec.kind === "information" || choice === -1)
  const gaveBack = screen && handedBack.includes(item.id)
  // What the user said, for the line the card leaves behind; a long reply
  // keeps its first characters.
  const said = (action: "approve" | "reject" | "reply" | "choice") =>
    action === "approve"
      ? "approuvé une fois"
      : action === "reject"
        ? "refusé"
        : action === "choice"
          ? (spec.options[choice ?? -1] ?? "")
          : screen
            ? "l’écran a été pris puis rendu"
            : clip(text.trim(), 200)
  async function send(action: "approve" | "reject" | "reply" | "choice") {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const body =
        action === "reply"
          ? { action, text: screen ? SCREEN_DONE_TEXT : text }
          : action === "choice"
            ? { action, index: choice }
            : { action }
      await api(`/api/questions/${item.id}/answer`, {
        method: "POST",
        body: JSON.stringify(body),
      })
      answered(item.id, said(action))
    } catch (e) {
      if (e instanceof ApiHttpError && (e.status === 409 || e.status === 404))
        answered(item.id)
      else setError(e instanceof Error ? e.message : "Envoi impossible")
    } finally {
      setBusy(false)
    }
  }
  return (
    <article className="ob-question">
      <Typography variant="caption" color="textSecondary">
        {item.label} · {formatFrWhen(item.createdAt)}
      </Typography>
      <Typography variant="subtitle1" component="h3">
        {spec.title}
      </Typography>
      {spec.context && (
        <div className="ob-md">
          <ChatMarkdown text={spec.context} />
        </div>
      )}
      <strong>{spec.question}</strong>
      {spec.kind === "decision" && (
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
          <label>
            <input
              type="radio"
              name={name}
              checked={choice === -1}
              onChange={() => setChoice(-1)}
            />
            Autre réponse
          </label>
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
      <Typography variant="caption" color="textSecondary">
        {approval ? "Autorisation limitée à cette action. " : ""}
        {screen ? "L’agent a arrêté son travail sur cet écran et attend. " : ""}
        Expire le {formatFrWhen(item.expiresAt)}.
      </Typography>
      {error && <div role="alert">{error}</div>}
      <footer>
        {onOpenThread && (
          <Button
            size="small"
            disabled={busy}
            onClick={() => onOpenThread(item.coordinator ?? item.threadId)}
          >
            Ouvrir le fil
          </Button>
        )}
        {screen ? (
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
      slotProps={{ paper: { style: { width: "min(720px, 94vw)" } } }}
    >
      <DialogTitle id={title}>Demandes des agents</DialogTitle>
      <DialogContent>
        <div className="ob-question-tabs">
          <Button
            size="small"
            aria-pressed={view === "pending"}
            variant={view === "pending" ? "contained" : "text"}
            onClick={() => setView("pending")}
          >
            À traiter ({inbox.pending.length})
          </Button>
          <Button
            size="small"
            aria-pressed={view === "history"}
            variant={view === "history" ? "contained" : "text"}
            onClick={() => setView("history")}
          >
            Historique
          </Button>
        </div>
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
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>Fermer</Button>
      </DialogActions>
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
      {rows.map((q) => (
        <article className="ob-question ob-question-receipt" key={q.id}>
          <Typography variant="caption" color="textSecondary">
            {q.label} · {formatFrWhen(q.answeredAt ?? q.createdAt)}
          </Typography>
          <Typography variant="subtitle1" component="h3">
            {q.spec.title}
          </Typography>
          <p>{q.spec.question}</p>
          <p>
            {q.state === "failed" || q.state === "sending" || !q.answer
              ? (SETTLED_LABEL[q.state] ?? "État inconnu")
              : `Réponse : ${q.answer}`}
          </p>
          {onOpenThread && (
            <Button
              size="small"
              onClick={() => onOpenThread(q.coordinator ?? q.threadId)}
            >
              Ouvrir le fil
            </Button>
          )}
        </article>
      ))}
    </>
  )
}
