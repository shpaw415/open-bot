import type { LoginProfile } from "./login-profile"

const nextLabels = ["Continue", "Next", "Continuer", "Suivant"]
const signInLabels = ["Sign in", "Log in", "Se connecter", "Connexion"]
const verifyLabels = [
  "Verify",
  "Verify code",
  "Continue",
  "Vérifier",
  "Vérifier le code",
  "Continuer",
]

// Storefronts use different hosts for credentials and for the signed-in
// account. Never carry a listing's return address into the login request.
function ebay(store: "com" | "ca"): LoginProfile {
  const origin = "https://signin.ebay." + store
  const home = "https://www.ebay." + store
  return {
    id: store === "com" ? "ebay" : "ebay-ca",
    aliases: store === "com" ? ["ebay-us"] : [],
    name: store === "com" ? "eBay US" : "eBay Canada",
    origin,
    origins: [home, "https://ebay." + store],
    paths: ["/", "/signin", "/signin/"],
    entry: origin + "/signin/",
    landing: home + "/",
    home: /^\/(?:myb\/Summary\/?)?$/,
    login: [
      { origin, path: /^\/(?:signin(?:\/(?:s|scl\/s)?)?|ws\/eBayISAPI\.dll)$/ },
    ],
    fields: {
      identifier: "email_or_username",
      submitPaths: ["/signin", "/signin/", "/signin/s", "/signin/scl/s"],
      username: 'input#userid[name="userid"]',
      password: 'input#pass[name="pass"]',
      nextLabels,
      signInLabels,
      verifyLabels,
      next: "button#signin-continue-btn",
      signIn: "button#sgnBt, input#sgnBt",
      code: 'input#pin[name="pin"], input[autocomplete="one-time-code"]',
      verify: "button#verify-btn, button#otp-submit",
      alerts:
        '#errormsg, #signin-error-msg, .inline-notice--attention, [role="alert"]',
      account:
        '#gh-ug .gh-ug-user, #gh-ug button[aria-expanded] b, .gh-identity__greeting button[aria-expanded], header a[href*="SignOut"]',
      errors: {
        credentials: [
          "email or password is incorrect",
          "your sign in information is incorrect",
        ],
      },
    },
  }
}

