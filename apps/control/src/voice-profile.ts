// Only transport parameters the host understands may reach the voice adapters.
// No URLs, headers, commands or arbitrary request templates come from a schema.
export type SpeechProfile =
  | { format: "whisper-json" }
  | {
      format: "aura-mp3"
      speakers: string[]
      speaker: string
      language: string
      maxChars: number
    }

type Row = Record<string, unknown>
function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : {}
}

export function validSpeechProfile(
  kind: string,
  id: string,
  value: unknown,
): value is SpeechProfile {
  if (
    !/^@cf\/[a-z0-9_-]+\/[a-z0-9][a-z0-9._-]*$/i.test(id) ||
    id.includes("..") ||
    id.length > 256
  )
    return false
  const v = object(value)
  if (kind === "stt")
    return v.format === "whisper-json" && Object.keys(v).length === 1
  return (
    kind === "tts" &&
    v.format === "aura-mp3" &&
    Object.keys(v).length === 5 &&
    typeof v.language === "string" &&
    /^[a-z]{2}$/.test(v.language) &&
    Array.isArray(v.speakers) &&
    v.speakers.length <= 128 &&
    v.speakers.every(
      (s) => typeof s === "string" && /^[a-z0-9_-]{1,48}$/i.test(s),
    ) &&
    new Set(v.speakers).size === v.speakers.length &&
    v.speakers.includes(v.speaker) &&
    typeof v.maxChars === "number" &&
    Number.isSafeInteger(v.maxChars) &&
    v.maxChars > 0 &&
    v.maxChars <= 4000
  )
}

function requiresOnly(input: Row, fields: string[]) {
  return (
    input.type === "object" &&
    (input.required === undefined ||
      (Array.isArray(input.required) &&
        input.required.every((name) => fields.includes(name)))) &&
    !["oneOf", "anyOf", "allOf", "if", "$ref", "dependentRequired"].some(
      (key) => key in input,
    )
  )
}

function accepts(schema: unknown, ...values: (string | number)[]) {
  const field = object(schema)
  return (
    Array.isArray(field.enum) &&
    values.every((value) => (field.enum as unknown[]).includes(value))
  )
}

export function matchSpeechSchema(
  kind: "stt" | "tts",
  id: string,
  schema: unknown,
): SpeechProfile | undefined {
  const root = object(schema)
  const { input, output } = object(root.result ?? root)
  const body = object(input)
  const fields = object(body.properties)
  const result = object(output)
  if (kind === "stt") {
    // Do not infer raw bytes, query options, or WebSocket support from ASR.
    const audio = object(fields.audio)
    if (
      !requiresOnly(body, ["audio", "vad_filter"]) ||
      audio.type !== "string" ||
      !(audio.contentEncoding === "base64" || audio.format === "byte") ||
      object(fields.vad_filter).type !== "boolean" ||
      object(fields.language).type !== "string" ||
      result.type !== "object" ||
      object(object(result.properties).text).type !== "string"
    )
      return
    const profile = { format: "whisper-json" }
    return validSpeechProfile(kind, id, profile) ? profile : undefined
  }

  // A short request uses MP3. Chunked speech needs headerless 16 kHz PCM.
  const text = object(fields.text)
  const speaker = object(fields.speaker)
  const sample = object(fields.sample_rate)
  if (
    !requiresOnly(body, ["text", "speaker", "encoding"]) ||
    text.type !== "string" ||
    speaker.type !== "string" ||
    !accepts(fields.encoding, "mp3", "linear16") ||
    !accepts(fields.container, "none") ||
    !(sample.type === "number" || sample.type === "integer") ||
    (sample.enum !== undefined && !accepts(sample, 16000)) ||
    (typeof sample.minimum === "number" && sample.minimum > 16000) ||
    (typeof sample.maximum === "number" && sample.maximum < 16000) ||
    result.type !== "string" ||
    result.format !== "binary" ||
    (result.contentMediaType !== undefined &&
      result.contentMediaType !== "audio/mpeg")
  )
    return
  const profile = {
    format: "aura-mp3",
    speakers: speaker.enum,
    speaker: speaker.default,
    language: object(fields.language).const ?? /-([a-z]{2})$/.exec(id)?.[1],
    maxChars: text.maxLength ?? 2000,
  }
  return validSpeechProfile(kind, id, profile) ? profile : undefined
}
