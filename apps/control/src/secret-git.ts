import type { ProtectedVault, Slot } from "./protected-vault"
import { slots } from "./protected-vault"

export type GitMode = "read" | "push"
export type GitGrantKind = "oneshot" | "lease"

export type GitLeaseInput = {
  durationSeconds: number
}

export type GitGrantPublic = {
  id: string
  repo: string
  mode: GitMode
  kind: GitGrantKind
  createdAt: number
  expiresAt: number
  uses: number
}

export type GitGrant = GitGrantPublic & {
  owner: string
  slotRevision: string
  requests: number
  posts: number
}

export const GIT_ONESHOT_TTL_MS = 5 * 60 * 1000
export const GIT_ONESHOT_MAX_REQUESTS_READ = 16
export const GIT_ONESHOT_MAX_INFO_REFS_PUSH = 4
export const GIT_ONESHOT_MAX_POSTS_PUSH = 1
export const GIT_LEASE_DURATIONS: Record<GitMode, readonly number[]> = {
  read: [900, 3600, 14400],
  push: [900, 3600],
}
export const GIT_MAX_ACTIVE_GRANTS_PER_USER = 16
export const GIT_MAX_CONCURRENT_PER_USER = 4
export const GIT_MAX_REQUESTS_PER_MIN = 120
export const GIT_UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000
export const GITHUB_GIT_ORIGIN = "https://github.com"

const githubSlot = slots.find((s) => s.provider === "github")
if (!githubSlot) throw new Error("Missing built-in GitHub protected vault slot")
export const GITHUB_SLOT: Slot = githubSlot

// Strict OWNER/REPO validation: no whitespace, traversal, or trailing .git.
export function parseGitHubRepo(value: unknown): string | null {
  if (typeof value !== "string") return null
  const parts = value.split("/")
  if (parts.length !== 2) return null
  const [owner, repo] = parts
  if (!owner || !repo) return null
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner))
    return null
  if (
    !/^[A-Za-z0-9._-]{1,100}$/.test(repo) ||
    repo === "." ||
    repo === ".." ||
    repo.includes("..") ||
    repo.toLowerCase().endsWith(".git")
  )
    return null
  return `${owner}/${repo}`
}

export function validGitLease(
  value: unknown,
  mode: GitMode,
): value is GitLeaseInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== "durationSeconds") return false
  const durationSeconds = (value as { durationSeconds?: unknown })
    .durationSeconds
  return (
    typeof durationSeconds === "number" &&
    Number.isInteger(durationSeconds) &&
    GIT_LEASE_DURATIONS[mode].includes(durationSeconds)
  )
}

function toPublic(grant: GitGrant): GitGrantPublic {
  return {
    id: grant.id,
    repo: grant.repo,
    mode: grant.mode,
    kind: grant.kind,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    uses: grant.uses,
  }
}

export class GitGrantStore {
  private grants = new Map<string, GitGrant>()
  private rates = new Map<string, number[]>()
  private activeStreams = new Map<string, number>()

  constructor(private now = () => Date.now()) {}

  private prune() {
    const t = this.now()
    for (const [id, grant] of this.grants) {
      if (grant.expiresAt <= t) this.grants.delete(id)
    }
  }

