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
import { guideName } from "../../../packages/ai/src/guide-names"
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
  stageAt,
  stageIndex,
  WELCOME_LINES,
  welcomeAudioPath,
  welcomeCaption,
} from "./setup-wizard"
import "./setup.css"

const steps = SETUP_STAGES.slice(1, -1)
const delay = (ms: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, ms))

export function SetupWizard({
  me,
  onExit,
  traveler,
  landingSize = 0,
}: {
  me: Me
  onExit: (next: Me, chat: boolean) => void
  traveler?: RefObject<HTMLDivElement | null>
  landingSize?: number
}) {
  const [lang, setLang] = useState<SetupLang>(
    me.language === "en" ? "en" : "fr",
  )
  const fr = lang === "fr"
  const storageKey = `setup-guide:${me.id}`
  const [narrator, select] = useState<Narrator>(() => {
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
  const [skipped, setSkipped] = useState(me.setup?.skipped ?? [])
  const [stage, setStage] = useState<SetupStage>("welcome")
  const [intro, setIntro] = useState<"ready" | "playing" | "blocked" | "name">(
    "ready",
  )
  const [caption, setCaption] = useState("")
  const [name, setName] = useState("")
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
  const step = stageIndex(stage)
  const welcome = stage === "welcome",
    finale = stage === "finale"
  const resume = steps.find((s) =>
    me.setup?.required ? s === me.setup.step : skipped.includes(s),
  )
  const [visited, setVisited] = useState(resume ? stageIndex(resume) : 0)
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
    if (!spoken) {
      setIntro("name")
      return
    }
    setIntro("playing")
    setLegacy(false)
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
          language: lang,
          setup: { ...progress, required: false },
        }))
        await delay(reduced ? 0 : 980)
        const next = await profile
        if (sound.current) {
          offerAfterSetup(me.id, takeTour.current)
          onExit(next, canChat && !takeTour.current)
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
      setVisited(Math.max(visited, stageIndex(to)))
      setStage(to)
      setIntro("ready")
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
  const next = () => void move(stageAt(step + 1), "next")
  const back = () => void move(stageAt(step - 1))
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
          <img src="/logo-mark.png" alt="" width="28" height="28" />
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
          <div key={`${stage}:${intro}`} className="laya-copy" ref={copy}>
            {!welcome && !finale && (
              <div className="ly-eyebrow">
                {step} / {steps.length} · {STAGE_LABELS[stage][lang]}
              </div>
            )}
            {welcome && intro === "ready" && (
              <>
                <h1>{t("Choisis ton guide", "Choose your guide")}</h1>
                <div className="ly-row" role="group" aria-label={t("Expérience", "Experience")}>
                  {guides.map(g =>
                    <button key={g} type="button" className="ly-choice" aria-pressed={guide===g} onClick={()=>pick({...narrator,guide:g})}>
                      {guideName(g, variant)} · {{Laya: t("Intime","Intimate"), Ero: t("Pro","Professional"), Yuri: t("Créativité","Creative"), Donny: t("Humour","Funny")}[g]}
                    </button>)}
                </div>
                <div className="ly-row" role="group" aria-label={t("Voix du guide", "Guide voice")}>
                  {(["female","male"] as const).map(v => <button key={v} type="button" className="ly-choice" aria-pressed={variant===v} onClick={()=>pick({...narrator,variant:v})}>
                    {v==="female" ? t("Voix féminine","Female voice") : t("Voix masculine","Male voice")}
                  </button>)}
                </div>
                {resumable && <CueLine cue="resume" />}
                <div className="ly-row">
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
                  <button
                    type="button"
                    className={resumable ? "ly-choice" : "ly-primary"}
                    onClick={start}
                    disabled={inactive}
                  >
                    {resumable
                      ? t("Revoir l’introduction", "Replay introduction")
                      : t("Commencer", "Begin")}{" "}
                    <span aria-hidden="true">→</span>
                  </button>
                </div>
                <button type="button" className="ly-link" onClick={skipIntro}>
                  {t("Passer l’introduction", "Skip introduction")}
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
                  {t("Passer l’introduction", "Skip introduction")}
                </button>
              </>
            )}
            {welcome && intro === "name" && (
              <>
                <CueLine cue="name" />
                <h1>
                  {t("Et toi, comment puis-je ", "And what should I ")}
                  <em>{t("t’appeler ?", "call you?")}</em>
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
                    "Si tu me donnes un nom, je l’utiliserai dans mon message de test.",
                    "If you give me a name, I’ll use it in my test message.",
                  )}
                </p>
              </>
            )}
            {!welcome && !finale && (
              <SetupQuestions
                {...{
                  stage,
                  lang,
                  name,
                  model,
                  voice,
                  canChat,
                  next,
                  say,
                  setLang,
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
            {step > 1 && !finale && canChat && (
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
        {!welcome && (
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
                welcome || inactive || stageIndex(s) > visited || stage === s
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
            onClick={() => void move(stageAt(step + 1), "skip")}
          >
            {t("Plus tard", "Later")}
          </button>
        )}
      </footer>
    </div>
  )
}
