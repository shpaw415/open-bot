import {
  extractFilepathRefs,
  FILE_NOT_FOUND_MESSAGE,
  FILEPATH_PREFIX,
} from "./manifest"
import type {
  IntentDescriptor,
  IntentFormat,
  IntentFormatChoice,
  IntentFormatSpec,
  IntentHandlerSpec,
  IntentKind,
  IntentListFilter,
  IntentMimeFormat,
  IntentPayload,
  IntentReceipt,
  JsonValue,
} from "./sdk"

export const INTENT_MAX_BYTES = 65_536
export const INTENT_MAX_DEPTH = 32
export const INTENT_OFFERS_MAX = 8
export const INTENT_MIME_TYPES_MAX = 16
export const INTENT_DESCRIPTION_MAX = 160
export const INTENT_TITLE_MAX = 200
export const INTENT_SHORT_TEXT_MAX = 256
export const INTENT_URL_MAX = 2048
export const INTENT_TABLE_COLUMNS_MAX = 64
export const INTENT_TABLE_COLUMN_NAME_MAX = 128
export const INTENT_TABLE_ROWS_MAX = 1000
export const INTENT_FILE_REFS_MAX = 16

/**
 * Closed canonical intent registry.
 * Stability invariant: existing intent names and contracts are frozen for
 * long-term cross-plugin compatibility; only additive changes are allowed.
 */
export const INTENT_KINDS = [
  "data.open",
  "data.import",
  "data.edit",
  "data.convert",
  "data.pick",
] as const satisfies readonly IntentKind[]

/**
 * Closed canonical format registry.
 * Stability invariant: every format maps to one immutable closed-key payload
 * shape enforced by the host. Existing fields are never renamed or retyped.
 */
export const INTENT_FORMATS = [
  "text/plain",
  "text/markdown",
  "text/html",
  "text/csv",
  "text/code",
  "data/table",
  "data/json",
  "link/url",
  "media/data-url",
  "file/ref",
  "file/refs",
] as const satisfies readonly IntentFormat[]

export const INTENT_MIME_FORMATS = [
  "media/data-url",
  "file/ref",
  "file/refs",
] as const satisfies readonly IntentMimeFormat[]

const INTENT_KIND_SET = new Set<string>(INTENT_KINDS)
const INTENT_FORMAT_SET = new Set<string>(INTENT_FORMATS)
const INTENT_MIME_FORMAT_SET = new Set<string>(INTENT_MIME_FORMATS)

export const INTENT_MIME_PATTERN =
  /^[a-z][a-z0-9.+-]{0,31}\/(?:\*|[a-z0-9][a-z0-9.+-]{0,63})$/
export const INTENT_MIME_EXACT_PATTERN =
  /^[a-z][a-z0-9.+-]{0,31}\/[a-z0-9][a-z0-9.+-]{0,63}$/
