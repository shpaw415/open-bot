import type { LoginFields, LoginProfile } from "./login-profile"

const personal = "https://outlook.live.com"
const office = "https://outlook.office.com"
const cloud = "https://outlook.cloud.microsoft"
const entra = "https://login.microsoftonline.com"
const live = "https://login.live.com"

// Both mail apps start at the same Microsoft sign-in page. Only the
// Outlook web client with the selected mailbox's return address may use it.
const authorize = {
  origin: entra,
  path: /^\/common\/oauth2\/v2\.0\/authorize$/,
}
const client = "9199bf20-a13f-4107-85dc-02114787ef48"
const signIn = {
  origin: entra,
  path: /^\/common\/(?:login|SAS\/ProcessAuth|kmsi)$/,
}
// Handback opens the default mailbox. Exclude other accounts, delegated
// mailboxes, message links, compose windows and settings.
const home = /^\/mail(?:\/0)?(?:\/inbox)?\/?$/
const paths = ["/", "/mail", "/mail/", "/owa", "/owa/"]
const primary = "#idSIButton9, button[data-testid=primaryButton][type=submit]"
const fields = {
  username: "input[name=loginfmt], input#usernameEntry",
  password: "input[name=passwd], input#passwordEntry",
  next: primary,
  nextLabels: ["Next", "Suivant", "Continue", "Continuer"],
  signInLabels: ["Sign in", "Se connecter", "Connexion"],
  verifyLabels: [
    "Verify",
    "Vérifier",
    "Next",
    "Suivant",
    "Sign in",
    "Se connecter",
    "Continue",
    "Continuer",
  ],
  signIn: primary,
  code: "input#idTxtBx_SAOTCC_OTC",
  verify: "#idSubmit_SAOTCC_Continue",
  device: "#idDiv_SAOTCAS_Description, #idRichContext_DisplaySign",
  alerts:
    "#usernameError, #passwordError, #idTD_Error, #idSpan_SAOTCC_Error_OTC, #idDiv_SAOTCAS_Error, [role=alert]",
  account:
    "#O365_MeFlexPane_Button, #O365_MainLink_Me, #O365_HeaderRightRegion #mectrl_headerPicture",
  errors: {
    identifier: [
      "that microsoft account doesn't exist",
      "we couldn't find an account with that username",
      "ce compte microsoft n'existe pas",
    ],
    credentials: [
      "your account or password is incorrect",
      "votre compte ou votre mot de passe est incorrect",
    ],
    invalid_code: ["that code didn't work", "ce code n'a pas fonctionné"],
    limited: [
      "you've tried to sign in too many times",
      "you've tried too many times",
      "vous avez essayé de vous connecter trop de fois",
    ],
    recovery: ["your password has expired", "votre mot de passe a expiré"],
  },
} satisfies LoginFields

export const outlookLogins: LoginProfile[] = [
  {
    id: "outlook",
    aliases: ["hotmail", "outlook-personal"],
    name: "Outlook.com",
    origin: personal,
    origins: [
      "https://outlook.com",
      "https://www.outlook.com",
      "https://hotmail.com",
      "https://www.hotmail.com",
    ],
    paths,
    // Without Microsoft's account prompt a signed-out visitor can land on
    // a product page instead of the Outlook sign-in screen.
    entry: `${personal}/mail/?prompt=select_account`,
    landing: `${personal}/mail/`,
    home,
    login: [
      {
        ...authorize,
        query: { client_id: client, redirect_uri: `${personal}/mail/` },
      },
      signIn,
      {
        origin: live,
        path: /^\/oauth20_authorize\.srf$/,
        query: {
          client_id: "51483342-085c-4d86-bf88-cf50c7252078",
          redirect_uri: `${entra}/common/federation/oauth2msa`,
        },
      },
      { origin: live, path: /^\/ppsecure\/post\.srf$/ },
    ],
    fields: {
      ...fields,
      identifier: "email_or_phone",
      submitPaths: [
        "/common/login",
        "/common/SAS/ProcessAuth",
        "/ppsecure/post.srf",
      ],
      code: `${fields.code}, input#idTxtBx_OTC_Password, input#otcEntry`,
      verify: `${fields.verify}, ${primary}`,
    },
  },
  {
    id: "outlook-work",
    aliases: ["outlook-365", "office365", "microsoft365"],
    name: "Outlook (work or school)",
    origin: office,
    origins: [cloud, "https://outlook.office365.com"],
    paths,
    entry: `${office}/mail/`,
    landing: `${cloud}/mail/`,
    homeOrigins: [office],
    home,
    login: [
      {
        ...authorize,
        query: { client_id: client, redirect_uri: `${cloud}/mail/` },
      },
      {
        ...authorize,
        query: { client_id: client, redirect_uri: `${office}/mail/` },
      },
      signIn,
    ],
    fields: {
      ...fields,
      identifier: "email",
      submitPaths: ["/common/login", "/common/SAS/ProcessAuth"],
    },
  },
]
