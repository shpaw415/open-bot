export const defaultPublishHost = "127.0.0.1"
export const defaultPublishPort = 8787
export const defaultMarketplaceUrl = "https://market.open-bot.app"
export const defaultGithubRepo = "shpaw415/open-bot"
export const stubMarker = "replace config/ai.ts with your provider"
export const vikingImage = "ghcr.io/volcengine/openviking:latest"

export type SetupCliFlags = {
  quick: boolean
  custom: boolean
  help: boolean
  conflict: boolean
  unknown: string[]
}

export function parseSetupArgs(
  argv: string[],
  env: Record<string, string | undefined> = {},
): SetupCliFlags {
  const flags: SetupCliFlags = {
    quick: false,
    custom: false,
    help: false,
    conflict: false,
    unknown: [],
  }
  let explicitQuick = false
  for (const arg of argv) {
    if (arg === "--quick" || arg === "--yes" || arg === "-y") {
      flags.quick = true
      explicitQuick = true
    } else if (arg === "--custom") {
      flags.custom = true
    } else if (arg === "-h" || arg === "--help") {
      flags.help = true
    } else {
      flags.unknown.push(arg)
    }
  }
  if (explicitQuick && flags.custom) {
    flags.conflict = true
  } else if (!flags.custom && env.OPEN_BOT_QUICK === "1") {
    flags.quick = true
  }
  return flags
}

export function quickStartAnswers(port = defaultPublishPort): DeployAnswers {
  return {
    publishHost: defaultPublishHost,
    publishPort: port,
    publicUrl: "",
    marketplaceUrl: "",
    marketplaceToken: "",
    githubToken: "",
    githubRepo: defaultGithubRepo,
    pagesOrigin: "",
    pluginRuntimes: "",
    signInSites: "",
    desktopMode: false,
    workers: false,
    durableObjects: false,
    webSockets: false,
    hosting: false,
    hostingDomain: "",
    cookieSecure: false,
  }
}

export function mergeQuickAnswers(
  saved: Partial<DeployAnswers>,
  port = defaultPublishPort,
): DeployAnswers {
  const base = quickStartAnswers(port)
  const publicUrl = normalizeOriginUrl(saved.publicUrl ?? base.publicUrl)
  return {
    publishHost: normalizePublishHost(saved.publishHost ?? base.publishHost),
    publishPort: saved.publishPort ?? base.publishPort,
    publicUrl,
    marketplaceUrl: normalizeOriginUrl(
      saved.marketplaceUrl ?? base.marketplaceUrl,
    ),
    marketplaceToken: saved.marketplaceToken ?? base.marketplaceToken,
    githubToken: saved.githubToken ?? base.githubToken,
    githubRepo: saved.githubRepo ?? base.githubRepo,
    pagesOrigin: normalizeOriginUrl(saved.pagesOrigin ?? base.pagesOrigin),
    pluginRuntimes: saved.pluginRuntimes ?? base.pluginRuntimes,
    signInSites: saved.signInSites ?? base.signInSites,
    desktopMode: saved.desktopMode ?? base.desktopMode,
    workers: saved.workers ?? base.workers,
    durableObjects: saved.durableObjects ?? base.durableObjects,
    webSockets: saved.webSockets ?? base.webSockets,
    hosting: saved.hosting ?? false,
    hostingDomain: saved.hostingDomain ?? "",
    cookieSecure: saved.cookieSecure ?? publicUrl.startsWith("https://"),
  }
}

export function hasExistingConfig(parsed: ParsedDeployEnv): boolean {
  return Object.keys(parsed.answers).length > 0
}

export function normalizePublishHost(host: string): string {
  const trimmed = host.trim()
  return trimmed.toLowerCase() === "localhost" ? "127.0.0.1" : trimmed
}

export function isValidIpv4(host: string): boolean {
  const parts = host.split(".")
  if (parts.length !== 4) return false
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false
    if (part.length > 1 && part.startsWith("0")) return false
    const n = Number(part)
    if (n < 0 || n > 255) return false
  }
  return true
}

// Strips trailing slash on valid origin URLs (browsers append `/` when
// copying from the address bar) while leaving paths/queries intact so
// validateOriginUrl still catches them.
export function normalizeOriginUrl(url: string): string {
  const trimmed = url.trim()
  if (trimmed === "") return ""
  try {
    const parsed = new URL(trimmed)
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === ""
    ) {
      return parsed.origin
    }
  } catch {
    // Let validateOriginUrl report the error.
  }
  return trimmed
}

