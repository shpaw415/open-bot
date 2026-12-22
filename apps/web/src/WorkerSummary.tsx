import Button from "@shpaw415/mui-lite/Button"
import type {
  WorkerOverview,
  WorkerStatus,
} from "../../../packages/plugin-kit/src/worker-pilot"
import "./worker-summary.css"

type Translate = (en: string, fr: string) => string

export function workerRole(item: WorkerStatus, t: Translate) {
  if (item.blocked) return t("Blocked", "Bloqué")
  if (item.rooms)
    return item.socket
      ? t("Live rooms", "Salons en direct")
      : t("Rooms", "Salons")
  if (item.route) return "Webhook"
  return t("SQLite provider", "Fournisseur SQLite")
}

export function WorkerSummary({
  overview,
  t,
  prefix,
}: {
  overview: WorkerOverview
  t: Translate
  prefix: string
}) {
  const { installed, staged, operations } = overview
  const paused = installed.filter((item) => !item.enabled).length
  const stats = [
    [t("Installed", "Installés"), installed.length],
    [t("Enabled", "Activés"), installed.length - paused],
    [t("Paused", "En pause"), paused],
    [t("Ready to activate", "Prêts à activer"), staged.length],
  ] as const
  return (
    <div className="worker-summary">
      <dl>
        {stats.map(([label, count]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{count}</dd>
          </div>
        ))}
      </dl>
      {operations && (
        <p>
          {t(
            "60 seconds before refresh, including sites",
            "60 secondes avant l’actualisation, sites inclus",
          )}
          {" · "}
          {t("Calls", "Appels")} {operations.calls}
          {" · "}
          {t("Cold starts", "Démarrages à froid")} {operations.starts}
          {" · "}
          {t("Failed calls", "Appels échoués")} {operations.failures}
        </p>
      )}
      {installed.length > 1 && (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            const worker = new FormData(event.currentTarget).get("worker")
            if (typeof worker === "string")
              document.getElementById(`${prefix}-${worker}`)?.focus()
          }}
        >
          <select
            aria-label={t("Jump to a Worker", "Accéder à un Worker")}
            name="worker"
            defaultValue=""
            required
          >
            <option value="" disabled>
              {t("Jump to a Worker", "Accéder à un Worker")}
            </option>
            {installed.map((item) => (
              <option key={item.plugin} value={item.plugin}>
                {item.plugin} · {workerRole(item, t)}
              </option>
            ))}
          </select>
          <Button variant="outlined" type="submit">
            {t("Go", "Accéder")}
          </Button>
        </form>
      )}
    </div>
  )
}
