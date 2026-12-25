import { coordinatedCapture } from "./dashboard-microphone"
import Button from "@shpaw415/mui-lite/Button"
import { type RefObject, useCallback, useEffect, useId, useRef, useState } from "react"
import { useDirtyFlag } from "./dirty-form"
import type { Demonstration } from "./teach"
import type { VncWindow } from "./ScreenView"
import "./teach-capture.css"

const MAX_STEPS = 8
const MAX_NOTES = 16000

function snapshot(frame: HTMLIFrameElement | null) {
  const source = frame?.contentDocument?.querySelector<HTMLCanvasElement>(
    "#noVNC_screen canvas, canvas",
  )
  if (!source?.width || !source.height) return null
  const copy = document.createElement("canvas")
  const scale = Math.min(1, 960 / source.width, 720 / source.height)
  copy.width = Math.round(source.width * scale)
  copy.height = Math.round(source.height * scale)
  const ctx = copy.getContext("2d")
  if (!ctx) return null
  ctx.drawImage(source, 0, 0, copy.width, copy.height)
  for (const quality of [0.72, 0.48, 0.28]) {
    const data = copy.toDataURL("image/jpeg", quality)
    if (data.length <= 105000 && data.startsWith("data:image/jpeg;"))
      return data
  }
  return null
}

