import { X509Certificate } from "node:crypto"
import { Resolver } from "node:dns/promises"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { domainToASCII } from "node:url"
import { getDomain, parse } from "tldts"

type Origins = {
  domain: string
  dashboard: string
  pages?: string
  signIns?: string[]
}
type Claim = { host: string; proof: string; target: string }
type Dns = Pick<Resolver, "resolveTxt" | "resolveCname"> &
  Partial<Pick<Resolver, "cancel">>
type Check = {
  status: "active" | "renewal-failed" | "suspended"
  expiresAt: number
}

const prefix = "_open-bot."
const suffixes = { allowPrivateDomains: true }
const hostname =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

// A host becomes part of both a DNS owner name and an operator file name.
// Accept DNS labels only, including canonical ASCII IDNs. Never parse a URL
// supplied by the user: ports, credentials and encoded aliases are invalid.
function valid(host: string, platform: string) {
  if (
    host.length + prefix.length > 253 ||
    !hostname.test(host) ||
    domainToASCII(host) !== host ||
    /\.(?:arpa|onion)$/.test(host)
  )
    return false
  const parsed = parse(host, suffixes)
  return (
    !!parsed.domain &&
    (parsed.isIcann ||
      parsed.isPrivate ||
      (platform.endsWith(".test") && host.endsWith(".test")))
  )
}

export function normalizeDomain(raw: string, config: Origins) {
  const host = raw.replace(/\.$/, "").toLowerCase()
  if (!/^[A-Za-z0-9.-]+$/.test(raw) || !valid(host, config.domain))
    throw Error("Invalid site hostname")
  const boundary = getDomain(host, suffixes)
  const protectedHosts = [
    config.domain,
    new URL(config.dashboard).hostname,
    ...(config.signIns ?? []),
  ]
  if (config.pages) protectedHosts.push(new URL(config.pages).hostname)
  for (const protectedHost of protectedHosts) {
    const other = getDomain(protectedHost, suffixes)
    if (
      !other ||
      boundary === other ||
      protectedHost.endsWith(`.${host}`) ||
      host.endsWith(`.${protectedHost}`)
    )
      throw Error("Reserved site hostname")
  }
  return host
}

// Resolve the two independent requirements on each check. The platform
// target is chosen by control. Never dial a tenant-selected host or address.
async function proves({ host, proof, target }: Claim, dns: Dns) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const answers = await Promise.race([
      Promise.all([dns.resolveTxt(prefix + host), dns.resolveCname(host)]),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 3000)
      }),
    ])
    if (!answers) return false
    const [txt, cnames] = answers
    return (
      txt.length === 1 &&
      txt[0].join("") === proof &&
      cnames.length === 1 &&
      cnames[0].replace(/\.$/, "").toLowerCase() === target
    )
  } finally {
    clearTimeout(timer)
    dns.cancel?.()
  }
}

// The edge verifies the chain and holds the key. It exports public leaves
// atomically into an operator-controlled directory. Read only a bounded,
// regular file at the exact hostname and refuse symlinks, pipes and devices.
async function leaf(host: string, dir: string) {
  const file = await open(
    join(dir, `${host}.pem`),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size < 1 || stat.size > 32768) return
    const bytes = Buffer.alloc(stat.size)
    if ((await file.read(bytes)).bytesRead !== stat.size) return
    const cert = new X509Certificate(bytes)
    if (!cert.checkHost(host, { subject: "never", partialWildcards: false }))
      return
    const from = Date.parse(cert.validFrom)
    const until = Date.parse(cert.validTo)
    if (from <= Date.now() && Date.now() < until) return until
  } finally {
    await file.close()
  }
}

export async function verifyDomain(
  claim: Claim,
  certDir: string | undefined,
  resolver?: Dns,
): Promise<Check> {
  const suspended = { status: "suspended", expiresAt: 0 } as const
  try {
    if (
      !valid(claim.host, claim.target) ||
      !claim.proof ||
      !claim.target ||
      !(await proves(
        claim,
        resolver ?? new Resolver({ timeout: 1500, tries: 1 }),
      ))
    )
      return suspended
  } catch {
    return suspended
  }
  if (certDir && isAbsolute(certDir)) {
    try {
      const expiresAt = await leaf(claim.host, certDir)
      if (expiresAt) return { status: "active", expiresAt }
    } catch {
      // Keep filesystem paths and certificate parser errors private.
    }
  }
  return { status: "renewal-failed", expiresAt: 0 }
}
