import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import { useCallback, useEffect, useRef, useState } from "react"
import { ensureDesktopReady } from "./api"

type Status = "loading" | "asleep" | "waking" | "wakeError" | "error" | "ready"

// A passive read returns null when the desktop isn't ready. Only a button
// can request a wake; closing the editor invalidates both stages of a load.
export function useEditorCatalog<T>(
  editor: string | null,
  read: (signal: AbortSignal) => Promise<T | null>,
) {
  const [data, setData] = useState<T | null>(null)
  const [status, setStatus] = useState<Status>("loading")
  const request = useRef<AbortController | null>(null)
  const load = useCallback(async (wake: boolean) => {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    let waking = wake
    try {
      if (wake) {
        setStatus("waking")
        await ensureDesktopReady()
        if (signal.aborted) return
        waking = false
      }
      setStatus("loading")
      const result = await read(signal)
      if (signal.aborted) return
      setData(result)
      setStatus(result === null ? (wake ? "wakeError" : "asleep") : "ready")
    } catch {
      if (!signal.aborted) setStatus(waking ? "wakeError" : "error")
    } finally {
      if (!signal.aborted) request.current = null
    }
  }, [read])

  useEffect(() => {
    setData(null)
    if (editor !== null) void load(false)
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [editor, load])

  return {
    data,
    status,
    retry: () => load(status === "asleep" || status === "wakeError"),
  }
}

export function CatalogRecovery({
  status, retry, subject,
}: {
  status: Status
  retry: () => void
  subject: string
}) {
  const { tr } = useDashboardText()
  if (status === "ready") return null
  if (status === "loading" || status === "waking")
    return <output>{status === "waking" ? tr("Démarrage de l’environnement…") : tr("Chargement {0}…", subject)}</output>
  return (
    <div>
      <span role={status === "asleep" ? "status" : "alert"}>
        {status === "asleep" ? tr("L’environnement est en veille.")
          : status === "wakeError" ? tr("Impossible de démarrer l’environnement.")
          : tr("Échec du chargement {0}.", subject)}
      </span>{" "}
      <Button type="button" size="small" variant="outlined" onClick={retry}>
        {status === "asleep" ? tr("Démarrer l’environnement") : tr("Réessayer")}
      </Button>
    </div>
  )
}
