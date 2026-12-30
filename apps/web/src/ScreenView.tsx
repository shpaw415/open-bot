import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  useEffect,
  useRef,
  useState,
} from "react"
import { api } from "./api"
import { type ScreenCardState, type VncFit, vncFrameSrc } from "./chat-view"
import {
  AppsIcon,
  CheckCircleIcon,
  ChevronRightIcon,
  CloseIcon,
  ComputerIcon,
  FullscreenIcon,
  KeyboardIcon,
  OpenInNewIcon,
  RefreshIcon,
} from "./icons"
import { LiveAssist } from "./LiveAssist"
import Stack from "./stack"
import { TeachCapture } from "./TeachCapture"
import TextField from "./TextField"
import type { Demonstration } from "./teach"

type VncRfb = {
  sendKey?: (keysym: number, code?: string, down?: boolean) => void
  clipboardPasteFrom?: (text: string) => void
}

export type VncWindow = Window & {
  HTMLElement?: {
    prototype: {
      focus: (options?: FocusOptions) => void
    }
  }
  __obVncOrigFocus?: (this: HTMLElement, options?: FocusOptions) => void
  __obVncInteractive?: boolean
  UI?: {
    forceSetting?: (name: string, value: boolean) => void
    updateViewOnly?: () => void
    rfb?: VncRfb
  }
}

/**
 * noVNC calls `UI.rfb.focus()` -> `canvas.focus()` (without `preventScroll`)
 * when WebSocket connect finishes, even in `view_only=1` mode. Inside a
 * scrollable chat log, that yanks the viewport up to an off-screen iframe.
 * Block programmatic focus inside view-only frames, and default `preventScroll`
 * to `true` inside interactive frames so reconnects never scroll the parent.
 */
export function guardVncFocus(win: VncWindow | null, interactive: boolean) {
  if (!win) return
  try {
    win.__obVncInteractive = interactive
    const proto = win.HTMLElement?.prototype
    if (!proto || typeof proto.focus !== "function") return
    if (!win.__obVncOrigFocus) {
      const orig = proto.focus
      win.__obVncOrigFocus = orig
      proto.focus = function guardedVncFocus(
        this: HTMLElement,
        options?: FocusOptions,
      ) {
        if (!win.__obVncInteractive) return
        return orig.call(this, {
          ...options,
          preventScroll: options?.preventScroll ?? true,
        })
      }
    }
  } catch {
    // frame not ready, or cross-origin
  }
}

function lockVnc(win: VncWindow | null, interactive: boolean) {
  guardVncFocus(win, interactive)
  try {
    win?.UI?.forceSetting?.("view_only", !interactive)
    win?.UI?.updateViewOnly?.()
  } catch {
    // frame not ready, or the page blocked access
  }
}

const XK_ESCAPE = 0xff1b
const XK_CONTROL_L = 0xffe3
const XK_ALT_L = 0xffe9
const XK_DELETE = 0xffff

function sendKey(win: VncWindow | null, keysym: number, code: string) {
  try {
    win?.UI?.rfb?.sendKey?.(keysym, code)
  } catch {
    // frame not ready
  }
}

function sendCtrlAltDel(win: VncWindow | null) {
  try {
    const rfb = win?.UI?.rfb
    rfb?.sendKey?.(XK_CONTROL_L, "ControlLeft", true)
    rfb?.sendKey?.(XK_ALT_L, "AltLeft", true)
    rfb?.sendKey?.(XK_DELETE, "Delete", true)
    rfb?.sendKey?.(XK_DELETE, "Delete", false)
    rfb?.sendKey?.(XK_ALT_L, "AltLeft", false)
    rfb?.sendKey?.(XK_CONTROL_L, "ControlLeft", false)
  } catch {
    // frame not ready
  }
}

export function VncFrame({
  path,
  interactive,
  title,
  className,
  fit = "scale",
  frameRef,
}: {
  path: string
  interactive: boolean
  title: string
  className?: string
  fit?: VncFit
  frameRef?: Ref<HTMLIFrameElement>
}) {
  return (
    <iframe
      ref={frameRef}
      title={title}
      className={className}
      tabIndex={interactive ? undefined : -1}
      src={vncFrameSrc(path, interactive, fit)}
      onLoad={(event) => {
        const frame = event.currentTarget
        const lock = () =>
          lockVnc(frame.contentWindow as VncWindow | null, interactive)
        lock()
        window.setTimeout(lock, 400)
      }}
    />
  )
}

