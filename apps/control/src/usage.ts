export type TokenUsage = {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

const DAY = 86_400_000
const COUNTERS = [
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const
type CounterRow = Partial<Record<(typeof COUNTERS)[number], number | null>>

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
  const usage =
    container.usage ?? container.response?.usage ?? container.message?.usage
  if (!usage || typeof usage !== "object") return null
  const row = usage as Record<string, unknown>
  // Keep only counters between SSE events. An omitted delta field preserves
  // the previous count, while an explicit null restores the wire fallback.
  let counters: CounterRow | null = null
  for (const key of COUNTERS) {
    const count = row[key]
    if (count === undefined) continue
    counters ??= {}
    counters[key] = count === null ? null : num(count)
  }
  return counters
}

function totals(row: CounterRow | null): TokenUsage | null {
  if (!row) return null
  // OpenAI includes cached tokens in input; Anthropic reports them separately.
  const promptTokens =
    row.prompt_tokens ??
    (row.input_tokens ?? 0) +
      (row.cache_read_input_tokens ?? 0) +
      (row.cache_creation_input_tokens ?? 0)
  const completionTokens = row.completion_tokens ?? row.output_tokens ?? 0
  const totalTokens = row.total_tokens || promptTokens + completionTokens
  return { promptTokens, completionTokens, totalTokens }
}

export function readUsage(value: unknown): TokenUsage | null {
  return totals(usageRow(value))
}

function sseParser() {
  let found: CounterRow | null = null
  let message = false
  function accept(line: string) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === "[DONE]") return
    // Most token deltas carry no counters. Escaped JSON keys still need parsing.
    if (!payload.includes("usage") && !payload.includes("\\u")) return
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
  let skipLine = false
  const parser = sseParser()
  let json: boolean | undefined
  const decoder = new TextDecoder()
  let resolveUsage: (value: TokenUsage | null) => void = () => {}
  const usage = new Promise<TokenUsage | null>((resolve) => {
    resolveUsage = resolve
  })
  let settled = false
  function append(chunk: string) {
    if (json === undefined) {
      chunk = chunk.trimStart()
      if (!chunk) return
      json = chunk.startsWith("{")
    }
    // Search only the new fragment. Splitting the accumulated line for each
    // chunk rescans the entire output of a large response.completed event.
    let start = 0
    if (!json) {
      for (;;) {
        const end = chunk.indexOf("\n", start)
        if (end === -1) break
        if (!skipLine) parser.accept(buffer + chunk.slice(start, end))
        skipLine = false
        buffer = ""
        start = end + 1
      }
    }
    if (skipLine) return
    const checkPrefix = !json && buffer.length < 5
    buffer += chunk.slice(start)
    if (checkPrefix) {
      // Stop retaining comments, event names and other non-data lines as
      // soon as the split prefix is known. Counters can occur anywhere in data.
      buffer = buffer.trimStart()
      if (buffer.length >= 5 && !buffer.startsWith("data:")) {
        skipLine = true
        buffer = ""
      }
    }
  }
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
    buffer = ""
  }
  const reader = source.getReader()
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (settled) return
        if (next.done) {
          finish()
          reader.releaseLock()
          controller.close()
          return
        }
        append(decoder.decode(next.value, { stream: true }))
        controller.enqueue(next.value)
      } catch (error) {
        if (settled) return
        finish()
        reader.releaseLock()
        controller.error(error)
      }
    },
    cancel(reason) {
      finish()
      try {
        return reader.cancel(reason)
      } finally {
        reader.releaseLock()
      }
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