  issue(
    owner: string,
    repo: string,
    mode: GitMode,
    slotRevision: string,
    lease?: GitLeaseInput,
  ): GitGrant | null {
    this.prune()
    const normalizedRepo = parseGitHubRepo(repo)
    if (!normalizedRepo || !slotRevision) return null
    if (lease !== undefined && !validGitLease(lease, mode)) return null
    const kind: GitGrantKind = lease ? "lease" : "oneshot"
    const ttlMs = lease ? lease.durationSeconds * 1000 : GIT_ONESHOT_TTL_MS
    const t = this.now()

    // Re-approving a lease for the same repo + mode replaces the previous one.
    if (kind === "lease") {
      const targetKey = normalizedRepo.toLowerCase()
      for (const [id, existing] of this.grants) {
        if (
          existing.owner === owner &&
          existing.kind === "lease" &&
          existing.mode === mode &&
          existing.repo.toLowerCase() === targetKey
        )
          this.grants.delete(id)
      }
    }

    let ownCount = 0
    for (const existing of this.grants.values()) {
      if (existing.owner === owner) ownCount++
    }
    if (ownCount >= GIT_MAX_ACTIVE_GRANTS_PER_USER) return null

    const grant: GitGrant = {
      id: `gt_${crypto.randomUUID()}`,
      owner,
      repo: normalizedRepo,
      mode,
      kind,
      slotRevision,
      createdAt: t,
      expiresAt: t + ttlMs,
      uses: 0,
      requests: 0,
      posts: 0,
    }
    this.grants.set(grant.id, grant)
    return grant
  }

  list(
    owner: string,
    filter?: { repo?: string; mode?: GitMode },
  ): GitGrantPublic[] {
    this.prune()
    const repoKey = filter?.repo?.toLowerCase()
    const out: GitGrant[] = []
    for (const grant of this.grants.values()) {
      if (grant.owner !== owner) continue
      if (repoKey && grant.repo.toLowerCase() !== repoKey) continue
      if (filter?.mode && grant.mode !== filter.mode) continue
      out.push(grant)
    }
    out.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "lease" ? -1 : 1
      return b.expiresAt - a.expiresAt
    })
    return out.map(toPublic)
  }

  get(owner: string, id: string): GitGrant | null {
    this.prune()
    const grant = this.grants.get(id)
    if (!grant || grant.owner !== owner) return null
    return grant
  }

  burnOneshot(owner: string, id: string): boolean {
    this.prune()
    const grant = this.grants.get(id)
    if (!grant || grant.owner !== owner || grant.kind !== "oneshot")
      return false
    this.grants.delete(id)
    return true
  }

  revoke(owner: string, id: string): boolean {
    this.prune()
    const grant = this.grants.get(id)
    if (!grant || grant.owner !== owner) return false
    this.grants.delete(id)
    return true
  }

  deleteGrant(id: string) {
    this.grants.delete(id)
  }

  purgeOwner(owner?: string) {
    if (!owner) {
      this.grants.clear()
      this.rates.clear()
      this.activeStreams.clear()
      return
    }
    for (const [id, grant] of this.grants) {
      if (grant.owner === owner) this.grants.delete(id)
    }
    this.rates.delete(owner)
  }

  checkRateLimit(owner: string): boolean {
    const t = this.now()
    const recent = (this.rates.get(owner) ?? []).filter((ts) => ts > t - 60000)
    if (recent.length >= GIT_MAX_REQUESTS_PER_MIN) {
      this.rates.set(owner, recent)
      return false
    }
    recent.push(t)
    this.rates.set(owner, recent)
    return true
  }

  acquireStream(owner: string): (() => void) | null {
    const cur = this.activeStreams.get(owner) ?? 0
    if (cur >= GIT_MAX_CONCURRENT_PER_USER) return null
    this.activeStreams.set(owner, cur + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.activeStreams.get(owner) ?? 1) - 1
      if (next <= 0) this.activeStreams.delete(owner)
      else this.activeStreams.set(owner, next)
    }
  }
}

function textError(status: number, message: string) {
  return new Response(`${message}\n`, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })
}

function cleanHeader(value: string | null, maxLen = 256): string | null {
  if (!value || value.length > maxLen || /[\r\n\0]/.test(value)) return null
  return value
}