export const INTENT_LANGUAGE_PATTERN = /^[a-z0-9][a-z0-9+#._-]{0,31}$/
const DATA_URL_RE =
  /^data:([a-z][a-z0-9.+-]*\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i

export const INTENT_EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".stl": "model/stl",
  ".sql": "application/sql",
  ".diff": "text/x-diff",
  ".patch": "text/x-diff",
}

export type NormalizedIntentSpec = {
  description?: string
  accepts: IntentFormatSpec[]
  produces: IntentFormatSpec[]
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: "apps_invalid" | "apps_invalid_payload" | "file_not_found"; message: string }

export function isIntentKind(value: unknown): value is IntentKind {
  return typeof value === "string" && INTENT_KIND_SET.has(value)
}

export function isIntentFormat(value: unknown): value is IntentFormat {
  return typeof value === "string" && INTENT_FORMAT_SET.has(value)
}

export function isIntentMimeFormat(value: unknown): value is IntentMimeFormat {
  return typeof value === "string" && INTENT_MIME_FORMAT_SET.has(value)
}

export function intentNeedsAccepts(intent: IntentKind): boolean {
  return intent !== "data.pick"
}

export function intentReturnsPayload(intent: IntentKind): boolean {
  return intent === "data.edit" || intent === "data.convert" || intent === "data.pick"
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allow = new Set(allowed)
  for (const key of Object.keys(obj)) {
    if (!allow.has(key)) return false
  }
  return true
}

/**
 * Bound and serialize a plain JSON value (rejects cycles, shared subtrees over
 * budget, sparse arrays, non-finite numbers, and non-plain objects).
 */
export function snapshotIntentJson(value: unknown, maxBytes = INTENT_MAX_BYTES): string | null {
  let budget = maxBytes
  function valid(node: unknown, depth: number): boolean {
    if (--budget < 0 || depth > INTENT_MAX_DEPTH) return false
    if (typeof node === "string") {
      budget -= node.length
      return budget >= 0
    }
    if (node === null || typeof node === "boolean" || Number.isFinite(node)) return true
    if (typeof node !== "object") return false
    if (Array.isArray(node)) {
      if (node.length > budget || Object.keys(node).length !== node.length) return false
      for (const item of node) if (!valid(item, depth + 1)) return false
    } else {
      if (!isPlainObject(node)) return false
      for (const key of Object.keys(node)) {
        budget -= key.length
        if (!valid(node[key], depth + 1)) return false
      }
    }
    return true
  }
  if (!valid(value, 0)) return null
  const json = JSON.stringify(value)
  return new TextEncoder().encode(json).length <= maxBytes ? json : null
}

export function inferIntentFileMime(filepathRef: string): string | null {
  const raw = filepathRef.startsWith(FILEPATH_PREFIX)
    ? filepathRef.slice(FILEPATH_PREFIX.length)
    : filepathRef
  const base = raw.split(/[\\/]/).pop() ?? ""
  const dot = base.lastIndexOf(".")
  if (dot <= 0) return null
  const ext = base.slice(dot).toLowerCase()
  return INTENT_EXT_TO_MIME[ext] ?? null
}

export function mimeMatchesPattern(mime: string, pattern: string): boolean {
  const m = mime.toLowerCase()
  const p = pattern.toLowerCase()
  if (m === p) return true
  if (p.endsWith("/*")) {
    const major = p.slice(0, -1)
    return m.startsWith(major)
  }
  return false
}

function intersectMimePatternLists(
  left: readonly string[],
  right: readonly string[],
): string[] {
  const out: string[] = []
  const add = (token: string) => {
    if (!out.includes(token)) out.push(token)
  }
  for (const a of left) {
    for (const b of right) {
      if (a === b) add(a)
      else if (a.endsWith("/*") && mimeMatchesPattern(b, a)) add(b)
      else if (b.endsWith("/*") && mimeMatchesPattern(a, b)) add(a)
    }
  }
  return out
}

export function normalizeIntentFormatSpecs(
  raw: unknown,
  label: string,
): ValidationResult<IntentFormatSpec[]> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > INTENT_FORMATS.length) {
    return {
      ok: false,
      code: "apps_invalid",
      message: `${label} must be a non-empty list of canonical intent formats`,
    }
  }
  const seen = new Set<IntentFormat>()
  const specs: IntentFormatSpec[] = []
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (!isIntentFormat(entry)) {
        return {
          ok: false,
          code: "apps_invalid",
          message: `Unknown intent format in ${label}`,
        }
      }
      if (seen.has(entry)) {
        return {
          ok: false,
          code: "apps_invalid",
          message: `Duplicate intent format "${entry}" in ${label}`,
        }
      }
      seen.add(entry)
      specs.push({ format: entry })
      continue
    }
    if (!isPlainObject(entry) || !hasOnlyKeys(entry, ["format", "mimeTypes"])) {
      return {
        ok: false,
        code: "apps_invalid",
        message: `Invalid format spec in ${label}`,
      }
    }
    if (!isIntentFormat(entry.format)) {
      return {
        ok: false,
        code: "apps_invalid",
        message: `Unknown intent format in ${label}`,
      }
    }
    if (seen.has(entry.format)) {
      return {
        ok: false,
        code: "apps_invalid",
        message: `Duplicate intent format "${entry.format}" in ${label}`,
      }
    }
    let mimeTypes: string[] | undefined
    if (entry.mimeTypes !== undefined) {
      if (!isIntentMimeFormat(entry.format)) {
        return {
          ok: false,
          code: "apps_invalid",
          message: `mimeTypes is only allowed on media/data-url, file/ref, and file/refs`,
        }
      }
      if (
        !Array.isArray(entry.mimeTypes) ||
        entry.mimeTypes.length === 0 ||
        entry.mimeTypes.length > INTENT_MIME_TYPES_MAX
      ) {
        return {
          ok: false,
          code: "apps_invalid",
          message: `mimeTypes must contain 1..${INTENT_MIME_TYPES_MAX} MIME patterns`,
        }
      }
      const normalizedMimes: string[] = []
      for (const mime of entry.mimeTypes) {
        if (typeof mime !== "string" || !INTENT_MIME_PATTERN.test(mime)) {
          return {
            ok: false,
            code: "apps_invalid",
            message: `Invalid MIME pattern in ${label}`,
          }
        }
        if (normalizedMimes.includes(mime)) {
          return {
            ok: false,
            code: "apps_invalid",
            message: `Duplicate MIME pattern "${mime}" in ${label}`,
          }
        }
        normalizedMimes.push(mime)
      }
      mimeTypes = normalizedMimes
    }
    seen.add(entry.format)
    specs.push(
      mimeTypes && isIntentMimeFormat(entry.format)
        ? { format: entry.format, mimeTypes }
        : { format: entry.format },
    )
  }
  return { ok: true, value: specs }
}

