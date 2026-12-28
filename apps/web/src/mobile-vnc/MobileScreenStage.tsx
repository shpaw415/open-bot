import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { flushSync } from "react-dom"
import { useBackLayer } from "../back-nav"
import { vncFrameSrc } from "../chat-view"
import { useOverlayA11y } from "../dialog-a11y"
import {
  CloseIcon,
  ComputerIcon,
  FullscreenExitIcon,
  FullscreenIcon,
  KeyboardIcon,
  MoreVertIcon,
  SearchIcon,
  TuneIcon,
} from "../icons"
import { LiveAssist } from "../LiveAssist"
import { TeachCapture } from "../TeachCapture"
import { createEngine } from "./engine"
import { RemoteKeyboard } from "./RemoteKeyboard"
import type { Engine, EngineState, MobileProps, Mode } from "./types"
import "./mobile-vnc.css"

type Sheet =
  | ""
  | "more"
  | "mode"
  | "release"
  | "help"
  | "apps"
  | "assist"
  | "teach"

const initial: EngineState = {
  status: "connecting",
  mode: "inspect",
  dragging: false,
  zoom: 1,
  writable: false,
}

// The keyboard can move the visual viewport without affecting layout size.
// Only the expanded viewer follows it. The embedded viewer fills its parent.
export function useVisibleArea(
  root: RefObject<HTMLElement | null>,
  full: boolean,
) {
  useLayoutEffect(() => {
    const element = root.current
    const viewport = window.visualViewport
    if (!full || !element || !viewport) return
    let frame = 0
    function update() {
      frame = 0
      if (!element || !viewport) return
      const { width, height, offsetLeft, offsetTop } = viewport
      if (!(width && height)) return
      element.style.width = `${width}px`
      element.style.height = `${height}px`
      element.style.left = `${offsetLeft}px`
      element.style.top = `${offsetTop}px`
    }
    function schedule() {
      if (!frame) frame = window.requestAnimationFrame(update)
    }
    update()
    viewport.addEventListener("resize", schedule)
    viewport.addEventListener("scroll", schedule)
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      viewport.removeEventListener("resize", schedule)
      viewport.removeEventListener("scroll", schedule)
      for (const key of ["width", "height", "left", "top"])
        element.style.removeProperty(key)
    }
  }, [root, full])
}

