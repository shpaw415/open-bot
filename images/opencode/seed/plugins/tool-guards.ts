// Seed opencode plugin (copied by the entrypoint into
// ~/.config/opencode/plugins/ on every boot, where opencode auto-loads it).
// It enforces tool contracts the built-in tools only document, plus the
// bash deny policy (see bashDenial below):
//
// - write is read-first: overwriting a file that already exists and was
//   never read (or written) by THIS session throws, so a blind overwrite
//   cannot silently destroy content nobody in the session has seen. It is
//   also optimistic: if the file changed on disk since this session read
//   it (a parallel teammate's write), the write throws until re-read, so
//   read-modify-write races surface instead of silently clobbering.
//   Changed means the bytes or the size: a chown, a chmod or a touch that
//   leaves the content alone is not a change (#337).
// - grep with a file `path` searches that file: the built-in grep treats
//   `path` as a directory and ignored a file path, returning matches from
//   neighboring files. A file path is rewritten to its directory plus an
//   `include` of its basename, which is the same search expressed the way
//   the tool honors.
// - openviking_find / openviking_search output is bounded and annotated
//   (boundVikingFind below): OpenViking prints the stored abstract with no
//   cap, and for remember-written cards that abstract is the whole document.
// - the skills the model is shown follow the persona's scope, and lose
//   their file paths (trimSkillList below): opencode lists every skill it
//   knows in the system prompt, 716 on a desktop and nine tenths of it.
//
// ONE export only: opencode invokes every exported function as a plugin
// factory. When bashDenial was also exported, opencode 1.19.5 ran it as a
// "plugin", took its null return for hooks, and left Config null — every
// /provider + /provider/auth call then 500'd, so no provider or model
// could be listed or added. Helpers ride on the plugin export as
// properties (tests read them there), never as their own exports.
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  type Stats,
  statSync,
} from "node:fs"
import { basename, dirname, resolve } from "node:path"

type BeforeInput = { tool: string; sessionID: string; callID: string }
type BeforeOutput = { args: Record<string, unknown> }
type AfterInput = BeforeInput & { args: unknown }

