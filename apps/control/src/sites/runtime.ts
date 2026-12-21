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
export type SiteRuntime = ReturnType<typeof siteRuntime>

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

function identity({
  owner,
  site,
  build,
  digest,
  public: visible,
}: SiteRevision) {
  return JSON.stringify([owner, site, build, digest, visible])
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
  const groups = new Map<string, Approval[]>()
  const revisions = new Map<string, string>()
  const handles = new Map<string, ReturnType<typeof pool.register>>()
  for (const ref of approvals) {
    const { owner, site, build, group, source } = ref
    if (
      typeof owner !== "string" ||
      !owner ||
      !uuid.test(site) ||
      !uuid.test(build) ||
      !/^[a-f0-9]{64}$/.test(ref.digest) ||
      typeof ref.public !== "boolean" ||
      revisions.has(site) ||
      (group !== undefined &&
        (typeof group !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(group)))
    )
      throw unavailable()
    const authority = identity(ref)
    revisions.set(site, authority)
    const key = group === undefined ? `site:${site}` : `group:${group}`
    const members = groups.get(key) ?? []
    members.push({
      account: owner,
      installation: site,
      revision: build,
      authority: digest(JSON.stringify([authority, ref.entry])),
      digest: digest(source),
      entry: moduleName(ref.entry, source),
      source,
      trust: "operator-approved-local",
      sharing: group,
      input: siteInput,
      target: { effect: "site.json" },
    })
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
    return revisions.get(ref.site) === identity(ref)
  }
  return {
    approved,
    async invoke(
      ref: SiteRevision,
      input: SiteInput,
      signal: AbortSignal,
      authorize: () => void,
    ) {
      const site = ref.site
      const handle = handles.get(site)
      if (!handle) throw unavailable()
      function check() {
        if (signal.aborted || !approved(ref) || ref.site !== site)
          throw unavailable()
        authorize()
      }
      check()
      const result = await handle.invoke(site, input, signal, check)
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
