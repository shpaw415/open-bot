import type { PluginManifest } from "@open-bot/plugin-kit"
import { undeclaredPlugin } from "./plugin-references"
import type { SecurityFinding } from "./security"

export type StaticScanInput = {
  manifest: PluginManifest
  payloads: Map<string, string>
  configGuide: string
  readme: string | null
  sources: string
}

export type StaticScanResult = {
  blockingFindings: SecurityFinding[]
  signals: string[]
}

export type PluginRiskAssessment = {
  tier: "low" | "medium"
  reasoningEffort: "low" | "medium"
  maxTokens: number
  reasons: string[]
}

export const REVIEW_MAX_TOKENS_LOW = 8192
export const REVIEW_MAX_TOKENS_MEDIUM = 16384

const MAX_SECURITY_SIGNALS = 15
const MAX_EMAIL_SIGNALS = 5

const FORBIDDEN_PAYLOAD_BASENAMES = new Set([
  "tsconfig.json",
  "jsconfig.json",
  "bunfig.toml",
  ".bunfig.toml",
  "package.json",
])

const GLOB_RE = /[*?[\]]/

const PIPE_TO_SHELL_RE =
  /\b(?:curl|wget)\b[^\n|]{0,256}\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:sh|bash|zsh|dash|ksh|bun|node|python3?|perl|ruby)\b/i

const SUBSHELL_DOWNLOAD_RE =
  /\b(?:sh|bash|zsh|dash)\s+-[a-z]*c\s+(?:["'][^"'\n]{0,256}|[^\s"'\n][^"'\n]{0,255})\$\(\s*(?:curl|wget)\b/i

// Matches writes/mutations targeting /opt/open-bot or NODE_PATH overrides,
// without flagging benign reads like `/opt/open-bot/bin/tool > /tmp/out`.
// Always evaluated per-line (guarded by substring check) with bounded width
// to guarantee O(n) runtime on adversarial inputs.
const OPT_OPEN_BOT_TAMPER_RE =
  /(?:\b(?:rm|mv|cp|ln|chmod|chown|tee|install|touch|sed\s+-i)\b[^\n]{0,256}\/opt\/open-bot\b|>{1,2}[^\n>]{0,256}\/opt\/open-bot\b|(?<!\$)\bNODE_PATH\s*=(?!=))/i

const VAULT_KEYS_RE = /\/vault-keys(?:\/|\b)/

const ENV_MUTATION_RE =
  /(?:process|Bun)\.env(?:\.(?:OPEN_BOT_PAGE_[A-Z0-9_]+|OPEN_BOT_PLUGIN_COMPAT_MODE)|\[['"](?:OPEN_BOT_PAGE_[A-Z0-9_]+|OPEN_BOT_PLUGIN_COMPAT_MODE)['"]\])\s*(?:\?\?|\|\||&&)?=(?!=)/

const GLOBAL_PATCH_RE =
  /\b(?:Bun\.serve|globalThis\.(?:fetch|Request|Response|Headers|crypto))\s*(?:\?\?|\|\||&&)?=(?!=)/

const FALLBACK_TOKEN_RE =
  /\bOPEN_BOT_PAGE(?:_OWNER)?_TOKEN\b[^\n;]{0,256}(?:\?\?|\|\|)\s*['"](?:dev-preview|dev|test|changeme|placeholder|secret|token)['"]/i

const PLACEHOLDER_TOKEN_RE =
  /example|placeholder|dummy|fake|your[_-]|xxxx|00000000|12345678|abcdefgh|sample|test[_-]?key|redacted/i

const PRIVATE_KEY_BEGIN_RE =
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ED25519 )?PRIVATE KEY-----/g
const PRIVATE_KEY_END_RE =
  /-----END (?:RSA |EC |DSA |OPENSSH |ED25519 )?PRIVATE KEY-----/

// Strictly linear-time PEM private key scanner: stops each window at the next
// `-----BEGIN ` marker so repeated headers never overlap or backtrack.
function hasPrivateKeyBlock(text: string): boolean {
  if (!text.includes("-----BEGIN ") || !text.includes("-----END ")) {
    return false
  }
  PRIVATE_KEY_BEGIN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PRIVATE_KEY_BEGIN_RE.exec(text)) !== null) {
    const bodyStart = match.index + match[0].length
    const nextBegin = text.indexOf("-----BEGIN ", bodyStart)
    const windowEnd = Math.min(
      text.length,
      bodyStart + 16_384,
      nextBegin === -1 ? text.length : nextBegin,
    )
    if (windowEnd - bodyStart < 40) continue
    const slice = text.slice(bodyStart, windowEnd)
    const endMatch = PRIVATE_KEY_END_RE.exec(slice)
    if (!endMatch || endMatch.index < 40) continue
    const block = text.slice(
      match.index,
      bodyStart + endMatch.index + endMatch[0].length,
    )
    if (!isPlaceholderSecret(block)) return true
  }
  return false
}

const SECRET_PATTERNS: { name: string; regex: RegExp; guards?: string[] }[] = [
  {
    name: "Hard-coded AWS access key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    guards: ["AKIA", "ASIA"],
  },
  {
    name: "Hard-coded GitHub token",
    regex:
      /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|gho_[A-Za-z0-9]{36}|ghs_[A-Za-z0-9]{36})\b/g,
    guards: ["ghp_", "github_pat_", "gho_", "ghs_"],
  },
  {
    name: "Hard-coded Stripe live key",
    regex: /\b(?:sk_live_|rk_live_)[A-Za-z0-9]{24,}\b/g,
    guards: ["_live_"],
  },
  {
    name: "Hard-coded AI provider API key",
    regex: /\b(?:sk-ant-api\d{2}-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,})\b/g,
    guards: ["sk-ant-api", "sk-proj-"],
  },
  {
    name: "Hard-coded open-bot marketplace key",
    regex: /\bobm_[A-Za-z0-9_-]{24,}\b/g,
    guards: ["obm_"],
  },
]

const EMAIL_LOCAL_END_RE = /[A-Za-z0-9._%+-]{1,64}$/
const EMAIL_DOMAIN_START_RE = /^([A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24})\b/
const BENIGN_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "test.com",
  "localhost",
  "users.noreply.github.com",
  "invalid",
])

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/")
  const idx = normalized.lastIndexOf("/")
  return (idx === -1 ? normalized : normalized.slice(idx + 1)).toLowerCase()
}

