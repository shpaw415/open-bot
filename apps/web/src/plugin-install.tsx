import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import { LinearProgress } from "@shpaw415/mui-lite/Progress"
import { useEffect, useRef, useState } from "react"
import { ApiHttpError, api } from "./api"
import Stack from "./stack"

type TransferProgress = {
  phase:
    | "downloading"
    | "verifying_integrity"
    | "verified"
    | "interrupted"
    | "integrity_failed"
  source: "github_release" | "marketplace_r2"
  downloadedBytes: number
  totalBytes: number | null
  resumedFromBytes: number
  resumable: boolean
  expectedSha256?: string | null
  verifiedSha256?: string | null
}

type ResumeTarget = {
  pluginId: string
  version: string
  reviewDigest: string
  allowUnreviewed?: boolean
}

type Request = {
  pluginId: string
  dependencyDigest?: string
  override?: boolean
  reviewDigest?: string
  allowUnreviewed?: boolean
  restartDownload?: boolean
} & ({ local: true } | { version: string } | { rollback: string })

type Receipt = {
  dependencyPlan?: {
    digest: string
    rollback?: string
    changes: {
      id: string
      from: string | null
      version: string
      review: string
      permissions: string[]
      setup: string[]
      risky: boolean
    }[]
    locks?: {
      consumer: string
      provider: string
      range: string
      version: string | null
      optional: boolean
    }[]
    conflicts: {
      consumer: string
      provider: string
      range: string
      version: string
    }[]
  }
  operation: {
    id: string
    state: "running" | "completed" | "failed" | "unknown"
    step: string
    transfer?: TransferProgress
    resumeTarget?: ResumeTarget
  }
  plugin?: {
    pluginId: string
    version: string
    warnings?: string[]
    init?: { ok: boolean } | null
  }
  transfer?: TransferProgress
  code?: string
  error?: string
  warning?: string
  securityStatus?: string
  next?: string[]
  needsPurchase?: boolean
  checkoutUrl?: string
  needsConfirm?: boolean
}

function formatBytes(value: number): string {
  if (value >= 1_073_741_824) return `${(value / 1_073_741_824).toFixed(2)} GB`
  if (value >= 1_048_576) return `${(value / 1_048_576).toFixed(1)} MB`
  if (value >= 1_024) return `${(value / 1_024).toFixed(0)} KB`
  return `${value} B`
}

function shortSha(sha: string): string {
  if (sha.length <= 18) return sha
  return `${sha.slice(0, 8)}…${sha.slice(-8)}`
}

function parseTransfer(raw: unknown): TransferProgress | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const t = raw as Partial<TransferProgress>
  if (
    !t.phase ||
    ![
      "downloading",
      "verifying_integrity",
      "verified",
      "interrupted",
      "integrity_failed",
    ].includes(t.phase) ||
    (t.source !== "github_release" && t.source !== "marketplace_r2") ||
    typeof t.downloadedBytes !== "number"
  ) {
    return undefined
  }
  return {
    phase: t.phase,
    source: t.source,
    downloadedBytes: t.downloadedBytes,
    totalBytes: typeof t.totalBytes === "number" ? t.totalBytes : null,
    resumedFromBytes:
      typeof t.resumedFromBytes === "number" ? t.resumedFromBytes : 0,
    resumable: Boolean(t.resumable),
    expectedSha256:
      typeof t.expectedSha256 === "string" ? t.expectedSha256 : null,
    verifiedSha256:
      typeof t.verifiedSha256 === "string" ? t.verifiedSha256 : null,
  }
}

function parseResumeTarget(raw: unknown): ResumeTarget | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const r = raw as Partial<ResumeTarget>
  if (
    typeof r.pluginId !== "string" ||
    !r.pluginId ||
    typeof r.version !== "string" ||
    !r.version ||
    typeof r.reviewDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(r.reviewDigest)
  ) {
    return undefined
  }
  return {
    pluginId: r.pluginId,
    version: r.version,
    reviewDigest: r.reviewDigest,
    ...(r.allowUnreviewed === true ? { allowUnreviewed: true } : {}),
  }
}

