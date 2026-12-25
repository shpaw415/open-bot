import { coordinatedCapture } from "./dashboard-microphone"
import { DefaultTheme, ThemeProvider } from "@shpaw415/mui-lite/theme"
import {
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react"
import { guideName, guideVoices } from "../../../packages/ai/src/guide-names"
import { api, saveTeamAdminConfig, type TeamMode, waitForDesktop } from "./api"
import { dirtyForms } from "./dirty-form"
import { ImageProvider } from "./ImageProvider"
import { MicIcon, SendIcon, StopIcon } from "./icons"
import { KeyVault } from "./KeyVault"
import { ManagedAI } from "./ManagedAI"
import { Model3dProvider } from "./Model3dProvider"
import { CueLine, type Guide, Narration } from "./narration"
import { Providers } from "./Providers"
import type { AmbientBed } from "./setup-ambient"
import type { SetupLang, SetupStage } from "./setup-wizard"
import { resetTeamModeCache, useTeamMode } from "./team"
import { VideoProvider } from "./VideoProvider"
import { VikingModels } from "./VikingModels"
import { VoiceProvider } from "./VoiceProvider"
import { WebSearchProvider } from "./WebSearchProvider"

export type Model = { providerID: string; modelID: string }
export type VoiceMode = "laya" | "browser" | "off"
type Shared = {
  stage: SetupStage
  lang: SetupLang
  voice: VoiceMode
  model: Model | null
  thinking: boolean
  setThinking: (value: boolean) => void
  say: (text: string, mode: VoiceMode) => void
}
type Props = Shared & {
  canChat: boolean
  name: string
  disabled: boolean
  next: () => void
  admin: boolean
  memory: ReactNode
  setVoice: (v: VoiceMode) => void
  connected: (m: Model, answer: string) => void
}
const theme = { ...DefaultTheme, theme: "dark" } as typeof DefaultTheme
function Sheet({ children }: { children: ReactNode }) {
  return (
    <div className="ly-sheet">
      <ThemeProvider theme={theme} WrapperElement="div">
        {children}
      </ThemeProvider>
    </div>
  )
}

async function ask(
  text: string,
  step: SetupStage,
  model: Model | null,
  lang: SetupLang,
  guide: Guide,
  variant: "female" | "male",
) {
  const reply = await api<{ text: string }>("/api/setup/laya", {
    method: "POST",
    body: JSON.stringify({ text, step, model: model ?? undefined, lang, guide, variant }),
    signal: AbortSignal.timeout(85000),
  })
  if (!reply.text?.trim()) throw new Error("No answer")
  return reply.text
}

function Connect({
  name,
  lang,
  model,
  disabled,
  thinking,
  setThinking,
  connected,
  next,
}: Props) {
  const t = (f: string, e: string) => (lang === "fr" ? f : e)
  const [view, setView] = useState<
    "start" | "guide" | "managed" | "accounts" | "check" | "done"
  >("start")
  const [choice, choose] = useState(model)
  const {guide, variant} = useContext(Narration)
  const [saveFailed, setSaveFailed] = useState(false)
  const [error, setError] = useState("")
  const [ready, setReady] = useState(false)
  const [answer, setAnswer] = useState("")
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the retry button explicitly requests another start
  useEffect(() => {
    if (view !== "accounts") return
    let live = true
    setReady(false)
    setError("")
    void api("/api/desktop/start", { method: "POST" })
      .then(() => waitForDesktop())
      .then(() => {
        if (live) setReady(true)
      })
      .catch(() => {
        if (live)
          setError(
            lang === "fr"
              ? "Le bureau n’a pas démarré."
              : "Desktop startup failed.",
          )
      })
    return () => {
      live = false
    }
  }, [lang, view, attempt])
  async function test(selected = choice) {
    if (!selected || disabled) return
    const choice = selected
    setThinking(true)
    setError("")
    let answered = false
    try {
      if (choice.providerID === "open-bot-ai") {
        await api("/api/desktop/start", { method: "POST" })
        await waitForDesktop()
      }
      const { models } = await api<{ models: Model[] }>("/api/models", {
        signal: AbortSignal.timeout(45000),
      })
      if (
        !models.some(
          (m) =>
            m.providerID === choice.providerID && m.modelID === choice.modelID,
        )
      )
        throw new Error("Unavailable")
      const reply = choice.providerID === "open-bot-ai"
        ? t("Open-bot AI est prêt pour le clavardage.", "Open-bot AI is ready for chat.")
        : await ask(
        `Introduce yourself as ${guideName(guide, variant)} in one sentence, welcome me${name ? ` by my nickname ${JSON.stringify(name)}` : ""} and invite me to choose a voice.`,
        "chat",
        choice,
        lang,
        guide,
        variant,
      )
      answered = choice.providerID !== "open-bot-ai"
      await api("/api/model", { method: "PUT", body: JSON.stringify(choice) })
      connected(choice, reply)
      setAnswer(reply)
      setView("done")
    } catch {
      setSaveFailed(answered)
      setError(
        choice.providerID === "open-bot-ai"
          ? t("Compte associé. Impossible de terminer la configuration. Réessayez ici.", "Account paired. Setup couldn’t finish. Try again here.")
          : answered
          ? t(
              "Réponse reçue, mais le choix du modèle n’a pas été confirmé.",
              "The model answered, but saving your selection wasn’t confirmed.",
            )
          : t(
              "Pas de réponse confirmée. Vérifie la connexion et le quota de ce service ou choisis un autre modèle.",
              "No confirmed reply. Check the account and usage limits or try another model.",
            ),
      )
    } finally {
      setThinking(false)
    }
  }
  const accounts = () => {
    setError("")
    setView("accounts")
  }
  return (
    <div key={view} className="ly-reveal">
      {view === "guide" && <CueLine cue="guide" />}
      {view === "accounts" && !error && <CueLine cue={ready ? "manual" : "preparing"} delay={ready ? 0 : 2500} />}
      {view === "check" && choice?.providerID !== "open-bot-ai" && !thinking && <CueLine cue={error ? saveFailed ? "save-retry" : "test-retry" : "test"} />}
      {view === "done" && <CueLine cue="connected" />}
      {view === "start" && (
        <>
          <h1>
            {name ? `${name}, ` : ""}
            {name
              ? t("comment veux-tu ", "how would you like to ")
              : t("Comment veux-tu ", "How would you like to ")}
            <em>{t("configurer ton IA ?", "set up your AI?")}</em>
          </h1>
          <CueLine cue="choice" />
          <div className="ly-row">
            <button type="button" className="ly-choice" onClick={accounts}>
              {t("Configurer chaque fournisseur moi-même", "Set up each provider myself")}
            </button>
            <button type="button" className="ly-choice" onClick={() => setView("managed")}>
              Open-bot AI · {t("Tout-en-un", "All-in-one")}
            </button>
            <button
              type="button"
              className="ly-link"
              onClick={() => setView("guide")}
            >
              {t("Aide-moi à choisir", "Help me choose")}
            </button>
          </div>
          {choice && (
            <button
              type="button"
              className="ly-link"
              onClick={() => setView("check")}
            >
              {t("Tester mon modèle actuel", "Test my current model")} ·{" "}
              {choice.modelID}
            </button>
          )}
          <p className="ly-note">
            {t(
              "Sans modèle, tu pourras continuer, mais je ne pourrai pas répondre à tes questions.",
              "You can continue without a model, but I won’t be able to answer questions.",
            )}
          </p>
        </>
      )}
      {view === "managed" && <>
        <h1>{t("Connecter ", "Connect ")}<em>Open-bot AI</em></h1>
        <Sheet>
          <ManagedAI fr={lang === "fr"} onAuto={() => {
            const auto = {providerID:"open-bot-ai",modelID:"obai-auto"}
            choose(auto)
            setError("")
            setView("check")
            void test(auto)
          }} />
        </Sheet>
        <button type="button" className="ly-link" onClick={() => setView("start")}>{t("Retour", "Back")}</button>
      </>}
      {view === "guide" && (
        <>
          <h1>
            {t("Pars de ce que tu ", "Start with what you ")}
            <em>{t("utilises déjà.", "already use.")}</em>
          </h1>
          <p className="ly-sub">
            {t(
              "Tu as un abonnement ChatGPT ou Claude ? Essaie la connexion par compte. Si tu as une clé API, choisis son fournisseur. Pour commencer, cherche un modèle Mini ou Flash pour des réponses rapides.",
              "Already subscribe to ChatGPT or Claude? Try account sign-in. If you have an API key, choose its provider. For a quick start, look for a Mini or Flash model.",
            )}
          </p>
          <button type="button" className="ly-primary" onClick={accounts}>
            {t("Voir mes options", "See my options")}
          </button>
        </>
      )}
      {view === "accounts" && (
        <>
          <h1>
            {t("On se ", "Let’s ")}
            <em>{t("connecte ?", "connect.")}</em>
          </h1>
          {ready ? (
            <Sheet>
              <Providers
                language={lang}
                onPick={(key) => {
                  const [providerID, ...rest] = key.split("/")
                  choose({ providerID, modelID: rest.join("/") })
                  setView("check")
                }}
              />
            </Sheet>
          ) : !error ? (
            <output className="ly-sub">
              {t("Je prépare ton bureau…", "Preparing your desktop…")}
            </output>
          ) : (
            <button
              type="button"
              className="ly-choice"
              onClick={() => setAttempt(attempt + 1)}
            >
              {t("Réessayer", "Retry")}
            </button>
          )}
          <button
            type="button"
            className="ly-link"
            onClick={() => {
              setView("start")
              setError("")
            }}
          >
            {t("Retour au choix", "Back to choices")}
          </button>
        </>
      )}
      {view === "check" && choice?.providerID === "open-bot-ai" && <>
        <h1>Open-bot AI</h1>
        {thinking ? <p role="status">{t("Configuration en cours…", "Finishing setup…")}</p> : <>
          <button type="button" className="ly-primary" disabled={disabled} onClick={() => void test()}>{t("Continuer", "Continue")}</button>
          <button type="button" className="ly-link" onClick={() => setView("managed")}>{t("Retour", "Back")}</button>
        </>}
      </>}
      {view === "check" && choice && choice.providerID !== "open-bot-ai" && (
        <>
          <h1>
            {t("Un premier ", "A first ")}
            <em>{t("bonjour ?", "hello?")}</em>
          </h1>
          <p className="ly-sub">
            {choice.providerID} · {choice.modelID}
          </p>
          <p className="ly-note">
            {t(
              "J’enverrai un message de test à ce modèle. Ton forfait ou les tarifs du fournisseur s’appliquent. S’il répond, il deviendra ton modèle par défaut.",
              "I’ll send one test message. Your plan or provider rates apply. If it answers, it becomes your default model.",
            )}
          </p>
          <div className="ly-row">
            <button
              type="button"
              className="ly-primary"
              disabled={disabled}
              onClick={() => void test()}
            >
              {thinking
                ? t("Connexion…", "Connecting…")
                : t("Tester et utiliser", "Test and use")}
            </button>
            <button
              type="button"
              className="ly-choice"
              disabled={disabled}
              onClick={accounts}
            >
              {t("Changer de modèle", "Change model")}
            </button>
          </div>
        </>
      )}
      {view === "done" && (
        <>
          <h1>
            {t("Je suis ", "I’m ")}
            <em>{t("là.", "here.")}</em>
          </h1>
          <output className="ly-sub">{answer}</output>
          <button
            type="button"
            className="ly-primary"
            disabled={disabled}
            onClick={next}
          >
            {t("Choisir une voix", "Choose a voice")} →
          </button>
        </>
      )}
      {error && (
        <p className="ly-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

export function SetupQuestions(props: Props) {
  const { lang, stage, voice, setVoice, say, next, disabled, model, canChat } =
    props
  const t = (f: string, e: string) => (lang === "fr" ? f : e)
  const [language, pick] = useState(lang)
  const [mode, pickMode] = useState<TeamMode>()
  const policy = useTeamMode()
  const team = policy.mode
  const {guide,variant} = useContext(Narration)
  const speaker = guideName(guide,variant)
  const [open, setOpen] = useState("")
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [saving, setSaving] = useState(false)
  const [suggest, setSuggest] = useState(false)
  const locked = disabled || saving
  async function run(work: () => Promise<void>) {
    if (locked) return
    setSaving(true)
    props.setThinking(true)
    setError("")
    try {
      await work()
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("Enregistrement impossible", "Could not save"),
      )
    } finally {
      props.setThinking(false)
      setSaving(false)
    }
  }
  const proceed = (
    <button
      type="button"
      disabled={locked}
      className="ly-primary"
      onClick={next}
    >
      {t("Continuer", "Continue")} →
    </button>
  )
  const choose = (
    value: string,
    label: string,
    action: () => void,
    selected: boolean,
  ) => (
    <button
      type="button"
      className="ly-choice"
      key={value}
      disabled={locked}
      aria-pressed={selected}
      onClick={action}
    >
      {label}
    </button>
  )
  function toggle(section: string) {
    if (
      open &&
      dirtyForms.hasDirty() &&
      !window.confirm(t("Abandonner les modifications ?", "Discard changes?"))
    )
      return
    setOpen(open === section ? "" : section)
  }
  async function checkMemory() {
    const [viking, vault] = await Promise.all([
      api<{
        managed?: boolean
        indexEmbedding?: unknown
        embedModel?: string
        vlmModel?: string
        supportedVlmProviders: string[]
      }>("/api/viking"),
      api<{ entries: { slug: string; hasKey: boolean }[] }>("/api/keys"),
    ])
    if (viking.managed) {
      setSuggest(false)
      setNotice(t("Open-bot AI fournit la mémoire avec BGE-M3 et Mistral.", "Open-bot AI supplies memory through BGE-M3 and Mistral."))
      return
    }
    const compatible =
      model?.providerID === "openai" &&
      viking.supportedVlmProviders.includes("openai") &&
      vault.entries.some((e) => e.slug === "openai" && e.hasKey) &&
      !viking.indexEmbedding &&
      !viking.embedModel &&
      !viking.vlmModel
    setSuggest(!!compatible)
    setNotice(
      compatible
        ? t(
            `OpenAI · text-embedding-3-small + ${model.modelID}. La mémoire envoie du contenu à OpenAI et peut entraîner des frais.`,
            `OpenAI · text-embedding-3-small + ${model.modelID}. Memory sends content to OpenAI and may incur charges.`,
          )
        : t(
            "Choisis un modèle d’embedding pour la recherche et un modèle de langage pour la mémoire. Un abonnement au chat seul ne suffit pas.",
            "Choose an embedding model for search and a language model for memory. A chat subscription alone isn’t enough.",
          ),
    )
    if (!compatible) setOpen("memory")
  }
  async function applyMemory() {
    const result = await api<{ applied?: boolean; warning?: string }>(
      "/api/viking",
      {
        method: "PUT",
        body: JSON.stringify({
          embedProvider: "openai",
          embedModel: "text-embedding-3-small",
          embedDimension: 1536,
          baseURL: "https://api.openai.com/v1",
          vlmSource: "opencode",
          vlmProvider: "openai",
          vlmModel: model?.modelID,
        }),
      },
    )
    setSuggest(false)
    setOpen("saved")
    setNotice(
      result.warning ||
        (result.applied
          ? t("Mémoire activée.", "Memory enabled.")
          : t(
              "Enregistré. Redémarre le bureau pour appliquer.",
              "Saved. Restart the desktop to apply.",
            )),
    )
  }
  if (stage === "chat" && !props.admin && policy.unavailable) return <output className="ly-sub">{t("Vérification de la configuration…", "Checking team settings…")}</output>
  if (stage === "chat" && !props.admin && team === "team") return <>
    <h1>{t("Conversation en équipe", "Team chat")}</h1>
    <CueLine cue="shared" />
    <p className="ly-sub">{model ? `${model.providerID} · ${model.modelID}` : t("Le fournisseur est géré par l’équipe.", "Your team manages the provider.")}</p>
    {proceed}
  </>
  if (stage === "chat") return <Connect {...props} />
  return (
    <>
      {stage === "voice" && !canChat ? <CueLine cue="skip-chat" next="voice" /> : stage !== "welcome" && stage !== "finale" && <CueLine cue={
        team === "team" && (stage === "media" || stage === "viking") ? "shared" :
        stage === "viking" ? "memory" : stage === "keys" ? "vault" : stage
      } />}
      {stage === "voice" && (
        <>
          <h1>
            {t("Comment veux-tu ", "How shall we ")}
            <em>{t("me parler ?", "talk?")}</em>
          </h1>
          <p className="ly-sub">
            {t(
              "Tu peux toujours écrire, même quand la voix est activée.",
              "You can always type, even with voice on.",
            )}
          </p>
          <div className="ly-row">
            {(
              [
                ["laya", t("Service vocal", "Voice service")],
                ["browser", t("Voix du navigateur", "Browser voice")],
                ["off", t("Texte seulement", "Text only")],
              ] as const
            ).map(([id, label]) =>
              choose(id, label, () => setVoice(id), voice === id),
            )}
          </div>
          <p className="ly-note">{t(`Pour retrouver la voix de ${speaker} : xAI · ${guideVoices[speaker]}. La voix du navigateur peut différer.`, `To match ${speaker}’s voice, choose xAI · ${guideVoices[speaker]}. Browser voices may differ.`)}</p>
          {voice === "laya" && (
            <Sheet>
              <VoiceProvider suggestedVoice={guideVoices[speaker]} />
            </Sheet>
          )}
          {voice === "browser" && (
            <button
              type="button"
              className="ly-link"
              onClick={() => say(t("Je t’écoute.", "I’m listening."), voice)}
            >
              {t("Écouter un exemple", "Play a sample")}
            </button>
          )}
          <div>{proceed}</div>
        </>
      )}
      {stage === "viking" && (
        <>
          <h1>
            {t("Et si je pouvais ", "What if I could ")}
            <em>{t("me souvenir ?", "remember?")}</em>
          </h1>
          <p className="ly-sub">
            {team === "team"
              ? t(
                  "Ton équipe gère la mémoire dans Administration.",
                  "Your team manages memory in Admin.",
                )
              : t(
                  "OpenViking m’aide à retrouver tes préférences et les décisions de tes projets.",
                  "OpenViking helps me recall preferences and decisions across your projects.",
                )}
          </p>
          {team !== "team" && (
            <>
              <div className="ly-row">
                {canChat && !open && !suggest && (
                  <button
                    type="button"
                    className="ly-primary"
                    disabled={locked}
                    onClick={() => void run(checkMemory)}
                  >
                    {t("Vérifier la compatibilité", "Check compatibility")}
                  </button>
                )}
                {choose(
                  "memory",
                  t("Choisir les modèles", "Choose models"),
                  () => {
                    setSuggest(false)
                    setNotice("")
                    toggle("memory")
                  },
                  open === "memory",
                )}
              </div>
              {notice && <output className="ly-sub">{notice}</output>}
              {suggest && (
                <button
                  type="button"
                  className="ly-primary"
                  disabled={locked}
                  onClick={() => void run(applyMemory)}
                >
                  {t("Appliquer ces réglages", "Apply these settings")}
                </button>
              )}
              {open === "memory" && (
                <Sheet>
                  <VikingModels endpoint="/api/viking" isAdmin={props.admin} />
                </Sheet>
              )}
            </>
          )}
          {props.memory}
          <div>{proceed}</div>
        </>
      )}
      {stage === "language" && (
        <>
          <h1>
            {t("Quelle langue pour ", "Which language for ")}
            <em>{t("tes extensions ?", "your extensions?")}</em>
          </h1>
          <p className="ly-sub">
            {t(
              "Ce choix s’applique à toute l’instance.",
              "This setting applies to the whole instance.",
            )}
          </p>
          <div className="ly-row">
            {(["fr", "en"] as const).map((l) =>
              choose(
                l,
                l === "fr" ? "Français" : "English",
                () => pick(l),
                language === l,
              ),
            )}
          </div>
          <button
            type="button"
            disabled={locked}
            className="ly-primary"
            onClick={() =>
              void run(async () => {
                await api("/api/language", {
                  method: "PUT",
                  body: JSON.stringify({ language }),
                })
                next()
              })
            }
          >
            {t("Appliquer", "Apply")}
          </button>
        </>
      )}
      {stage === "mode" && (
        <>
          <h1>
            {t("Pour toi ou pour ", "Just you or ")}
            <em>{t("ton équipe ?", "your team?")}</em>
          </h1>
          <p className="ly-sub">
            {t(
              "Ce choix concerne tous les comptes. En équipe, les clés partagées remplacent les clés personnelles sans les effacer. Configure-les dans Administration.",
              "This affects every account. Team mode uses shared keys instead of personal keys without deleting them. Manage shared keys in Admin.",
            )}
          </p>
          <div className="ly-row">
            {(["personal", "team"] as const).map((m) =>
              choose(
                m,
                m === "team" ? t("Équipe", "Team") : t("Personnel", "Personal"),
                () => pickMode(m),
                (mode ?? team) === m,
              ),
            )}
          </div>
          {mode && mode !== team ? (
            <button
              type="button"
              className="ly-primary"
              disabled={locked}
              onClick={() =>
                void run(async () => {
                  await saveTeamAdminConfig({ mode })
                  resetTeamModeCache()
                  next()
                })
              }
            >
              {t("Changer le mode de l’instance", "Change instance mode")}
            </button>
          ) : (
            proceed
          )}
        </>
      )}
      {stage === "media" && (
        <>
          <h1>
            {t("Que veux-tu ", "What shall we ")}
            <em>{t("créer ?", "create?")}</em>
          </h1>
          {team === "team" ? (
            <p className="ly-sub">
              {t(
                "Les services partagés se règlent dans Administration.",
                "Configure shared services in Admin.",
              )}
            </p>
          ) : (
            <>
              <div className="ly-row">
                {["image", "video", "3D"].map((s, i) =>
                  choose(
                    s,
                    ["Images", t("Vidéos", "Videos"), "3D"][i],
                    () => toggle(s),
                    open === s,
                  ),
                )}
              </div>
              {open && (
                <Sheet>
                  {open === "image" ? (
                    <ImageProvider readOnly={false} />
                  ) : open === "video" ? (
                    <VideoProvider readOnly={false} />
                  ) : (
                    <Model3dProvider readOnly={false} />
                  )}
                </Sheet>
              )}
            </>
          )}
          {proceed}
        </>
      )}
      {stage === "keys" && (
        <>
          <h1>
            {t("D’autres services ", "Any other ")}
            <em>{t("à connecter ?", "services?")}</em>
          </h1>
          <p className="ly-sub">
            {t(
              "Ajoute les clés de tes outils dans le coffre, jamais dans la conversation.",
              "Add your tools’ API keys to the vault, never to the conversation.",
            )}
          </p>
          <div className="ly-row">
            {choose(
              "keys",
              t("Coffre de clés", "Key vault"),
              () => toggle("keys"),
              open === "keys",
            )}
            {choose(
              "search",
              t("Recherche Web", "Web search"),
              () => toggle("search"),
              open === "search",
            )}
            {proceed}
          </div>
          {open && (
            <Sheet>
              {open === "search" ? <WebSearchProvider fr={lang === "fr"} /> : <KeyVault isAdmin={props.admin} />}
            </Sheet>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="ly-error">
          {error}
        </p>
      )}
    </>
  )
}

type Recognition = {
  lang: string
  start: () => void
  stop: () => void
  abort: () => void
  onresult: (e: {
    results: ArrayLike<ArrayLike<{ transcript: string }>>
  }) => void
  onend: () => void
  onerror: () => void
}
type SpeechWindow = {
  SpeechRecognition?: new () => Recognition
  webkitSpeechRecognition?: new () => Recognition
}
export function SetupHelp({
  lang,
  stage,
  voice,
  model,
  sound,
  thinking,
  setThinking,
  listening,
  setListening,
  say,
}: Shared & {
  sound: RefObject<AmbientBed | null>
  listening: boolean
  setListening: (b: boolean) => void
}) {
  const t = (f: string, e: string) => (lang === "fr" ? f : e)
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState("")
  const [reply, setReply] = useState("")
  const [failure, setFailure] = useState("")
  const [processing, setProcessing] = useState(false)
  const cleanup = useRef<() => void>(() => {})
  const stop = useRef<() => void>(() => {})
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      cleanup.current()
    }
  }, [])
  const {guide, variant} = useContext(Narration)
  const browser = window as SpeechWindow
  const Recognizer =
    browser.SpeechRecognition ?? browser.webkitSpeechRecognition
  const available =
    voice === "browser"
      ? !!Recognizer
      : voice === "laya" &&
        !!navigator.mediaDevices?.getUserMedia &&
        typeof MediaRecorder !== "undefined"
  const busy = processing || thinking
  function failed() {
    setListening(false)
    setProcessing(false)
    setFailure(
      t(
        "Dictée indisponible. Vérifie le micro ou écris ta question.",
        "Dictation unavailable. Check your microphone or type a question.",
      ),
    )
  }
  async function listen() {
    if (listening) {
      stop.current()
      return
    }
    sound.current?.stopVoice()
    setFailure("")
    setProcessing(true)
    try {
      if (voice === "browser" && Recognizer) {
        const rec = new Recognizer()
        rec.lang = lang === "fr" ? "fr-FR" : "en-US"
        rec.onresult = (e) =>
          setInput((prev) =>
            `${prev} ${e.results[0]?.[0]?.transcript ?? ""}`
              .trim()
              .slice(0, 2000),
          )
        rec.onend = () => setListening(false)
        rec.onerror = failed
        stop.current = () => rec.stop()
        cleanup.current = () => rec.abort()
        rec.start()
        setListening(true)
        setProcessing(false)
        return
      }
      const stream = await coordinatedCapture({ audio: true })
      const release = () => {
        for (const track of stream.getTracks()) track.stop()
      }
      if (!active.current) {
        release()
        return
      }
      cleanup.current = release
      const recorder = new MediaRecorder(stream)
      const disconnect = sound.current?.monitor(stream)
      const chunks: Blob[] = []
      const timer = window.setTimeout(() => stop.current(), 30000)
      cleanup.current = () => {
        window.clearTimeout(timer)
        release()
        disconnect?.()
      }
      stop.current = () => {
        if (recorder.state === "recording") recorder.stop()
      }
      recorder.ondataavailable = (e) => chunks.push(e.data)
      recorder.onstop = async () => {
        cleanup.current()
        if (!active.current) return
        setListening(false)
        setProcessing(true)
        try {
          const data = new FormData()
          data.append(
            "audio",
            new Blob(chunks, { type: recorder.mimeType }),
            `question.${recorder.mimeType.includes("mp4") ? "mp4" : recorder.mimeType.includes("ogg") ? "ogg" : "webm"}`,
          )
          const response = await fetch("/api/stt", {
            method: "POST",
            body: data,
            signal: AbortSignal.timeout(30000),
          })
          const text = response.ok ? (await response.json()).text : ""
          if (!text) throw new Error("No transcript")
          setInput((prev) => `${prev} ${text}`.trim())
          setProcessing(false)
        } catch {
          failed()
        }
      }
      recorder.start()
      setListening(true)
      setProcessing(false)
    } catch {
      cleanup.current()
      failed()
    }
  }
  async function submit() {
    if (!input.trim() || busy || listening) return
    setThinking(true)
    setFailure("")
    setReply("")
    try {
      const answer = await ask(input.trim(), stage, model, lang, guide, variant)
      if (active.current) {
        setInput("")
        setReply(answer)
        say(answer, voice)
      }
    } catch {
      setFailure(
        t(
          "Je n’ai pas pu répondre. Réessaie ou reviens au choix du modèle.",
          "I couldn’t answer. Retry or go back to the model picker.",
        ),
      )
    } finally {
      if (active.current) setThinking(false)
    }
  }
  return (
    <aside className="ly-help">
      <button
        className="ly-link"
        type="button"
        aria-expanded={open}
        disabled={busy || listening}
        onClick={() => setOpen(!open)}
      >
        {open
          ? t("Masquer l’aide", "Hide help")
          : t(`Une question pour ${guideName(guide, variant)} ?`, `Ask ${guideName(guide, variant)} a question`)}
      </button>
      {open && (
        <div className="ly-reveal">
          <div aria-live="polite" className="ly-reply">
            {thinking ? t("Je réfléchis…", "Thinking…") : reply}
          </div>
          <form
            className="ly-row"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <input
              className="ly-field"
              maxLength={2000}
              autoComplete="off"
              value={input}
              disabled={busy || listening}
              aria-label={t("Question", "Question")}
              placeholder={t(
                "Ta question, sans clé API…",
                "Your question, without API keys…",
              )}
              onChange={(e) => setInput(e.currentTarget.value)}
            />
            {available && (
              <button
                type="button"
                className="ly-icon"
                disabled={busy}
                aria-pressed={listening}
                aria-label={
                  listening ? t("Arrêter", "Stop") : t("Dicter", "Dictate")
                }
                onClick={() => void listen()}
              >
                {listening ? <StopIcon /> : <MicIcon />}
              </button>
            )}
            <button
              type="submit"
              className="ly-icon"
              disabled={busy || listening || !input.trim()}
              aria-label={t("Envoyer", "Send")}
            >
              <SendIcon />
            </button>
          </form>
          {failure && (
            <p className="ly-error" role="alert">
              {failure}
            </p>
          )}
        </div>
      )}
    </aside>
  )
}
