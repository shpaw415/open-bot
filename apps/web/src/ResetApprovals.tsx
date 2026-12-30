import { sourceText } from "./translate"
import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import CheckBox from "@shpaw415/mui-lite/CheckBox"
import FormControlLabel from "@shpaw415/mui-lite/FormControlLabel"
import Snackbar from "@shpaw415/mui-lite/Snackbar"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useId, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import { useEventStream, useMobile } from "./hooks"
import Stack from "./stack"
import TextField from "./TextField"

type ApprovalSummary = {
  id: string
  kind: "reset" | "restore"
  backupId: string | null
  label: string
  status: string
  createdAt: number
  expiresAt: number
  attempts: number
  result: {
    state: "running" | "done" | "failed"
    error: string | null
    detail?: string | null
  } | null
}

function actionText(request: ApprovalSummary, tr = sourceText) {
  return request.kind === "restore"
    ? tr("restore this desktop from backup {0}", request.backupId ?? "")
    : tr("factory-reset this desktop")
}

function resultText(result: NonNullable<ApprovalSummary["result"]>, tr = sourceText) {
  if (result.state === "done") return `${tr.base === "fr" ? "Terminé" : "Finished"}: ${result.detail ?? (tr.base === "fr" ? "terminé" : "done")}`
  if (result.state === "failed")
    return `${tr.base === "fr" ? "Échec" : "Failed"}: ${result.error ?? tr("unknown error")}`
  return tr("Running…")
}

function formatRemaining(expiresAt: number, now: number) {
  const sec = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return m > 0 ? `${m}m ${s}s` : `${s}s`
}