// --- bash deny policy -------------------------------------------------------
// Field #5/#10/#55/#68/#69: the seed config's glob deny map matched the
// whole command string, so a SHA in an ob-thread message ("sha256:9224…"),
// a checksum argument, or prose concatenations ("prixselection" contains
// "xsel") were denied as if they were CDP/clipboard invocations. Globs
// cannot tell data from code; this guard tokenizes the command (quotes,
// substitutions, separators) and denies only real command words and real
// endpoint-shaped arguments. The config keeps only host-anchored port
// backstops in case this plugin ever fails to load.
const DENIED_COMMANDS = new Map<string, string>([
  ["xclip", "use ob-vnc paste instead"],
  ["xsel", "use ob-vnc paste instead"],
  ["blood-browser", "use ob-blood for isolated offline drafts"],
  ["google-chrome", "use ob-chrome or ob-app launch chrome instead"],
  ["google-chrome-stable", "use ob-chrome or ob-app launch chrome instead"],
  ["chromium", "use ob-chrome or ob-app launch chrome instead"],
  ["chromium-browser", "use ob-chrome or ob-app launch chrome instead"],
  ["vncdo", "use ob-vnc instead"],
  ["websockify", "the thread screen serves VNC already"],
  ["Xvfb", "the thread screen manages its own display"],
  ["x11vnc", "the thread screen manages its own display"],
])
const PREFIX_WORDS = new Set([
  "sudo",
  "env",
  "command",
  "builtin",
  "exec",
  "nohup",
  "nice",
  "time",
  "timeout",
])
const CDP_ENDPOINT =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):(922[2-9]|923[01])(?:[/?#].*)?$/i

type Token = { word: string } | { sep: true }

// Minimal shell tokenizer: quote removal with adjacent concatenation,
// $(...) and `...` become separator-bounded fresh command contexts (they
// execute even inside double quotes), other separators end a command.
function shellTokens(command: string): Token[] {
  const tokens: Token[] = []
  let word = ""
  const flush = () => {
    if (word) tokens.push({ word })
    word = ""
  }
  const sep = () => {
    flush()
    tokens.push({ sep: true })
  }
  type Frame =
    | { kind: "code" }
    | { kind: "single" }
    | { kind: "double" }
    | { kind: "backtick" }
    | { kind: "subst"; depth: number }
  const stack: Frame[] = [{ kind: "code" }]
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string
    const top = stack[stack.length - 1] as Frame
    if (top.kind === "single") {
      if (ch === "'") stack.pop()
      else word += ch
      continue
    }
    if (top.kind === "double") {
      if (ch === '"') {
        stack.pop()
      } else if (ch === "\\" && '$`"\\\n'.includes(command[i + 1] ?? "")) {
        word += command[i + 1]
        i++
      } else if (ch === "$" && command[i + 1] === "(") {
        sep()
        stack.push({ kind: "subst", depth: 1 })
        i++
      } else if (ch === "`") {
        sep()
        stack.push({ kind: "backtick" })
      } else {
        word += ch
      }
      continue
    }
    // Code contexts: top level, $(...) substitution, `...` substitution.
    if (ch === "'") {
      stack.push({ kind: "single" })
    } else if (ch === '"') {
      stack.push({ kind: "double" })
    } else if (ch === "`") {
      sep()
      if (top.kind === "backtick") stack.pop()
      else stack.push({ kind: "backtick" })
    } else if (ch === "$" && command[i + 1] === "(") {
      sep()
      stack.push({ kind: "subst", depth: 1 })
      i++
    } else if (ch === "(") {
      if (top.kind === "subst") top.depth++
      sep()
    } else if (ch === ")") {
      sep()
      if (top.kind === "subst" && --top.depth <= 0) stack.pop()
    } else if (" \t\r".includes(ch)) {
      flush()
    } else if (";|&<>\n".includes(ch)) {
      sep()
    } else if (ch === "\\" && i + 1 < command.length) {
      word += command[i + 1]
      i++
    } else {
      word += ch
    }
  }
  flush()
  return tokens
}

// Returns a compact denial reason, or null when the command is allowed.
// Not exported directly (see the single-export rule at the top).
function bashDenial(command: string): string | null {
  let commandPosition = true
  let skipNextWord = false
  for (const token of shellTokens(command)) {
    if ("sep" in token) {
      commandPosition = true
      skipNextWord = false
      continue
    }
    const value = token.word
    const cdp = CDP_ENDPOINT.exec(value)
    if (cdp)
      return `bash guard: direct CDP endpoint :${cdp[1]} is denied — use ob-chrome/ob-page instead`
    if (value.startsWith("--remote-debugging-port"))
      return "bash guard: --remote-debugging-port is denied — use ob-chrome/ob-page instead"
    if (value.includes("/devtools/") && /^[a-z][a-z0-9+.-]*:\/\//i.test(value))
      return "bash guard: direct DevTools websocket access is denied — use ob-chrome/ob-page instead"
    if (!commandPosition) continue
    if (skipNextWord) {
      skipNextWord = false
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) continue
    const base = value.slice(value.lastIndexOf("/") + 1)
    const hint = DENIED_COMMANDS.get(base)
    if (hint) return `bash guard: ${base} is denied — ${hint}`
    if (PREFIX_WORDS.has(base)) {
      // `timeout 5 xclip`: the duration word is not the command.
      if (base === "timeout") skipNextWord = true
      continue
    }
    commandPosition = false
  }
  return null
}

// #78: upstream apply_patch (opencode's built-in) applies each file section
// against the ORIGINAL file content, so two sections for one path silently
// keep only the last. Until upstream composes sections, reject repeated
// paths up front with the one-section-per-file workaround named.
function patchRepeatDenial(patchText: string): string | null {
  if (!patchText) return null
  const seen = new Set<string>()
  for (const line of patchText.split("\n")) {
    const m = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim())
    if (!m) continue
    const path = m[1].trim()
    if (seen.has(path)) {
      return `apply_patch: ${path} appears in more than one section — sections for the same file are applied against the original content, so only the last would survive and earlier edits are silently lost. Merge them into one section per file (or split into separate apply_patch calls).`
    }
    seen.add(path)
  }
  return null
}

// --- OpenViking find/search bounding ----------------------------------------
// #261 #224 #208 #189 #180 #181 #167 #171 (upstream family:
// volcengine/OpenViking#7413). The server renders every hit as
// `- [<type> <score>%] <uri>\n    <abstract>`, continuation lines unindented,
// where the abstract is the stored one with no cap — for a card written
// through remember it is the whole document — so `read_content: false,
// limit: 5` still returned 50-120 KB of unrelated bodies. opencode hands
// `tool.execute.after` the raw MCP CallToolResult of each MCP tool before
// its text parts are assembled (packages/opencode/src/session/tools.ts,
// 1.19.5), so this re-renders the text in place: abstracts are capped, a
// hit containing none of the query's identifier tokens shrinks to a short
// lead, and the header states exactMatch k/N — or `none`, which makes "no
// exact match" a first-class answer instead of five confident unrelated
// hits. Hits are marked and trimmed, never dropped; text that is not the
// server format passes through untouched.
const VIKING_FIND_TOOLS = new Set(["openviking_find", "openviking_search"])
const VIKING_HEAD = /^Found (\d+) item\(s\):\s*\n/
// The URI runs to the end of the line: real memory URIs contain spaces
// ("…/live preview setup.md"), and a space-free pattern silently dropped
// those hits as body text.
const VIKING_HIT = /^- \[([\w-]+) (\d+)%\] (viking:\/\/.+?)\s*$/
const VIKING_TRAILER = "Use the read tool to expand a URI."
const VIKING_NO_ABSTRACT = "(no abstract)"
const VIKING_ABSTRACT_MAX = 280
const VIKING_LEAD_MAX = 120
const VIKING_CONTENT_MAX = 4000
const VIKING_TOTAL_ABSTRACT = 6000
const VIKING_TOTAL_CONTENT = 16000
const VIKING_TOKENS_SHOWN = 8
// Sentence starters and question words (en/fr): capitalized like a proper
// noun, but never an identifier.
const NOT_IDENTIFIERS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "from",
  "by",
  "at",
  "is",
  "are",
  "was",
  "were",
  "be",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "how",
  "what",
  "where",
  "when",
  "why",
  "who",
  "which",
  "can",
  "could",
  "should",
  "would",
  "do",
  "does",
  "did",
  "find",
  "show",
  "list",
  "give",
  "tell",
  "please",
  "also",
  "about",
  "into",
  "than",
  "then",
  "them",
  "they",
  "have",
  "has",
  "had",
  "not",
  "but",
  "any",
  "some",
  "le",
  "la",
  "les",
  "des",
  "une",
  "et",
  "ou",
  "pour",
  "avec",
  "dans",
  "sur",
  "par",
  "est",
  "sont",
  "comment",
  "pourquoi",
  "quand",
  "quel",
  "quelle",
  "quels",
  "quelles",
  "cherche",
  "trouver",
  "donne",
  "affiche",
  "aussi",
  "avec",
])

