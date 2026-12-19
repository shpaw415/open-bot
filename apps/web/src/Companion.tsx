import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import AgentOrb from "./AgentOrb"
import { api } from "./api"
import { startCompanion } from "./companion-session"
import { uiController } from "./ui-control/runtime"
import { useOverlayA11y } from "./dialog-a11y"
import { ChevronDownIcon, CloseIcon, DescriptionIcon, MicIcon, PauseIcon, ScheduleIcon } from "./icons"
import { threadInfo } from "./thread-info"
import "./companion.css"

type Props = {
  account: string
  fr: boolean
  thread: string | null
  onOpenThread?: (threadId: string) => void
}
type Availability = Parameters<typeof startCompanion>[0]["availability"]
type Controls = {
  stop(): void
  mute(value: boolean): void
  interrupt(): void
  notify?(text: string): void
}
type RequestDetail = {
  pluginId?: string
  instructions?: string
  maxDurationSeconds?: number
  signal?: AbortSignal
  resolve?: (controls: Controls) => void
  reject?: (error: Error) => void
  emit?: (type: string, data?: unknown) => void
}
type Choices = { seconds: number; tools: boolean; threadId?: string; share: boolean }
type Line = { role: "user" | "assistant"; text: string }
type Phase = "connecting" | "ready" | "listening" | "thinking" | "speaking" | "interrupted"
type TaskItem = { taskId: string; threadId?: string; status: string; text?: string }
type QuestionItem = { id: number; name: string; description: string; answer: (yes: boolean) => void }
type Call = Choices & {
  phase: Phase
  started: number
  muted: boolean
  controls: Controls
  lines: Line[]
  tasks: TaskItem[]
  question?: QuestionItem
}
type Request = {
  id: number
  detail: RequestDetail
  thread: string | null
  close: () => void
  start: (choices: Choices) => void
}
type ErrorKind = "unavailable" | "insufficient_credits" | "transient"
type View = {
  request: Request
  availability?: Availability
  limit?: number
  error?: string
  errorKind?: ErrorKind
  call?: Call
}
type Translate = (en: string, fr: string) => string

function clock(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":")
}

// A disconnected frame must not prevent settlement, microphone release or a later call.
function notify(send: () => void) {
  try { send() } catch { /* receiver gone */ }
}

function localizeError(raw: string | undefined, t: Translate): string {
  switch (raw) {
    case "Session already active.":
      return t("A live voice call is already active.", "Un appel vocal est déjà en cours.")
    case "Voice gateway unavailable.":
    case "Voice connection failed.":
      return t("Could not reach the voice service. Try again.", "Service vocal injoignable. Réessayez.")
    case "Voice setup timed out.":
      return t("Voice setup timed out. Try again.", "Délai de connexion vocale dépassé. Réessayez.")
    case "Voice connection unavailable or too slow.":
    case "Could not send voice data.":
      return t("Voice connection was interrupted.", "La connexion vocale a été interrompue.")
    case "Voice connection closed.":
      return t("The voice connection closed unexpectedly.", "La connexion vocale s’est fermée de façon inattendue.")
    case "Could not start audio playback.":
      return t("Could not start audio playback in this browser.", "Impossible de démarrer la lecture audio dans ce navigateur.")
    case "Microphone disconnected.":
      return t("Your microphone was disconnected.", "Votre microphone a été déconnecté.")
    case "Microphone processing failed.":
      return t("Microphone audio processing failed.", "Le traitement audio du microphone a échoué.")
    case "Could not start voice. Check microphone access and browser audio support.":
      return t("Could not start voice. Check microphone access and browser audio support.", "Impossible de démarrer la voix. Vérifiez l’accès au micro et le support audio du navigateur.")
    case "Voice response failed.":
    case "The voice service reported an error.":
    case "Could not process voice data.":
      return t("The voice service reported an error.", "Le service vocal a signalé une erreur.")
    default:
      return raw || t("Couldn’t connect to live voice.", "Connexion vocale impossible.")
  }
}

