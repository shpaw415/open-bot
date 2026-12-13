// Only the operation and receipt live in the bucket. Approval is also the
// one-shot dispatch: a desktop bearer is shared, never a thread capability.
import { resolve4 } from "node:dns/promises"
import { isIPv4 } from "node:net"
import {
  applicationTarget,
  protectedVault,
  type Slot,
  slots,
} from "./protected-vault"

function declare(target: unknown, input: Record<string, unknown>): Slot | null {
  const app = applicationTarget(target)
  const { destination, method, expiresIn } = input
  if (
    !app ||
    typeof destination !== "string" ||
    destination.length > 512 ||
    !/^https:\/\/(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}\/[\w./~-]*$/.test(
      destination,
    ) ||
    URL.parse(destination)?.href !== destination ||
    (method !== "GET" && method !== "POST") ||
    typeof expiresIn !== "number" ||
    !Number.isInteger(expiresIn) ||
    expiresIn < 60 ||
    expiresIn > 2592000
  )
    return null
  const host = new URL(destination).hostname
  if (
    /(?:^|\.)(localhost|local|internal|github\.com|cloudflare\.com)$/.test(host)
  )
    return null
  return {
    ...app,
    binding: { destination, method, expiresAt: Date.now() + expiresIn * 1000 },
  }
}

// Pin a public A record for this one connection, retaining TLS host validation.
export function publicAddress(ip: string) {
  return (
    isIPv4(ip) &&
    !/^(?:(?:0|10|127|22[4-9]|23\d|24\d|25[0-5])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.(?:0|168|88)\.|198\.(?:18|19|51)\.|203\.0\.113\.|168\.63\.129\.16$)/.test(
      ip,
    )
  )
}

type Operation = {
  vault?: {
    slot: Slot
    revision: string | null
    mode: "store" | "link" | "revoke" | "use"
    link: boolean
  }
  label: string
  action: string
  url: string
  method: "GET" | "POST"
}
type Result = "accepted" | "refused" | "unknown"
type Card = Operation & {
  id: string
  sessionId: string
  expiresAt: number
  status: "pending" | "running" | "expired" | "declined" | "cancelled" | Result
}

function operation(name: unknown, target: unknown): Operation | null {
  if (typeof target !== "string") return null
  if (
    name === "github.repo.check" &&
    /^[\w-]{1,39}\/[\w-][\w.-]{0,99}$/.test(target)
  )
    return {
      label: "GitHub token",
      action: `Check repository access: ${target}`,
      url: `https://api.github.com/repos/${target}`,
      method: "GET",
    }
  if (name === "cloudflare.token.verify" && !target)
    return {
      label: "Cloudflare API token",
      action: "Verify token is active",
      url: "https://api.cloudflare.com/client/v4/user/tokens/verify",
      method: "GET",
    }
  if (
    name === "cloudflare.pages.retry" &&
    /^[a-f0-9]{32}\/[a-z0-9-]{1,63}\/[a-f0-9-]{36}$/.test(target)
  ) {
    const [account, project, deployment] = target.split("/")
    return {
      label: "Cloudflare API token",
      action: `Redeploy ${project} (may publish to production)`,
      url: `https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/${project}/deployments/${deployment}/retry`,
      method: "POST",
    }
  }
  return null
}

export async function executeSecret(
  op: Operation,
  token: string,
  address?: string,
): Promise<Result> {
  const app =
    op.vault?.slot.provider === "application" ? op.vault.slot.binding : null
  if (
    app &&
    (!address ||
      !publicAddress(address) ||
      app.destination !== op.url ||
      app.method !== op.method ||
      app.expiresAt <= Date.now())
  )
    return "refused"
  if (app || op.label === "GitHub token") {
    // No shell, startup config, inherited proxies, redirects or response body.
    const proc = Bun.spawn(
      [
        "/usr/bin/curl",
        "-q",
        ...(app
          ? [
              "--proto",
              "=https",
              "--globoff",
              "--noproxy",
              "*",
              "--resolve",
              `${new URL(op.url).hostname}:443:${address}`,
              "--request",
              app.method,
            ]
          : []),
        "-s",
        "--max-time",
        "12",
        "-H",
        "@-",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code}",
        op.url,
      ],
      {
        env: {},
        cwd: "/",
        stdin: Buffer.from(`Authorization: Bearer ${token}\n`),
        stdout: "pipe",
        stderr: "ignore",
      },
    )
    const code = await new Response(proc.stdout).text()
    if (await proc.exited) return "unknown"
    return (app ? code.startsWith("2") : code === "200")
      ? "accepted"
      : code.startsWith("4")
        ? "refused"
        : "unknown"
  }
  const res = await fetch(op.url, {
    method: op.method,
    redirect: "error",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(12000),
  })
  if (res.status >= 400 && res.status < 500) return "refused"
  if (!res.ok) return "unknown"
  const body = (await res.json()) as {
    success?: boolean
    result?: { status?: string; id?: string }
  }
  if (body.success === false) return "refused"
  if (body.success !== true) return "unknown"
  if (op.method === "POST") return body.result?.id ? "accepted" : "unknown"
  return body.result?.status === "active" ? "accepted" : "refused"
}

