import { type RefObject, useCallback, useEffect, useRef, useState } from "react"
import { api, type Me } from "./api"
import { offerAfterSetup } from "./tour-setup"
import { dirtyForms } from "./dirty-form"
import {
  ArrowBackIcon,
  MusicNoteIcon,
  VolumeOffIcon,
  VolumeUpIcon,
} from "./icons"
import { LayaScene } from "./LayaScene"
import { OpenBotMark } from "./OpenBotMark"
import { guideName, profileFields, type ProfileAnswers } from "../../../packages/ai/src/guide-names"
import { RememberProfile, SetupProfile, suggestions } from "./SetupProfile"
import {
  type Model,
  SetupHelp,
  SetupQuestions,
  type VoiceMode,
} from "./SetupQuestions"
import { AmbientBed } from "./setup-ambient"
import { CueLine, guides, line, Narration, type Narrator, playLine } from "./narration"
import {
  SETUP_STAGES,
  type SetupLang,
  type SetupStage,
  STAGE_LABELS,
  WELCOME_LINES,
  welcomeAudioPath,
  welcomeCaption,
} from "./setup-wizard"
import "./setup.css"

const delay = (ms: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, ms))

export function SetupWizard({
  me,
  onExit,
  traveler,
  landingSize = 0,
}: {
  me: Me
  onExit: (next: Me, chat: boolean, destination?: string) => void
  traveler?: RefObject<HTMLDivElement | null>
  landingSize?: number
}) {
  const [lang, setLang] = useState<SetupLang>(
    me.setup?.assistant?.lang ?? (me.language === "en" ? "en" : "fr"),
  )
  const fr = lang === "fr"
  const storageKey = `setup-guide:${me.id}`
  const [narrator, select] = useState<Narrator>(() => {
    if (me.setup?.assistant) return me.setup.assistant
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) || "null")
      if (guides.includes(value?.guide) && ["female", "male"].includes(value.variant)) return value
    } catch { /* Storage is optional. */ }
    return {guide:"Laya",variant:"female"}
  })
  function pick(value: Narrator) {
    select(value)
    try { localStorage.setItem(storageKey, JSON.stringify(value)) } catch { /* session only */ }
  }
  const {guide, variant} = narrator
  const greeting = line(narrator, lang, "welcome")
  const [legacy, setLegacy] = useState(false)
  const takeTour = useRef(false)
  const t = (f: string, e: string) => (fr ? f : e)
  const admin = me.role === "admin"
  const stages = SETUP_STAGES.filter(s => admin || (s !== "language" && s !== "mode"))
  const steps = stages.slice(1,-1)
  const [skipped, setSkipped] = useState(() => (me.setup?.skipped ?? []).filter(s => steps.some(step => step === s)))
  const [stage, setStage] = useState<SetupStage>("welcome")
  const [intro, setIntro] = useState<"ready" | "language" | "voices" | "playing" | "blocked" | "name">(
    "ready",
  )
  const [caption, setCaption] = useState("")
  const [name, setName] = useState("")
  const [question, setQuestion] = useState(0)
  const [answers, setAnswers] = useState<ProfileAnswers>({})
  const [saved, setSaved] = useState("")
  const profile = { ...answers, name: name.trim() }
  const [destination, setDestination] = useState("")
  const tools = suggestions(answers, fr)
  const selected = tools.find(tool => tool.path === destination)
  const [voice, setVoice] = useState<VoiceMode>(me.setup?.voiceMode ?? "off")
  const [music, setMusic] = useState(true)
  const [spoken, setSpoken] = useState(true)
  const [talking, setTalking] = useState(false)
  const [listening, setListening] = useState(false)
  const [thinking, setThinking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [error, setError] = useState("")
  const [voiceError, setVoiceError] = useState(false)
  const [model, setModel] = useState<Model | null>(() =>
    me.model?.providerID && me.model.modelID && !skipped.includes("chat")
      ? { providerID: me.model.providerID, modelID: me.model.modelID }
      : null,
  )
  const sound = useRef<AmbientBed | null>(null)
  const speechEnabled = useRef(spoken)
  speechEnabled.current = spoken
  const copy = useRef<HTMLDivElement>(null)
  const locked = useRef(false)
  const step = stages.indexOf(stage)
  const welcome = stage === "welcome",
    finale = stage === "finale"
  const resume = stages.slice(1).find((s) =>
    me.setup?.required ? s === me.setup.step : skipped.includes(s),
  )
  const [visited, setVisited] = useState(resume ? stages.indexOf(resume) : 0)
  const [resumable, setResumable] = useState(Boolean(resume))
  const canChat = !!model && !skipped.includes("chat")
  const say = useCallback(
    (text: string, mode: VoiceMode) => {
      if (speechEnabled.current)
        void sound.current?.say(text, mode, lang, () => setVoiceError(true))
    },
    [lang],
  )

  useEffect(() => {
    const bed = new AmbientBed(setTalking)
    sound.current = bed
    const unlock = () => bed.start()
    unlock()
    const events = ["pointerdown", "keydown", "touchend"]
    for (const type of events) window.addEventListener(type, unlock, true)
    return () => {
      for (const type of events) window.removeEventListener(type, unlock, true)
      sound.current = null
      bed.dispose()
    }
  }, [])

  function start() {
    if (intro === "playing") return
    sound.current?.stopVoice()
    setVoiceError(false)
    setLegacy(false)
    if (!spoken) {
      setIntro("blocked")
      return
    }
    setIntro("playing")
    setCaption(greeting.caption)
    if (!sound.current) return setIntro("blocked")
    playLine(sound.current, greeting, setCaption,
      () => setIntro("name"),
      () => {
        if (guide !== "Laya" || variant !== "female") return setIntro("blocked")
        setLegacy(true)
        setCaption(welcomeCaption(lang, 0))
        sound.current?.play(new Audio(welcomeAudioPath(lang)), () => setIntro("name"),
          () => setIntro("blocked"), time => setCaption(welcomeCaption(lang,time)))
      },
    )
  }

  function preview(v: Narrator["variant"]) {
    const choice = { guide, variant: v }
    pick(choice)
    const sample = line(choice, lang, "preview")
    sound.current?.stopVoice()
    setVoiceError(false)
    setCaption(sample.caption)
    if (spoken && sound.current) playLine(sound.current, sample, setCaption, () => {}, () => setVoiceError(true))
  }

  function skipIntro() {
    sound.current?.stopVoice()
    setIntro("name")
  }

  function toggleVoice() {
    if (spoken) {
      sound.current?.stopVoice()
      if (intro === "playing") setIntro("blocked")
    }
    setSpoken(!spoken)
    setVoiceError(false)
  }

  async function move(
    to: SetupStage,
    action: "next" | "skip" | "visit" | "exit" = "visit",
    openTool = false,
  ) {
    if (locked.current || thinking || listening) return
    if (
      dirtyForms.hasDirty() &&
      !window.confirm(
        t(
          "Quitter sans enregistrer les modifications ?",
          "Leave without saving your changes?",
        ),
      )
    )
      return
    locked.current = true
    setBusy(true)
    setError("")
    setVoiceError(false)
    const nextSkips =
      action === "skip"
        ? [...new Set([...skipped, stage])]
        : action === "next"
          ? skipped.filter((s) => s !== stage)
          : skipped
    const exit = action === "exit"
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches
    try {
      const progress = await api<NonNullable<Me["setup"]>>("/api/setup/state", {
        method: "PUT",
        body: JSON.stringify({
          step: to,
          assistant: {guide, variant, lang},
          voiceMode: voice,
          skipped: nextSkips,
          ...(exit ? { completed: true } : {}),
        }),
        signal: AbortSignal.timeout(10000),
      })
      if (!sound.current) return
      sound.current.stopVoice()
      if (exit) {
        setLeaving(true)
        sound.current.setMuted(true)
        const profile = api<Me>("/api/me", {
          signal: AbortSignal.timeout(4000),
        }).catch(() => ({
          ...me,
          setup: { ...progress, required: false },
        }))
        await delay(reduced ? 0 : 980)
        const next = await profile
        if (sound.current) {
          offerAfterSetup(me.id, takeTour.current)
          onExit(next, canChat && !takeTour.current && !openTool, openTool ? selected?.path : undefined)
        }
        return
      }
      if (!reduced)
        await copy.current?.animate?.(
          [
            { opacity: 1 },
            { opacity: 0, transform: "translateY(-10px)", filter: "blur(4px)" },
          ],
          { duration: 190, easing: "ease-in", fill: "forwards" },
        ).finished
      if (action === "skip" && stage === "chat") {
        setModel(null)
      }
      setSkipped(nextSkips)
      setResumable(false)
      setVisited(Math.max(visited, stages.indexOf(to)))
      if (to === "profile") setQuestion(stage === "chat" && !skipped.includes("profile") ? profileFields.length : 0)
      if (stage === "personalize" && action === "skip") setDestination("")
      if (stage === "profile" && action === "skip") setAnswers({})
      setStage(to)
      setIntro(to === "welcome" ? "name" : "ready")
    } catch {
      setError(
        t(
          "Progression non enregistrée. Réessaie.",
          "Progress wasn’t saved. Please try again.",
        ),
      )
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  const next = () => void move(stages[step + 1]!, "next")
  function advanceQuestion() {
    if (question < profileFields.length) setQuestion(question + 1)
    else next()
  }
  function back() {
    if (welcome) {
      sound.current?.stopVoice()
      setCaption("")
      setVoiceError(false)
      setIntro(intro === "language" ? "ready" : intro === "voices" ? "language" : "voices")
    } else if (stage === "profile" && question) setQuestion(question - 1)
    else void move(stages[step - 1]!)
  }
  function skip() {
    if (stage === "profile" && question) {
      const updated = {...answers}
      delete updated[profileFields[question - 1]!]
      setAnswers(updated)
      advanceQuestion()
    } else void move(stages[step + 1]!, "skip")
  }
  const mood = listening
    ? "listening"
    : thinking
      ? "thinking"
      : talking
        ? "speaking"
        : finale
          ? "success"
          : "idle"
  const inactive = busy || thinking || listening
  const introLine = intro === "playing" ? caption : legacy ? WELCOME_LINES[lang] : greeting.caption
  return (
    <div
      className={`laya-stage${leaving ? " leaving" : ""}`}
      data-stage={stage}
      data-mood={mood}
      data-arrival={(landingSize > 0 && welcome && intro === "ready") || undefined}
      lang={lang}
    >
      <header className="laya-bar">
        <div className="laya-brand">
          <OpenBotMark size={28} />
          open-bot
        </div>
        <div className="laya-tools">
          {welcome && intro === "ready" && (
            <button
              type="button"
              className="ly-link"
              onClick={() => setLang(fr ? "en" : "fr")}
            >
              {fr ? "EN" : "FR"}
            </button>
          )}
          <button
            type="button"
            className="ly-icon"
            aria-label={t("Musique", "Music")}
            aria-pressed={music}
            title={t("Musique", "Music")}
            onClick={() => {
              sound.current?.setMuted(music)
              setMusic(!music)
            }}
          >
            <MusicNoteIcon />
          </button>
          <button
            type="button"
            className="ly-icon"
            aria-label={t("Voix", "Voice")}
            aria-pressed={spoken}
            title={t("Voix", "Voice")}
            onClick={toggleVoice}
          >
            {spoken ? <VolumeUpIcon /> : <VolumeOffIcon />}
          </button>
        </div>
      </header>
      <div className="laya-scroll">
        <div className="laya-flow">
          <LayaScene
            traveler={traveler}
            landingSize={landingSize}
            sound={sound}
            mood={mood}
            central={welcome || finale}
            leaving={leaving}
            awake={!welcome || intro !== "ready"}
          />
          <Narration.Provider value={{...narrator, lang, enabled:spoken, sound}}>
          <div key={`${stage}:${intro}:${question}`} className="laya-copy" ref={copy}>
            {!welcome && !finale && (
              <div className="ly-eyebrow">
                {step} / {steps.length} · {STAGE_LABELS[stage][lang]}
              </div>
            )}
            {welcome && intro === "ready" && (
              <>
                <h1>{t("Quelle expérience ?", "Choose your experience")}</h1>
                <p className="ly-sub">
                  {t(
                    "Pour profiter pleinement de l’accueil, activez le son ou mettez vos écouteurs.",
                    "For the best experience, turn on your sound or use headphones.",
                  )}
                </p>
                <div className="ly-row" role="group" aria-label={t("Expérience", "Experience")}>
                  {guides.map(g =>
                    <button key={g} type="button" className="ly-choice" data-guide={g} disabled={inactive} aria-pressed={guide===g} onClick={()=>{pick({guide:g,variant});setIntro("language")}}>
                      {{Laya: t("Chaleureuse","Warm"), Ero: t("Professionnelle","Professional"), Yuri: t("Créative","Creative"), Donny: t("Drôle","Funny")}[g]}
                    </button>)}
                </div>
                  {resumable && resume && (
                    <button
                      className="ly-primary"
                      type="button"
                      disabled={inactive}
                      onClick={() => void move(resume)}
                    >
                      {t("Reprendre", "Resume")} · {STAGE_LABELS[resume][lang]}
                    </button>
                  )}
              </>
            )}
            {welcome && intro === "language" && <>
              <h1>{t("Dans quelle langue ?", "Choose your language")}</h1>
              <div className="ly-row">
                {(["fr","en"] as const).map(l => <button type="button" className="ly-choice" key={l} lang={l}
                  onClick={()=>{setLang(l);setIntro("voices")}}>{l === "fr" ? "Français" : "English"}</button>)}
              </div>
            </>}
            {welcome && intro === "voices" && (
              <>
                <h1>{t("Quelle voix ?", "Choose a voice")}</h1>
                <p className="ly-sub">{t("Ce choix détermine la voix et la personnalité de l’assistant au quotidien.", "Your choice will become your everyday assistant.")}</p>
                <div className="ly-row" role="group" aria-label={t("Voix du guide", "Guide voice")}>
                  {(["female","male"] as const).map(v => <button key={v} data-variant={v} type="button" className="ly-choice" aria-pressed={variant===v} onClick={()=>preview(v)}>
                    {spoken && <VolumeUpIcon width={16} />} {guideName(guide,v)} · {v==="female" ? t("Voix féminine","Female voice") : t("Voix masculine","Male voice")}
                  </button>)}
                </div>
                {caption && <p className="ly-note" aria-live="polite">{caption}</p>}
                <button type="button" className="ly-primary" onClick={start} disabled={inactive}>
                  {t("Commencer avec", "Begin with")} {guideName(guide,variant)} →
                </button>
              </>
            )}
            {welcome && (intro === "playing" || intro === "blocked") && (
              <>
                <div aria-live="polite" className="ly-caption">
                  <h1 key={introLine}>{introLine}</h1>
                </div>
                {intro === "blocked" && spoken && (
                  <button type="button" className="ly-choice" onClick={start}>
                    {t(`Réécouter ${guideName(guide, variant)}`, "Play welcome again")}
                  </button>
                )}
                <button type="button" className="ly-link" onClick={skipIntro}>
                  {intro === "playing" ? t("Passer l’introduction", "Skip introduction") : t("Continuer", "Continue")}
                </button>
              </>
            )}
            {welcome && intro === "name" && (
              <>
                <CueLine cue="name" />
                <h1>
                  {t("Comment puis-je ", "And what should I ")}
                  <em>{t(guide === "Ero" ? "vous appeler ?" : "t’appeler ?", "call you?")}</em>
                </h1>
                <form
                  className="ly-row"
                  onSubmit={(e) => {
                    e.preventDefault()
                    setName(name.trim())
                    next()
                  }}
                >
                  <input
                    className="ly-field"
                    aria-label={t("Prénom ou surnom", "First name or nickname")}
                    maxLength={42}
                    placeholder={t(
                      "Prénom ou surnom (facultatif)",
                      "First name or nickname (optional)",
                    )}
                    value={name}
                    onChange={(e) => setName(e.currentTarget.value)}
                  />
                  <button type="submit" className="ly-primary" disabled={busy}>
                    {t("Continuer", "Continue")} →
                  </button>
                </form>
                <p className="ly-sub">
                  {t(
                    "Ce nom sera utilisé dans le message de test, le cas échéant.",
                    "If you give me a name, I’ll use it in my test message.",
                  )}
                </p>
              </>
            )}
            {stage === "profile" && <SetupProfile index={question} answers={answers} change={setAnswers} advance={advanceQuestion} disabled={inactive} />}
            {stage === "personalize" && <>
              <h1>{t("Par où commencer ?", "Where would you like to start?")}</h1>
              <CueLine cue="personalize" />
              <div className="ly-row">{tools.map(tool => <button key={tool.path} type="button" className="ly-choice" disabled={inactive}
                aria-pressed={destination===tool.path} onClick={()=>setDestination(destination===tool.path ? "" : tool.path)}>{tool.label}</button>)}</div>
              <p className="ly-sub">{selected?.hint ?? t("Choisir un raccourci pour la fin de la configuration.", "Pick a shortcut to open after setup.")}</p>
              <button className="ly-primary" type="button" disabled={inactive} onClick={next}>{t("Continuer","Continue")} →</button>
            </>}
            {!welcome && !finale && stage !== "profile" && stage !== "personalize" && (
              <SetupQuestions
                admin={admin}
                memory={stage === "viking" && <RememberProfile answers={profile} saved={saved===JSON.stringify(profile)} onSaved={()=>setSaved(JSON.stringify(profile))} disabled={inactive} setBusy={setBusy} />}
                {...{
                  stage,
                  lang,
                  name,
                  model,
                  voice,
                  canChat,
                  next,
                  say,
                  setThinking,
                  thinking,
                }}
                disabled={inactive}
                setVoice={(mode) => {
                  sound.current?.stopVoice()
                  setVoice(mode)
                  if (mode === "off") setSpoken(false)
                  else setSpoken(true)
                }}
                connected={(selected) => {
                  setModel(selected)
                  sound.current?.chime()
                }}
              />
            )}
            {step > stages.indexOf("chat") && !finale && canChat && (
              <SetupHelp
                {...{
                  lang,
                  stage,
                  voice,
                  sound,
                  setThinking,
                  setListening,
                  thinking,
                  listening,
                  model,
                  say,
                }}
              />
            )}
            {finale && (
              <>
                <h1>
                  {canChat
                    ? t("Nous sommes ", "We’re ")
                    : t("À bientôt", "See you soon")}
                  <em>
                    {canChat ? t("prêts", "ready") : ""}
                    {name ? `, ${name}` : ""}.
                  </em>
                </h1>
                <CueLine cue={canChat ? "finale" : "finale-offline"} next={canChat ? "tour" : undefined} />
                {selected && <button type="button" className="ly-choice" disabled={busy} onClick={()=>{takeTour.current=false;void move("finale","exit",true)}}>{t("Ouvrir", "Open")} · {selected.label} →</button>}
                {skipped.length > 0 && (
                  <p className="ly-note">
                    {t("Pour plus tard : ", "For later: ")}
                    {skipped
                      .map((s) => STAGE_LABELS[s as SetupStage]?.[lang])
                      .join(" · ")}
                  </p>
                )}
                <button type="button" className="ly-primary" disabled={busy} onClick={()=>{takeTour.current=true;void move('finale','exit')}}>
                  {t('Faire la visite guidée','Take a guided tour')} →
                </button>
                <button
                  type="button"
                  className="ly-primary"
                  disabled={busy}
                  onClick={() => {takeTour.current=false;void move("finale", "exit")}}
                >
                  {canChat
                    ? t("Ouvrir la conversation", "Start chatting")
                    : t("Découvrir open-bot", "Explore open-bot")}{" "}
                  →
                </button>
              </>
            )}
            {error && (
              <p role="alert" className="ly-error">
                {error}
              </p>
            )}
            {voiceError && (
              <output className="ly-note">
                {t(
                  "Lecture audio indisponible. Le texte reste affiché.",
                  "Voice playback unavailable. You can still read the reply.",
                )}
              </output>
            )}
          </div>
          </Narration.Provider>
        </div>
      </div>
      <footer className="laya-foot">
        {(!welcome || intro !== "ready") && (
          <button
            type="button"
            className="ly-link"
            disabled={inactive}
            onClick={back}
          >
            <ArrowBackIcon width={16} />
            {t("Retour", "Back")}
          </button>
        )}
        <nav aria-label={t("Progression", "Progress")} className="ly-steps">
          {steps.map((s) => (
            <button
              key={s}
              type="button"
              aria-label={STAGE_LABELS[s][lang]}
              title={STAGE_LABELS[s][lang]}
              aria-current={s === stage ? "step" : undefined}
              data-skipped={skipped.includes(s)}
              disabled={
                welcome || inactive || stages.indexOf(s) > visited || stage === s
              }
              onClick={() => void move(s)}
            />
          ))}
        </nav>
        {!welcome && !finale && (
          <button
            className="ly-link"
            type="button"
            disabled={inactive}
            onClick={skip}
          >
            {stage === "profile" ? t("Passer", "Skip") : t("Plus tard", "Later")}
          </button>
        )}
      </footer>
    </div>
  )
}
