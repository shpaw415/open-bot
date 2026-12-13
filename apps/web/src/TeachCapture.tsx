import Button from "@shpaw415/mui-lite/Button"
import { type RefObject, useCallback, useEffect, useRef, useState } from "react"
import type { Demonstration } from "./teach"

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
}: {
  frame: RefObject<HTMLIFrameElement | null>
  fr: boolean
  onReview: (demo: Demonstration) => void
}) {
  const [open, setOpen] = useState(false)
  const [automatic, setAutomatic] = useState(false)
  const [frames, setFrames] = useState<string[]>([])
  const [notes, setNotes] = useState("")
  const [voice, setVoice] = useState<"idle" | "waiting" | "recording">("idle")
  const [error, setError] = useState("")
  const cancel = useRef<() => void>(() => {})
  useEffect(() => () => cancel.current(), [])
  const t = useCallback(
    (en: string, french: string) => (fr ? french : en),
    [fr],
  )
  const capture = useCallback(() => {
    setError("")
    try {
      const data = snapshot(frame.current)
      if (data) {
        setFrames((prev) =>
          prev.at(-1) === data ? prev : [...prev, data].slice(0, 8),
        )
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
  }, [frame, t])
  useEffect(() => {
    const element = frame.current
    if (!automatic || !open || !element || frames.length >= 8) return
    // Only the resulting pixels are captured. Rapid clicks form one step.
    let timer: ReturnType<typeof setTimeout> | undefined
    let doc: Document | null = null
    function click(event: PointerEvent) {
      if ((event.target as Element)?.tagName !== "CANVAS") return
      clearTimeout(timer)
      timer = setTimeout(capture, 550)
    }
    function bind() {
      clearTimeout(timer)
      doc?.removeEventListener("pointerup", click, true)
      doc = element?.contentDocument ?? null
      doc?.addEventListener("pointerup", click, true)
    }
    bind()
    element.addEventListener("load", bind)
    return () => {
      clearTimeout(timer)
      element.removeEventListener("load", bind)
      doc?.removeEventListener("pointerup", click, true)
    }
  }, [automatic, open, frame, capture, frames.length])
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
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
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
        setNotes((prev) => `${prev}\n${body.text}`.trim().slice(0, 16000))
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
  if (!open)
    return (
      <Button size="small" onClick={() => setOpen(true)}>
        {t("Teach", "Enseigner")}
      </Button>
    )
  return (
    <div className="ob-teach-capture">
      <small>
        {t(
          "Capture only safe steps. Voice goes to your transcription provider.",
          "Capturez les étapes sans données privées. Audio envoyé au service de transcription.",
        )}
      </small>
      <label>
        <input
          type="checkbox"
          checked={automatic && frames.length < 8}
          disabled={frames.length >= 8}
          onChange={(e) => setAutomatic(e.target.checked)}
        />{" "}
        {t("Capture screen after clicks", "Capturer l’écran après les clics")}
      </label>
      <textarea
        rows={2}
        maxLength={16000}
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
        <Button size="small" disabled={frames.length >= 8} onClick={capture}>
          {t("Capture step", "Capturer")} {frames.length}/8
        </Button>
        <Button
          size="small"
          disabled={voice === "waiting"}
          onClick={() =>
            voice === "recording" ? stopVoice.current() : void narrate()
          }
        >
          {voice === "recording"
            ? t("Stop mic", "Arrêter le micro")
            : voice === "waiting"
              ? "…"
              : t("Narrate", "Dicter")}
        </Button>
        <Button
          size="small"
          variant="contained"
          disabled={voice !== "idle" || (!frames.length && !notes.trim())}
          onClick={() => {
            if (document.fullscreenElement) void document.exitFullscreen()
            onReview({
              source:
                notes ||
                t(
                  "Infer the task from these steps.",
                  "Déduire la tâche à partir des étapes.",
                ),
              frames,
            })
            setOpen(false)
            setAutomatic(false)
            setFrames([])
            setNotes("")
          }}
        >
          {t("Review", "Réviser")}
        </Button>
        <Button
          size="small"
          onClick={() => {
            cancel.current()
            setAutomatic(false)
            setOpen(false)
            setFrames([])
            setNotes("")
            setVoice("idle")
            setError("")
          }}
        >
          {t("Discard", "Annuler")}
        </Button>
      </div>
    </div>
  )
}
