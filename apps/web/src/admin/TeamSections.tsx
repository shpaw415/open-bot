import { useDashboardText } from "../dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import Skeleton from "@shpaw415/mui-lite/Skeleton"
import { type ReactNode, useEffect, useRef, useState } from "react"
import Stack from "../stack"

export function Panel({
  nested,
  title,
  hint,
  dirty,
  defaultOpen = false,
  children,
}: {
  nested?: boolean
  title: string
  hint: string
  dirty?: boolean
  defaultOpen?: boolean
  children: ReactNode
}) {
  const { tr } = useDashboardText()
  const [visited, setVisited] = useState(defaultOpen)
  const content = (
    <details
      open={defaultOpen || undefined}
      onToggle={(e) => {
        if (e.currentTarget.open) setVisited(true)
      }}
      style={{ minWidth: 0 }}
    >
      <summary style={{ cursor: "pointer", paddingBlock: 6 }}>
        <strong>{title}</strong>
        {dirty && <strong>{tr(" · Unsaved")}</strong>}{" "}
        <small style={{ marginInlineStart: 6 }}>{hint}</small>
      </summary>
      {visited && (
        <Stack spacing={1.25} sx={{ py: 1, minWidth: 0 }}>
          {children}
        </Stack>
      )}
    </details>
  )
  return nested ? (
    content
  ) : (
    <Paper variant="outlined" sx={{ p: 1.5, minWidth: 0 }}>
      {content}
    </Paper>
  )
}

export function Actions({
  label,
  busy,
  dirty,
  cancel,
  save,
}: {
  label: string
  busy: boolean
  dirty: boolean
  cancel: () => void
  save: () => void
}) {
  const { tr } = useDashboardText()
  return (
    <Stack direction="row" spacing={1} flexWrap="wrap">
      <Button variant="contained" disabled={busy || !dirty} onClick={save}>
        {label}
      </Button>
      {dirty && (
        <Button disabled={busy} onClick={cancel}>
          {tr("Cancel")}
        </Button>
      )}
    </Stack>
  )
}

export function useLoad<T>(load: () => Promise<T>) {
  const { tr } = useDashboardText()
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry explicitly reissues the same load
  useEffect(() => {
    let active = true
    load().then(
      (body) => {
        if (active) setData(body)
      },
      (caught) => {
        if (active)
          setError(
            caught instanceof Error
              ? caught.message
              : tr("Unable to load settings."),
          )
      },
    )
    return () => {
      active = false
    }
  }, [load, attempt])
  const fallback = error ? (
    <Alert severity="error">
      {error}{" "}
      <Button
        onClick={() => {
          setError("")
          setAttempt(attempt + 1)
        }}
      >
        {tr("Retry")}
      </Button>
    </Alert>
  ) : (
    <Skeleton height={80} />
  )
  return { data, setData, fallback }
}

type Result = { message: string; warning: boolean }
export function useOperation() {
  const { tr } = useDashboardText()
  const pending = useRef(false)
  const [scope, setScope] = useState("")
  const [result, setResult] = useState<{
    scope: string
    message: string
    severity: "success" | "warning" | "error"
  } | null>(null)
  async function run(id: string, task: () => Promise<Result | string>) {
    if (pending.current) return
    pending.current = true
    setScope(id)
    setResult(null)
    try {
      const response = await task()
      const { message, warning } =
        typeof response === "string"
          ? { message: response, warning: false }
          : response
      setResult({
        scope: id,
        message,
        severity: warning ? "warning" : "success",
      })
    } catch (error) {
      setResult({
        scope: id,
        message: error instanceof Error ? error.message : tr("Request failed."),
        severity: "error",
      })
    } finally {
      pending.current = false
      setScope("")
    }
  }
  function clear(id: string) {
    if (result?.scope === id) setResult(null)
  }
  function feedback(id: string) {
    return scope === id ? (
      <output>{tr("Applying changes…")}</output>
    ) : result?.scope === id ? (
      <Alert severity={result.severity} onClose={() => clear(id)}>
        {result.message}
      </Alert>
    ) : null
  }
  return { run, busy: !!scope, clear, feedback }
}
