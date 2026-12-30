import { useDashboardText } from "../dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import { useEffect, useRef, useState } from "react"
import type { ScalingView } from "../../../control/src/nodes/scaling-view"
import { api } from "../api"

const path = "/api/admin/scaling"
const results = {
  none: "Waiting for the first scheduler observation.",
  failed:
    "The last check failed. Verify the controller journal before continuing.",
  inventory: "Provider inventory could not be reconciled.",
  budget: "New purchases are frozen.",
  waiting: "The queue did not require more eligible capacity.",
  kept: "The existing machine was retained.",
  changed: "The controller processed a lifecycle step.",
  idle: "No additional capacity was needed.",
}
const alerts = {
  spent: "Accrued charges reached the budget.",
  projected: "Projected charges reached the budget.",
  capacity: "Reserving one VM would reach the budget.",
}

const kinds = ["desktop", "sandbox", "worker"] as const
const labels = {
  desktop: "Desktop wakes",
  sandbox: "Sandboxes",
  worker: "Open Bot API Workers",
}
const reasons = [
  "quota",
  "policy",
  "storage",
  "database",
  "provider",
  "other",
] as const

function count(value: number) {
  return Number.isSafeInteger(value) && value >= 0
}

// A successful status code can still carry an HTML fallback or a response
// from a different dashboard version. Never infer enabled from missing data.
function valid(view: ScalingView) {
  if (
    typeof view?.paused !== "boolean" ||
    typeof view.busy !== "boolean" ||
    !["empty", "starting", "ready", "draining", "deleting", "removed"].includes(
      view.phase,
    ) ||
    typeof view.result !== "string" ||
    !Object.hasOwn(results, view.result)
  )
    return false
  const r = view.reading
  if (r === null) return true
  if (
    view.paused ||
    !r ||
    !count(r.validForMs) ||
    r.validForMs > 15000 ||
    !count(r.hosts) ||
    r.hosts < 2 ||
    r.hosts > 32 ||
    !count(r.minAvailableMiB) ||
    !kinds.every(
      (k) => count(r.waiting?.[k]?.count) && count(r.waiting[k].oldestMs),
    ) ||
    !reasons.every((k) => count(r.blocked?.[k]))
  )
    return false
  const c = r.costs
  return (
    c === null ||
    (!!c &&
      typeof c.currency === "string" &&
      /^[A-Z]{3}$/.test(c.currency) &&
      (c.alert === null ||
        (typeof c.alert === "string" && Object.hasOwn(alerts, c.alert))) &&
      [c.accrued, c.projected, c.withCapacity, c.budget].every(
        (value) => typeof value === "string" && /^\d{1,18}\.\d{6}$/.test(value),
      ))
  )
}