type VikingHit = { kind: string; score: string; uri: string; body: string }
type VikingBounds = { readContent?: boolean; query?: string }

// Identifier tokens of a query: digit+letter mixes (R42, gpt4), acronyms
// (RPC, STATIC, PE), camelCase (sessionCommit), parts joined by -_. /
// (filons-pme-quebec-quotidien), and capitalized words that are not
// sentence starters (Miniflare, Cloudflare). Plain words are not
// identifiers, so a natural-language query earns no exactness marker.
function identifierTokens(query: string): string[] {
  const tokens: string[] = []
  for (const raw of query.split(/[\s,;:!?()"'“”‘’|[\]{}<>]+/)) {
    const token = raw.replace(/^[-_./]+|[-_./]+$/g, "")
    if (token.length < 2 || tokens.includes(token)) continue
    const parts = token
      .split(/[-_./]+/)
      .filter((part) => /[A-Za-z0-9]/.test(part))
    const acronym = /[A-Z]{2,}/.test(token)
    const alnum = /\d/.test(token) && /[A-Za-z]/.test(token)
    const camel = /[a-z][A-Z]/.test(token)
    const joined = /[-_./]/.test(token) && parts.length >= 2
    const proper =
      /^[A-Z]/.test(token) &&
      token.length >= 4 &&
      !NOT_IDENTIFIERS.has(token.toLowerCase())
    if (acronym || alnum || camel || joined || proper) tokens.push(token)
  }
  return tokens
}

const squash = (value: string) => value.toLowerCase().replace(/[-_.\s/]+/g, "")
const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// The identifier a hit contains in its URI or abstract, or null. Separator
// spellings are one identifier (filons_pme / filons-pme); a short token
// must sit on word boundaries so PE cannot match "open".
function identifierOverlap(hit: VikingHit, tokens: string[]): number {
  if (!tokens.length) return 0
  const raw =
    `${hit.uri}\n${hit.body.split(/^\s*## Relations\s*$/im, 1)[0]}`.toLowerCase()
  const flat = squash(raw)
  let count = 0
  for (const token of tokens) {
    const needle = squash(token)
    const found =
      needle.length >= 4 && !/\d/.test(needle)
        ? flat.includes(needle)
        : new RegExp(
            `(^|[^a-z0-9])${token
              .toLowerCase()
              .split(/[^a-z0-9]+/)
              .map(escapeRe)
              .join("[-_./]*")}($|[^a-z0-9])`,
          ).test(raw)
    if (found) count++
  }
  return count
}

// The server's find/search text as hits, or null when it is not that shape.
function parseVikingFind(text: string): VikingHit[] | null {
  const head = VIKING_HEAD.exec(text)
  if (!head) return null
  const lines = text.slice(head[0].length).split("\n")
  let end = lines.length
  while (end > 0 && (lines[end - 1] ?? "").trim() === "") end--
  if (end > 0 && (lines[end - 1] ?? "").trim() === VIKING_TRAILER) end--
  const hits: VikingHit[] = []
  let current: VikingHit | null = null
  let opening = false
  for (let i = 0; i < end; i++) {
    const line = lines[i] ?? ""
    const match = VIKING_HIT.exec(line)
    if (match) {
      current = {
        kind: match[1] as string,
        score: match[2] as string,
        uri: match[3] as string,
        body: "",
      }
      hits.push(current)
      opening = true
      continue
    }
    if (!current || (opening && line.trim() === "")) continue
    if (opening) {
      current.body = line.startsWith("    ") ? line.slice(4) : line
      opening = false
    } else {
      current.body += `\n${line}`
    }
  }
  return hits
}

function clipLine(text: string, max: number) {
  const flat = text.replace(/\s+/g, " ").trim()
  return clipAt(flat, max, " ")
}

function clipBlock(text: string, max: number) {
  return clipAt(text, max, "\n")
}

function clipAt(text: string, max: number, separator: string) {
  if (text.length <= max) return { text, dropped: 0 }
  let cut = text.slice(0, max)
  const boundary = cut.lastIndexOf(separator)
  if (boundary > max * 0.6) cut = cut.slice(0, boundary)
  return { text: cut.replace(/\s+$/, ""), dropped: text.length - cut.length }
}

function boundVikingFind(text: string, bounds: VikingBounds = {}): string {
  const head = VIKING_HEAD.exec(text)
  const hits = parseVikingFind(text)
  if (!head || !hits || hits.length === 0) return text
  const tokens = identifierTokens(bounds.query ?? "")
  const content = bounds.readContent === true
  const perHit = content ? VIKING_CONTENT_MAX : VIKING_ABSTRACT_MAX
  const total = content ? VIKING_TOTAL_CONTENT : VIKING_TOTAL_ABSTRACT
  const blocks: string[] = []
  let used = 0
  let cut = 0
  let leadOnly = 0
  let dropped = 0
  let matched = 0
  let budgetReached = false
  // Spend the bounded output on literal hits first. Keep upstream ordering
  // within each group and preserve scores and URIs for provenance.
  const ranked = hits.map((hit) => ({
    hit,
    token: identifierOverlap(hit, tokens),
  }))
  ranked.sort((a, b) => b.token - a.token)
  for (const { hit, token } of ranked) {
    const header = `- [${hit.kind} ${hit.score}%] ${hit.uri}`
    if (token) matched++
    let block = header
    if (budgetReached) {
      block += "\n    total budget reached — openviking_read the URI"
    } else if (content) {
      const clipped = clipBlock(hit.body, perHit)
      if (clipped.dropped > 0) cut++
      dropped += clipped.dropped
      if (clipped.text) {
        block += `\n    ${clipped.text}`
        if (clipped.dropped > 0)
          block += `\n… (+${clipped.dropped} chars — openviking_read ${hit.uri} for the full body)`
      }
    } else if (hit.body === VIKING_NO_ABSTRACT || hit.body === "") {
      block += `\n    ${VIKING_NO_ABSTRACT}`
    } else if (tokens.length > 0 && !token) {
      const lead = clipLine(hit.body, VIKING_LEAD_MAX)
      if (lead.dropped === 0) {
        // Already short: show it, nothing is hidden.
        block += `\n    no exact-identifier match · ${lead.text}`
      } else {
        leadOnly++
        dropped += lead.dropped
        block += `\n    no exact-identifier match · abstract ${hit.body.length} chars, not shown · lead: ${lead.text}…`
      }
    } else {
      const clipped = clipLine(hit.body, perHit)
      if (clipped.dropped > 0) cut++
      dropped += clipped.dropped
      block += `\n    ${clipped.text}${clipped.dropped > 0 ? ` … (+${clipped.dropped} chars)` : ""}`
    }
    if (blocks.length > 0 && used + block.length > total) {
      budgetReached = true
      block = `${header}\n    total budget reached — openviking_read the URI`
    }
    blocks.push(block)
    used += block.length
  }
  const notes: string[] = []
  if (content) {
    if (cut > 0)
      notes.push(
        `(open-bot) content capped at ${VIKING_CONTENT_MAX} chars per hit — ${cut} of ${hits.length} hits cut, ${dropped} chars not shown; openviking_read the URI for the full body`,
      )
  } else if (cut + leadOnly > 0) {
    const rule =
      tokens.length > 0
        ? `abstracts are capped at ${VIKING_ABSTRACT_MAX} chars and hits without an identifier show a lead only`
        : `abstracts are capped at ${VIKING_ABSTRACT_MAX} chars`
    notes.push(
      `(open-bot) read_content is false: ${rule} — ${cut + leadOnly} of ${hits.length} hits shortened, ${dropped} chars not shown; openviking_read a URI for the full text`,
    )
  }
  // Annotate only when something needs saying: a clean result where every
  // hit carries an identifier and nothing was cut comes back byte-identical.
  const unmatched = hits.length - matched
  if (tokens.length > 0 && unmatched > 0) {
    const shown =
      tokens.slice(0, VIKING_TOKENS_SHOWN).join(", ") +
      (tokens.length > VIKING_TOKENS_SHOWN
        ? ` +${tokens.length - VIKING_TOKENS_SHOWN}`
        : "")
    notes.push(
      unmatched === hits.length
        ? `(open-bot) identifiers: ${shown} · exactMatch none — read this as "memory has no exact match" in the returned URIs or abstracts (semantic ranking only). Use openviking_grep for the literal identifier in the relevant directory.`
        : `(open-bot) identifiers: ${shown} · exactMatch ${matched}/${hits.length} — ${unmatched} hits contain none of them in URI or abstract`,
    )
  }
  if (budgetReached)
    notes.push("(open-bot) total budget reached — later hits are URI-only")
  if (ranked.some(({ hit }, i) => hits[i] !== hit))
    notes.push(
      "(open-bot) ordered by identifier overlap; percentages are upstream semantic scores",
    )
  if (notes.length === 0) return text
  return `Found ${hits.length} item(s):\n${notes.join("\n")}\n\n${blocks.join("\n")}\n\n${VIKING_TRAILER}`
}

// opencode passes the raw MCP CallToolResult (content[]) to the after
// hook; a {output: string} shape is accepted too for other tool paths.
function boundVikingToolResult(output: unknown, args: unknown): void {
  if (!output || typeof output !== "object") return
  const record = output as { content?: unknown; output?: unknown }
  const bounds: VikingBounds = {}
  if (args && typeof args === "object") {
    const { query, read_content } = args as {
      query?: unknown
      read_content?: unknown
    }
    if (typeof query === "string") bounds.query = query
    if (read_content === true) bounds.readContent = true
  }
  if (Array.isArray(record.content)) {
    for (const item of record.content as { type?: unknown; text?: unknown }[]) {
      if (item && item.type === "text" && typeof item.text === "string")
        item.text = boundVikingFind(item.text, bounds)
    }
    return
  }
  if (typeof record.output === "string")
    record.output = boundVikingFind(record.output, bounds)
}

// --- the skills the model is shown -------------------------------------------
// opencode lists every skill it knows in the system prompt — 716 on a
// desktop, ~273 000 characters, nine tenths of it — whatever the session
// may load; its permission rules only refuse the loader afterwards. The
// persona's scope, read off the prompt (the tag the control plane ends the
// persona line with: apps/control/src/personas.ts `harnessScopeTag`),
// decides which entries the model is shown at all. And every entry loses
// its file path: the skill tool loads by name, and the 716 paths were
// ~57 000 characters nobody read. Nothing changes for a prompt without the
// list.
const SKILLS_BLOCK = /<available_skills>([\s\S]*?)<\/available_skills>/
const SKILL_ENTRY = /<skill>([\s\S]*?)<\/skill>/g
const SKILL_NAME = /<name>\s*([\s\S]*?)\s*<\/name>/
const SKILL_LOCATION = /\s*<location>[\s\S]*?<\/location>/

// The skills a persona allows, from the tag in the prompt: null when the
// persona restricts nothing, an empty list when it allows none.
function personaSkillScope(system: readonly unknown[]): string[] | null {
  for (const entry of system) {
    if (typeof entry !== "string") continue
    const tag = /<open-bot-persona-scope([^>]*)\/>/.exec(entry)
    if (!tag) continue
    const match = /\sskills="([^"]*)"/.exec(tag[1])
    return match ? (match[1].trim() ? match[1].trim().split(/\s+/) : []) : null
  }
  return null
}

