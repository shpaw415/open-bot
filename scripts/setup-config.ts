export const defaultPublishHost = "100.96.0.3"
export const defaultPublishPort = 8787
export const defaultMarketplaceUrl = "https://market.open-bot.app"
export const defaultGithubRepo = "shpaw415/open-bot"
export const stubMarker = "replace config/ai.ts with your provider"
export const vikingImage = "ghcr.io/volcengine/openviking:latest"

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
  cookieSecure: "COOKIE_SECURE",
}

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
  const port = Number(seen.get("PUBLISH_PORT"))
  const answers: Partial<DeployAnswers> = {}
  const publishHost = seen.get("PUBLISH_HOST")
  if (publishHost) answers.publishHost = publishHost
  if (Number.isInteger(port)) answers.publishPort = port
  const publicUrl = seen.get("OPEN_BOT_PUBLIC_URL")
  if (publicUrl !== undefined) answers.publicUrl = publicUrl
  const marketplaceUrl = seen.get("OPEN_BOT_MARKETPLACE_URL")
  if (marketplaceUrl !== undefined) answers.marketplaceUrl = marketplaceUrl
  const marketplaceToken = seen.get("OPEN_BOT_MARKETPLACE_TOKEN")
  if (marketplaceToken !== undefined)
    answers.marketplaceToken = marketplaceToken
  const githubToken = seen.get("OPEN_BOT_GITHUB_TOKEN")
  if (githubToken !== undefined) answers.githubToken = githubToken
  const githubRepo = seen.get("OPEN_BOT_GITHUB_REPO")
  if (githubRepo !== undefined) answers.githubRepo = githubRepo
  const pagesOrigin = seen.get("OPEN_BOT_PAGES_ORIGIN")
  if (pagesOrigin !== undefined) answers.pagesOrigin = pagesOrigin
  const pluginRuntimes = seen.get("OPEN_BOT_PLUGIN_RUNTIMES")
  if (pluginRuntimes !== undefined) answers.pluginRuntimes = pluginRuntimes
  const signInSites = seen.get("OPEN_BOT_SIGN_IN_SITES")
  if (signInSites !== undefined) answers.signInSites = signInSites
  const cookieSecure = seen.get("COOKIE_SECURE")
  if (cookieSecure !== undefined) answers.cookieSecure = cookieSecure === "1"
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
  const lines = ANSWER_ORDER.map((key) => `${ENV_KEYS[key]}=${answers[key]}`)
  lines.push(`COOKIE_SECURE=${answers.cookieSecure ? "1" : "0"}`)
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
  if (!input.publishHost || /[\s:]/.test(input.publishHost)) {
    errors.push("publish host must be an IPv4 address or hostname")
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
// host:port the compose file publishes.
export function dashboardUrl(answers: {
  publishHost: string
  publishPort: number
  publicUrl: string
}): string {
  return (
    answers.publicUrl || `http://${answers.publishHost}:${answers.publishPort}`
  )
}

// The control plane prints this line once, on the first boot of an empty
// database (apps/control/src/index.ts). Setup reads it back from
// `docker logs open-bot` so it can show the real credentials instead of
// pointing at the logs.
export function bootstrapPasswordFromLog(text: string): string | null {
  const match = text.match(/open-bot bootstrap admin \S+ password: (\S+)/)
  return match?.[1] ?? null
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
): string[] {
  const url = dashboardUrl(answers)
  const credentials = bootstrapPassword
    ? [
        "      email:    admin@localhost",
        `      password: ${bootstrapPassword}`,
        "",
        "    (Generated on first start and read from the server's logs. If you",
        "     already chose a password on an earlier install, use yours instead.)",
        '    (Lost it? docker logs open-bot 2>&1 | grep "bootstrap admin")',
      ]
    : [
        "      email:    admin@localhost",
        "      password: generated on first start — read it from the logs:",
        "",
        '        docker logs open-bot 2>&1 | grep "bootstrap admin"',
        "",
        "    The line looks like:",
        "      open-bot bootstrap admin admin@localhost password: <random>",
        "    (If the log is empty, the stack is still starting — try again",
        "     after the first boot finishes. If you already chose a password",
        "     on an earlier install, use yours instead.)",
      ]
  const lines = [
    "",
    "──────────────────────────────────────────────────────────",
    " Connect to your dashboard",
    "──────────────────────────────────────────────────────────",
    "",
    ` 1. Open ${url} in a browser.`,
    "",
    " 2. Sign in with these credentials:",
    "",
    ...credentials,
    "",
    " 3. The first sign-in asks you to choose a new password — do it.",
    "",
    " 4. Finish configuring in the dashboard:",
    "      • Config → Memory: pick the embedding and vision models",
    "        for OpenViking.",
    "      • Config → Providers: connect a chat provider, then pick",
    "        a model in a thread.",
    '      • Try the desktop: "Open the Bun website in your browser',
    '        and send me a screenshot."',
  ]
  const plainHttpOffHost =
    answers.publicUrl === "" &&
    !/^(127\.|localhost$|::1$)/.test(answers.publishHost)
  if (plainHttpOffHost)
    lines.push(
      "",
      " note: this dashboard is plain HTTP on a non-local address — keep it",
      " on a trusted network, or rerun setup with an https public URL.",
    )
  return lines
}
