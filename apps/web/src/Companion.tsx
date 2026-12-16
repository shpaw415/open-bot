import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import AgentOrb from "./AgentOrb"
import { api } from "./api"
import { startCompanion } from "./companion-session"
import { useOverlayA11y } from "./dialog-a11y"
import { ChevronDownIcon, CloseIcon, DescriptionIcon, MicIcon, PauseIcon, ScheduleIcon } from "./icons"
import { threadInfo } from "./thread-info"
import "./companion.css"

type Props = { account: string; fr: boolean; thread: string | null }
type Availability = Parameters<typeof startCompanion>[0]["availability"]
type Controls = { stop(): void; mute(value: boolean): void; interrupt(): void }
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
type Call = Choices & {
  phase: Phase
  started: number
  muted: boolean
  controls: Controls
  lines: Line[]
  task?: { status: string; text?: string }
  question?: { name: string; description: string; answer: (yes: boolean) => void }
}
type Request = {
  id: number
  detail: RequestDetail
  thread: string | null
  close: () => void
  start: (choices: Choices) => void
}
type View = { request: Request; availability?: Availability; limit?: number; error?: string; call?: Call }
type Translate = (en: string, fr: string) => string

function clock(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":")
}

// A disconnected frame must not prevent settlement, microphone release or a later call.
function notify(send: () => void) {
  try { send() } catch { /* receiver gone */ }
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
    let answer: Call["question"]
    const active = () => current.current === request
    const update = (patch: Partial<Call>) => setView(v => v?.request === request && v.call
      ? { ...v, call: { ...v.call, ...patch } } : v)

    function refuse(reason: string) {
      if (settled) return
      settled = true
      notify(() => reject?.(Error(reason)))
    }
    function finish(reason: string, error?: string) {
      if (!active()) return
      current.current = null
      window.clearTimeout(timer)
      window.clearTimeout(connecting)
      fetcher.abort()
      signal?.removeEventListener("abort", close)
      answer?.answer(false)
      notify(() => live?.stop())
      setView(error ? { request, error } : undefined)
      refuse(reason)
      if (started) notify(() => emit?.(error ? "error" : "ended"))
    }
    function close() { finish("companion_cancelled") }
    function failed(message?: string) {
      finish("companion_error", message || t("Couldn’t connect to live voice.", "Connexion vocale impossible."))
    }

    setView({ request })
    signal?.addEventListener("abort", close, { once: true })
    timer = window.setTimeout(() => fetcher.abort(), 15000)
    const path = pluginId ? `/api/companion?pluginId=${encodeURIComponent(pluginId)}` : "/api/companion"
    void api<Availability>(path, { signal: fetcher.signal, cache: "no-store" }).then(a => {
      if (!active()) return
      window.clearTimeout(timer)
      if (a.available === false) {
        finish("companion_unavailable", t("Live voice is unavailable.", "Les appels vocaux sont indisponibles."))
        return
      }
      limit = Math.min(a.maxDurationSeconds, maxDurationSeconds ?? a.maxDurationSeconds)
      if (a.available !== true || !Number.isSafeInteger(limit) || limit <= 0 ||
          !["subscription", "payg"].includes(a.billing) || !Number.isFinite(a.creditsPerMinute) || a.creditsPerMinute < 0)
        throw Error("invalid offer")
      availability = a
      setView({ request, availability, limit })
    }).catch(() => failed(t("Couldn’t check voice availability and pricing.", "Impossible de vérifier la disponibilité et le tarif de l’appel.")))

    function start(choices: Choices) {
      if (!active() || started || settled || !availability || !Number.isSafeInteger(choices.seconds) || choices.seconds > limit || choices.seconds <= 0) return
      started = true
      let hostMuted = false
      const controls: Controls = {
        stop: close,
        mute(value) {
          if (!active() || !live) return
          hostMuted = value
          live.mute(value)
          update({ muted: value })
        },
        interrupt() { if (active()) live?.interrupt() },
      }
      const call: Call = { ...choices, phase: "connecting", started: Date.now(), muted: false, lines: [], controls }
      setView({ request, availability, call })
      window.dispatchEvent(new CustomEvent("ob-companion-leave-demo"))
      if (!active()) return
      timer = window.setTimeout(() => finish("companion_limit"), choices.seconds * 1000)
      connecting = window.setTimeout(() => failed(), 30000)

      function confirm(name: string, description: string) {
        if (!active() || !choices.tools || answer) return Promise.resolve(false)
        return new Promise<boolean>(done => {
          const question = { name, description, answer(yes: boolean) {
            if (answer !== question) return
            answer = undefined
            update({ question: undefined })
            done(active() && yes)
          } }
          answer = question
          update({ question })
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
            const task = data as Call["task"]
            if (typeof task?.status === "string") update({ task })
            return
          }
          case "transcript": {
            const line = data as Line
            if (!line || !["user", "assistant"].includes(line.role) || typeof line.text !== "string") return
            const { role, text } = line
            setView(v => v?.request === request && v.call
              ? { ...v, call: { ...v.call, lines: [...v.call.lines, { role, text }] } } : v)
            if (choices.share && pluginId) notify(() => emit?.("transcript", { role, text }))
            return
          }
          case "ready":
            if (ready) return
            ready = true
            window.clearTimeout(connecting)
            // Some transports signal readiness before returning their control object.
            if (live) deliver()
            break
          case "listening": case "thinking": case "speaking": case "interrupted": break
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
        const session = startCompanion({ availability, pluginId, instructions, tools: choices.tools,
          maxDurationSeconds: choices.seconds, threadId: choices.threadId, emit: receive, confirm })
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
  return <dialog ref={root} className="cp-modal" aria-label={title} aria-modal="true"
    onCancel={e => { e.preventDefault(); dismiss() }}>
    <header><AgentOrb state="idle" size={48}/><h2>{title}</h2>
      <button type="button" className="cp-icon" aria-label={t("Close", "Fermer")} onClick={dismiss}><CloseIcon/></button>
    </header>
    {children}
  </dialog>
}

type Launcher = "off" | "right" | "left"
function Consent({ view, t, close, launcher, save }: {
  view: View; t: Translate; close: () => void; launcher: Launcher; save: (choice: Launcher) => void
}) {
  const { request, availability: a, limit = 0, error } = view
  const { pluginId, instructions, emit } = request.detail
  const [duration, setDuration] = useState<number>()
  const [read, setRead] = useState(false)
  const [share, setShare] = useState(false)
  const [tools, setTools] = useState(false)
  const seconds = duration ?? limit
  const available = !!a?.available && !!limit
  const name = request.thread && (threadInfo(request.thread)?.title || request.thread)
  function demo() {
    close()
    window.dispatchEvent(new CustomEvent("ob-tour", { detail: { id: "openbot.floating-voice" } }))
  }
  return <Modal title={t("Voice assistant", "Assistant vocal")} close={close} t={t}>
    <div className="cp-content">
      {pluginId && <div className="cp-source">{t("Requested by plugin", "Demande du module")} <strong><bdi>{pluginId}</bdi></strong>
        {emit && <p>{t("It can control the call and see its status, but never receives audio.", "Il peut contrôler l’appel et voir son état, mais ne reçoit jamais l’audio.")}</p>}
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
            <div role="status">{a.billing === "subscription" ? <strong>{t("Included in your subscription", "Inclus dans votre abonnement")}</strong> : <>
              {a.creditsPerMinute} {t("credits/min", "crédits/min")} · <strong>{Math.ceil(seconds / 60) * a.creditsPerMinute} {t("credits max", "crédits max.")}</strong>
            </>}</div>
          </div>
          <p>{t("Starting turns on your microphone. xAI processes your voice and any context you allow.", "Le démarrage active votre micro. xAI traite votre voix et le contexte que vous autorisez.")}</p>
          {instructions && <details><summary>{t("Review additional instructions", "Voir les consignes supplémentaires")}</summary><p dir="auto">{instructions}</p></details>}
          <fieldset><legend>{t("Optional · this call only", "Facultatif · pour cet appel seulement")}</legend>
            {name && <label><input type="checkbox" checked={read} onChange={e => setRead(e.target.checked)}/>
              <span>{t("Read only this conversation:", "Lire uniquement cette conversation :")} <bdi>{name}</bdi></span></label>}
            <label><input type="checkbox" checked={tools} onChange={e => setTools(e.target.checked)}/>
              <span>{t("Allow the assistant to use tools", "Autoriser l’assistant à utiliser des outils")}
                <small>{t("Tools can read dashboard context, navigate and request tasks.", "Les outils peuvent lire le contexte du tableau de bord, naviguer et demander des tâches.")}</small></span></label>
            {pluginId && emit && <label><input type="checkbox" checked={share} onChange={e => setShare(e.target.checked)}/>
              <span>{t("Share the transcript with", "Partager la transcription avec")} <bdi>{pluginId}</bdi>
                <small>{t("The plugin could save both sides of the call, including private details.", "Le module pourrait conserver vos propos et les réponses, y compris des renseignements privés.")}</small></span></label>}
          </fieldset>
        </>}
      {error && <p>{t("Try the recorded demo without a microphone or credits.", "Essayez la démo enregistrée, sans micro ni crédits.")}</p>}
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
      }}><MicIcon/>{t("Start live call", "Démarrer l’appel")}</button> :
        error && <button type="button" className="cp-primary" onClick={demo}>{t("Recorded demo", "Démo enregistrée")}</button>}
    </footer>
  </Modal>
}