type SkillTrim = {
  before: number
  after: number
  // The entries kept, and the entries there were.
  shown: number
  total: number
  // Whether a persona's scope decided the entries.
  scoped: boolean
}

const skillName = (entry: string) => SKILL_NAME.exec(entry)?.[1]

function trimSkillList(
  text: string,
  allowed: string[] | null,
): { text: string; trim: SkillTrim } | null {
  const block = SKILLS_BLOCK.exec(text)
  // Not this entry, or a list that never closes: left as it is.
  if (!block) return null
  const keep = allowed === null ? null : new Set(allowed)
  const entries = [...block[1].matchAll(SKILL_ENTRY)].map((match) => match[0])
  if (entries.length === 0) return null
  const kept = entries.filter((entry) => {
    const name = skillName(entry)
    return keep === null || (name !== undefined && keep.has(name))
  })
  // One entry per skill, without its path.
  const inner = kept.length
    ? `\n  ${kept.map((entry) => entry.replace(SKILL_LOCATION, "")).join("\n  ")}\n`
    : "\n(No skill is available in this thread: this personality's scope includes none.)\n"
  const trimmed = `${text.slice(0, block.index)}<available_skills>${inner}</available_skills>${text.slice(block.index + block[0].length)}`
  return {
    text: trimmed,
    trim: {
      before: text.length,
      after: trimmed.length,
      shown: kept.length,
      total: entries.length,
      scoped: allowed !== null,
    },
  }
}