function useCompanion(thread: string | null, t: Translate) {
  const [view, setView] = useState<View>()
  const current = useRef<Request | null>(null)
  const serial = useRef(0)
  const orb = useRef<HTMLSpanElement>(null)

  function open(input: RequestDetail = {}) {
    // Copy the request once. No permission, session option or transport is supplied by a frame.
    const { pluginId, instructions, maxDurationSeconds, signal, resolve, reject, emit } = input
    if (current.current || signal?.aborted) {
      notify(() => reject?.(Error(signal?.aborted ? "companion_cancelled" : "companion_busy")))
      return
    }
    const detail = { pluginId, instructions, maxDurationSeconds, signal, resolve, reject, emit }
    const request: Request = { id: ++serial.current, detail, thread, close, start }
    current.current = request
    const fetcher = new AbortController()
    let availability: Availability | undefined, limit = 0
    let live: Controls | undefined, started = false, ready = false, settled = false
    let timer: number, connecting: number
    const confirmQueue: QuestionItem[] = []
    let questionSeq = 0
    const active = () => current.current === request
    const update = (patch: Partial<Call>) => setView(v => v?.request === request && v.call
      ? { ...v, call: { ...v.call, ...patch } } : v)

    function refuse(reason: string) {
      if (settled) return
      settled = true
      notify(() => reject?.(Error(reason)))
    }
    function finish(reason: string, error?: string, errorKind?: ErrorKind) {
      if (!active()) return
      current.current = null
      window.clearTimeout(timer)
      window.clearTimeout(connecting)
      fetcher.abort()
      signal?.removeEventListener("abort", close)
      while (confirmQueue.length) confirmQueue.shift()?.answer(false)
      notify(() => live?.stop())
      setView(error ? { request, error, errorKind } : undefined)
      refuse(reason)
      if (started) notify(() => emit?.(error ? "error" : "ended"))
    }
    function close() { finish("companion_cancelled") }
    function failed(message?: string, kind: ErrorKind = "transient") {
      finish("companion_error", localizeError(message, t), kind)
    }

    setView({ request })
    signal?.addEventListener("abort", close, { once: true })
    timer = window.setTimeout(() => fetcher.abort(), 15000)
    const path = pluginId ? `/api/companion?pluginId=${encodeURIComponent(pluginId)}` : "/api/companion"
    void api<Availability>(path, { signal: fetcher.signal, cache: "no-store" }).then(a => {
      if (!active()) return
      window.clearTimeout(timer)
      if (a.available === false) {
        if (a.reason === "insufficient_credits") {
          finish(
            "companion_unavailable",
            t("Your Open-bot AI credit balance is too low for a live call.", "Votre solde Open-bot AI est insuffisant pour un appel vocal."),
            "insufficient_credits",
          )
        } else if (a.reason === "gateway_unreachable") {
          finish(
            "companion_unavailable",
            t("Could not reach Open-bot AI right now.", "Impossible de joindre Open-bot AI pour le moment."),
            "transient",
          )
        } else {
          finish(
            "companion_unavailable",
            t("Live voice is unavailable.", "Les appels vocaux sont indisponibles."),
            "unavailable",
          )
        }
        return
      }
      limit = Math.min(a.maxDurationSeconds, maxDurationSeconds ?? a.maxDurationSeconds)
      if (a.available !== true || !Number.isSafeInteger(limit) || limit <= 0 ||
          !["subscription", "payg"].includes(a.billing) || !Number.isFinite(a.creditsPerMinute) || a.creditsPerMinute < 0)
        throw Error("invalid offer")
      availability = a
      setView({ request, availability, limit })
    }).catch(() => failed(t("Couldn’t check voice availability and pricing.", "Impossible de vérifier la disponibilité et le tarif de l’appel."), "transient"))

    function start(choices: Choices) {
      if (!active() || started || settled || !availability || !Number.isSafeInteger(choices.seconds) || choices.seconds > limit || choices.seconds <= 0) return
      // Least privilege: plugin-initiated calls never access dashboard tools or user threads.
      const safeChoices: Choices = pluginId
        ? { seconds: choices.seconds, tools: false, threadId: undefined, share: choices.share }
        : { seconds: choices.seconds, tools: choices.tools, threadId: choices.threadId, share: false }
      started = true
      let hostMuted = false
      let speechStartedAt = 0
      const controls: Controls = {
        stop: close,
        mute(value) {
          if (!active() || !live) return
          hostMuted = value
          live.mute(value)
          update({ muted: value })
        },
        interrupt() { if (active()) live?.interrupt() },
        notify(text: string) { if (active()) live?.notify?.(text) },
      }
      const call: Call = { ...safeChoices, phase: "connecting", started: 0, muted: false, lines: [], tasks: [], controls }
      setView({ request, availability, call })
      window.dispatchEvent(new CustomEvent("ob-companion-leave-demo"))
      if (!active()) return
      connecting = window.setTimeout(() => failed("Voice setup timed out."), 30000)

      function confirm(name: string, description: string) {
        if (!active() || !safeChoices.tools) return Promise.resolve(false)
        return new Promise<boolean>(done => {
          let resolved = false
          const question: QuestionItem = {
            id: ++questionSeq,
            name,
            description,
            answer(yes: boolean) {
              if (resolved) return
              resolved = true
              const idx = confirmQueue.indexOf(question)
              if (idx >= 0) confirmQueue.splice(idx, 1)
              update({ question: confirmQueue[0] })
              done(active() && yes)
            },
          }
          confirmQueue.push(question)
          if (confirmQueue.length === 1) update({ question })
        })
      }
      function receive(type: string, data?: unknown) {
        if (!active()) return
        switch (type) {
          case "error": return failed(typeof data === "string" ? data : undefined)
          case "ended": return finish("companion_ended")
          case "audioLevel":
            if (typeof data === "number" && Number.isFinite(data))
              orb.current?.style.setProperty("--level", String(Math.max(0, Math.min(1, data))))
            return
          case "task": {
            const task = data as Partial<TaskItem> | undefined
            if (typeof task?.status !== "string") return
            const item: TaskItem = {
              taskId: typeof task.taskId === "string" ? task.taskId : "task",
              threadId: typeof task.threadId === "string" ? task.threadId : undefined,
              status: task.status,
              text: typeof task.text === "string" ? task.text : undefined,
            }
            setView(v => {
              if (v?.request !== request || !v.call) return v
              const rest = v.call.tasks.filter(existing => existing.taskId !== item.taskId)
              return { ...v, call: { ...v.call, tasks: [item, ...rest].slice(0, 4) } }
            })
            return
          }
          case "transcript": {
            const line = data as Line
            if (!line || !["user", "assistant"].includes(line.role) || typeof line.text !== "string") return
            const { role, text } = line
            setView(v => v?.request === request && v.call
              ? { ...v, call: { ...v.call, lines: [...v.call.lines, { role, text }] } } : v)
            if (role === "user" && !pluginId && safeChoices.tools) {
              void uiController.handleCompanionUserTranscript(text, speechStartedAt)
            }
            if (safeChoices.share && pluginId) notify(() => emit?.("transcript", { role, text }))
            return
          }
          case "ready":
            if (ready) return
            ready = true
            window.clearTimeout(connecting)
            // Start the billing/elapsed clock only once live audio is connected.
            timer = window.setTimeout(() => finish("companion_limit"), safeChoices.seconds * 1000)
            update({ started: Date.now(), phase: "ready" })
            // Some transports signal readiness before returning their control object.
            if (live) deliver()
            notify(() => emit?.("ready"))
            return
          case "listening":
            speechStartedAt = Date.now()
            break
          case "thinking": case "speaking": case "interrupted": break
          default: return
        }
        if (!active()) return
        update({ phase: type })
        notify(() => emit?.(type))
      }
      function deliver() {
        if (!active() || settled) return
        settled = true
        notify(() => resolve?.({ ...controls, mute(value) {
          if (hostMuted || !active() || !live) return
          live.mute(value)
          update({ muted: value })
        } }))
      }
      try {
        const session = startCompanion({
          availability,
          pluginId,
          instructions,
          tools: safeChoices.tools,
          maxDurationSeconds: safeChoices.seconds,
          threadId: safeChoices.threadId,
          emit: receive,
          confirm,
        })
        live = session
        if (!active()) session.stop()
        else if (ready) deliver()
      } catch { failed() }
    }
  }

  useLayoutEffect(() => {
    const onOpen = (event: Event) => open((event as CustomEvent).detail ?? {})
    window.addEventListener("ob-companion-open", onOpen)
    return () => window.removeEventListener("ob-companion-open", onOpen)
  }, [thread, t])
  useLayoutEffect(() => {
    const stop = () => current.current?.close()
    window.addEventListener("pagehide", stop)
    return () => { window.removeEventListener("pagehide", stop); stop() }
  }, [])
  return { view, orb, open, dismiss: () => view?.error ? setView(undefined) : view?.request.close() }
}