export function validateIntentHandlerSpec(
  intent: unknown,
  rawSpec: unknown,
): ValidationResult<NormalizedIntentSpec> {
  if (!isIntentKind(intent)) {
    return {
      ok: false,
      code: "apps_invalid",
      message: `Unknown intent. Expected one of ${INTENT_KINDS.join(", ")}`,
    }
  }
  if (!isPlainObject(rawSpec)) {
    return {
      ok: false,
      code: "apps_invalid",
      message: "Intent handler options must be an object",
    }
  }
  const allowedKeys =
    intent === "data.pick"
      ? ["description", "produces"]
      : intent === "data.open" || intent === "data.import"
        ? ["description", "accepts"]
        : ["description", "accepts", "produces"]
  if (!hasOnlyKeys(rawSpec, allowedKeys)) {
    return {
      ok: false,
      code: "apps_invalid",
      message: `Invalid option key for intent "${intent}"`,
    }
  }
  let description: string | undefined
  if (rawSpec.description !== undefined) {
    if (
      typeof rawSpec.description !== "string" ||
      !rawSpec.description.trim() ||
      rawSpec.description.length > INTENT_DESCRIPTION_MAX
    ) {
      return {
        ok: false,
        code: "apps_invalid",
        message: `description must be a non-empty string up to ${INTENT_DESCRIPTION_MAX} chars`,
      }
    }
    description = rawSpec.description.trim()
  }

  let accepts: IntentFormatSpec[] = []
  let produces: IntentFormatSpec[] = []

  if (intentNeedsAccepts(intent)) {
    const parsedAccepts = normalizeIntentFormatSpecs(rawSpec.accepts, "accepts")
    if (!parsedAccepts.ok) return parsedAccepts
    accepts = parsedAccepts.value
  }

  if (intent === "data.pick" || intent === "data.convert") {
    const parsedProduces = normalizeIntentFormatSpecs(rawSpec.produces, "produces")
    if (!parsedProduces.ok) return parsedProduces
    produces = parsedProduces.value
  } else if (intent === "data.edit") {
    if (rawSpec.produces !== undefined) {
      const parsedProduces = normalizeIntentFormatSpecs(rawSpec.produces, "produces")
      if (!parsedProduces.ok) return parsedProduces
      produces = parsedProduces.value
    } else {
      produces = accepts.map((spec) =>
        spec.mimeTypes ? { format: spec.format, mimeTypes: [...spec.mimeTypes] } : { format: spec.format },
      )
    }
  }

  return {
    ok: true,
    value: description ? { description, accepts, produces } : { accepts, produces },
  }
}

function optionalBoundedString(
  obj: Record<string, unknown>,
  key: string,
  max: number,
): string | null | undefined {
  const val = obj[key]
  if (val === undefined) return undefined
  if (typeof val !== "string" || val.length > max) return null
  return val
}

function validateFileRefItem(
  raw: unknown,
): ValidationResult<{ path: `filepath:/${string}`; mime?: string; filename?: string }> {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, ["path", "mime", "filename"])) {
    return {
      ok: false,
      code: "apps_invalid_payload",
      message: "file/ref data must contain only path, optional mime, and optional filename",
    }
  }
  if (typeof raw.path !== "string" || !raw.path.startsWith(FILEPATH_PREFIX)) {
    return {
      ok: false,
      code: "file_not_found",
      message: FILE_NOT_FOUND_MESSAGE,
    }
  }
  const refs = extractFilepathRefs(raw.path, 1)
  if (refs.invalid || refs.refs.length !== 1) {
    return {
      ok: false,
      code: "file_not_found",
      message: FILE_NOT_FOUND_MESSAGE,
    }
  }
  let mime: string | undefined
  if (raw.mime !== undefined) {
    if (typeof raw.mime !== "string" || !INTENT_MIME_EXACT_PATTERN.test(raw.mime)) {
      return {
        ok: false,
        code: "apps_invalid_payload",
        message: "file/ref mime must be a lowercase exact MIME type (e.g. application/pdf)",
      }
    }
    mime = raw.mime
  }
  const filename = optionalBoundedString(raw, "filename", INTENT_SHORT_TEXT_MAX)
  if (filename === null) {
    return {
      ok: false,
      code: "apps_invalid_payload",
      message: `file/ref filename must be a string up to ${INTENT_SHORT_TEXT_MAX} chars`,
    }
  }
  const out: { path: `filepath:/${string}`; mime?: string; filename?: string } = {
    path: raw.path as `filepath:/${string}`,
  }
  if (mime !== undefined) out.mime = mime
  if (filename !== undefined) out.filename = filename
  return { ok: true, value: out }
}

/**
 * Strictly validate one canonical IntentPayload ({ format, data }) with
 * closed keys, strict field types, and bounded JSON serialization.
 */
