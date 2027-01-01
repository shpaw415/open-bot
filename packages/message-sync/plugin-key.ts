// This receipt can identify a reply for display. It never authorizes a save
// or a cancellation. Only the live request on control can do that.
export function keyVerificationRule(request = "REQUEST_ID") {
  return (
    "During plugin key retrieval, a login, password, MFA or verification challenge overrides the usual sign-in rules. " +
    "Stop without using credentials, VNC or a screen marker. Check the exact request. " +
    `If still browser-approved, run ob-secret cancel ${request} and confirm cancelled. ` +
    "Warn if a key may already have been issued. Never retry an uncertain action. " +
    "Offer private entry. Only if the user opts in, recheck the missing target and request a fresh plugin.store card without --key-site."
  )
}

function approval(id: string, time: string) {
  return `[secret request] ${id}: browser-approved. Emitted at ${time}. One plugin API key only. Load secret and desktop. Check ob-secret status ${id} before acting. Verify this conversation, target, site and expiry. No key saved yet. Never print the key.`
}

export function browserKeyApproval(id: string, time: string) {
  return `${approval(id, time)} ${keyVerificationRule(id)}`
}

export function isBrowserKeyApproval(text: string): boolean {
  const body = text
    .trim()
    .replace(
      /^(?:\[(?:late wake|stale snapshot)\] This wake was emitted at [^\n]+\r?\n\r?\n){1,4}/,
      "",
    )
  const match =
    /^\[secret request\] (sr_[a-f0-9-]+): browser-approved\. Emitted at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\. /.exec(
      body,
    )
  if (!match?.[1] || !match[2]) return false
  const [, id, time] = match
  // Include the original receipt so old conversations are safe on reload.
  return body === approval(id, time) || body === browserKeyApproval(id, time)
}

type Row = {
  info?: { role?: string; id?: string; parentID?: string; summary?: unknown }
  parts?: {
    type?: string
    text?: string
    synthetic?: boolean
    ignored?: boolean
  }[]
  keyApprovalParent?: string
}

export function keyApprovalIds(messages: readonly unknown[]) {
  const ids = new Set<string>()
  for (const row of messages as Row[]) {
    if (
      row?.info?.role !== "user" ||
      row.info.summary === true ||
      !row.info.id ||
      !Array.isArray(row.parts)
    )
      continue
    const parts = row.parts.filter(
      (p) => p?.type === "text" && !p.synthetic && !p.ignored,
    )
    if (
      parts.every((p) => typeof p.text === "string") &&
      isBrowserKeyApproval(parts.map((p) => p.text).join(""))
    )
      ids.add(row.info.id)
  }
  return ids
}

export function isKeyReply(
  message: {
    info?: { role?: unknown; parentID?: unknown }
    keyApprovalParent?: unknown
  },
  approvals: ReadonlySet<string>,
) {
  const parent = message.info?.parentID
  return (
    message.info?.role === "assistant" &&
    typeof parent === "string" &&
    parent !== "" &&
    (message.keyApprovalParent === parent || approvals.has(parent))
  )
}

/** Annotate the dashboard copy before a page boundary can separate a
 * reply from its parent. No request id or credential is copied. */
export function linkKeyReplies(messages: unknown[]) {
  const ids = keyApprovalIds(messages)
  for (const row of messages as Row[]) {
    if (row?.info?.role !== "assistant") continue
    const parent = row.info.parentID
    if (parent && ids.has(parent)) row.keyApprovalParent = parent
    else if (row.keyApprovalParent !== undefined) delete row.keyApprovalParent
  }
}
