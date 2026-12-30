import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useId, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { QuestionCard, questionListLabel, useQuestions } from "./AgentQuestions"
import { api } from "./api"
import { ChatMarkdown } from "./chat-markdown"
import { formatFrWhen } from "./dashboard-data"
import { overlayDepth } from "./dialog-a11y"
import { useEventStream } from "./hooks"
import { ChatIcon } from "./icons"

export type CronResult = {
  id: string
  jobId: string
  jobName: string
  summary: string
  createdAt: number
  deliverySessionId?: string | null
}

export function CronResultsDialog({
  results,
  onClose,
  onOpenThread,
  latest = false,
}: {
  results: CronResult[]
  onClose: () => void
  onOpenThread?: (id: string) => void
  latest?: boolean
}) {
  const { tr } = useDashboardText()
  const titleId = useId()
  const inbox = useQuestions()
  const questions = latest ? inbox.visible : []
  const handleClose = () => {
    if (inbox.inFlight > 0) return
    onClose()
  }
  return (
    <AccessibleDialog
      open
      uiProtected={questions.length > 0}
      onClose={handleClose}
      aria-labelledby={titleId}
      slotProps={{ paper: { style: { width: "min(720px, 94vw)" } } }}
    >
      <DialogTitle id={titleId}>
        {questions.length
          ? questionListLabel(questions, tr("Votre réponse est nécessaire"), tr)
          : latest
            ? tr("Nouveaux résultats des automatisations")
            : tr("Résultat")}
      </DialogTitle>
      <DialogContent>
        {questions.map((item) => (
          <QuestionCard
            key={item.id}
            item={item}
            onOpenThread={
              onOpenThread
                ? (id) => {
                    onClose()
                    onOpenThread(id)
                  }
                : undefined
            }
          />
        ))}
        {latest && results.length ? (
          <Typography variant="body2" color="textSecondary" aria-live="polite">
            {results.length === 1
              ? tr("1 résultat")
              : tr("{0} résultats", results.length)}
            {tr(" · Historique : Automatisations → Résultats récents")}
          </Typography>
        ) : null}
        {results.map((result) => (
          <article className="ob-cron-result" key={result.id}>
            <header>
              <div>
                <Typography variant="subtitle1" component="h3">
                  {result.jobName}
                </Typography>
                <Typography variant="caption" color="textSecondary">
                  {formatFrWhen(result.createdAt, tr)}
                </Typography>
              </div>
              {result.deliverySessionId && onOpenThread ? (
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<ChatIcon />}
                  onClick={() => {
                    onClose()
                    if (result.deliverySessionId)
                      onOpenThread(result.deliverySessionId)
                  }}
                >
                  {tr("Ouvrir le fil")}
                </Button>
              ) : null}
            </header>
            <div className="ob-md">
              <ChatMarkdown text={result.summary} />
            </div>
          </article>
        ))}
      </DialogContent>
      <DialogActions>
        <Button
          variant="contained"
          disabled={inbox.inFlight > 0}
          onClick={handleClose}
        >
          {questions.some((q) => q.source !== "display") ? tr("Décider plus tard") : tr("Fermer")}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

/** One consumer per signed-in shell, even with two panes. Only the server
 * decides what's new; this list lives exactly as long as the open dialog. */
export function NewCronResults({
  onOpenThread,
}: {
  onOpenThread: (id: string) => void
}) {
  const [results, setResults] = useState<CronResult[]>([])
  const dialogOpen = useRef(false)
  const inbox = useQuestions()
  const claimQuestions = inbox.claim
  dialogOpen.current = results.length > 0 || inbox.visible.length > 0
  const { subscribe } = useEventStream(true)

  useEffect(() => {
    let disposed = false
    let busy = false
    let queued = false
    let timer: ReturnType<typeof setTimeout>

    async function claim() {
      if (disposed || document.hidden || !document.hasFocus()) return
      if (busy) {
        queued = true
        return
      }
      // Don't consume a visit behind a form or another open overlay.
      if (overlayDepth() > (dialogOpen.current ? 1 : 0)) {
        timer = setTimeout(claim, 1000)
        return
      }
      busy = true
      try {
        void claimQuestions().catch(() => {})
        const batch = await api<CronResult[]>("/api/cron/notices/claim", {
          method: "POST",
        })
        if (!disposed && Array.isArray(batch) && batch.length) {
          setResults((open) => [...open, ...batch])
        }
      } catch {
        // Check again on the next foreground visit or stream recovery.
      } finally {
        busy = false
        if (queued && !disposed) {
          queued = false
          schedule()
        }
      }
    }
    function schedule() {
      clearTimeout(timer)
      timer = setTimeout(claim, 100)
    }
    const unsubscribe = subscribe(({ type, properties }) => {
      // The hub sends one of up/down on attach, even for a sleeping desktop.
      if (type === "opencode.up" || type === "opencode.down") schedule()
      if (type === "questions.changed") schedule()
      if (
        type === "cron.notices" &&
        !(properties as { viewed?: boolean })?.viewed
      )
        schedule()
    })
    schedule()
    document.addEventListener("visibilitychange", schedule)
    window.addEventListener("focus", schedule)
    window.addEventListener("online", schedule)
    return () => {
      disposed = true
      clearTimeout(timer)
      unsubscribe()
      document.removeEventListener("visibilitychange", schedule)
      window.removeEventListener("focus", schedule)
      window.removeEventListener("online", schedule)
    }
  }, [subscribe, claimQuestions])

  return results.length || inbox.visible.length ? (
    <CronResultsDialog
      latest
      results={results}
      onClose={() => {
        setResults([])
        inbox.defer()
      }}
      onOpenThread={onOpenThread}
    />
  ) : null
}
