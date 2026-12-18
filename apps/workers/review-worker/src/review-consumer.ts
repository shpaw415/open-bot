import {
  processVendor,
  wakeVendorWaiters,
} from "../../../marketplace/src/lib/vendor-review"
import {
  REVIEW_MAX_ATTEMPTS,
  type SecurityReviewMessage,
} from "../../../marketplace/src/lib/review-state"
import {
  failSecurityReview,
  expireReviews,
  processSecurityReview,
  prunePublishEvents,
  terminalReviewError,
} from "../../../marketplace/src/lib/review-store"
import { pruneStagedReleases } from "../../../marketplace/src/lib/security"

export default {
  async scheduled(_event: ScheduledController, env: Env) {
    // Branch previews have no queue producer and must never reconcile the
    // production D1 database bound for build compatibility.
    if (!env.SECURITY_REVIEW) return
    const tasks: [string, () => Promise<unknown>][] = [
      ["expireReviews", () => expireReviews(env)],
      ["wakeVendorWaiters", () => wakeVendorWaiters(env)],
      ["prunePublishEvents", () => prunePublishEvents(env.DB)],
      ["pruneStagedReleases", () => pruneStagedReleases(env.RELEASES)],
    ]
    for (const [name, run] of tasks) {
      try {
        await run()
      } catch (error) {
        console.error(`scheduled ${name} failed`, error)
      }
    }
  },
  async queue(batch: MessageBatch<SecurityReviewMessage>, env: Env) {
    for (const message of batch.messages) {
      if (message.body.vendorId) {
        try {
          await processVendor(
            env,
            message.body.vendorId,
            message.attempts >= REVIEW_MAX_ATTEMPTS,
          )
        } catch (error) {
          console.error("vendor review consumer failed", error)
          message.retry()
          continue
        }
        // Best-effort immediate wakeup after committing the vendor verdict;
        // a failure here must not retry an already-settled vendor review
        // (the 5-minute scheduled cron guarantees wakeup).
        try {
          await wakeVendorWaiters(env)
        } catch (error) {
          console.error("wakeVendorWaiters after vendor review failed", error)
        }
        message.ack()
        continue
      }
      const attemptId = crypto.randomUUID()
      try {
        await processSecurityReview(
          env,
          message.body,
          // The recorded failure detail names the real delivery attempt.
          { attempt: message.attempts, attemptId },
        )
        message.ack()
      } catch (error) {
        console.error("security review consumer failed", error)
        if (message.attempts >= REVIEW_MAX_ATTEMPTS) {
          // Last delivery: record the terminal failure (structured detail for
          // a transient one) so the listing stops waiting on a review that
          // will never land.
          await failSecurityReview(
            env,
            message.body,
            terminalReviewError(error, message.attempts),
            attemptId,
          )
          message.ack()
        } else {
          message.retry()
        }
      }
    }
  },
}