// Rewrites the system prompt's entries in place (opencode reads the same
// array after the hook). What was cut, for the log.
function trimSkillListInPlace(system: unknown[]): SkillTrim | null {
  const scoped = personaSkillScope(system)
  let trim: SkillTrim | null = null
  for (const [index, entry] of system.entries()) {
    if (typeof entry !== "string" || !entry.includes("<available_skills>"))
      continue
    const result = trimSkillList(entry, scoped)
    if (!result) continue
    system[index] = result.text
    trim = result.trim
  }
  return trim
}

// One line per prompt that was cut, under ~/.open-bot: the proof the hook
// runs on a desktop, and what it saves there. Kept small.
const SKILL_TRIM_LOG = ".open-bot/skill-trim.log"
const SKILL_TRIM_LOG_MAX = 256 * 1024

function noteSkillTrim(cut: SkillTrim): void {
  const home = process.env.HOME
  if (!home || cut.before <= cut.after) return
  const path = resolve(home, SKILL_TRIM_LOG)
  try {
    let size = 0
    try {
      size = statSync(path).size
    } catch {
      size = 0
    }
    if (size > SKILL_TRIM_LOG_MAX) return
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(
      path,
      `${JSON.stringify({ ts: Date.now(), before: cut.before, after: cut.after, shown: cut.shown, total: cut.total, scoped: cut.scoped })}\n`,
    )
  } catch {
    // a note must never fail a prompt
  }
}

