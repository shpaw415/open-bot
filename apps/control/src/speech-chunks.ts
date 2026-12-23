import { HttpError } from "./http-error"

// Per-utterance budgets are separate from the model's per-request limit.
const MAX_CHARS = 16_000
const MAX_CHUNKS = 16
export const SPEECH_MAX_BYTES = 64 * 1024 * 1024
export const PCM_RATE = 16_000

function tooLong(message: string): never {
  throw new HttpError(413, message, "speech_too_long")
}

// Count Unicode code points (JSON Schema maxLength), not UTF-16 code units.
// Only descend to finer boundaries when a whole sentence or word cannot fit.
export function speechChunks(
  text: string,
  limit: number,
  language: string,
): string[] {
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new Error("Invalid speech model limit")
  const length =
    text.length > MAX_CHARS * 2 ? Infinity : Array.from(text).length
  if (length > MAX_CHARS)
    tooLong(
      `Cloudflare speech accepts up to ${MAX_CHARS} characters per message`,
    )
  if (length <= limit) return [text]

  const locale = /^[a-z]{2,3}$/i.test(language) ? language : "en"
  const segments = (["sentence", "word", "grapheme"] as const).map(
    (granularity) => new Intl.Segmenter(locale, { granularity }),
  )
  const chunks: string[] = []
  let chunk = ""
  let used = 0
  function pack(input: string, level: number) {
    const splitter = segments[level]
    if (!splitter) tooLong("A single character exceeds the speech model limit")
    for (const { segment } of splitter.segment(input)) {
      const size = Array.from(segment).length
      if (size > limit) {
        pack(segment, level + 1)
        continue
      }
      if (used + size > limit) {
        chunks.push(chunk)
        if (chunks.length >= MAX_CHUNKS)
          tooLong(
            `Cloudflare speech accepts up to ${MAX_CHUNKS} parts per message`,
          )
        chunk = ""
        used = 0
      }
      chunk += segment
      used += size
    }
  }
  pack(text, 0)
  chunks.push(chunk)
  return chunks
}

// Aura returns headerless 16-bit little-endian mono samples when requested
// with linear16 + container=none. Write a single RIFF header for the full job.
export function speechWav(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0)
  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + size, 4)
  header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(PCM_RATE, 24)
  header.writeUInt32LE(PCM_RATE * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36)
  header.writeUInt32LE(size, 40)
  return Buffer.concat([header, ...parts])
}