export const serviceLogins: LoginProfile[] = [
  ebay("com"),
  ebay("ca"),
  {
    id: "github",
    aliases: ["github-copilot"],
    name: "GitHub",
    origin: "https://github.com",
    origins: ["https://www.github.com"],
    paths: ["/", "/login"],
    entry: "https://github.com/login",
    landing: "https://github.com/",
    home: /^\/(?:dashboard\/?)?$/,
    login: [
      {
        origin: "https://github.com",
        path: /^\/(?:login|session|sessions\/(?:two-factor(?:\/(?:app|sms|mobile))?|verified-device))\/?$/,
      },
    ],
    fields: {
      identifier: "email_or_username",
      submitPaths: [
        "/session",
        "/sessions/two-factor",
        "/sessions/two-factor/app",
        "/sessions/two-factor/sms",
        "/sessions/verified-device",
      ],
      nextLabels,
      signInLabels,
      verifyLabels,
      username: 'input#login_field[name="login"]',
      password: 'input#password[name="password"]',
      next: 'form[action="/session"] [type="submit"][name="commit"]',
      signIn: 'form[action="/session"] [type="submit"][name="commit"]',
      code: 'input#app_totp, input[name="otp"], input#sms_totp',
      verify:
        'form[action^="/sessions/two-factor"] button[type="submit"], form[action^="/sessions/verified-device"] button[type="submit"]',
      alerts: '#js-flash-container .flash-error, .flash-error, [role="alert"]',
      account:
        'header button[data-login], button[aria-label="Open user navigation menu"], .AppHeader-user button, form[action="/logout"] button',
      errors: {
        credentials: ["incorrect username or password"],
        invalid_code: ["authentication code is invalid"],
      },
    },
  },
  {
    id: "gitlab",
    name: "GitLab",
    origin: "https://gitlab.com",
    origins: ["https://www.gitlab.com"],
    entry: "https://gitlab.com/users/sign_in",
    paths: ["/", "/users/sign_in"],
    landing: "https://gitlab.com/",
    home: /^\/(?:dashboard\/(?:projects|groups|todos)|explore\/projects)?\/?$/,
    login: [{ origin: "https://gitlab.com", path: /^\/users\/sign_in\/?$/ }],
    fields: {
      identifier: "email_or_username",
      submitPaths: ["/users/sign_in"],
      nextLabels,
      signInLabels,
      verifyLabels: [
        ...verifyLabels,
        "Verify code and sign in",
        "Vérifier le code et se connecter",
      ],
      username: 'input[name="user[login]"]',
      password: 'input[name="user[password]"]',
      next: 'form#new_user [type="submit"]',
      signIn:
        'form#new_user [type="submit"], form[action="/users/sign_in"] [data-testid="sign-in-button"]',
      code: 'input[name="user[otp_attempt]"]',
      verify: 'form[action="/users/sign_in"] [type="submit"]',
      alerts: '.flash-alert, .gl-alert-danger, [role="alert"]',
      account:
        '[data-testid="user-menu-toggle"], [data-testid="user-avatar-content"], .super-sidebar .user-avatar, a[href="/users/sign_out"]',
      errors: {
        credentials: ["invalid login or password"],
        invalid_code: ["invalid two-factor code"],
      },
    },
  },
  {
    id: "linkedin",
    name: "LinkedIn",
    origin: "https://www.linkedin.com",
    origins: ["https://linkedin.com"],
    paths: ["/", "/login", "/uas/login"],
    entry: "https://www.linkedin.com/login",
    landing: "https://www.linkedin.com/feed/",
    home: /^\/feed\/?$/,
    login: [
      {
        origin: "https://www.linkedin.com",
        path: /^\/(?:login|uas\/login(?:-submit)?|checkpoint\/(?:lg\/login-submit|challenge(?:\/verify)?))\/?$/,
      },
    ],
    fields: {
      scripted: true,
      submitPaths: [
        "/checkpoint/lg/login-submit",
        "/uas/login-submit",
        "/checkpoint/challenge/verify",
      ],
      detached: ["credentials"],
      nextLabels,
      verifyLabels: [...verifyLabels, "Submit", "Envoyer"],
      username:
        'input#username, input[name="session_key"], input[autocomplete="username"]',
      password:
        'input#password, input[name="session_password"], input[autocomplete="current-password"]',
      next: 'button[type="submit"]',
      signIn: 'button[type="submit"], button[type="button"][componentkey]',
      signInLabels: ["Sign in", "Se connecter", "Connexion", "S’identifier"],
      code: 'input#input__phone_verification_pin, input[name="pin"]',
      verify:
        'button#two-step-submit-button, form[action*="/checkpoint/"] button[type="submit"]',
      alerts:
        '#error-for-username, #error-for-password, .form__label--error, [role="alert"]',
      account:
        '.global-nav__me, #global-nav a[href^="/messaging/"], nav a[href*="/mynetwork/"], nav a[href*="/messaging/"]',
      errors: {
        password: [
          "that's not the right password",
          "the password you provided isn't correct",
        ],
      },
    },
  },
  {
    id: "wordpress",
    aliases: ["wordpress.com", "wpcom"],
    name: "WordPress.com",
    origin: "https://wordpress.com",
    origins: ["https://www.wordpress.com"],
    paths: ["/", "/log-in", "/log-in/"],
    entry: "https://wordpress.com/log-in/",
    landing: "https://wordpress.com/sites",
    home: /^\/(?:sites|home|reader|me)(?:\/[^/?#]+)?\/?$/,
    login: [
      {
        origin: "https://wordpress.com",
        path: /^\/log-in(?:\/(?:password|two-factor|verification-code))?\/?$/,
      },
    ],
    fields: {
      scripted: true,
      identifier: "email_or_username",
      username: 'input#usernameOrEmail, input[name="usernameOrEmail"]',
      password: 'input#password[name="password"]',
      nextLabels,
      signInLabels,
      verifyLabels: [...verifyLabels, ...signInLabels],
      next: 'form [type="submit"]',
      signIn: 'form [type="submit"]',
      code: 'input#auth_code, input[name="auth_code"], input[autocomplete="one-time-code"]',
      verify: 'form [type="submit"]',
      alerts:
        '.form-input-validation.is-error, .notice.is-error, [role="alert"]',
      account:
        'a.masterbar__item-me, .masterbar a[href="/me"], #wp-admin-bar-my-account a',
      errors: {
        identifier: [
          "we can't find an account with this username or email address",
        ],
      },
    },
  },
  {
    id: "discord",
    name: "Discord",
    origin: "https://discord.com",
    paths: ["/", "/login"],
    entry: "https://discord.com/login",
    landing: "https://discord.com/channels/@me",
    home: /^\/channels\/@me\/?$/,
    login: [{ origin: "https://discord.com", path: /^\/login\/?$/ }],
    fields: {
      scripted: true,
      username:
        'input[name="email"][autocomplete="username"], input[name="email"][type="text"]',
      password: 'input[name="password"][type="password"]',
      nextLabels,
      signInLabels,
      verifyLabels: [...verifyLabels, ...signInLabels],
      next: 'form button[type="submit"]',
      signIn: 'form button[type="submit"]',
      code: 'input[autocomplete="one-time-code"], input[name="code"]',
      verify: 'form button[type="submit"]',
      alerts: '[role="alert"], [class*="errorMessage_"]',
      account:
        'button[aria-label="User Settings"], button[aria-label="Paramètres utilisateur"], section[aria-label="User area"]',
      errors: {
        credentials: [
          "login or password is invalid",
          "email or password is invalid",
        ],
      },
    },
  },
]