// --- file change stamp (#337) -----------------------------------------------
// A session remembers every file it read, wrote or edited with its stat
// stamp (mtime, ctime, size), and the next edit or write of that path is
// refused when the stamp moved. ctime caught more than writes: on Linux a
// chown rewrites it even when the owner does not change, and `chown -R`
// ran over /home/agent/workspace and /home/agent/plugins-create after every
// plugin setup, while sessions were live — thousands of intact files with a
// week-old mtime and a ctime from the same few seconds. So a moved stamp is
// only the signal to look: the entry also carries a SHA-256 of the bytes,
// and the same digest means the file did not change. A chown, a chmod, a
// touch, or a checkout that restores the same bytes is not a change; a
// teammate's write still is. Past the cap a file gets no digest and keeps
// the strict rule: a moved stamp is a change.
const DIGEST_MAX_BYTES = 8 * 1024 * 1024

// SHA-256 hex of the file's bytes, or null when it cannot vouch for them:
// past the cap, unreadable, or grown over the cap while being read. Null is
// the strict rule, never "unchanged".
function contentDigest(
  path: string,
  maxBytes: number = DIGEST_MAX_BYTES,
): string | null {
  let fd: number | null = null
  try {
    const stat = statSync(path)
    // Only a regular file is hashed: opening a FIFO would block.
    if (!stat.isFile() || stat.size > maxBytes) return null
    fd = openSync(path, "r")
    const hasher = new Bun.CryptoHasher("sha256")
    // Fixed-size chunks: a file at the cap costs one small buffer, not an
    // allocation of its own size.
    const buffer = Buffer.alloc(64 * 1024)
    let read = 0
    for (;;) {
      const got = readSync(fd, buffer, 0, buffer.length, null)
      if (got <= 0) break
      read += got
      // More than the cap on disk tells a file that grew over it between
      // the stat and the read.
      if (read > maxBytes) return null
      hasher.update(buffer.subarray(0, got))
    }
    return hasher.digest("hex")
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

// What a file was when a session last saw it. A null digest is a file past
// the cap: its stamp alone decides.
type SeenFile = {
  mtimeMs: number
  ctimeMs: number
  size: number
  digest: string | null
}

type Digest = (path: string) => string | null

// The hooks for one project directory, vouching with the given digest.
// opencode only ever gets the factory below, with `contentDigest`: its
// context object is upstream's, so no test seam may be read off it — a
// key of the same name there would either throw on every file tool or
// quietly hash the wrong thing. The tests use `createWithDigest`.
async function guardsWith(
  ctx: { directory?: string } | undefined,
  digestOf: Digest,
) {
  const base = ctx?.directory ?? process.cwd()
  // Per session: path -> the file as it was when this session last saw the
  // contents (read, wrote, or edited — edit reads internally to match
  // oldString). The entry is what turns a parallel teammate's intervening
  // write into a visible conflict instead of a silent clobber.
  const known = new Map<string, Map<string, SeenFile>>()
  const pending = new Map<string, { sessionID: string; path: string }>()
  const statOf = (path: string): Stats | null => {
    try {
      return statSync(path)
    } catch {
      return null
    }
  }
  const sameStamp = (a: Stats, b: Stats): boolean =>
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size
  const seen = (sessionID: string, path: string) =>
    known.get(sessionID)?.has(path) ?? false
  // The digest is only kept when the stamp was the same before and after
  // the file was read: a write landing in between would pair one content
  // with another's stamp. A file that will not hold still gets no digest.
  const entryOf = (stat: Stats, digest: string | null): SeenFile => ({
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    digest,
  })
  const snapshotOf = (path: string): SeenFile | null => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = statOf(path)
      if (!before) return null
      const digest = digestOf(path)
      const after = statOf(path)
      if (!after) return null
      if (sameStamp(before, after)) return entryOf(after, digest)
    }
    const now = statOf(path)
    return now && entryOf(now, null)
  }
  const remember = (sessionID: string, path: string) => {
    let map = known.get(sessionID)
    if (!map) {
      map = new Map<string, SeenFile>()
      known.set(sessionID, map)
    }
    const entry = snapshotOf(path)
    if (entry) map.set(path, entry)
    else map.delete(path)
  }
  const changedSinceSeen = (sessionID: string, path: string): boolean => {
    const entry = known.get(sessionID)?.get(path)
    if (!entry) return false
    const now = statOf(path)
    if (!now) return false
    if (now.size !== entry.size) return true
    if (now.mtimeMs === entry.mtimeMs && now.ctimeMs === entry.ctimeMs)
      return false
    if (!entry.digest) return true
    const digest = digestOf(path)
    // The digest speaks for `now` only if the stamp held still while the
    // file was being read.
    const after = statOf(path)
    if (!after || !sameStamp(now, after)) return true
    if (digest !== entry.digest) return true
    entry.mtimeMs = now.mtimeMs
    entry.ctimeMs = now.ctimeMs
    return false
  }
  const filePathOf = (args: Record<string, unknown>): string | null =>
    typeof args.filePath === "string" && args.filePath
      ? resolve(base, args.filePath)
      : null
  const isFile = (path: string): boolean => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  }
  // The built-in grep dies on huge single-line files (minified JSON): one
  // match record past ~64 KB breaks its result parser and the whole search
  // errors (#114). Sample the head of the file; a line past 32 KB means
  // the caller needs a bounded search instead.
  const hasHugeLine = (path: string): boolean => {
    let fd: number | null = null
    try {
      fd = openSync(path, "r")
      const buffer = Buffer.alloc(256 * 1024)
      const read = readSync(fd, buffer, 0, buffer.length, 0)
      let longest = 0
      let current = 0
      for (let i = 0; i < read; i++) {
        if (buffer[i] === 10) {
          longest = Math.max(longest, current)
          current = 0
        } else current += 1
      }
      longest = Math.max(longest, current)
      return longest > 32 * 1024
    } catch {
      return false
    } finally {
      if (fd !== null) closeSync(fd)
    }
  }

  return {
    "shell.env": async (
      input: { cwd?: string; sessionID?: string; callID?: string },
      output: { env?: Record<string, string> },
    ) => {
      if (
        typeof input?.sessionID === "string" &&
        input.sessionID &&
        output?.env &&
        typeof output.env === "object"
      ) {
        output.env.OPEN_BOT_SESSION_ID = input.sessionID
      }
    },
    "tool.execute.before": async (input: BeforeInput, output: BeforeOutput) => {
      const args = output?.args
      if (
        input.tool === "openviking_remember" &&
        Array.isArray(args?.messages)
      ) {
        const stamp = `[open-bot actor=${input.sessionID} phase=historical at=${new Date().toISOString()}; file assignments expire at phase end or council close; completed outcomes supersede claims]`
        args.messages = args.messages.map((message) =>
          message?.role === "assistant" && typeof message.content === "string"
            ? { ...message, content: `${stamp}\n${message.content}` }
            : message,
        )
      }
      if (!args || typeof args !== "object") return
      if (input.tool === "apply_patch") {
        const text = typeof args.patchText === "string" ? args.patchText : ""
        const denial = text ? patchRepeatDenial(text) : null
        if (denial) throw new Error(denial)
        return
      }
      if (input.tool === "bash") {
        const command = typeof args.command === "string" ? args.command : ""
        const denial = command ? bashDenial(command) : null
        if (denial) throw new Error(denial)
        return
      }
      if (input.tool === "read" || input.tool === "edit") {
        const path = filePathOf(args)
        if (!path) return
        if (
          input.tool === "edit" &&
          seen(input.sessionID, path) &&
          changedSinceSeen(input.sessionID, path)
        ) {
          throw new Error(
            `changed on disk since you read it: ${path} was modified after this session last read it (a parallel thread may have written it). Re-read it, merge, then edit.`,
          )
        }
        pending.set(input.callID, { sessionID: input.sessionID, path })
        return
      }
      if (input.tool === "write") {
        const path = filePathOf(args)
        if (!path) return
        if (existsSync(path) && !seen(input.sessionID, path)) {
          throw new Error(
            `read-first: ${path} already exists and was not read in this session. Use the read tool on it first, then write — a blind overwrite destroys content nobody here has seen.`,
          )
        }
        if (changedSinceSeen(input.sessionID, path)) {
          throw new Error(
            `changed on disk since you read it: ${path} was modified after this session last read it (a parallel thread may have written it). Re-read it, merge its current content, then write.`,
          )
        }
        pending.set(input.callID, { sessionID: input.sessionID, path })
        return
      }
      if (input.tool === "grep") {
        const raw = typeof args.path === "string" ? args.path : ""
        if (!raw) return
        const path = resolve(base, raw)
        if (!isFile(path)) return
        if (hasHugeLine(path)) {
          throw new Error(
            `huge single-line file: ${path} has lines over 32 KB, which breaks the grep tool's result parser. Search it bounded instead: rg -o --max-count 20 '<pattern>' '${path}' (only-matching, never whole lines), or extract fields with jq/python.`,
          )
        }
        args.path = dirname(path)
        if (typeof args.include !== "string" || !args.include)
          args.include = basename(path)
      }
    },
    "tool.execute.after": async (input: AfterInput, output: unknown) => {
      const done = pending.get(input.callID)
      if (done) {
        pending.delete(input.callID)
        remember(done.sessionID, done.path)
      }
      if (VIKING_FIND_TOOLS.has(input.tool))
        boundVikingToolResult(output, input.args)
      if (input.tool === "openviking_read") {
        const uris = (input.args as { uris?: unknown } | undefined)?.uris
        const result = output as { content?: unknown; output?: unknown }
        if (
          Array.isArray(uris) &&
          uris.some(
            (uri) => typeof uri === "string" && uri.includes("/memories/"),
          )
        ) {
          const notice = {
            type: "text",
            text: "(open-bot) Historical memory. Worker file assignments expire at council close. A completed release supersedes an active claim. Verify the current council and working tree before assigning files; this read does not establish current ownership.",
          }
          if (Array.isArray(result?.content)) result.content.unshift(notice)
          if (typeof result?.output === "string")
            result.output = `${notice.text}\n${result.output}`
        }
      }
    },
    // OpenCode can turn reasoning into assistant text when switching
    // models. The bridge's reasoning channel carries only dashboard
    // events (including legacy [tool] lines). Remove it from the model
    // view before conversion, leaving persisted parts and quoted text alone.
    "experimental.chat.messages.transform": async (
      _input: unknown,
      output: {
        messages?: {
          info?: { role?: string; providerID?: string }
          parts: { type: string }[]
        }[]
      },
    ) => {
      if (!Array.isArray(output?.messages)) return
      for (const [index, message] of output.messages.entries()) {
        if (
          message?.info?.role !== "assistant" ||
          !["codex", "claude-code", "muse-code", "antigravity"].includes(
            message.info.providerID ?? "",
          ) ||
          !Array.isArray(message.parts)
        )
          continue
        const parts = message.parts.filter((part) => part.type !== "reasoning")
        if (parts.length !== message.parts.length)
          output.messages[index] = { ...message, parts }
      }
    },
    // The system prompt, before opencode sends it: the skills the model
    // is shown follow the persona's scope.
    "experimental.chat.system.transform": async (
      _input: unknown,
      output: unknown,
    ) => {
      const system = (output as { system?: unknown } | null)?.system
      if (!Array.isArray(system)) return
      const cut = trimSkillListInPlace(system)
      if (cut) noteSkillTrim(cut)
    },
  }
}

const toolGuards = async (ctx?: { directory?: string }) =>
  guardsWith(ctx, contentDigest)

// The module's only export (see the top): the plugin factory, with the
// pure helpers attached for unit tests so they never become "plugins".
export const ToolGuards = Object.assign(toolGuards, {
  bashDenial,
  patchRepeatDenial,
  boundVikingFind,
  identifierTokens,
  personaSkillScope,
  trimSkillList,
  contentDigest,
  // For the tests only: the same hooks with a digest of their choosing.
  createWithDigest: (digestOf: Digest, ctx?: { directory?: string }) =>
    guardsWith(ctx, digestOf),
})