function Modal({ title, close, children, t }: { title: string; close: () => void; children: ReactNode; t: Translate }) {
  const root = useRef<HTMLDialogElement>(null)
  const handler = useRef(close)
  handler.current = close
  const dismiss = useCallback(() => handler.current(), [])
  useOverlayA11y(true, dismiss, root, false, { backName: "companion" })
  useLayoutEffect(() => {
    const dialog = root.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={root} className="cp-modal" data-ob-ui-protected="true" aria-label={title} aria-modal="true"
    onCancel={e => { e.preventDefault(); dismiss() }}>
    <header><AgentOrb state="idle" size={48}/><h2>{title}</h2>
      <button type="button" className="cp-icon" aria-label={t("Close", "Fermer")} onClick={dismiss}><CloseIcon/></button>
    </header>
    {children}
  </dialog>
}

type Launcher = "off" | "right" | "left"
function Consent({ view, t, close, retry, launcher, save }: {
  view: View; t: Translate; close: () => void; retry: () => void; launcher: Launcher; save: (choice: Launcher) => void
}) {
  const { request, availability: a, limit = 0, error, errorKind } = view
  const { pluginId, instructions, emit } = request.detail
  const [duration, setDuration] = useState<number>()
  const [read, setRead] = useState(false)
  const [share, setShare] = useState(false)
  const [tools, setTools] = useState(false)
  const seconds = duration ?? limit
  const available = !!a?.available && !!limit
  const name = !pluginId && request.thread ? (threadInfo(request.thread)?.title || request.thread) : null
  const showHostOptions = !pluginId
  const showPluginShare = !!(pluginId && emit)
  const showFieldset = showHostOptions || showPluginShare
  function demo() {
    close()
    window.dispatchEvent(new CustomEvent("ob-tour", { detail: { id: "openbot.floating-voice" } }))
  }
  const title = a?.personality
    ? `${t("Voice assistant", "Assistant vocal")} · ${a.personality}`
    : t("Voice assistant", "Assistant vocal")
  return <Modal title={title} close={close} t={t}>
    <div className="cp-content">
      {pluginId && <div className="cp-source">{t("Requested by plugin", "Demande du module")} <strong><bdi>{pluginId}</bdi></strong>
        {emit && <p>{t("It can control the call and see its status, but never receives audio, tools or your conversations.", "Il peut contrôler l’appel et voir son état, mais ne reçoit jamais l’audio, les outils ni vos conversations.")}</p>}
      </div>}
      {error ? <p role="alert">{error}</p> : !a ? <p role="status">{t("Checking live voice…", "Vérification du service vocal…")}</p> : <>
          <p>{a.personality} · {a.voice} · {a.language === "fr" ? "Français" : "English"}</p>
          <div className="cp-rate">
            <label><ScheduleIcon/>{t("Time limit", "Durée limite")}
              <select value={seconds} onChange={e => setDuration(Number(e.target.value))}>
                {[...[60, 180, 300, 600, 900].filter(n => n < limit), limit].map(n =>
                  <option key={n} value={n}>{Math.floor(n / 60) || ""}{n >= 60 && " min "}{n % 60 ? `${n % 60} s` : ""}</option>)}
              </select>
            </label>
            <div role="status">{a.billing === "subscription" && !a.creditsPerMinute ? <strong>{t("Included in your subscription", "Inclus dans votre abonnement")}</strong> : <>
              {a.billing === "subscription" ? t("Subscription", "Abonnement") : t("Prepaid", "Prépayé")} · {a.creditsPerMinute} {t("credits/min", "crédits/min")} · <strong>{Math.ceil(seconds * a.creditsPerMinute / 60)} {t("credits max", "crédits max.")}</strong>
            </>}</div>
          </div>
          <p>{t("Starting turns on your microphone. xAI processes your voice and any context you allow.", "Le démarrage active votre micro. xAI traite votre voix et le contexte que vous autorisez.")}</p>
          {instructions && <details><summary>{t("Review additional instructions", "Voir les consignes supplémentaires")}</summary><p dir="auto">{instructions}</p></details>}
          {showFieldset && <fieldset><legend>{t("Optional · this call only", "Facultatif · pour cet appel seulement")}</legend>
            {showHostOptions && name && <label><input type="checkbox" checked={read} onChange={e => setRead(e.target.checked)}/>
              <span>{t("Read only this conversation:", "Lire uniquement cette conversation :")} <bdi>{name}</bdi></span></label>}
            {showHostOptions && <label><input type="checkbox" checked={tools} onChange={e => setTools(e.target.checked)}/>
              <span>{t("Allow the assistant to use tools", "Autoriser l’assistant à utiliser des outils")}
                <small>{t("Tools can read visible dashboard pages, navigate, guide tours, request tasks, and ask to click or fill controls (with on-screen confirmation).", "Les outils peuvent lire les pages visibles du tableau de bord, naviguer, guider des visites, demander des tâches et proposer des actions sur l’interface (avec confirmation à l’écran).")}</small></span></label>}
            {showPluginShare && <label><input type="checkbox" checked={share} onChange={e => setShare(e.target.checked)}/>
              <span>{t("Share the transcript with", "Partager la transcription avec")} <bdi>{pluginId}</bdi>
                <small>{t("The plugin could save both sides of the call, including private details.", "Le module pourrait conserver vos propos et les réponses, y compris des renseignements privés.")}</small></span></label>}
          </fieldset>}
        </>}
      {error && <p>{
        errorKind === "insufficient_credits"
          ? t("Add credits in Config → Providers (Open-bot AI), or try the recorded demo without credits.", "Ajoutez des crédits dans Paramètres → Fournisseurs (Open-bot AI), ou essayez la démo enregistrée sans crédits.")
          : errorKind === "transient"
            ? t("You can try again or open the recorded demo without a microphone or credits.", "Vous pouvez réessayer ou ouvrir la démo enregistrée sans micro ni crédits.")
            : t("Connect Open-bot AI in Config → Providers for live voice, or try the recorded demo without a microphone or credits.", "Connectez Open-bot AI dans Paramètres → Fournisseurs pour la voix en direct, ou essayez la démo enregistrée sans micro ni crédits.")
      }</p>}
      <label className="cp-launch-choice">{t("Shortcut on this device", "Raccourci sur cet appareil")}
        <select value={launcher} onChange={e => save(e.target.value as Launcher)}>
          <option value="off">{t("No shortcut", "Aucun raccourci")}</option>
          <option value="right">{t("Keep on right", "Garder à droite")}</option>
          <option value="left">{t("Keep on left", "Garder à gauche")}</option>
        </select>
      </label>
    </div>
    <footer><button type="button" onClick={close}>{t("Cancel", "Annuler")}</button>
      {available ? <button type="button" className="cp-primary" onClick={e => {
        if (e.isTrusted) request.start({ seconds, tools, share, threadId: read && request.thread || undefined })
      }}><MicIcon/>{t("Start live call", "Démarrer l’appel")}</button> : error && <>
        {errorKind === "transient" && !pluginId && <button type="button" onClick={retry}>{t("Try again", "Réessayer")}</button>}
        <button type="button" className="cp-primary" onClick={demo}>{t("Recorded demo", "Démo enregistrée")}</button>
      </>}
    </footer>
  </Modal>
}

function Timer({ call }: { call: Call }) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!call.started) {
      setElapsed(0)
      return
    }
    setElapsed(Math.max(0, Math.floor((Date.now() - call.started) / 1000)))
    const tick = window.setInterval(() => setElapsed(Math.max(0, Math.floor((Date.now() - call.started) / 1000))), 1000)
    return () => window.clearInterval(tick)
  }, [call.started])
  return <span role="timer" className="cp-timer">{clock(elapsed)}<span className="cp-full"> / {clock(call.seconds)}</span></span>
}

