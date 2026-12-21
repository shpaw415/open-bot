import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import { type ReactNode, useEffect, useRef, useState } from "react"
import type {
  RoomStatus,
  WorkerCommand,
  WorkerRef,
} from "../../../packages/plugin-kit/src/worker-pilot"
import { useDirtyFlag } from "./dirty-form"
import Stack from "./stack"
import { type RoomView, roomClient } from "./worker-room-client"

// The enclosing panel remounts this component on revision or grant change.
export function LiveWorkerRoom({
  target,
  room,
  period,
  version,
  decrement,
  live,
  fr,
  busy,
  control,
}: {
  target: WorkerRef
  room: string
  period: string
  version: 1 | 2
  decrement?: boolean
  live: NonNullable<RoomStatus["live"]>
  fr: boolean
  busy: boolean
  control: (label: string, action: WorkerCommand, detail: string) => ReactNode
}) {
  const [view, setView] = useState<RoomView>()
  const client = useRef<ReturnType<typeof roomClient> | null>(null)
  useEffect(() => () => client.current?.close(), [])
  useDirtyFlag(!!view?.pending)
  const t = (en: string, french: string) => (fr ? french : en)
  function join() {
    client.current ??= roomClient(target, room, period, setView, version)
    client.current.join()
  }
  function leave() {
    if (
      view?.pending &&
      !window.confirm(
        t(
          "The change may have committed. Leave and stop waiting for its receipt?",
          "La modification a peut-être été enregistrée. Quitter sans attendre le reçu ?",
        ),
      )
    )
      return
    client.current?.close()
    client.current = null
    setView(undefined)
  }
  const status =
    view?.phase === "live"
      ? t("Live count", "Compteur en direct")
      : view?.phase === "joining"
        ? t("Connecting…", "Connexion…")
        : view?.phase === "retrying"
          ? t("Reconnecting…", "Reconnexion…")
          : view?.phase === "offline"
            ? t("Connection interrupted", "Connexion interrompue")
            : t(
                "Connection closed. Check access before rejoining.",
                "Connexion fermée. Vérifiez l’accès avant de rejoindre le salon.",
              )
  return (
    <Stack
      spacing={0.5}
      role="group"
      aria-label={`${t("Live room", "Salon en direct")} · ${room}`}
    >
      {view && (
        <Typography variant="body2" aria-live="polite">
          {status} {view.count !== undefined && <strong>{view.count}</strong>}
          {view.peak !== undefined && ` · ${t("Peak", "Maximum")} ${view.peak}`}
          {view.conflict &&
            t(
              " · Change refused. Check the current count.",
              " · Modification refusée. Vérifiez le compteur.",
            )}
          {view.pending &&
            ` · ${version === 2 ? t("Change unconfirmed", "Modification non confirmée") : t("Increment unconfirmed", "Incrément non confirmé")}`}
        </Typography>
      )}
      <Stack direction="row" flexWrap="wrap" alignItems="center">
        {!view && (
          <Button size="small" disabled={busy} onClick={join}>
            {t("Join room", "Rejoindre le salon")}
          </Button>
        )}
        {view?.phase === "offline" && (
          <Button size="small" disabled={busy} onClick={join}>
            {t("Reconnect", "Se reconnecter")}
          </Button>
        )}
        {view?.phase === "live" && (
          <Button
            size="small"
            variant="outlined"
            disabled={busy || view.pending}
            onClick={() => client.current?.increment()}
          >
            {t("Add 1", "Ajouter 1")}
          </Button>
        )}
        {view?.phase === "live" && version === 2 && decrement && (
          <Button
            size="small"
            variant="outlined"
            disabled={busy || view.pending || !view.count}
            onClick={() => client.current?.decrement()}
          >
            {t("Subtract 1", "Retirer 1")}
          </Button>
        )}
        {view && (
          <Button size="small" onClick={leave}>
            {t("Leave room", "Quitter le salon")}
          </Button>
        )}
      </Stack>
      <Typography variant="caption">
        {t(
          "Connections at last refresh",
          "Connexions à la dernière actualisation",
        )}{" "}
        · {live.connections.length}
        {view?.connection &&
          ` · ${t("This session", "Cette session")} ${view.connection.slice(0, 8)}`}
      </Typography>
      {live.connections.map(({ id, backlog }) => (
        <Stack
          key={id}
          direction="row"
          flexWrap="wrap"
          alignItems="center"
          spacing={1}
        >
          <Typography variant="caption">
            <code>{id.slice(0, 8)}</code> · {backlog}{" "}
            {t("bytes queued", "octets en attente")}
          </Typography>
          {control(
            t("Disconnect client", "Déconnecter le client"),
            { op: "disconnectRoom", target, room, period, connection: id },
            `${room} · ${id}`,
          )}
        </Stack>
      ))}
    </Stack>
  )
}
