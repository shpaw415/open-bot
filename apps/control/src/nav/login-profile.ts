// Built into control and the desktop image. The agent can select a service
// by name but cannot supply a selector, a redirect or an approved origin.
export type LoginFields = {
  username: string
  password: string
  code?: string
  next: string
  signIn: string
  signInLabels: string[]
  nextLabels: string[]
  verifyLabels?: string[]
  verify?: string
  alerts: string
  device?: string
  challenge?: string
  identifier?:
    | "email"
    | "phone"
    | "username"
    | "email_or_phone"
    | "email_or_username"
  // A named JavaScript step may have no conventional POST submitter.
  scripted?: boolean
  // Passwordless website sign-in. Only named sites may open a home dialog,
  // use a dialog form or offer the one-time-code alternative.
  ai?: { dialog?: boolean; modal?: boolean; oneTime?: boolean }
  // Steam uses anonymous inputs and a separate mobile confirmation step.
  steam?: true
  // A POST to the current pinned page is allowed. Other actions need a
  // literal path on that same origin, with no redirect or query parameters.
  submitPaths?: string[]
  // Only named JS controls on these steps may be outside the input form.
  detached?: ("username" | "password" | "credentials")[]
  // Only visible evidence of an authenticated account on a pinned home page.
  account: string
  // Literal, case-insensitive phrases in visible provider error regions.
  errors?: Partial<
    Record<
      | "identifier"
      | "password"
      | "credentials"
      | "invalid_code"
      | "expired_code"
      | "locked"
      | "limited"
      | "recovery",
      string[]
    >
  >
}
export type LoginProfile = {
  id: string
  aliases?: string[]
  name: string
  origin: string
  // Additional exact HTTPS origins accepted when requesting this service.
  origins?: string[]
  paths: string[]
  entry: string
  landing: string
  homeOrigins?: string[]
  home: RegExp
  // Field access is separate from both service aliases and return pages.
  login: { origin: string; path: RegExp; query?: Record<string, string> }[]
  fields: LoginFields
}
