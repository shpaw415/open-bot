import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import { LinearProgress } from "@shpaw415/mui-lite/Progress"
import { useEffect, useRef, useState } from "react"
import { ApiHttpError, api } from "./api"
import Stack from "./stack"

type Request = { pluginId: string; reviewDigest: string } & (
  | { local: true }
  | { version: string }
)
type Receipt = {
  operation: {
    id: string
    state: "running" | "completed" | "failed" | "unknown"
    step: string
  }
  plugin?: {
    pluginId: string
    version: string
    warnings?: string[]
    init?: { ok: boolean } | null
  }
  error?: string
  next?: string[]
  needsPurchase?: boolean
  checkoutUrl?: string
  needsConfirm?: boolean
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
) {
  const key = `ob.plugin-install:${account}`
  const [id, setId] = useState(() => restore(key))
  const [sending, setSending] = useState(false)
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [problem, setProblem] = useState("")
  const [storageError, setStorageError] = useState(false)
  const lock = useRef(false)
  const state = receipt?.operation.state
  const busy = !!id && !problem && (!state || state === "running" || sending)

  useEffect(() => {
    if (!id || sending || problem) return
    if (state && state !== "running") {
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
            "Status unavailable. Check Installed before starting another install. The request was not repeated.",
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
  }, [id, sending, state, problem, refresh])

  function forget(operationId: string) {
    try {
      if (restore(key) === operationId) sessionStorage.removeItem(key)
    } catch {
      /* best effort */
    }
  }
  async function install(input: Request) {
    if (lock.current || busy || problem || state === "unknown") return
    lock.current = true
    const operationId = Array.from(
      crypto.getRandomValues(new Uint8Array(16)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("")
    try {
      sessionStorage.setItem(key, operationId)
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
      setReceipt(parseReceipt(body, operationId))
    } catch (error) {
      // No receipt is created for a rejected concurrent submission.
      if (
        error instanceof ApiHttpError &&
        error.status === 409 &&
        error.body.code === "install_busy"
      ) {
        forget(operationId)
        setId(null)
        setProblem(error.message)
      }
      // All ambiguous responses fall through to status reads.
    } finally {
      lock.current = false
      setSending(false)
    }
  }
  const warnings = receipt?.plugin?.warnings ?? []
  const setupFailed = receipt?.plugin?.init?.ok === false
  const uncertain = !!problem || state === "unknown"
  const panel =
    id || problem ? (
      <Alert
        severity={
          uncertain || setupFailed || warnings.length
            ? "warning"
            : state === "failed"
              ? "error"
              : busy
                ? "info"
                : "success"
        }
      >
        <Stack spacing={1} sx={{ overflowWrap: "anywhere" }}>
          <output aria-live="polite">
            {problem ||
              (busy
                ? sending
                  ? "Submitting installation…"
                  : "Checking installation…"
                : state === "completed"
                  ? `Installed ${receipt?.plugin?.pluginId} v${receipt?.plugin?.version}`
                  : state === "unknown"
                    ? "Installation outcome unknown"
                    : "Installation failed")}
          </output>
          {busy ? <LinearProgress variant="indeterminate" /> : null}
          {receipt ? <span>Last step: {receipt.operation.step}</span> : null}
          {receipt?.error ||
            (receipt?.needsConfirm
              ? "Review permissions before installing."
              : null)}
          {receipt?.next?.join(" ")}
          {receipt?.needsPurchase ? (
            <span>
              Purchase required. Set your personal key under Policies.{" "}
              {receipt.checkoutUrl?.startsWith("https://") ? (
                <a href={receipt.checkoutUrl} target="_blank" rel="noreferrer">
                  Buy on the marketplace
                </a>
              ) : null}
            </span>
          ) : null}
          {setupFailed ? (
            <span>Setup failed. Retry setup under Installed.</span>
          ) : null}
          {warnings.length ? (
            <span style={{ whiteSpace: "pre-wrap" }}>
              {warnings.join("\n")}
            </span>
          ) : null}
          {id ? <code>ob-plugin install-status {id}</code> : null}
          {storageError
            ? "Browser storage unavailable. Save this command before leaving."
            : null}
          {uncertain && id ? (
            <Button
              onClick={() => {
                setProblem("")
                setReceipt(null)
              }}
            >
              Check status
            </Button>
          ) : null}
          {!busy ? (
            <Button
              onClick={() => {
                if (id) forget(id)
                setId(null)
                setReceipt(null)
                setProblem("")
              }}
            >
              Dismiss
            </Button>
          ) : null}
        </Stack>
      </Alert>
    ) : null
  return { install, busy: busy || uncertain, panel }
}
