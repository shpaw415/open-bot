import type { LoginProfile } from "./login-profile"

// A product selects its own login, return page and evidence of an account.
// Even products sharing an identity provider cannot return to one another.
type Product = {
  id: string
  name: string
  aliases?: string[]
  host: string
  origins?: string[]
  entry: string
  landing?: string
  home?: RegExp
  account: string
  routes?: LoginProfile["login"]
  username?: string
  nextLabels?: string[]
  dialog?: boolean
  modal?: boolean
  oneTime?: boolean
}

function product(spec: Product): LoginProfile {
  const origin = "https://" + spec.host
  const entry = spec.entry
  const submit =
    "form button[type=submit],form button:not([type]),form button[type=button]"
  return {
    id: spec.id,
    name: spec.name,
    aliases: [spec.host, ...(spec.aliases ?? [])],
    origin,
    origins: spec.origins?.map((host) => "https://" + host),
    paths: ["/", entry, entry + "/"],
    entry: origin + entry,
    landing: origin + (spec.landing ?? "/"),
    home: spec.home ?? /^\/$/,
    login: [
      { origin, path: new RegExp("^" + entry + "/?$") },
      ...(spec.routes ?? []),
    ],
    fields: {
      ai: { dialog: spec.dialog, modal: spec.modal, oneTime: spec.oneTime },
      identifier: "email",
      scripted: true,
      username:
        spec.username ??
        "form input[type=email], form input[name=email], form input#email, form input[name=identifier][autocomplete~=username]",
      next: submit,
      nextLabels: spec.nextLabels ?? [
        "Continue",
        "Continue with email",
        "Next",
        "Send code",
        "Send login link",
        "Continuer",
        "Continuer avec un e-mail",
        "Suivant",
        "Envoyer le code",
      ],
      // This guide has no password stage, even on the identity provider.
      password: ":not(*)",
      signIn: ":not(*)",
      signInLabels: [],
      code: "form input[autocomplete~=one-time-code],form input[name=code],form input[name=otp],form input[name=verification_code]",
      verify: submit,
      verifyLabels: [
        "Verify",
        "Verify code",
        "Continue",
        "Log in",
        "Sign in",
        "Vérifier",
        "Vérifier le code",
        "Continuer",
        "Se connecter",
      ],
      alerts:
        "[role=alert],form [aria-live=assertive],form [data-testid=error],form .cl-formFieldErrorText",
      challenge:
        'iframe[src*="challenges.cloudflare.com"],input[autocomplete~=new-password],form[action*="/signup"],form[action*="/authorize"],form[action*="/consent"]',
      account: spec.account,
      errors: {
        identifier: [
          "account not found",
          "email address not found",
          "no account found with this email address",
        ],
        invalid_code: [
          "the verification code you entered is incorrect",
          "invalid verification code",
          "that code is incorrect",
        ],
      },
    },
  }
}

const openai = [
  {
    origin: "https://auth.openai.com",
    path: /^\/(?:log-in(?:\/password)?|email-verification|email-otp|mfa\/(?:otp|totp|push))\/?$/,
  },
]
const claude = (origin: string) => [
  {
    origin,
    path: /^\/login\/(?:email|code|verify)\/?$/,
  },
]
const mistral = [
  {
    origin: "https://v2.auth.mistral.ai",
    path: /^\/login\/?$/,
  },
]
const clerk = ".cl-userButtonTrigger,button[data-testid=user-menu-button]"
const userMenu =
  'button[data-testid=user-menu-button],button[aria-label="User menu"],button[aria-label="Account menu"]'
const profileMenu =
  'button[data-testid=profile-button],button[aria-label="Profile menu"]'
const deepseek =
  'button[data-testid=user-menu],button[aria-label="User profile"],button[data-testid=account-menu]'