function Timer({ call }: { call: Call }) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    const tick = window.setInterval(() => setElapsed(Math.floor((Date.now() - call.started) / 1000)), 1000)
    return () => window.clearInterval(tick)
  }, [call.started])
  return <span role="timer">{clock(elapsed)}<span className="cp-full"> / {clock(call.seconds)}</span></span>
}

function Dock({ call, plugin, t, orb }: {
  call: Call; plugin?: string; t: Translate; orb: React.RefObject<HTMLSpanElement | null>
}) {
  const { phase, controls, question, task, muted } = call
  const [compact, minimize] = useState(() => !!document.querySelector(".tour-card, .tour-pick"))
  const [transcript, show] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const status = {
    connecting: t("Connecting…", "Connexion…"), ready: t("Connected", "En ligne"),
    listening: t("Listening", "À l’écoute"), thinking: t("Thinking…", "Réflexion…"),
    speaking: t("Speaking", "En train de parler"), interrupted: t("Interrupted", "Réponse interrompue"),
  }[phase]
  const mute = muted ? t("Unmute", "Réactiver le micro") : t("Mute", "Couper le micro")
  const hang = t("Hang up", "Raccrocher")
  const expand = compact ? t("Expand call", "Agrandir l’appel") : t("Minimize call", "Réduire l’appel")
  const label = t("Transcript", "Transcription")
  useEffect(() => {
    toggle.current?.focus({ preventScroll: true })
    const tour = document.querySelector(".ob-tour")
    if (!tour) return
    const observer = new MutationObserver(() => {
      if (tour.querySelector(".tour-card, .tour-pick")) minimize(true)
    })
    observer.observe(tour, { childList: true })
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight
  }, [transcript, compact, call.lines])
  return <>
    <section className="cp-dock" aria-label={t("Live call", "Appel en direct")} data-compact={compact}>
      <button type="button" className="cp-toggle" aria-label={expand} aria-expanded={!compact} title={expand}
        ref={toggle} onClick={() => minimize(!compact)}>
        <span ref={orb} className="cp-orb"><AgentOrb size={44} state={phase === "thinking" || phase === "connecting" ? "thinking" : phase === "speaking" ? "working" : "idle"}/></span>
        <Timer call={call}/><ChevronDownIcon/>
      </button>
      <strong role="status">{muted ? t("Mic off", "Micro coupé") : status}</strong>
      {!compact && <>
        {plugin && <small>{call.share ? t("Sharing transcript with", "Transcription partagée avec") : t("Plugin:", "Module :")} <bdi>{plugin}</bdi></small>}
        {task && <div className="cp-task" role="status">{t("Task", "Tâche")} · {task.status}{task.text && <p dir="auto">{task.text}</p>}</div>}
        {transcript && <div role="log" aria-label={label} tabIndex={0} ref={log} onScroll={e => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}>
          {call.lines.length ? call.lines.map(({ role, text }, i) => <p key={i}>
            <strong>{role === "user" ? t("You", "Vous") : "Assistant"}</strong> <bdi>{text}</bdi>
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
    {question && <Modal t={t} title={t("Allow this action?", "Autoriser cette action ?")} close={() => question.answer(false)}>
      <div className="cp-content"><strong>{question.name}</strong><p dir="auto">{question.description}</p></div>
      <footer><button type="button" onClick={controls.stop}>{hang}</button>
        <button type="button" onClick={() => question.answer(false)}>{t("Deny", "Refuser")}</button>
        <button type="button" className="cp-primary" onClick={e => { if (e.isTrusted) question.answer(true) }}>{t("Allow once", "Autoriser une fois")}</button>
      </footer>
    </Modal>}
  </>
}

function CompanionHost({ account, fr, thread }: Props) {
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
    {view && (view.call ? <Dock key={view.request.id} call={view.call} plugin={view.request.detail.pluginId} t={t} orb={orb}/> :
      <Consent key={view.request.id} view={view} t={t} close={dismiss} launcher={launcher} save={save}/>)}
  </div>, document.body)
}

export function Companion(props: Props) {
  return <CompanionHost key={props.account} {...props}/>
}
