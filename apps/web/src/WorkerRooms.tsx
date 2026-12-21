import Typography from "@shpaw415/mui-lite/Typography"
import { type ReactNode, useState } from "react"
import type {
  RoomStatus,
  WorkerCommand,
  WorkerRef,
} from "../../../packages/plugin-kit/src/worker-pilot"
import { LiveWorkerRoom } from "./LiveWorkerRoom"
import Stack from "./stack"

type Controls = {
  target: WorkerRef
  fr: boolean
  busy: boolean
  control: (label: string, action: WorkerCommand, detail: string) => ReactNode
}

function OccupancyGrant({
  target,
  room,
  previous,
  socket,
  fr,
  busy,
  control,
}: Controls & { room: string; previous?: RoomStatus; socket?: boolean }) {
  const t = (en: string, french: string) => (fr ? french : en)
  const [decrement, setDecrement] = useState(previous?.decrement ?? false)
  const [alarms, setAlarms] = useState(previous?.alarms ?? false)
  const from = previous?.version ?? null
  const migrate = from === 1
  const detail = [
    `ROOMS · rooms.v2 · ${room}\n${target.revision}`,
    socket
      ? t(
          "All sessions of this account may join over WebSocket and receive the count and peak.",
          "Toutes les sessions de ce compte pourront rejoindre le salon par WebSocket et recevoir le compteur et le maximum.",
        )
      : "",
    t(
      "A dedicated Worker can start on demand.",
      "Un Worker dédié peut démarrer à la demande.",
    ),
    migrate
      ? t(
          "Migrate permanently. Keep the count and sequence. The peak starts at the current count. Older versions cannot reopen this room.",
          "Migration définitive. Le compteur et la séquence sont conservés. Le maximum commence à la valeur actuelle. Les anciennes versions ne pourront plus ouvrir ce salon.",
        )
      : "",
    t(
      "Start a new access period. Allow this account to see the count and peak and increment the count.",
      "Ouvrir une nouvelle période d’accès. Autoriser ce compte à voir le compteur et le maximum et à incrémenter le compteur.",
    ),
    decrement
      ? t("Allow decrement.", "Autoriser la décrémentation.")
      : t("No decrement.", "Décrémentation interdite."),
    alarms
      ? t(
          "Allow resets while signed out and resume any pending alarm. The peak is preserved.",
          "Autoriser les remises à zéro hors connexion et reprendre toute alarme en attente. Le maximum est conservé.",
        )
      : t("Pause alarms.", "Suspendre les alarmes."),
  ]
    .filter(Boolean)
    .join("\n")
  return (
    <fieldset disabled={busy}>
      <legend>
        {room} · {migrate ? "rooms.v1 → rooms.v2" : "rooms.v2"}
      </legend>
      <Stack spacing={0.5}>
        <label>
          <input
            type="checkbox"
            checked={decrement}
            onChange={(e) => setDecrement(e.currentTarget.checked)}
          />{" "}
          {t("Allow decrement", "Autoriser la décrémentation")}
        </label>
        <label>
          <input
            type="checkbox"
            checked={alarms}
            onChange={(e) => setAlarms(e.currentTarget.checked)}
          />{" "}
          {t(
            "Allow reset and resume pending alarm",
            "Autoriser la remise à zéro et reprendre l’alarme en attente",
          )}
        </label>
        {control(
          migrate
            ? t("Migrate and authorize room", "Migrer et autoriser le salon")
            : previous?.period
              ? t("Renew room access", "Renouveler l’accès au salon")
              : t("Authorize room", "Autoriser le salon"),
          {
            op: "grantRoom",
            target,
            room,
            version: 2,
            from,
            decrement,
            alarms,
            period: previous?.period ?? null,
            approval: previous?.approval ?? null,
          },
          detail,
        )}
      </Stack>
    </fieldset>
  )
}

export function WorkerRooms({
  target,
  rooms,
  version = 1,
  socket,
  fr,
  busy,
  control,
}: Controls & {
  rooms: RoomStatus[]
  version?: 1 | 2
  socket?: boolean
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
  function grant(room: string, previous?: RoomStatus) {
    if (version === 2)
      return (
        <OccupancyGrant
          key={previous?.approval ?? room}
          {...{ fr, busy, control, target, room, previous, socket }}
        />
      )
    if (previous?.version === 2)
      return (
        <Typography>
          {t(
            "Install rooms.v2 to reopen this room.",
            "Installez rooms.v2 pour rouvrir ce salon.",
          )}
        </Typography>
      )
    const period = previous?.period ?? null,
      approval = previous?.approval ?? null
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
        {t("Persistent rooms", "Salons persistants")} · ROOMS · rooms.v{version}{" "}
        · increment{version === 2 ? " · decrement" : ""}
      </Typography>
      <Typography variant="body2">
        {version === 2
          ? t(
              "The owner can view the count and peak and add to the count. Each room needs approval. A reset clears only the count.",
              "Le propriétaire peut consulter le compteur et le maximum et ajouter au compteur. Chaque salon exige une autorisation. Une remise à zéro conserve le maximum.",
            )
          : permission}
      </Typography>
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
        grant(name)}
      {rooms.map((row) => {
        const {
          room,
          period,
          approval,
          status,
          due,
          attempts,
          alarms,
          live,
          decrement,
        } = row
        return (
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
                version={version}
                decrement={decrement}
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
              {(version === 2 ||
                !period ||
                !alarms ||
                status === "failed" ||
                status === "paused") &&
                grant(room, row)}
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
        )
      })}
    </Stack>
  )
}
