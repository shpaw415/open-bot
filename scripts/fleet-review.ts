import { randomBytes } from "node:crypto"
import { createInterface } from "node:readline"
import type { ReviewDraft } from "../apps/control/src/nodes/fleet-review"

// Escape every non-ASCII code unit as well as JSON controls. Even a model
// name or a multiline draft cannot emit a terminal escape or a new prompt.
export function displayDraft(draft: Parameters<ReviewDraft>[0]) {
  return JSON.stringify(draft).replace(
    /[^\x20-\x7e]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )
}

export function terminalReview(stop: () => void) {
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw new Error("A private terminal is required")
  const lines = createInterface({ input: process.stdin, terminal: false })
  let answer: ((line: string) => void) | undefined
  let closed = false
  lines.on("line", (line) => answer?.(line))
  lines.on("close", () => {
    closed = true
    answer?.("")
    stop()
  })
  const review: ReviewDraft = async (draft, signal) => {
    if (signal.aborted || closed || answer) return false
    const command = `approve ${randomBytes(6).toString("hex")}`
    const decision = Promise.withResolvers<boolean>()
    const cancel = () => decision.resolve(false)
    answer = (line) => decision.resolve(line === command)
    signal.addEventListener("abort", cancel, { once: true })
    try {
      process.stderr.write(
        "\nUntrusted draft (escaped JSON)\n" +
          displayDraft(draft) +
          "\nTo approve this exact text, type " +
          command +
          "\nAny other line declines. Review expires in 30 seconds.\n",
      )
      const approved = await decision.promise
      process.stderr.write(
        approved ? "Approval requested.\n" : "Draft declined or expired.\n",
      )
      return approved && !closed && !signal.aborted
    } finally {
      signal.removeEventListener("abort", cancel)
      answer = undefined
    }
  }
  return { review, close: () => lines.close() }
}