export function validateIntentPayload(
  raw: unknown,
  maxBytes = INTENT_MAX_BYTES,
): ValidationResult<IntentPayload> {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, ["format", "data"])) {
    return {
      ok: false,
      code: "apps_invalid_payload",
      message: "Intent payload must be { format, data } with no extra keys",
    }
  }
  if (!isIntentFormat(raw.format)) {
    return {
      ok: false,
      code: "apps_invalid_payload",
      message: "Unknown intent format",
    }
  }
  const data = raw.data
  if (!isPlainObject(data)) {
    return {
      ok: false,
      code: "apps_invalid_payload",
      message: `Payload data for "${raw.format}" must be a plain object`,
    }
  }

  let cleanData: Record<string, unknown>
  switch (raw.format) {
    case "text/plain": {
      if (!hasOnlyKeys(data, ["text", "title"]) || typeof data.text !== "string") {
        return { ok: false, code: "apps_invalid_payload", message: "text/plain requires { text: string, title?: string }" }
      }
      const title = optionalBoundedString(data, "title", INTENT_TITLE_MAX)
      if (title === null) return { ok: false, code: "apps_invalid_payload", message: "Invalid title" }
      cleanData = title !== undefined ? { text: data.text, title } : { text: data.text }
      break
    }
    case "text/markdown": {
      if (!hasOnlyKeys(data, ["markdown", "title"]) || typeof data.markdown !== "string") {
        return { ok: false, code: "apps_invalid_payload", message: "text/markdown requires { markdown: string, title?: string }" }
      }
      const title = optionalBoundedString(data, "title", INTENT_TITLE_MAX)
      if (title === null) return { ok: false, code: "apps_invalid_payload", message: "Invalid title" }
      cleanData = title !== undefined ? { markdown: data.markdown, title } : { markdown: data.markdown }
      break
    }
    case "text/html": {
      if (!hasOnlyKeys(data, ["html", "title"]) || typeof data.html !== "string") {
        return { ok: false, code: "apps_invalid_payload", message: "text/html requires { html: string, title?: string }" }
      }
      const title = optionalBoundedString(data, "title", INTENT_TITLE_MAX)
      if (title === null) return { ok: false, code: "apps_invalid_payload", message: "Invalid title" }
      cleanData = title !== undefined ? { html: data.html, title } : { html: data.html }
      break
    }
    case "text/csv": {
      if (
        !hasOnlyKeys(data, ["csv", "delimiter", "hasHeader", "title"]) ||
        typeof data.csv !== "string"
      ) {
        return { ok: false, code: "apps_invalid_payload", message: "text/csv requires { csv: string, delimiter?, hasHeader?, title? }" }
      }
      if (
        data.delimiter !== undefined &&
        data.delimiter !== "," &&
        data.delimiter !== ";" &&
        data.delimiter !== "\t"
      ) {
        return { ok: false, code: "apps_invalid_payload", message: "text/csv delimiter must be ',', ';', or '\\t'" }
      }
      if (data.hasHeader !== undefined && typeof data.hasHeader !== "boolean") {
        return { ok: false, code: "apps_invalid_payload", message: "text/csv hasHeader must be boolean" }
      }
      const title = optionalBoundedString(data, "title", INTENT_TITLE_MAX)
      if (title === null) return { ok: false, code: "apps_invalid_payload", message: "Invalid title" }
      cleanData = { csv: data.csv }
      if (data.delimiter !== undefined) cleanData.delimiter = data.delimiter
      if (data.hasHeader !== undefined) cleanData.hasHeader = data.hasHeader
      if (title !== undefined) cleanData.title = title
      break
    }
    case "text/code": {
      if (
        !hasOnlyKeys(data, ["code", "language", "filename"]) ||
        typeof data.code !== "string"
      ) {
        return { ok: false, code: "apps_invalid_payload", message: "text/code requires { code: string, language?, filename? }" }
      }
      if (
        data.language !== undefined &&
        (typeof data.language !== "string" || !INTENT_LANGUAGE_PATTERN.test(data.language))
      ) {
        return { ok: false, code: "apps_invalid_payload", message: "Invalid text/code language token" }
      }
      const filename = optionalBoundedString(data, "filename", INTENT_SHORT_TEXT_MAX)
      if (filename === null) return { ok: false, code: "apps_invalid_payload", message: "Invalid filename" }
      cleanData = { code: data.code }
      if (data.language !== undefined) cleanData.language = data.language
      if (filename !== undefined) cleanData.filename = filename
      break
    }
    case "data/table": {
      if (
        !hasOnlyKeys(data, ["columns", "rows", "title"]) ||
        !Array.isArray(data.columns) ||
        !Array.isArray(data.rows)
      ) {
        return { ok: false, code: "apps_invalid_payload", message: "data/table requires { columns: string[], rows: primitive[][], title? }" }
      }
      if (data.columns.length === 0 || data.columns.length > INTENT_TABLE_COLUMNS_MAX) {
        return { ok: false, code: "apps_invalid_payload", message: `data/table requires 1..${INTENT_TABLE_COLUMNS_MAX} columns` }
      }
      const columns: string[] = []
      for (const col of data.columns) {
        if (typeof col !== "string" || !col.trim() || col.length > INTENT_TABLE_COLUMN_NAME_MAX) {
          return { ok: false, code: "apps_invalid_payload", message: "data/table columns must be non-empty strings" }
        }
        columns.push(col)
      }
      if (data.rows.length > INTENT_TABLE_ROWS_MAX) {
        return { ok: false, code: "apps_invalid_payload", message: `data/table supports at most ${INTENT_TABLE_ROWS_MAX} rows` }
      }
      const rows: (string | number | boolean | null)[][] = []
      for (const row of data.rows) {
        if (!Array.isArray(row) || row.length !== columns.length || Object.keys(row).length !== row.length) {
          return { ok: false, code: "apps_invalid_payload", message: "Every data/table row must match columns.length" }
        }
        const cleanRow: (string | number | boolean | null)[] = []
        for (const cell of row) {
          if (
            cell !== null &&
            typeof cell !== "string" &&
            typeof cell !== "boolean" &&
            !(typeof cell === "number" && Number.isFinite(cell))
          ) {
            return { ok: false, code: "apps_invalid_payload", message: "data/table cells must be string, finite number, boolean, or null" }
          }
          cleanRow.push(cell)
        }
        rows.push(cleanRow)
      }
      const title = optionalBoundedString(data, "title", INTENT_TITLE_MAX)
      if (title === null) return { ok: false, code: "apps_invalid_payload", message: "Invalid title" }
      cleanData = title !== undefined ? { columns, rows, title } : { columns, rows }
      break
    }
    case "data/json": {
      if (!hasOnlyKeys(data, ["value", "title"]) || !("value" in data)) {
        return { ok: false, code: "apps_invalid_payload", message: "data/json requires { value: JsonValue, title?: string }" }
      }
      const title = optionalBoundedString(data, "title", INTENT_TITLE_MAX)
      if (title === null) return { ok: false, code: "apps_invalid_payload", message: "Invalid title" }
      cleanData = title !== undefined ? { value: data.value, title } : { value: data.value }
      break
    }
    case "link/url": {
      if (!hasOnlyKeys(data, ["url", "title", "description"]) || typeof data.url !== "string") {
        return { ok: false, code: "apps_invalid_payload", message: "link/url requires { url: string, title?, description? }" }
      }
      if (!data.url || data.url.length > INTENT_URL_MAX) {
        return { ok: false, code: "apps_invalid_payload", message: "Invalid URL length" }
      }
      let parsedUrl: URL
      try {
        parsedUrl = new URL(data.url)
      } catch {
        return { ok: false, code: "apps_invalid_payload", message: "Invalid URL syntax" }
      }
      if (
        parsedUrl.protocol !== "https:" &&
        parsedUrl.protocol !== "http:" &&
        parsedUrl.protocol !== "mailto:"
      ) {
        return { ok: false, code: "apps_invalid_payload", message: "link/url only allows http:, https:, or mailto: URLs" }
      }
      const title = optionalBoundedString(data, "title", INTENT_TITLE_MAX)
      const description = optionalBoundedString(data, "description", INTENT_SHORT_TEXT_MAX)
      if (title === null || description === null) {
        return { ok: false, code: "apps_invalid_payload", message: "Invalid title or description" }
      }
      cleanData = { url: data.url }
      if (title !== undefined) cleanData.title = title
      if (description !== undefined) cleanData.description = description
      break
    }
    case "media/data-url": {
      if (
        !hasOnlyKeys(data, ["dataUrl", "mime", "filename", "alt"]) ||
        typeof data.dataUrl !== "string" ||
        typeof data.mime !== "string"
      ) {
        return { ok: false, code: "apps_invalid_payload", message: "media/data-url requires { dataUrl: string, mime: string, filename?, alt? }" }
      }
      if (!INTENT_MIME_EXACT_PATTERN.test(data.mime)) {
        return { ok: false, code: "apps_invalid_payload", message: "media/data-url mime must be a lowercase exact MIME type" }
      }
      const match = data.dataUrl.length <= maxBytes && data.dataUrl.match(DATA_URL_RE)
      // A canonical round trip also checks the unused bits of the final byte.
      if (!match || match[1]!.toLowerCase() !== data.mime ||
          match[2]!.length % 4 !== 0 || btoa(atob(match[2]!)) !== match[2]) {
        return { ok: false, code: "apps_invalid_payload", message: "media/data-url must be a valid base64 data: URL matching mime" }
      }
      const filename = optionalBoundedString(data, "filename", INTENT_SHORT_TEXT_MAX)
      const alt = optionalBoundedString(data, "alt", INTENT_SHORT_TEXT_MAX)
      if (filename === null || alt === null) {
        return { ok: false, code: "apps_invalid_payload", message: "Invalid filename or alt" }
      }
      cleanData = { dataUrl: data.dataUrl, mime: data.mime }
      if (filename !== undefined) cleanData.filename = filename
      if (alt !== undefined) cleanData.alt = alt
      break
    }
    case "file/ref": {
      const checked = validateFileRefItem(data)
      if (!checked.ok) return checked
      cleanData = checked.value
      break
    }
    case "file/refs": {
      if (!hasOnlyKeys(data, ["files"]) || !Array.isArray(data.files)) {
        return { ok: false, code: "apps_invalid_payload", message: "file/refs requires { files: FileRef[] }" }
      }
      if (data.files.length === 0 || data.files.length > INTENT_FILE_REFS_MAX) {
        return { ok: false, code: "apps_invalid_payload", message: `file/refs requires 1..${INTENT_FILE_REFS_MAX} files` }
      }
      const files: { path: `filepath:/${string}`; mime?: string; filename?: string }[] = []
      for (const item of data.files) {
        const checked = validateFileRefItem(item)
        if (!checked.ok) return checked
        files.push(checked.value)
      }
      cleanData = { files }
      break
    }
  }

  const normalized = { format: raw.format, data: cleanData } as IntentPayload
  const json = snapshotIntentJson(normalized, maxBytes)
  if (json === null) {
    return {
      ok: false,
      code: "apps_invalid_payload",
      message: `Intent payload must be valid JSON within ${maxBytes} bytes`,
    }
  }
  return { ok: true, value: JSON.parse(json) as IntentPayload }
}

