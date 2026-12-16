export type TokenUsage = {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

const DAY = 86_400_000

function num(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0
  return Math.max(0, Math.round(value))
}

function usageRow(value: unknown) {
  if (!value || typeof value !== "object") return null
  const container = value as {
    usage?: unknown
    response?: { usage?: unknown }
    message?: { usage?: unknown }
  }
  const usage = container.usage ?? container.response?.usage ?? container.message?.usage
  if (!usage || typeof usage !== "object") return null
  const row = usage as Record<string, unknown>
  const hasChat =
    row.prompt_tokens !== undefined ||
    row.completion_tokens !== undefined ||
    row.total_tokens !== undefined
  const hasInputOutput =
    row.input_tokens !== undefined || row.output_tokens !== undefined ||
    row.cache_read_input_tokens !== undefined || row.cache_creation_input_tokens !== undefined
  return hasChat || hasInputOutput ? row : null
}

function totals(row: Record<string, unknown> | null): TokenUsage | null {
  if (!row) return null
  // OpenAI includes cached tokens in input; Anthropic reports them separately.
  const promptTokens = row.prompt_tokens != null ? num(row.prompt_tokens) :
    num(row.input_tokens) + num(row.cache_read_input_tokens) + num(row.cache_creation_input_tokens)
  const completionTokens = num(row.completion_tokens ?? row.output_tokens)
  const totalTokens = num(row.total_tokens) || promptTokens + completionTokens
  return { promptTokens, completionTokens, totalTokens }
}

export function readUsage(value: unknown): TokenUsage | null {
  return totals(usageRow(value))
}

function sseParser() {
  let found: Record<string, unknown> | null = null
  let message = false
  function accept(line: string) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === "[DONE]") return
    try {
      const event = JSON.parse(payload)
      const row = usageRow(event)
      if (!row) return
      // Messages deltas are cumulative and can omit input and cache fields.
      if (event.type === "message_delta" || (message && !event.type)) {
        found = { ...found, ...row }
      } else {
        found = row
        message = event.type === "message_start" || !!event.message?.usage
      }
    } catch {
      // non-json SSE lines are ignored
    }
  }
  return { accept, result: () => totals(found) }
}

export function parseSseUsage(text: string): TokenUsage | null {
  const parser = sseParser()
  for (const line of text.split("\n")) parser.accept(line)
  return parser.result()
}

export function teeUsage(source: ReadableStream<Uint8Array>) {
  let buffer = ""
  const parser = sseParser()
  let json: boolean | undefined
  const decoder = new TextDecoder()
  let resolveUsage: (value: TokenUsage | null) => void = () => {}
  const usage = new Promise<TokenUsage | null>((resolve) => {
    resolveUsage = resolve
  })
  let settled = false
  const finish = () => {
    if (settled) return
    settled = true
    buffer += decoder.decode()
    if (json) {
      try {
        resolveUsage(readUsage(JSON.parse(buffer)))
      } catch {
        resolveUsage(null)
      }
    } else {
      parser.accept(buffer)
      resolveUsage(parser.result())
    }
  }
  const reader = source.getReader()
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          finish()
          controller.close()
          return
        }
        buffer += decoder.decode(next.value, { stream: true })
        if (json === undefined && buffer.trimStart()) json = buffer.trimStart().startsWith("{")
        if (!json) {
          const lines = buffer.split("\n")
          buffer = lines.pop() ?? ""
          for (const line of lines) parser.accept(line)
        }
        controller.enqueue(next.value)
      } catch (error) {
        finish()
        controller.error(error)
      }
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    },
  })
  return { stream, usage }
}

export function utcDay(ts: number) {
  return Math.floor(ts / DAY) * DAY
}

export function fillDays(now: number, days: number) {
  const end = utcDay(now)
  const start = end - (days - 1) * DAY
  const out: number[] = []
  for (let day = start; day <= end; day += DAY) out.push(day)
  return out
}

export function dayLabel(day: number) {
  return new Date(day).toISOString().slice(0, 10)
}

export function usageDays(value: string | null) {
  const n = Number(value ?? 30)
  if (n === 7 || n === 90) return n
  return 30
}
