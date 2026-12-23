import { validSiteModule } from "../../../../packages/hosting"
import {
  type Approval,
  digest,
  siteInput,
  unavailable,
} from "../workers/placement"
import { workerPool } from "../workers/pool"
import { uuid } from "./access"

export type SiteRevision = {
  owner: string
  site: string
  build: string
  digest: string
  public: boolean
}
export type SiteApproval = SiteRevision & {
  entry: string
  source: string
  group?: string
}
export type SiteInput = { handler: string; body: string; data: string }
export type SiteRuntime = Omit<ReturnType<typeof siteRuntime>, "metrics"> &
  Partial<Pick<ReturnType<typeof siteRuntime>, "metrics">>

export const emptyWorkerMetrics = () => ({
  workerCalls: 0,
  coldStarts: 0,
  queueMs: 0,
  workerDenied: 0,
})

// One meter per approved site, shared by all hosts, HTTP and room commands.
// The pool checks eligibility more than once while awaiting capacity. Only
// a dispatch consumes budget. A refusal removes the job immediately.
export function siteWorkerBudget(now = () => performance.now()) {
  const totals = emptyWorkerMetrics()
  let windowStart = now(),
    calls = 0,
    starts = 0
  return {
    allows(cold: boolean) {
      const at = now()
      if (at - windowStart >= 60_000) {
        windowStart = at
        calls = starts = 0
      }
      if (calls < 120 && (!cold || starts < 6)) return true
      totals.workerDenied++
      return false
    },
    charge(cold: boolean) {
      calls++
      totals.workerCalls++
      if (cold) {
        starts++
        totals.coldStarts++
      }
    },
    waited(ms: number) {
      totals.queueMs += ms
    },
    snapshot: () => ({ ...totals }),
  }
}

function moduleName(entry: string, source: string) {
  // The compiler skips declaration files. Entries must be executable modules.
  if (!validSiteModule(entry, source) || entry.endsWith(".d.ts"))
    throw unavailable()
  return entry.slice(entry.lastIndexOf("/") + 1)
}

// Staging never evaluates an upload. Even parsing and compilation happen
// outside the listener process, using only the frozen single-file module.
export async function checkSiteSource(entry: string, source: string) {
  const name = moduleName(entry, source)
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-install",
      `${import.meta.dir}/../workers/typecheck.ts`,
    ],
    {
      stdin: new Blob([JSON.stringify({ entry: name, source, site: true })]),
      stdout: "ignore",
      stderr: "ignore",
      timeout: 10000,
      killSignal: "SIGKILL",
      env: {},
    },
  )
  if ((await child.exited) !== 0) throw unavailable()
}

export function siteIdentity({
  owner,
  site,
  build,
  digest,
  public: visible,
}: SiteRevision) {
  return JSON.stringify([owner, site, build, digest, visible])
}

export function siteMember(ref: SiteApproval): Approval {
  const { owner, site, build, group, source } = ref
  if (
    typeof owner !== "string" ||
    !owner ||
    !uuid.test(site) ||
    !uuid.test(build) ||
    !/^[a-f0-9]{64}$/.test(ref.digest) ||
    typeof ref.public !== "boolean" ||
    (group !== undefined &&
      (typeof group !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(group)))
  )
    throw unavailable()
  return {
    account: owner,
    installation: site,
    revision: build,
    authority: digest(JSON.stringify([siteIdentity(ref), ref.entry])),
    digest: digest(source),
    entry: moduleName(ref.entry, source),
    source,
    trust: "operator-approved-local",
    sharing: group,
    input: siteInput,
    target: { effect: "site.json" },
  }
}

// The operator pins one revision per site for the life of this pilot. The
// caller loads verified source from that build. No manifest selects a group.
export function siteRuntime(
  instance: string,
  image: string,
  approvals: readonly SiteApproval[],
  idleMs?: number,
) {
  if (
    !/^[a-zA-Z0-9_-]{1,64}$/.test(instance) ||
    !/^sha256:[a-f0-9]{64}$/.test(image)
  )
    throw unavailable()
  const pool = workerPool(
    instance,
    image,
    idleMs === undefined ? {} : { idleMs },
  )
  const budgets = new Map<string, ReturnType<typeof siteWorkerBudget>>()
  const groups = new Map<string, Approval[]>()
  const revisions = new Map<string, string>()
  const handles = new Map<string, ReturnType<typeof pool.register>>()
  for (const ref of approvals) {
    const { site, group } = ref
    if (revisions.has(site)) throw unavailable()
    const authority = siteIdentity(ref)
    revisions.set(site, authority)
    budgets.set(site, siteWorkerBudget())
    const key = group === undefined ? `site:${site}` : `group:${group}`
    const members = groups.get(key) ?? []
    members.push(siteMember(ref))
    groups.set(key, members)
  }
  for (const members of groups.values()) {
    const { account, sharing } = members[0]
    const handle = pool.register({
      siteOnly: true,
      account,
      generation: "site-v1",
      group: sharing,
      members,
    })
    for (const member of members) handles.set(member.installation, handle)
  }
  function approved(ref: SiteRevision) {
    return revisions.get(ref.site) === siteIdentity(ref)
  }
  return {
    approved,
    metrics(site: string) {
      return budgets.get(site)?.snapshot() ?? emptyWorkerMetrics()
    },
    async invoke(
      ref: SiteRevision,
      input: SiteInput,
      signal: AbortSignal,
      authorize: () => void,
    ) {
      const site = ref.site
      const handle = handles.get(site)
      const budget = budgets.get(site)
      if (!handle || !budget) throw unavailable()
      function check() {
        if (signal.aborted || !approved(ref) || ref.site !== site)
          throw unavailable()
        authorize()
      }
      check()
      const result = await handle.invoke(site, input, signal, check, budget)
      check()
      if (!("effect" in result) || result.effect !== "site.json")
        throw unavailable()
      return result.value
    },
    shutdown() {
      revisions.clear()
      handles.clear()
      return pool.shutdown()
    },
  }
}
