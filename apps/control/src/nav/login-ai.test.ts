import { expect, test } from "bun:test"
import {
  desktopService,
  desktopSite,
  loginFormAllowed,
  loginLanding,
  reservedLoginOrigin,
  taskLanding,
} from "./desktop-login-sites"
import { aiLogins } from "./login-ai"
import { exerciseLogin, headed } from "./login-fixture"

const entries = {
  openai: "chatgpt.com/auth/login",
  "openai-platform": "platform.openai.com/login",
  anthropic: "claude.ai/login",
  "claude-console": "platform.claude.com/login",
  zai: "chat.z.ai/auth",
  grok: "grok.com/sign-in",
  xai: "console.x.ai/login",
  mistral: "chat.mistral.ai/login",
  "mistral-console": "console.mistral.ai/login",
  openrouter: "openrouter.ai/sign-in",
  groq: "console.groq.com/login",
  poe: "poe.com/login",
  perplexity: "www.perplexity.ai/login",
  deepseek: "chat.deepseek.com/sign_in",
  "deepseek-platform": "platform.deepseek.com/sign_in",
  kimi: "platform.kimi.ai/login",
  minimax: "platform.minimax.io/login",
}

test("AI shortcuts select the requested chat site, developer console or existing account guide", () => {
  for (const [alias, id] of Object.entries({
    "Open AI": "openai",
    ChatGPT: "openai",
    "OpenAI Console": "openai-platform",
    Claude: "anthropic",
    Antropic: "anthropic",
    "Anthropic Console": "claude-console",
    "Z.AI": "zai",
    GLM: "zai",
    "x.ai": "xai",
    Grok: "grok",
    "Le Chat": "mistral",
    "Mistral Console": "mistral-console",
    "DeepSeek Platform": "deepseek-platform",
    Gemini: "google",
    "Google AI Studio": "google",
    "GitHub Copilot": "github",
  }))
    expect(desktopService(alias)?.id).toBe(id)
  expect(desktopService("copilot")).toBeUndefined()
  expect(desktopService("openai --api-key")).toBeUndefined()
  expect(desktopSite("https://api.openai.com")).toBeUndefined()
  for (const host of [
    "api.openai.com",
    "api.anthropic.com",
    "auth.openai.com",
    "accounts.x.ai",
    "v2.auth.mistral.ai",
    "api.z.ai",
  ]) {
    expect(reservedLoginOrigin("https://" + host)).toBe(true)
    expect(desktopSite("https://" + host)).toBeUndefined()
  }
})

test("every AI product separates its fixed sign-in and account pages from API, OAuth and other products", () => {
  expect(aiLogins.map((site) => site.id).sort()).toEqual(
    Object.keys(entries).sort(),
  )
  for (const [id, path] of Object.entries(entries)) {
    const site = desktopService(id)!
    expect(site.fields?.ai).toBeDefined()
    expect(site.entry).toBe("https://" + path)
    expect(loginFormAllowed(site, site.entry)).toBe(true)
    expect(loginLanding(site, site.entry)).toBe("stillSigningIn")
    expect(loginLanding(site, site.landing)).toBe("home")
    expect(taskLanding(site, site.landing)).toBe(site.landing)
    for (const other of aiLogins) {
      if (other.id === id) continue
      expect(loginFormAllowed(site, other.entry)).toBe(false)
      expect(loginLanding(site, other.landing)).not.toBe("home")
    }
    for (const url of [
      site.entry + "?redirect=/",
      site.entry + "?next=https://example.test",
      site.entry + "#auth",
      site.entry + "?client_id=other",
      site.entry.replace("https://", "https://user@"),
      site.entry.replace(site.origin, site.origin + ".example.org"),
      site.origin + "/oauth/authorize",
      site.origin + "/signup",
      site.origin + "/api-keys",
      site.origin + "/settings/organization/api-keys",
      site.origin + "/billing",
      site.landing + "?code=private",
      site.landing + "#access_token=private",
    ]) {
      expect(loginFormAllowed(site, url)).toBe(false)
      expect(loginLanding(site, url)).not.toBe("home")
      expect(() => taskLanding(site, url)).toThrow()
    }
  }
})