export function validateIntentReceipt(raw: unknown): ValidationResult<IntentReceipt> {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, ["ok", "count", "summary"])) {
    return {
      ok: false,
      code: "apps_invalid_payload",
      message: "Intent receipt must be { ok: true, count?: number, summary?: string }",
    }
  }
  if (raw.ok !== true) {
    return { ok: false, code: "apps_invalid_payload", message: "Intent receipt ok must be true" }
  }
  const out: IntentReceipt = { ok: true }
  if (raw.count !== undefined) {
    if (typeof raw.count !== "number" || !Number.isSafeInteger(raw.count) || raw.count < 0) {
      return { ok: false, code: "apps_invalid_payload", message: "Intent receipt count must be a non-negative integer" }
    }
    out.count = raw.count
  }
  if (raw.summary !== undefined) {
    if (typeof raw.summary !== "string" || raw.summary.length > INTENT_TITLE_MAX) {
      return { ok: false, code: "apps_invalid_payload", message: `Intent receipt summary must be a string up to ${INTENT_TITLE_MAX} chars` }
    }
    out.summary = raw.summary
  }
  return { ok: true, value: out }
}

export function validatePickInput(raw: unknown): ValidationResult<{ prompt?: string }> {
  if (raw === undefined) return { ok: true, value: {} }
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, ["prompt"])) {
    return { ok: false, code: "apps_invalid", message: "data.pick input only accepts optional { prompt }" }
  }
  if (raw.prompt !== undefined) {
    if (typeof raw.prompt !== "string" || raw.prompt.length > INTENT_TITLE_MAX) {
      return { ok: false, code: "apps_invalid", message: `prompt must be a string up to ${INTENT_TITLE_MAX} chars` }
    }
    return { ok: true, value: { prompt: raw.prompt } }
  }
  return { ok: true, value: {} }
}

