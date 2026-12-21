import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useRef, useState } from "react"
import type {
  WorkerCommand,
  WorkerDelivery,
  WorkerOverview,
  WorkerStatus,
} from "../../../packages/plugin-kit/src/worker-pilot"
import { ApiHttpError, api } from "./api"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import Stack from "./stack"
import { WorkerRooms } from "./WorkerRooms"

const url = "/api/worker-pilot"
type Reply = { secret?: string; state?: string; deliveries?: WorkerDelivery[] }
const ref = ({ plugin, revision }: WorkerStatus) => ({ plugin, revision })

function submit(action: WorkerCommand, signal: AbortSignal) {
  return api<Reply>(url, {
    method: "POST",
    body: JSON.stringify({ confirmed: true, action }),
    cache: "no-store",
    signal,
  })
}

export function WorkerPanel({
  fr = false,
  plugins = false,
  onInstalled,
}: {
  fr?: boolean
  plugins?: boolean
  onInstalled?: () => Promise<void>
}) {
  const [overview, setOverview] = useState<WorkerOverview>()
  const [pending, setPending] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [secret, setSecret] = useState<{ plugin: string; value: string }>()
  const [history, setHistory] = useState<{
    grant: string
    rows: WorkerDelivery[]
  }>()
  useDirtyFlag(!!secret || busy)
  const active = useRef<AbortController | null>(null)
  const t = (en: string, francais: string) => (fr ? francais : en)
  const load = useCallback(async (signal: AbortSignal) => {
    const next = await api<WorkerOverview>(url, { signal, cache: "no-store" })
    // A stale proxy or older host can return another endpoint’s shape.
    // Keep legacy page controls usable and withhold Worker actions.
    if (!Array.isArray(next?.installed) || !Array.isArray(next?.staged))
      throw Error("Invalid Worker overview")
    if (!signal.aborted) setOverview(next)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller
    load(controller.signal).catch((e) => {
      if (
        !controller.signal.aborted &&
        !(e instanceof ApiHttpError && e.status === 404)
      )
        setError(true)
    })
    return () => controller.abort()
  }, [load])
  async function run(action?: WorkerCommand, question?: string) {
    const signal = active.current?.signal
    if (
      !signal ||
      signal.aborted ||
      busy ||
      (question && !window.confirm(question))
    )
      return
    setBusy(true)
    setSecret(undefined)
    setHistory(undefined)
    setError(false)
    let submitted = false
    try {
      if (action) {
        if (action.op === "activate") setPending(action.operationId)
        let result = await submit(action, signal)
        submitted = true
        if (action.op === "activate") {
          for (let n = 0; n < 6 && result.state === "running"; n++) {
            await new Promise((resolve) => setTimeout(resolve, 200))
            if (signal.aborted) return
            result = await submit(
              { op: "progress", operationId: action.operationId },
              signal,
            )
          }
        }
        if (action.op === "activate" || action.op === "progress") {
          if (result.state === "running") return
          setPending(undefined)
          if (result.state !== "completed") throw Error("activation incomplete")
          if (!signal.aborted) void onInstalled?.()
        }
        if (signal.aborted) return
        if (action.op === "rotate" && result.secret)
          setSecret({ plugin: action.target.plugin, value: result.secret })
        if (action.op === "receipts" && result.deliveries)
          setHistory({ grant: action.grant, rows: result.deliveries })
      }
      await load(signal)
    } catch (err) {
      // A rejected submission has no receipt. A dropped response might.
      if (
        err instanceof ApiHttpError &&
        err.status < 500 &&
        ((!submitted && action?.op === "activate") ||
          (action?.op === "progress" && err.status === 409))
      )
        setPending(undefined)
      setError(true)
      setOverview(undefined)
    } finally {
      setBusy(false)
    }
  }
  if (!overview && !error && !pending) return null
  function control(label: string, action: WorkerCommand, detail: string) {
    const id =
      "target" in action
        ? action.target.plugin
        : "candidate" in action
          ? action.candidate.plugin
          : ""
    return (
      <Button
        size="small"
        disabled={busy || (!!pending && action.op === "activate")}
        onClick={() => void run(action, `${label} · ${id}\n\n${detail}`)}
      >
        {label}
      </Button>
    )
  }
  const socketPermission = t(
    "Owner sessions can join approved rooms over WebSocket, increment counters and receive live counts.",
    "Les sessions du propriétaire peuvent rejoindre les salons autorisés par WebSocket, incrémenter les compteurs et voir les mises à jour en direct.",
  )
  const reset = t(
    "This stops the process and its peers. Approve placement and access again.",
    "Le processus et ses voisins s’arrêteront. Autorisez de nouveau le placement et l’accès.",
  )
  function card(item: WorkerStatus) {
    const { route, placement, plugin } = item
    const grant = route?.grant
    const target = ref(item)
    const connection = placement?.id
    const peers = placement?.peers.join(", ")
    const health = !item.enabled
      ? t("Paused", "En pause")
      : !placement
        ? item.rooms
          ? t("On demand", "À la demande")
          : t("Placement required", "Placement requis")
        : placement.health === "asleep"
          ? t("Idle", "En veille")
          : placement.health === "running"
            ? t("Running", "En marche")
            : placement.health
    const provider = overview?.installed.find(
      (p) => p.plugin === grant?.provider.plugin,
    )
    return (
      <Paper
        key={plugin}
        variant="outlined"
        sx={{ p: 2, minWidth: 0, overflowWrap: "anywhere" }}
      >
        <Stack spacing={1}>
          <Stack
            direction="row"
            spacing={1}
            flexWrap="wrap"
            alignItems="center"
          >
            <Typography variant="subtitle1" component="h3">
              {item.name} · v{item.version}
            </Typography>
            <Chip size="small" label={health} />
            {placement && (
              <Chip
                size="small"
                label={
                  peers
                    ? t("Shared with ", "Partagé avec ") + peers
                    : t("Dedicated", "Dédié")
                }
              />
            )}
          </Stack>
          <Typography variant="caption">
            {plugin} · {t("Deployment", "Déploiement")}{" "}
            <code>{item.digest.slice(0, 12)}</code>
          </Typography>
          {peers && (
            <Alert severity="info">
              {t(
                "Restarting this process also interrupts ",
                "Un redémarrage interrompt aussi ",
              )}
              {peers}.
            </Alert>
          )}
          {(item.cleanupPending || item.blocked) && (
            <Alert severity="warning">
              {t(
                "Operator attention required. Check the bundle and process cleanup.",
                "Vérifiez la version et le nettoyage du processus avec l’administrateur.",
              )}
            </Alert>
          )}
          {route && (
            <>
              <code>
                POST {window.location.origin}
                {route.path}
              </code>
              <Typography variant="body2">
                {route.secured
                  ? t("Secret active", "Secret actif")
                  : t("Endpoint closed", "Point d’accès fermé")}{" "}
                ·{" "}
                {grant
                  ? `${route.binding} → ${grant.provider.plugin} · orders.v1.record`
                  : t(
                      "Provider access required",
                      "Accès au fournisseur requis",
                    )}
              </Typography>
              {grant && (!placement || !provider?.placement) && (
                <Typography variant="body2">
                  {t(
                    "Approve a shared process or a dedicated process for each plugin.",
                    "Autorisez un processus partagé ou un processus dédié à chaque extension.",
                  )}
                </Typography>
              )}
            </>
          )}
          {item.rooms && item.enabled && (
            <WorkerRooms
              key={item.revision}
              rooms={item.rooms}
              socket={item.socket}
              target={target}
              fr={fr}
              busy={busy}
              control={control}
            />
          )}
          <Stack direction="row" spacing={1} flexWrap="wrap">
            {item.enabled && route && (
              <>
                {control(
                  route.secured
                    ? t("Rotate secret", "Renouveler le secret")
                    : t("Create secret", "Créer le secret"),
                  { op: "rotate", target, connection },
                  reset,
                )}
                {route.secured &&
                  control(
                    t("Close endpoint", "Fermer le point d’accès"),
                    { op: "clear", target, connection },
                    reset,
                  )}
                {grant ? (
                  <>
                    {control(
                      t("Revoke access", "Révoquer l’accès"),
                      { op: "revoke", target, grant: grant.id },
                      `${grant.provider.plugin} · orders.v1.record`,
                    )}
                    {!placement &&
                      !provider?.placement &&
                      control(
                        t("Share process", "Partager le processus"),
                        {
                          op: "share",
                          target,
                          provider: grant.provider,
                          grant: grant.id,
                        },
                        `${grant.provider.plugin} · ${t("Only share trusted code. A crash stops both plugins.", "Partagez seulement du code de confiance. Une panne arrête les deux extensions.")}`,
                      )}
                    <Button
                      size="small"
                      disabled={busy}
                      onClick={() =>
                        void run({ op: "receipts", target, grant: grant.id })
                      }
                    >
                      {t("View receipts", "Voir les reçus")}
                    </Button>
                  </>
                ) : (
                  route.providers.map((p) => (
                    <span key={p.plugin}>
                      {control(
                        t("Authorize ", "Autoriser ") + p.plugin,
                        { op: "bind", target, provider: p },
                        `${route.binding} → ${p.plugin} · orders.v1.record · database.receipt\n${p.revision}`,
                      )}
                    </span>
                  ))
                )}
              </>
            )}
            {item.rooms?.some((r) => r.granted)
              ? null
              : placement
                ? control(
                    t("Disconnect process", "Déconnecter le processus"),
                    { op: "disconnect", target, connection },
                    peers || plugin,
                  )
                : item.enabled &&
                  !item.rooms &&
                  !item.blocked &&
                  control(
                    t("Use dedicated process", "Utiliser un processus dédié"),
                    { op: "dedicate", target },
                    item.digest,
                  )}
            {item.enabled
              ? control(
                  t("Pause", "Suspendre"),
                  { op: "disable", target, connection },
                  reset,
                )
              : !item.blocked &&
                control(
                  t("Resume", "Reprendre"),
                  { op: "resume", target },
                  item.digest,
                )}
          </Stack>
          {route && item.enabled && !route.providers.length && (
            <Typography variant="body2">
              {t(
                "Activate or resume a compatible orders.v1 provider.",
                "Activez ou réactivez un fournisseur orders.v1 compatible.",
              )}
            </Typography>
          )}
          {history && history.grant === grant?.id && (
            <div aria-live="polite">
              <Typography variant="caption">
                {t(
                  "Up to 20 receipts from the ledger’s latest 100 commits.",
                  "Jusqu’à 20 reçus parmi les 100 derniers enregistrements du registre.",
                )}
              </Typography>
              {history.rows.length ? (
                <ol>
                  {history.rows.map((d) => (
                    <li key={d.receipt}>
                      <time dateTime={new Date(d.at).toISOString()}>
                        {new Date(d.at).toLocaleString(fr ? "fr" : "en")}
                      </time>{" "}
                      · <code>{d.receipt}</code>
                    </li>
                  ))}
                </ol>
              ) : (
                t("No recent receipts.", "Aucun reçu récent.")
              )}
            </div>
          )}
        </Stack>
      </Paper>
    )
  }
  return (
    <section data-ob-ui-protected="true" aria-label="Workers" aria-busy={busy}>
      <Stack spacing={1.5}>
        <Stack
          direction="row"
          alignItems="center"
          justifyContent="space-between"
        >
          <Typography variant="h6" component="h2">
            {plugins
              ? t("Worker deployments", "Déploiements Worker")
              : t("Worker endpoints", "Points d’accès Worker")}
          </Typography>
          <Button size="small" disabled={busy} onClick={() => void run()}>
            {t("Refresh", "Actualiser")}
          </Button>
        </Stack>
        <Typography variant="body2">
          {t(
            "Workers run on demand without waking the Linux desktop.",
            "Les Workers s’exécutent à la demande sans réveiller le bureau Linux.",
          )}
        </Typography>
        {secret && (
          <div data-ob-secret="" data-ob-ui-sensitive="true">
            <Alert severity="warning">
              {secret.plugin} ·{" "}
              {t(
                "Save this secret now. You cannot retrieve it later.",
                "Conservez ce secret maintenant. Il ne sera plus affiché.",
              )}
            </Alert>
            <input
              aria-label={t("One-time secret", "Secret à usage unique")}
              readOnly
              value={secret.value}
              style={{ width: "100%", boxSizing: "border-box" }}
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button onClick={() => setSecret(undefined)}>
              {t("Dismiss", "Masquer")}
            </Button>
          </div>
        )}
        {error && (
          <Alert severity="error">
            {t(
              "Worker status unavailable. Refresh before retrying.",
              "État indisponible. Actualisez avant de réessayer.",
            )}
          </Alert>
        )}
        {pending && (
          <Alert
            severity="info"
            action={
              <Button
                disabled={busy}
                onClick={() =>
                  void run({ op: "progress", operationId: pending })
                }
              >
                {t("Check status", "Vérifier l’état")}
              </Button>
            }
          >
            {t("Activation pending", "Activation en cours")} ·{" "}
            <code>{pending}</code>
            {overview && !busy && (
              <Button size="small" onClick={() => setPending(undefined)}>
                {t("Dismiss tracking", "Masquer le suivi")}
              </Button>
            )}
          </Alert>
        )}
        {!!overview?.unavailable && (
          <Alert severity="warning">
            {t(
              "Some staged Workers need to be reviewed again.",
              "Certaines versions nécessitent une nouvelle vérification.",
            )}
          </Alert>
        )}
        {overview?.staged.map((c) => (
          <Paper
            variant="outlined"
            key={c.id}
            sx={{ p: 2, overflowWrap: "anywhere" }}
          >
            {c.plugin} · v{c.version} · <code>{c.digest.slice(0, 12)}</code>
            {c.socket && (
              <Typography variant="body2">{socketPermission}</Typography>
            )}
            {c.namespace && (
              <Typography variant="body2">
                {c.namespace} ·{" "}
                {t(
                  "Persistent counters with reset alarms. Each room requires separate approval.",
                  "Compteurs persistants avec alarmes de remise à zéro. Chaque salon nécessite une autorisation distincte.",
                )}
              </Typography>
            )}
            {control(
              t("Activate reviewed bundle", "Activer la version vérifiée"),
              {
                op: "activate",
                candidate: c,
                operationId: crypto.randomUUID(),
              },
              (c.socket ? `${socketPermission}\n` : "") +
                (c.namespace
                  ? c.namespace +
                    " · increment · " +
                    t("reset alarm", "alarme de remise à zéro") +
                    "\n"
                  : "") +
                c.digest +
                (c.parent ? `\n${reset}` : ""),
            )}
          </Paper>
        ))}
        {overview && !overview.installed.length && (
          <Typography>
            {t("No Workers installed.", "Aucun Worker installé.")}
          </Typography>
        )}
        {overview?.installed.map(card)}
      </Stack>
    </section>
  )
}
