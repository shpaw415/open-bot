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

// Streamed parts can split a URI and also delimit a paragraph in the same
// message. For a bare URI, only the boundaries on either side matter.
export function hasScreenHandoff(parts: readonly string[]) {
  const uri = "open-bot://screen"
  const text = parts.join("")
  let start = text.indexOf(uri)
  if (start < 0) return false
  if (splitScreenHandoff(text).handoff) return true
  if (parts.length < 2) return false
  const boundaries = new Set([0])
  let offset = 0
  for (const part of parts) {
    offset += part.length
    boundaries.add(offset)
  }
  function atBoundary(position: number, direction: -1 | 1) {
    while (!boundaries.has(position)) {
      const char = text.charAt(direction === 1 ? position : position - 1)
      if (char === "\n") return true
      if (!/\s/.test(char)) return false
      position += direction
    }
    return true
  }
  while (start >= 0) {
    if (atBoundary(start, -1) && atBoundary(start + uri.length, 1)) return true
    start = text.indexOf(uri, start + uri.length)
  }
  return false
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
