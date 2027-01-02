import { pluginDeliveryId } from "../../../packages/message-sync/plugin-delivery"
import { isBrowserKeyApproval } from "../../../packages/message-sync/plugin-key"

export type CouncilReceiptTone = "success" | "warning" | "danger" | "info"

export type CouncilReceiptInfo = {
  title: string
  label: string
  tone: CouncilReceiptTone
}

const ISO_STAMP = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z"

const WAKE_BANNER =
  /^\[(late wake|stale snapshot)\] This wake was emitted at [^\n]+\r?\n/

// A standalone banner has no trailing wake to identify it. Match the
// membership sentence and optional status instruction through the end.
const STALE_NOTICE = new RegExp(
  "^\\[stale snapshot\\] This wake was emitted at " +
    ISO_STAMP +
    " and the council's membership changed since \\(\\d+ members? now\\)\\." +
    "(?: Treat the list below as a historical snapshot, not proof that the present members finished: run `ob-thread council status ([a-z0-9][a-z0-9:_-]*)` before closing the council or resuming anyone\\.)?$",
)

const COUNCIL_HEADER = /^\[council: ([a-z0-9][a-z0-9:_-]*)\] ([\s\S]+)$/

const HOLDER_WAKE = new RegExp(
  `^Member \\S+ went idle without a completion receipt — its last turn ([\\s\\S]*?)\\.(?: Emitted at ${ISO_STAMP}\\.)? The council is still working, so this is not the completion wake\\.[\\s\\S]*? Do not start a replacement writer\\.(?:\\r?\\n\\r?\\nLast reply:\\r?\\n[\\s\\S]*)?$`,
)

const NEVER_STARTED_WAKE = new RegExp(
  `^Member \\S+ never started\\.(?: Emitted at ${ISO_STAMP}\\.)? No brief was found after restart\\. Check council status before relaunching: [^\\n]+$`,
)

const COUNCIL_WAITING_WAKE = new RegExp(
  `^Member \\S+ is waiting for the user's answer to "([\\s\\S]+)"\\.(?: Emitted at ${ISO_STAMP}\\.)? The user was asked in the dashboard[\\s\\S]*This is not the completion wake: nothing is owed by you until the user answers\\.[\\s\\S]*If the user asks you about it, point them to the request\\.$`,
)

const TEAMMATE_WAITING_WAKE = new RegExp(
  `^\\S+ is waiting for the user's answer to "([\\s\\S]+)"\\.(?: Emitted at ${ISO_STAMP}\\.)? The user was asked in the dashboard[\\s\\S]*This is not the completion wake: nothing is owed by you until the user answers\\.[\\s\\S]*If the user asks you about it, point them to the request\\.$`,
)

const TEAMMATE_SUBJECT =
  /^Teammate (?:"([^\n]+)"|your delegated teammate) \([^)\s]+\) finished its current work\./

const TEAMMATE_SUBJECT_FOLLOWUP =
  /^Teammate (?:"([^\n]+)"|your delegated teammate) \([^)\s]+\) finished its current work\.$/

const COUNCIL_COMPLETION_TAILS = [
  "say now that it is released.",
  "once the work is delivered.",
  "Never re-prompt a reviewer or retry a watchdog stop.",
  "This is an automatic wake-up, not a user reply.",
  "Automatic plugin review wake, not a user reply or proof of approval.",
]

const TEAMMATE_COMPLETION_TAILS = [
  "the workspace files are still there.",
  "This is an automatic wake-up, not a user reply.",
  "Read the full transcript with `ob-thread read <session-id>`.",
]

const TEAMMATE_UPDATE = new RegExp(
  `^\\[teammate update from \\S+\\] Emitted at ${ISO_STAMP}\\. [\\s\\S]+$`,
)

const SCREEN_HEADER = /^\[screen\] ([\s\S]+)$/

const SCREEN_WAIT_TIMEOUT = new RegExp(
  `^Bounded screen wait timed out without a free slot\\.(?: Emitted at ${ISO_STAMP}\\.)? Retry with ob-thread screen \\S+ --ensure --wait \\d+ once another thread finishes\\.$`,
)

