import type {
  ReviewFailureDetail,
  SecurityFinding,
  SecurityNote,
  SecuritySeverity,
} from "./security"

export type ReviewPhase =
  | "queued"
  | "running"
  | "pass"
  | "unreviewed"
  | "concern"
  | "error"

// Seconds after each failed delivery, starting with the first. Immediate
// replays spent the whole budget during a single capacity outage.
export const REVIEW_RETRY_DELAYS_SECONDS = [60, 300, 900, 1800, 3600] as const

// Queue deliveries allowed for one review message: the first plus one per
// delay. Mirrors max_retries in apps/workers/review-worker/wrangler.jsonc: on
// this attempt the consumer records the terminal failure itself instead of
// letting the queue retry.
export const REVIEW_MAX_ATTEMPTS = REVIEW_RETRY_DELAYS_SECONDS.length + 1

// The wait before the delivery that follows `attempt` (1-based), or null when
// that was the last one.
export function reviewRetryDelaySeconds(attempt: number): number | null {
  if (!Number.isInteger(attempt) || attempt < 1) return null
  return REVIEW_RETRY_DELAYS_SECONDS[attempt - 1] ?? null
}

export type SecurityReviewMessage = {
  vendorId?: string
  resumeVendor?: string
  pluginId: string
  version: string
  enqueuedAt: number
}

export type ReviewRetry = ReviewFailureDetail & {
  // No delivery is left: the review ended in a terminal error.
  final: boolean
  maxAttempts: number
  // Remaining wait at poll time, null once final.
  retryAfterSeconds: number | null
}

export type ReviewView = {
  waitingFor?: string
  status: ReviewPhase
  severity: SecuritySeverity | null
  findings: SecurityFinding[]
  // What the review kept beside its findings; never a finding itself.
  notes: SecurityNote[]
  issueUrl: string | null
  artifactKey: string | null
  artifactSha256: string | null
  error: string | null
  // Which pass failed transiently and on which delivery attempt, while that
  // failure is being retried (status still queued or running) and on a
  // terminal failure caused by one. Null when none was recorded.
  retry: ReviewRetry | null
}

// The key of each note of a review, as the listing renders it. Two entries
// may declare one source and get one note each with the same title, so a
// key made of those alone repeats; the position is part of it.
export function reviewNoteKeys(
  notes: { path: string | null; title: string }[],
): string[] {
  return notes.map((note, index) => `${index}:${note.path ?? ""}:${note.title}`)
}

export type PluginListing = {
  status: "pending" | "approved" | "rejected"
  latestVersion: string
  securityStatus: string | null
}

export type ListingDecision = {
  touchListing: boolean
  listing: PluginListing
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

export function shouldQueueReview(
  hasBinding: boolean,
  hostname: string,
  override: string | undefined,
): boolean {
  if (!hasBinding) return false
  if (override === "0") return false
  if (override === "1") return true
  return !LOOPBACK.has(hostname)
}

export function reviewPollPath(pluginId: string, version: string): string {
  const query = new URLSearchParams({ version })
  return `/api/plugins/${encodeURIComponent(pluginId)}/review?${query}`
}

export function reviewPending(status: string | null | undefined): boolean {
  return status === "queued" || status === "running" || status === ""
}

export function publishShouldPoll(
  securityStatus: string | null | undefined,
  reviewStatus: string | null | undefined,
): boolean {
  const pending = (status: string | null | undefined) =>
    status === "queued" || status === "running"
  return pending(securityStatus) || pending(reviewStatus)
}

export function highestSeverity(
  findings: { severity: string }[],
): SecuritySeverity | null {
  let severity: SecuritySeverity | null = null
  for (const finding of findings) {
    if (finding.severity === "high") return "high"
    if (finding.severity === "medium") severity = "medium"
    else if (!severity) severity = "low"
  }
  return severity
}

export function emptyReview(status: "queued" | "running"): ReviewView {
  return {
    status,
    severity: null,
    findings: [],
    notes: [],
    issueUrl: null,
    artifactKey: null,
    artifactSha256: null,
    error: null,
    retry: null,
  }
}

// New plugins may be created by any writer. An existing plugin with an owner
// accepts that user or the instance token. Legacy rows with no owner accept
// only the instance token, so a newly registered account cannot seize them.
export function publishOwnerAllowed(
  exists: boolean,
  ownerUserId: string | null | undefined,
  writerUserId: string | null,
) {
  if (!exists) return true
  if (!ownerUserId) return writerUserId === null
  return writerUserId === null || writerUserId === ownerUserId
}

export function listingOnEnqueue(
  existing: PluginListing | null,
  version: string,
): ListingDecision {
  if (!existing) {
    return {
      touchListing: true,
      listing: {
        status: "pending",
        latestVersion: version,
        securityStatus: "queued",
      },
    }
  }
  if (existing.latestVersion === version) {
    return {
      touchListing: true,
      listing: {
        status: "pending",
        latestVersion: existing.latestVersion,
        securityStatus: "queued",
      },
    }
  }
  return { touchListing: false, listing: existing }
}

export function listingOnVerdict(
  current: PluginListing,
  version: string,
  dev: boolean,
  verdict: "pass" | "unreviewed" | "concern" | "error",
  currentLatestEnqueuedAt: number | null,
  thisEnqueuedAt: number,
): ListingDecision {
  const listed = current.latestVersion === version
  const publishable = verdict === "pass" || verdict === "unreviewed"
  const keepsPublicListing =
    !listed && current.status === "approved" && !publishable
  if (keepsPublicListing) return { touchListing: false, listing: current }

  if (publishable && dev && !listed) {
    return { touchListing: false, listing: current }
  }

  if (
    publishable &&
    !dev &&
    !listed &&
    (currentLatestEnqueuedAt ?? 0) > thisEnqueuedAt
  ) {
    return { touchListing: false, listing: current }
  }

  if (publishable) {
    return {
      touchListing: true,
      listing: {
        status: "approved",
        latestVersion: dev ? current.latestVersion : version,
        securityStatus: verdict,
      },
    }
  }

  if (verdict === "concern") {
    return {
      touchListing: true,
      listing: {
        status: "rejected",
        latestVersion: current.latestVersion,
        securityStatus: "concern",
      },
    }
  }

  return {
    touchListing: true,
    listing: {
      status: "pending",
      latestVersion: current.latestVersion,
      securityStatus: "error",
    },
  }
}
