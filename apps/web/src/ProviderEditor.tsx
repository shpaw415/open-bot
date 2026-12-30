import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import { type ReactNode, useEffect, useState } from "react"
import { api, isTeamLockedError, type TeamInfo } from "./api"
import { useDirtyFlag } from "./dirty-form"
import Stack from "./stack"

export type Editor<T> = {
  initial: T
  shared: boolean
  cancel: () => void
  saved: (message: string, pending?: boolean) => void
}

// Re-read after writes: defaults, vault resolution and team overlays are
// server-owned. Cancel instead remounts from the last read, even offline.
export function ProviderEditor<T>({
  path,
  title,
  children,
}: {
  path: string
  title: string
  children: (editor: Editor<T>) => ReactNode
}) {
  const { tr } = useDashboardText()
  const [record, setRecord] = useState<{
    initial: T
    shared: boolean
    path: string
  }>()
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const [receipt, setReceipt] = useState<{
    message: string
    pending: boolean
  }>()
  function retry() {
    setError("")
    setRecord(undefined)
    setAttempt(attempt + 1)
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt explicitly requests a fresh read after save or failure
  useEffect(() => {
    let live = true
    // Don't cache or fall back to personal mode after a failed scope check.
    void Promise.all([api<T>(path), api<{ team?: TeamInfo }>("/api/keys")])
      .then(([initial, { team }]) => {
        if (team?.mode !== "personal" && team?.mode !== "team")
          throw new Error(tr("Could not verify whether team settings apply."))
        if (live) setRecord({ initial, shared: team.mode === "team", path })
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : tr("Load failed"))
      })
    return () => {
      live = false
    }
  }, [path, attempt])
  return (
    <Stack spacing={1}>
      {receipt && (
        <Alert severity={receipt.pending ? "warning" : "success"}>
          {receipt.message}
        </Alert>
      )}
      {record?.path === path ? (
        <div key={revision} onInput={() => setReceipt(undefined)}>
          {children({
            ...record,
            cancel: () => setRevision(revision + 1),
            saved: (message, pending = false) => {
              setReceipt({ message, pending })
              retry()
            },
          })}
        </div>
      ) : error ? (
        <Alert severity="error">
          {title}: {error} <Button onClick={retry}>{tr("Retry")}</Button>
        </Alert>
      ) : (
        <output>{tr("Loading ")}{title}…</output>
      )}
    </Stack>
  )
}

export function useProviderDraft(values: unknown) {
  const { tr } = useDashboardText()
  const [initial] = useState(() => JSON.stringify(values))
  const dirty = initial !== JSON.stringify(values)
  useDirtyFlag(dirty)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError("")
    try {
      await action()
    } catch (e) {
      setError(
        isTeamLockedError(e)
          ? tr("Managed by your admin. Reload to see current team settings.")
          : e instanceof Error
            ? e.message
            : tr("Request failed"),
      )
    } finally {
      setBusy(false)
    }
  }
  return { busy, dirty, error, run }
}
