import { useId, useLayoutEffect, useRef, type RefObject } from "react"
import {
  ComputerIcon,
  LockIcon,
  MicIcon,
  MusicNoteIcon,
  VideoIcon,
  WarningIcon,
  LocationIcon,
} from "./icons"
import "./device-permission.css"

export type DeviceRequest = {
  id: string
  kind: "media" | "geo" | "midi"
  display?: boolean
  audio?: boolean | MediaTrackConstraints
  video?: boolean | MediaTrackConstraints
  watch?: boolean
  sysex?: boolean
}

// Only host-written instructions may appear in a permission surface.
const issues = {
  bridge: [
    "Refresh the dashboard and try again. If the problem continues, check that your browser supports device access.",
    "Actualisez le tableau de bord et réessayez. Si le problème persiste, vérifiez que votre navigateur prend en charge cet accès.",
  ],
  secure: [
    "Open the dashboard over HTTPS or on localhost, then try again.",
    "Ouvrez le tableau de bord en HTTPS ou sur localhost, puis réessayez.",
  ],
  constraints: [
    "No device matches the requested settings. Choose different settings in the app.",
    "Aucun appareil ne correspond aux réglages demandés. Modifiez-les dans l’application.",
  ],
  missing: [
    "Check that the device is connected and enabled, then try again.",
    "Vérifiez que l’appareil est connecté et activé, puis réessayez.",
  ],
  busy: [
    "Close other apps using this device, then try again.",
    "Fermez les autres applications qui utilisent cet appareil, puis réessayez.",
  ],
  permission: [
    "In your browser’s site settings, allow access for this dashboard, then try again.",
    "Dans les paramètres du site de votre navigateur, autorisez l’accès pour ce tableau de bord, puis réessayez.",
  ],
  screen: [
    "Sharing was cancelled or blocked. Start sharing again in the app and select a source.",
    "Le partage a été annulé ou bloqué. Relancez le partage dans l’application et choisissez une source.",
  ],
  unavailable: [
    "Try a browser that supports screen sharing.",
    "Essayez un navigateur qui prend en charge le partage d’écran.",
  ],
  failed: [
    "Check your browser’s device permissions and try again in the app.",
    "Vérifiez les autorisations de votre navigateur, puis réessayez dans l’application.",
  ],
}
export type DeviceIssue = keyof typeof issues

export function captureIssue(error: unknown, display: boolean): DeviceIssue {
  const name = error instanceof DOMException ? error.name : ""
  const message = error instanceof Error ? error.message : ""
  if (message.includes("secure context")) return "secure"
  if (message === "screen capture is unavailable") return "unavailable"
  if (name === "OverconstrainedError") return "constraints"
  if (name === "NotFoundError") return "missing"
  if (name === "NotReadableError") return "busy"
  if (name === "NotAllowedError" || /permission/i.test(message))
    return display ? "screen" : "permission"
  return "failed"
}

function device(req: DeviceRequest, fr: boolean) {
  if (req.kind === "geo")
    return req.watch
      ? ([
          LocationIcon,
          fr ? "Suivi de position" : "Location updates",
          fr
            ? "Autoriser le suivi de votre position ?"
            : "Allow ongoing access to your location?",
        ] as const)
      : ([
          LocationIcon,
          fr ? "Position" : "Location",
          fr
            ? "Partager votre position actuelle ?"
            : "Share your current location?",
        ] as const)
  if (req.kind === "midi")
    return req.sysex
      ? ([
          MusicNoteIcon,
          "MIDI (SysEx)",
          fr
            ? "Autoriser les messages système MIDI (SysEx) ?"
            : "Allow MIDI system messages (SysEx)?",
        ] as const)
      : ([
          MusicNoteIcon,
          "MIDI",
          fr
            ? "Autoriser l’accès à vos appareils MIDI ?"
            : "Allow access to your MIDI devices?",
        ] as const)
  if (req.display)
    return [
      ComputerIcon,
      fr ? "Partage d’écran" : "Screen sharing",
      req.audio
        ? fr
          ? "Partager votre écran et le son ?"
          : "Share your screen and audio?"
        : fr
          ? "Partager votre écran ?"
          : "Share your screen?",
    ] as const
  if (req.video && req.audio)
    return [
      VideoIcon,
      fr ? "Caméra et micro" : "Camera and microphone",
      fr
        ? "Autoriser la caméra et le micro ?"
        : "Allow access to your camera and microphone?",
    ] as const
  if (req.video)
    return [
      VideoIcon,
      fr ? "Caméra" : "Camera",
      fr ? "Autoriser la caméra ?" : "Allow access to your camera?",
    ] as const
  return [
    MicIcon,
    fr ? "Micro" : "Microphone",
    fr ? "Autoriser le micro ?" : "Allow access to your microphone?",
  ] as const
}

