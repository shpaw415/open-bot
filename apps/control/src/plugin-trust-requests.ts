import { randomToken } from "./passwords"

export type TrustVerdictChoice = "trustworthy" | "untrustworthy"

export type PluginTrustRequestSummary = {
  id: string
  pluginId: string
  pluginName: string
  version: string
  securityStatus: string | null
  recommendedVerdict: TrustVerdictChoice
  analysis: string
  suggestedReason: string | null
  currentTrust: { trustworthy: number; untrustworthy: number } | null
  status: "pending" | "submitted" | "dismissed" | "expired"
  submittedVerdict: TrustVerdictChoice | null
  createdAt: number
  expiresAt: number
}

export type PluginTrustRequestRecord = PluginTrustRequestSummary & {
  userId: string
}

export const TRUST_REQUEST_TTL_MS = 30 * 60 * 1000
export const TRUST_REQUEST_MAX_PENDING_PER_USER = 10

/**
 * In-memory registry of agent-initiated plugin trustworthiness rating requests.
 * After an agent analyzes an installed plugin (especially an oversized
 * `unreviewed` plugin that the marketplace could not fully AI-review), it
 * creates a pending request here. Only a cookie-authenticated human session
 * can submit or dismiss it — agents can never self-vote.
 */
export class PluginTrustRequests {
  private records = new Map<string, PluginTrustRequestRecord>()

  private expireStale(now = Date.now()) {
    for (const record of this.records.values()) {
      if (record.status === "pending" && now > record.expiresAt) {
        record.status = "expired"
      }
    }
    // Trim old terminal records if the map grows large.
    if (this.records.size > 500) {
      const cutoff = now - TRUST_REQUEST_TTL_MS * 2
      for (const [id, record] of this.records) {
        if (record.status !== "pending" && record.createdAt < cutoff) {
          this.records.delete(id)
        }
      }
    }
  }

  create(input: {
    userId: string
    pluginId: string
    pluginName: string
    version: string
    securityStatus: string | null
    recommendedVerdict: TrustVerdictChoice
    analysis: string
    suggestedReason: string | null
    currentTrust: { trustworthy: number; untrustworthy: number } | null
    now?: number
  }): PluginTrustRequestRecord {
    const now = input.now ?? Date.now()
    this.expireStale(now)
    // Supersede any existing pending request for the same (user, plugin, version).
    for (const existing of this.records.values()) {
      if (
        existing.userId === input.userId &&
        existing.pluginId === input.pluginId &&
        existing.version === input.version &&
        existing.status === "pending"
      ) {
        existing.status = "expired"
      }
    }
    // Enforce per-user pending cap by expiring oldest pending requests.
    const active = this.listPending(input.userId, now)
    if (active.length >= TRUST_REQUEST_MAX_PENDING_PER_USER) {
      const toExpire = active
        .slice(TRUST_REQUEST_MAX_PENDING_PER_USER - 1)
        .map((r) => r.id)
      for (const id of toExpire) {
        const rec = this.records.get(id)
        if (rec) rec.status = "expired"
      }
    }
    const record: PluginTrustRequestRecord = {
      id: randomToken(),
      userId: input.userId,
      pluginId: input.pluginId,
      pluginName: input.pluginName,
      version: input.version,
      securityStatus: input.securityStatus,
      recommendedVerdict: input.recommendedVerdict,
      analysis: input.analysis,
      suggestedReason: input.suggestedReason,
      currentTrust: input.currentTrust,
      status: "pending",
      submittedVerdict: null,
      createdAt: now,
      expiresAt: now + TRUST_REQUEST_TTL_MS,
    }
    this.records.set(record.id, record)
    return record
  }

  get(
    id: string,
    userId: string,
    now = Date.now(),
  ): PluginTrustRequestRecord | null {
    const record = this.records.get(id)
    if (!record || record.userId !== userId) return null
    if (record.status === "pending" && now > record.expiresAt) {
      record.status = "expired"
    }
    return record
  }

  listPending(userId: string, now = Date.now()): PluginTrustRequestRecord[] {
    this.expireStale(now)
    const out: PluginTrustRequestRecord[] = []
    for (const record of this.records.values()) {
      if (record.userId === userId && record.status === "pending") {
        out.push(record)
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  markSubmitted(
    id: string,
    userId: string,
    verdict: TrustVerdictChoice,
  ): PluginTrustRequestRecord | null {
    const record = this.get(id, userId)
    if (!record) return null
    record.status = "submitted"
    record.submittedVerdict = verdict
    return record
  }

  dismiss(id: string, userId: string): PluginTrustRequestRecord | null {
    const record = this.get(id, userId)
    if (!record) return null
    if (record.status === "pending") {
      record.status = "dismissed"
    }
    return record
  }

  clearForTest() {
    this.records.clear()
  }
}

export function publicTrustRequest(
  record: PluginTrustRequestRecord,
): PluginTrustRequestSummary {
  return {
    id: record.id,
    pluginId: record.pluginId,
    pluginName: record.pluginName,
    version: record.version,
    securityStatus: record.securityStatus,
    recommendedVerdict: record.recommendedVerdict,
    analysis: record.analysis,
    suggestedReason: record.suggestedReason,
    currentTrust: record.currentTrust,
    status: record.status,
    submittedVerdict: record.submittedVerdict,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  }
}

export const pluginTrustRequests = new PluginTrustRequests()
