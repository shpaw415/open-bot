import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Paper from "@shpaw415/mui-lite/Paper"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useRef, useState } from "react"
import { api, ApiHttpError } from "./api"
import { Chip } from "./chip"
import type { EventStream } from "./hooks"
import { useEventStream } from "./hooks"
import { ProcessesIcon, RefreshIcon } from "./icons"
import { PluginTasks } from "./plugin-tasks"
import Stack from "./stack"

type DesktopProcess = {
  id: string
  name: string
  session: string
  cmd: string
  pid: number
  startedAt: number
  uptimeSeconds: number
  cpuPercent: number | null
  rssBytes: number | null
}

const POLL_MS = 10_000

type Finished = Pick<DesktopProcess, "id" | "name"> & {
  finishedAt: number | null
  exitCode: number | null
  signal: string | null
  estimated: boolean
  lost: boolean
}

// History and logs predate passive list reads and call ensure on the server.
async function desktopRead<T>(path: string) {
  const { phase } = await api<{ phase: string }>("/api/desktop", { cache: "no-store" })
  if (phase !== "running") throw new Error("Lecture disponible quand le bureau est actif.")
  return api<T>(path)
}

function ProcessLog({ id }: { id: string }) {
  const [text, setText] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  async function read() {
    setLoading(true)
    try {
      const body = await desktopRead<{ log: string; truncated: boolean }>(
        `/api/processes/${encodeURIComponent(id)}/log`,
      )
      setText(
        (body.truncated ? "… extrait tronqué\n" : "") +
          (body.log || "Journal vide"),
      )
    } catch (error) {
      setText(error instanceof Error ? error.message : "Journal indisponible")
    } finally {
      setLoading(false)
    }
  }
  return (
    <div>
      <Button size="small" disabled={loading} onClick={() => void read()}>
        {loading
          ? "Lecture…"
          : text === null
            ? "Journal · 100 dernières lignes"
            : "Actualiser le journal"}
      </Button>
      {text !== null && (
        <>
          <Button size="small" disabled={loading} onClick={() => setText(null)}>
            Masquer
          </Button>
          <pre
            style={{
              maxHeight: 260,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
            }}
          >
            {text}
          </pre>
        </>
      )}
    </div>
  )
}

function History() {
  const [rows, setRows] = useState<Finished[] | null>(null)
  const [error, setError] = useState("")
  useEffect(() => {
    let active = true
    desktopRead<{ history: Finished[] }>("/api/processes/history")
      .then((body) => {
        if (active) setRows(body.history)
      })
      .catch((err) => {
        if (active) setError(String(err))
      })
    return () => {
      active = false
    }
  }, [])
  if (error) return <Alert severity="error">{error}</Alert>
  if (!rows) return <CircularProgress size={1.5} />
  return (
    <>
      <Typography variant="caption">
        {rows.length
          ? "Les 30 dernières tâches terminées, au maximum."
          : "Aucune tâche terminée enregistrée."}
      </Typography>
      {rows.map((row) => (
        <Paper
          key={row.id}
          variant="outlined"
          sx={{ p: 1.25, overflowWrap: "anywhere" }}
        >
          <Typography variant="body2">
            {row.name} ·{" "}
            {row.lost
              ? "Interrompu par un redémarrage"
              : row.signal ||
                (row.exitCode === null
                  ? "Sortie inconnue"
                  : `Code de sortie : ${row.exitCode}`)}
          </Typography>
          <Typography variant="caption">
            {row.id} ·{" "}
            {row.finishedAt
              ? new Date(row.finishedAt * 1000).toLocaleString()
              : "Date inconnue"}
            {row.estimated ? " (estimation)" : ""}
          </Typography>
          <ProcessLog id={row.id} />
        </Paper>
      ))}
    </>
  )
}

