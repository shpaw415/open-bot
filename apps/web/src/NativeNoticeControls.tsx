import Button from "@shpaw415/mui-lite/Button"
import { useEffect, useState } from "react"
import {
  NotificationsIcon,
  NotificationsNoneIcon,
  NotificationsOffIcon,
  VolumeOffIcon,
  VolumeUpIcon,
} from "./icons"
import { type NativePermission, readNativePermission } from "./notify"
import {
  playNotifySound,
  readNotifySound,
  writeNotifySound,
} from "./notify-sound"
import { readNativeSupport, sendTestBrowserNotification } from "./push"

/**
 * The two device-level switches of the notification bell, shared with
 * Config → Notifications: the browser's own permission (asked, then proven
 * with a test notification) and the alert sound. They decide for the whole
 * browser; which kinds may alert at all is the account's policy
 * (`./notify-policy`).
 */
export function NativeNoticeToggle({ fr }: { fr: boolean }) {
  const [permission, setPermission] = useState<NativePermission>(() =>
    readNativePermission(),
  )
  const [support] = useState(() => readNativeSupport())
  const [statusNote, setStatusNote] = useState("")
  const [busy, setBusy] = useState(false)

  // Reflect external browser permission changes without requiring a reload.
  useEffect(() => {
    let active = true
    const refresh = () => {
      if (active) setPermission(readNativePermission())
    }
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    let permStatus: PermissionStatus | null = null
    const navPerms =
      typeof navigator !== "undefined" ? navigator.permissions : undefined
    if (navPerms && typeof navPerms.query === "function") {
      void navPerms
        .query({ name: "notifications" as PermissionName })
        .then((status) => {
          if (!active) return
          permStatus = status
          status.addEventListener("change", refresh)
        })
        .catch(() => {})
    }
    return () => {
      active = false
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
      permStatus?.removeEventListener("change", refresh)
    }
  }, [])

  useEffect(() => {
    if (!statusNote) return
    const timer = setTimeout(() => setStatusNote(""), 4000)
    return () => clearTimeout(timer)
  }, [statusNote])

  const unsupportedLabel =
    support === "needs_https"
      ? fr
        ? "Notifications du navigateur nécessitent HTTPS"
        : "Browser notifications require HTTPS"
      : support === "needs_homescreen"
        ? fr
          ? "Ajoutez à l’écran d’accueil pour les notifications"
          : "Add to Home Screen to enable notifications"
        : fr
          ? "Notifications non prises en charge par ce navigateur"
          : "Browser notifications are not supported"

  const label =
    statusNote ||
    (permission === "granted"
      ? fr
        ? "Notifications du navigateur activées (tester)"
        : "Browser notifications enabled (test)"
      : permission === "denied"
        ? fr
          ? "Notifications du navigateur bloquées"
          : "Browser notifications blocked"
        : permission === "unsupported"
          ? unsupportedLabel
          : fr
            ? "Activer les notifications du navigateur"
            : "Enable browser notifications")
  const blocked = permission === "denied" || permission === "unsupported"
  return (
    <Button
      size="small"
      variant="text"
      startIcon={
        permission === "granted" ? (
          <NotificationsIcon width={16} height={16} />
        ) : permission === "default" ? (
          <NotificationsNoneIcon width={16} height={16} />
        ) : (
          <NotificationsOffIcon width={16} height={16} />
        )
      }
      disabled={blocked || busy}
      onClick={() => {
        if (typeof Notification === "undefined") return
        if (permission === "granted") {
          setBusy(true)
          void sendTestBrowserNotification(fr)
            .then((res) => {
              setStatusNote(
                res.ok
                  ? fr
                    ? "Notification de test envoyée"
                    : "Test notification sent"
                  : fr
                    ? "Échec de l’envoi — vérifiez le navigateur ou l’OS"
                    : "Delivery failed — check browser or OS settings",
              )
            })
            .catch(() => {
              setStatusNote(
                fr
                  ? "Échec de l’envoi — vérifiez le navigateur ou l’OS"
                  : "Delivery failed — check browser or OS settings",
              )
            })
            .finally(() => setBusy(false))
          return
        }
        if (permission !== "default") return
        setBusy(true)
        let reqPromise: Promise<NotificationPermission>
        try {
          reqPromise = Promise.resolve(Notification.requestPermission())
        } catch {
          setBusy(false)
          return
        }
        void reqPromise
          .then(async (next) => {
            const resolved: NativePermission =
              next === "granted" || next === "denied" ? next : "default"
            setPermission(resolved)
            if (resolved === "granted") {
              const res = await sendTestBrowserNotification(fr)
              setStatusNote(
                res.ok
                  ? fr
                    ? "Notifications activées — test envoyé"
                    : "Notifications enabled — test sent"
                  : fr
                    ? "Autorisées, mais le test a échoué (vérifiez l’OS)"
                    : "Granted, but test failed (check OS settings)",
              )
            }
          })
          .catch(() => {})
          .finally(() => setBusy(false))
      }}
      sx={{ justifyContent: "flex-start", textTransform: "none" }}
    >
      {label}
    </Button>
  )
}

export function SoundToggleRow({ fr = true }: { fr?: boolean }) {
  const [on, setOn] = useState(() => readNotifySound())
  return (
    <Button
      size="small"
      variant="text"
      startIcon={
        on ? (
          <VolumeUpIcon width={16} height={16} />
        ) : (
          <VolumeOffIcon width={16} height={16} />
        )
      }
      onClick={() => {
        const next = !on
        writeNotifySound(next)
        setOn(next)
        if (next) playNotifySound()
      }}
      sx={{ justifyContent: "flex-start", textTransform: "none" }}
    >
      {fr
        ? on
          ? "Son de réponse activé"
          : "Son de réponse désactivé"
        : on
          ? "Alert sound on"
          : "Alert sound off"}
    </Button>
  )
}