export type PublishAnswers = {
  publishHost: string
  publishPort: number
  publicUrl: string
}

// Every deploy/.env value the compose file consumes beyond the publish
// address. Setup asks for each of them so a half-configured deployment
// (the marketplace URL missing while the catalogue silently 404s) cannot
// happen through the wizard.
export type ServiceAnswers = {
  marketplaceUrl: string
  marketplaceToken: string
  githubToken: string
  githubRepo: string
  pagesOrigin: string
  pluginRuntimes: string
  signInSites: string
  desktopMode: boolean
  workers: boolean
  durableObjects: boolean
  webSockets: boolean
  hosting: boolean
  hostingDomain: string
  cookieSecure: boolean
}

export type DeployAnswers = PublishAnswers & ServiceAnswers

const ANSWER_ORDER: (keyof DeployAnswers)[] = [
  "publishHost",
  "publishPort",
  "publicUrl",
  "marketplaceUrl",
  "marketplaceToken",
  "githubToken",
  "githubRepo",
  "pagesOrigin",
  "pluginRuntimes",
  "signInSites",
  "hostingDomain",
]

const ENV_KEYS: Record<keyof DeployAnswers, string> = {
  publishHost: "PUBLISH_HOST",
  publishPort: "PUBLISH_PORT",
  publicUrl: "OPEN_BOT_PUBLIC_URL",
  marketplaceUrl: "OPEN_BOT_MARKETPLACE_URL",
  marketplaceToken: "OPEN_BOT_MARKETPLACE_TOKEN",
  githubToken: "OPEN_BOT_GITHUB_TOKEN",
  githubRepo: "OPEN_BOT_GITHUB_REPO",
  pagesOrigin: "OPEN_BOT_PAGES_ORIGIN",
  pluginRuntimes: "OPEN_BOT_PLUGIN_RUNTIMES",
  signInSites: "OPEN_BOT_SIGN_IN_SITES",
  desktopMode: "OPEN_BOT_DESKTOP_MODE",
  workers: "OPEN_BOT_WORKERS",
  durableObjects: "OPEN_BOT_DURABLE_OBJECTS",
  webSockets: "OPEN_BOT_WEBSOCKETS",
  hosting: "OPEN_BOT_HOSTING",
  hostingDomain: "OPEN_BOT_HOSTING_DOMAIN",
  cookieSecure: "COOKIE_SECURE",
}

const switchKeys = [
  "desktopMode",
  "workers",
  "durableObjects",
  "webSockets",
  "hosting",
  "cookieSecure",
] as const

export type ParsedDeployEnv = {
  answers: Partial<DeployAnswers>
  // Keys the wizard does not own, kept verbatim so re-running setup never
  // drops hand-added env lines.
  others: [string, string][]
}

export function parseDeployEnv(source: string): ParsedDeployEnv {
  const seen = new Map<string, string>()
  for (const line of source.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const eq = trimmed.indexOf("=")
    if (eq === -1) continue
    seen.set(trimmed.slice(0, eq), trimmed.slice(eq + 1))
  }
  const rawPort = seen.get("PUBLISH_PORT")
  const port = rawPort && rawPort.trim() !== "" ? Number(rawPort) : Number.NaN
  const answers: Partial<DeployAnswers> = {}
  const publishHost = seen.get("PUBLISH_HOST")
  if (publishHost) answers.publishHost = normalizePublishHost(publishHost)
  if (Number.isInteger(port) && port >= 1 && port <= 65535)
    answers.publishPort = port
  const publicUrl = seen.get("OPEN_BOT_PUBLIC_URL")
  if (publicUrl !== undefined) answers.publicUrl = normalizeOriginUrl(publicUrl)
  const marketplaceUrl = seen.get("OPEN_BOT_MARKETPLACE_URL")
  if (marketplaceUrl !== undefined)
    answers.marketplaceUrl = normalizeOriginUrl(marketplaceUrl)
  const marketplaceToken = seen.get("OPEN_BOT_MARKETPLACE_TOKEN")
  if (marketplaceToken !== undefined)
    answers.marketplaceToken = marketplaceToken
  const githubToken = seen.get("OPEN_BOT_GITHUB_TOKEN")
  if (githubToken !== undefined) answers.githubToken = githubToken
  const githubRepo = seen.get("OPEN_BOT_GITHUB_REPO")
  if (githubRepo !== undefined) answers.githubRepo = githubRepo
  const pagesOrigin = seen.get("OPEN_BOT_PAGES_ORIGIN")
  if (pagesOrigin !== undefined)
    answers.pagesOrigin = normalizeOriginUrl(pagesOrigin)
  const pluginRuntimes = seen.get("OPEN_BOT_PLUGIN_RUNTIMES")
  if (pluginRuntimes !== undefined) answers.pluginRuntimes = pluginRuntimes
  const signInSites = seen.get("OPEN_BOT_SIGN_IN_SITES")
  if (signInSites !== undefined) answers.signInSites = signInSites
  const hostingDomain = seen.get("OPEN_BOT_HOSTING_DOMAIN")
  if (hostingDomain !== undefined) answers.hostingDomain = hostingDomain
  for (const key of switchKeys) {
    const value = seen.get(ENV_KEYS[key])
    if (value !== undefined) answers[key] = value === "1"
  }
  const owned = new Set(Object.values(ENV_KEYS))
  const others: [string, string][] = []
  for (const [key, value] of seen)
    if (!owned.has(key)) others.push([key, value])
  return { answers, others }
}