export function openVnc(
  path: string,
  interactive: boolean,
  fit: VncFit = "scale",
) {
  const pop = window.open(vncFrameSrc(path, interactive, fit), "_blank")
  if (!pop) return
  const lock = () => lockVnc(pop as VncWindow, interactive)
  pop.addEventListener("load", lock)
  window.setTimeout(lock, 800)
}

type PillTone = "live" | "held" | "warn" | "err" | "muted"

function ScreenPill({
  tone,
  children,
}: {
  tone: PillTone
  children: ReactNode
}) {
  return (
    <output className={`ob-screen-pill ob-screen-pill-${tone}`}>
      <span className="ob-screen-dot" aria-hidden="true" />
      {children}
    </output>
  )
}

function ScreenSteps({ phase }: { phase: 1 | 2 }) {
  const { THREADS_UI } = useDashboardText()
  const step = (n: number, label: string) => (
    <span
      className={`ob-screen-step${
        phase === n ? " ob-screen-step-on" : ""
      }${phase > n ? " ob-screen-step-done" : ""}`}
    >
      <span className="ob-screen-step-n" aria-hidden="true">
        {phase > n ? "✓" : n}
      </span>
      {label}
    </span>
  )
  return (
    <div className="ob-screen-steps">
      {step(
        1,
        phase > 1 ? THREADS_UI.screenStepTaken : THREADS_UI.screenStepTake,
      )}
      <ChevronRightIcon width={13} height={13} aria-hidden="true" />
      {step(2, THREADS_UI.screenStepAct)}
      <ChevronRightIcon width={13} height={13} aria-hidden="true" />
      {step(3, THREADS_UI.screenStepGive)}
    </div>
  )
}

/** Send-keys cluster shown while the user drives (the B-console graft). */
function SendKeys({
  getWindow,
  focusFrame,
  vertical = false,
}: {
  getWindow: () => VncWindow | null
  focusFrame: () => void
  vertical?: boolean
}) {
  const { THREADS_UI } = useDashboardText()
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState("")
  const paste = () => {
    try {
      getWindow()?.UI?.rfb?.clipboardPasteFrom?.(pasteText)
    } catch {
      // frame not ready
    }
    setPasteText("")
    setPasteOpen(false)
    focusFrame()
  }
  return (
    <div className={`ob-screen-keys${vertical ? " ob-screen-keys-v" : ""}`}>
      {vertical ? null : (
        <span className="ob-screen-keys-lab">{THREADS_UI.screenKeys} :</span>
      )}
      <Button
        size="small"
        variant="outlined"
        onClick={() => sendKey(getWindow(), XK_ESCAPE, "Escape")}
      >
        {THREADS_UI.screenKeyEscape}
      </Button>
      <Button
        size="small"
        variant="outlined"
        onClick={() => sendCtrlAltDel(getWindow())}
      >
        {THREADS_UI.screenKeyCtrlAltDel}
      </Button>
      {pasteOpen ? (
        <span className="ob-screen-paste">
          <TextField
            value={pasteText}
            aria-label={THREADS_UI.screenPasteText}
            onChange={(event) => setPasteText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") paste()
            }}
          />
          <Button
            size="small"
            variant="contained"
            disabled={!pasteText}
            onClick={paste}
          >
            {THREADS_UI.screenPaste}
          </Button>
        </span>
      ) : (
        <Button
          size="small"
          variant="outlined"
          onClick={() => setPasteOpen(true)}
        >
          {THREADS_UI.screenPasteText}
        </Button>
      )}
      <Button
        size="small"
        variant="outlined"
        startIcon={<KeyboardIcon width={16} height={16} />}
        onClick={focusFrame}
      >
        {THREADS_UI.screenKeyboard}
      </Button>
      {vertical ? null : (
        <span className="ob-screen-keys-lab ob-screen-keys-hint">
          {THREADS_UI.screenKeysHint}
        </span>
      )}
    </div>
  )
}