export function ResetApprovals() {
  const { tr } = useDashboardText()
  const { subscribe } = useEventStream(true)
  const mobile = useMobile()
  const [request, setRequest] = useState<ApprovalSummary | null>(null)
  const [approvedOpId, setApprovedOpId] = useState<string | null>(null)
  const [password, setPassword] = useState("")
  const [preBackup, setPreBackup] = useState(true)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const titleId = useId()
  const [outcome, setOutcome] = useState<string | null>(null)
  const seen = useRef(new Set<string>())
  const recentResults = useRef(
    new Map<string, NonNullable<ApprovalSummary["result"]>>(),
  )

  // Recover any pending approval created before mount or across a page reload.
  useEffect(() => {
    let active = true
    api<{ requests?: ApprovalSummary[] }>("/api/reset-requests")
      .then((body) => {
        if (!active) return
        const pending = body.requests?.[0]
        if (pending?.id && !seen.current.has(pending.id)) {
          seen.current.add(pending.id)
          setRequest(pending)
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  // Live expiry countdown while a pending request dialog is open.
  useEffect(() => {
    if (!request || request.status !== "pending") return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [request])

  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "reset.request") {
        const summary = event.properties as ApprovalSummary | undefined
        if (!summary?.id || seen.current.has(summary.id)) return
        seen.current.add(summary.id)
        setRequest(summary)
        setApprovedOpId(null)
        setPassword("")
        setError("")
      }
      if (event.type === "reset.result") {
        const result = event.properties as
          | (ApprovalSummary["result"] & { id?: string; kind?: string })
          | undefined
        if (!result?.state) return
        if (result.id) recentResults.current.set(result.id, result)
        setOutcome(resultText(result, tr))
        setRequest((current) => {
          if (
            !current ||
            current.status !== "approved" ||
            current.result != null
          )
            return current
          if (approvedOpId && result.id && result.id !== approvedOpId)
            return current
          return { ...current, result }
        })
      }
    })
  }, [subscribe, approvedOpId])

  async function approve() {
    if (!request) return
    setError("")
    setBusy(true)
    try {
      const res = await api<{ opId?: string }>(
        `/api/reset-requests/${encodeURIComponent(request.id)}/approve`,
        {
          method: "POST",
          body: JSON.stringify({ password, backup: preBackup }),
        },
      )
      const opId = res.opId ?? null
      setApprovedOpId(opId)
      const earlyResult = opId
        ? (recentResults.current.get(opId) ?? null)
        : null
      setRequest((current) =>
        current
          ? {
              ...current,
              status: "approved",
              ...(earlyResult ? { result: earlyResult } : {}),
            }
          : current,
      )
      // Fallback check in case a fast-failing op completed before WS subscription caught it.
      if (opId && !earlyResult) {
        setTimeout(() => {
          void api<NonNullable<ApprovalSummary["result"]> & { id?: string }>(
            `/api/reset-ops/${encodeURIComponent(opId)}`,
          )
            .then((op) => {
              if (op.state === "done" || op.state === "failed") {
                setRequest((current) =>
                  current && current.status === "approved" && !current.result
                    ? { ...current, result: op }
                    : current,
                )
              }
            })
            .catch(() => {})
        }, 2000)
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("approval failed"))
    } finally {
      setBusy(false)
    }
  }

  async function deny() {
    if (!request) return
    setBusy(true)
    try {
      await api(`/api/reset-requests/${encodeURIComponent(request.id)}/deny`, {
        method: "POST",
      })
      setRequest(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("failed"))
    } finally {
      setBusy(false)
    }
  }

  const approved = request?.status === "approved"

  return (
    <>
      {request ? (
        <AccessibleDialog
          open
          uiProtected
          onClose={
            busy || !approved
              ? undefined
              : () => {
                  setRequest(null)
                }
          }
          aria-labelledby={titleId}
        >
          <DialogTitle id={titleId}>{tr.base === "fr" ? request.kind === "restore" ? "Confirmer la restauration du bureau" : "Confirmer la réinitialisation du bureau" : `Confirm desktop ${request.kind}`}</DialogTitle>
          <DialogContent>
            <Stack spacing={1.5} sx={{ mt: 0.5 }}>
              {error ? <Alert severity="error">{error}</Alert> : null}
              <Typography variant="body2">
                {tr("The desktop's agent requests permission to ")}{actionText(request, tr)}
                {tr(". This replaces or clears this desktop's files, packages, browser logins, private synced plugin databases, and personal memory")}
                {request.kind === "reset"
                  ? tr(" (media vault files and control-plane thread/cron metadata are also cleared and cannot be recovered from a desktop backup)")
                  : ""}
                {tr(". Enter your account password to allow it — without your password nothing happens.")}
              </Typography>
              {!approved ? (
                <Typography variant="caption" color="textSecondary">
                  {tr("Expires in ")}{formatRemaining(request.expiresAt, now)}.
                </Typography>
              ) : null}
              {approved ? (
                <Alert severity="info">
                  {tr("Approved. The desktop is being")}{" "}
                  {request.kind === "restore" ? tr.base === "fr" ? "restauré" : "restored" : tr.base === "fr" ? "réinitialisé" : "reset"}.
                  {request.result
                    ? ` ${resultText(request.result, tr)}`
                    : tr(" This can take a few minutes.")}
                </Alert>
              ) : (
                <>
                  <TextField
                    label={tr("Account password")}
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    autoFocus
                    onChange={(event) => setPassword(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (!event.isTrusted) return
                      if (event.key === "Enter" && password && !busy)
                        void approve()
                    }}
                  />
                  <FormControlLabel
                    control={
                      <CheckBox
                        checked={preBackup}
                        onChange={(event) =>
                          setPreBackup(event.currentTarget.checked)
                        }
                      />
                    }
                    label={tr("Back up current state first (recommended)")}
                  />
                </>
              )}
            </Stack>
          </DialogContent>
          <DialogActions>
            {approved ? (
              <Button variant="contained" onClick={() => setRequest(null)}>
                {tr("Close")}
              </Button>
            ) : (
              <>
                <Button
                  variant="text"
                  disabled={busy}
                  onClick={() => void deny()}
                >
                  {tr("Deny")}
                </Button>
                <Button
                  variant="contained"
                  color="error"
                  disabled={busy || !password}
                  onClick={(e) => {
                    if (!e.isTrusted) return
                    void approve()
                  }}
                >
                  {tr("Approve")}
                </Button>
              </>
            )}
          </DialogActions>
        </AccessibleDialog>
      ) : null}
      <Snackbar
        open={outcome != null}
        autoHideDuration={10000}
        onClose={() => setOutcome(null)}
        position={mobile ? "bottom-center" : "bottom-left"}
        message={outcome ?? ""}
      />
    </>
  )
}