function scope(req: DeviceRequest, fr: boolean, desktop: boolean) {
  const remember = desktop
    ? fr
      ? "Votre choix reste valable tant que cette fenêtre est active."
      : "Your choice lasts while this window stays active."
    : fr
      ? "Ce choix vaut pour cet onglet."
      : "Open-bot remembers your choice for this app tab."
  if (req.display) {
    const chooser = req.audio
      ? fr
        ? "Choisissez ce que vous partagez dans votre navigateur. Le son est facultatif."
        : "Choose what to share in your browser. Include audio only if you want to."
      : fr
        ? "Choisissez l’onglet, la fenêtre ou l’écran à partager dans votre navigateur."
        : "Choose a tab, window or screen in your browser."
    const deny = desktop
      ? fr
        ? "Un refus vaut tant que cette fenêtre est active."
        : "A denial lasts while this window stays active."
      : fr
        ? "Un refus vaut pour cet onglet."
        : "A denial lasts for this app tab."
    return chooser + " " + deny
  }
  if (req.sysex)
    return (
      (fr
        ? "Ces messages peuvent modifier les réglages de vos appareils. "
        : "These messages can change device settings. ") + remember
    )
  return (
    remember +
    (fr
      ? " Le navigateur peut aussi demander votre accord."
      : " Your browser may also ask for permission.")
  )
}

type Props = {
  app: string
  fr: boolean
  desktop: boolean
  frame: RefObject<HTMLIFrameElement | null>
  request?: DeviceRequest
  issue?: DeviceIssue
  onDecline: () => void
  onConfirm?: () => void
}

export function DevicePermission({
  app,
  fr,
  desktop,
  frame,
  request,
  issue,
  onDecline,
  onConfirm,
}: Props) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const [Icon, resource, question] = request
    ? device(request, fr)
    : ([WarningIcon, fr ? "Appareils" : "Devices", ""] as const)
  const DeviceIcon = issue ? WarningIcon : Icon
  const title = !issue
    ? question
    : issue === "permission"
      ? fr
        ? `${resource} · Accès bloqué par le navigateur`
        : `${resource} access blocked by browser`
      : fr
        ? `${resource} · Accès indisponible`
        : `${resource} unavailable`
  const decline = !issue
    ? fr
      ? "Refuser"
      : "Deny"
    : onConfirm
      ? fr
        ? "Annuler"
        : "Cancel"
      : fr
        ? "Fermer"
        : "Dismiss"
  const confirm = issue
    ? fr
      ? "Réessayer"
      : "Retry"
    : request?.display
      ? fr
        ? "Choisir…"
        : "Choose source…"
      : fr
        ? "Autoriser"
        : "Allow"

  // Never focus an approval button automatically or steal focus from other apps.
  useLayoutEffect(() => {
    const node = panel.current
    const target = frame.current
    if (!target || !node) return
    if (document.activeElement === target) node.focus({ preventScroll: true })
    return () => {
      if (node.contains(document.activeElement) && target.isConnected)
        target.focus({ preventScroll: true })
    }
  }, [frame])

  return (
    <div
      className="ob-device-layer"
      data-ob-ui-protected="true"
      lang={fr ? "fr" : "en"}
    >
      <div
        className="ob-device"
        ref={panel}
        role="dialog"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users scroll the entire dialog in small panes
        tabIndex={0}
        aria-labelledby={`${id}-app ${id}-title`}
        aria-describedby={`${id}-body`}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.repeat) {
            event.preventDefault()
            event.stopPropagation()
            onDecline()
          }
        }}
      >
        <div
          className="ob-device-copy"
          role={issue ? "alert" : "status"}
          aria-atomic="true"
        >
          <span className="ob-device-icon" data-warning={!!issue}>
            <DeviceIcon />
          </span>
          <div className="ob-device-app" id={`${id}-app`}>
            <bdi>{app}</bdi>
          </div>
          <h2 id={`${id}-title`}>{title}</h2>
          <p id={`${id}-body`}>
            {issue
              ? issues[issue][fr ? 1 : 0]
              : request && scope(request, fr, desktop)}
          </p>
        </div>
        <div className="ob-device-actions">
          <button type="button" onClick={onDecline}>
            {decline}
          </button>
          {onConfirm && (
            <button
              type="button"
              className="ob-device-confirm"
              onClick={(event) => {
                if (event.isTrusted) onConfirm()
              }}
            >
              {!issue && !request?.display && (
                <LockIcon width={16} height={16} />
              )}
              {confirm}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
