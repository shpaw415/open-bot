// Friendly presentation metadata for AI chat providers so non-technical users
// see recognizable names, everyday descriptions, and clear sign-in buttons
// instead of CLI tool names or raw hostnames.

export type ProviderBrand = {
  name: string
  monogram: string
  accent: string
  tagline: { en: string; fr: string }
  quickSteps?: { en: string; fr: string }
  keyUrl?: string
}

const FEATURED_BRANDS: Record<string, ProviderBrand> = {
  codex: {
    name: "ChatGPT",
    monogram: "G",
    accent: "#10a37f",
    tagline: {
      en: "Use your ChatGPT subscription",
      fr: "Utilisez votre abonnement ChatGPT",
    },
    quickSteps: {
      en: "Copy the code and approve it on the OpenAI sign-in page",
      fr: "Copiez le code et validez-le sur la page de connexion OpenAI",
    },
  },
  "claude-code": {
    name: "Claude",
    monogram: "C",
    accent: "#d97757",
    tagline: {
      en: "Use your Claude subscription",
      fr: "Utilisez votre abonnement Claude",
    },
    quickSteps: {
      en: "Takes about 30 seconds · Sign in directly with Anthropic",
      fr: "Environ 30 secondes · Connexion directe avec Anthropic",
    },
  },
  antigravity: {
    name: "Google Gemini",
    monogram: "✦",
    accent: "#4285f4",
    tagline: {
      en: "Use your Google AI account",
      fr: "Utilisez votre compte Google AI",
    },
    quickSteps: {
      en: "Takes about 30 seconds · Sign in with Google and paste your code",
      fr: "Environ 30 secondes · Connectez-vous avec Google puis collez le code",
    },
  },
  "github-copilot": {
    name: "GitHub Copilot",
    monogram: "GH",
    accent: "#7c6ef6",
    tagline: {
      en: "Use your GitHub Copilot plan",
      fr: "Utilisez votre forfait GitHub Copilot",
    },
    quickSteps: {
      en: "Takes about 30 seconds · Copy a short code and approve on GitHub",
      fr: "Environ 30 secondes · Copiez un court code et validez sur GitHub",
    },
  },
  "muse-code": {
    name: "Muse",
    monogram: "M",
    accent: "#a855f7",
    tagline: {
      en: "Use your Meta Muse account",
      fr: "Utilisez votre compte Meta Muse",
    },
    quickSteps: {
      en: "Takes about 30 seconds · Sign in directly with Meta",
      fr: "Environ 30 secondes · Connexion directe avec Meta",
    },
  },
}

const OTHER_BRANDS: Record<
  string,
  { accent: string; monogram?: string; keyUrl?: string }
> = {
  openai: {
    accent: "#10a37f",
    monogram: "OA",
    keyUrl: "https://platform.openai.com/api-keys",
  },
  google: {
    accent: "#4285f4",
    monogram: "✦",
    keyUrl: "https://aistudio.google.com/apikey",
  },
  anthropic: {
    accent: "#d97757",
    monogram: "A",
    keyUrl: "https://console.anthropic.com/settings/keys",
  },
  openrouter: {
    accent: "#6366f1",
    monogram: "OR",
    keyUrl: "https://openrouter.ai/keys",
  },
  xai: {
    accent: "#64748b",
    monogram: "X",
    keyUrl: "https://console.x.ai/",
  },
  mistral: {
    accent: "#f97316",
    monogram: "Mi",
    keyUrl: "https://console.mistral.ai/api-keys",
  },
  groq: {
    accent: "#ef4444",
    monogram: "Gq",
    keyUrl: "https://console.groq.com/keys",
  },
  deepseek: {
    accent: "#3b82f6",
    monogram: "DS",
    keyUrl: "https://platform.deepseek.com/api_keys",
  },
}

const FALLBACK_ACCENTS = [
  "#5d8cff",
  "#14b8a6",
  "#a855f7",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
]

function hashColor(id: string): string {
  let sum = 0
  for (let i = 0; i < id.length; i++) sum = (sum * 31 + id.charCodeAt(i)) | 0
  return FALLBACK_ACCENTS[Math.abs(sum) % FALLBACK_ACCENTS.length] ?? "#5d8cff"
}

export function isFeaturedBrand(id: string): boolean {
  return id in FEATURED_BRANDS
}

export function featuredBrandIds(): string[] {
  return Object.keys(FEATURED_BRANDS)
}

export function providerBrandName(id: string): string | undefined {
  return FEATURED_BRANDS[id]?.name
}

export function providerKeyUrl(id: string): string | undefined {
  return FEATURED_BRANDS[id]?.keyUrl ?? OTHER_BRANDS[id]?.keyUrl
}