export function renderDeployEnv(
  answers: DeployAnswers,
  others: [string, string][] = [],
): string {
  const normalized: DeployAnswers = {
    ...answers,
    publishHost: normalizePublishHost(answers.publishHost),
    publicUrl: normalizeOriginUrl(answers.publicUrl),
    marketplaceUrl: normalizeOriginUrl(answers.marketplaceUrl),
    pagesOrigin: normalizeOriginUrl(answers.pagesOrigin),
  }
  const lines = ANSWER_ORDER.map((key) => `${ENV_KEYS[key]}=${normalized[key]}`)
  for (const key of switchKeys)
    lines.push(`${ENV_KEYS[key]}=${normalized[key] ? "1" : "0"}`)
  const owned = new Set(Object.values(ENV_KEYS))
  for (const [key, value] of others)
    if (!owned.has(key)) lines.push(`${key}=${value}`)
  return `${lines.join("\n")}\n`
}

export function validateOriginUrl(url: string, label: string) {
  if (url === "") return []
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return [
      `${label} must be a full http(s) origin, e.g. https://bot.example.com`,
    ]
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return [`${label} must use http or https`]
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    return [`${label} must be the origin only — no path, query, or fragment`]
  }
  return []
}

export function validatePublicUrl(url: string) {
  return validateOriginUrl(url, "public url")
}

export function validatePublish(input: PublishAnswers) {
  const errors: string[] = []
  const host = normalizePublishHost(input.publishHost)
  if (!isValidIpv4(host)) {
    errors.push(
      "publish host must be an IPv4 address (e.g. 127.0.0.1, 0.0.0.0, or a LAN IP — Docker Compose does not accept hostnames)",
    )
  }
  if (
    !Number.isInteger(input.publishPort) ||
    input.publishPort < 1 ||
    input.publishPort > 65535
  ) {
    errors.push("publish port must be 1-65535")
  }
  errors.push(...validatePublicUrl(input.publicUrl))
  return errors
}

export function validateHosting(
  input: Pick<
    ServiceAnswers,
    "hosting" | "hostingDomain" | "cookieSecure" | "pagesOrigin"
  >,
  publicUrl: string,
) {
  if (!input.hosting) return []
  const domain = input.hostingDomain
  if (!input.cookieSecure || !publicUrl.startsWith("https://"))
    return ["Hosting requires an HTTPS dashboard with secure cookies"]
  if (
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
    domain.length > 214
  )
    return ["Enter the hosting domain without a wildcard, scheme, path or port"]
  for (const value of [publicUrl, input.pagesOrigin].filter(Boolean)) {
    try {
      const host = new URL(value).hostname
      if (
        host === domain ||
        host.endsWith(`.${domain}`) ||
        domain.endsWith(`.${host}`)
      )
        return ["Use a separate registrable domain for hosting"]
    } catch {
      return ["Check the dashboard and plugin origins"]
    }
  }
  return []
}

