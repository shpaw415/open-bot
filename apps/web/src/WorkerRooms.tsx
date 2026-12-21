import Typography from "@shpaw415/mui-lite/Typography"
import { type ReactNode, useState } from "react"
import type {
  RoomStatus,
  WorkerCommand,
  WorkerRef,
} from "../../../packages/plugin-kit/src/worker-pilot"
import { LiveWorkerRoom } from "./LiveWorkerRoom"
import Stack from "./stack"

export function WorkerRooms({
  target,
  rooms,
  socket,
  fr,
  busy,
  control,
}: {
  target: WorkerRef
  rooms: RoomStatus[]
  socket?: boolean
  fr: boolean
  busy: boolean
  control: (label: string, action: WorkerCommand, detail: string) => ReactNode
}) {
  const [name, setName] = useState("")
  const t = (en: string, french: string) => (fr ? french : en)
  const permission =
    (socket
      ? t(
          "Allow this account’s sessions to join the live room over WebSocket and see committed counts. ",
          "Autoriser les sessions de ce compte à rejoindre le salon par WebSocket et à voir le compteur en direct. ",
        )
      : "") +
    t(
      "Allow this account to increment the persistent counter. A dedicated Worker can run on demand and reset it by alarm, even when signed out. Any existing alarm will resume.",
      "Autoriser ce compte à incrémenter le compteur persistant. Un Worker dédié peut se lancer à la demande et remettre le compteur à zéro par alarme, même hors connexion. Toute alarme existante reprendra.",
    )
  function grant(room: string, period: string | null, approval: string | null) {
    return control(
      period
        ? t("Renew access and alarm", "Renouveler l’accès et l’alarme")
        : t("Authorize room and alarm", "Autoriser le salon et l’alarme"),
      { op: "grantRoom", target, room, period, approval, alarms: true },
      `ROOMS · rooms.v1 · ${room}\n${target.revision}\n${permission}`,
    )
  }
  return (
    <Stack spacing={1}>
      <Typography variant="body2">
        {t("Persistent rooms", "Salons persistants")} · ROOMS · rooms.v1 ·
        increment
      </Typography>
      <Typography variant="body2">{permission}</Typography>
      <label>
        {t("Room name", "Nom du salon")}{" "}
        <input
          value={name}
          maxLength={64}
          disabled={busy}
          onChange={(e) => setName(e.currentTarget.value)}
        />
      </label>
      <Typography variant="caption">
        {t(
          "Use 1–64 letters (A–Z, a–z), digits, underscores or hyphens.",
          "Utilisez de 1 à 64 lettres (A–Z, a–z), chiffres, tirets bas ou traits d’union.",
        )}
      </Typography>
      {/^[a-zA-Z0-9_-]{1,64}$/.test(name) &&
        !rooms.some((r) => r.room === name) &&
        grant(name, null, null)}
      {rooms.map(
        ({ room, period, approval, status, due, attempts, alarms, live }) => (
          <Stack key={room} spacing={0.5}>
            <Typography variant="body2">
              <strong>{room}</strong> ·{" "}
              {period
                ? t("Authorized", "Autorisé")
                : t("Access revoked", "Accès révoqué")}{" "}
              ·{" "}
              {status === "scheduled"
                ? t("Alarm scheduled", "Alarme prévue")
                : status === "paused"
                  ? t("Alarm paused", "Alarme suspendue")
                  : status === "failed"
                    ? t("Alarm failed", "Échec de l’alarme")
                    : t("No alarm", "Aucune alarme")}
              {due && status === "scheduled"
                ? ` · ${new Date(due).toLocaleString(fr ? "fr" : "en")}`
                : ""}
              {attempts > 0 && ` · ${t("Attempts", "Tentatives")} ${attempts}`}
            </Typography>
            {socket && live && period && Array.isArray(live.connections) && (
              <LiveWorkerRoom
                key={period}
                target={target}
                room={room}
                period={period}
                live={live}
                fr={fr}
                busy={busy}
                control={control}
              />
            )}
            <Stack direction="row" flexWrap="wrap">
              {(!period ||
                !alarms ||
                status === "failed" ||
                status === "paused") &&
                grant(room, period, approval)}
              {status &&
                control(
                  t("Cancel alarm", "Annuler l’alarme"),
                  { op: "cancelAlarm", target, room, period, approval },
                  room,
                )}
              {period &&
                control(
                  t("Revoke room access", "Révoquer l’accès au salon"),
                  { op: "revokeRoom", target, room, period },
                  room +
                    " · " +
                    t(
                      "This also pauses its alarm.",
                      "Son alarme sera aussi suspendue.",
                    ),
                )}
            </Stack>
          </Stack>
        ),
      )}
    </Stack>
  )
}
