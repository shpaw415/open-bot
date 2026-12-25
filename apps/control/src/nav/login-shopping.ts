import type { LoginProfile } from "./login-profile"

const etsy = "https://www.etsy.com"
const aliExpress = "https://www.aliexpress.com"
const alibaba = "https://login.alibaba.com"
const alibabaHome = "https://www.alibaba.com"

// Direct requests to /identity/signin expire without a fresh session.
// This public entry gets the site's own redirect for the selected store.
function newegg(store: "com" | "ca"): LoginProfile {
  const origin = `https://secure.newegg.${store}`
  const home = `https://www.newegg.${store}`
  const landing = `${home}/`
  const path = "/NewMyAccount/AccountLogin.aspx"
  const submit = "button#signInSubmit[name=signIn]"
  return {
    id: store === "com" ? "newegg" : "newegg-ca",
    aliases: store === "com" ? ["newegg-us"] : [],
    name: store === "com" ? "Newegg US" : "Newegg Canada",
    origin,
    origins: [home, `https://newegg.${store}`],
    paths: ["/", path, "/login/signin", "/identity/signin"],
    entry: `${origin}${path}?nextpage=${encodeURIComponent(landing)}`,
    landing,
    home: /^\/$/,
    login: [{ origin, path: /^\/identity\/signin$/ }],
    fields: {
      identifier: "email",
      username: "input#labeled-input-signEmail[name=signEmail]",
      password: "input[name=password][autocomplete=current-password]",
      nextLabels: [
        "Sign in",
        "Continue",
        "Se connecter",
        "Connexion",
        "Continuer",
      ],
      signInLabels: ["Sign in", "Se connecter", "Connexion"],
      next: `.signin-step-1 ${submit}`,
      signIn: `.signin-step-2 ${submit}`,
      // Segmented codes may submit on the last digit without a review.
      challenge:
        ".signin-step-3 .form-v-code, .signin-step-4, input[name=ngcaptcha]",
      alerts: ".form-error-message, .alert-body, [role=alert]",
      account: ".header2021-account.header2021-account-member",
      errors: {
        credentials: ["your email address and password do not match"],
        recovery: ["you need to change your password"],
      },
    },
  }
}

const etsySignIn = '#join-neu-form button[name=submit_attempt][value="sign-in"]'
const expressButton = 'button.cosmos-btn-primary[type="button"]'

export const shoppingLogins: LoginProfile[] = [
  {
    id: "etsy",
    name: "Etsy",
    origin: etsy,
    origins: ["https://etsy.com"],
    paths: ["/", "/signin", "/signin/"],
    entry: `${etsy}/signin`,
    landing: `${etsy}/`,
    home: /^\/(?:ca(?:-fr)?\/?)?$/,
    login: [{ origin: etsy, path: /^\/(?:ca(?:-fr)?\/)?signin\/?$/ }],
    fields: {
      identifier: "email_or_username",
      username: "input#join_neu_email_field",
      password: "input#join_neu_password_field",
      submitPaths: ["/signin", "/signin/", "/join/sign_in"],
      nextLabels: ["Continue", "Continuer", "Sign in", "Se connecter"],
      signInLabels: ["Sign in", "Se connecter", "Connexion"],
      next: etsySignIn,
      signIn: etsySignIn,
      code: '#join-neu-form input[autocomplete="one-time-code"], #join-neu-form input[name=security_code]',
      verify: "#join-neu-form button[type=submit]",
      verifyLabels: [
        "Verify",
        "Sign in",
        "Continue",
        "Vérifier",
        "Se connecter",
        "Continuer",
      ],
      alerts:
        "#join-neu-form .wt-validation__message, #join-neu-form .wt-alert, [role=alert]",
      account:
        'header button[aria-label="Your account" i], header button[aria-label="Votre compte" i], header a[href^="/signout"]',
      errors: {
        credentials: [
          "your email or password is incorrect",
          "your email address and password don't match",
        ],
      },
    },
  },
  {
    id: "aliexpress",
    name: "AliExpress",
    origin: aliExpress,
    origins: ["https://aliexpress.com", "https://login.aliexpress.com"],
    paths: ["/", "/p/ug-login-page/login.html"],
    entry: `${aliExpress}/p/ug-login-page/login.html`,
    landing: `${aliExpress}/`,
    home: /^\/$/,
    login: [{ origin: aliExpress, path: /^\/p\/ug-login-page\/login\.html$/ }],
    fields: {
      scripted: true,
      identifier: "email_or_phone",
      username: "input.cosmos-input[autocomplete~=username]",
      password:
        "input#fm-login-password[name=fm-login-password], input#fm-history-login-password[name=fm-history-login-password]",
      // The Continue button is outside the identifier form. Never choose
      // another primary action such as creating an account or a password.
      detached: ["username", "password"],
      next: expressButton,
      nextLabels: ["Continue", "Continuer"],
      signIn: expressButton,
      signInLabels: ["Sign in", "Log in", "Se connecter", "Connexion"],
      challenge:
        'input[autocomplete="one-time-code"], .nfm-create-submit, .nfm-password-validate',
      alerts: ".nfm-login-input-error-text, [role=alert]",
      account:
        '[class*="my-account--menuItem--"] [class*="my-account--limitName--"]',
      errors: {
        credentials: ["your account name or password is incorrect"],
        locked: ["your account has been deactivated"],
      },
    },
  },
  {
    id: "alibaba",
    aliases: ["aliabba"],
    name: "Alibaba.com",
    origin: alibaba,
    origins: [alibabaHome, "https://alibaba.com"],
    paths: ["/", "/newlogin/icbuLogin.htm"],
    entry: `${alibaba}/newlogin/icbuLogin.htm?return_url=${alibabaHome}`,
    landing: `${alibabaHome}/`,
    home: /^\/$/,
    login: [
      {
        origin: alibaba,
        path: /^\/newlogin\/icbuLogin\.htm$/,
        query: { return_url: alibabaHome },
      },
    ],
    fields: {
      scripted: true,
      identifier: "email",
      username:
        'form[class*="CheckEmail--emailForm--"] input.icbu-input[name=email], [class*="MainSignIn--formSection--"] input[name=account]',
      password:
        '[class*="MainSignIn--passwordGroup--"] input[name=password][autocomplete=current-password]',
      next: 'form[class*="CheckEmail--emailForm--"] button[class*="Button--xmanButtonPrimary--"]',
      nextLabels: ["Continue", "Continuer"],
      detached: ["credentials", "password"],
      signInLabels: ["Sign in", "Log in", "Se connecter", "Connexion"],
      signIn: 'button[class*="MainSignIn--submitButton--"]',
      challenge: '[class*="EmailCodeSignIn--codeInput--"]',
      alerts:
        '[class*="Notification--error--"], [class*="MainSignIn--inputError--"], [role=alert]',
      account: ".tnh-loggedin",
      errors: {
        identifier: ["this account does not exist"],
        credentials: [
          "your account name or password is incorrect",
          "your email, member id, or password do not match",
        ],
        locked: ["account is frozen", "your account has been restricted"],
        recovery: ["your account is at risk"],
      },
    },
  },
  newegg("com"),
  newegg("ca"),
]