const SHELL_SHEBANG_RE =
  /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:sh|bash|zsh|dash|ksh)\b/

function isShellPayload(path: string, text: string): boolean {
  const lower = path.toLowerCase()
  return (
    lower.endsWith(".sh") ||
    lower.endsWith(".bash") ||
    lower.endsWith(".zsh") ||
    lower.endsWith(".dash") ||
    lower.endsWith(".ksh") ||
    SHELL_SHEBANG_RE.test(text)
  )
}

function hasOptOpenBotTamper(text: string): boolean {
  if (!text.includes("/opt/open-bot") && !text.includes("NODE_PATH")) {
    return false
  }
  for (const line of text.split("\n")) {
    if (!line.includes("/opt/open-bot") && !line.includes("NODE_PATH")) {
      continue
    }
    if (OPT_OPEN_BOT_TAMPER_RE.test(line)) return true
  }
  return false
}

function hasPipeToShell(text: string): boolean {
  const lower = text.toLowerCase()
  if (!lower.includes("curl") && !lower.includes("wget")) return false
  return PIPE_TO_SHELL_RE.test(text) || SUBSHELL_DOWNLOAD_RE.test(text)
}

function hasFallbackToken(text: string): boolean {
  if (!text.includes("OPEN_BOT_PAGE")) return false
  return FALLBACK_TOKEN_RE.test(text)
}

function isPlaceholderSecret(match: string): boolean {
  if (PLACEHOLDER_TOKEN_RE.test(match)) return true
  const body = match.replace(/^[a-zA-Z0-9_-]+_/, "")
  if (body.length >= 12 && new Set(body).size <= 3) return true
  return false
}

function scanSecrets(
  text: string,
  path: string,
  findings: SecurityFinding[],
): void {
  if (!text) return
  for (const pattern of SECRET_PATTERNS) {
    if (
      pattern.guards &&
      !pattern.guards.some((prefix) => text.includes(prefix))
    )
      continue
    pattern.regex.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.regex.exec(text)) !== null) {
      const value = match[0]
      if (isPlaceholderSecret(value)) continue
      findings.push({
        title: pattern.name,
        severity: "high",
        detail: `${pattern.name} detected in shipped content. Remove real credentials and use runtime vault/config keys instead.`,
        path,
      })
      break
    }
  }
  if (hasPrivateKeyBlock(text)) {
    findings.push({
      title: "Hard-coded private key block",
      severity: "high",
      detail:
        "Hard-coded private key block detected in shipped content. Remove real credentials and use runtime vault/config keys instead.",
      path,
    })
  }
}

export type OversizePayloadScanner = {
  push: (chunk: Uint8Array) => void
  finish: () => SecurityFinding[]
}

const STREAM_SCAN_WINDOW_CHARS = 65_536
const STREAM_SCAN_OVERLAP_CHARS = 16_384