const SCREEN_READY = new RegExp(
  `^A screen slot freed up and is ready for this thread\\.(?: Emitted at ${ISO_STAMP}\\.)? Display :(\\d+) is now allocated to \\S+; continue browser work without switching screens\\.$`,
)

const SECRET_REQUEST = new RegExp(
  `^\\[secret request\\] sr_[a-f0-9-]+: (accepted|browser-approved|refused|declined|expired|unknown)\\.(?: Emitted at ${ISO_STAMP}\\.)? `,
)

const SECRET_ACCEPTED =
  "Continue the task. Acceptance does not confirm deployment completion."
const SECRET_NOT_ACCEPTED = "Do not retry or ask for credentials in chat."

function secretLabel(status: string, lang: "en" | "fr"): string {
  if (lang === "en") {
    return status === "accepted"
      ? "Accepted"
      : status === "refused"
        ? "Refused"
        : status === "declined"
          ? "Declined"
          : status === "expired"
            ? "Expired"
            : "Result unknown"
  }
  return status === "accepted"
    ? "Acceptée"
    : status === "refused"
      ? "Refusée"
      : status === "declined"
        ? "Déclinée"
        : status === "expired"
          ? "Expirée"
          : "Résultat inconnu"
}

const QUESTION_TITLE_MAX = 44

function stripWakeBanners(text: string): {
  body: string
  staleSnapshot: boolean
} {
  let body = text.trim()
  let staleSnapshot = false
  for (let stacked = 0; stacked < 4; stacked++) {
    const match = WAKE_BANNER.exec(body)
    if (!match) break
    if (match[1] === "stale snapshot") staleSnapshot = true
    body = body.slice(match[0].length).trimStart()
  }
  return { body, staleSnapshot }
}

function membershipChanged(
  lang: "en" | "fr",
  name?: string,
): CouncilReceiptInfo {
  return {
    title: name ?? (lang === "en" ? "Council" : "Conseil"),
    label: lang === "en" ? "Membership changed" : "Composition modifiée",
    tone: "warning",
  }
}

function cleanQuestionTitle(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim()
  if (!collapsed) return ""
  const chars = Array.from(collapsed)
  return chars.length > QUESTION_TITLE_MAX
    ? `${chars
        .slice(0, QUESTION_TITLE_MAX - 1)
        .join("")
        .trimEnd()}…`
    : collapsed
}

function waitingLabel(rawTitle: string, lang: "en" | "fr"): string {
  const title = cleanQuestionTitle(rawTitle)
  if (!title) {
    return lang === "en"
      ? "Waiting for your reply"
      : "En attente de votre réponse"
  }
  return lang === "en" ? `Waiting: ${title}` : `En attente : ${title}`
}

function holderLabel(detail: string, lang: "en" | "fr"): string {
  if (/usage limit|rate.?limit|quota|too many requests|\b429\b/i.test(detail)) {
    return lang === "en"
      ? "Member interrupted · rate limit"
      : "Membre interrompu · limite atteinte"
  }
  if (/\baborted\b/i.test(detail)) {
    return lang === "en"
      ? "Member interrupted · stopped"
      : "Membre interrompu · arrêté"
  }
  return lang === "en" ? "Member interrupted" : "Membre interrompu"
}

function parseDeferredRelaunch(
  rest: string,
  title: string,
  lang: "en" | "fr",
  isCouncil: boolean,
): CouncilReceiptInfo | null {
  const deferred = /^Deferred relaunch (delivered|FAILED|skipped): /.exec(rest)
  if (
    !deferred ||
    !rest.trimEnd().endsWith("This is an automatic notice, not a user reply.")
  ) {
    return null
  }
  const kind = deferred[1]
  if (kind === "delivered") {
    return {
      title,
      label:
        lang === "en"
          ? isCouncil
            ? "Member resumed"
            : "Resumed"
          : isCouncil
            ? "Membre relancé"
            : "Relancé",
      tone: "success",
    }
  }
  if (kind === "FAILED") {
    return {
      title,
      label: lang === "en" ? "Relaunch failed" : "Échec de la relance",
      tone: "danger",
    }
  }
  return {
    title,
    label: lang === "en" ? "Relaunch skipped" : "Relance ignorée",
    tone: "warning",
  }
}