function Dock({ call, personality, plugin, t, orb, onOpenThread }: {
  call: Call
  personality?: string
  plugin?: string
  t: Translate
  orb: React.RefObject<HTMLSpanElement | null>
  onOpenThread?: (threadId: string) => void
}) {
  const { phase, controls, question, tasks, muted } = call
  const speaker = personality || "Assistant"
  const [compact, minimize] = useState(() => !!document.querySelector(".tour-card, .tour-pick"))
  const [transcript, show] = useState(false)
  const lastSpokeEndedRef = useRef(0)
  const wasSpeakingRef = useRef(false)
  const voiceStateRef = useRef({ muted, phase, controls })
  voiceStateRef.current = { muted, phase, controls }
  useEffect(() => {
    const speakingNow = phase === "speaking"
    if (wasSpeakingRef.current && !speakingNow) {
      lastSpokeEndedRef.current = Date.now()
    }
    wasSpeakingRef.current = speakingNow
  }, [phase])
  useEffect(() => {
    // Only host Companion calls with dashboard tools may arm voice confirmation!
    if (plugin || !call.tools) return
    return uiController.bindVoiceBridge({
      isListening: () =>
        !voiceStateRef.current.muted &&
        voiceStateRef.current.phase !== "connecting",
      isSpeaking: () => voiceStateRef.current.phase === "speaking",
      lastSpokeEndedAt: () => lastSpokeEndedRef.current,
      notifyStatus: (text) => voiceStateRef.current.controls.notify?.(text),
    })
  }, [plugin, call.tools])
  const toggle = useRef<HTMLButtonElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const status = {
    connecting: t("Connecting…", "Connexion…"), ready: t("Connected", "En ligne"),
    listening: t("Listening", "À l’écoute"), thinking: t("Thinking…", "Réflexion…"),
    speaking: t("Speaking", "En train de parler"), interrupted: t("Interrupted", "Réponse interrompue"),
  }[phase]
  const taskLabel = (code: string) => ({
    running: t("Working", "En cours"),
    unknown: t("Working", "En cours"),
    waiting: t("Needs reply", "Réponse requise"),
    done: t("Done", "Terminée"),
    failed: t("Failed", "Échec"),
    cancelled: t("Cancelled", "Annulée"),
  }[code] ?? code)
  const mute = muted ? t("Unmute", "Réactiver le micro") : t("Mute", "Couper le micro")
  const hang = t("Hang up", "Raccrocher")
  const expand = compact ? t("Expand call", "Agrandir l’appel") : t("Minimize call", "Réduire l’appel")
  const label = t("Transcript", "Transcription")
  useEffect(() => {
    toggle.current?.focus({ preventScroll: true })
    let tourOpen = !!document.querySelector(".ob-tour .tour-card, .ob-tour .tour-pick")
    const onTour = (event: Event) => {
      if ((event as CustomEvent)?.detail?.type === "tour.started") {
        tourOpen = true
        minimize(true)
      }
    }
    window.addEventListener("ob-companion-tour", onTour)
    const observer = new MutationObserver(() => {
      const next = !!document.querySelector(".ob-tour .tour-card, .ob-tour .tour-pick")
      if (next && !tourOpen) minimize(true)
      tourOpen = next
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      window.removeEventListener("ob-companion-tour", onTour)
      observer.disconnect()
    }
  }, [])
  useLayoutEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight
  }, [transcript, compact, call.lines])
  return <>
    <section className="cp-dock" data-ob-ui-protected="true" aria-label={t("Live call", "Appel en direct")} data-compact={compact} data-phase={phase}>
      <div className="cp-head">
        <button type="button" className="cp-toggle" aria-label={expand} aria-expanded={!compact} title={expand}
          ref={toggle} onClick={() => minimize(!compact)}>
          <span ref={orb} className="cp-orb"><AgentOrb size={44} state={phase === "thinking" || phase === "connecting" ? "thinking" : phase === "speaking" ? "working" : "idle"}/></span>
          <ChevronDownIcon/>
        </button>
        <Timer call={call}/>
      </div>
      <strong role="status">{personality && !compact ? `${personality} · ` : ""}{muted ? t("Mic off", "Micro coupé") : status}</strong>
      {!compact && <>
        {plugin && <small>{call.share ? t("Sharing transcript with", "Transcription partagée avec") : t("Plugin:", "Module :")} <bdi>{plugin}</bdi></small>}
        {tasks.length > 0 && <div className="cp-tasks" role="status">
          {tasks.map(task => <div key={task.taskId} className="cp-task" data-status={task.status}>
            <div className="cp-task-head">
              <span>{t("Task", "Tâche")} · {taskLabel(task.status)}</span>
              {!plugin && task.threadId && onOpenThread && (task.status === "waiting" || task.status === "done") && (
                <button type="button" className="cp-task-link" onClick={() => onOpenThread(task.threadId!)}>
                  {t("Open thread", "Ouvrir le fil")}
                </button>
              )}
            </div>
            {task.text && <p dir="auto">{task.text}</p>}
          </div>)}
        </div>}
        {transcript && <div role="log" aria-label={label} tabIndex={0} ref={log} onScroll={e => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}>
          {call.lines.length ? call.lines.map(({ role, text }, i) => <p key={i}>
            <strong>{role === "user" ? t("You", "Vous") : speaker}</strong> <bdi>{text}</bdi>
          </p>) : t("Your conversation will appear here.", "Votre conversation s’affichera ici.")}
        </div>}
      </>}
      <div className="cp-actions">
        <button type="button" aria-label={mute} title={mute} className="cp-mic" data-muted={muted}
          onClick={() => controls.mute(!muted)}><MicIcon/><span>{mute}</span></button>
        {!compact && <>
          <button type="button" onClick={controls.interrupt} disabled={phase === "connecting"}><PauseIcon/>{t("Interrupt", "Interrompre")}</button>
          <button type="button" aria-expanded={transcript} onClick={() => show(!transcript)}><DescriptionIcon/>{label}</button>
        </>}
        <button type="button" className="cp-end" title={hang} aria-label={hang} onClick={controls.stop}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path fill="currentColor" d="M1 12Q12 1 23 12Q24 13 23 14L20 17Q19 18 18 17L15 15V11Q12 10 9 11V15L6 17Q5 18 4 17L1 14Q0 13 1 12"/></svg><span>{hang}</span>
        </button>
      </div>
    </section>
    {question && <Modal key={question.id} t={t} title={t("Allow this action?", "Autoriser cette action ?")} close={() => question.answer(false)}>
      <div className="cp-content"><strong>{question.name}</strong><p dir="auto">{question.description}</p></div>
      <footer><button type="button" onClick={controls.stop}>{hang}</button>
        <button type="button" autoFocus onClick={() => question.answer(false)}>{t("Deny", "Refuser")}</button>
        <button type="button" className="cp-primary" onClick={e => { if (e.isTrusted) question.answer(true) }}>{t("Allow once", "Autoriser une fois")}</button>
      </footer>
    </Modal>}
  </>
}