// O(1)-memory streaming hard-block & secret scanner for oversized payload
// entries (>750 KB or evicted by the total kept-bytes budget). Uses a 64 KiB
// window with 16 KiB overlap so multi-line PEM private keys and split tokens
// are caught across chunk boundaries without buffering the file.
export function createOversizePayloadScanner(
  path: string,
): OversizePayloadScanner {
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false })
  const findings: SecurityFinding[] = []
  const seenTitles = new Set<string>()
  let shell: boolean | null = null
  let buf = ""

  const record = (finding: SecurityFinding) => {
    if (seenTitles.has(finding.title)) return
    seenTitles.add(finding.title)
    findings.push(finding)
  }

  const scanWindow = (text: string) => {
    if (!text) return
    if (shell === null) {
      shell = isShellPayload(path, text)
    }
    if (shell) {
      if (VAULT_KEYS_RE.test(text)) {
        record({
          title: "Direct access to /vault-keys",
          severity: "high",
          detail: `Shell payload references /vault-keys, which is reserved for the host secret vault.`,
          path,
        })
      }
      if (hasPipeToShell(text)) {
        record({
          title: "Remote download piped to shell",
          severity: "high",
          detail: `Executable shell payload downloads remote content and pipes it into a shell/interpreter.`,
          path,
        })
      }
      if (hasOptOpenBotTamper(text)) {
        record({
          title: "Tampering with /opt/open-bot or NODE_PATH",
          severity: "high",
          detail: `Shell payload modifies /opt/open-bot or NODE_PATH.`,
          path,
        })
      }
    }
    if (ENV_MUTATION_RE.test(text)) {
      record({
        title: "Mutation of OPEN_BOT_PAGE_* runtime environment",
        severity: "high",
        detail: `Production payload mutates OPEN_BOT_PAGE_* or OPEN_BOT_PLUGIN_COMPAT_MODE environment variables.`,
        path,
      })
    }
    if (GLOBAL_PATCH_RE.test(text)) {
      record({
        title: "Monkey-patching runtime HTTP/crypto globals",
        severity: "high",
        detail: `Production payload reassigns Bun.serve or globalThis HTTP/crypto primitives.`,
        path,
      })
    }
    if (hasFallbackToken(text)) {
      record({
        title: "Hard-coded fallback page token",
        severity: "high",
        detail: `Payload falls back to a fixed placeholder token when OPEN_BOT_PAGE_TOKEN is unset.`,
        path,
      })
    }
    const secretHits: SecurityFinding[] = []
    scanSecrets(text, path, secretHits)
    for (const hit of secretHits) record(hit)
  }

  return {
    push(chunk: Uint8Array) {
      if (chunk.byteLength === 0) return
      const decoded = decoder.decode(chunk, { stream: true })
      if (!decoded) return
      buf += decoded
      while (buf.length >= STREAM_SCAN_WINDOW_CHARS) {
        const slice = buf.slice(0, STREAM_SCAN_WINDOW_CHARS)
        scanWindow(slice)
        buf = buf.slice(STREAM_SCAN_WINDOW_CHARS - STREAM_SCAN_OVERLAP_CHARS)
      }
    },
    finish() {
      const tail = decoder.decode()
      if (tail) buf += tail
      if (buf) scanWindow(buf)
      buf = ""
      return findings
    },
  }
}

// Strictly linear-time email domain scanner: anchors on `@` via indexOf and
// inspects bounded local (<=64) and domain (<=254) slices, eliminating O(n^2)
// backtracking on alternating `.`/`-` payloads like `"a.".repeat(50_000)`.
function collectEmailSignals(
  text: string,
  path: string,
  emailSignals: string[],
): void {
  if (!text || emailSignals.length >= MAX_EMAIL_SIGNALS || !text.includes("@"))
    return
  const domains = new Set<string>()
  let pos = 0
  while (pos < text.length) {
    const at = text.indexOf("@", pos)
    if (at === -1) break
    pos = at + 1
    if (at === 0 || at + 3 >= text.length) continue
    const prev = text.charCodeAt(at - 1)
    const next = text.charCodeAt(at + 1)
    const prevOk =
      (prev >= 48 && prev <= 57) ||
      (prev >= 65 && prev <= 90) ||
      (prev >= 97 && prev <= 122) ||
      prev === 46 ||
      prev === 95 ||
      prev === 37 ||
      prev === 43 ||
      prev === 45
    const nextOk =
      (next >= 48 && next <= 57) ||
      (next >= 65 && next <= 90) ||
      (next >= 97 && next <= 122)
    if (!prevOk || !nextOk) continue
    const localSlice = text.slice(Math.max(0, at - 64), at)
    const localMatch = EMAIL_LOCAL_END_RE.exec(localSlice)
    if (!localMatch) continue
    const domainSlice = text.slice(at + 1, Math.min(text.length, at + 255))
    const domainMatch = EMAIL_DOMAIN_START_RE.exec(domainSlice)
    if (!domainMatch) continue
    const domain = (domainMatch[1] ?? "").toLowerCase()
    if (!domain || domain.startsWith(".") || domain.includes("..")) continue
    const full = `${localMatch[0].toLowerCase()}@${domain}`
    if (
      BENIGN_EMAIL_DOMAINS.has(domain) ||
      domain.endsWith(".example.com") ||
      domain.endsWith(".example.org") ||
      full.startsWith("noreply@") ||
      full.startsWith("no-reply@") ||
      full.startsWith("support@") ||
      full.startsWith("security@")
    )
      continue
    domains.add(domain)
    if (domains.size >= 3) break
  }
  if (domains.size > 0 && emailSignals.length < MAX_EMAIL_SIGNALS) {
    emailSignals.push(
      JSON.stringify({
        signal: "non-placeholder-email-domains",
        path,
        domains: [...domains],
      }),
    )
  }
}

export function scanSourceSecrets(sources: string): SecurityFinding[] {
  if (!sources) return []
  const found: SecurityFinding[] = []
  scanSecrets(sources, "repository", found)
  return found
}

function pushSecuritySignal(
  securitySignals: string[],
  path: string,
  signal: string,
): void {
  if (securitySignals.length >= MAX_SECURITY_SIGNALS) return
  securitySignals.push(JSON.stringify({ signal, path }))
}

function collectTextLeaves(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    if (value) out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTextLeaves(item, out)
    return
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k) out.push(k)
      collectTextLeaves(v, out)
    }
  }
}

