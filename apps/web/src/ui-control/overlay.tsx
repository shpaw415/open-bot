import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { uiController, type UiControlSnapshot } from "./runtime"
import "./ui-control.css"

const subscribeStore = (cb: () => void) => uiController.subscribe(cb)
const getSnapshot = () => uiController.snapshot()

function useUiControlState(): UiControlSnapshot {
  return useSyncExternalStore(subscribeStore, getSnapshot, getSnapshot)
}

/**
 * In-flow Takeover Banner rendered inside `.ob-shell` directly above `<AppHeader>`
 * so it never occludes header buttons or mobile split switchers.
 */
export function UiControlBanner({ language }: { language: "en" | "fr" }) {
  const snap = useUiControlState()
  const [showActivity, setShowActivity] = useState(false)
  const activityRef = useRef<HTMLDivElement | null>(null)
  const fr = language === "fr"

  useEffect(() => {
    if (!showActivity) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowActivity(false)
    }
    const onDown = (e: MouseEvent) => {
      if (
        activityRef.current &&
        e.target instanceof Node &&
        !activityRef.current.contains(e.target)
      ) {
        setShowActivity(false)
      }
    }
    window.addEventListener("keydown", onKey)
    document.addEventListener("mousedown", onDown)
    return () => {
      window.removeEventListener("keydown", onKey)
      document.removeEventListener("mousedown", onDown)
    }
  }, [showActivity])

  if (!snap.active && !snap.held) return null

  return (
    <div
      className={`ob-uc-banner${snap.held ? " ob-uc-held" : ""}`}
      data-ob-ui-protected="true"
      role="region"
      aria-label={fr ? "Contrôle de l'interface" : "Dashboard UI control"}
    >
      <span className="ob-uc-sr" role="status" aria-live="polite">
        {snap.phaseAnnouncement}
      </span>
      <div className="ob-uc-banner-left">
        <span className="ob-uc-dot" aria-hidden="true" />
        <span className="ob-uc-badge">
          {snap.held
            ? fr
              ? "En pause"
              : "Paused"
            : snap.actorLabel || (fr ? "Agent" : "Agent")}
        </span>
        <span className="ob-uc-status">
          {snap.held
            ? fr
              ? "Vous avez le contrôle — les actions distantes sont bloquées"
              : "You have control — remote actions are blocked"
            : snap.statusText ||
              (fr ? "Contrôle actif sur cet onglet" : "Controlling this tab")}
        </span>
      </div>
      <div className="ob-uc-banner-actions">
        {snap.activity.length > 0 && (
          <button
            type="button"
            className="ob-uc-btn ob-uc-ghost"
            aria-expanded={showActivity}
            onClick={(e) => {
              if (!e.isTrusted) return
              setShowActivity((v) => !v)
            }}
          >
            {fr ? `Activité (${snap.activity.length})` : `Activity (${snap.activity.length})`}
          </button>
        )}
        {snap.held ? (
          <button
            type="button"
            className="ob-uc-btn ob-uc-primary"
            onClick={(e) => {
              if (!e.isTrusted) return
              uiController.setHold(false)
            }}
          >
            {fr ? "Reprendre" : "Resume"}
          </button>
        ) : (
          <>
            {!snap.busy && (
              <button
                type="button"
                className="ob-uc-btn ob-uc-ghost"
                onClick={(e) => {
                  if (!e.isTrusted) return
                  uiController.dismissBanner()
                }}
              >
                {fr ? "Fermer" : "Dismiss"}
              </button>
            )}
            <button
              type="button"
              className="ob-uc-btn ob-uc-warn"
              onClick={(e) => {
                if (!e.isTrusted) return
                uiController.setHold(true, false)
              }}
            >
              {fr ? "Prendre le contrôle" : "Take control"}
            </button>
            <button
              type="button"
              className="ob-uc-btn ob-uc-danger"
              onClick={(e) => {
                if (!e.isTrusted) return
                uiController.setHold(true, true)
              }}
            >
              {fr ? "Arrêter" : "Stop"}
            </button>
          </>
        )}
      </div>

      {showActivity && snap.activity.length > 0 && (
        <div
          ref={activityRef}
          className="ob-uc-activity"
          data-ob-ui-protected="true"
          role="region"
          aria-label={fr ? "Historique des actions" : "Recent UI control activity"}
        >
          <div className="ob-uc-activity-head">
            <span>{fr ? "Activité récente" : "Recent UI Control Activity"}</span>
            <small>{fr ? "expurgé · max 50" : "redacted · max 50"}</small>
            <button
              type="button"
              className="ob-uc-btn ob-uc-ghost"
              aria-label={fr ? "Fermer l'activité" : "Close activity"}
              onClick={(e) => {
                if (!e.isTrusted) return
                setShowActivity(false)
              }}
            >
              ×
            </button>
          </div>
          <div className="ob-uc-activity-list">
            {snap.activity.map((item) => (
              <div className="ob-uc-activity-row" key={item.id}>
                <span className={`ob-uc-st ob-uc-st-${item.status}`}>
                  {item.status === "ok"
                    ? "✓"
                    : item.status === "held"
                      ? "❚❚"
                      : "✕"}
                </span>
                <div>
                  <div className="ob-uc-activity-title">
                    <strong>{item.op}</strong> {item.targetLabel || ""} · {item.actor}
                  </div>
                  <div className="ob-uc-activity-meta">
                    {item.route} · {item.detail}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Top-Layer native `<dialog>.showModal()` confirmation gate + inner SVG `<mask>`
 * cutout spotlight + non-blocking cursor/highlight pulse overlay.
 */
export function UiControlOverlays({ language }: { language: "en" | "fr" }) {
  const snap = useUiControlState()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const denyBtnRef = useRef<HTMLButtonElement | null>(null)
  const [secondsLeft, setSecondsLeft] = useState(60)
  const [vvBottomOffset, setVvBottomOffset] = useState(0)
  const fr = language === "fr"
  const confirm = snap.pendingConfirm
  const confirmId = confirm?.id ?? null
  const confirmExpiresAt = confirm?.expiresAt ?? 0

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (confirmId) {
      if (!dialog.open) {
        try {
          dialog.showModal()
        } catch {
          dialog.setAttribute("open", "")
        }
      }
      // Focus Deny by default so accidental Enter/Space never approves a sensitive action.
      denyBtnRef.current?.focus({ preventScroll: true })
      const tick = () => {
        setSecondsLeft(
          Math.max(0, Math.ceil((confirmExpiresAt - Date.now()) / 1000)),
        )
      }
      tick()
      const timer = setInterval(tick, 1000)
      const vv = window.visualViewport
      const updateVv = () => {
        if (!vv) return
        const inset = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop))
        setVvBottomOffset(Math.round(inset))
      }
      updateVv()
      vv?.addEventListener("resize", updateVv)
      vv?.addEventListener("scroll", updateVv)
      return () => {
        clearInterval(timer)
        vv?.removeEventListener("resize", updateVv)
        vv?.removeEventListener("scroll", updateVv)
      }
    }
    if (dialog.open) {
      try {
        dialog.close()
      } catch {
        dialog.removeAttribute("open")
      }
    }
  }, [confirmId, confirmExpiresAt])

  const rect = snap.overlay?.rect ?? confirm?.rect ?? null
  const placeCardTop = Boolean(
    confirm?.rect &&
      typeof window !== "undefined" &&
      window.innerHeight > 0 &&
      confirm.rect[1] + confirm.rect[3] / 2 > window.innerHeight * 0.52,
  )

  return (
    <>
      {snap.overlay && !confirm && rect && (
        <div
          className="ob-uc-cue-layer"
          data-ob-ui-overlay="true"
          aria-hidden="true"
        >
          <div
            className={`ob-uc-ring${snap.overlay.danger ? " ob-uc-ring-danger" : ""}`}
            style={{
              left: `${rect[0] - 4}px`,
              top: `${rect[1] - 4}px`,
              width: `${rect[2] + 8}px`,
              height: `${rect[3] + 8}px`,
            }}
          />
          <svg
            className="ob-uc-cursor"
            viewBox="0 0 24 24"
            fill="none"
            style={{
              left: `${rect[0] + rect[2] - 8}px`,
              top: `${rect[1] + rect[3] - 8}px`,
            }}
          >
            <path
              d="M4 3L19 11.5L12.3 13.4L9.2 20L4 3Z"
              fill="var(--ob-accent, #5d8cff)"
              stroke="#ffffff"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      )}

      <dialog
        ref={dialogRef}
        className="ob-uc-dialog-shell"
        data-ob-ui-protected="true"
        aria-label={fr ? "Confirmer l'action" : "Confirm dashboard action"}
        onCancel={(e) => {
          e.preventDefault()
          try {
            dialogRef.current?.close()
          } catch {}
          if (confirm) uiController.resolveConfirmation(confirm.id, "deny")
        }}
      >
        {confirm && (
          <>
            <svg
              className="ob-uc-spotlight"
              aria-hidden="true"
              width="100%"
              height="100%"
            >
              <defs>
                <mask id="ob-uc-cutout-mask">
                  <rect width="100%" height="100%" fill="white" />
                  {confirm.rect && (
                    <rect
                      x={confirm.rect[0] - 6}
                      y={confirm.rect[1] - 6}
                      width={confirm.rect[2] + 12}
                      height={confirm.rect[3] + 12}
                      rx="10"
                      fill="black"
                    />
                  )}
                </mask>
              </defs>
              <rect
                width="100%"
                height="100%"
                fill="rgba(7, 12, 25, 0.58)"
                mask="url(#ob-uc-cutout-mask)"
              />
              {confirm.rect && (
                <rect
                  x={confirm.rect[0] - 6}
                  y={confirm.rect[1] - 6}
                  width={confirm.rect[2] + 12}
                  height={confirm.rect[3] + 12}
                  rx="10"
                  fill="none"
                  stroke={
                    confirm.risk === "destructive"
                      ? "var(--ob-danger, #f0857d)"
                      : "var(--ob-accent, #5d8cff)"
                  }
                  strokeWidth="2.5"
                />
              )}
            </svg>

            <div
              className={`ob-uc-confirm-card${placeCardTop ? " ob-uc-confirm-card-top" : ""}`}
              data-ob-ui-protected="true"
              style={
                !placeCardTop && vvBottomOffset > 0
                  ? { bottom: `${vvBottomOffset + 20}px` }
                  : undefined
              }
            >
              <div className="ob-uc-confirm-kicker">
                <span>
                  {confirm.risk === "destructive"
                    ? fr
                      ? "Action sensible"
                      : "Confirm sensitive action"
                    : fr
                      ? "Confirmation requise"
                      : "Confirm action"}
                </span>
                <span>{secondsLeft}s</span>
              </div>
              <h3 className="ob-uc-confirm-title">{confirm.summary}</h3>
              <div className="ob-uc-confirm-meta">
                <div>
                  <strong>{fr ? "Acteur :" : "Actor:"}</strong> {confirm.actor.label}
                </div>
                <div>
                  <strong>{fr ? "Page :" : "Route:"}</strong> {confirm.route}
                </div>
                {confirm.voiceArmed && (
                  <div className="ob-uc-voice-pill">
                    {confirm.voiceChecking
                      ? fr
                        ? "Vérification vocale…"
                        : "Checking voice reply…"
                      : confirm.risk === "destructive"
                        ? fr
                          ? "Voix : dites « Non » ou « Stop » (clic requis pour autoriser)"
                          : 'Voice: say "No" or "Stop" (click required to allow)'
                        : fr
                          ? "Voix active : dites « Oui » ou « Non »"
                          : 'Voice active: say "Yes" or "No"'}
                  </div>
                )}
              </div>
              <div className="ob-uc-confirm-actions">
                <button
                  ref={denyBtnRef}
                  type="button"
                  autoFocus
                  className="ob-uc-btn"
                  onClick={(e) => {
                    if (!e.isTrusted) return
                    try {
                      dialogRef.current?.close()
                    } catch {}
                    uiController.resolveConfirmation(confirm.id, "deny")
                  }}
                >
                  {fr ? "Refuser" : "Deny"}
                </button>
                <button
                  type="button"
                  className="ob-uc-btn ob-uc-primary"
                  onClick={(e) => {
                    if (!e.isTrusted) return
                    try {
                      dialogRef.current?.close()
                    } catch {}
                    uiController.resolveConfirmation(confirm.id, "allow")
                  }}
                >
                  {fr ? "Autoriser une fois" : "Allow once"}
                </button>
                <button
                  type="button"
                  className="ob-uc-btn ob-uc-warn"
                  onClick={(e) => {
                    if (!e.isTrusted) return
                    try {
                      dialogRef.current?.close()
                    } catch {}
                    uiController.resolveConfirmation(confirm.id, "hold")
                  }}
                >
                  {fr ? "Prendre le contrôle" : "Take control"}
                </button>
              </div>
              <div className="ob-uc-confirm-foot">
                <span>
                  {fr
                    ? "Protégé contre les clics automatisés"
                    : "Protected from automated clicks"}
                </span>
                <span>
                  {fr ? "2 refus → pause auto" : "2 denials → auto-Hold"}
                </span>
              </div>
            </div>
          </>
        )}
      </dialog>
    </>
  )
}
