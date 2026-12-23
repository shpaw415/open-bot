export { retiredModel, retiredChatModel } from "@open-bot/ai/model-lifecycle"

export function workersRetired(status: number, body: unknown): boolean {
  if (
    status !== 410 ||
    !body ||
    typeof body !== "object" ||
    !("errors" in body)
  )
    return false
  return Array.isArray(body.errors) && body.errors.some((e) => e?.code === 5028)
}

export class RetiredModelError extends Error {
  constructor(readonly id: string) {
    super(
      "This model has retired. Choose a replacement in Settings → Providers.",
    )
  }
}