type Context = {
  userId: string
  origin: string | null // null = desktop principal
  valid: (session: string) => Promise<boolean>
  changed: (session: string) => void
  wake: (session: string, message: string) => void
}
const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } })
const fail = (status: number, error: string) => reply({ error }, status)

export class SecretRequests {
  private rows = new Map<
    string,
    { owner: string; card: Card; timer: ReturnType<typeof setTimeout> }
  >()
  private starts = new Map<string, number[]>()
  constructor(
    private execute = executeSecret,
    private ttl = 600000,
    private vault = protectedVault,
    private lookup = (host: string) => resolve4(host),
  ) {}

  clear(owner?: string, session?: string) {
    for (const [id, row] of this.rows) {
      if (
        (owner && owner !== row.owner) ||
        (session && session !== row.card.sessionId)
      )
        continue
      clearTimeout(row.timer)
      this.rows.delete(id)
    }
    if (!owner) this.starts.clear()
    else if (!session) this.starts.delete(owner)
  }

  private finish(ctx: Context, card: Card, status: Card["status"]) {
    const row = this.rows.get(card.id)
    if (!row) return
    clearTimeout(row.timer)
    card.status = status
    row.timer = setTimeout(() => this.rows.delete(card.id), 300000)
    ctx.changed(card.sessionId)
    if (status !== "cancelled") {
      const instruction =
        status === "accepted"
          ? "Continue the task. Acceptance does not confirm deployment completion."
          : "Do not retry or ask for credentials in chat."
      ctx.wake(
        card.sessionId,
        `[secret request] ${card.id}: ${status}. Emitted at ${new Date().toISOString()}. ${instruction}`,
      )
    }
  }

