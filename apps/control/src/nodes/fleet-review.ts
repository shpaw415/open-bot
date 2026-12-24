import { readBoundedBytes } from "../body-limit"
import { sha256 } from "../passwords"
import type { FleetTurn, fleetFollowups } from "./fleet-followups"
import { fields, parseOperatorJson } from "./operator-files"
import { plainPromptText } from "./prompts"

export type ReviewDraft = (
  draft: Pick<FleetTurn, "thread" | "providerID" | "modelID"> & {
    owner: string
    text: string
  },
  signal: AbortSignal,
) => Promise<boolean>

// One private terminal per listener. The operator sees only the destination
// and draft. Returning approval reserves a turn but never submits it.
export function fleetReview(
  review: ReviewDraft,
  lifetime: AbortSignal,
  now = () => performance.now(),
) {
  let busy = false
  return async function propose(
    req: Request,
    owner: string,
    turn: FleetTurn,
    chain: ReturnType<typeof fleetFollowups>,
    active: () => boolean,
    retire: () => void,
  ) {
    const key = req.headers.get("x-ob-turn")
    const proof = req.headers.get("x-ob-receipt")
    const { thread, providerID, modelID } = turn
    const reply = (status: number, next?: string) =>
      new Response(null, {
        status,
        headers: {
          "cache-control": "no-store",
          ...(next ? { "x-ob-turn": next } : {}),
        },
      })
    if (
      !key ||
      !proof ||
      !chain.canReview(key, proof) ||
      req.headers.get("x-ob-thread") !== thread ||
      req.headers.get("content-type") !== "application/json"
    )
      return reply(409)
    if (busy) return reply(409)
    busy = true
    const withdrawn = new AbortController()
    const signal = AbortSignal.any([req.signal, lifetime, withdrawn.signal])
    const valid = () =>
      !signal.aborted && active() && chain.canReview(key, proof)
    const timer = setInterval(() => {
      if (!valid()) withdrawn.abort()
    }, 500)
    try {
      const input = parseOperatorJson(
        await readBoundedBytes(
          req,
          8192,
          undefined,
          undefined,
          AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        ),
      ) as Record<string, unknown>
      fields(input, ["text"])
      const text = input.text
      if (
        typeof text !== "string" ||
        Buffer.byteLength(text) > 1024 ||
        /[\p{Cc}\p{Cf}\p{Surrogate}]/u.test(text.replaceAll("\n", "")) ||
        !plainPromptText(text)
      )
        return reply(400)
      if (!valid()) return reply(409)
      // A blocked event loop can delay the timeout signal through a disk sync.
      const deadline = now() + 30000
      const decision = AbortSignal.any([signal, AbortSignal.timeout(30000)])
      const timely = () => !decision.aborted && now() < deadline
      if (
        (await review(
          { owner, thread, providerID, modelID, text },
          decision,
        )) !== true ||
        !valid() ||
        !timely()
      )
        return reply(409)
      try {
        const next = chain.review(
          key,
          proof,
          sha256(JSON.stringify(text)),
          timely,
        )
        if (!active() || !timely()) {
          retire()
          return reply(403)
        }
        return reply(204, next)
      } catch {
        // An uncertain durable claim must not rearm this login.
        retire()
        return reply(403)
      }
    } catch {
      return reply(400)
    } finally {
      clearInterval(timer)
      withdrawn.abort()
      busy = false
    }
  }
}
