import Button from "@shpaw415/mui-lite/Button"
import { useLayoutEffect, useRef, useState } from "react"
import AccessibleDialog, { DialogActions, DialogContent, DialogTitle } from "./AccessibleDialog"
import type { MessageReview } from "./thread-queue"

type Pending = MessageReview & { decide: (approved: boolean) => void }

export function useMessageReview(sessionId: string, validate: (text: string) => string | null, fr: boolean) {
  const [pending, setPending] = useState<Pending | null>(null)
  const active = useRef<Pending | null>(null)
  const latest = useRef(validate)
  useLayoutEffect(() => { latest.current = validate })
  const visit = useRef<{ id: string } | null>(null)
  useLayoutEffect(() => {
    visit.current = { id: sessionId }
    return () => {
      visit.current = null
      active.current?.decide(false)
    }
  }, [sessionId])

  function guard(expected = sessionId) {
    const start = visit.current
    return {
      current: () => start?.id === expected && start === visit.current,
      validate: (text: string) => latest.current(text),
      review: (proposal: MessageReview) => new Promise<boolean>((resolve) => {
        if (active.current) return resolve(false)
        const request: Pending = {
          ...proposal,
          decide(approved) {
            if (active.current !== request) return
            active.current = null
            setPending(null)
            resolve(approved)
          },
        }
        active.current = request
        setPending(request)
      }),
    }
  }

  const title = fr ? "Vérifier le message" : "Review message"
  const issue = pending && validate(pending.text)
  const dialog = pending && (
    <AccessibleDialog open uiProtected aria-label={title} onClose={() => pending.decide(false)}>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <div style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
          <ul>{pending.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
          <h3>{fr ? "Message original" : "Original message"}</h3>
          <p dir="auto">{pending.original}</p>
          <h3>{fr ? "Message proposé" : "Proposed message"}</h3>
          <p dir="auto">{pending.text}</p>
          {issue !== null && <p role="alert">{issue}</p>}
        </div>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => pending.decide(false)}>{fr ? "Annuler" : "Cancel"}</Button>
        <Button
          disabled={issue !== null}
          onClick={(e) => {
            if (!e.isTrusted) return
            pending.decide(true)
          }}
        >
          {fr ? "Approuver la proposition" : "Approve proposed message"}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
  return { guard, dialog, reviewing: Boolean(pending) }
}
