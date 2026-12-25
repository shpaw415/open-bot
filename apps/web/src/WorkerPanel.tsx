import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import type {
  WorkerCommand,
  WorkerDelivery,
  WorkerOverview,
  WorkerPreview,
  WorkerStatus,
} from "../../../packages/plugin-kit/src/worker-pilot"
import { workerDisclosure } from "../../../packages/plugin-kit/src/worker-pilot"
import { ApiHttpError, api } from "./api"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import Stack from "./stack"
import { WorkerImport } from "./WorkerImport"
import { WorkerOperations } from "./WorkerOperations"
import { WorkerRooms } from "./WorkerRooms"
import { WorkerSummary, workerRole } from "./WorkerSummary"

const url = "/api/worker-pilot"
function accessUnavailable(error: unknown) {
  return error instanceof ApiHttpError && [401, 403, 404].includes(error.status)
}

type Reply = {
  preview?: WorkerPreview
  cleanupPending?: boolean
  secret?: string
  state?: string
  deliveries?: WorkerDelivery[]
}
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
  onInstalled,
}: {
  fr?: boolean
  onInstalled?: () => Promise<void>
}) {
  const prefix = useId()
  const [overview, setOverview] = useState<WorkerOverview>()
  const [pending, setPending] = useState<string>()
  const [interrupted, setInterrupted] = useState<string>()
  const [cleanup, setCleanup] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<"unavailable" | "error">()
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
    if (!Array.isArray(next?.installed) || !Array.isArray(next?.staged))
      throw Error("Invalid Worker overview")
    if (!signal.aborted) setOverview(next)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller
    load(controller.signal).catch((e) => {
      if (!controller.signal.aborted)
        setFailure(accessUnavailable(e) ? "unavailable" : "error")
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
    setFailure(undefined)
    let submitted = false
    try {
      if (action) {
        if (action.op === "activate" || action.op === "rollback")
          setPending(action.operationId)
        let result = await submit(action, signal)
        submitted = true
        if (action.op === "inspect") return result.preview
        if (action.op === "remove") {
          setCleanup(!!result.cleanupPending)
          if (!signal.aborted) void onInstalled?.()
        }
        if (action.op === "activate" || action.op === "rollback") {
          for (let n = 0; n < 6 && result.state === "running"; n++) {
            await new Promise((resolve) => setTimeout(resolve, 200))
            if (signal.aborted) return
            result = await submit(
              { op: "progress", operationId: action.operationId },
              signal,
            )
          }
        }
        if (
          action.op === "activate" ||
          action.op === "rollback" ||
          action.op === "progress"
        ) {
          if (result.state === "running") return
          setPending(undefined)
          setInterrupted(
            result.state === "unknown" ? action.operationId : undefined,
          )
          if (result.state !== "completed" && result.state !== "unknown")
            throw Error("activation incomplete")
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
      if (signal.aborted) return
      if (accessUnavailable(err)) {
        setInterrupted(undefined)
        setCleanup(false)
        setSecret(undefined)
        setHistory(undefined)
        setPending(undefined)
        setOverview(undefined)
        setFailure("unavailable")
        return
      }
      if (action?.op === "inspect") return
      // A rejected submission has no receipt. A dropped response might.
      if (
        err instanceof ApiHttpError &&
        err.status < 500 &&
        ((!submitted &&
          (action?.op === "activate" || action?.op === "rollback")) ||
          (action?.op === "progress" && err.status === 409))
      )
        setPending(undefined)
      setFailure("error")
      setOverview(undefined)
    } finally {
      setBusy(false)
    }
  }
  const loading = !overview && !failure && !pending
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
        disabled={
          busy ||
          (!!pending && (action.op === "activate" || action.op === "rollback"))
        }
        onClick={() => void run(action, `${label} · ${id}\n\n${detail}`)}
      >
        {label}
      </Button>
    )
  }
  const socketPermission = (namespace?: string) =>
    namespace === "rooms.v2"
      ? t(
          "Owner sessions can join approved rooms over WebSocket, see the count and peak, increment and, with permission, decrement.",
          "Les sessions du propriétaire peuvent rejoindre les salons autorisés par WebSocket, voir le compteur et le maximum, incrémenter et, sur autorisation, décrémenter.",
        )
      : t(
          "Owner sessions can join approved rooms over WebSocket, increment counters and receive live counts.",
          "Les sessions du propriétaire peuvent rejoindre les salons autorisés par WebSocket, incrémenter les compteurs et voir les mises à jour en direct.",
        )
  const reset = t(
    "This stops the process and its peers. Approve placement and access again.",
    "Le processus et ses voisins s’arrêteront. Autorisez de nouveau le placement et l’accès.",
  )
  function card(item: WorkerStatus) {
    const previous = overview?.previous?.find((c) => c.plugin === item.plugin)
    const staged = overview?.discardable?.some((c) => c.plugin === item.plugin)
    const { route, placement, plugin } = item
    const grant = route?.grant
    const method = route
      ? `${route.interface ?? "orders.v1"}.${route.operation}`
      : ""
    const destination = (provider: string) =>
      [provider, method, "database.receipt", route?.tables?.[provider]]
        .filter(Boolean)
        .join(" · ")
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
            : placement.health === "draining"
              ? t("Draining", "Arrêt en cours")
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
            <Typography
              variant="subtitle1"
              component="h3"
              id={`${prefix}-${plugin}`}
              tabIndex={-1}
            >
              {item.name} · v{item.version}
            </Typography>
            <Chip size="small" label={workerRole(item, t)} />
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
            <code>{item.digest}</code> · <code>{item.revision}</code>
          </Typography>
          {placement?.recentFailure && (
            <Alert severity="warning">
              {t(
                "A call in this group failed in the last 60 seconds.",
                "Un appel de ce groupe a échoué dans les 60 dernières secondes.",
              )}
            </Alert>
          )}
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
                {route.secret &&
                  `${route.secret} · ${t("Verification only", "Vérification uniquement")} · `}
                {route.secured
                  ? t("Secret active", "Secret actif")
                  : t("Endpoint closed", "Point d’accès fermé")}{" "}
                ·{" "}
                {grant
                  ? `${route.binding} → ${destination(grant.provider.plugin)}`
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
              version={item.roomVersion}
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
                  route.secret
                    ? `${method} · ${route.secret} · ${t("Verification only", "Vérification uniquement")} · ${reset}`
                    : reset,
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
                      destination(grant.provider.plugin),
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
                        {
                          op: "bind",
                          target,
                          provider: p,
                          disclosure: workerDisclosure(route, p),
                        },
                        `${route.secret ? `POST ${route.path} · ${route.secret} (${t("Verification only", "Vérification uniquement")})\n` : ""}${route.binding} → ${destination(p.plugin)}\n${target.revision} → ${p.revision}`,
                      )}
                    </span>
                  ))
                )}
              </>
            )}
            {overview?.operations &&
              placement &&
              !item.rooms &&
              !item.blocked &&
              placement.health !== "draining" &&
              control(
                t("Drain group", "Arrêter après les appels"),
                { op: "drain", target, connection },
                `${[plugin, ...placement.peers].join(", ")}
${t("Block new deliveries and wait up to 10 seconds for current writes. Success removes placement. A timeout reopens admission.", "Bloquer les nouvelles livraisons et attendre les écritures pendant 10 secondes au maximum. Le placement est retiré en cas de succès. Le trafic reprend si le délai expire.")}`,
              )}
            {item.rooms?.some((r) => r.granted)
              ? null
              : placement
                ? control(
                    t("Disconnect process", "Déconnecter le processus"),
                    { op: "disconnect", target, connection },
                    `${[plugin, ...placement.peers].join(", ")}
${t("Interrupt current calls immediately.", "Interrompre immédiatement les appels en cours.")}`,
                  )
                : item.enabled &&
                  !item.rooms &&
                  !item.blocked &&
                  control(
                    t("Use dedicated process", "Utiliser un processus dédié"),
                    { op: "dedicate", target },
                    item.digest,
                  )}
            {previous &&
              control(
                `${t("Roll back to ", "Revenir à ")}v${previous.version}`,
                {
                  op: "rollback",
                  candidate: previous,
                  operationId: crypto.randomUUID(),
                },
                [
                  previous.socket ? socketPermission(previous.namespace) : "",
                  previous.namespace === "rooms.v1" &&
                  item.rooms?.some((row) => row.version === 2)
                    ? t(
                        "Migrated rooms stay unavailable until rooms.v2 returns.",
                        "Les salons migrés resteront indisponibles jusqu’au retour de rooms.v2.",
                      )
                    : "",
                  previous.namespace ?? "",
                  previous.digest,
                  t(
                    "This activates the previous code and keeps current data.",
                    "Le code précédent sera activé et les données actuelles seront conservées.",
                  ),
                  reset,
                ]
                  .filter(Boolean)
                  .join("\n"),
              )}
            {!item.enabled &&
              !placement &&
              !staged &&
              control(
                t("Delete Worker", "Supprimer le Worker"),
                { op: "remove", target, digest: item.digest },
                t(
                  "Permanently delete this installation, both releases, room data and its private ledger?",
                  "Supprimer définitivement cette installation, les deux versions, les données des salons et son registre privé ?",
                ) +
                  "\n" +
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
                "Activate or resume a compatible provider.",
                "Activez ou réactivez un fournisseur compatible.",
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
    <section
      data-ob-ui-protected="true"
      aria-label="Workers"
      aria-busy={busy || loading}
    >
      <Stack spacing={1.5}>
        <Stack
          direction="row"
          alignItems="center"
          justifyContent="space-between"
        >
          <Typography variant="h6" component="h2">
            {t("Worker deployments", "Déploiements Worker")}
          </Typography>
          <Button
            size="small"
            disabled={busy || loading}
            onClick={() => void run()}
          >
            {t("Refresh", "Actualiser")}
          </Button>
        </Stack>
        <Typography variant="body2">
          {t(
            "Workers run on demand without waking the Linux desktop.",
            "Les Workers s’exécutent à la demande sans réveiller le bureau Linux.",
          )}
        </Typography>
        {loading && (
          <output>{t("Loading Workers…", "Chargement des Workers…")}</output>
        )}
        {failure === "unavailable" && (
          <Alert severity="info">
            {t(
              "Worker management is unavailable here. It requires the owner account on the isolated pilot listener with a pinned runtime image. Standard startup only checks readiness.",
              "La gestion des Workers est indisponible ici. Utilisez le compte propriétaire sur le serveur pilote isolé avec une image d’exécution épinglée. Le démarrage standard vérifie uniquement la disponibilité.",
            )}
          </Alert>
        )}
        {overview && (
          <WorkerSummary overview={overview} t={t} prefix={prefix} />
        )}
        {overview?.operations && (
          <WorkerOperations sample={overview.operations} t={t} />
        )}
        {overview?.discardable && (
          <WorkerImport
            busy={busy || !!pending}
            t={t}
            inspect={(source) => run({ op: "inspect", source })}
            stage={async (source, preview) => {
              await run({ op: "stage", source, preview })
            }}
          />
        )}
        {cleanup && (
          <Alert severity="warning">
            {t(
              "Deleted. Ask the operator to check pending cleanup.",
              "Suppression effectuée. Demandez à l’administrateur de vérifier le nettoyage en attente.",
            )}
          </Alert>
        )}
        {interrupted && interrupted !== overview?.latest?.id && (
          <Alert severity="warning">
            {t(
              "Interrupted. Check the installed revision before retrying.",
              "Interrompu. Vérifiez la révision installée avant de réessayer.",
            )}{" "}
            · <code>{interrupted}</code>
          </Alert>
        )}
        {overview?.latest && !pending && (
          <Alert
            severity={
              overview.latest.state === "unknown" ||
              overview.latest.state === "failed"
                ? "warning"
                : "info"
            }
          >
            {t("Last deployment", "Dernier déploiement")} ·{" "}
            <code>{overview.latest.id}</code> ·{" "}
            {overview.latest.state === "unknown"
              ? t(
                  "Interrupted. Check the installed revision before retrying.",
                  "Interrompu. Vérifiez la révision installée avant de réessayer.",
                )
              : overview.latest.state === "running"
                ? t("In progress", "En cours")
                : overview.latest.state === "completed"
                  ? t("Completed", "Terminé")
                  : t("Failed", "Échec")}
          </Alert>
        )}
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
        {failure === "error" && (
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
        {overview?.discardable?.map((c) => (
          <div key={c.id} style={{ overflowWrap: "anywhere" }}>
            {c.plugin} · <code>{c.digest.slice(0, 12)}</code>{" "}
            {control(
              t("Discard staged bundle", "Supprimer la version préparée"),
              { op: "discard", candidate: c },
              c.digest,
            )}
          </div>
        ))}
        {overview?.staged.map((c) => (
          <Paper
            variant="outlined"
            key={c.id}
            sx={{ p: 2, overflowWrap: "anywhere" }}
          >
            {c.plugin} · v{c.version} · <code>{c.digest.slice(0, 12)}</code>
            {c.socket && (
              <Typography variant="body2">
                {socketPermission(c.namespace)}
              </Typography>
            )}
            {c.namespace && (
              <Typography variant="body2">
                {c.namespace} ·{" "}
                {c.namespace === "rooms.v2"
                  ? "increment · decrement · peak · "
                  : ""}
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
              (c.socket ? `${socketPermission(c.namespace)}\n` : "") +
                (c.namespace
                  ? c.namespace +
                    (c.namespace === "rooms.v2"
                      ? " · increment · decrement · peak · "
                      : " · increment · ") +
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
