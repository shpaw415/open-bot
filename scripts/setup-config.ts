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
  const cookieSecure = seen.get("COOKIE_SECURE")
  if (cookieSecure !== undefined)
    answers.cookieSecure = cookieSecure === "1"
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
  const lines = ANSWER_ORDER.map(
    (key) => `${ENV_KEYS[key]}=${answers[key]}`,
  )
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
    return [`${label} must be a full http(s) origin, e.g. https://bot.example.com`]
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
      "the marketplace needs both the URL and the instance token — set both, or leave both empty to run without the marketplace",
    )
  }
  if (input.githubRepo !== "" && !/^[\w.-]+\/[\w.-]+$/.test(input.githubRepo)) {
    errors.push("github repo must look like owner/repo")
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