export function providerVisual(id: string, fallbackName: string) {
  const featured = FEATURED_BRANDS[id]
  if (featured) {
    return {
      name: featured.name,
      monogram: featured.monogram,
      accent: featured.accent,
      tagline: featured.tagline,
      quickSteps: featured.quickSteps,
      keyUrl: featured.keyUrl,
    }
  }
  const other = OTHER_BRANDS[id]
  const clean = fallbackName.trim() || id
  const initials = clean
    .split(/[\s-_]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("")
  return {
    name: clean,
    monogram: other?.monogram ?? (initials || "AI"),
    accent: other?.accent ?? hashColor(id),
    tagline: undefined,
    quickSteps: undefined,
    keyUrl: other?.keyUrl,
  }
}

const AUTH_URL_SIGNAL =
  /oauth|authorize|login|device|signin|sign-in|auth|consent|activate|verify/i
const AUTH_HOST_SIGNAL =
  /(?:^|\.)(?:accounts\.google\.com|auth\.openai\.com|chatgpt\.com|claude\.ai|console\.anthropic\.com|github\.com|login\.microsoftonline\.com|meta\.com|facebook\.com)$/i
const DOCS_URL_SIGNAL =
  /(?:^|\.)(?:docs\.|support\.|help\.|status\.|blog\.)|\/docs(?:\/|$)|\/help(?:\/|$)/i

/**
 * Put the real sign-in URL first so users never wonder which link to click
 * when a CLI also prints a documentation or status link.
 */
export function rankAuthLinks(urls: string[]): string[] {
  const valid: string[] = []
  const seen = new Set<string>()
  for (const raw of urls) {
    if (typeof raw !== "string" || !URL.canParse(raw)) continue
    const parsed = new URL(raw)
    if (parsed.protocol !== "https:") continue
    if (seen.has(raw)) continue
    seen.add(raw)
    valid.push(raw)
  }
  const score = (link: string, index: number) => {
    const parsed = new URL(link)
    let pts = parsed.searchParams.has("user_code") ? 6 : 0
    if (AUTH_URL_SIGNAL.test(parsed.pathname + parsed.search)) pts += 4
    if (AUTH_HOST_SIGNAL.test(parsed.hostname)) pts += 3
    if (DOCS_URL_SIGNAL.test(parsed.hostname + parsed.pathname)) pts -= 5
    // Prefer the most recent link on ties.
    return pts * 100 + index
  }
  return valid
    .map((link, index) => ({ link, score: score(link, index) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((item) => item.link)
}

export function friendlyLinkLabel(
  link: string,
  providerId: string,
  providerLabel: string,
  fr: boolean,
): string {
  try {
    const host = new URL(link).hostname.toLowerCase()
    if (host.includes("google.com"))
      return fr ? "Se connecter avec Google" : "Sign in with Google"
    if (host.includes("openai.com") || host.includes("chatgpt.com"))
      return fr ? "Se connecter avec ChatGPT" : "Sign in with ChatGPT"
    if (host.includes("claude.ai") || host.includes("anthropic.com"))
      return fr ? "Se connecter avec Claude" : "Sign in with Claude"
    if (host.includes("github.com"))
      return fr ? "Se connecter avec GitHub" : "Sign in with GitHub"
    if (host.includes("meta.com") || host.includes("facebook.com"))
      return fr ? "Se connecter avec Meta" : "Sign in with Meta"
  } catch {
    /* Fall through to provider label. */
  }
  const name = providerBrandName(providerId) ?? providerLabel
  return fr ? `Se connecter sur ${name}` : `Sign in on ${name}`
}

const DEVICE_METHOD = /\b(?:headless|device(?:[ -]?(?:code|flow|auth))?)\b/i
const BROWSER_METHOD = /\b(?:browser|web|localhost|loopback)\b/i

// Keep the original label (or terminal keystrokes) for the selected method.
// API keys and unrelated account choices must remain reachable.
export function remoteMethods<T extends { label?: string; type?: string }>(
  methods: T[],
): T[] {
  const device = (m: T) =>
    (!m.type || m.type === "oauth") && DEVICE_METHOD.test(m.label ?? "")
  if (!methods.some(device)) return methods
  return [
    ...methods.filter(device),
    ...methods.filter(
      (m) =>
        !device(m) &&
        ((m.type && m.type !== "oauth") || !BROWSER_METHOD.test(m.label ?? "")),
    ),
  ]
}

export function friendlyMethodCopy(
  method: { type?: string; label?: string },
  providerName: string,
  fr: boolean,
): { title: string; subtitle: string } {
  const raw = (method.label ?? "").trim()
  if (method.type === "oauth") {
    if (DEVICE_METHOD.test(raw)) {
      return {
        title: fr
          ? `Connexion par code (${providerName})`
          : `Sign in with a quick code (${providerName})`,
        subtitle: fr
          ? "Copiez un court code et validez sur le site"
          : "Copy a short code and approve on the website",
      }
    }
    if (BROWSER_METHOD.test(raw)) {
      return {
        title: fr
          ? `Se connecter avec ${providerName}`
          : `Sign in with ${providerName}`,
        subtitle: fr
          ? "Ouvre la page de connexion sur le bureau open-bot"
          : "Open the sign-in page on the open-bot desktop",
      }
    }
    return {
      title:
        raw ||
        (fr
          ? `Se connecter avec ${providerName}`
          : `Sign in with ${providerName}`),
      subtitle: fr
        ? "Utilise votre compte existant, sans partager de mot de passe"
        : "Uses your existing account — no password shared",
    }
  }
  return {
    title:
      raw && !/^manually enter api key$/i.test(raw)
        ? raw
        : fr
          ? "Utiliser une clé API"
          : "Use an API key",
    subtitle: fr
      ? "Collez une clé depuis les paramètres de votre compte"
      : "Paste a key from your account settings",
  }
}