export function parseReceipt(body: Receipt, id: string) {
  const op = body?.operation
  if (
    op?.id !== id ||
    typeof op.step !== "string" ||
    !["running", "completed", "failed", "unknown"].includes(op.state)
  )
    return null
  if (
    op.state === "completed" &&
    (!body.plugin?.pluginId || !body.plugin.version)
  )
    return null
  return body
}

// Persist only a handle. Even a lost POST acknowledgement can be reconciled
// with a GET, including when the user reloads before receiving the 202.
function restore(key: string) {
  try {
    const id = sessionStorage.getItem(key)
    return id && /^[a-zA-Z0-9-]{16,64}$/.test(id) ? id : null
  } catch {
    return null
  }
}

export function usePluginInstall(
  account: string,
  refresh: () => Promise<void>,
  fr = false,
) {
  const key = `ob.plugin-install:${account}`
  const [id, setId] = useState(() => restore(key))
  const [sending, setSending] = useState(false)
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [problem, setProblem] = useState("")
  const [storageError, setStorageError] = useState(false)
  const lock = useRef(false)
  const submitted = useRef<Request | null>(null)
  const prevKeyRef = useRef(key)
  const state = receipt?.operation.state
  const done = Boolean(state && state !== "running")
  const busy = !!id && !problem && (!state || state === "running" || sending)

  useEffect(() => {
    if (prevKeyRef.current === key) return
    submitted.current = null
    prevKeyRef.current = key
    setId(restore(key))
    setReceipt(null)
    setProblem("")
    setSending(false)
  }, [key])

  useEffect(() => {
    if (!id || sending || problem) return
    if (done) {
      void refresh()
      return
    }
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    let misses = 0
    async function poll(operationId: string) {
      try {
        const body = await api<Receipt>(
          `/api/plugins/install-status/${operationId}`,
          { signal: AbortSignal.timeout(12000), cache: "no-store" },
        )
        if (stopped) return
        const result = parseReceipt(body, operationId)
        if (!result) throw new Error("Invalid install receipt")
        setReceipt(result)
        if (result.operation.state !== "running") return
        misses = 0
      } catch {
        if (stopped) return
        if (++misses >= 3) {
          setProblem(
            fr
              ? "État indisponible. Vérifiez l’onglet Installées avant de relancer une installation. La requête n’a pas été répétée."
              : "Status unavailable. Check Installed before starting another install. The request was not repeated.",
          )
          void refresh()
          return
        }
      }
      timer = setTimeout(() => void poll(operationId), 2000)
    }
    void poll(id)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [id, sending, done, problem, refresh, fr])

  function forget(operationId: string) {
    try {
      if (restore(key) === operationId) sessionStorage.removeItem(key)
    } catch {
      /* best effort */
    }
  }
  async function submitInstall(input: Request, allowFromUnknown = false) {
    if (lock.current || busy) return
    if (!allowFromUnknown && (problem || state === "unknown")) return
    submitted.current = input
    const submitKey = key
    lock.current = true
    setProblem("")
    const operationId = Array.from(
      crypto.getRandomValues(new Uint8Array(16)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("")
    try {
      sessionStorage.setItem(submitKey, operationId)
      setStorageError(false)
    } catch {
      setStorageError(true)
    }
    setId(operationId)
    setReceipt(null)
    setSending(true)
    try {
      const body = await api<Receipt>("/api/plugins/install", {
        method: "POST",
        body: JSON.stringify({ ...input, confirm: true, operationId }),
        signal: AbortSignal.timeout(12000),
      })
      if (prevKeyRef.current !== submitKey) return
      setReceipt(parseReceipt(body, operationId))
    } catch (error) {
      if (prevKeyRef.current !== submitKey) return
      // Pre-receipt rejections never create a server receipt: surface them
      // immediately instead of polling 404 three times.
      if (
        error instanceof ApiHttpError &&
        ((error.status === 409 && error.body.code === "install_busy") ||
          error.status === 400 ||
          error.status === 401 ||
          error.status === 403)
      ) {
        forget(operationId)
        setId(null)
        setProblem(error.message)
      }
      // All ambiguous responses fall through to status reads.
    } finally {
      lock.current = false
      if (prevKeyRef.current === submitKey) setSending(false)
    }
  }
  async function install(input: Request) {
    return submitInstall(input, false)
  }
  const transfer = parseTransfer(
    receipt?.operation.transfer ?? receipt?.transfer,
  )
  const resumeTarget = parseResumeTarget(receipt?.operation.resumeTarget)
  const isIntegrityFailed =
    receipt?.code === "artifact_integrity_failed" ||
    transfer?.phase === "integrity_failed"
  const isInterrupted =
    !busy &&
    !!resumeTarget &&
    !isIntegrityFailed &&
    (receipt?.code === "download_interrupted" ||
      transfer?.phase === "interrupted")
  const canResume = isInterrupted && transfer?.resumable === true
  const canRestart =
    !busy && !!resumeTarget && (isInterrupted || isIntegrityFailed)
  const downloadPct =
    transfer?.phase === "downloading" &&
    transfer.totalBytes &&
    transfer.totalBytes > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round((transfer.downloadedBytes / transfer.totalBytes) * 100),
          ),
        )
      : null
  const sourceLabel =
    transfer?.source === "github_release" ? "GitHub Release" : "Marketplace"
  const rawWarnings = receipt?.plugin?.warnings ?? []
  const warnings =
    receipt?.warning && !rawWarnings.includes(receipt.warning)
      ? [...rawWarnings, receipt.warning]
      : rawWarnings
  const setupFailed = receipt?.plugin?.init?.ok === false
  const uncertain = !!problem || state === "unknown"
  const plan = receipt?.dependencyPlan
  const panel =
    id || problem ? (
      <Alert
        severity={
          isIntegrityFailed
            ? "error"
            : plan ||
                uncertain ||
                setupFailed ||
                warnings.length ||
                isInterrupted
              ? "warning"
              : state === "failed"
                ? "error"
                : busy
                  ? "info"
                  : "success"
        }
      >
        <Stack spacing={1} sx={{ overflowWrap: "anywhere" }}>
          <output aria-live="polite" style={{ fontWeight: 600 }}>
            {plan
              ? fr
                ? "Vérifier les modifications"
                : "Review changes"
              : problem ||
                (busy
                  ? sending
                    ? fr
                      ? "Envoi de l’installation…"
                      : "Submitting installation…"
                    : transfer?.phase === "verifying_integrity"
                      ? fr
                        ? "Vérification de l’intégrité SHA-256…"
                        : "Verifying SHA-256 integrity…"
                      : transfer?.phase === "downloading"
                        ? fr
                          ? `Téléchargement depuis ${sourceLabel}…`
                          : `Downloading from ${sourceLabel}…`
                        : fr
                          ? "Vérification de l’installation…"
                          : "Checking installation…"
                  : state === "completed"
                    ? fr
                      ? `Extension installée : ${receipt?.plugin?.pluginId} v${receipt?.plugin?.version}`
                      : `Installed ${receipt?.plugin?.pluginId} v${receipt?.plugin?.version}`
                    : isIntegrityFailed
                      ? fr
                        ? "Échec de la vérification d’intégrité SHA-256"
                        : "SHA-256 integrity check failed"
                      : canResume
                        ? fr
                          ? "Téléchargement interrompu — reprise disponible"
                          : "Download interrupted — ready to resume"
                        : isInterrupted
                          ? fr
                            ? "Téléchargement interrompu"
                            : "Download interrupted"
                          : state === "unknown"
                            ? fr
                              ? "Résultat d’installation incertain"
                              : "Installation outcome unknown"
                            : fr
                              ? "Échec de l’installation"
                              : "Installation failed")}
          </output>
          {busy ? (
            <LinearProgress
              aria-label={
                transfer?.phase === "verifying_integrity"
                  ? fr
                    ? "Vérification de l’intégrité SHA-256"
                    : "Verifying SHA-256 integrity"
                  : fr
                    ? "Progression de l’installation de l’extension"
                    : "Plugin installation progress"
              }
              variant={downloadPct !== null ? "determinate" : "indeterminate"}
              value={downloadPct ?? undefined}
            />
          ) : null}
          {transfer && transfer.phase === "downloading" ? (
            <span style={{ fontSize: 13 }}>
              {transfer.totalBytes && transfer.totalBytes > 0
                ? `${formatBytes(transfer.downloadedBytes)} / ${formatBytes(transfer.totalBytes)} (${downloadPct}%)`
                : formatBytes(transfer.downloadedBytes)}
              {transfer.resumedFromBytes > 0
                ? fr
                  ? ` · repris depuis ${formatBytes(transfer.resumedFromBytes)}`
                  : ` · resumed from ${formatBytes(transfer.resumedFromBytes)}`
                : ""}
            </span>
          ) : null}
          {transfer &&
          transfer.phase === "verifying_integrity" &&
          transfer.expectedSha256 ? (
            <span style={{ fontSize: 13 }}>
              {fr ? "Empreinte attendue :" : "Expected hash:"}{" "}
              <code>{shortSha(transfer.expectedSha256)}</code>
            </span>
          ) : null}
          {transfer &&
          transfer.phase === "interrupted" &&
          transfer.resumable &&
          transfer.downloadedBytes > 0 ? (
            <span style={{ fontSize: 13 }}>
              {fr
                ? `Téléchargement partiel conservé (${formatBytes(transfer.downloadedBytes)}${transfer.totalBytes ? ` / ${formatBytes(transfer.totalBytes)}` : ""}) depuis ${sourceLabel}.`
                : `Partial download saved (${formatBytes(transfer.downloadedBytes)}${transfer.totalBytes ? ` / ${formatBytes(transfer.totalBytes)}` : ""}) from ${sourceLabel}.`}
            </span>
          ) : null}
          {state === "completed" && transfer?.verifiedSha256 ? (
            <span style={{ fontSize: 13 }}>
              {fr
                ? `Intégrité vérifiée (${sourceLabel}, SHA-256 : `
                : `Integrity verified (${sourceLabel}, SHA-256: `}
              <code>{shortSha(transfer.verifiedSha256)}</code>)
            </span>
          ) : null}
          {receipt && (busy || state !== "completed") ? (
            <span>
              {fr ? "Dernière étape :" : "Last step:"} {receipt.operation.step}
            </span>
          ) : null}
          {plan ? (
            <>
              {plan.changes.map((change) => (
                <div key={change.id}>
                  <strong>
                    {change.id} · {change.from && change.from + " → "}v
                    {change.version}
                  </strong>
                  {change.permissions.map((p) => (
                    <div key={p}>{p}</div>
                  ))}
                  {change.setup.length > 0 && (
                    <div>
                      {fr
                        ? "Commandes exécutées en tant que root"
                        : "Setup commands run as root"}
                      <pre style={{ whiteSpace: "pre-wrap" }}>
                        {change.setup.join("\n")}
                      </pre>
                    </div>
                  )}
                </div>
              ))}
              {plan.locks?.map((e) => (
                <span key={e.consumer + "/" + e.provider}>
                  {e.consumer} → {e.provider} {e.range} ·{" "}
                  {e.version ?? (fr ? "absente" : "missing")}{" "}
                  {e.optional && (fr ? "(facultative)" : "(optional)")}
                </span>
              ))}
              {plan.conflicts.map((e) => (
                <strong key={e.consumer + "/" + e.provider}>
                  {e.consumer} {fr ? "nécessite" : "requires"} {e.provider}{" "}
                  {e.range} · {fr ? "version proposée" : "proposed version"}{" "}
                  {e.version}
                </strong>
              ))}
              {plan.conflicts.length > 0 && (
                <span>
                  {fr
                    ? "Une dérogation peut rendre ces extensions inutilisables."
                    : "Overriding may break these plugins."}
                </span>
              )}
              {(plan.rollback || plan.changes.some((c) => c.risky)) && (
                <span>
                  {fr
                    ? "La restauration ne rétablit pas les bases de données, les secrets ni les effets externes."
                    : "Rollback cannot restore databases, secrets or external changes."}
                </span>
              )}
              {submitted.current ? (
                <Button
                  variant="contained"
                  disabled={busy}
                  onClick={() => {
                    if (submitted.current)
                      void install({
                        ...submitted.current,
                        dependencyDigest: plan.digest,
                        override: !!plan.conflicts.length,
                      })
                  }}
                >
                  {plan.conflicts.length
                    ? fr
                      ? "Accepter le risque et déroger"
                      : "Accept risk and override"
                    : plan.rollback
                      ? fr
                        ? "Confirmer la restauration"
                        : "Confirm rollback"
                      : fr
                        ? "Installer les versions indiquées"
                        : "Install listed versions"}
                </Button>
              ) : (
                <span>
                  {fr
                    ? "Relancez la vérification pour confirmer."
                    : "Start a new review to confirm."}
                </span>
              )}
            </>
          ) : (
            receipt?.error ||
            (receipt?.needsConfirm
              ? fr
                ? "Vérifiez les autorisations avant d’installer."
                : "Review permissions before installing."
              : null)
          )}
          {receipt?.next?.join(" ")}
          {receipt?.needsPurchase ? (
            <span>
              {fr
                ? "Achat requis. Ajoutez votre clé marketplace personnelle dans Politiques → Compte marketplace. "
                : "Purchase required. Set your personal marketplace key under Policies → Marketplace account. "}
              {receipt.checkoutUrl?.startsWith("https://") ? (
                <a href={receipt.checkoutUrl} target="_blank" rel="noreferrer">
                  {fr ? "Acheter sur le marketplace" : "Buy on the marketplace"}
                </a>
              ) : null}
            </span>
          ) : null}
          {setupFailed ? (
            <span>
              {fr
                ? "Échec de la configuration. Relancez-la depuis l’onglet Installées."
                : "Setup failed. Retry setup under Installed."}
            </span>
          ) : null}
          {warnings.length ? (
            <span style={{ whiteSpace: "pre-wrap" }}>
              {warnings.join("\n")}
            </span>
          ) : null}
          {storageError
            ? fr
              ? "Stockage navigateur indisponible. Copiez cette commande avant de quitter."
              : "Browser storage unavailable. Save this command before leaving."
            : null}
          {id ? (
            <details
              className="ob-install-cli"
              open={storageError || uncertain || state === "failed"}
            >
              <summary>
                {fr ? "Commande CLI de suivi" : "CLI status command"}
              </summary>
              <code>ob-plugin install-status {id}</code>
            </details>
          ) : null}
          {(uncertain && id) || !busy ? (
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              sx={{ flexWrap: "wrap" }}
              data-ob-ui-protected={
                resumeTarget?.allowUnreviewed ? "true" : undefined
              }
            >
              {canResume && resumeTarget ? (
                <Button
                  size="small"
                  variant="contained"
                  onClick={() => void submitInstall(resumeTarget, true)}
                >
                  {fr ? "Reprendre le téléchargement" : "Resume download"}
                </Button>
              ) : null}
              {canRestart && resumeTarget ? (
                <Button
                  size="small"
                  variant={canResume ? "outlined" : "contained"}
                  onClick={() =>
                    void submitInstall(
                      { ...resumeTarget, restartDownload: true },
                      true,
                    )
                  }
                >
                  {isIntegrityFailed
                    ? fr
                      ? "Relancer le téléchargement"
                      : "Restart download"
                    : canResume
                      ? fr
                        ? "Recommencer depuis zéro"
                        : "Restart from scratch"
                      : fr
                        ? "Réessayer le téléchargement"
                        : "Retry download"}
                </Button>
              ) : null}
              {uncertain && id ? (
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => {
                    setProblem("")
                    setReceipt(null)
                  }}
                >
                  {fr ? "Vérifier l’état" : "Check status"}
                </Button>
              ) : null}
              {!busy ? (
                <Button
                  size="small"
                  variant="text"
                  onClick={() => {
                    if (id) forget(id)
                    setId(null)
                    setReceipt(null)
                    setProblem("")
                  }}
                >
                  {fr ? "Fermer" : "Dismiss"}
                </Button>
              ) : null}
            </Stack>
          ) : null}
        </Stack>
      </Alert>
    ) : null
  return { install, busy: busy || uncertain, activeId: id, panel }
}