function formatBytes(value: number | null) {
  if (value === null) return "—"
  if (value >= 1024 * 1024 * 1024)
    return `${(value / (1024 * 1024 * 1024)).toFixed(1)} Go`
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} Mo`
  return `${Math.max(0, Math.round(value / 1024))} Ko`
}

function formatUptime(seconds: number) {
  if (seconds < 60) return `${seconds} s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`
  if (seconds < 86400)
    return `${Math.floor(seconds / 3600)} h ${String(
      Math.floor((seconds % 3600) / 60),
    ).padStart(2, "0")}`
  return `${Math.floor(seconds / 86400)} j ${Math.floor(
    (seconds % 86400) / 3600,
  )} h`
}

function formatCpu(percent: number | null) {
  return percent === null ? "—" : `${percent.toFixed(1)} %`
}

function shortSession(session: string) {
  return session.length > 12 ? `${session.slice(0, 12)}…` : session
}

export function Processes({
  subscribe,
}: {
  subscribe?: EventStream["subscribe"]
}) {
  const [processes, setProcesses] = useState<DesktopProcess[] | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [history, setHistory] = useState(false)
  const [revision, setRevision] = useState(0)
  const request = useRef(0)
  const [busyId, setBusyId] = useState("")
  const [confirmId, setConfirmId] = useState("")
  const confirmTimer = useRef<number | null>(null)

  // Standalone mounts (Config tab) attach to the shared event stream directly;
  // Workspace keeps passing its own subscribe so nothing changes there.
  const { subscribe: streamSubscribe } = useEventStream(true)
  const stream = subscribe ?? streamSubscribe

  const refreshing = useRef(false)
  const load = useCallback((background = false) => {
    if (background && refreshing.current) return
    refreshing.current = true
    const generation = ++request.current
    api<{ processes: DesktopProcess[] }>("/api/processes?passive=1")
      .then((body) => {
        if (generation !== request.current) return
        setProcesses(body.processes ?? [])
        setError("")
      })
      .catch((caught) => {
        if (generation !== request.current) return
        setProcesses(null)
        setError(caught instanceof ApiHttpError && caught.status === 503
          ? "Les tâches de fond seront visibles quand le bureau sera actif."
          : caught instanceof Error ? caught.message : "Lecture impossible")
      })
      .finally(() => {
        if (generation === request.current) refreshing.current = false
      })
  }, [])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    const timer = setInterval(() => load(true), POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  useEffect(() => {
    return stream((event) => {
      if (event.type !== "processes.changed") return
      load(true)
    })
  }, [stream, load])

  useEffect(
    () => () => {
      if (confirmTimer.current !== null) clearTimeout(confirmTimer.current)
    },
    [],
  )

  async function terminate(process: DesktopProcess, action: "stop" | "kill") {
    const key = `${action}:${process.id}:${process.startedAt}`
    if (confirmId !== key) {
      setConfirmId(key)
      if (confirmTimer.current !== null) clearTimeout(confirmTimer.current)
      confirmTimer.current = window.setTimeout(() => setConfirmId(""), 4000)
      return
    }
    if (confirmTimer.current !== null) clearTimeout(confirmTimer.current)
    setConfirmId("")
    setBusyId(process.id)
    setNotice("")
    try {
      const path = `/api/processes/${encodeURIComponent(process.id)}`
      if (action === "kill") {
        await api(path, { method: "DELETE" })
        setNotice(`${process.name} : demande d’arrêt forcé transmise.`)
      } else {
        const result = await api<{
          stopped: boolean
          escalated: boolean
          lost: boolean
        }>(`${path}/stop`, { method: "POST" })
        setNotice(
          `${process.name} : ${result.lost ? "interrompu par un redémarrage" : !result.stopped ? "déjà terminé" : result.escalated ? "arrêt forcé après 10 s" : "arrêt normal"}.`,
        )
      }
    } catch (caught) {
      setNotice(`${process.name} : arrêt non confirmé. ${String(caught)}`)
    } finally {
      load()
      setBusyId("")
    }
  }

  return (
    <Stack spacing={1.5} sx={{ p: 1.5, overflowY: "auto", minHeight: 0 }}>
      <Stack direction="row" spacing={1} alignItems="center">
        <ProcessesIcon />
        <Typography variant="subtitle1" sx={{ flex: 1 }}>
          Processus
        </Typography>
        <IconButton
          size="small"
          onClick={() => {
            setRevision((n) => n + 1)
            load()
          }}
          aria-label="Actualiser"
        >
          <RefreshIcon />
        </IconButton>
      </Stack>
      <PluginTasks revision={revision} subscribe={stream} onRestart={load} />
      <h2 style={{ margin: 0, fontSize: "1rem" }}>Tâches de fond</h2>
      <Typography variant="caption" color="textSecondary">
        Tâches de fond lancées par l’assistant avec ob-process — serveurs,
        veilles, travaux longs. Arrêter laisse au groupe 10 s pour terminer
        avant de forcer l’arrêt. Tuer écourte ce délai.
      </Typography>
      <Stack direction="row" spacing={1}>
        <Button
          size="small"
          variant={history ? "outlined" : "contained"}
          onClick={() => setHistory(false)}
        >
          En cours {processes && !error ? `(${processes.length})` : ""}
        </Button>
        <Button
          size="small"
          disabled={!!busyId}
          variant={history ? "contained" : "outlined"}
          onClick={() => {
            setHistory(true)
            setConfirmId("")
          }}
        >
          Historique
        </Button>
      </Stack>
      {notice && (
        <Alert severity="info" onClose={() => setNotice("")}>
          {notice}
        </Alert>
      )}
      {history ? (
        <History key={revision} />
      ) : (
        <>
          {error ? (
            <Alert severity="error">
              Données indisponibles ou périmées : {error}
            </Alert>
          ) : null}
          {error && !processes?.length ? null : processes === null ? (
            <Box sx={{ p: 2, display: "flex", justifyContent: "center" }}>
              <CircularProgress size={1.5} />
            </Box>
          ) : processes.length === 0 ? (
            <Typography variant="body2" color="textSecondary" sx={{ p: 2 }}>
              Aucun processus géré pour l’instant. Quand l’assistant lance une
              tâche de fond avec ob-process, elle apparaît ici avec sa
              consommation et un bouton d’arrêt.
            </Typography>
          ) : (
            processes.map((process) => (
              <Paper
                key={`${process.id}:${process.startedAt}`}
                variant="outlined"
                sx={{ p: 1.25, minWidth: 0 }}
              >
                <Stack direction="row" spacing={1} alignItems="center">
                  <Stack sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant="body2" noWrap>
                      {process.name}
                    </Typography>
                    <Typography variant="caption" color="textSecondary" noWrap>
                      {process.cmd || process.id}
                    </Typography>
                  </Stack>
                </Stack>
                <Stack direction="row" sx={{ flexWrap: "wrap", gap: 1 }}>
                  <Chip
                    size="small"
                    label={`CPU ${formatCpu(process.cpuPercent)}`}
                  />
                  <Chip
                    size="small"
                    label={`RAM ${formatBytes(process.rssBytes)}`}
                  />
                  <Chip
                    size="small"
                    label={formatUptime(process.uptimeSeconds)}
                  />
                </Stack>
                <Typography variant="caption" color="textSecondary">
                  pid {process.pid} · thread {shortSession(process.session)} ·{" "}
                  {process.id}
                </Typography>
                <Stack direction="row" sx={{ flexWrap: "wrap", gap: 1 }}>
                  {busyId === process.id
                    ? "Arrêt en cours…"
                    : (["stop", "kill"] as const).map((action) => (
                        <Button
                          key={action}
                          size="small"
                          disabled={!!busyId || !!error}
                          color={action === "kill" ? "error" : "primary"}
                          onClick={() => void terminate(process, action)}
                        >
                          {confirmId ===
                          `${action}:${process.id}:${process.startedAt}`
                            ? "Confirmer : "
                            : ""}
                          {action === "kill" ? "Tuer" : "Arrêter"}
                        </Button>
                      ))}
                </Stack>
                <ProcessLog id={process.id} />
              </Paper>
            ))
          )}
        </>
      )}
    </Stack>
  )
}
