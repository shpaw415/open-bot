import { useContext, useState } from "react"
import { profileFields, type ProfileAnswers } from "../../../packages/ai/src/guide-names"
import { api, ApiHttpError } from "./api"
import { CueLine, Narration } from "./narration"

const questions = {
  occupation: ["Activité principale", "Day-to-day work"],
  interests: ["Centres d’intérêt", "Interests"],
  goals: ["Objectifs", "Goals"],
  familiarity: ["Expérience avec l’IA", "Experience with AI"],
  style: ["Style de réponse", "Response style"],
  more: ["Autres préférences", "Other preferences"],
  name: ["Prénom ou surnom", "Name or nickname"],
}

export function SetupProfile({ index, answers, change, advance, disabled }: {
  index: number
  answers: ProfileAnswers
  change: (answers: ProfileAnswers) => void
  advance: () => void
  disabled: boolean
}) {
  const { lang } = useContext(Narration)
  const fr = lang === "fr"
  const field = profileFields[index - 1]
  if (!field) return <>
    <h1>{fr ? "Faisons connaissance" : "Let’s get to know each other"}</h1>
    <CueLine cue="profile" />
    <p className="ly-sub">{fr ? "Six questions facultatives. À l’étape Mémoire, il sera possible d’enregistrer les réponses dans OpenViking." : "Six optional questions. At the Memory step you can choose to save your answers to OpenViking."}</p>
    <button type="button" className="ly-primary" disabled={disabled} onClick={advance}>{fr ? "Répondre" : "Get started"} →</button>
  </>
  const label = questions[field][fr ? 0 : 1]
  const choices = field === "familiarity" ? (fr ? ["Je débute", "À l’occasion", "Tous les jours"] : ["First time", "Occasionally", "Every day"]) :
    field === "style" ? (fr ? ["Réponse courte", "Étape par étape", "Avec des exemples"] : ["Brief answers", "Step by step", "With examples"]) : []
  const update = (value: string) => change({ ...answers, [field]: value })
  return <>
    <h1>{label} <em>{index}/{profileFields.length}</em></h1>
    <CueLine cue={field} />
    {choices.length > 0 && <div className="ly-row">{choices.map(value =>
      <button type="button" key={value} disabled={disabled} className="ly-choice" aria-pressed={answers[field] === value} onClick={() => update(value)}>{value}</button>)}</div>}
    <form className="ly-row" onSubmit={event => { event.preventDefault(); advance() }}>
      <input className="ly-field" aria-label={label} autoComplete="off" maxLength={500} disabled={disabled}
        placeholder={fr ? "Réponse libre (facultatif)" : "Your own answer (optional)"}
        value={answers[field] ?? ""} onChange={event => update(event.currentTarget.value)} />
      <button className="ly-primary" type="submit" disabled={disabled}>{fr ? "Continuer" : "Continue"} →</button>
    </form>
  </>
}

export function RememberProfile({ answers, saved, onSaved, disabled, setBusy }: {
  answers: ProfileAnswers
  saved: boolean
  onSaved: () => void
  disabled: boolean
  setBusy: (value: boolean) => void
}) {
  const { lang } = useContext(Narration)
  const fr = lang === "fr"
  const [error, setError] = useState("")
  const entries = Object.entries(answers).filter(([,value]) => value.trim())
  if (!entries.length) return null
  if (saved) return <output className="ly-sub">{fr ? "Préférences enregistrées dans OpenViking." : "Preferences saved to OpenViking."}</output>
  async function save() {
    setBusy(true)
    setError("")
    try {
      const response = await api<{saved: boolean}>("/api/setup/profile", {
        method: "PUT", body: JSON.stringify({answers: Object.fromEntries(entries)}), signal: AbortSignal.timeout(60000),
      })
      if (!response.saved) throw Error()
      onSaved()
    } catch (err) {
      const status = err instanceof ApiHttpError ? err.status : 0
      setError(status === 409 ? (fr ? "Configurer la mémoire avant l’enregistrement." : "Configure memory before saving.") :
        status === 400 ? (fr ? "Vérifier les réponses et retirer toute clé ou tout mot de passe." : "Check your answers and remove any keys or passwords.") :
        (fr ? "Enregistrement non confirmé. Réessayer ou continuer sans enregistrer." : "Save unconfirmed. Retry or continue without saving."))
    } finally { setBusy(false) }
  }
  return <>
    <details className="ly-sub ly-answers">
      <summary>{fr ? "Revoir les réponses" : "Review answers"} ({entries.length})</summary>
      {entries.map(([key,value]) => <p key={key}><strong>{questions[key as keyof ProfileAnswers][fr ? 0 : 1]}:</strong> {value}</p>)}
    </details>
    <p className="ly-note">{fr ? "L’enregistrement remplace les réponses de configuration dans la mémoire personnelle. Le fournisseur de mémoire peut traiter ces données." : "Saving replaces your previous setup answers in personal memory. Your memory provider may process them."}</p>
    <button type="button" className="ly-choice" disabled={disabled} onClick={save}>{fr ? "Enregistrer dans OpenViking" : "Save to OpenViking"}</button>
    {error && <p role="alert" className="ly-error">{error}</p>}
  </>
}

export function suggestions(answers: ProfileAnswers, fr: boolean) {
  const topics = [answers.goals, answers.interests, answers.occupation].join(" ").toLowerCase()
  const tools = [
    { path: "/automations", label: fr ? "Automatisations" : "Automations", match: /routin|planif|schedule|automat|daily|quotidien|rappel|remind/, hint: fr ? "Planifier les tâches répétitives" : "Schedule recurring work" },
    { path: "/media", label: fr ? "Médias" : "Media", match: /vid[eé]o|image|photo|design|dessin|3d|artis/, hint: fr ? "Retrouver les créations visuelles" : "Find your visual creations" },
    { path: "/projects", label: fr ? "Projets" : "Projects", match: /cod|programm|proje|d[eé]velop|web|logiciel/, hint: fr ? "Organiser le code et les fichiers" : "Organize code and files" },
    { path: "/config/skills", label: fr ? "Compétences" : "Skills", match: /skill|apprend|learn|formation|compétence/, hint: fr ? "Réutiliser des méthodes de travail" : "Reuse your workflows" },
    { path: "/config/plugins", label: "Plugins", match: /plugin|app|outil|tool|connect/, hint: fr ? "Ajouter des outils" : "Add tools to your workspace" },
  ]
  return tools.sort((a,b) => Number(b.match.test(topics)) - Number(a.match.test(topics))).slice(0,3)
}