function CompanionHost({ account, fr, thread, onOpenThread }: Props) {
  const t = useCallback<Translate>((en, french) => fr ? french : en, [fr])
  const { view, orb, open, dismiss } = useCompanion(thread, t)
  const key = `ob-companion-launcher:${account}`
  const [launcher, setLauncher] = useState<Launcher>(() => {
    try {
      const choice = localStorage.getItem(key)
      if (choice === "right" || choice === "left") return choice
    } catch { /* private browsing */ }
    return "off"
  })
  function save(choice: Launcher) {
    setLauncher(choice)
    try {
      if (choice === "off") localStorage.removeItem(key)
      else localStorage.setItem(key, choice)
    } catch { /* keep the choice for this visit */ }
  }
  const label = t("Open voice assistant", "Ouvrir l’assistant vocal")
  if (typeof document === "undefined" || (!view && launcher === "off")) return null
  return createPortal(<div className="ob-companion" lang={fr ? "fr" : "en"} data-side={launcher}>
    {launcher !== "off" && !view?.call && <button type="button" className="cp-launch" aria-label={label} title={label}
      aria-haspopup="dialog" onClick={() => open()}><AgentOrb state="idle" size={48}/></button>}
    {view && (view.call
      ? <Dock key={view.request.id} call={view.call} personality={view.availability?.personality} plugin={view.request.detail.pluginId} t={t} orb={orb} onOpenThread={onOpenThread}/>
      : <Consent key={view.request.id} view={view} t={t} close={dismiss} retry={() => { dismiss(); open() }} launcher={launcher} save={save}/>)}
  </div>, document.body)
}

export function Companion(props: Props) {
  return <CompanionHost key={props.account} {...props}/>
}