function Step({
  label,
  arrow,
  step,
}: {
  label: string
  arrow: string
  step: (amount: number) => void
}) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const repeated = useRef(false)
  const stop = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }, [])
  useLayoutEffect(() => {
    window.addEventListener("blur", stop)
    document.addEventListener("visibilitychange", stop)
    return () => {
      stop()
      window.removeEventListener("blur", stop)
      document.removeEventListener("visibilitychange", stop)
    }
  }, [stop])
  return (
    <button
      type="button"
      aria-label={label}
      onPointerDown={(event) => {
        stop()
        repeated.current = false
        event.currentTarget.setPointerCapture(event.pointerId)
        function repeat() {
          repeated.current = true
          step(8)
          timer.current = setTimeout(repeat, 100)
        }
        timer.current = setTimeout(repeat, 400)
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onClick={(event) => {
        if (!repeated.current || event.detail === 0) step(1)
      }}
    >
      {arrow}
    </button>
  )
}

export function MobileScreenStage(props: MobileProps) {
  const {
    path,
    reloadKey,
    held,
    driving,
    fr = false,
    pending,
    recovery,
    onClose,
    onTeach,
  } = props
  const t = (en: string, french: string) => (fr ? french : en)
  const root = useRef<HTMLDivElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const wrapper = useRef<HTMLDivElement>(null)
  const cursor = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const keysInput = useRef<HTMLInputElement>(null)
  const keyboardButton = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const engine = useRef<Engine | null>(null)
  const stopAssist = useRef<(() => void) | null>(null)
  const [state, setState] = useState(initial)
  const [expanded, setExpanded] = useState(false)
  const [sheet, setSheet] = useState<Sheet>("")
  const [typing, setTyping] = useState(false)
  const [interrupted, setInterrupted] = useState(false)
  const [pad, setPad] = useState(false)
  const [hint, setHint] = useState(true)
  const [commits, setCommits] = useState(0)
  const latest = useRef(props)
  latest.current = props
  const full = !!onClose || expanded
  const ready = !!path && state.status === "ready"
  const writable = ready && driving && state.writable
  const unavailable = state.status === "error" || (!path && !!props.error)
  const checking = recovery && !held
  const zoomed = state.region && state.zoom > 1.001 ? state.region : null
  const labels = {
    more: t("More", "Plus"),
    mode: t("Mode", "Mode"),
    release: t("Release", "Rendre la main"),
    help: t("Gesture help", "Guide des gestes"),
    apps: t("Applications", "Applications"),
    teach: t("Teach", "Enseigner"),
    assist: t("Live Assist", "Aide en direct"),
  }
  const modes = {
    pointer: t("Pointer", "Pointeur"),
    inspect: t("Inspect", "Explorer"),
    scroll: t("Scroll", "Défilement"),
  }
  const closeLabel = t("Close", "Fermer")
  const retry = t("Retry", "Réessayer")
  const fit = t("Fit", "Ajuster")
  const read = t("Read", "Lire")
  const drop = t("Drop", "Déposer")
  const instruction = t(
    "Slide to move the pointer. Tap to click.",
    "Glissez pour déplacer le pointeur. Touchez pour cliquer.",
  )
  const keyboardVisible = typing && writable
  useVisibleArea(root, full || keyboardVisible)
  const stop = useCallback(() => {
    const interrupting = !!stopAssist.current
    stopAssist.current?.()
    setSheet((s) => (s === "assist" ? "" : s))
    return interrupting
  }, [])
  const lock = useCallback(() => {
    engine.current?.sync()
    engine.current?.keyboard(false)
    stop()
    setSheet("")
    setTyping(false)
    setPad(false)
  }, [stop])
  useLayoutEffect(() => props.onLock(lock), [props.onLock, lock])
  useLayoutEffect(() => {
    if (!driving) return
    function onFocus(event: FocusEvent) {
      const target = event.target
      if (
        target instanceof Element &&
        !root.current?.contains(target) &&
        target.closest('dialog, [role="dialog"], [role="alertdialog"]')
      )
        latest.current.onDisconnect()
    }
    document.addEventListener("focusin", onFocus, true)
    return () => document.removeEventListener("focusin", onFocus, true)
  }, [driving])
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey replaces the iframe and its engine together.
  useLayoutEffect(() => {
    setState(initial)
    setInterrupted(false)
    setSheet("")
    setTyping(false)
    setPad(false)
    if (
      !path ||
      !frame.current ||
      !surface.current ||
      !wrapper.current ||
      !cursor.current
    )
      return
    let active = true
    const instance = createEngine({
      frame: frame.current,
      surface: surface.current,
      wrapper: wrapper.current,
      cursor: cursor.current,
      canDrive: () => active && latest.current.canDrive(),
      onChange: (value) => {
        if (active) setState(value)
      },
      onCommit: () => {
        if (active) setCommits((value) => value + 1)
      },
      onManual: stop,
      onDisconnect: () => {
        if (active) latest.current.onDisconnect()
      },
    })
    engine.current = instance
    return () => {
      active = false
      stopAssist.current?.()
      instance.dispose()
      engine.current = null
    }
  }, [path, reloadKey, stop])
  useLayoutEffect(() => {
    if (driving) engine.current?.sync()
    else lock()
  }, [driving, lock])

  const hideKeyboard = useCallback(() => {
    engine.current?.keyboard(false)
    setTyping(false)
  }, [])
  useLayoutEffect(() => {
    const node = root.current
    if (!node || full || !keyboardVisible) return
    function escapeKeyboard(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) hideKeyboard()
    }
    node.addEventListener("keydown", escapeKeyboard)
    return () => node.removeEventListener("keydown", escapeKeyboard)
  }, [full, keyboardVisible, hideKeyboard])
  const wasTyping = useRef(false)
  useLayoutEffect(() => {
    if (!keyboardVisible && wasTyping.current)
      keyboardButton.current?.focus({ preventScroll: true })
    wasTyping.current = keyboardVisible
  }, [keyboardVisible])
  const exit = useCallback(() => {
    engine.current?.cancel()
    if (latest.current.onClose) latest.current.onClose()
    else setExpanded(false)
  }, [])
  const closeSheet = useCallback(() => {
    stopAssist.current?.()
    setSheet("")
  }, [])
  const typingRef = useRef(false)
  typingRef.current = keyboardVisible
  const dismiss = useCallback(() => {
    if (typingRef.current) hideKeyboard()
    else exit()
  }, [exit, hideKeyboard])
  useOverlayA11y(full, dismiss, root, false, {
    backName: "mobile-desktop",
    backEnabled: !onClose || props.attention,
  })
  useBackLayer(keyboardVisible, hideKeyboard, { name: "desktop-keyboard" })
  useOverlayA11y(!!sheet, closeSheet, panel, false, {
    backName: "desktop-tools",
  })

  function open(next: Sheet) {
    engine.current?.cancel()
    setSheet(next)
  }
  function release() {
    engine.current?.cancel()
    if (keyboardVisible) hideKeyboard()
    if (props.onReleaseSilent || props.onResume || recovery) open("release")
    else props.onToggleControl()
  }
  function mode(next: Mode) {
    closeSheet()
    engine.current?.mode(next)
  }
  function showKeyboard() {
    if (!props.canDrive()) return
    engine.current?.cancel()
    engine.current?.keyboard(true)
    setPad(false)
    setInterrupted(false)
    flushSync(() => setTyping(true))
    keysInput.current?.focus({ preventScroll: true })
  }
  const releaseButton = (
    <button
      type="button"
      className="ob-mvnc-primary"
      disabled={pending}
      onClick={release}
      aria-label={labels.release}
    >
      {t("Release", "Rendre")}
    </button>
  )
  const fitButton = (
    <button
      type="button"
      aria-label={fit}
      title={fit}
      disabled={!ready}
      onClick={() => engine.current?.view("fit")}
    >
      <ComputerIcon />
      <span className="ob-mvnc-caption">{fit}</span>
    </button>
  )
  const zoomButtons = (
    <>
      <button
        type="button"
        aria-label={t("Zoom out", "Zoom arrière")}
        onClick={() => engine.current?.view("out")}
      >
        −
      </button>
      <button type="button" onClick={() => engine.current?.view("read")}>
        {read}
      </button>
      <button
        type="button"
        aria-label={t("Zoom in", "Zoom avant")}
        onClick={() => engine.current?.view("in")}
      >
        +
      </button>
    </>
  )
  const hintText =
    writable && hint && state.mode === "pointer" && !keyboardVisible && !pad
  const status = pending
    ? t("Working…", "En cours…")
    : checking
      ? t("Check control", "Vérifier le contrôle")
      : writable
        ? t("You control", "Vous conduisez")
        : held
          ? t("Control paused", "Contrôle suspendu")
          : t("View only", "Vue seule")
  return (
    <div
      ref={root}
      className={`ob-mvnc${full || keyboardVisible ? " ob-mvnc-window" : ""}${props.attention ? " ob-mvnc-attention" : ""}`}
      data-mode={state.mode}
      data-status={unavailable ? "error" : state.status}
      data-driving={writable}
      data-ob-ui-protected="true"
      role={full ? "dialog" : "region"}
      {...{ "aria-label": props.title, "aria-modal": full || undefined }}
      onPointerDownCapture={props.onActivate}
    >
      <div className="ob-mvnc-head">
        {keyboardVisible ? (
          releaseButton
        ) : (
          <button
            type="button"
            onClick={full ? exit : () => setExpanded(true)}
            aria-label={
              onClose
                ? closeLabel
                : expanded
                  ? t("Collapse", "Réduire")
                  : t("Expand", "Agrandir")
            }
          >
            {onClose ? (
              <CloseIcon />
            ) : expanded ? (
              <FullscreenExitIcon />
            ) : (
              <FullscreenIcon />
            )}
          </button>
        )}
        <div className="ob-mvnc-title">
          <span>{props.title}</span>
          <strong aria-live="polite">
            {status}
            {writable && !keyboardVisible && ` · ${modes[state.mode]}`}
          </strong>
        </div>
        {!keyboardVisible && props.chromeProfiles}
        {keyboardVisible ? (
          <button type="button" onClick={hideKeyboard}>
            {t("Hide keyboard", "Masquer le clavier")}
          </button>
        ) : zoomed ? (
          <span className="ob-mvnc-map" aria-hidden="true">
            <i
              style={{
                left: `${zoomed.x * 100}%`,
                top: `${zoomed.y * 100}%`,
                width: `${zoomed.width * 100}%`,
                height: `${zoomed.height * 100}%`,
              }}
            />
          </span>
        ) : null}
      </div>
      {!!props.error && (
        <div role="alert" className="ob-mvnc-error">
          {props.error}
        </div>
      )}
      {interrupted && !keyboardVisible && (
        <div className="ob-mvnc-error" role="alert">
          {t(
            "Input interrupted. Check the desktop before retrying.",
            "Saisie interrompue. Vérifiez le bureau avant de réessayer.",
          )}
        </div>
      )}
      {checking || props.onResume ? (
        <small className="ob-mvnc-note">
          {t(
            "Another viewer may be in control. Check before resuming or returning the screen.",
            "Un autre appareil peut avoir le contrôle. Vérifiez avant de reprendre ou de rendre la main.",
          )}
        </small>
      ) : hintText ? (
        <div className="ob-mvnc-note">
          <small>{instruction}</small>
          <button
            type="button"
            onClick={() => setHint(false)}
            aria-label={t("Dismiss hint", "Masquer le conseil")}
          >
            <CloseIcon width={18} />
          </button>
        </div>
      ) : null}
      <div
        ref={surface}
        className="ob-mvnc-surface"
        aria-hidden="true"
        inert={(!!sheet && sheet !== "assist") || keyboardVisible}
      >
        <div ref={wrapper} className="ob-mvnc-wrapper" inert>
          {path && (
            <iframe
              key={`${path}-${reloadKey}`}
              ref={frame}
              tabIndex={-1}
              title={t("Remote desktop", "Bureau à distance")}
              src={vncFrameSrc(path, false, "scale")}
            />
          )}
        </div>
        <div ref={cursor} className="ob-mvnc-cursor" hidden />
      </div>
      {!ready && (
        <div className="ob-mvnc-note" role={unavailable ? "alert" : "status"}>
          {unavailable
            ? t(
                "Screen unavailable. Retry or return control.",
                "Écran indisponible. Réessayez ou rendez la main.",
              )
            : t("Connecting to desktop…", "Connexion au bureau…")}
          {unavailable && (
            <button type="button" onClick={props.onReload}>
              {retry}
            </button>
          )}
        </div>
      )}
      {pad && ready && !keyboardVisible && (
        <div className="ob-mvnc-pad">
          <div className="ob-mvnc-row">
            <Step
              label={t("Left", "Gauche")}
              arrow="←"
              step={(n) => engine.current?.nudge(-n, 0)}
            />
            <Step
              label={t("Up", "Haut")}
              arrow="↑"
              step={(n) => engine.current?.nudge(0, -n)}
            />
            <Step
              label={t("Down", "Bas")}
              arrow="↓"
              step={(n) => engine.current?.nudge(0, n)}
            />
            <Step
              label={t("Right", "Droite")}
              arrow="→"
              step={(n) => engine.current?.nudge(n, 0)}
            />
            <button
              type="button"
              onClick={() => setPad(false)}
              aria-label={t("Hide pad", "Masquer les flèches")}
            >
              <CloseIcon />
            </button>
          </div>
          <div className="ob-mvnc-row">
            {zoomButtons}
            {writable && state.mode === "pointer" && (
              <button
                type="button"
                onClick={() =>
                  engine.current?.click(state.dragging ? "drop" : "left")
                }
              >
                {state.dragging ? drop : t("Click", "Cliquer")}
              </button>
            )}
          </div>
        </div>
      )}
      {keyboardVisible ? (
        <RemoteKeyboard
          engine={engine}
          input={keysInput}
          fr={fr}
          onInterrupted={() => setInterrupted(true)}
        />
      ) : (
        <div className="ob-mvnc-bar" data-ob-tour="desktop.controls">
          {held ? (
            releaseButton
          ) : checking ? null : (
            <button
              type="button"
              className="ob-mvnc-primary"
              disabled={props.controlDisabled || pending}
              onClick={props.onToggleControl}
            >
              {t("Take control", "Prendre le contrôle")}
            </button>
          )}
          {checking && props.onRecovery ? (
            <button type="button" disabled={pending} onClick={props.onRecovery}>
              {t("Check again", "Vérifier")}
            </button>
          ) : props.onResume ? (
            <button
              type="button"
              disabled={pending || !ready}
              onClick={props.onResume}
            >
              {t("Resume control", "Reprendre")}
            </button>
          ) : writable ? (
            state.dragging ? (
              <button
                type="button"
                aria-label={drop}
                onClick={() => engine.current?.click("drop")}
              >
                {drop} · {state.dragSeconds}s
              </button>
            ) : state.mode === "scroll" ? (
              <>
                <button type="button" onClick={() => mode("pointer")}>
                  {t("Back to pointer", "Retour au pointeur")}
                </button>
                <button
                  type="button"
                  aria-label={t("Scroll up", "Défiler vers le haut")}
                  onClick={() => engine.current?.scroll(-1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={t("Scroll down", "Défiler vers le bas")}
                  onClick={() => engine.current?.scroll(1)}
                >
                  ↓
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  aria-label={labels.mode}
                  onClick={() => open("mode")}
                >
                  <TuneIcon />
                  <span className="ob-mvnc-caption">{labels.mode}</span>
                </button>
                <button
                  type="button"
                  ref={keyboardButton}
                  aria-label={t("Keyboard", "Clavier")}
                  disabled={state.mode !== "pointer"}
                  onClick={showKeyboard}
                >
                  <KeyboardIcon />
                  <span className="ob-mvnc-caption">
                    {t("Keyboard", "Clavier")}
                  </span>
                </button>
                {fitButton}
              </>
            )
          ) : (
            <>
              {fitButton}
              <button
                type="button"
                disabled={!ready}
                aria-label={read}
                onClick={() => engine.current?.view("read")}
              >
                <SearchIcon />
                <span className="ob-mvnc-caption">{read}</span>
              </button>
            </>
          )}
          <button
            type="button"
            aria-label={labels.more}
            aria-expanded={!!sheet}
            onClick={() => open("more")}
          >
            <MoreVertIcon />
            <span className="ob-mvnc-caption">{labels.more}</span>
          </button>
        </div>
      )}
      {sheet && sheet !== "assist" && (
        <div className="ob-mvnc-shade" aria-hidden="true" />
      )}
      <div
        ref={panel}
        className={`ob-mvnc-sheet${sheet === "assist" ? " ob-mvnc-assist" : ""}`}
        hidden={!sheet}
        role="dialog"
        aria-modal="true"
        aria-label={sheet && labels[sheet]}
      >
        {sheet && sheet !== "assist" && (
          <div className="ob-mvnc-row">
            <strong>{labels[sheet]}</strong>
            <button type="button" aria-label={closeLabel} onClick={closeSheet}>
              <CloseIcon />
            </button>
          </div>
        )}
        {sheet === "release" && (
          <div className="ob-mvnc-actions">
            {props.onReleaseSilent && !recovery && !props.onResume && (
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  closeSheet()
                  props.onToggleControl()
                }}
              >
                {t("Done and tell agent", "C’est fait, à toi")}
              </button>
            )}
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                closeSheet()
                ;(props.onReleaseSilent ?? props.onToggleControl)()
              }}
            >
              {t("Return silently", "Rendre sans message")}
            </button>
          </div>
        )}
        {sheet === "mode" && (
          <div className="ob-mvnc-actions">
            {(["pointer", "inspect", "scroll"] as const).map((name) => (
              <button
                key={name}
                type="button"
                aria-pressed={state.mode === name}
                onClick={() => mode(name)}
              >
                {modes[name]}
              </button>
            ))}
          </div>
        )}
        {sheet === "more" && (
          <div className="ob-mvnc-actions">
            {ready && (
              <>
                {zoomButtons}
                <button
                  type="button"
                  aria-pressed={pad}
                  onClick={() => {
                    setPad(!pad)
                    closeSheet()
                  }}
                >
                  {t("Direction pad", "Flèches")}
                </button>
              </>
            )}
            {writable && state.mode === "pointer" && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    closeSheet()
                    engine.current?.click("right")
                  }}
                >
                  {t("Right click", "Clic droit")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    closeSheet()
                    engine.current?.click("double")
                  }}
                >
                  {t("Double click", "Double clic")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    closeSheet()
                    engine.current?.click("drag")
                  }}
                >
                  {t("Start drag", "Commencer à glisser")}
                </button>
              </>
            )}
            {writable && props.apps && (
              <button type="button" onClick={() => open("apps")}>
                {labels.apps}
              </button>
            )}
            {writable && onTeach && (
              <button type="button" onClick={() => open("teach")}>
                {labels.teach}
              </button>
            )}
            {writable && state.mode === "pointer" && (
              <button type="button" onClick={() => open("assist")}>
                {labels.assist}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                closeSheet()
                props.onReload()
              }}
            >
              {t("Reload", "Recharger")}
            </button>
            <button type="button" onClick={() => open("help")}>
              {labels.help}
            </button>
            {props.onClassic && !held && !recovery && !pending && (
              <button type="button" onClick={props.onClassic}>
                {t("Classic viewer", "Visionneuse classique")}
              </button>
            )}
          </div>
        )}
        {sheet === "help" && (
          <>
            <p>
              {t(
                "Inspect to read without clicking. Tap the overview to enlarge a detail, then slide to pan. Pinch to zoom in either mode.",
                "Explorez sans cliquer. Touchez la vue d’ensemble pour agrandir, puis glissez pour vous déplacer. Pincez pour zoomer dans les deux modes.",
              )}
            </p>
            <p>
              {instruction}{" "}
              {t(
                "Choose Scroll to wheel. Use More for right click, drag and the direction pad. Drag until you press Drop.",
                "Choisissez Défilement pour la molette. Plus propose le clic droit, le glisser-déposer et les flèches. Touchez Déposer pour finir.",
              )}
            </p>
            <p>
              {t(
                "Keyboard sends text with Type. Use Keys for Enter. Release returns control. Closing a chat viewer leaves control paused.",
                "Saisir envoie le texte du clavier. Utilisez Touches pour Entrée. Rendre restitue le contrôle. Fermer l’écran du fil laisse le contrôle suspendu.",
              )}
            </p>
          </>
        )}
        {sheet === "apps" && props.apps}
        {onTeach && held && (
          <TeachCapture
            key={path}
            frame={frame}
            fr={fr}
            onReview={onTeach}
            mobile={{
              commits,
              generation: reloadKey,
              canDrive: props.canDrive,
              active: writable,
              onLock: props.onLock,
              expanded: sheet === "teach" && writable,
              onClose: closeSheet,
            }}
          />
        )}
        {sheet === "assist" && writable && (
          <LiveAssist
            frame={frame}
            fr={fr}
            path={path}
            close={closeSheet}
            canDrive={props.canDrive}
            stopRef={stopAssist}
            onPoint={(x, y) => engine.current?.assistPoint(x, y)}
            previewPoint={(x, y) => engine.current?.previewPoint(x, y)}
          />
        )}
      </div>
    </div>
  )
}
