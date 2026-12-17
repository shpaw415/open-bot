export type System1Auth = {
  endpoint: string
  apiKey: string
  gatewayToken: string
  model: string
  provider?: string
}

export type DecisionImage = {
  content_type: "image/jpeg" | "image/png" | "image/webp"
  base64: string
}

export type DecisionAudio = {
  content_type: "audio/wav" | "audio/webm" | "audio/ogg" | "audio/mpeg" | "audio/mp4"
  base64: string
}

export const DECISION_TIMEOUT_MS = 8000
export const VISION_TIMEOUT_MS = 20000

const VISION_PROVIDERS = new Set(["cloudflare-clef", "selfhosted-clef"])

export function providerHasVision(provider: string | undefined) {
  return VISION_PROVIDERS.has(provider ?? "")
}

export function decisionHeaders(auth: System1Auth) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  }
  if (auth.apiKey) headers.authorization = `Bearer ${auth.apiKey}`
  if (auth.gatewayToken) {
    headers["cf-aig-authorization"] = `Bearer ${auth.gatewayToken}`
  }
  return headers
}

export function decisionBody(
  auth: System1Auth,
  state: string,
  questions: Record<string, unknown>,
  images?: DecisionImage[],
  audio?: DecisionAudio,
) {
  const body: Record<string, unknown> = { state, questions }
  if (auth.model.trim()) body.model = auth.model.trim()
  const shots = (images ?? []).filter((item) => item.base64).slice(0, 4)
  if (shots.length > 0) {
    // Cloudflare Workers AI wants {content_type, base64} objects; llama.cpp's
    // /v1/systemone (selfhosted-clef) rejects them and needs data URLs.
    body.images =
      auth.provider === "cloudflare-clef"
        ? shots
        : shots.map((item) => `data:${item.content_type};base64,${item.base64}`)
  }
  if (audio?.base64) {
    body.audio =
      auth.provider === "cloudflare-clef"
        ? audio
        : `data:${audio.content_type};base64,${audio.base64}`
  }
  return body
}

export function unwrapAnswers(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null
  // Jev and Laya return answers at the top level; Workers AI (Clef) wraps them
  // in a result envelope.
  const outer = raw as { result?: unknown; answers?: unknown }
  const body = (outer.answers ? outer : (outer.result ?? null)) as {
    answers?: unknown
  } | null
  const answers = body && typeof body === "object" ? body.answers : undefined
  if (!answers || typeof answers !== "object") return null
  return answers as Record<string, unknown>
}

export function annotateQuestions<
  T extends Record<string, { instructions: string }>,
>(questions: T): T {
  const operation = questions.operation
  if (!operation) return questions
  return {
    ...questions,
    operation: {
      ...operation,
      instructions: `${operation.instructions} Badge numbers on the attached image are the control indexes.`,
    },
  }
}