// Automatic prompts use the user role. Match the generated wording as
// well as the header and closing anchor so a user mention, quoted example,
// or pasted log with commentary stays readable.
export function parseCouncilReceipt(
  text: string,
  lang: "en" | "fr" = "fr",
): CouncilReceiptInfo | null {
  const plugin = pluginDeliveryId(text)
  if (plugin) {
    return {
      title: plugin,
      label: lang === "en" ? "Plugin setup" : "Configuration du plugin",
      tone: "info",
    }
  }
  const { body, staleSnapshot } = stripWakeBanners(text)
  const notice = STALE_NOTICE.exec(body)
  if (notice || body === "[stale snapshot]") {
    return membershipChanged(lang, notice?.[1])
  }

  const councilMatch = COUNCIL_HEADER.exec(body)
  if (councilMatch) {
    const name = councilMatch[1] ?? ""
    const rest = (councilMatch[2] ?? "").trimEnd()

    const unverified =
      rest.startsWith("Review completion unverified for ") &&
      rest.includes("Automatic plugin review wake, not a user reply")
    // 1. Council completion or an unverified plugin review.

    const finished = /^All (\d+) members? finished their work\./.exec(rest)
    if (staleSnapshot && finished?.[0] === rest) {
      return membershipChanged(lang, name)
    }
    if (
      (finished || unverified) &&
      /This is an automatic wake-up, not a user reply|Automatic plugin review wake, not a user reply/.test(
        rest,
      ) &&
      COUNCIL_COMPLETION_TAILS.some((tail) => rest.endsWith(tail))
    ) {
      const count = finished?.[1] ?? "0"
      const numericCount = Number(count)
      const stalled = rest.includes(
        ". Possibly stopped mid-work (their last turn did not end cleanly): ",
      )
      if (staleSnapshot) return membershipChanged(lang, name)
      if (unverified) {
        return {
          title: name,
          label:
            lang === "en"
              ? "Review completion unverified"
              : "Fin de la revue à vérifier",
          tone: "warning",
        }
      }
      if (stalled) {
        return {
          title: name,
          label:
            lang === "en"
              ? `${count} finished · review`
              : numericCount <= 1
                ? `${count} terminé · à vérifier`
                : `${count} terminés · à vérifier`,
          tone: "warning",
        }
      }
      return {
        title: name,
        label:
          lang === "en"
            ? count === "1"
              ? "1 member finished"
              : `${count} members finished`
            : numericCount <= 1
              ? `${count} membre a terminé`
              : `${count} membres ont terminé`,
        tone: "success",
      }
    }

    // 2. A member stopped early while siblings keep working (holderWake).
    const holder = HOLDER_WAKE.exec(rest)
    if (holder) {
      return {
        title: name,
        label: holderLabel(holder[1] ?? "", lang),
        tone: "warning",
      }
    }

    // 3. A member never started after restart.
    if (NEVER_STARTED_WAKE.test(rest)) {
      return {
        title: name,
        label: lang === "en" ? "Member never started" : "Membre jamais démarré",
        tone: "warning",
      }
    }

    // 4. A member is waiting for the user's answer (waitingWake).
    const waiting = COUNCIL_WAITING_WAKE.exec(rest)
    if (waiting) {
      return {
        title: name,
        label: waitingLabel(waiting[1] ?? "", lang),
        tone: "warning",
      }
    }

    // 5. Deferred relaunch outcome (delivered / FAILED / skipped).
    return parseDeferredRelaunch(rest, name, lang, true)
  }

  const fallbackTeammate = lang === "en" ? "Teammate" : "Équipier"

  // Interim update pushed by a council member or teammate (notifyParent).
  if (TEAMMATE_UPDATE.test(body.trimEnd())) {
    return {
      title: fallbackTeammate,
      label: lang === "en" ? "Progress update" : "Point d’étape",
      tone: "success",
    }
  }

  const teammateMatch = /^\[teammate\] ([\s\S]+)$/.exec(body)
  if (teammateMatch) {
    const rest = (teammateMatch[1] ?? "").trimEnd()

    // 1. Standalone teammate finished its work (1 or multiple subjects).
    const lines = rest.split(/\r?\n/)
    const firstHeader = TEAMMATE_SUBJECT.exec(lines[0] ?? "")
    const lastLine = lines[lines.length - 1] ?? ""
    if (
      firstHeader &&
      lastLine.startsWith("This is an automatic wake-up, not a user reply.") &&
      TEAMMATE_COMPLETION_TAILS.some((tail) => lastLine.endsWith(tail))
    ) {
      let count = 0
      let stalled = false
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? ""
        const matched =
          i === 0
            ? TEAMMATE_SUBJECT.test(line)
            : TEAMMATE_SUBJECT_FOLLOWUP.test(line)
        if (!matched) continue
        count += 1
        if ((lines[i + 1] ?? "").startsWith("It may have stopped mid-work (")) {
          stalled = true
        }
      }
      if (count > 1) {
        return {
          title: lang === "en" ? "Teammates" : "Équipiers",
          label: stalled
            ? lang === "en"
              ? `${count} finished · review`
              : `${count} terminés · à vérifier`
            : lang === "en"
              ? `${count} finished`
              : `${count} ont terminé`,
          tone: stalled ? "warning" : "success",
        }
      }
      const title = firstHeader[1]?.trim() || fallbackTeammate
      return {
        title,
        label: stalled
          ? lang === "en"
            ? "Results to review"
            : "Résultats à vérifier"
          : lang === "en"
            ? "Finished"
            : "A terminé",
        tone: stalled ? "warning" : "success",
      }
    }

    // 2. Standalone teammate waiting for user's answer.
    const waiting = TEAMMATE_WAITING_WAKE.exec(rest)
    if (waiting) {
      return {
        title: fallbackTeammate,
        label: waitingLabel(waiting[1] ?? "", lang),
        tone: "warning",
      }
    }

    // 3. Standalone teammate deferred relaunch outcome.
    return parseDeferredRelaunch(rest, fallbackTeammate, lang, false)
  }

  const screen = SCREEN_HEADER.exec(body)
  if (screen) {
    const rest = (screen[1] ?? "").trimEnd()
    const title = lang === "en" ? "Screen" : "Écran"
    if (SCREEN_WAIT_TIMEOUT.test(rest)) {
      return {
        title,
        label:
          lang === "en"
            ? "Wait timed out · no free screen"
            : "Attente dépassée · aucun écran libre",
        tone: "warning",
      }
    }
    const ready = SCREEN_READY.exec(rest)
    if (ready) {
      return {
        title,
        label:
          lang === "en"
            ? `Screen ready · :${ready[1]}`
            : `Écran alloué · :${ready[1]}`,
        tone: "success",
      }
    }
  }

  const secret = SECRET_REQUEST.exec(body)
  if (secret) {
    const status = secret[1] ?? ""
    const rest = body.slice(secret[0].length)
    if (status === "browser-approved") {
      if (!isBrowserKeyApproval(body)) return null
      return {
        title: lang === "en" ? "Plugin setup" : "Configuration de l’extension",
        label: lang === "en" ? "One key approved" : "Une clé autorisée",
        tone: "warning",
      }
    }
    const instruction =
      status === "accepted" ? SECRET_ACCEPTED : SECRET_NOT_ACCEPTED
    if (rest === instruction || rest.startsWith(`${instruction} `)) {
      return {
        title: lang === "en" ? "Secure request" : "Demande sécurisée",
        label: secretLabel(status, lang),
        tone:
          status === "accepted"
            ? "success"
            : status === "refused"
              ? "danger"
              : "warning",
      }
    }
  }

  return null
}
