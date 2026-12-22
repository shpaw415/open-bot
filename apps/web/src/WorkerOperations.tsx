import Alert from "@shpaw415/mui-lite/Alert"
import Typography from "@shpaw415/mui-lite/Typography"
import type {
  WorkerOperations as Sample,
  WorkerAlert,
} from "../../../packages/plugin-kit/src/worker-pilot"
import Stack from "./stack"

export function WorkerOperations({
  sample: s,
  t,
}: {
  sample: Sample
  t: (en: string, fr: string) => string
}) {
  const messages: Record<WorkerAlert, string> = {
    validation: t(
      "Deployment failed before saving. Check the review, revision and placement.",
      "Échec avant l’enregistrement. Vérifiez l’approbation, la révision et le placement.",
    ),
    commit: t(
      "Deployment transaction failed. Check storage and compare the active and staged versions before retrying.",
      "Échec de la transaction. Vérifiez le stockage et comparez les versions active et préparée avant de réessayer.",
    ),
    deployment: t(
      "Deployment failed. Verify the active version before retrying.",
      "Échec du déploiement. Vérifiez la version active avant de réessayer.",
    ),
    interrupted: t(
      "Completion is unknown. Compare the active digest with the reviewed release.",
      "Résultat inconnu. Comparez l’empreinte active à celle de la version approuvée.",
    ),
    blocked: t(
      "Check the blocked installation’s bundle and runtime.",
      "Vérifiez le paquet et le moteur de l’installation bloquée.",
    ),
    cleanup: t(
      "Cleanup failed. Check the controller before starting another process.",
      "Échec du nettoyage. Vérifiez le contrôleur avant de démarrer un autre processus.",
    ),
    runner: t(
      "A process failed. Check its peers before disconnecting it.",
      "Un processus a échoué. Vérifiez les extensions associées avant de le déconnecter.",
    ),
    dispatch: t(
      "A call failed. Check receipts before retrying the same event.",
      "Un appel a échoué. Consultez les reçus avant de renvoyer le même événement.",
    ),
    quota: t(
      "A limit was reached. Check refusals before retrying.",
      "Une limite a été atteinte. Consultez les refus avant de réessayer.",
    ),
    alarm: t(
      "An alarm exhausted its retries. Check the room and its permissions.",
      "Une alarme a épuisé ses tentatives. Vérifiez le salon et ses autorisations.",
    ),
  }
  const mib = (bytes: number | null) =>
    bytes === null
      ? t("unavailable", "indisponible")
      : `${(bytes / 2 ** 20).toFixed(2)} MiB`
  const r = s.refusals
  const l = s.limits
  return (
    <>
      {s.alerts.map((a) => (
        <Alert key={a} severity="warning">
          {messages[a]}
        </Alert>
      ))}
      <details>
        <summary style={{ cursor: "pointer" }}>
          {t("Worker operations", "Exploitation des Workers")} · {s.groups}{" "}
          {t("groups", "groupes")} · {s.reservations}/{l.reservations}{" "}
          {t("runners", "processus")}
        </summary>
        <Stack spacing={1} sx={{ mt: 1, overflowWrap: "anywhere" }}>
          <Typography variant="body2">
            {t(
              "This account on this controller, including site runners. Refresh to update.",
              "Ce compte sur ce contrôleur, y compris les processus des sites. Actualisez pour mettre à jour.",
            )}
          </Typography>
          <Typography variant="body2">
            <strong>{t("Last 60 seconds", "60 dernières secondes")}</strong>
            <br />
            {t("Calls", "Appels")} {s.calls}/{l.calls} ·{" "}
            {t("Cold starts", "Démarrages à froid")} {s.starts}/{l.starts} ·{" "}
            {t("Failed calls", "Appels échoués")} {s.failures} ·{" "}
            {t("Longest wait", "Attente maximale")} {s.maxQueueMs} ms
          </Typography>
          <Typography variant="body2">
            {t("Refusals", "Refus")} · {t("Calls", "Appels")} {r.calls} ·{" "}
            {t("Starts", "Démarrages")} {r.starts} · {t("Queues", "Files")}{" "}
            {r.queue} · HTTP {r.http} · WebSocket {r.sockets} ·{" "}
            {t("Storage", "Stockage")} {r.storage} · Sites {r.site}
          </Typography>
          <Typography variant="body2">
            <strong>{t("Current usage", "Utilisation actuelle")}</strong>
            <br />
            {t("Queued", "En attente")} {s.queued}/{l.queued} ·{" "}
            {t("Draining", "Arrêt en cours")} {s.draining} ·{" "}
            {t("Working memory", "Mémoire utilisée")} {mib(s.workingBytes)} ·{" "}
            {t("Reserved", "Réservée")} {s.reservedMiB} MiB
          </Typography>
          <Typography variant="body2">
            {t("Bundles", "Paquets")} {mib(s.storage.bundleBytes)} · SQLite{" "}
            {mib(s.storage.ledgerBytes)} · {t("Rooms", "Salons")}{" "}
            {s.storage.rooms} · {t("Log entries", "Entrées du journal")}{" "}
            {s.storage.entries} · {t("Failed alarms", "Alarmes en échec")}{" "}
            {s.storage.failedAlarms}
          </Typography>
          <Typography variant="body2">
            WebSockets {s.sockets} · {t("Buffered bytes", "Octets en attente")}{" "}
            {s.backlogBytes}
          </Typography>
        </Stack>
      </details>
    </>
  )
}