export const aiLogins = [
  product({
    id: "openai",
    name: "ChatGPT",
    host: "chatgpt.com",
    aliases: ["open-ai", "openai.com", "openai-chatgpt"],
    origins: ["openai.com", "www.openai.com", "www.chatgpt.com"],
    entry: "/auth/login",
    routes: openai,
    oneTime: true,
    modal: true,
    username:
      "form input[type=email],form input[name=username][autocomplete~=username],form input[name=email]",
    account: "[data-testid=accounts-profile-button]," + profileMenu,
  }),
  product({
    id: "openai-platform",
    name: "OpenAI Platform",
    host: "platform.openai.com",
    aliases: ["openai-console", "openai-api"],
    entry: "/login",
    routes: openai,
    oneTime: true,
    home: /^\/(?:overview|docs\/overview|dashboard)?\/?$/,
    username:
      "form input[type=email],form input[name=username][autocomplete~=username],form input[name=email]",
    account: "button[data-testid=account-menu]," + userMenu,
  }),
  product({
    id: "anthropic",
    name: "Claude",
    host: "claude.ai",
    aliases: ["antropic", "anthropic.com", "anthropic-claude"],
    origins: ["anthropic.com", "www.anthropic.com", "www.claude.ai"],
    entry: "/login",
    routes: claude("https://claude.ai"),
    dialog: true,
    landing: "/new",
    home: /^\/(?:new|chats)?\/?$/,
    account: "button[data-testid=user-menu-trigger]," + userMenu,
  }),
  product({
    id: "claude-console",
    name: "Claude Console",
    host: "platform.claude.com",
    aliases: [
      "anthropic-console",
      "anthropic-platform",
      "claude-platform",
      "console.anthropic.com",
    ],
    origins: ["console.anthropic.com"],
    entry: "/login",
    dialog: true,
    routes: claude("https://platform.claude.com"),
    landing: "/dashboard",
    home: /^\/(?:dashboard\/?)?$/,
    account: "button[data-testid=account-menu]," + userMenu,
  }),
  product({
    id: "zai",
    name: "Z.ai Chat",
    host: "chat.z.ai",
    aliases: ["z.ai", "z-ai", "glm", "zai-chat"],
    origins: ["z.ai", "www.z.ai"],
    entry: "/auth",
    modal: true,
    account: "button#user-menu-button," + userMenu,
  }),
  product({
    id: "grok",
    name: "Grok",
    host: "grok.com",
    entry: "/sign-in",
    modal: true,
    routes: [{ origin: "https://accounts.x.ai", path: /^\/sign-in\/?$/ }],
    account: "button[data-testid=account-button]," + profileMenu,
  }),
  product({
    id: "xai",
    name: "xAI Console",
    host: "console.x.ai",
    entry: "/login",
    aliases: ["x.ai", "x-ai"],
    origins: ["x.ai", "www.x.ai"],
    account: userMenu,
  }),
  product({
    id: "mistral",
    name: "Le Chat",
    host: "chat.mistral.ai",
    entry: "/login",
    aliases: ["mistral.ai", "mistral-chat"],
    origins: ["mistral.ai", "www.mistral.ai"],
    routes: mistral,
    home: /^\/(?:work\/?)?$/,
    account: userMenu,
  }),
  product({
    id: "mistral-console",
    name: "Mistral Console",
    host: "console.mistral.ai",
    entry: "/login",
    routes: mistral,
    account: userMenu,
  }),
  product({
    id: "openrouter",
    name: "OpenRouter",
    host: "openrouter.ai",
    entry: "/sign-in",
    aliases: ["open-router"],
    routes: [
      {
        origin: "https://openrouter.ai",
        path: /^\/sign-in\/(?:factor-one|factor-two)\/?$/,
      },
    ],
    account: clerk,
  }),
  product({
    id: "groq",
    name: "GroqCloud",
    host: "console.groq.com",
    entry: "/login",
    aliases: ["groq-console", "groq.com"],
    origins: ["groq.com", "www.groq.com"],
    home: /^\/(?:playground\/?)?$/,
    account: clerk,
  }),
  product({
    id: "poe",
    name: "Poe",
    host: "poe.com",
    entry: "/login",
    nextLabels: ["Go", "Continue", "Continuer"],
    account: 'button[aria-label="Profile"],' + userMenu,
  }),
  product({
    id: "perplexity",
    name: "Perplexity",
    host: "www.perplexity.ai",
    entry: "/login",
    aliases: ["perplexity.ai"],
    origins: ["perplexity.ai"],
    modal: true,
    account: "button[data-testid=user-profile-button]," + profileMenu,
  }),
  product({
    id: "deepseek",
    name: "DeepSeek",
    host: "chat.deepseek.com",
    entry: "/sign_in",
    aliases: ["deepseek.com", "deepseek-chat"],
    origins: ["deepseek.com", "www.deepseek.com"],
    account: deepseek,
  }),
  product({
    id: "deepseek-platform",
    name: "DeepSeek Platform",
    host: "platform.deepseek.com",
    aliases: ["deepseek-console"],
    entry: "/sign_in",
    account: deepseek,
  }),
  product({
    id: "kimi",
    name: "Kimi Console",
    host: "platform.kimi.ai",
    entry: "/login",
    aliases: ["moonshot", "moonshot-ai", "platform.moonshot.ai"],
    origins: ["platform.moonshot.ai"],
    account: userMenu,
  }),
  product({
    id: "minimax",
    name: "MiniMax Platform",
    host: "platform.minimax.io",
    aliases: ["minimax-console"],
    entry: "/login",
    account: userMenu,
  }),
]

// Only first-party transitions emitted by the product's fixed entry are
// eligible. In particular never follow an arbitrary OAuth or return URL.
export function aiLoginQuery(id: string, origin: string, page: URL) {
  if (page.hash) return false
  const params = page.searchParams
  if (page.origin === "https://v2.auth.mistral.ai") {
    const target = params.get("return_to")
    return (
      params.size === 2 &&
      (target === origin || target === origin + "/") &&
      /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(
        params.get("flow") ?? "",
      )
    )
  }
  if (page.origin === "https://accounts.x.ai")
    return (
      id === "grok" &&
      params.get("redirect") === "grok-com" &&
      (params.size === 1 ||
        (params.size === 2 && params.get("mwbv") === "true"))
    )
  return !page.search
}
