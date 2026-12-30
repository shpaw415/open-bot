import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  type PointerEvent,
  type Ref,
  useCallback,
  useEffect,
  useState,
} from "react"
import Stack from "./stack"

// The control plane states "asleep" in this header on the frame requests
// that may not wake a desktop; a HEAD has no body to read (preview.ts).
export const PREVIEW_STATE_HEADER = "x-open-bot-preview-state"
export const PREVIEW_KEEP_ALIVE_MS = 60_000
export type PreviewPower = "awake" | "asleep" | "waking" | "expired"

// What one keep-alive answer says about the preview. A wake on its way is
// kept — the new frame ends it, no answer does — and a token the control
// plane no longer knows is one the pane has to load again.
export function previewPowerAfter(
  res: Response,
  before: PreviewPower,
): PreviewPower {
  const waking = before === "waking"
  if (res.status === 401) return waking ? "waking" : "expired"
  const state = res.headers.get(PREVIEW_STATE_HEADER)
  if (state === "asleep") return waking ? "waking" : "asleep"
  if (state === "starting") return "waking"
  return "awake"
}

// The frame token slides only while something touches it, and nothing the
// page asks for may wake a sleeping desktop — only a click in the preview
// may (#182). While this tab is visible a HEAD a minute keeps the token
// alive and learns that the desktop went to sleep under the open preview,
// or that the token expired while the tab was hidden; a hidden tab asks for
// nothing, so a preview left open in a background tab never keeps a desktop
// up or brings back one that was stopped on purpose. `wake` is the person's
// click: the owner answers it with a fresh mint, and the dashboard's mint is
// what brings the desktop up.
export function usePreviewPower(src: string) {
  // Keyed by the frame URL: a new one is a fresh mint, and that mint runs
  // on a desktop that is up.
  const [state, setState] = useState<{ src: string; power: PreviewPower }>({
    src,
    power: "awake",
  })
  const power: PreviewPower = state.src === src ? state.power : "awake"
  useEffect(() => {
    if (!src) return
    let current = true
    const probe = async () => {
      if (document.visibilityState !== "visible") return
      try {
        const res = await fetch(src, { method: "HEAD" })
        if (!current) return
        setState((before) => ({
          src,
          power: previewPowerAfter(
            res,
            before.src === src ? before.power : "awake",
          ),
        }))
      } catch {
        // Unreachable says nothing; the next probe does.
      }
    }
    void probe()
    const timer = setInterval(() => void probe(), PREVIEW_KEEP_ALIVE_MS)
    document.addEventListener("visibilitychange", probe)
    return () => {
      current = false
      clearInterval(timer)
      document.removeEventListener("visibilitychange", probe)
    }
  }, [src])
  const wake = useCallback(() => setState({ src, power: "waking" }), [src])
  return { power, wake }
}

function PowerNote({
  power,
  onWake,
  light,
}: {
  power: PreviewPower
  onWake?: () => void
  light: boolean
}) {
  const { tr } = useDashboardText()
  if (power === "awake") return null
  return (
    <>
      <Typography
        variant="caption"
        className="ob-preview-state"
        sx={light ? { color: "#fcd34d" } : undefined}
        role="status"
      >
        {power === "asleep"
          ? tr("Desktop asleep")
          : power === "expired"
            ? tr("Preview expired")
            : tr("Waking the desktop…")}
      </Typography>
      {power === "asleep" || power === "expired" ? (
        <Button size="small" variant="text" onClick={onWake}>
          {power === "expired" ? tr("Reload") : tr("Wake")}
        </Button>
      ) : null}
    </>
  )
}

export function PreviewFrame({ src, title }: { src: string; title: string }) {
  return (
    <iframe
      title={title}
      src={src}
      sandbox="allow-scripts allow-forms allow-popups allow-modals"
      referrerPolicy="no-referrer"
    />
  )
}

export function PreviewEmbed({
  src,
  onOpen,
}: {
  src: string
  onOpen: () => void
}) {
  const { tr } = useDashboardText()
  return (
    <div className="ob-preview">
      <PreviewFrame src={src} title="preview" />
      <div className="ob-preview-open">
        <Button size="small" variant="contained" onClick={onOpen}>
          {tr("Open")}
        </Button>
      </div>
    </div>
  )
}

export function PreviewPane({
  src,
  width,
  paneRef,
  onClose,
  onFullscreen,
  onDrag,
  power = "awake",
  onWake,
}: {
  src: string
  width: number
  paneRef: Ref<HTMLDivElement>
  onClose: () => void
  onFullscreen: () => void
  onDrag: (event: PointerEvent<HTMLDivElement>) => void
  power?: PreviewPower
  onWake?: () => void
}) {
  const { tr } = useDashboardText()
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
            {tr("Preview")}
          </Typography>
          <PowerNote power={power} onWake={onWake} light={false} />
          <Button size="small" variant="text" onClick={onFullscreen}>
            {tr("Full screen")}
          </Button>
          <Button size="small" variant="text" onClick={onClose}>
            {tr("Close")}
          </Button>
        </Stack>
        <PreviewFrame src={src} title="preview" />
      </div>
    </>
  )
}

export function PreviewOverlay({
  src,
  onClose,
  power = "awake",
  onWake,
}: {
  src: string
  onClose: () => void
  power?: PreviewPower
  onWake?: () => void
}) {
  const { tr } = useDashboardText()
  return (
    <div className="ob-preview-overlay">
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography variant="caption" sx={{ flex: 1, color: "#fff" }}>
          {tr("Preview")}
        </Typography>
        <PowerNote power={power} onWake={onWake} light />
        <Button size="small" variant="contained" onClick={onClose}>
          {tr("Close")}
        </Button>
      </Stack>
      <PreviewFrame src={src} title="preview" />
    </div>
  )
}

export function clampPreviewWidth(width: number, parentWidth: number) {
  const reserved = 520
  const max = Math.max(
    280,
    Math.min(Math.floor(parentWidth * 0.7), parentWidth - reserved),
  )
  const min = Math.min(320, max)
  return Math.min(max, Math.max(min, Math.round(width)))
}