test("only pinned identity routes and the selected product's return can advance a shared login", () => {
  const auth = "https://auth.openai.com"
  for (const id of ["openai", "openai-platform"]) {
    const site = desktopService(id)!
    for (const path of [
      "/log-in",
      "/log-in/password",
      "/email-verification",
      "/mfa/push",
    ]) {
      expect(loginFormAllowed(site, auth + path)).toBe(true)
      expect(loginFormAllowed(site, auth + path + "?state=external")).toBe(
        false,
      )
      expect(loginLanding(site, auth + path)).not.toBe("home")
    }
    expect(loginFormAllowed(site, auth + "/oauth/authorize")).toBe(false)
    expect(loginFormAllowed(site, auth + "/create-account")).toBe(false)
  }
  const grok = desktopService("grok")!
  const account = "https://accounts.x.ai/sign-in"
  expect(loginFormAllowed(grok, account + "?redirect=grok-com&mwbv=true")).toBe(
    true,
  )
  for (const suffix of [
    "",
    "?redirect=other",
    "?redirect=grok-com&redirect=grok-com",
    "?redirect=grok-com&next=/",
    "?redirect=grok-com#login",
  ])
    expect(loginFormAllowed(grok, account + suffix)).toBe(false)
  const mistral =
    "https://v2.auth.mistral.ai/login?flow=eea3929f-a147-44f5-b154-5c325cc6594a&return_to="
  for (const id of ["mistral", "mistral-console"]) {
    const site = desktopService(id)!
    const login = mistral + encodeURIComponent(site.origin + "/")
    expect(loginFormAllowed(site, login)).toBe(true)
    for (const url of [
      mistral + "https://example.org",
      login + "&return_to=" + site.origin,
      login + "&next=/",
      login + "profile",
      login + "#other",
      login.replace("eea3929f", "other"),
      mistral +
        (id === "mistral"
          ? "https://console.mistral.ai"
          : "https://chat.mistral.ai"),
    ])
      expect(loginFormAllowed(site, url)).toBe(false)
  }
})

// Independent markup pins for every product, including the developer
// consoles. A public shell or a leftover account button during a challenge
// must not unlock the normal desktop. These are local contract fixtures.
const members = {
  openai: "data-testid=accounts-profile-button",
  "openai-platform": "data-testid=account-menu",
  anthropic: "data-testid=user-menu-button",
  "claude-console": "data-testid=account-menu",
  zai: "id=user-menu-button",
  grok: "data-testid=account-button",
  xai: 'aria-label="User menu"',
  mistral: 'aria-label="Account menu"',
  "mistral-console": 'aria-label="User menu"',
  openrouter: "class=cl-userButtonTrigger",
  groq: "class=cl-userButtonTrigger",
  poe: 'aria-label="Profile"',
  perplexity: "data-testid=user-profile-button",
  deepseek: "data-testid=user-menu",
  "deepseek-platform": 'aria-label="User profile"',
  kimi: 'aria-label="User menu"',
  minimax: 'aria-label="Account menu"',
} satisfies Record<keyof typeof entries, string>

for (const [id, marker] of Object.entries(members)) {
  headed(
    id + " requires an account on its own clean return page",
    async () => {
      const site = desktopService(id)!
      const home = new URL(site.landing).pathname
      const login =
        "<form><input type=email><button type=submit>Continue</button></form>"
      await exerciseLogin(
        id,
        new URL(site.entry).pathname,
        login,
        async ({ guide, show, posts }) => {
          const inspect = () => guide.run({ action: "inspect" })
          expect(await inspect()).toMatchObject({
            phase: "username",
            identifier: "email",
          })
          const member = "<button " + marker + ">Fixture user</button>"
          for (const html of [
            "<header>Public home</header>",
            member + "<button>Sign in</button>",
            member + "<input type=password>",
            member + "<h2>Authorize access</h2>",
            member + "<div role=alert>Too many attempts.</div>",
          ]) {
            await show(html, home)
            expect((await inspect()).phase).not.toBe("account")
          }
          await show(member, home)
          expect(await inspect()).toMatchObject({
            phase: "account",
            generation: expect.stringMatching(/^[0-9a-f]{64}$/),
          })
          expect(posts).toHaveLength(0)
        },
      )
    },
    30000,
  )
}
