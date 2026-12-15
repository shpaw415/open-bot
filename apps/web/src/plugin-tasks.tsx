import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import { useEffect, useState } from "react"
import { api } from "./api"
import type { EventStream } from "./hooks"

type Server = {
  pluginId: string
  name: string
  enabled: boolean
  running: boolean
  starting: boolean
  alwaysOn: boolean
  tabs: { title: string }[]
}
type Status = { desktop: string; pages: Server[] }
type Runtime = Omit<Server, "name" | "tabs"> & {
  desktop: string
  pid: number | null
  port: number | null
  note?: string
}

function lifecycle(server: Pick<Server, "enabled" | "running" | "starting">, desktop: string) {
  if (!server.enabled) return "Désactivé"
  if (desktop === "sleeping") return "Bureau en veille"
  if (desktop === "starting") return "Bureau en démarrage"
  if (desktop !== "running") return "État inconnu"
  if (server.starting) return "Démarrage en cours"
  return server.running ? "En service" : "Inactif ou inaccessible"
}

function pagePath(id: string) {
  return `/api/plugins/installed/${encodeURIComponent(id)}/page`
}

// Only expanded rows need the more expensive desktop PID and port probes.
function useRuntime(server: Server | undefined) {
  const [runtime, setRuntime] = useState<Runtime>()
  const [error, setError] = useState("")
  useEffect(() => {
    setRuntime(undefined)
    setError("")
    if (!server) return
    const controller = new AbortController()
    const { signal } = controller
    api<Runtime>(pagePath(server.pluginId), { signal, cache: "no-store" })
      .then((result) => {
        if (signal.aborted) return
        setRuntime(result)
        setError("")
      })
      .catch((err) => {
        if (!signal.aborted) setError(String(err))
      })
    return () => controller.abort()
  }, [server])
  return { runtime, error }
}

function Details({ runtime }: { runtime: Runtime }) {
  const live = runtime.enabled && runtime.desktop === "running" && runtime.running && !runtime.starting
  return (
    <div>
      {live && `PID déclaré : ${runtime.pid ?? "—"} · Port : ${runtime.port ?? "—"}`}
      {runtime.note && <div lang="en">{runtime.note}</div>}
    </div>
  )
}

export function PluginTasks({ revision, subscribe, onRestart }: {
  revision: number
  subscribe: EventStream["subscribe"]
  onRestart: () => void
}) {
  const [status, setStatus] = useState<Status>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState("")
  const [receipt, setReceipt] = useState<{ message: string; failed: boolean }>()
  const [expanded, setExpanded] = useState("")
  const [refresh, setRefresh] = useState(0)
  const selected = !error && status?.desktop === "running" && busy !== expanded
    ? status.pages.find((page) => page.pluginId === expanded && page.enabled)
    : undefined
  const details = useRuntime(selected)

  useEffect(() => subscribe((event) => {
    if (event.type === "plugins.changed") setRefresh((n) => n + 1)
  }), [subscribe])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const data = await api<Status>("/api/pages", { signal, cache: "no-store" })
        if (signal.aborted) return
        if (!Array.isArray(data.pages)) throw new Error("Réponse invalide")
        setStatus(data)
        setError("")
      } catch (err) {
        if (signal.aborted) return
        setError(String(err))
      }
      timer = setTimeout(read, 10_000)
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [revision, refresh])

  async function restart(server: Server) {
    const target = `${server.name} (${server.pluginId})`
    if (!window.confirm(`Redémarrer ${target} ? Le bureau sera réveillé si nécessaire et les connexions en cours seront interrompues.`)) return
    setBusy(server.pluginId)
    setReceipt(undefined)
    try {
      const result = await api<{ ok: boolean }>(`${pagePath(server.pluginId)}/restart`, { method: "POST" })
      if (result?.ok !== true) throw new Error("Réponse invalide")
      setReceipt({ failed: false, message: `${target} : redémarrage confirmé.` })
    } catch (err) {
      setReceipt({ failed: true, message: `${target} : redémarrage non confirmé. ${String(err)}` })
    } finally {
      setBusy("")
      setRefresh((n) => n + 1)
      onRestart()
    }
  }

  return (
    <section aria-label="Serveurs des applications" style={{ display: "grid", gap: 8, minWidth: 0, overflowWrap: "anywhere" }}>
      <h2 style={{ margin: 0, fontSize: "1rem" }}>Applications installées</h2>
      <small>Un serveur par extension. Le mode « Toujours actif » maintient le serveur en service uniquement quand le bureau est actif. CPU et RAM par application non mesurés.</small>
      {error ? <Alert severity="error">État indisponible ou périmé : {error}</Alert>
        : !status ? <output>Lecture des serveurs…</output>
        : !status.pages.length && <span>Aucun serveur d’application installé.</span>}
      {receipt && <Alert severity={receipt.failed ? "error" : "success"} onClose={() => setReceipt(undefined)}>{receipt.message}</Alert>}
      {status?.pages.map((server) => {
        const id = server.pluginId
        const open = expanded === id
        const pending = busy === id
        const canInspect = server.enabled && status.desktop === "running" && !error && !pending
        const runtime = canInspect && open && details.runtime?.pluginId === id ? details.runtime : undefined
        const current = runtime ?? server
        return (
          <Paper key={id} variant="outlined" sx={{ p: 1.25, minWidth: 0 }}>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <div style={{ flex: "1 1 14rem", minWidth: 0 }}>
                <strong>{server.name}</strong> <small>{id}</small>
                <div aria-live="polite">{pending ? "Redémarrage…" : error ? "État inconnu" : lifecycle(current, runtime?.desktop ?? status.desktop)} · {server.alwaysOn ? "Toujours actif" : "À la demande"}</div>
                <small>{server.tabs?.map((tab) => tab.title).join(" · ")}</small>
              </div>
              {canInspect && <Button size="small" aria-expanded={open} aria-label={`Détails de ${server.name}`} onClick={() => setExpanded(open ? "" : id)}>Détails</Button>}
              <Button size="small" variant="outlined" aria-label={`Redémarrer ${server.name}`}
                disabled={!!busy || !!error || !server.enabled || !current.enabled || server.starting || current.starting || status.desktop === "starting" || runtime?.desktop === "starting"}
                onClick={() => void restart(server)}>Redémarrer</Button>
            </div>
            {canInspect && open && (details.error ? <Alert severity="error">Détails indisponibles : {details.error}</Alert>
              : runtime ? <Details runtime={runtime} /> : <output>Lecture…</output>)}
          </Paper>
        )
      })}
    </section>
  )
}
