import { parsePluginManifest, REVIEW_MANIFEST_CHARS } from "./manifest"
import { WORKER_API_VERSION, workerPermissionSummary } from "./worker"

// Worker review is negotiated separately from the desktop plugin API.
// No version, verdict or caller-supplied setting can enable distribution.
export const workerMarketplace = Object.freeze({
  contract: "open-bot.worker-review.v1",
  manifestApi: WORKER_API_VERSION,
  distribution: "disabled",
  placement: "dedicated",
  grants: "separate-owner-approval",
} as const)

export function declaresWorker(value: unknown) {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.hasOwn(value, "worker")
  )
}

export function reviewedWorkerManifest(value: unknown) {
  if (!declaresWorker(value)) return
  try {
    const text = JSON.stringify(value)
    if (text.length > REVIEW_MANIFEST_CHARS) return
    const result = parsePluginManifest(text, "author")
    if (result.ok && result.manifest.worker) return result.manifest
  } catch {
    // Untrusted metadata must never become a parser diagnostic on the wire.
  }
}

export function workerDistributionRefusal(value: unknown, contract: unknown) {
  const base = { workerReview: workerMarketplace }
  if (contract !== workerMarketplace.contract)
    return {
      ...base,
      code: "worker_contract_required",
      error: "Unsupported Worker review contract. Distribution is disabled.",
    }
  const manifest = reviewedWorkerManifest(value)
  if (!manifest?.worker)
    return {
      ...base,
      code: "worker_manifest_invalid",
      error: "Invalid Worker declaration. Distribution is disabled.",
    }
  return {
    ...base,
    code: "worker_distribution_disabled",
    error:
      "Marketplace Worker distribution is disabled. Review grants no access.",
    capabilities: workerPermissionSummary(manifest.worker),
  }
}
