import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Snackbar from "@shpaw415/mui-lite/Snackbar"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useId, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { ApiHttpError, api } from "./api"
import { useEventStream, useMobile } from "./hooks"
import Stack from "./stack"
import TextField from "./TextField"

export type PluginTrustRequestSummary = {
  id: string
  pluginId: string
  pluginName: string
  version: string
  securityStatus: string | null
  recommendedVerdict: "trustworthy" | "untrustworthy"
  analysis: string
  suggestedReason: string | null
  currentTrust: { trustworthy: number; untrustworthy: number } | null
  status: "pending" | "submitted" | "dismissed" | "expired"
  submittedVerdict: "trustworthy" | "untrustworthy" | null
  createdAt: number
  expiresAt: number
}

export function PluginTrustRequests({
  fr = false,
  onOpenPolicies,
}: {
  fr?: boolean
  onOpenPolicies?: () => void
}) {
  const { subscribe } = useEventStream(true)
  const mobile = useMobile()
  const [queue, setQueue] = useState<PluginTrustRequestSummary[]>([])
  const [verdict, setVerdict] = useState<"trustworthy" | "untrustworthy">(
    "trustworthy",
  )
  const [reason, setReason] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [needsKey, setNeedsKey] = useState(false)
  const [toast, setToast] = useState("")
  const titleId = useId()
  const mountedRef = useRef(true)

  const current = queue[0] ?? null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Sync editor fields whenever the active request changes.
  useEffect(() => {
    if (!current) return
    setVerdict(current.recommendedVerdict)
    setReason(current.suggestedReason ?? "")
    setError("")
    setNeedsKey(false)
  }, [current?.id])

  // Recover pending agent trust requests across reloads.
  useEffect(() => {
    let active = true
    api<{ requests?: PluginTrustRequestSummary[] }>("/api/plugins/trust-requests")
      .then((body) => {
        if (!active || !body.requests?.length) return
        setQueue((prev) => {
          const seen = new Set(prev.map((item) => item.id))
          const next = [...prev]
          for (const item of body.requests ?? []) {
            if (item.status === "pending" && !seen.has(item.id)) {
              seen.add(item.id)
              next.push(item)
            }
          }
          return next
        })
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "plugin.trustRequest") {
        const req = event.properties as PluginTrustRequestSummary | undefined
        if (!req?.id || req.status !== "pending") return
        setQueue((prev) => {
          const filtered = prev.filter(
            (item) =>
              item.id !== req.id &&
              !(
                item.pluginId === req.pluginId && item.version === req.version
              ),
          )
          return [req, ...filtered]
        })
      }
      if (event.type === "plugin.trustRequestResolved") {
        const props = event.properties as { id?: string } | undefined
        if (!props?.id) return
        setQueue((prev) => prev.filter((item) => item.id !== props.id))
      }
    })
  }, [subscribe])

  function removeFromQueue(id: string) {
    setQueue((prev) => prev.filter((item) => item.id !== id))
  }

  async function handleSubmit() {
    if (!current) return
    setBusy(true)
    setError("")
    setNeedsKey(false)
    try {
      await api(
        `/api/plugins/trust-requests/${encodeURIComponent(current.id)}/submit`,
        {
          method: "POST",
          body: JSON.stringify({
            verdict,
            ...(verdict === "untrustworthy" ? { reason: reason.trim() } : {}),
          }),
        },
      )
      if (!mountedRef.current) return
      removeFromQueue(current.id)
      setToast(
        verdict === "trustworthy"
          ? fr
            ? `Avis publié : ${current.pluginName} v${current.version} marqué comme fiable.`
            : `Rating published: marked ${current.pluginName} v${current.version} as trustworthy.`
          : fr
            ? `Signalement publié pour ${current.pluginName} v${current.version}.`
            : `Warning published for ${current.pluginName} v${current.version}.`,
      )
    } catch (caught) {
      if (!mountedRef.current) return
      if (caught instanceof ApiHttpError) {
        const code = String(caught.body?.code ?? "")
        if (code === "marketplace_key_required") {
          setNeedsKey(true)
          setError(
            fr
              ? "Ajoutez votre clé API marketplace personnelle dans Politiques → Compte marketplace pour publier votre avis."
              : "Link your personal marketplace API key under Policies → Marketplace account to publish your rating.",
          )
        } else if (code === "self_vote_forbidden") {
          setError(
            fr
              ? "L’auteur d’une extension ne peut pas noter sa propre extension."
              : "Plugin authors cannot rate their own plugin.",
          )
        } else if (code === "migration_missing") {
          setError(
            fr
              ? "Les avis communautaires sont temporairement indisponibles."
              : "Community ratings are temporarily unavailable.",
          )
        } else if (code === "trust_rate_limit") {
          setError(
            fr
              ? "Trop de modifications de vote en peu de temps. Réessayez plus tard."
              : "Too many rating updates — please try again later.",
          )
        } else {
          setError(caught.message)
        }
      } else {
        setError(
          caught instanceof Error
            ? caught.message
            : fr
              ? "Impossible de publier votre avis."
              : "Could not publish your rating.",
        )
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  async function handleDismiss() {
    if (!current) return
    setBusy(true)
    setError("")
    try {
      await api(
        `/api/plugins/trust-requests/${encodeURIComponent(current.id)}/dismiss`,
        { method: "POST" },
      )
    } catch {
      // Dismiss locally even if already expired.
    } finally {
      if (mountedRef.current) {
        setBusy(false)
        removeFromQueue(current.id)
      }
    }
  }

  const trimmedReasonLen = reason.trim().length
  const canSubmit =
    !busy && (verdict === "trustworthy" || trimmedReasonLen >= 10)

  return (
    <>
      {current ? (
        <AccessibleDialog
          open
          uiProtected
          fullScreen={mobile}
          fullWidth
          suspendEscape={busy}
          onClose={() => !busy && void handleDismiss()}
          aria-labelledby={titleId}
        >
          <DialogTitle id={titleId}>
            {fr
              ? `Évaluer la fiabilité de ${current.pluginName} ?`
              : `Rate trustworthiness of ${current.pluginName}?`}
          </DialogTitle>
          <DialogContent>
            <Stack spacing={2}>
              <Typography variant="body2" color="textSecondary">
                {fr
                  ? `Votre agent a analysé l’extension installée ${current.pluginName} (v${current.version}) et vous propose de partager votre avis communautaire sur le marketplace.`
                  : `Your agent analyzed the installed plugin ${current.pluginName} (v${current.version}) and asks whether you want to publish a community trust rating on the marketplace.`}
              </Typography>

              {current.securityStatus === "unreviewed" ? (
                <Alert severity="warning">
                  {fr
                    ? "Cette version est trop volumineuse pour l’analyse IA automatique du marketplace (« non vérifiée »). Votre avis aide les autres utilisateurs d’open-bot."
                    : "This release was too large for the marketplace's automated AI review (“unreviewed”). Your rating helps other open-bot users."}
                </Alert>
              ) : null}

              {current.currentTrust ? (
                <Typography variant="caption" color="textSecondary">
                  {fr
                    ? `Avis actuels sur v${current.version} : 👍 ${current.currentTrust.trustworthy} fiable · 🚩 ${current.currentTrust.untrustworthy} non fiable`
                    : `Current ratings on v${current.version}: 👍 ${current.currentTrust.trustworthy} trustworthy · 🚩 ${current.currentTrust.untrustworthy} not trustworthy`}
                </Typography>
              ) : null}

              <Box
                role="region"
                aria-label={
                  fr ? "Analyse de sécurité de l’agent" : "Agent security analysis"
                }
                sx={{
                  p: 1.5,
                  borderRadius: 1,
                  border: "1px solid var(--ob-border, rgba(128,128,128,0.25))",
                  backgroundColor: "var(--ob-surface-2, rgba(128,128,128,0.06))",
                  maxHeight: 220,
                  overflowY: "auto",
                  whiteSpace: "pre-wrap",
                  fontSize: "0.85rem",
                  lineHeight: 1.5,
                }}
              >
                <Typography
                  variant="caption"
                  color="textSecondary"
                  sx={{ display: "block", mb: 0.5, fontWeight: 600 }}
                >
                  {fr
                    ? `Analyse de votre agent (recommandation : ${current.recommendedVerdict === "trustworthy" ? "Fiable" : "Non fiable"})`
                    : `Agent analysis (recommendation: ${current.recommendedVerdict === "trustworthy" ? "Trustworthy" : "Not trustworthy"})`}
                </Typography>
                {current.analysis}
              </Box>

              <Stack spacing={1}>
                <Typography variant="caption" color="textSecondary">
                  {fr ? "Votre verdict :" : "Your verdict:"}
                </Typography>
                <Stack direction="row" spacing={1}>
                  <Button
                    size="small"
                    variant={verdict === "trustworthy" ? "contained" : "outlined"}
                    aria-pressed={verdict === "trustworthy"}
                    disabled={busy}
                    onClick={() => setVerdict("trustworthy")}
                  >
                    <span aria-hidden="true">👍</span>{" "}
                    {fr ? "Fiable" : "Trustworthy"}
                  </Button>
                  <Button
                    size="small"
                    color="error"
                    variant={
                      verdict === "untrustworthy" ? "contained" : "outlined"
                    }
                    aria-pressed={verdict === "untrustworthy"}
                    disabled={busy}
                    onClick={() => setVerdict("untrustworthy")}
                  >
                    <span aria-hidden="true">🚩</span>{" "}
                    {fr ? "Non fiable" : "Not trustworthy"}
                  </Button>
                </Stack>
              </Stack>

              {verdict === "untrustworthy" ? (
                <Stack spacing={0.5}>
                  <TextField
                    style={{ width: "100%" }}
                    maxLength={500}
                    label={
                      fr
                        ? `Raison (10 à 500 caractères) · ${trimmedReasonLen}/500`
                        : `Reason (10–500 characters) · ${trimmedReasonLen}/500`
                    }
                    value={reason}
                    onChange={(e) => setReason(e.currentTarget.value)}
                  />
                  {trimmedReasonLen > 0 && trimmedReasonLen < 10 ? (
                    <Typography variant="caption" color="textSecondary">
                      {fr
                        ? `Encore ${10 - trimmedReasonLen} caractère(s) requis`
                        : `${10 - trimmedReasonLen} more character(s) needed`}
                    </Typography>
                  ) : null}
                </Stack>
              ) : null}

              {error ? (
                <Alert
                  severity="error"
                  action={
                    needsKey && onOpenPolicies ? (
                      <Button
                        size="small"
                        onClick={() => {
                          removeFromQueue(current.id)
                          onOpenPolicies()
                        }}
                      >
                        {fr ? "Ouvrir Politiques" : "Open Policies"}
                      </Button>
                    ) : undefined
                  }
                >
                  {error}
                </Alert>
              ) : null}

              <Typography variant="caption" color="textSecondary">
                {fr
                  ? "Votre vote est publié sous votre compte marketplace pour cette version exacte. Les avis communautaires ne remplacent pas un audit complet."
                  : "Your vote is published under your marketplace account for this exact version. Community ratings are user opinions, not a security guarantee."}
              </Typography>
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => void handleDismiss()} disabled={busy}>
              {fr ? "Pas maintenant" : "Not now"}
            </Button>
            <Button
              variant="contained"
              color={verdict === "untrustworthy" ? "error" : "primary"}
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
            >
              {busy
                ? fr
                  ? "Envoi…"
                  : "Submitting…"
                : fr
                  ? "Publier mon avis"
                  : "Publish rating"}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      ) : null}
      <Snackbar
        open={!!toast}
        position="bottom-right"
        autoHideDuration={4500}
        message={toast}
        onClose={() => setToast("")}
      />
    </>
  )
}