export function payloadMatchesFormatSpec(
  payload: IntentPayload,
  spec: IntentFormatSpec,
): boolean {
  if (payload.format !== spec.format) return false
  if (!spec.mimeTypes || spec.mimeTypes.length === 0) return true
  if (payload.format === "media/data-url") {
    return spec.mimeTypes.some((pattern) => mimeMatchesPattern(payload.data.mime, pattern))
  }
  if (payload.format === "file/ref") {
    const mime = payload.data.mime ?? inferIntentFileMime(payload.data.path)
    return !!mime && spec.mimeTypes.some((pattern) => mimeMatchesPattern(mime, pattern))
  }
  if (payload.format === "file/refs") {
    return payload.data.files.every((file) => {
      const mime = file.mime ?? inferIntentFileMime(file.path)
      return !!mime && spec.mimeTypes!.some((pattern) => mimeMatchesPattern(mime, pattern))
    })
  }
  return true
}

/**
 * Intersect two format-spec lists, preserving the preference order of `preferred`.
 */
export function intersectFormatSpecs(
  preferred: readonly IntentFormatSpec[],
  allowed: readonly IntentFormatSpec[],
): IntentFormatSpec[] {
  const byFormat = new Map<IntentFormat, IntentFormatSpec>()
  for (const spec of allowed) byFormat.set(spec.format, spec)
  const out: IntentFormatSpec[] = []
  for (const left of preferred) {
    const right = byFormat.get(left.format)
    if (!right) continue
    if (!left.mimeTypes && !right.mimeTypes) {
      out.push({ format: left.format })
    } else if (isIntentMimeFormat(left.format)) {
      if (left.mimeTypes && !right.mimeTypes) {
        out.push({ format: left.format, mimeTypes: [...left.mimeTypes] })
      } else if (!left.mimeTypes && right.mimeTypes) {
        out.push({ format: left.format, mimeTypes: [...right.mimeTypes] })
      } else if (left.mimeTypes && right.mimeTypes) {
        const mimes = intersectMimePatternLists(left.mimeTypes, right.mimeTypes)
        if (mimes.length > 0) out.push({ format: left.format, mimeTypes: mimes })
      }
    }
  }
  return out
}

export function formatSpecMatchesFilter(
  specs: readonly IntentFormatSpec[],
  filter: IntentFormat | { format: IntentMimeFormat; mime?: string },
): boolean {
  const format = typeof filter === "string" ? filter : filter.format
  const mime = typeof filter === "string" ? undefined : filter.mime
  const spec = specs.find((item) => item.format === format)
  if (!spec) return false
  if (!mime || !spec.mimeTypes) return true
  if (mime.endsWith("/*")) {
    return intersectMimePatternLists([mime], spec.mimeTypes).length > 0
  }
  return spec.mimeTypes.some((pattern) => mimeMatchesPattern(mime, pattern))
}