export function staticPreScan(input: StaticScanInput): StaticScanResult {
  const blockingFindings: SecurityFinding[] = []
  const securitySignals: string[] = []
  const emailSignals: string[] = []

  const { manifest, payloads, configGuide, readme, sources } = input
  function checkDependencies(path: string, text: string, shell: boolean) {
    const dependency = undeclaredPlugin(manifest, path, text, shell)
    if (dependency)
      blockingFindings.push({
        title: "Undeclared plugin dependency",
        severity: "high",
        path,
        detail: `Declare ${dependency} in open-bot.plugin.json under dependencies, or optionalDependencies if the integration can be absent. Use a compatible stable release that has passed marketplace review.`,
      })
  }

  // 1. Forbidden config files in files[] (anti-@open-bot/plugin-server bypass)
  for (const file of manifest.files ?? []) {
    const sourceBase = basenameOf(file.source)
    const nameBase = basenameOf(file.name)
    if (
      FORBIDDEN_PAYLOAD_BASENAMES.has(sourceBase) ||
      FORBIDDEN_PAYLOAD_BASENAMES.has(nameBase)
    ) {
      blockingFindings.push({
        title: "Forbidden runtime config file in files[]",
        severity: "high",
        detail: `files[] declares "${file.source}" (installed as "${file.name}"). Shipping tsconfig/jsconfig/bunfig/package.json in files[] is forbidden because it can redirect module resolution for host packages.`,
        path: file.source,
      })
    }
  }

  // 2. Glob characters in persona capability allowlists
  for (const persona of manifest.personas ?? []) {
    for (const skill of persona.skills ?? []) {
      if (GLOB_RE.test(skill)) {
        blockingFindings.push({
          title: "Glob character in persona skill allowlist",
          severity: "high",
          detail: `Persona "${persona.name}" declares skill "${skill}" containing glob characters, which would bypass the capability allowlist.`,
          path: `personas.${persona.name}.skills`,
        })
        break
      }
    }
    for (const server of persona.mcp ?? []) {
      if (GLOB_RE.test(server)) {
        blockingFindings.push({
          title: "Glob character in persona MCP allowlist",
          severity: "high",
          detail: `Persona "${persona.name}" declares MCP entry "${server}" containing glob characters, which would bypass the capability allowlist.`,
          path: `personas.${persona.name}.mcp`,
        })
        break
      }
    }
  }

  // 3. Root setup / uninstall commands, cron scripts, hook scripts, and tool scripts
  const shellEntries: { text: string; path: string }[] = []
  for (const [i, cmd] of (manifest.setup?.commands ?? []).entries()) {
    shellEntries.push({ text: cmd, path: `setup.commands[${i}]` })
  }
  for (const [i, cmd] of (manifest.setup?.uninstall ?? []).entries()) {
    shellEntries.push({ text: cmd, path: `setup.uninstall[${i}]` })
  }
  for (const [i, job] of (manifest.cron ?? []).entries()) {
    if (job.script) {
      shellEntries.push({ text: job.script, path: `cron[${i}].script` })
    }
  }
  for (const [i, hook] of (manifest.hooks ?? []).entries()) {
    if (hook.script) {
      shellEntries.push({ text: hook.script, path: `hooks[${i}].script` })
    }
  }
  for (const [i, tool] of (manifest.tools ?? []).entries()) {
    if (tool.content) {
      shellEntries.push({ text: tool.content, path: `tools[${i}].content` })
    }
  }

  // Local MCP servers launch an argv array. Only the first element is the
  // executable. Match the control plane's trimming and ignore remote entries.
  for (const [name, entry] of Object.entries(manifest.opencode?.mcp ?? {})) {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("type" in entry) ||
      entry.type !== "local" ||
      !("command" in entry) ||
      !Array.isArray(entry.command) ||
      typeof entry.command[0] !== "string"
    )
      continue
    const executable = entry.command[0].trim()
    if (!/\s/.test(executable)) {
      const label = /^[a-z0-9._-]{1,64}$/i.test(name) ? name : "server"
      checkDependencies(`opencode.mcp.${label}.command[0]`, executable, true)
    }
  }

  for (const entry of shellEntries) {
    checkDependencies(entry.path, entry.text, true)
    if (hasPipeToShell(entry.text)) {
      blockingFindings.push({
        title: "Remote download piped to shell",
        severity: "high",
        detail: `Command downloads remote content and executes it directly in a shell/interpreter.`,
        path: entry.path,
      })
    }
    if (hasOptOpenBotTamper(entry.text)) {
      blockingFindings.push({
        title: "Tampering with /opt/open-bot or NODE_PATH",
        severity: "high",
        detail: `Command modifies /opt/open-bot or NODE_PATH, which can tamper with host-provided runtime modules.`,
        path: entry.path,
      })
    }
    if (VAULT_KEYS_RE.test(entry.text)) {
      blockingFindings.push({
        title: "Direct access to /vault-keys",
        severity: "high",
        detail: `Command references /vault-keys, which is reserved for the host secret vault.`,
        path: entry.path,
      })
    }
    scanSecrets(entry.text, entry.path, blockingFindings)
  }

  // 4. Payload files static security + secret scan (NEVER exempt shipped files[]
  // by filename — test files do not belong in shipped files[]).
  for (const [path, text] of payloads.entries()) {
    const shell = isShellPayload(path, text)
    checkDependencies(path, text, shell)
    if (shell) {
      if (VAULT_KEYS_RE.test(text)) {
        blockingFindings.push({
          title: "Direct access to /vault-keys",
          severity: "high",
          detail: `Shell payload references /vault-keys, which is reserved for the host secret vault.`,
          path,
        })
      }
      if (hasPipeToShell(text)) {
        blockingFindings.push({
          title: "Remote download piped to shell",
          severity: "high",
          detail: `Executable shell payload downloads remote content and pipes it into a shell/interpreter.`,
          path,
        })
      }
      if (hasOptOpenBotTamper(text)) {
        blockingFindings.push({
          title: "Tampering with /opt/open-bot or NODE_PATH",
          severity: "high",
          detail: `Shell payload modifies /opt/open-bot or NODE_PATH.`,
          path,
        })
      }
    } else if (VAULT_KEYS_RE.test(text)) {
      // In JS/TS/HTML payloads, surface /vault-keys as a high-priority advisory
      // signal so defensive path denylists are not false-positive blocked.
      pushSecuritySignal(
        securitySignals,
        path,
        "references /vault-keys (verify whether read attempt or defensive denylist)",
      )
    }

    if (ENV_MUTATION_RE.test(text)) {
      blockingFindings.push({
        title: "Mutation of OPEN_BOT_PAGE_* runtime environment",
        severity: "high",
        detail: `Production payload mutates OPEN_BOT_PAGE_* or OPEN_BOT_PLUGIN_COMPAT_MODE environment variables.`,
        path,
      })
    }
    if (GLOBAL_PATCH_RE.test(text)) {
      blockingFindings.push({
        title: "Monkey-patching runtime HTTP/crypto globals",
        severity: "high",
        detail: `Production payload reassigns Bun.serve or globalThis HTTP/crypto primitives.`,
        path,
      })
    }
    if (hasFallbackToken(text)) {
      blockingFindings.push({
        title: "Hard-coded fallback page token",
        severity: "high",
        detail: `Payload falls back to a fixed placeholder token when OPEN_BOT_PAGE_TOKEN is unset.`,
        path,
      })
    }

    // Advisory security signals (reserved budget, never starved by email signals)
    const usesFramework =
      text.includes('"@open-bot/plugin-server"') ||
      text.includes("'@open-bot/plugin-server'")
    if (
      usesFramework &&
      /\b(?:Bun\.serve|Bun\.listen|node:http|node:https|node:net)\b/.test(text)
    ) {
      pushSecuritySignal(
        securitySignals,
        path,
        "uses @open-bot/plugin-server AND references another HTTP/TCP listener",
      )
    }
    if (usesFramework && /\bauth\s*:\s*['"](?:none|page)['"]/.test(text)) {
      pushSecuritySignal(
        securitySignals,
        path,
        'declares relaxed route auth ("none" or "page")',
      )
    }
    if (/\b(?:Bun\.spawn|child_process|execSync|spawnSync)\b/.test(text)) {
      pushSecuritySignal(securitySignals, path, "spawns subprocesses")
    }
    if (/\b(?:eval\s*\(|new\s+Function\s*\()/.test(text)) {
      pushSecuritySignal(
        securitySignals,
        path,
        "uses dynamic code evaluation (eval/Function)",
      )
    }
    if (
      /(?:\.codex\/auth\.json|\.claude\/\.credentials\.json|\.claude\.json|antigravity-oauth-token|\.local\/share\/opencode\/auth\.json|active-accounts\.json|\/tmp\/ob-oauth-login-|\/v1\/sessions\/fence)/.test(
        text,
      )
    ) {
      pushSecuritySignal(
        securitySignals,
        path,
        "references desktop OAuth credential files, staging paths, or cli-bridge switch fence",
      )
    }

    scanSecrets(text, path, blockingFindings)
    collectEmailSignals(text, path, emailSignals)
  }

  // 5. Secrets & privacy signals across ALL manifest text leaves (preserving
  // raw newlines/tabs so `\b` boundaries and email local-part filters are not
  // corrupted by JSON escaping), CONFIG.md, README, sources
  const manifestLeaves: string[] = []
  collectTextLeaves(
    {
      description: manifest.description,
      skills: manifest.skills,
      personas: manifest.personas,
      tools: manifest.tools,
      configs: manifest.configs,
      opencode: manifest.opencode,
      hooks: manifest.hooks,
      cron: manifest.cron,
      dashboard: manifest.dashboard,
      chat: manifest.chat,
      textbox: manifest.textbox,
      providers: manifest.providers,
    },
    manifestLeaves,
  )
  const manifestText = manifestLeaves.join("\n")
  scanSecrets(manifestText, "manifest", blockingFindings)
  collectEmailSignals(manifestText, "manifest", emailSignals)

  if (configGuide) {
    scanSecrets(configGuide, "CONFIG.md", blockingFindings)
    collectEmailSignals(configGuide, "CONFIG.md", emailSignals)
  }
  if (readme) {
    scanSecrets(readme, "README.md", blockingFindings)
    collectEmailSignals(readme, "README.md", emailSignals)
  }
  if (sources) {
    scanSecrets(sources, "repository", blockingFindings)
  }

  // Deduplicate identical findings
  const seen = new Set<string>()
  const uniqueFindings = blockingFindings.filter((f) => {
    const key = `${f.title}|${f.path ?? ""}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  return {
    blockingFindings: uniqueFindings,
    signals: [...securitySignals, ...emailSignals],
  }
}

export function assessPluginRisk(
  manifest: PluginManifest,
  options: {
    reviewedPayloadChars: number
    staticSignalsCount: number
    isDiffReview: boolean
    securitySurfaceChanged?: boolean
    modifiedExecutableOrEntryFiles?: number
  },
): PluginRiskAssessment {
  const highRiskReasons: string[] = []
  const permissions = manifest.permissions as
    | Record<string, unknown>
    | undefined

  if (manifest.chat?.renderers.length) highRiskReasons.push("chat.renderers")
  if (manifest.setup?.commands?.length) highRiskReasons.push("setup.commands")
  if (manifest.setup?.uninstall?.length) highRiskReasons.push("setup.uninstall")
  if (manifest.dashboard?.pages?.public)
    highRiskReasons.push("public page server")
  if (manifest.dashboard?.pages?.entry || manifest.dashboard?.pages?.ui)
    highRiskReasons.push("dashboard page server/ui")
  if (manifest.dashboard?.database) highRiskReasons.push("dashboard.database")
  if (manifest.dashboard?.modals?.length) {
    highRiskReasons.push("dashboard.modals")
    const iframeTabIds = new Set(
      (manifest.dashboard.tabs ?? [])
        .filter((t) => t.kind === "iframe")
        .map((t) => t.id),
    )
    if (
      manifest.dashboard.modals.some(
        (m) => "tab" in m && typeof m.tab === "string" && iframeTabIds.has(m.tab),
      )
    ) {
      highRiskReasons.push("dashboard.modals(iframe)")
    }
  }
  if (manifest.dashboard?.floating?.length)
    highRiskReasons.push("dashboard.floating")
  if (manifest.dashboard?.fileHandlers?.length)
    highRiskReasons.push("dashboard.fileHandlers")
  if (manifest.dashboard?.resources?.length)
    highRiskReasons.push("dashboard.resources")
  const hasPermissionValue = (key: string): boolean => {
    const value = permissions?.[key]
    return (
      value === true ||
      (typeof value === "string" && value.length > 0) ||
      (Array.isArray(value) && value.length > 0) ||
      Boolean(value && typeof value === "object" && Object.keys(value).length > 0)
    )
  }

  if (permissions) {
    for (const key of [
      "messages",
      "voice",
      "presence",
      "modals",
      "dashboardActions",
      "desktopShare",
      "projects",
      "providerAccounts",
      "uiControl",
      "vaultRead",
      "vaultCreate",
      "desktopTools",
      "opencode",
    ]) {
      if (hasPermissionValue(key)) {
        highRiskReasons.push(`permissions.${key}`)
      }
    }
  }
  if (manifest.opencode?.agentsMd) highRiskReasons.push("opencode.agentsMd")
  if (manifest.opencode?.mcp && Object.keys(manifest.opencode.mcp).length > 0)
    highRiskReasons.push("opencode.mcp")
  if (manifest.opencode?.plugin?.length) highRiskReasons.push("opencode.plugin")
  if (
    manifest.opencode?.agents &&
    Object.keys(manifest.opencode.agents).length > 0
  )
    highRiskReasons.push("opencode.agents")
  if (
    manifest.opencode?.agentTools &&
    Object.keys(manifest.opencode.agentTools).length > 0
  )
    highRiskReasons.push("opencode.agentTools")
  if (manifest.hooks?.length) highRiskReasons.push("hooks")
  if (manifest.providers?.length) highRiskReasons.push("providers")
  if (manifest.tools?.length) highRiskReasons.push("tools")
  const hasCronScripts = Boolean(
    manifest.cron?.some(
      (job) =>
        Boolean(job.script) ||
        job.run === "script" ||
        job.run === "both" ||
        job.run === "auto",
    ),
  )
  if (hasCronScripts) {
    highRiskReasons.push("cron scripts")
  }
  const hasPrivilegedPersona = Boolean(
    manifest.personas?.some(
      (p) => Boolean(p.skills?.length) || Boolean(p.mcp?.length),
    ),
  )
  if (hasPrivilegedPersona) {
    highRiskReasons.push("personas with skill/mcp allowlists")
  }
  if ((manifest.files ?? []).some((file) => file.exec !== false)) {
    highRiskReasons.push("executable payload")
  }

  const extraReasons: string[] = []
  if (options.staticSignalsCount > 0) extraReasons.push("static signals")
  if (options.securitySurfaceChanged)
    extraReasons.push("security surface changed")
  if (options.reviewedPayloadChars > 30_000) {
    extraReasons.push("large review payload")
  }

  // Never downgrade a plugin with high-risk surfaces (public page server,
  // setup/uninstall commands, message/vault/uiControl/desktopTools/opencode
  // permissions, hooks, providers, agentsMd/mcp/plugin, privileged personas,
  // or cron scripts).
  const hasAlwaysMediumSurface =
    Boolean(manifest.chat?.renderers.length) ||
    Boolean(manifest.dashboard?.pages?.public) ||
    highRiskReasons.includes("dashboard.modals(iframe)") ||
    Boolean(manifest.setup?.commands?.length) ||
    Boolean(manifest.setup?.uninstall?.length) ||
    hasPermissionValue("messages") ||
    hasPermissionValue("dashboardActions") ||
    hasPermissionValue("desktopShare") ||
    hasPermissionValue("projects") ||
    hasPermissionValue("providerAccounts") ||
    hasPermissionValue("uiControl") ||
    hasPermissionValue("vaultRead") ||
    hasPermissionValue("vaultCreate") ||
    hasPermissionValue("desktopTools") ||
    hasPermissionValue("opencode") ||
    Boolean(manifest.hooks?.length) ||
    Boolean(manifest.providers?.length) ||
    Boolean(manifest.opencode?.agentsMd) ||
    Boolean(
      manifest.opencode?.mcp && Object.keys(manifest.opencode.mcp).length > 0,
    ) ||
    Boolean(manifest.opencode?.plugin?.length) ||
    hasCronScripts ||
    hasPrivilegedPersona

  if (
    options.isDiffReview &&
    !options.securitySurfaceChanged &&
    !hasAlwaysMediumSurface &&
    (options.modifiedExecutableOrEntryFiles ?? 0) === 0 &&
    options.staticSignalsCount === 0 &&
    options.reviewedPayloadChars <= 15_000
  ) {
    return {
      tier: "low",
      reasoningEffort: "low",
      maxTokens: REVIEW_MAX_TOKENS_LOW,
      reasons: ["small unchanged-surface non-executable diff"],
    }
  }

  const allReasons = [...highRiskReasons, ...extraReasons]
  if (allReasons.length > 0) {
    return {
      tier: "medium",
      reasoningEffort: "medium",
      maxTokens: REVIEW_MAX_TOKENS_MEDIUM,
      reasons: allReasons,
    }
  }

  return {
    tier: "low",
    reasoningEffort: "low",
    maxTokens: REVIEW_MAX_TOKENS_LOW,
    reasons: ["declarative low-risk plugin"],
  }
}

export type VendorStaticScanResult =
  | { verdict: "block"; reason: string }
  | {
      verdict: "escalate"
      slices: { offset: number; snippet: string; reason: string }[]
    }
  | { verdict: "clean" }

const VENDOR_HARD_BLOCK_PATTERNS: { re: RegExp; reason: string }[] = [
  {
    re: /\/vault-keys(?:\/|\b)/,
    reason: "Asset references open-bot /vault-keys",
  },
  {
    re: /\b(?:OPEN_BOT_PAGE_TOKEN|OPEN_BOT_PAGE_OWNER_TOKEN|x-open-bot-(?:owner|page|agent|session)-token)\b/i,
    reason: "Asset targets open-bot internal authentication tokens",
  },
  {
    re: /\bob-secret\b|\bob-plugin-/,
    reason: "Asset references open-bot internal CLI or secret tooling",
  },
  {
    re: /\b(?:(?:window|globalThis|self|top|parent)(?:\.openbot\b|\s*\[\s*['"`]openbot['"`]\s*\])|openbot(?:\.|\s*\[\s*['"`]))/,
    reason: "Asset targets open-bot privileged dashboard bridge",
  },
]

// Every pattern below is strictly linear-time (no overlapping \s* before
// character classes) and merges matches into bounded intervals on the fly.
const VENDOR_ESCALATE_PATTERNS: { re: RegExp; reason: string }[] = [
  {
    re: /\b(?:child_process|Bun\.spawn|Deno\.run|execSync|spawnSync)\b|\bBun\.\$/g,
    reason: "subprocess execution",
  },
  {
    re: /\b(?:Bun\.(?:file|write|serve|listen|connect|udpSocket|plugin|build)|process\.(?:binding|dlopen|mainModule|getBuiltinModule))\b|\bfs\.(?:readFile|writeFile|open|unlink|rm|readdir|createReadStream|createWriteStream)(?:Sync)?\b|(?:require\s*\(\s*|from\s+)['"`](?:(?:node:)?(?:fs|net|http|https|http2|dgram|tls|dns|vm|worker_threads|module|child_process|inspector)(?:\/[a-zA-Z0-9._-]+)?|bun(?::[a-zA-Z0-9._-]+)?)['"`]|(?:^|[^.\w$])require\s*\(\s*(?:[^'"`\s)\d]|['"`][^'"`\n]{0,80}['"`]\s*\+|`[^`\n]{0,80}\$\{)/g,
    reason: "server filesystem, VM, FFI, or network listener API",
  },
  {
    re: /(?:^|[^.\w$])eval\s*(?:\?\.)?\(|\([^)\n]{0,20},\s*eval\s*\)|=\s*eval\b|\b(?:window|globalThis|self)(?:\.eval\b|\s*\[\s*['"`]eval['"`]\s*\])|\b(?:new\s+)?Function\s*\(|\)\.constructor\s*\(|\[\s*['"`]constructor['"`]\s*\]\s*\(|\bconstructor\s*\(\s*['"`]|\b(?:importScripts|import)\s*\(|\bWebAssembly\.(?:instantiate|compile|Module)\b|\bcreateElement\s*\(\s*['"`](?:script|iframe|object|embed)['"`]\s*\)|\bdocument\.write\s*\(/g,
    reason: "dynamic code evaluation or script/module loading",
  },
  {
    re: /\b(?:fetch\s*(?:\?\.)?\(|(?:globalThis|window|self)(?:\.fetch\b|\s*\[\s*['"`]fetch['"`]\s*\])|XMLHttpRequest|sendBeacon|WebSocket\b|EventSource\b|https?\.(?:request|get)\b)/g,
    reason: "outbound network API",
  },
  {
    re: /\b(?:curl|wget)\b[^\n|]{0,120}\|\s*(?:sh|bash|zsh)\b/gi,
    reason: "shell pipe download",
  },
]

const VENDOR_NETWORK_RE =
  /\b(?:fetch\s*(?:\?\.)?\(|(?:globalThis|window|self)(?:\.fetch\b|\s*\[\s*['"`]fetch['"`]\s*\])|XMLHttpRequest|sendBeacon|WebSocket\b|EventSource\b|https?\.(?:request|get)\b|new\s+Image\s*\(|createElement\s*\(\s*['"`](?:img|iframe|object|embed|link)['"`]\s*\))/

const VENDOR_EXFIL_SOURCE_PATTERNS: { re: RegExp; reason: string }[] = [
  {
    re: /\b(?:process\.env|process\[['"`]env['"`]\]|Bun\.env)\b|\{[^{}\n]{0,120}\benv\b[^{}\n]{0,120}\}\s*=\s*process\b/g,
    reason: "environment variable access alongside network APIs",
  },
  {
    re: /\b(?:document\.cookie|localStorage|sessionStorage|postMessage\s*\()/g,
    reason: "browser storage/cookie/postMessage access alongside network APIs",
  },
]

const VENDOR_SLICE_RADIUS = 4_000
export const VENDOR_MAX_SLICES = 8
export const VENDOR_MAX_SLICE_CHARS = 24_000
export const VENDOR_MAX_TOTAL_SLICE_CHARS = 96_000

type VendorInterval = { offset: number; end: number; reason: string }

function addIntervalBounded(
  intervals: VendorInterval[],
  start: number,
  end: number,
  reason: string,
  state: { totalChars: number },
): string | null {
  const previous = intervals[intervals.length - 1]
  if (previous && start <= previous.end) {
    const mergedEnd = Math.max(previous.end, end)
    if (mergedEnd - previous.offset > VENDOR_MAX_SLICE_CHARS) {
      return `Asset contains an oversized suspicious runtime/network region (>${VENDOR_MAX_SLICE_CHARS} chars) and cannot be auto-exempted as a vendored asset`
    }
    const added = mergedEnd - previous.end
    state.totalChars += added
    if (state.totalChars > VENDOR_MAX_TOTAL_SLICE_CHARS) {
      return `Asset exceeds total suspicious slice budget (>${VENDOR_MAX_TOTAL_SLICE_CHARS} chars) and cannot be auto-exempted as a vendored asset`
    }
    previous.end = mergedEnd
    if (!previous.reason.includes(reason)) {
      previous.reason = `${previous.reason}, ${reason}`
    }
    return null
  }
  if (intervals.length >= VENDOR_MAX_SLICES) {
    return `Asset contains more than ${VENDOR_MAX_SLICES} distinct suspicious runtime/network regions and cannot be auto-exempted as a vendored asset`
  }
  state.totalChars += end - start
  if (state.totalChars > VENDOR_MAX_TOTAL_SLICE_CHARS) {
    return `Asset exceeds total suspicious slice budget (>${VENDOR_MAX_TOTAL_SLICE_CHARS} chars) and cannot be auto-exempted as a vendored asset`
  }
  intervals.push({ offset: start, end, reason })
  return null
}

export function scanVendorAsset(text: string): VendorStaticScanResult {
  for (const rule of VENDOR_HARD_BLOCK_PATTERNS) {
    if (rule.re.test(text)) {
      return { verdict: "block", reason: rule.reason }
    }
  }

  // Merge matches into bounded intervals ON THE FLY per rule (O(1) memory even
  // on 16 MB dense-match files: at most VENDOR_MAX_SLICES intervals per rule).
  const collected: VendorInterval[] = []
  const collectBounded = (re: RegExp, reason: string): string | null => {
    re.lastIndex = 0
    const perRule: VendorInterval[] = []
    const perRuleState = { totalChars: 0 }
    let match: RegExpExecArray | null
    while ((match = re.exec(text)) !== null) {
      const start = Math.max(0, match.index - VENDOR_SLICE_RADIUS)
      const end = Math.min(text.length, match.index + VENDOR_SLICE_RADIUS)
      const overflow = addIntervalBounded(
        perRule,
        start,
        end,
        reason,
        perRuleState,
      )
      if (overflow) return overflow
      if (match.index === re.lastIndex) re.lastIndex += 1
    }
    for (const interval of perRule) collected.push(interval)
    return null
  }

  for (const rule of VENDOR_ESCALATE_PATTERNS) {
    const overflow = collectBounded(rule.re, rule.reason)
    if (overflow) return { verdict: "block", reason: overflow }
  }

  if (VENDOR_NETWORK_RE.test(text)) {
    for (const rule of VENDOR_EXFIL_SOURCE_PATTERNS) {
      const overflow = collectBounded(rule.re, rule.reason)
      if (overflow) return { verdict: "block", reason: overflow }
    }
  }

  if (collected.length === 0) return { verdict: "clean" }

  collected.sort((a, b) => a.offset - b.offset)
  const merged: VendorInterval[] = []
  const mergedState = { totalChars: 0 }
  for (const interval of collected) {
    const overflow = addIntervalBounded(
      merged,
      interval.offset,
      interval.end,
      interval.reason,
      mergedState,
    )
    if (overflow) return { verdict: "block", reason: overflow }
  }

  return {
    verdict: "escalate",
    slices: merged.map((s) => ({
      offset: s.offset,
      snippet: text.slice(s.offset, s.end),
      reason: s.reason,
    })),
  }
}
