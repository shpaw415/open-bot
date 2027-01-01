import { asPlanAnswer } from "../agent-ui/plugin-plan"

type TextPart = {
  type?: unknown
  text?: unknown
  synthetic?: unknown
  ignored?: unknown
}

export function visibleTextParts(parts?: readonly TextPart[]) {
  if (!Array.isArray(parts)) return []
  return parts.flatMap((part: TextPart) =>
    part &&
    !part.synthetic &&
    !part.ignored &&
    (!part.type || part.type === "text") &&
    typeof part.text === "string" &&
    part.text
      ? [part.text]
      : [],
  )
}

// A marker may span streamed parts or occupy its own paragraph. Recognize
// both shapes for filtering, without joining ordinary paragraphs in Chat.
export function hasScreenHandoff(parts: readonly string[]) {
  const contains = (text: string) =>
    text.includes("open-bot://screen") && splitScreenHandoff(text).handoff
  return (
    contains(parts.join("")) ||
    (parts.length > 1 && contains(parts.join("\n\n")))
  )
}

/** A question's answer as the thread's next prompt: the control plane posts
 * `[ob-answer:<id>]` + the human wording + delivery rules + a JSON payload.
 * Display keeps only the human wording — the raw prompt is machine text. */
export function answerReplyText(
  text: string,
  lang: "en" | "fr" = "fr",
): string | null {
  if (!text.startsWith("[ob-answer:")) return null
  const en = lang === "en"
  const body = text.replace(/^\[ob-answer:[^\]\n]*\][ \t]*/, "")
  const head = body.split("\n", 1)[0]?.trim() ?? ""
  const plan = /^Plugin plan v(\d+)\.$/.exec(head)
  const prefix = "Réponse du tableau de bord : "
  if (plan || head.startsWith(prefix)) {
    try {
      // Only the final serialized envelope can extend the first line.
      // An answer can itself contain newlines, JSON or delivery wording.
      const { request, response } = JSON.parse(
        body.slice(body.lastIndexOf("\n") + 1),
      )
      if (plan && request?.version === Number(plan[1])) {
        const answer = asPlanAnswer(response)
        if (answer?.action === "start")
          return `Plan v${plan[1]} · ${en ? "Start development" : "Démarrer le développement"}`
        if (answer?.action === "changes")
          return `Plan v${plan[1]} · ${en ? "Changes requested" : "Modifications demandées"}\n${answer.text}`
      }
      if (
        !plan &&
        request &&
        !request.ui &&
        !request.signIn &&
        typeof response === "string" &&
        body.startsWith(
          `${prefix}${response}.\nDashboard response for this run only.`,
        )
      )
        return en ? `Answer: ${response}` : `${prefix}${response}.`
      if (!plan && request?.kind === "approval" && response === "Approved once")
        return en ? "Approved once" : "Approuvé une fois"
      if (!plan && request?.screen === true)
        return en
          ? "Screen task marked complete"
          : "Tâche à l’écran marquée comme terminée"
    } catch {
      // A partial transcript can still show the original human heading.
    }
    if (plan) return `Plan v${plan[1]}`
    if (en) return `Answer: ${head.slice(prefix.length)}`
  }
  if (head.startsWith("Dashboard response for this run only."))
    return en ? "Dashboard response" : "Réponse du tableau de bord"
  if (head === "Form submitted.") return en ? head : "Formulaire envoyé."
  return head || (en ? "Dashboard response" : "Réponse du tableau de bord")
}

const SCREEN_IMAGE = /!\[[^\]]*\]\(open-bot:\/\/screen\)/g
const SCREEN_LINK = /\[[^\]]*\]\(open-bot:\/\/screen\)/g
const SCREEN_LINE = /(^|\n)\s*open-bot:\/\/screen\s*(?=\n|$)/g

export function splitScreenHandoff(text: string): {
  text: string
  handoff: boolean
} {
  const handoff =
    SCREEN_IMAGE.test(text) || SCREEN_LINK.test(text) || SCREEN_LINE.test(text)
  SCREEN_IMAGE.lastIndex = 0
  SCREEN_LINK.lastIndex = 0
  SCREEN_LINE.lastIndex = 0
  if (!handoff) return { text, handoff: false }
  const stripped = text
    .replace(SCREEN_IMAGE, "")
    .replace(SCREEN_LINK, "")
    .replace(SCREEN_LINE, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  SCREEN_IMAGE.lastIndex = 0
  SCREEN_LINK.lastIndex = 0
  SCREEN_LINE.lastIndex = 0
  return { text: stripped, handoff: true }
}