export async function proxyGitRequest(
  req: Request,
  url: URL,
  subpath: string,
  owner: string,
  store: GitGrantStore,
  vault: ProtectedVault,
  options?: {
    fetchImpl?: typeof fetch
    upstreamOrigin?: string
    timeoutMs?: number
  },
): Promise<Response> {
  // Reject encoded path traversal / slashes before matching.
  if (/%2f|%5c|\.\./i.test(url.pathname)) {
    return textError(400, "Invalid git proxy path")
  }
  const match =
    /^(gt_[a-f0-9-]+)\/([^/]+)\/([^/]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(
      subpath,
    )
  if (!match) {
    return textError(404, "Unsupported git endpoint")
  }
  const [, grantId, reqOwner, reqRepo, action] = match
  const grant = store.get(owner, grantId)
  if (!grant) {
    return textError(403, "Git grant missing, expired, or revoked")
  }
  if (grant.repo.toLowerCase() !== `${reqOwner}/${reqRepo}`.toLowerCase()) {
    return textError(403, "Repository does not match approved git grant")
  }

  // Enforce strict Git Smart-HTTP read vs push contract.
  const expectedService =
    grant.mode === "read" ? "git-upload-pack" : "git-receive-pack"
  if (action === "info/refs") {
    if (req.method !== "GET" || url.search !== `?service=${expectedService}`) {
      return textError(
        403,
        `Git ${grant.mode} grant only allows service=${expectedService}`,
      )
    }
  } else if (action === "git-upload-pack") {
    const ct = (req.headers.get("content-type") ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase()
    if (
      grant.mode !== "read" ||
      req.method !== "POST" ||
      url.search !== "" ||
      ct !== "application/x-git-upload-pack-request"
    ) {
      return textError(403, "Git upload-pack not permitted for this grant")
    }
  } else if (action === "git-receive-pack") {
    const ct = (req.headers.get("content-type") ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase()
    if (
      grant.mode !== "push" ||
      req.method !== "POST" ||
      url.search !== "" ||
      ct !== "application/x-git-receive-pack-request"
    ) {
      return textError(403, "Git receive-pack not permitted for this grant")
    }
  }

  // Re-verify protected GitHub vault slot live before every upstream request.
  const meta = vault.metadata(owner, GITHUB_SLOT)
  if (!meta.linked || meta.revision !== grant.slotRevision) {
    store.purgeOwner(owner)
    return textError(403, "Protected GitHub token changed or was disabled")
  }
  const token = vault.apply(owner, GITHUB_SLOT, grant.slotRevision, "use")
  if (typeof token !== "string" || !token) {
    store.purgeOwner(owner)
    return textError(403, "Protected GitHub token unavailable")
  }

  if (!store.checkRateLimit(owner)) {
    return textError(429, "Too many git proxy requests")
  }

  // Enforce one-shot budgets synchronously before dispatching upstream.
  if (grant.kind === "oneshot") {
    if (grant.mode === "read") {
      if (grant.requests >= GIT_ONESHOT_MAX_REQUESTS_READ) {
        store.deleteGrant(grant.id)
        return textError(403, "One-shot git read grant exhausted")
      }
    } else {
      if (
        action === "info/refs" &&
        grant.requests >= GIT_ONESHOT_MAX_INFO_REFS_PUSH
      ) {
        store.deleteGrant(grant.id)
        return textError(403, "One-shot git push grant exhausted")
      }
      if (
        action === "git-receive-pack" &&
        grant.posts >= GIT_ONESHOT_MAX_POSTS_PUSH
      ) {
        store.deleteGrant(grant.id)
        return textError(403, "One-shot git push grant already used")
      }
    }
  }

  const release = store.acquireStream(owner)
  if (!release) {
    return textError(429, "Too many concurrent git operations")
  }

  grant.requests++
  if (action === "info/refs" || (req.method === "POST" && grant.uses === 0)) {
    grant.uses++
  }
  if (req.method === "POST") grant.posts++
  if (
    grant.kind === "oneshot" &&
    grant.mode === "push" &&
    action === "git-receive-pack"
  ) {
    // Burn one-shot push grant immediately on the receive-pack POST so no
    // concurrent second push can ever reuse it.
    store.deleteGrant(grant.id)
  }

  const upstreamHeaders = new Headers()
  upstreamHeaders.set(
    "authorization",
    `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  )
  const rawUa = req.headers.get("user-agent")
  upstreamHeaders.set(
    "user-agent",
    rawUa && /^git\/[\w.+-]{1,40}$/.test(rawUa)
      ? rawUa
      : "open-bot-git-proxy/1.0",
  )
  const ct = cleanHeader(req.headers.get("content-type"), 128)
  if (ct && req.method === "POST") upstreamHeaders.set("content-type", ct)
  const ce = cleanHeader(req.headers.get("content-encoding"), 32)?.toLowerCase()
  if (ce && (ce === "gzip" || ce === "deflate") && req.method === "POST") {
    upstreamHeaders.set("content-encoding", ce)
  }
  const gitProto = cleanHeader(req.headers.get("git-protocol"), 128)
  if (gitProto) upstreamHeaders.set("git-protocol", gitProto)
  const accept = cleanHeader(req.headers.get("accept"), 256)
  if (accept) upstreamHeaders.set("accept", accept)

  const upstreamOrigin = options?.upstreamOrigin ?? GITHUB_GIT_ORIGIN
  const upstreamUrl = `${upstreamOrigin}/${grant.repo}.git/${action}${url.search}`
  const fetchImpl = options?.fetchImpl ?? fetch
  const timeoutMs = options?.timeoutMs ?? GIT_UPSTREAM_TIMEOUT_MS
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)])

  let upstream: Response
  try {
    const init: RequestInit & { duplex?: "half" } = {
      method: req.method,
      headers: upstreamHeaders,
      redirect: "error",
      signal,
    }
    if (req.method === "POST" && req.body) {
      init.body = req.body
      init.duplex = "half"
    }
    upstream = await fetchImpl(upstreamUrl, init)
  } catch {
    release()
    return textError(
      502,
      "GitHub upstream error or redirect refused; verify canonical OWNER/REPO",
    )
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    void upstream.body?.cancel().catch(() => {})
    release()
    return textError(
      502,
      "GitHub redirected the repository URL; verify canonical OWNER/REPO",
    )
  }
  if (
    upstream.status === 401 ||
    upstream.status === 403 ||
    upstream.status === 404
  ) {
    void upstream.body?.cancel().catch(() => {})
    release()
    return textError(
      upstream.status,
      `GitHub rejected repository access (${upstream.status}). Check your protected GitHub token scopes and repository name.`,
    )
  }
  if (!upstream.ok) {
    void upstream.body?.cancel().catch(() => {})
    release()
    return textError(
      502,
      `GitHub returned upstream error (${upstream.status}).`,
    )
  }

  const outHeaders = new Headers()
  const respCt = cleanHeader(upstream.headers.get("content-type"), 128)
  if (respCt) outHeaders.set("content-type", respCt)
  // Do not copy content-encoding: Bun fetch transparently decompresses gzip
  // response bodies, so forwarding content-encoding would corrupt git inflate.
  const pragma = cleanHeader(upstream.headers.get("pragma"), 64)
  if (pragma) outHeaders.set("pragma", pragma)
  const expires = cleanHeader(upstream.headers.get("expires"), 64)
  if (expires) outHeaders.set("expires", expires)
  outHeaders.set("cache-control", "no-store")
  outHeaders.set("x-content-type-options", "nosniff")

  if (!upstream.body) {
    release()
    return new Response(null, { status: upstream.status, headers: outHeaders })
  }

  // Hold the concurrency slot until the response stream completes, cancels, or aborts/times out.
  const reader = upstream.body.getReader()
  const onAbort = () => {
    release()
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener("abort", onAbort, { once: true })
  const finishStream = () => {
    signal.removeEventListener("abort", onAbort)
    release()
  }
  if (signal.aborted) {
    onAbort()
    return textError(504, "GitHub upstream request timed out or was aborted")
  }
  const tracked = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          finishStream()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (err) {
        finishStream()
        controller.error(err)
      }
    },
    async cancel(reason) {
      finishStream()
      await reader.cancel(reason).catch(() => {})
    },
  })

  return new Response(tracked, {
    status: upstream.status,
    headers: outHeaders,
  })
}
