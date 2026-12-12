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
import { ApiHttpError, api } from "./api"
import { formatFrWhen } from "./dashboard-data"
import { useEventStream } from "./hooks"

export type Question = {
  id: string
  label: string
  threadId: string
  createdAt: number
  expiresAt: number
  spec: {
    kind: "approval" | "decision" | "information"
    title: string
    context: string
    question: string
    options: string[]
    recommended: number | null
  }
}

const Inbox = createContext({
  pending: [] as Question[],
  visible: [] as Question[],
  open: (_threadId?: string) => {},
  defer: () => {},
  claim: async () => {},
  answered: (_id: string) => {},
})
export const useQuestions = () => useContext(Inbox)

export function QuestionsProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Question[]>([])
  const [shown, setShown] = useState<string[]>([])
  const { subscribe } = useEventStream(true)
  const version = useRef(0)
  const sync = useCallback(async (claim: boolean) => {
    const seq = ++version.current
    const response = await api<{ questions: Question[]; claimed: string[] }>(
      claim ? "/api/questions/claim" : "/api/questions",
      { method: claim ? "POST" : "GET" },
    )
    if (!Array.isArray(response.questions)) return
    if (seq === version.current) setPending(response.questions)
    if (claim && response.claimed?.length)
      setShown((ids) => [...ids, ...response.claimed])
  }, [])
  const claim = useCallback(() => sync(true), [sync])
  useEffect(() => {
    const refresh = () => void sync(false).catch(() => {})
    refresh()
    return subscribe(({ type }) => {
      if (
        type === "questions.changed" ||
        type === "cron.changed" ||
        type === "opencode.up" ||
        type === "opencode.down"
      )
        refresh()
    })
  }, [subscribe, sync])
  function answered(id: string) {
    version.current++
    setPending((items) => items.filter((q) => q.id !== id))
    setShown((ids) => ids.filter((key) => key !== id))
    void sync(false).catch(() => {})
  }
  return (
    <Inbox.Provider
      value={{
        pending,
        visible: pending.filter((q) => shown.includes(q.id)),
        claim,
        answered,
        open: (threadId) => {
          const items = pending.filter(
            (q) => !threadId || q.threadId === threadId,
          )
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
    </Inbox.Provider>
  )
}

export function ThreadQuestions({ threadId }: { threadId: string }) {
  const { pending, open } = useQuestions()
  const count = pending.filter((q) => q.threadId === threadId).length
  if (!count) return null
  return (
    <Button size="small" variant="outlined" onClick={() => open(threadId)}>
      Répondre à l’automatisation ({count})
    </Button>
  )
}

export function QuestionCard({
  item,
  onOpenThread,
}: {
  item: Question
  onOpenThread?: (id: string) => void
}) {
  const { answered } = useQuestions()
  const { spec } = item
  const name = useId()
  const [choice, setChoice] = useState<number | null>(null)
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const approval = spec.kind === "approval"
  const free = spec.kind === "information" || choice === -1
  async function send(action: "approve" | "reject" | "reply" | "choice") {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const body =
        action === "reply"
          ? { action, text }
          : action === "choice"
            ? { action, index: choice }
            : { action }
      await api(`/api/questions/${item.id}/answer`, {
        method: "POST",
        body: JSON.stringify(body),
      })
      answered(item.id)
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
      {spec.context && <p>{spec.context}</p>}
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
        {approval ? "Autorisation limitée à cette action. " : ""}Expire le{" "}
        {formatFrWhen(item.expiresAt)}.
      </Typography>
      {error && <div role="alert">{error}</div>}
      <footer>
        {onOpenThread && (
          <Button
            size="small"
            disabled={busy}
            onClick={() => onOpenThread(item.threadId)}
          >
            Ouvrir le fil
          </Button>
        )}
        <Button
          color="error"
          disabled={busy}
          onClick={() => void send("reject")}
        >
          {approval ? "Refuser" : "Arrêter cette exécution"}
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
      </footer>
    </article>
  )
}