export type ScreenCardProps = {
  touch?: boolean
  fr?: boolean
  onTouch?: () => void
  state: ScreenCardState
  path: string
  error: string
  /** Pre-formatted share time for the receipt rows. */
  timeLabel: string
  reloadKey: number
  takeDisabled: boolean
  doneDisabled: boolean
  onTakeControl: () => void
  /** Held: release + tell the agent. Live: done without ever driving. */
  onDone: () => void
  onReleaseSilent: () => void
  onLater: () => void
  onResume: () => void
  onOpenStage: () => void
  onCloseStage: () => void
  onRetry: () => void
  onStartDesktop: () => void
}

/**
 * The guided handoff card in the thread. One primary action per state;
 * finished or postponed shares collapse to one-line receipts so the
 * transcript stays readable and history shows where hands changed.
 */
export function ScreenCard(props: ScreenCardProps) {
  const { THREADS_UI, tr } = useDashboardText()
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const { state } = props
  if (props.touch) return <TouchCard {...props} />
  const openStageButton = (
    <Button
      size="small"
      variant="text"
      startIcon={<OpenInNewIcon width={15} height={15} />}
      onClick={props.onOpenStage}
    >
      {THREADS_UI.screenOpenStage}
    </Button>
  )
  if (state === "older" || state === "done" || state === "later") {
    return (
      <div className="ob-screen-receipt">
        {state === "done" ? (
          <CheckCircleIcon width={18} height={18} aria-hidden="true" />
        ) : (
          <ComputerIcon width={18} height={18} aria-hidden="true" />
        )}
        <span className="ob-screen-receipt-text">
          <strong>
            {state === "done"
              ? THREADS_UI.screenHandedBack
              : THREADS_UI.screenShared}
          </strong>
          {props.timeLabel ? ` · ${props.timeLabel}` : ""} —{" "}
          {state === "done"
            ? THREADS_UI.screenHandedBackBody
            : state === "later"
              ? THREADS_UI.screenSharedLater
              : THREADS_UI.screenSharedOlder}
        </span>
        {state === "later" ? (
          <Button size="small" variant="outlined" onClick={props.onResume}>
            {THREADS_UI.screenResume}
          </Button>
        ) : null}
        {openStageButton}
      </div>
    )
  }
  if (state === "opened") {
    return (
      <div className="ob-screen-receipt">
        <ComputerIcon width={18} height={18} aria-hidden="true" />
        <span className="ob-screen-receipt-text">
          <strong>{THREADS_UI.screenOpenedAside}</strong>
        </span>
        <Button size="small" variant="text" onClick={props.onCloseStage}>
          {THREADS_UI.screenCloseStage}
        </Button>
      </div>
    )
  }
  const held = state === "held"
  const pill =
    state === "live" ? (
      <ScreenPill tone="live">{THREADS_UI.screenLiveView}</ScreenPill>
    ) : held ? (
      <ScreenPill tone="held">{THREADS_UI.screenYouDriveShort}</ScreenPill>
    ) : state === "asleep" ? (
      <ScreenPill tone="warn">{THREADS_UI.screenAsleep}</ScreenPill>
    ) : state === "error" ? (
      <ScreenPill tone="err">{THREADS_UI.screenUnavailable}</ScreenPill>
    ) : (
      <ScreenPill tone="warn">{THREADS_UI.screenOpening}…</ScreenPill>
    )
  return (
    <div className={`ob-screen-card${held ? " ob-screen-card-held" : ""}`}>
      {held ? (
        <div className="ob-screen-ribbon">{THREADS_UI.screenStepActNow}</div>
      ) : null}
      <div className="ob-screen-head">
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography variant="subtitle2" component="span" sx={{ flex: 1 }}>
            {THREADS_UI.screenNeedYou}
          </Typography>
          {pill}
        </Stack>
        {state === "asleep" ? (
          <Typography variant="body2" color="textSecondary">
            {THREADS_UI.screenAsleepCard}
          </Typography>
        ) : state === "error" ? (
          <Typography variant="body2" color="textSecondary">
            {THREADS_UI.screenErrorBody}
            {props.error ? ` (${props.error})` : ""}
          </Typography>
        ) : (
          <ScreenSteps phase={held ? 2 : 1} />
        )}
      </div>
      {state === "live" || held ? (
        <div className="ob-screen-media">
          <VncFrame
            key={`${props.reloadKey}-${held ? "held" : "view"}`}
            title={tr("thread screen")}
            path={props.path}
            interactive={held}
            frameRef={frameRef}
          />
        </div>
      ) : state === "opening" ? (
        <div className="ob-screen-media ob-screen-skel">
          <CircularProgress size="20px" />
          <span>{THREADS_UI.screenOpeningNow}</span>
          <span className="ob-screen-skel-hint">
            {THREADS_UI.screenOpeningHint}
          </span>
        </div>
      ) : state === "asleep" ? (
        <div className="ob-screen-media ob-screen-skel ob-screen-skel-short">
          <span>{THREADS_UI.screenAsleep}</span>
        </div>
      ) : null}
      {held ? (
        <SendKeys
          getWindow={() =>
            (frameRef.current?.contentWindow as VncWindow | null) ?? null
          }
          focusFrame={() => {
            frameRef.current?.focus()
            frameRef.current?.contentWindow?.focus()
          }}
        />
      ) : null}
      <div className="ob-screen-foot">
        {(state === "live" || state === "opening") && props.onTouch && (
          <TouchChoice fr={props.fr} onTouch={props.onTouch} />
        )}
        {held ? (
          <>
            <Button
              size="small"
              variant="contained"
              disabled={props.doneDisabled}
              onClick={props.onDone}
              sx={{ flex: 1 }}
            >
              {THREADS_UI.screenDoneYours}
            </Button>
            <Button size="small" variant="text" onClick={props.onReleaseSilent}>
              {THREADS_UI.screenReleaseSilent}
            </Button>
            {openStageButton}
          </>
        ) : state === "live" ? (
          <>
            <Button
              size="small"
              variant="contained"
              disabled={props.takeDisabled}
              onClick={props.onTakeControl}
              sx={{ flex: 1 }}
            >
              {THREADS_UI.takeControl}
            </Button>
            <Button
              size="small"
              variant="text"
              disabled={props.doneDisabled}
              onClick={props.onDone}
            >
              {THREADS_UI.screenDonePlain}
            </Button>
            <Button size="small" variant="text" onClick={props.onLater}>
              {THREADS_UI.screenLater}
            </Button>
            {openStageButton}
          </>
        ) : state === "asleep" ? (
          <>
            <Button
              size="small"
              variant="contained"
              onClick={props.onStartDesktop}
              sx={{ flex: 1 }}
            >
              {THREADS_UI.screenStartDesktop}
            </Button>
            <Button size="small" variant="text" onClick={props.onLater}>
              {THREADS_UI.screenLater}
            </Button>
          </>
        ) : state === "error" ? (
          <>
            <Button
              size="small"
              variant="contained"
              onClick={props.onRetry}
              sx={{ flex: 1 }}
            >
              {THREADS_UI.screenRetry}
            </Button>
            {openStageButton}
            <Button size="small" variant="text" onClick={props.onLater}>
              {THREADS_UI.screenLater}
            </Button>
          </>
        ) : (
          <>
            <Button size="small" variant="contained" disabled sx={{ flex: 1 }}>
              {THREADS_UI.takeControl}
            </Button>
            <Button size="small" variant="text" onClick={props.onLater}>
              {THREADS_UI.screenCancel}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

function TouchChoice({ fr, onTouch }: { fr?: boolean; onTouch: () => void }) {
  return (
    <button
      type="button"
      className="ob-touch-choice"
      data-ob-ui-protected="true"
      onClick={onTouch}
    >
      {fr ? "Commandes tactiles" : "Touch controls"}
    </button>
  )
}

/** The mobile card is a preview. Only the foreground stage can send input. */
function TouchCard(p: ScreenCardProps) {
  const { THREADS_UI } = useDashboardText()
  const t = (english: string, french: string) => (p.fr ? french : english)
  const title = {
    older: t("Screen shared earlier", THREADS_UI.screenSharedOlder),
    done: t("Screen returned to agent", THREADS_UI.screenHandedBack),
    later: t("Postponed · agent waiting", THREADS_UI.screenSharedLater),
    asleep: t("Desktop asleep", THREADS_UI.screenAsleep),
    error: t("Screen unavailable", THREADS_UI.screenUnavailable),
    opening: t("Opening screen…", THREADS_UI.screenOpeningNow),
    opened: t("Screen open", THREADS_UI.screenOpenedAside),
    live: t(
      "The agent needs you · View only",
      `${THREADS_UI.screenNeedYou} · ${THREADS_UI.screenLiveView}`,
    ),
    held: t("You have control", THREADS_UI.screenYouDriveShort),
  }[p.state]
  const held = p.state === "held"
  const live = p.state === "live"
  return (
    <div className="ob-screen-card ob-touch-card" data-ob-ui-protected="true">
      <div className="ob-screen-head">
        <strong>{title}</strong>
        {p.timeLabel && <small>{p.timeLabel}</small>}
        {live && (
          <span>
            {t(
              "Take control, complete the task, then return the screen.",
              "Prenez le contrôle, faites l’action puis rendez la main.",
            )}
          </span>
        )}
        {p.state === "error" && <span role="alert">{p.error}</span>}
      </div>
      {live && p.path && (
        <div className="ob-screen-media" inert>
          <VncFrame
            key={p.reloadKey}
            title={title}
            path={p.path}
            interactive={false}
          />
        </div>
      )}
      <div className="ob-screen-foot">
        {live && (
          <Button
            variant="contained"
            disabled={p.takeDisabled}
            onClick={p.onTakeControl}
          >
            {t("Take control", THREADS_UI.takeControl)}
          </Button>
        )}
        {p.state === "opened" ? (
          <Button onClick={p.onCloseStage}>
            {t("Close screen", THREADS_UI.screenCloseStage)}
          </Button>
        ) : p.state === "asleep" ? (
          <Button onClick={p.onStartDesktop}>
            {t("Start desktop", THREADS_UI.screenStartDesktop)}
          </Button>
        ) : p.state === "error" ? (
          <Button onClick={p.onRetry}>
            {t("Retry", THREADS_UI.screenRetry)}
          </Button>
        ) : p.state === "later" ? (
          <Button onClick={p.onResume}>
            {t("Resume", THREADS_UI.screenResume)}
          </Button>
        ) : (
          <Button onClick={p.onOpenStage}>
            {held
              ? t("Resume control", "Reprendre le contrôle")
              : t("Open screen", THREADS_UI.screenOpenStage)}
          </Button>
        )}
        {live && (
          <Button disabled={p.doneDisabled} onClick={p.onDone}>
            {t("Done", THREADS_UI.screenDonePlain)}
          </Button>
        )}
        {held && (
          <Button disabled={p.doneDisabled} onClick={p.onReleaseSilent}>
            {t("Return silently", THREADS_UI.screenReleaseSilent)}
          </Button>
        )}
        {(live || ["opening", "asleep", "error"].includes(p.state)) && (
          <Button onClick={p.onLater}>
            {t("Later", THREADS_UI.screenLater)}
          </Button>
        )}
      </div>
    </div>
  )
}

export type ScreenStageProps = {
  onTouch?: () => void
  onTeach?: (demo: Demonstration) => void
  fr?: boolean
  /** Thread title shown in the status pill. */
  title: string
  /** Websockify path; "" while the screen is not live yet. */
  path: string
  error: string
  held: boolean
  reloadKey: number
  controlDisabled: boolean
  onToggleControl: () => void
  onReload: () => void
  /** Pane mode passes its element fullscreen; default: the stage itself. */
  onFullscreen?: () => void
  onClose?: () => void
  /** App launcher node, shown in the dock's Applications popover. */
  apps?: ReactNode
  chromeProfiles?: ReactNode
}

const FIT_KEY = "ob-screen-fit"

function readFit(): VncFit {
  try {
    return localStorage.getItem(FIT_KEY) === "native" ? "native" : "scale"
  } catch {
    return "scale"
  }
}

type StagePop = "" | "fit" | "keys" | "apps" | "assist"

/**
 * The full-bleed screen stage (dedicated Desktop page, split pane,
 * phone overlay): black stage, status pill, one floating dock that
 * melts away after 3 s without a fine pointer. Pop-out carries the
 * current interactivity, so driving in a separate window works.
 */
export function ScreenStage(props: ScreenStageProps) {
  const { THREADS_UI, tr } = useDashboardText()
  const stageRef = useRef<HTMLDivElement | null>(null)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const [fit, setFit] = useState<VncFit>(readFit)
  const [pop, setPop] = useState<StagePop>("")
  const [dockIdle, setDockIdle] = useState(false)
  const [frameFocused, setFrameFocused] = useState(false)
  const popRef = useRef<StagePop>("")
  popRef.current = pop
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const wakeDock = () => {
    setDockIdle(false)
    if (idleTimer.current) clearTimeout(idleTimer.current)
    if (
      typeof window === "undefined" ||
      !window.matchMedia?.("(pointer: fine)").matches
    )
      return
    idleTimer.current = setTimeout(() => {
      if (!popRef.current) setDockIdle(true)
    }, 3000)
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: arm the idle timer once on mount
  useEffect(() => {
    wakeDock()
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current)
    }
  }, [])

  useEffect(() => {
    if (!props.held) {
      setFrameFocused(false)
      return
    }
    const check = () =>
      setFrameFocused(
        typeof document !== "undefined" &&
          document.activeElement === frameRef.current,
      )
    check()
    const timer = setInterval(check, 600)
    return () => clearInterval(timer)
  }, [props.held])

  const chooseFit = (next: VncFit) => {
    setFit(next)
    setPop("")
    try {
      localStorage.setItem(FIT_KEY, next)
    } catch {
      // private mode: fit just resets next visit
    }
  }
  const fullscreen = () => {
    if (props.onFullscreen) {
      props.onFullscreen()
      return
    }
    const el = stageRef.current
    if (el?.requestFullscreen) void el.requestFullscreen().catch(() => {})
  }
  const togglePop = (next: Exclude<StagePop, "">) => {
    wakeDock()
    setPop((current) => (current === next ? "" : next))
  }
  const getWindow = () =>
    (frameRef.current?.contentWindow as VncWindow | null) ?? null

  return (
    <div
      ref={stageRef}
      className="ob-screen-stage"
      onPointerMove={wakeDock}
      onPointerDown={wakeDock}
    >
      {props.path ? (
        <VncFrame
          key={`${props.path}-${props.reloadKey}-${props.held ? "held" : "view"}-${fit}`}
          title={tr("Desktop")}
          path={props.path}
          interactive={props.held}
          fit={fit}
          frameRef={frameRef}
          className="ob-screen-stage-frame"
        />
      ) : (
        <div className="ob-screen-place">
          <Typography variant="subtitle1" component="p">
            {props.error
              ? THREADS_UI.screenUnavailable
              : THREADS_UI.screenOpening}
          </Typography>
          <Typography variant="body2" color="textSecondary">
            {props.error || THREADS_UI.screenOpeningBody}
          </Typography>
          {props.error ? (
            <Button size="small" variant="contained" onClick={props.onReload}>
              {THREADS_UI.screenRetry}
            </Button>
          ) : (
            <CircularProgress size="20px" />
          )}
        </div>
      )}
      <div className="ob-screen-stage-pill">
        {props.chromeProfiles}
        {props.held ? (
          <ScreenPill tone="held">{THREADS_UI.screenYouDrive}</ScreenPill>
        ) : props.path ? (
          <ScreenPill tone="live">
            {THREADS_UI.screenViewOnly(props.title)}
          </ScreenPill>
        ) : props.error ? (
          <ScreenPill tone="err">{THREADS_UI.screenUnavailable}</ScreenPill>
        ) : (
          <ScreenPill tone="warn">{THREADS_UI.screenOpening}…</ScreenPill>
        )}
      </div>
      {props.held && frameFocused ? (
        <div className="ob-screen-focusnote">
          <ScreenPill tone="warn">
            {THREADS_UI.screenKeyboardCaptured}
          </ScreenPill>
        </div>
      ) : null}
      {pop === "assist" && props.held && props.path && (
        <LiveAssist
          key={`${props.path}-${props.reloadKey}-${fit}`}
          frame={frameRef}
          path={props.path}
          fr={!!props.fr}
          close={() => setPop("")}
        />
      )}
      {pop && pop !== "assist" ? (
        <button
          type="button"
          className="ob-screen-pop-backdrop"
          aria-hidden="true"
          tabIndex={-1}
          onClick={() => setPop("")}
        />
      ) : null}
      {pop === "fit" ? (
        <div
          className="ob-screen-pop"
          role="menu"
          aria-label={THREADS_UI.screenDisplay}
        >
          <span className="ob-screen-pop-label">
            {THREADS_UI.screenDisplay}
          </span>
          <Button
            size="small"
            variant={fit === "scale" ? "outlined" : "text"}
            aria-pressed={fit === "scale"}
            onClick={() => chooseFit("scale")}
          >
            {THREADS_UI.screenFitWindow}
          </Button>
          <Button
            size="small"
            variant={fit === "native" ? "outlined" : "text"}
            aria-pressed={fit === "native"}
            onClick={() => chooseFit("native")}
          >
            {THREADS_UI.screenFitNative}
          </Button>
        </div>
      ) : null}
      {pop === "keys" ? (
        <div
          className="ob-screen-pop"
          role="menu"
          aria-label={THREADS_UI.screenKeys}
        >
          <span className="ob-screen-pop-label">{THREADS_UI.screenKeys}</span>
          <SendKeys
            vertical
            getWindow={getWindow}
            focusFrame={() => {
              setPop("")
              frameRef.current?.focus()
              frameRef.current?.contentWindow?.focus()
            }}
          />
        </div>
      ) : null}
      {pop === "apps" && props.apps ? (
        <div className="ob-screen-pop ob-screen-pop-apps">{props.apps}</div>
      ) : null}
      {props.held && props.path && props.onTeach && (
        <div className="ob-teach-control">
          <TeachCapture
            key={`${props.path}-${props.reloadKey}-${fit}`}
            frame={frameRef}
            fr={!!props.fr}
            onReview={props.onTeach}
          />
        </div>
      )}
      <div
        className={`ob-screen-dock${dockIdle ? " ob-screen-dock-idle" : ""}`}
        data-ob-tour="desktop.controls"
      >
        {props.onTouch && !props.held && (
          <TouchChoice fr={props.fr} onTouch={props.onTouch} />
        )}
        <Button
          size="small"
          variant="contained"
          disabled={props.controlDisabled}
          onClick={() => {
            setPop("")
            props.onToggleControl()
          }}
        >
          {props.held ? THREADS_UI.screenRelease : THREADS_UI.takeControl}
        </Button>
        {props.held && props.path && (
          <Button
            size="small"
            variant="text"
            aria-expanded={pop === "assist"}
            onClick={() => togglePop("assist")}
          >
            {props.fr ? "Aide en direct" : "Live Assist"}
          </Button>
        )}
        {props.held ? (
          <Button
            size="small"
            variant="text"
            aria-expanded={pop === "keys"}
            onClick={() => togglePop("keys")}
          >
            {THREADS_UI.screenKeys} ▾
          </Button>
        ) : null}
        <Button
          size="small"
          variant="text"
          aria-expanded={pop === "fit"}
          onClick={() => togglePop("fit")}
        >
          {THREADS_UI.screenFit} ▾
        </Button>
        {props.apps ? (
          <Button
            size="small"
            variant="text"
            startIcon={<AppsIcon width={16} height={16} />}
            aria-expanded={pop === "apps"}
            onClick={() => togglePop("apps")}
          >
            {THREADS_UI.screenApps}
          </Button>
        ) : null}
        <IconButton
          size="small"
          aria-label={THREADS_UI.reloadScreen}
          title={THREADS_UI.reloadScreen}
          disabled={!props.path}
          onClick={props.onReload}
        >
          <RefreshIcon width={18} height={18} />
        </IconButton>
        <IconButton
          size="small"
          aria-label={THREADS_UI.screenFullscreen}
          title={THREADS_UI.screenFullscreen}
          onClick={fullscreen}
        >
          <FullscreenIcon width={18} height={18} />
        </IconButton>
        <IconButton
          size="small"
          aria-label={THREADS_UI.popOut}
          title={THREADS_UI.popOut}
          disabled={!props.path}
          onClick={() => openVnc(props.path, props.held, fit)}
        >
          <OpenInNewIcon width={18} height={18} />
        </IconButton>
        {props.onClose ? (
          <IconButton
            size="small"
            aria-label={THREADS_UI.screenCloseStage}
            title={THREADS_UI.screenCloseStage}
            onClick={props.onClose}
          >
            <CloseIcon width={18} height={18} />
          </IconButton>
        ) : null}
      </div>
    </div>
  )
}

export function ScreenPane({
  width,
  paneRef,
  onDrag,
  onClose,
  onFullscreen,
  ...stage
}: ScreenStageProps & {
  width: number
  paneRef: Ref<HTMLDivElement>
  onDrag: (event: ReactPointerEvent<HTMLDivElement>) => void
  onClose: () => void
  onFullscreen: () => void
}) {
  const { THREADS_UI } = useDashboardText()
  return (
    <>
      <div className="ob-preview-split" onPointerDown={onDrag} />
      <div ref={paneRef} className="ob-preview-pane" style={{ width }}>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          className="ob-preview-bar"
        >
          <Typography variant="caption" sx={{ flex: 1 }}>
            {THREADS_UI.screenOpenStage}
          </Typography>
          <Button size="small" variant="text" onClick={onClose}>
            {THREADS_UI.screenCloseStage}
          </Button>
        </Stack>
        <ScreenStage {...stage} onClose={onClose} onFullscreen={onFullscreen} />
      </div>
    </>
  )
}

export function ScreenOverlay({
  onClose,
  ...stage
}: ScreenStageProps & { onClose: () => void }) {
  const { THREADS_UI } = useDashboardText()
  return (
    <div className="ob-preview-overlay">
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography variant="caption" sx={{ flex: 1, color: "#fff" }}>
          {THREADS_UI.screenOpenStage}
        </Typography>
        <Button size="small" variant="contained" onClick={onClose}>
          {THREADS_UI.screenCloseStage}
        </Button>
      </Stack>
      <ScreenStage {...stage} onClose={onClose} />
    </div>
  )
}

/**
 * The screen of a thread that asked for the user's hands (`ob-ask
 * attention`): the whole window as a stage for that one thread, control
 * taken on open and handed back on close. What the user did is the
 * request's answer, and the request's card takes it once this is closed.
 */
export function ScreenTakeover({
  sessionId,
  title,
  onClose,
}: {
  sessionId: string
  title: string
  onClose: () => void
}) {
  const { THREADS_UI, tr } = useDashboardText()
  const [path, setPath] = useState("")
  const [error, setError] = useState("")
  const [held, setHeld] = useState(false)
  const [controlBusy, setControlBusy] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  useEffect(() => {
    let cancelled = false
    const hold = (on: boolean) =>
      api("/api/desktop/screen/hold", {
        method: on ? "POST" : "DELETE",
        body: JSON.stringify({ sessionId }),
      })
    void (async () => {
      try {
        const next = await api<{ sessionId: string; path: string }>(
          "/api/desktop/screen",
          { method: "POST", body: JSON.stringify({ sessionId }) },
        )
        await hold(true)
        if (cancelled) {
          // Closed while it was opening: the screen is not kept.
          void hold(false).catch(() => {})
          return
        }
        setPath(next.path)
        setHeld(true)
      } catch (caught) {
        if (!cancelled)
          setError(
            caught instanceof Error
              ? caught.message
              : tr("Impossible d’ouvrir l’écran de cet agent."),
          )
      }
    })()
    return () => {
      cancelled = true
      // Closing hands the screen back. The agent is told nothing here: the
      // request's card carries what the user says they did.
      void hold(false).catch(() => {})
    }
  }, [sessionId])
  const toggleControl = async () => {
    setControlBusy(true)
    try {
      await api("/api/desktop/screen/hold", {
        method: held ? "DELETE" : "POST",
        body: JSON.stringify({ sessionId }),
      })
      setHeld(!held)
    } catch {
      // The control plane may be restarting: control stays as it was.
    } finally {
      setControlBusy(false)
    }
  }
  return (
    <div className="ob-preview-overlay ob-screen-takeover">
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography variant="caption" sx={{ flex: 1, color: "#fff" }}>
          {THREADS_UI.screenNeedYou} · {title}
        </Typography>
        <Button size="small" variant="contained" onClick={onClose}>
          {THREADS_UI.screenCloseStage}
        </Button>
      </Stack>
      <ScreenStage
        title={title}
        path={path}
        error={error}
        held={held}
        reloadKey={reloadKey}
        controlDisabled={controlBusy}
        onToggleControl={() => void toggleControl()}
        onReload={() => setReloadKey((key) => key + 1)}
        onClose={onClose}
      />
    </div>
  )
}