export function validateIntentListFilter(raw: unknown): ValidationResult<IntentListFilter> {
  if (raw === undefined) return { ok: true, value: {} }
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, ["intent", "accepts", "produces", "pluginId", "app"])) {
    return { ok: false, code: "apps_invalid", message: "Invalid listIntents filter" }
  }
  const clean: IntentListFilter = {}
  if (raw.intent !== undefined) {
    if (!isIntentKind(raw.intent)) {
      return { ok: false, code: "apps_invalid", message: "Unknown intent" }
    }
    clean.intent = raw.intent
  }
  const parseFormatFilter = (
    value: unknown,
    name: string,
  ): ValidationResult<IntentFormat | { format: IntentMimeFormat; mime?: string }> => {
    if (typeof value === "string") {
      if (!isIntentFormat(value)) {
        return { ok: false, code: "apps_invalid", message: `Unknown format in ${name}` }
      }
      return { ok: true, value }
    }
    if (!isPlainObject(value) || !hasOnlyKeys(value, ["format", "mime"])) {
      return { ok: false, code: "apps_invalid", message: `Invalid ${name} filter` }
    }
    if (!isIntentMimeFormat(value.format)) {
      return { ok: false, code: "apps_invalid", message: `${name}.format must be media/data-url, file/ref, or file/refs` }
    }
    if (value.mime !== undefined) {
      if (typeof value.mime !== "string" || !INTENT_MIME_PATTERN.test(value.mime)) {
        return { ok: false, code: "apps_invalid", message: `Invalid MIME pattern in ${name}.mime` }
      }
      return { ok: true, value: { format: value.format, mime: value.mime } }
    }
    return { ok: true, value: { format: value.format } }
  }
  if (raw.accepts !== undefined) {
    const parsed = parseFormatFilter(raw.accepts, "accepts")
    if (!parsed.ok) return parsed
    clean.accepts = parsed.value
  }
  if (raw.produces !== undefined) {
    const parsed = parseFormatFilter(raw.produces, "produces")
    if (!parsed.ok) return parsed
    clean.produces = parsed.value
  }
  if (raw.pluginId !== undefined) {
    if (typeof raw.pluginId !== "string" || !raw.pluginId.trim() || raw.pluginId.length > 128) {
      return { ok: false, code: "apps_invalid", message: "Invalid pluginId filter" }
    }
    clean.pluginId = raw.pluginId.trim()
  }
  if (raw.app !== undefined) {
    if (typeof raw.app !== "string" || !raw.app.trim() || raw.app.length > 192 || !raw.app.includes(":")) {
      return { ok: false, code: "apps_invalid", message: "Invalid app filter" }
    }
    clean.app = raw.app.trim()
  }
  return { ok: true, value: clean }
}

export function descriptorMatchesFilter(
  desc: IntentDescriptor,
  filter: IntentListFilter,
): boolean {
  if (filter.intent && desc.intent !== filter.intent) return false
  if (filter.pluginId && desc.pluginId !== filter.pluginId) return false
  if (filter.app && desc.app !== filter.app) return false
  if (filter.accepts && !formatSpecMatchesFilter(desc.accepts, filter.accepts)) return false
  if (filter.produces && !formatSpecMatchesFilter(desc.produces, filter.produces)) return false
  return true
}

export type NegotiatedCandidate = {
  /** Matched input payload for open/import/edit/convert, or { prompt? } for pick. */
  input: IntentPayload | { prompt?: string }
  /** Negotiated input format (null for data.pick). */
  format: IntentFormat | null
  /** Negotiated allowed return formats (non-empty for edit/convert/pick; empty for open/import). */
  returns: IntentFormatSpec[]
}

export type ValidatedIntentRequest =
  | {
      intent: "data.open" | "data.import"
      offers: IntentPayload[]
      target?: string
    }
  | {
      intent: "data.edit"
      offers: IntentPayload[]
      returns?: IntentFormatSpec[]
      target?: string
    }
  | {
      intent: "data.convert"
      offers: IntentPayload[]
      returns: IntentFormatSpec[]
      target?: string
    }
  | {
      intent: "data.pick"
      prompt?: string
      returns: IntentFormatSpec[]
      target?: string
    }

