import {
  REVIEW_MAX_ATTEMPTS,
  type SecurityReviewMessage,
} from "../../../marketplace/src/lib/review-state"
import {
  failSecurityReview,
  processSecurityReview,
  terminalReviewError,
} from "../../../marketplace/src/lib/review-store"

export default {
  async queue(batch: MessageBatch<SecurityReviewMessage>, env: Env) {
    for (const message of batch.messages) {
      try {
        await processSecurityReview(
          env,
          message.body,
          // The recorded failure detail names the real delivery attempt.
          { attempt: message.attempts },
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
          ).catch((recordError: unknown) => {
            console.error("could not record review failure", recordError)
          })
          message.ack()
        } else {
          message.retry()
        }
      }
    }
  },
}