export function Scaling() {
  const { tr } = useDashboardText()
  const resultLabels = tr.base === "fr" ? {
    none: "En attente de la première observation du planificateur.",
    failed: "Échec du dernier contrôle. Vérifiez le journal du contrôleur avant de continuer.",
    inventory: "Impossible de rapprocher les données du fournisseur.",
    budget: "Les nouveaux achats sont suspendus.",
    waiting: "La file n’avait pas besoin de ressources supplémentaires admissibles.",
    kept: "La machine existante a été conservée.",
    changed: "Le contrôleur a traité une étape du cycle de vie.",
    idle: "Aucune capacité supplémentaire nécessaire.",
  } : results
  const alertLabels = tr.base === "fr" ? {
    spent: "Les frais cumulés atteignent le budget.",
    projected: "Les frais prévus atteignent le budget.",
    capacity: "La réservation d’une machine virtuelle atteindrait le budget.",
  } : alerts
  const kindLabels = tr.base === "fr" ? {desktop: "Réveils du bureau", sandbox: "Bacs à sable", worker: "Workers de l’API Open Bot"} : labels
  const [data, setData] = useState<ScalingView>()
  const [error, setError] = useState("")
  const [action, setAction] = useState({ sending: false })
  const { sending } = action
  const pollController = useRef<AbortController | null>(null)
  useEffect(() => {
    if (action.sending) return
    const controller = new AbortController()
    pollController.current = controller
    let timer: ReturnType<typeof setTimeout>
    let expiry: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const start = performance.now()
        const next = await api<ScalingView>(path, {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(6000),
          ]),
          cache: "no-store",
        })
        if (controller.signal.aborted) return
        if (!valid(next)) throw Error()
        const ttl =
          (next.reading?.validForMs ?? 0) - (performance.now() - start)
        clearTimeout(expiry)
        setData(ttl > 0 ? next : { ...next, reading: null })
        if (ttl > 0)
          expiry = setTimeout(() => {
            if (!controller.signal.aborted) setData({ ...next, reading: null })
          }, ttl)
        setError("")
      } catch {
        if (controller.signal.aborted) return
        clearTimeout(expiry)
        setData(undefined)
        setError(tr("Scaling status unavailable. Retrying automatically."))
      }
      timer = setTimeout(poll, 4000)
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
      clearTimeout(expiry)
    }
  }, [action, tr])

  async function pause() {
    pollController.current?.abort()
    setAction({ sending: true })
    setData(undefined)
    try {
      const next = await api<ScalingView>(`${path}/pause`, {
        method: "POST",
        headers: { "x-open-bot-scaling": "pause" },
        signal: AbortSignal.timeout(6000),
      })
      if (!valid(next) || next.paused !== true) throw Error()
      setData(next)
      setError("")
    } catch {
      setError(tr("Pause could not be confirmed. Checking the controller."))
    } finally {
      setAction({ sending: false })
    }
  }

  const reading = data?.reading
  const costs = reading?.costs
  return (
    <section className="ob-release" aria-label={tr("Scaling pilot")}>
      <div className="ob-release-row">
        <h2>{tr("Scaling pilot")}</h2>
        <Button
          variant="outlined"
          color="error"
          disabled={sending || data?.paused}
          onClick={pause}
        >
          {sending ? tr("Pausing…") : tr("Pause automation")}
        </Button>
      </div>
      <p>
        {tr("Pausing blocks new scaling operations. Existing workloads continue. A request already sent to OVHcloud may finish. Only the operator can resume.")}
      </p>
      {error && <Alert severity="warning">{error}</Alert>}
      {data ? (
        <>
          <div aria-live="polite">
            <strong>
              {data.paused ? tr("Paused") : tr("Enabled")}
              {data.busy ? tr(" · Check in progress") : ""}
            </strong>
            <p>{tr("Managed VM · ")}{data.phase}</p>
            <p>{resultLabels[data.result]}</p>
          </div>
          {reading ? (
            <>
              <div>
                <h3>{tr("Last observation")}</h3>
                <p>
                  {reading.hosts}{tr(" healthy manual hosts · Lowest available memory")}{" "}
                  {reading.minAvailableMiB}{tr(" MiB")}
                </p>
                <div className="ob-scaling-queues">
                  {kinds.map((kind) => {
                    const queue = reading.waiting[kind]
                    return (
                      <div key={kind}>
                        <strong>{kindLabels[kind]}</strong>
                        <div>{queue.count}{tr(" waiting")}</div>
                        {queue.count > 0 && (
                          <small>{tr("Oldest wait ")}{queue.oldestMs} ms</small>
                        )}
                      </div>
                    )
                  })}
                </div>
                <p>
                  {tr("Other delays ·")}{" "}
                  {reasons
                    .filter((name) => reading.blocked[name] > 0)
                    .map((name) => `${tr.base === "fr" ? ({ quota: "quota", policy: "politique", storage: "stockage", database: "base de données", provider: "fournisseur", other: "autre" })[name] : name} ${reading.blocked[name]}`)
                    .join(" · ") || tr("None")}
                </p>
              </div>
              {costs ? (
                <div>
                  <h3>{tr("Monthly spending · ")}{costs.currency}</h3>
                  {costs.alert && (
                    <Alert severity="warning">
                      {alertLabels[costs.alert]}{tr(" New purchases are frozen.")}
                    </Alert>
                  )}
                  <dl className="ob-scaling-costs">
                    <dt>{tr("Accrued")}</dt>
                    <dd>{costs.accrued}</dd>
                    <dt>{tr("Projected")}</dt>
                    <dd>{costs.projected}</dd>
                    <dt>{tr("With one VM reserved")}</dt>
                    <dd>{costs.withCapacity}</dd>
                    <dt>Budget</dt>
                    <dd>{costs.budget}</dd>
                  </dl>
                </div>
              ) : (
                <Alert severity="warning">
                  {tr("Fresh spending evidence is required before another purchase.")}
                </Alert>
              )}
            </>
          ) : (
            <p>{tr("No fresh queue or cost readings.")}</p>
          )}
        </>
      ) : (
        !sending && !error && <output>{tr("Loading scaling status…")}</output>
      )}
    </section>
  )
}
