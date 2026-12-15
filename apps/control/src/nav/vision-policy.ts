import { CONFIDENCE_MIN, type Decision, marksFromSpace } from "./action-space"
import type { AskInput } from "./client"
import type { Ask, Driver } from "./loop"
import {
  annotateQuestions,
  DECISION_TIMEOUT_MS,
  providerHasVision,
  VISION_TIMEOUT_MS,
} from "./wire"

type Offer = Parameters<Ask>[0]

const visualGoal =
  /\b(?:visual(?:ly)?|screenshot|icons?|images?|photos?|pictures?|logos?|thumbnails?|canvas|charts?|graphs?|maps?|layout|colou?rs?|red|green|blue|yellow|orange|purple|pink|black|white|gr[ae]y|highlighted|left|right|above|below|top|bottom|corner|leftmost|rightmost|icônes?|couleurs?|rouge|vert|bleu|gauche|droite)\b/i

function visionFirst({ space, state }: Offer) {
  // buildState carries truncation separately from the offered controls.
  const { goal, page } = JSON.parse(state)
  if (
    page.elements_truncated ||
    visualGoal.test(goal.replace(/https?:\/\/\S+/gi, ""))
  )
    return true
  const labels = new Set<string>()
  for (const row of space.elements) {
    if (!row.operations.length) continue
    const label = row.label.trim().replace(/\s+/g, " ").toLowerCase()
    if (
      !/\p{L}/u.test(label) ||
      /^(button|link|input|field|icon|unlabelled|unlabeled|click here)$/.test(
        label,
      ) ||
      labels.has(label)
    )
      return true
    labels.add(label)
  }
  return labels.size === 0
}

// Both passes use the same offer. Only runNav can dispatch the returned choice.
export function adaptiveAsk(
  provider: string | undefined,
  driver: Pick<Driver, "capture" | "isHeld">,
  decide: (input: AskInput, space: Offer["space"]) => Promise<Decision | null>,
): Ask {
  return async (offer) => {
    const { state, questions, space } = offer
    const dom = () =>
      decide({ state, questions, timeout: DECISION_TIMEOUT_MS }, space)
    let decision: Decision | null
    if (!providerHasVision(provider) || !driver.capture) {
      decision = await dom()
    } else {
      const direct = visionFirst(offer)
      decision = direct ? null : await dom()
      if (
        decision &&
        (decision.needsUser >= CONFIDENCE_MIN ||
          (decision.operation !== "BLOCKED" &&
            decision.confidence >= CONFIDENCE_MIN))
      )
        return decision

      if (driver.isHeld?.()) throw new Error("screen held")
      const image = await driver
        .capture(marksFromSpace(space))
        .catch(() => null)
      if (driver.isHeld?.()) throw new Error("screen held")
      if (image) {
        decision = await decide(
          {
            state,
            questions: annotateQuestions(questions),
            images: [{ content_type: "image/jpeg", base64: image }],
            timeout: VISION_TIMEOUT_MS,
          },
          space,
        )
      } else if (direct) {
        decision = await dom()
      }
    }
    if (!decision) throw new Error("invalid decision")
    return decision
  }
}
