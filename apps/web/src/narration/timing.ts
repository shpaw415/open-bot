type Phrase = { start: number; text: string }

const tags = /<\/?(?:soft|slow|emphasis)>|\[(?:long-pause|pause|laugh|giggle|chuckle)\]/g

export function parseTiming(data: unknown, expectedCaption: string): Phrase[] {
  if (!data || typeof data !== "object" || !("audio_timestamps" in data)) return []
  const stamps = data.audio_timestamps
  if (!stamps || typeof stamps !== "object" || !("graph_chars" in stamps) || !("graph_times" in stamps)) return []
  const { graph_chars: chars, graph_times: times } = stamps
  if (!Array.isArray(chars) || !Array.isArray(times) || chars.length !== times.length) return []

  const starts: number[] = []
  let end = 0
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i], range = times[i]
    if (typeof char !== "string" || [...char].length !== 1 || !Array.isArray(range) || range.length !== 2) return []
    const [from, to] = range
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < end || to < from) return []
    end = to
    // String offsets (including regex indices) count UTF-16 code units.
    for (let j = 0; j < char.length; j++) starts.push(from)
  }
  if (!end || ("duration" in data && (typeof data.duration !== "number" || !Number.isFinite(data.duration) || data.duration < end))) return []

  // Remove markup from both the text and its offset map, retaining pause boundaries.
  const breaks = new Set<number>()
  let removed = 0
  const clean = chars.join("").replace(tags, (tag, offset) => {
    const index = offset - removed
    if (tag.startsWith("[")) breaks.add(index)
    starts.splice(index, tag.length)
    removed += tag.length
    return ""
  })
  if (clean.replace(/ +/g, " ").trim() !== expectedCaption) return []

  const phrases: Phrase[] = []
  let previousEnd = 0
  // Keep spaced French punctuation and guillemets attached to their words.
  for (const match of clean.matchAll(/(?:[«“] +)?[^ ]+(?: +[?!:;»”.,…]+)*/g)) {
    const text = match[0].replace(/ +/g, " ")
    const index = match.index!
    const last = phrases.at(-1)
    let pause = false
    for (let i = previousEnd; i <= index; i++) if (breaks.has(i)) pause = true
    previousEnd = index + match[0].length
    const boundary = last && (pause || /[.!?…][ »”"’)]*$/.test(last.text) ||
      last.text.length + text.length >= 72 || (last.text.length >= 32 && /[,;:]$/.test(last.text)))
    if (!last || (boundary && starts[index]! > last.start)) {
      phrases.push({ start: starts[index]!, text })
    } else {
      last.text += " " + text
    }
  }
  return phrases
}

export function captionAt(phrases: Phrase[], seconds: number): string {
  for (let i = phrases.length - 1; i >= 0; i--) {
    if (phrases[i]!.start <= seconds) return phrases[i]!.text
  }
  return ""
}
