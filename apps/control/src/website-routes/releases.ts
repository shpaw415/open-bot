// Add a version here only after its authorized live run proves the approved
// fields, network destinations, review identity and isolated account access.
// Operator configuration can narrow this set but cannot approve new versions.
// A release also pins the exact cookie whose isolated service identity was
// checked, and the date the guided and manual flows were both reviewed.
const reviewed = new Map<
  string,
  { sessionCookie: string; reviewedOn: string }
>()

export function liveRoute(version: string) {
  return !!(
    reviewed.get(version)?.sessionCookie.startsWith("__Host-") &&
    (process.env.OPEN_BOT_PRIVATE_LOGIN_SITES ?? "")
      .split(",")
      .map((s) => s.trim())
      .includes(version)
  )
}

export function reviewedCookie(version: string) {
  return reviewed.get(version)?.sessionCookie
}
