import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import { type RefObject, useLayoutEffect, useRef, useState } from "react"
import { connectLive, type LiveState } from "./live-assist"

export function LiveAssist({
  frame,
  path,
  fr,
  close,
  stopRef,
  canDrive,
  onPoint,
  previewPoint,
}: {
  frame: RefObject<HTMLIFrameElement | null>
  path: string
  fr: boolean
  close: () => void
  stopRef?: RefObject<(() => void) | null>
  canDrive?: () => boolean
  onPoint?: (x: number, y: number) => void
  previewPoint?: (x?: number, y?: number) => void
}) {
  const { tr } = useDashboardText()
  const session = useRef<ReturnType<typeof connectLive> | null>(null)
  const [state, set] = useState<LiveState>({ phase: "ended", message: "" })
  const [voice, setVoice] = useState(false)
  const [text, draft] = useState("")
  useLayoutEffect(() => {
    const stop = () => session.current?.stop()
    if (stopRef) stopRef.current = stop
    return () => {
      if (stopRef) stopRef.current = null
      stop()
    }
  }, [stopRef])
  const start = () => {
    if (!frame.current || (canDrive && !canDrive())) return
    set({ phase: "connecting", message: "" })
    try {
      session.current = connectLive(
        frame.current,
        path,
        voice,
        set,
        canDrive,
        onPoint,
        previewPoint,
      )
    } catch (e) {
      set({ phase: "ended", message: String(e) })
    }
  }
  const { phase, message, action } = state
  const ended = phase === "ended"
  const listening = phase === "listening"
  const ready = phase === "ready"
  const row = {
    display: "flex",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap" as const,
  }
  return (
    <div
      className="ob-screen-pop"
      style={{
        width: 360,
        padding: 12,
        gap: 8,
        fontSize: 14,
        maxHeight: "calc(100% - 80px)",
        overflow: "auto",
        overflowWrap: "anywhere",
        ...(action && "y" in action && action.y > 500
          ? { top: 12, bottom: "auto" }
          : {}),
      }}
    >
      <div style={{ ...row, justifyContent: "space-between" }}>
        <strong>
          {ended
            ? tr("OpenAI Realtime")
            : fr
              ? "● Partage en direct"
              : "● Sharing desktop"}
        </strong>
        <Button
          size="small"
          onClick={() => {
            session.current?.stop()
            close()
          }}
        >
          {ended ? (fr ? "Fermer" : "Close") : tr("Stop · Esc")}
        </Button>
      </div>
      <output style={{ maxHeight: 110, overflow: "auto", flexShrink: 0 }}>
        {message ||
          (ended
            ? fr
              ? "Partagez cet écran et vos instructions avec OpenAI pendant 5 min maximum. API payante. Validez chaque action."
              : "Share this desktop and your instructions with OpenAI for up to 5 minutes. API charges apply. Review each action."
            : listening
              ? fr
                ? "Micro actif"
                : "Listening…"
              : ready
                ? fr
                  ? "Prêt"
                  : "Ready"
                : action
                  ? `${action.kind} · ${"value" in action ? JSON.stringify(action.value) : `${action.x / 10}%, ${action.y / 10}%`}`
                  : phase === "connecting"
                    ? fr
                      ? "Connexion…"
                      : "Connecting…"
                    : fr
                      ? "Analyse…"
                      : "Thinking…")}
      </output>
      {ended ? (
        <div style={row}>
          <label>
            <input
              type="checkbox"
              checked={voice}
              onChange={(e) => setVoice(e.target.checked)}
            />
            {fr ? "Activer le micro" : "Enable voice"}
          </label>
          <Button size="small" variant="contained" onClick={start}>
            {fr ? "Partager" : "Start sharing"}
          </Button>
        </div>
      ) : action ? (
        <div style={row}>
          {action.kind !== "point" && (
            <Button
              size="small"
              variant="contained"
              onClick={() => session.current?.decide(true)}
            >
              {fr ? "Appliquer" : "Apply"}
            </Button>
          )}
          <Button size="small" onClick={() => session.current?.decide(false)}>
            {action.kind === "point" ? "OK" : fr ? "Refuser" : "Decline"}
          </Button>
        </div>
      ) : (
        <form
          style={row}
          onSubmit={(e) => {
            e.preventDefault()
            if (ready) {
              session.current?.ask(text)
              draft("")
            }
          }}
        >
          <input
            aria-label={fr ? "Instruction" : "Instruction"}
            style={{ minWidth: 100, flex: 1, padding: 8 }}
            maxLength={2000}
            autoComplete="off"
            value={text}
            onChange={(e) => draft(e.target.value)}
            placeholder={fr ? "Que faire ?" : "What should I do?"}
          />
          <Button size="small" type="submit" disabled={!ready || !text.trim()}>
            {fr ? "Envoyer" : "Send"}
          </Button>
          {voice && (
            <Button
              type="button"
              size="small"
              disabled={!listening && !ready}
              onClick={() => session.current?.talk()}
            >
              {listening
                ? fr
                  ? "Envoyer la voix"
                  : "Send voice"
                : fr
                  ? "Parler"
                  : "Talk"}
            </Button>
          )}
        </form>
      )}
    </div>
  )
}