export function validateIntentRequest(
  raw: unknown,
): ValidationResult<ValidatedIntentRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, code: "apps_invalid", message: "Intent request must be an object" }
  }
  if (!isIntentKind(raw.intent)) {
    return {
      ok: false,
      code: "apps_invalid",
      message: `Unknown intent. Expected one of ${INTENT_KINDS.join(", ")}`,
    }
  }
  let target: string | undefined
  if (raw.target !== undefined) {
    if (
      typeof raw.target !== "string" ||
      !raw.target.trim() ||
      raw.target.length > 192 ||
      !raw.target.includes(":")
    ) {
      return { ok: false, code: "apps_invalid", message: "target must be a canonical '<pluginId>:<tabId>' app id" }
    }
    target = raw.target.trim()
  }

  if (raw.intent === "data.pick") {
    if (!hasOnlyKeys(raw, ["intent", "prompt", "returns", "target"])) {
      return { ok: false, code: "apps_invalid", message: "Invalid key in data.pick request" }
    }
    const pickInput = validatePickInput(raw.prompt !== undefined ? { prompt: raw.prompt } : {})
    if (!pickInput.ok) return pickInput
    const returns = normalizeIntentFormatSpecs(raw.returns, "returns")
    if (!returns.ok) return returns
    return {
      ok: true,
      value: {
        intent: "data.pick",
        ...(pickInput.value.prompt !== undefined ? { prompt: pickInput.value.prompt } : {}),
        returns: returns.value,
        ...(target ? { target } : {}),
      },
    }
  }

  const allowedKeys =
    raw.intent === "data.open" || raw.intent === "data.import"
      ? ["intent", "payload", "offers", "target"]
      : ["intent", "payload", "offers", "returns", "target"]
  if (!hasOnlyKeys(raw, allowedKeys)) {
    return { ok: false, code: "apps_invalid", message: `Invalid key in ${raw.intent} request` }
  }
  const hasPayload = raw.payload !== undefined
  const hasOffers = raw.offers !== undefined
  if (hasPayload === hasOffers) {
    return {
      ok: false,
      code: "apps_invalid",
      message: `${raw.intent} requires exactly one of payload or offers`,
    }
  }

  const rawList = hasOffers ? raw.offers : [raw.payload]
  if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > INTENT_OFFERS_MAX) {
    return {
      ok: false,
      code: "apps_invalid",
      message: `offers must contain 1..${INTENT_OFFERS_MAX} canonical payloads`,
    }
  }
  if (snapshotIntentJson(rawList, INTENT_MAX_BYTES) === null) {
    return {
      ok: false,
      code: "apps_invalid_payload",
      message: `Intent payloads exceed ${INTENT_MAX_BYTES} bytes or contain invalid JSON`,
    }
  }
  const offers: IntentPayload[] = []
  const seenFormats = new Set<IntentFormat>()
  for (const item of rawList) {
    const validated = validateIntentPayload(item, INTENT_MAX_BYTES)
    if (!validated.ok) return validated
    if (seenFormats.has(validated.value.format)) {
      return {
        ok: false,
        code: "apps_invalid",
        message: `Duplicate offer format "${validated.value.format}"`,
      }
    }
    seenFormats.add(validated.value.format)
    offers.push(validated.value)
  }

  if (raw.intent === "data.open" || raw.intent === "data.import") {
    return {
      ok: true,
      value: { intent: raw.intent, offers, ...(target ? { target } : {}) },
    }
  }

  if (raw.intent === "data.convert") {
    const returns = normalizeIntentFormatSpecs(raw.returns, "returns")
    if (!returns.ok) return returns
    return {
      ok: true,
      value: {
        intent: "data.convert",
        offers,
        returns: returns.value,
        ...(target ? { target } : {}),
      },
    }
  }

  // data.edit
  let returns: IntentFormatSpec[] | undefined
  if (raw.returns !== undefined) {
    const parsedReturns = normalizeIntentFormatSpecs(raw.returns, "returns")
    if (!parsedReturns.ok) return parsedReturns
    returns = parsedReturns.value
  }
  return {
    ok: true,
    value: {
      intent: "data.edit",
      offers,
      ...(returns ? { returns } : {}),
      ...(target ? { target } : {}),
    },
  }
}

/**
 * Negotiate one receiver handler against a validated request.
 * Receiver's `accepts` order wins for input selection; sender's `returns` order
 * wins for output selection.
 */
export function negotiateIntentCandidate(
  receiverSpec: NormalizedIntentSpec,
  request: ValidatedIntentRequest,
): NegotiatedCandidate | null {
  if (request.intent === "data.pick") {
    const allowedReturns = intersectFormatSpecs(request.returns, receiverSpec.produces)
    if (allowedReturns.length === 0) return null
    return {
      input: request.prompt !== undefined ? { prompt: request.prompt } : {},
      format: null,
      returns: allowedReturns,
    }
  }

  // With default edit returns, each possible input implies a different
  // output. Prefer the first offer for which the whole exchange works.
  for (const accept of receiverSpec.accepts) {
    for (const input of request.offers) {
      if (!payloadMatchesFormatSpec(input, accept)) continue
      if (request.intent === "data.edit" || request.intent === "data.convert") {
        const returns = intersectFormatSpecs(
          request.returns ?? [{ format: input.format }],
          receiverSpec.produces,
        )
        if (!returns.length) continue
        return { input, format: input.format, returns }
      }
      return { input, format: input.format, returns: [] }
    }
  }
  return null
}

export function formatSpecSummary(specs: readonly IntentFormatSpec[]): string {
  return specs
    .map((s) => (s.mimeTypes?.length ? `${s.format}(${s.mimeTypes.join(",")})` : s.format))
    .join(", ")
}

export function collectPayloadFilepaths(
  payload: IntentPayload,
): { refs: string[]; invalid: boolean } {
  if (payload.format === "file/ref") {
    return extractFilepathRefs(payload.data.path)
  }
  if (payload.format === "file/refs") {
    return extractFilepathRefs(payload.data.files.map((f) => f.path))
  }
  return { refs: [], invalid: false }
}

export type {
  IntentDescriptor,
  IntentFormat,
  IntentFormatChoice,
  IntentFormatSpec,
  IntentHandlerSpec,
  IntentKind,
  IntentListFilter,
  IntentMimeFormat,
  IntentPayload,
  IntentReceipt,
  JsonValue,
}