export function validateServices(input: ServiceAnswers) {
  const errors: string[] = []
  errors.push(...validateOriginUrl(input.marketplaceUrl, "marketplace url"))
  errors.push(...validateOriginUrl(input.pagesOrigin, "pages origin"))
  const urlSet = input.marketplaceUrl !== ""
  const tokenSet = input.marketplaceToken !== ""
  if (urlSet !== tokenSet) {
    errors.push(
      "the marketplace needs both the URL and the instance token — set both, or clear both (enter - on the URL) to run without the marketplace",
    )
  }
  if (input.githubRepo !== "" && !/^[\w.-]+\/[\w.-]+$/.test(input.githubRepo)) {
    errors.push("github repo must look like owner/repo")
  }
  // The runtime registry is operator JSON the control plane re-validates
  // strictly at read time; the wizard only refuses what cannot parse, so a
  // broken paste never silently disables every runtime binding.
  if (input.pluginRuntimes !== "") {
    let parsed: unknown
    try {
      parsed = JSON.parse(input.pluginRuntimes)
    } catch {
      parsed = undefined
      errors.push(
        'plugin runtimes must be JSON, e.g. {"name":{"protocol":"cli","argv":["/opt/tool"]}}',
      )
    }
    if (
      parsed !== undefined &&
      (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    ) {
      errors.push("plugin runtimes must be a JSON object of runtime names")
    }
  }
  if (input.signInSites !== "") {
    let parsed: unknown
    try {
      parsed = JSON.parse(input.signInSites)
    } catch {
      parsed = undefined
      errors.push(
        "sign-in sites must be a JSON array of reviewed site descriptors",
      )
    }
    if (parsed !== undefined && !Array.isArray(parsed)) {
      errors.push("sign-in sites must be a JSON array")
    }
  }
  return errors
}

export function resolvePromptValue(raw: string, current: string): string {
  const answer = raw.trim()
  if (answer === "-") return ""
  return answer === "" ? current : answer
}

export function maskToken(value: string): string {
  return value.length <= 4 ? "••••" : `••••${value.slice(-4)}`
}

export function stubAiSource() {
  return `import { defineAi } from "../packages/ai/src/index.ts"

export default defineAi({
  models: {
    chat: { id: "unset", name: "Unset", context: 8192, output: 1024 },
    small: { id: "unset", name: "Unset", context: 8192, output: 1024 },
    embed: { id: "unset", name: "Unset", dimension: 8 },
    vlm: { id: "unset", name: "Unset", context: 8192, output: 1024 },
  },
  api: {
    async chat() {
      throw new Error("${stubMarker}")
    },
    async embed() {
      throw new Error("${stubMarker}")
    },
  },
})
`
}

export function manualCommands() {
  return [
    "bun install",
    "bun run images",
    `docker pull ${vikingImage}`,
    "docker compose --env-file deploy/.env -f deploy/compose.yml up --build -d",
  ]
}

// The URL users open: the public https origin when one exists, else the
// host:port the compose file publishes (mapping 0.0.0.0 to 127.0.0.1 so the
// printed URL works in Windows and macOS browsers).
export function dashboardUrl(answers: {
  publishHost: string
  publishPort: number
  publicUrl: string
}): string {
  const publicUrl = normalizeOriginUrl(answers.publicUrl)
  if (publicUrl) return publicUrl
  const host =
    answers.publishHost === "0.0.0.0" ? "127.0.0.1" : answers.publishHost
  return `http://${host}:${answers.publishPort}`
}

// The control plane prints this line once, on the first boot of an empty
// database (apps/control/src/index.ts). Setup reads it back from
// `docker logs open-bot` so it can show the real credentials instead of
// pointing at the logs.
export function bootstrapPasswordFromLog(text: string): string | null {
  const match = text.match(/open-bot bootstrap admin \S+ password: (\S+)/)
  return match?.[1] ?? null
}

export type ConnectTutorialOptions = {
  started?: boolean
  healthy?: boolean
  existingAccount?: boolean
  platform?: NodeJS.Platform
  isSsh?: boolean
  installDir?: string
  bunInstalledNow?: boolean
}

// The post-install tutorial: how to reach the dashboard and which
// credentials to use. Pure so tests pin every load-bearing line. The
// bootstrap password is random — the control plane prints
// "open-bot bootstrap admin <email> password: <token>" to its first
// startup logs — so without a fetched password the tutorial points at
// that log line and never invents a fixed one. With one (setup read it
// back after bring-up), it is shown directly.
export function connectTutorialLines(
  answers: {
    publishHost: string
    publishPort: number
    publicUrl: string
  },
  bootstrapPassword?: string | null,
  options: ConnectTutorialOptions = {},
): string[] {
  const started = options.started ?? true
  const healthy = options.healthy ?? true
  const existingAccount = options.existingAccount ?? false
  const isWin = options.platform === "win32"
  const logLookupCmd = isWin
    ? 'docker logs open-bot 2>&1 | Select-String "bootstrap admin"'
    : 'docker logs open-bot 2>&1 | grep "bootstrap admin"'
  const url = dashboardUrl(answers)
  const localBindHost =
    answers.publishHost === "0.0.0.0" ? "127.0.0.1" : answers.publishHost

  const heading = !started
    ? "Next steps once open-bot is running"
    : !healthy
      ? "open-bot is still starting"
      : "open-bot is ready!"

  let step2Lines: string[]
  if (bootstrapPassword) {
    step2Lines = [
      "  2. Sign in with these credentials:",
      "",
      "      email:    admin@localhost",
      `      password: ${bootstrapPassword}`,
      "",
      "    (Generated on first start and read from the server's logs. If you",
      "     already chose a password on an earlier install, use yours instead.)",
      `    (Lost it? ${logLookupCmd})`,
    ]
  } else if (existingAccount) {
    step2Lines = [
      "  2. Sign in with your existing account (database already initialized).",
    ]
  } else {
    step2Lines = [
      "  2. Sign in with these credentials:",
      "",
      "      email:    admin@localhost",
      "      password: generated on first start — read it from the logs:",
      "",
      `        ${logLookupCmd}`,
      "",
      "    The line looks like:",
      "      open-bot bootstrap admin admin@localhost password: <random>",
      "    (If the log is empty, the stack is still starting — try again",
      "     after the first boot finishes. If you already chose a password",
      "     on an earlier install, use yours instead.)",
    ]
  }

  const lines = [
    "",
    "==========================================================",
    `  ${heading}`,
    "==========================================================",
    "",
    `  1. Open ${url} in a browser.`,
    "",
    ...step2Lines,
  ]

  let stepNum = 3
  if (!existingAccount) {
    lines.push(
      "",
      `  ${stepNum}. The first sign-in asks you to choose a new password — do it.`,
    )
    stepNum += 1
  }

  lines.push(
    "",
    `  ${stepNum}. Finish configuring in the dashboard:`,
    "       • Config → Memory: pick the embedding and vision models",
    "         for OpenViking.",
    "       • Config → Providers: connect a chat provider, then pick",
    "         a model in a thread.",
    '       • Try the desktop: "Open the Bun website in your browser',
    '         and send me a screenshot."',
  )

  if (url.startsWith("https://")) {
    lines.push(
      "",
      "  Reverse proxy checklist:",
      `    • Forward ${url} to the published port (${localBindHost}:${answers.publishPort})`,
      "    • Preserve the Host header, set X-Forwarded-Proto: https, and enable WebSockets.",
    )
  }

  const isLoopback =
    answers.publicUrl === "" &&
    /^(127\.|localhost$|::1$)/.test(answers.publishHost)
  if (options.isSsh && isLoopback) {
    lines.push(
      "",
      "  Remote SSH session detected — forward the port from your local machine:",
      `    ssh -L ${answers.publishPort}:127.0.0.1:${answers.publishPort} <user>@<host>`,
      `  Then open http://127.0.0.1:${answers.publishPort} locally (or re-run with --custom for HTTPS).`,
    )
  }

  const plainHttpOffHost =
    answers.publicUrl === "" &&
    !/^(127\.|localhost$|::1$)/.test(answers.publishHost)
  if (plainHttpOffHost) {
    lines.push(
      "",
      "  note: this dashboard is plain HTTP on a non-local address — keep it",
      "  on a trusted network, or rerun setup with an https public URL.",
    )
  }

  const customCmd = options.installDir
    ? isWin
      ? `Set-Location "${options.installDir}"; bun run setup -- --custom`
      : `cd "${options.installDir}" && bun run setup -- --custom`
    : "bun run setup -- --custom"
  lines.push(
    "",
    `  Tip: re-run \`${customCmd}\` anytime to add HTTPS,`,
    "  the plugin marketplace, GitHub identity, or advanced options.",
  )

  if (options.bunInstalledNow) {
    lines.push(
      "",
      isWin
        ? "  note: Bun was installed during this run — open a new PowerShell window before running `bun` commands manually."
        : '  note: Bun was installed during this run — open a new terminal (or run `export PATH="$HOME/.bun/bin:$PATH"`) before running `bun` manually.',
    )
  }

  return lines
}