export function TeachCapture({
  frame,
  fr,
  onReview,
  mobile,
}: {
  frame: RefObject<HTMLIFrameElement | null>
  fr: boolean
  onReview: (demo: Demonstration) => void
  mobile?: {
    commits: number
    expanded: boolean
    active: boolean
    generation: number
    onLock: (cb: () => void) => () => void
    canDrive: () => boolean
    onClose: () => void
  }
}) {
  const [open, setOpen] = useState(false)
  const [automatic, setAutomatic] = useState(false)
  const [frames, setFrames] = useState<string[]>([])
  const [notes, setNotes] = useState("")
  const [voice, setVoice] = useState<"idle" | "waiting" | "recording">("idle")
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  const [duplicate, setDuplicate] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const guidance = useId()
  const full = frames.length >= MAX_STEPS
  const dirty = !!(frames.length || notes || pending || voice !== "idle")
  useDirtyFlag(dirty)
  const clearPending = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = undefined
    setPending(false)
  }, [])
  const cancel = useRef<() => void>(() => {})
  useEffect(() => () => cancel.current(), [])
  const t = useCallback(
    (en: string, french: string) => (fr ? french : en),
    [fr],
  )
  const canDrive = mobile?.canDrive
  const capture = useCallback(() => {
    clearPending()
    if (full || (canDrive && !canDrive())) return
    setDuplicate(false)
    setError("")
    try {
      const data = snapshot(frame.current)
      if (data) {
        if (frames.at(-1) === data) setDuplicate(true)
        else setFrames([...frames, data])
        return
      }
    } catch {
      /* inaccessible frame */
    }
    setError(
      t(
        "Screen unavailable. Retry or use notes.",
        "Écran indisponible. Réessayez ou ajoutez des notes.",
      ),
    )
  }, [frame, frames, full, clearPending, t, canDrive])
  const mobileCommits = mobile?.commits
  const seen = useRef(mobileCommits)
  const onLock = mobile?.onLock
  useEffect(() => onLock?.(clearPending), [onLock, clearPending])
  useEffect(() => {
    if (mobileCommits === undefined || seen.current === mobileCommits) return
    seen.current = mobileCommits
    if (!automatic || full || !mobile?.active || !canDrive?.()) return
    const target = frame.current
    const doc = target?.contentDocument
    const connection = () => (target?.contentWindow as VncWindow | null)?.UI?.rfb
    if (!target || !doc) return
    const rfb = connection()
    if (!rfb) return
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      if (canDrive() && target.isConnected && frame.current === target &&
        target.contentDocument === doc && connection() === rfb) capture()
      else clearPending()
    }, 550)
    setPending(true)
    return clearPending
  }, [mobileCommits, mobile?.active, mobile?.generation, frame, canDrive, automatic, full, capture, clearPending])
  useEffect(() => {
    if (mobile?.expanded === false) {
      cancel.current()
      setVoice("idle")
    }
  }, [mobile?.expanded])
  useEffect(() => {
    const element = frame.current
    if (mobileCommits !== undefined || !automatic || !open || !element || full) return
    // Only the resulting pixels are captured. Rapid clicks form one step.
    let doc: Document | null = null
    function click(event: PointerEvent) {
      if ((event.target as Element)?.tagName !== "CANVAS") return
      clearTimeout(timer.current)
      timer.current = setTimeout(capture, 550)
      setPending(true)
    }
    function bind() {
      clearPending()
      doc?.removeEventListener("pointerup", click, true)
      doc = element?.contentDocument ?? null
      doc?.addEventListener("pointerup", click, true)
    }
    bind()
    element.addEventListener("load", bind)
    return () => {
      clearPending()
      element.removeEventListener("load", bind)
      doc?.removeEventListener("pointerup", click, true)
    }
  }, [automatic, open, frame, capture, full, clearPending, mobileCommits])
  async function narrate() {
    const controller = new AbortController()
    const { signal } = controller
    setVoice("waiting")
    setError("")
    let stream: MediaStream | undefined
    let timeout: ReturnType<typeof setTimeout>
    const release = () => {
      clearTimeout(timeout)
      for (const track of stream?.getTracks() ?? []) track.stop()
    }
    cancel.current = () => {
      controller.abort()
      release()
    }
    try {
      stream = await coordinatedCapture({ audio: true })
      if (signal.aborted) {
        release()
        return
      }
      const recorder = new MediaRecorder(stream)
      const audio = await new Promise<Blob>((resolve, reject) => {
        const chunks: Blob[] = []
        recorder.ondataavailable = (e) => chunks.push(e.data)
        recorder.onerror = () => reject(new Error("Audio"))
        recorder.onstop = () =>
          resolve(new Blob(chunks, { type: recorder.mimeType }))
        recorder.start()
        const stop = () => {
          if (recorder.state !== "inactive") recorder.stop()
        }
        timeout = setTimeout(stop, 60000)
        stopVoice.current = stop
        setVoice("recording")
      })
      release()
      if (signal.aborted) return
      setVoice("waiting")
      const form = new FormData()
      form.append("audio", audio, "lesson.webm")
      const response = await fetch("/api/stt", {
        method: "POST",
        body: form,
        signal,
      })
      const body = (await response.json()) as { text?: string }
      if (!response.ok || !body.text) throw new Error("STT")
      if (!signal.aborted)
        setNotes((prev) => `${prev}\n${body.text}`.trim().slice(0, MAX_NOTES))
    } catch {
      if (!signal.aborted)
        setError(
          t(
            "Check your microphone and speech provider.",
            "Vérifiez le micro et le service de transcription.",
          ),
        )
    } finally {
      release()
      if (!signal.aborted) setVoice("idle")
    }
  }
  const stopVoice = useRef(() => {})
  function reset() {
    clearPending()
    cancel.current()
    cancel.current = stopVoice.current = () => {}
    setConfirming(false)
    setAutomatic(false)
    setOpen(false)
    setFrames([])
    setNotes("")
    setVoice("idle")
    setDuplicate(false)
    setError("")
    mobile?.onClose()
  }
  if (mobile && !mobile.expanded) return null
  if (!open && !mobile)
    return (
      <Button size="small" onClick={() => setOpen(true)}>
        {t("Teach", "Enseigner")}
      </Button>
    )
  return (
    <div className="ob-teach-capture">
      <div role="status" aria-live="polite" aria-atomic="true">
        <strong>{t("Steps", "Étapes")} {frames.length}/{MAX_STEPS}</strong>
        {pending
          ? t(" · Capturing…", " · Capture en cours…")
          : full
            ? t(" · Limit reached. Add notes or review.", " · Limite atteinte. Ajoutez des notes ou révisez.")
            : duplicate && t(" · Unchanged screen skipped", " · Écran identique ignoré")}
      </div>
      {frames.length > 0 && (
        <ol className="ob-teach-timeline" aria-label={t("Captured steps", "Étapes capturées")}>
          {frames.map((src, i) => (
            <li key={i + 1}>
              <img src={src} alt={`${t("Step", "Étape")} ${i + 1}`} />
              <span aria-hidden="true">{i + 1}</span>
            </li>
          ))}
        </ol>
      )}
      <small>
        {t(
          "Hide private data before capture. Audio goes to your transcription provider (60 s per clip).",
          "Masquez les données privées avant la capture. Audio envoyé au service de transcription (60 s par extrait).",
        )}
      </small>
      <label>
        <input
          type="checkbox"
          checked={automatic && !full}
          disabled={full || confirming}
          aria-describedby={guidance}
          onChange={(e) => setAutomatic(e.target.checked)}
        />{" "}
        {t("Capture screen after clicks", "Capturer l’écran après les clics")}
      </label>
      <small id={guidance}>
        {t(
          "Rapid clicks count as one step. Keys don’t trigger capture. Use Capture step after each keyboard or fast action, or add notes.",
          "Les clics rapides sont regroupés. Le clavier ne déclenche aucune capture. Utilisez Capturer après chaque action rapide ou au clavier, ou ajoutez des notes.",
        )}
      </small>
      <small>Notes · {notes.length}/{MAX_NOTES} {t("characters", "caractères")}</small>
      <textarea
        rows={2}
        maxLength={MAX_NOTES}
        readOnly={confirming}
        aria-label={t("Notes", "Notes")}
        placeholder={t(
          "Explain the goal and exceptions…",
          "Décrivez le but et les exceptions…",
        )}
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
      />
      {error && <span role="alert">{error}</span>}
      <div className="ob-teach-row">
        <Button size="small" disabled={full || confirming} onClick={capture}>
          {t("Capture step", "Capturer")}
        </Button>
        <Button
          size="small"
          disabled={voice === "waiting" || (voice === "idle" && (confirming || notes.length >= MAX_NOTES))}
          onClick={() =>
            voice === "recording" ? stopVoice.current() : void narrate()
          }
        >
          {voice === "recording"
            ? t("Stop mic", "Arrêter le micro")
            : voice === "waiting"
              ? t("Processing audio…", "Traitement audio…")
              : t("Narrate", "Dicter")}
        </Button>
        <Button
          size="small"
          variant="contained"
          disabled={confirming || pending || voice !== "idle" || (!frames.length && !notes.trim())}
          onClick={() => {
            if (timer.current !== undefined) return
            if (document.fullscreenElement) void document.exitFullscreen()
            onReview({
              source:
                notes.trim() ||
                t(
                  "Infer the task from these steps.",
                  "Déduire la tâche à partir des étapes.",
                ),
              frames,
            })
            reset()
          }}
        >
          {t("Review", "Réviser")}
        </Button>
        <Button
          size="small"
          onClick={() => {
            if (confirming) return setConfirming(false)
            if (!dirty && timer.current === undefined) return reset()
            clearPending()
            setAutomatic(false)
            setConfirming(true)
          }}
        >
          {confirming ? t("Keep editing", "Continuer") : t("Discard", "Abandonner")}
        </Button>
        {confirming && (
          <>
            <small role="alert">
              {t("Discard all steps, notes and narration? This cannot be undone.", "Supprimer les étapes, les notes et la dictée ? Cette action est irréversible.")}
            </small>
            <Button size="small" onClick={reset}>
              {t("Discard everything", "Tout supprimer")}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
