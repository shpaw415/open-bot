import type { Db } from "@open-bot/db"
import { checkWorkerImage, reapOrphans } from "../workers/runner"
import {
  emptyWorkerMetrics,
  type SiteRevision,
  type SiteRuntime,
  siteRuntime,
} from "./runtime"

export type SiteReview = SiteRevision & { group?: string }

// The isolated pilot owns an exclusive instance ID. Staging is allowed
// before review. Neither management clients nor archives supply approvals.
export async function sitePilot(
  db: Db,
  instance: string,
  image: string,
  idleMs?: number,
) {
  await reapOrphans(instance)
  await checkWorkerImage(image)
  let current: ReturnType<typeof siteRuntime> | undefined
  let metrics: ReturnType<typeof siteRuntime>["metrics"] = emptyWorkerMetrics
  let closed = false
  const runtime: SiteRuntime = {
    metrics: (site) => metrics(site),
    approved(ref) {
      return !!current?.approved(ref)
    },
    async invoke(ref, input, signal, authorize) {
      if (!current) throw Error("Sites unavailable")
      return current.invoke(ref, input, signal, authorize)
    },
    async shutdown() {
      closed = true
      const retiring = current
      current = undefined
      await retiring?.shutdown()
    },
  }
  function approve(reviews: readonly SiteReview[]) {
    if (closed || current || !reviews.length) throw Error("Site review closed")
    const approvals = reviews.map(
      ({ owner, site, build, digest, public: visible, group }) => {
        const record = db.sites.get(site)
        const revision = record?.builds.find((b) => b.id === build)
        const program = db.sites.program(site, build)
        if (!program || record?.owner !== owner || revision?.digest !== digest)
          throw Error("Site review mismatch")
        return {
          owner,
          site,
          build,
          digest,
          public: visible,
          group,
          source: program.source,
          entry: program.entry,
        }
      },
    )
    current = siteRuntime(instance, image, approvals, idleMs)
    metrics = current.metrics
  }
  return { runtime, approve }
}
