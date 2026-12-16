const WAIT_MS = 2_000
const MAX_PENDING = 64

// At most one outstanding probe per account. Nothing is retained for the next one.
const pending = new Map<string, {
  nonce: string
  deadline: number
  finish: (result: unknown) => void
}>()

export function requestTourContext(userId: string, emit: (nonce: string) => void): Promise<unknown> {
  if (pending.has(userId) || pending.size >= MAX_PENDING) {
    return Promise.resolve({ available: false, reason: "busy" })
  }
  return new Promise((resolve) => {
    const nonce = crypto.randomUUID()
    const timer = setTimeout(() => finish({ available: false, reason: "timeout" }), WAIT_MS)
    function finish(result: unknown) {
      if (pending.get(userId)?.nonce !== nonce) return
      clearTimeout(timer)
      pending.delete(userId)
      resolve(result)
    }
    pending.set(userId, { nonce, deadline: performance.now() + WAIT_MS, finish })
    try {
      emit(nonce)
    } catch {
      finish({ available: false, reason: "emit_failed" })
    }
  })
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function acceptTourContext(
  userId: string, body: unknown, allowedNames: string[], allowedPages: string[],
): boolean {
  const request = pending.get(userId)
  if (!request || performance.now() >= request.deadline || !record(body) ||
    body.op !== "context" || body.nonce !== request.nonce) return false

  // An unsupported route is a response, but must not disclose its path or controls.
  if (body.page === null) {
    request.finish({ available: false, reason: "unsupported_page" })
    return true
  }
  const { layout, language } = body
  if (typeof body.page !== "string" || body.page.length > 4096 ||
    (layout !== "desktop" && layout !== "mobile") || (language !== "en" && language !== "fr") ||
    !Array.isArray(body.targets) || body.targets.length > 128) return false

  const route = body.page.split("#", 1)[0]
  const path = route.split("?", 1)[0]
  const page = path === "/automations" && new URLSearchParams(route.slice(path.length)).get("job") === "new"
    ? "/automations?job=new" : path
  if (!allowedPages.includes(page)) return false

  const targets: { name: string; disabled: boolean }[] = []
  const remaining = new Set(allowedNames)
  for (const target of body.targets) {
    if (!record(target)) continue
    const { name, disabled } = target
    if (typeof name === "string" && typeof disabled === "boolean" && remaining.delete(name)) {
      targets.push({ name, disabled })
    }
  }
  request.finish({ available: true, page, layout, language, targets })
  return true
}
