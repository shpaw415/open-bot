import type { LoginFields, LoginProfile } from "./login-profile"

// The three consumer sites render the same sign-in panel. Its CSS names and
// generated input IDs vary. Match the form structure and verify each native
// label against the control it describes in Chrome before allowing any edits.
const form = 'form:has(> div > input[type="password"])'
const submit = form + ' > div > button[type="submit"]'
const actions = ["Sign in", "Se connecter"]
const fields: LoginFields = {
  steam: true,
  scripted: true,
  identifier: "username",
  username: form + ' > div > input[type="text"]',
  password: form + ' > div > input[type="password"]',
  next: submit,
  signIn: submit,
  nextLabels: actions,
  signInLabels: actions,
  alerts: form + ' > div:has(> button[type="submit"]) + div, [role="alert"]',
  account: "#global_actions #account_pulldown",
  errors: {
    credentials: [
      "please check your password and account name and try again",
      "the account name or password that you have entered is incorrect",
      "the account name or password you entered is incorrect",
      "vérifiez votre mot de passe et votre nom de compte, puis réessayez",
      "le nom de compte ou le mot de passe que vous avez saisi est incorrect",
    ],
    limited: ["too many login failures", "trop de tentatives de connexion"],
  },
}
const store = "https://store.steampowered.com"
const community = "https://steamcommunity.com"
const support = "https://help.steampowered.com"

export const steamLogins: LoginProfile[] = [
  {
    id: "steam",
    name: "Steam Store",
    aliases: [
      "steam-store",
      "steampowered",
      "steampowered.com",
      "store.steampowered.com",
    ],
    origin: store,
    origins: ["https://steampowered.com", "https://www.steampowered.com"],
    paths: ["/", "/login", "/login/"],
    entry: store + "/login/",
    login: [{ origin: store, path: /^\/login\/?$/ }],
    home: /^\/$/,
    landing: store + "/",
    fields,
  },
  {
    id: "steam-community",
    name: "Steam Community",
    aliases: [
      "steamcommunity",
      "steamcommunity.com",
      "steam-market",
      "steam-workshop",
      "steam-discussions",
    ],
    origin: community,
    origins: ["https://www.steamcommunity.com"],
    paths: ["/", "/login", "/login/", "/login/home", "/login/home/"],
    entry: community + "/login/home/",
    login: [{ origin: community, path: /^\/login(?:\/home)?\/?$/ }],
    home: /^\/(?:(?:my|id\/[\w-]+|profiles\/\d{17})\/home\/?)?$/,
    landing: community + "/",
    fields,
  },
  {
    id: "steam-support",
    name: "Steam Support",
    aliases: ["steam-help", "help.steampowered.com"],
    origin: support,
    paths: [
      "/",
      "/login",
      "/login/",
      "/en/",
      "/fr/",
      "/en/login/",
      "/fr/login/",
    ],
    entry: support + "/login/",
    login: [{ origin: support, path: /^\/(?:(?:en|fr)\/)?login\/?$/ }],
    home: /^\/(?:(?:en|fr)\/?)?$/,
    landing: support + "/",
    fields,
  },
]