  private resolve(
    owner: string,
    name: unknown,
    target: unknown,
    source: unknown,
    input: Record<string, unknown>,
  ): Operation | null {
    const declaring = ["destination", "method", "expiresIn"].some((k) =>
      Object.hasOwn(input, k),
    )
    if (declaring && (name !== "vault.store" || source)) return null
    if (name === "quick-tool.use") {
      const slot = this.vault.application(owner, source)
      if (!slot || target !== "") return null
      const { linked, revision } = this.vault.metadata(owner, slot)
      return linked
        ? {
            label: slot.label,
            action: "Send application token once",
            url: slot.binding.destination,
            method: slot.binding.method,
            vault: { slot, revision, mode: "use", link: true },
          }
        : null
    }
    const op = operation(name, target)
    if (op && !source) return op
    const slot = declaring
      ? declare(target, input)
      : (slots.find((s) =>
          op
            ? s.target === source && s.label === op.label
            : s.target === target || `protected/${s.provider}` === target,
        ) ?? (!op ? this.vault.application(owner, target) : null))
    if (!slot) return null
    if (
      slot.provider === "application" &&
      name !== "vault.revoke" &&
      slot.binding.expiresAt <= Date.now()
    )
      return null
    const { revision, linked } = this.vault.metadata(owner, slot)
    if (op)
      return linked
        ? { ...op, vault: { slot, revision, mode: "use", link: true } }
        : null
    if (source) return null
    const mode =
      name === "vault.store"
        ? "store"
        : name === "vault.link"
          ? "link"
          : name === "vault.revoke"
            ? "revoke"
            : null
    if (!mode || (mode !== "store" && (!revision || target !== slot.target)))
      return null
    const link = mode !== "revoke" && (linked || target === slot.target)
    const action =
      mode === "store"
        ? `${revision ? "Replace" : "Save"} encrypted token${link ? " and link Quick Tool" : ""}`
        : mode === "link"
          ? "Link saved token to Quick Tool"
          : "Revoke Quick Tool link; keep saved token"
    return {
      label: slot.label,
      method: "POST",
      url:
        link || mode === "revoke" ? slot.target : `protected/${slot.provider}`,
      action,
      vault: { slot, revision, mode, link },
    }
  }
  async handle(req: Request, url: URL, ctx: Context) {
    try {
      return await this.route(req, url, ctx)
    } catch {
      return fail(503, "Secret service unavailable")
    }
  }
  private async route(req: Request, url: URL, ctx: Context) {
    const { userId, origin } = ctx
    const agent = origin === null
    const path = url.pathname.slice("/api/secrets/".length)
    const own = () =>
      Array.from(this.rows.values())
        .filter((r) => r.owner === userId)
        .map((r) => r.card)
    if (path === "requests" && req.method === "GET") {
      const session = url.searchParams.get("sessionId")
      return reply({ requests: own().filter((c) => c.sessionId === session) })
    }
    if (!agent && req.method !== "GET") {
      if (
        req.headers.get("origin") !== origin ||
        !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$)/.test(
          origin,
        )
      )
        return fail(403, "Secure same-origin dashboard required")
    }
    if (
      req.method === "POST" &&
      (req.headers.get("content-type") !== "application/json" ||
        Number(req.headers.get("content-length") ?? Infinity) > 8192)
    )
      return fail(400, "Expected small JSON request")
    if (path === "vault" && req.method === "GET")
      return reply({ slots: this.vault.list(userId) })
    if (!agent && path === "vault" && req.method === "POST") {
      const input = (await req.json()) as {
        target: string
        revision: string
        mode: unknown
      }
      const slot =
        slots.find((s) => s.target === input?.target) ??
        this.vault.application(userId, input?.target)
      if (
        !slot ||
        !input.revision ||
        (input.mode !== "delete" &&
          input.mode !== "revoke" &&
          input.mode !== "link")
      )
        return fail(400, "Invalid vault action")
      return this.vault.apply(userId, slot, input.revision, input.mode)
        ? reply({ ok: true })
        : fail(409, "Refresh vault")
    }
    if (agent && path === "requests" && req.method === "POST") {
      const input = (await req.json().catch(() => null)) as Record<
        string,
        unknown
      > | null
      const sessionId = input?.sessionId
      const op = this.resolve(
        userId,
        input?.operation,
        input?.target ?? "",
        input?.source,
        input ?? {},
      )
      if (
        !op ||
        typeof sessionId !== "string" ||
        !/^ses_[\w-]{1,128}$/.test(sessionId) ||
        Object.keys(input ?? {}).some(
          (k) =>
            ![
              "sessionId",
              "operation",
              "target",
              "source",
              "destination",
              "method",
              "expiresIn",
            ].includes(k),
        )
      )
        return fail(400, "Invalid session, operation or target")
      const now = Date.now()
      const recent = (this.starts.get(userId) ?? []).filter(
        (t) => t > now - 60000,
      )
      if (recent.length >= 6) return fail(429, "Too many requests")
      this.starts.set(userId, [...recent, now])
      if (!(await ctx.valid(sessionId)))
        return fail(404, "Ordinary desktop chat required")
      const active = own().filter(
        (c) => c.status === "pending" || c.status === "running",
      )
      if (active.length >= 4 || active.some((c) => c.sessionId === sessionId))
        return fail(409, "Request already active")
      const card: Card = {
        ...op,
        sessionId,
        id: `sr_${crypto.randomUUID()}`,
        status: "pending",
        expiresAt: Date.now() + this.ttl,
      }
      const timer = setTimeout(() => {
        if (card.status === "pending") this.finish(ctx, card, "expired")
      }, this.ttl)
      this.rows.set(card.id, { owner: userId, card, timer })
      ctx.changed(sessionId)
      return reply(card, 201)
    }
    const [, id, action] =
      /^requests\/(sr_[a-f0-9-]+)(?:\/(submit|decline))?$/.exec(path) ?? []
    const row = id && this.rows.get(id)
    if (!row || row.owner !== userId) return fail(404, "Request not found")
    const { card } = row
    if (!action && req.method === "GET") return reply(card)
    if (
      agent
        ? action || req.method !== "DELETE"
        : !action || req.method !== "POST"
    )
      return fail(403, "Forbidden")
    const data = agent
      ? null
      : ((await req.json().catch(() => null)) as {
          sessionId?: unknown
          token?: unknown
        } | null)
    if (!agent && data?.sessionId !== card.sessionId)
      return fail(403, "Wrong chat")
    if (action === "submit" && !(await ctx.valid(card.sessionId)))
      return fail(409, "Chat unavailable")
    // No await between checking and claiming, even for simultaneous tabs.
    if (
      !this.rows.has(card.id) ||
      card.status !== "pending" ||
      Date.now() >= card.expiresAt
    )
      return fail(409, "Request no longer pending")
    if (action !== "submit")
      this.finish(ctx, card, agent ? "cancelled" : "declined")
    else {
      const v = card.vault
      const token = typeof data?.token === "string" ? data.token : undefined
      if (
        (!v || v.mode === "store") &&
        (!token || !/^[A-Za-z0-9._~+/=-]{1,4096}$/.test(token))
      )
        return fail(400, "Invalid token format")
      card.status = "running"
      ctx.changed(card.sessionId)
      let result: Result = "unknown"
      try {
        let address: string | undefined
        if (v?.slot.provider === "application" && v.mode === "use") {
          const ips = await Promise.race([
            this.lookup(new URL(card.url).hostname),
            Bun.sleep(5000).then(() => []),
          ])
          if (!ips[0] || !ips.every(publicAddress) || !this.rows.has(card.id)) {
            this.finish(ctx, card, "refused")
            return reply(card)
          }
          address = ips[0]
        }
        const value = v
          ? this.vault.apply(userId, v.slot, v.revision, v.mode, token, v.link)
          : token
        result =
          value === true
            ? "accepted"
            : typeof value === "string"
              ? await this.execute(card, value, address)
              : "refused"
      } catch {
        /* never surface a provider or filesystem exception */
      }
      this.finish(ctx, card, result)
    }
    return reply(card)
  }
}

export const secretRequests = new SecretRequests()
