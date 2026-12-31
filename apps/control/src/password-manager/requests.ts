import type { Db } from "@open-bot/db"
import { readBoundedJson } from "../body-limit"
import {
  approvalMessage,
  decode,
  ec,
  encode,
  encoded,
  maxBox,
  recipientKey,
  recordMessage,
  signParams,
  siteOrigin,
  waitMs,
  type RecordEnvelope,
  type Ticket,
} from "./protocol"

type Context = {
  db: Db
  owner: string
  role: "desktop" | "dashboard"
  origin: string
  active: () => boolean
  ordinary: (sessionId: string) => Promise<boolean>
  changed: (sessionId: string) => void
}
type Upload = {
  digest: string
  valid: () => boolean
  finish: (res: Response) => void
}
type Pending = {
  owner: string
  ticket: Ticket
  valid: () => boolean
  finish: (res: Response) => void
  upload?: Upload
  attempts: Set<string>
}
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
}
const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers })
const error = (status = 400) => reply({ error: "unavailable" }, status)
const uuid = (s: unknown) =>
  typeof s === "string" &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s)
const exact = (body: Record<string, unknown>, ...names: string[]) =>
  !!body &&
  typeof body === "object" &&
  !Array.isArray(body) &&
  Object.keys(body).length === names.length &&
  names.every((n) => Object.hasOwn(body, n))

function vault(ctx: Context) {
  const saved = ctx.db.getSetting("password_vault_v1:" + ctx.owner)
  return saved === null ? null : (JSON.parse(saved) as RecordEnvelope)
}
function key(encodedKey: string) {
  return crypto.subtle.importKey("spki", decode(encodedKey), ec, false, [
    "verify",
  ])
}
async function authorized(
  record: RecordEnvelope,
  proof: unknown,
  message: Uint8Array<ArrayBuffer>,
) {
  return (
    encoded(proof, 86) &&
    crypto.subtle.verify(
      signParams,
      await key(record.verifyKey),
      decode(proof),
      message,
    )
  )
}
function secureBrowser(req: Request, origin: string) {
  return (
    !req.headers.has("authorization") &&
    req.headers.get("sec-fetch-site") === "same-origin" &&
    (/^https:\/\//.test(origin) ||
      /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) &&
    req.headers.get("x-open-bot-passwords") === "1" &&
    (req.method === "GET" || req.headers.get("origin") === origin)
  )
}
async function body(req: Request, max: number) {
  if (
    req.method !== "POST" ||
    req.headers.get("content-type")?.split(";")[0] !== "application/json" ||
    req.headers.has("content-encoding")
  )
    throw new Error()
  return readBoundedJson(req, max)
}
function ordinary(ctx: Context, sessionId: string) {
  return (
    !ctx.db.councilMemberBySession(ctx.owner, sessionId) &&
    !ctx.db.sandboxThread(ctx.owner, sessionId)
  )
}

// Deliberately no fetch-by-ID or completed queue. Only the original HTTP
// invocation owns the response. Spending it precedes writing to the socket.
export class PasswordRequests {
  private pending = new Map<string, Pending>()
  private starts = new Map<string, number[]>()
  constructor(
    private ttl = waitMs,
    private pairTtl = 85_000,
  ) {}

  clear(owner?: string, session?: string) {
    for (const row of this.pending.values())
      if (
        (!owner || owner === row.owner) &&
        (!session || session === row.ticket.sessionId)
      )
        row.finish(error(410))
    if (!owner) this.starts.clear()
    else if (!session) this.starts.delete(owner)
  }

  private async start(req: Request, ctx: Context) {
    const now = Date.now()
    const hits = (this.starts.get(ctx.owner) ?? []).filter(
      (t) => t > now - 60_000,
    )
    if (hits.length >= 5) return error(429)
    this.starts.set(ctx.owner, [...hits, now])
    const input = await body(req, 2048)
    if (!exact(input, "origin", "sessionId", "recipient")) return error()
    const { sessionId, recipient, origin } = input
    if (
      typeof sessionId !== "string" ||
      !/^ses_[a-zA-Z0-9_-]{1,128}$/.test(sessionId) ||
      typeof origin !== "string" ||
      siteOrigin(origin) !== origin ||
      !encoded(recipient, 500, 700)
    )
      return error()
    const algorithm = (await recipientKey(recipient))
      .algorithm as RsaHashedKeyAlgorithm
    if (
      algorithm.modulusLength !== 3072 ||
      encode(algorithm.publicExponent) !== "AQAB"
    )
      return error()
    const valid = () =>
      !req.signal.aborted && ctx.active() && ordinary(ctx, sessionId)
    if (!valid() || !(await ctx.ordinary(sessionId)) || !valid())
      return error(403)
    if (this.pending.has(ctx.owner)) return error(409)
    const ticket: Ticket = {
      id: crypto.randomUUID(),
      sessionId,
      origin,
      recipient,
      expiresAt: Date.now() + this.ttl,
    }
    return new Promise<Response>((resolve) => {
      const abort = () => row.finish(error(410))
      const timer = setTimeout(abort, this.ttl)
      const row: Pending = {
        ticket,
        owner: ctx.owner,
        attempts: new Set(),
        valid: () =>
          this.pending.get(ctx.owner) === row &&
          ticket.expiresAt > Date.now() &&
          valid(),
        finish: (res) => {
          if (this.pending.get(ctx.owner) !== row) return
          this.pending.delete(ctx.owner)
          clearTimeout(timer)
          req.signal.removeEventListener("abort", abort)
          row.upload?.finish(error(410))
          resolve(res)
          ctx.changed(sessionId)
        },
      }
      this.pending.set(ctx.owner, row)
      req.signal.addEventListener("abort", abort, { once: true })
      ctx.changed(sessionId)
    })
  }

  private async save(input: Record<string, unknown>, ctx: Context) {
    const before = vault(ctx)
    if (
      !exact(input, "previous", "next", "proof") ||
      input.previous !== (before?.revision ?? null)
    )
      return error(409)
    const next = input.next as RecordEnvelope
    if (
      !exact(next, "revision", "salt", "verifyKey", "box") ||
      !uuid(next.revision) ||
      next.revision === before?.revision ||
      !encoded(next.salt, 22) ||
      !encoded(next.verifyKey, 122) ||
      !encoded(next.box, 80, maxBox)
    )
      return error()
    await key(next.verifyKey)
    if (
      !(await authorized(
        before ?? next,
        input.proof,
        recordMessage(ctx.owner, before?.revision ?? null, next),
      ))
    )
      return error(403)
    const saved = ctx.db.atomic(() => {
      if (!ctx.active() || (vault(ctx)?.revision ?? null) !== input.previous)
        return false
      ctx.db.setSetting("password_vault_v1:" + ctx.owner, JSON.stringify(next))
      return true
    })
    if (!saved) return error(409)
    this.pending.get(ctx.owner)?.upload?.finish(error(409))
    return reply({ ok: true })
  }

  async handle(req: Request, action: string, ctx: Context): Promise<Response> {
    try {
      if (!ctx.active() || req.signal.aborted) return error(403)
      if (ctx.role === "desktop") {
        if (
          action !== "request" ||
          req.headers.has("cookie") ||
          req.headers.has("origin")
        )
          return error(403)
        return await this.start(req, ctx)
      }
      if (!secureBrowser(req, ctx.origin)) return error(403)
      if (req.method === "GET") {
        if (action === "vault")
          return reply({ owner: ctx.owner, record: vault(ctx) })
        if (action === "helper")
          return new Response(
            Bun.file(
              new URL(
                "../../../../scripts/ob-password-source.mjs",
                import.meta.url,
              ),
            ),
            {
              headers: {
                ...headers,
                "content-type": "application/octet-stream",
                "content-disposition":
                  'attachment; filename="ob-password-source.mjs"',
                "x-content-type-options": "nosniff",
              },
            },
          )
        if (action !== "pending") return error(404)
        const row = this.pending.get(ctx.owner)
        if (row && !row.valid()) row.finish(error(410))
        return reply({
          owner: ctx.owner,
          ticket: this.pending.get(ctx.owner)?.ticket ?? null,
        })
      }
      const data = await body(req, action === "vault" ? maxBox + 2048 : 42_000)
      if (!ctx.active() || req.signal.aborted) return error(403)
      if (action === "vault") return await this.save(data, ctx)
      const row = this.pending.get(ctx.owner)
      if (
        !row ||
        data?.id !== row.ticket.id ||
        data?.sessionId !== row.ticket.sessionId
      )
        return error(410)
      if (action === "deny" && exact(data, "id", "sessionId")) {
        row.finish(error(410))
        return reply({ ok: true })
      }
      const saved = vault(ctx)
      if (!saved || data.revision !== saved.revision) return error(409)
      const { ticket } = row
      const core = ["id", "sessionId", "revision", "proof"]
      let message: Uint8Array<ArrayBuffer>
      if (
        action === "send" &&
        exact(data, ...core, "wrapped", "box") &&
        encoded(data.wrapped, 512) &&
        encoded(data.box, 48, 40000)
      ) {
        message = approvalMessage(
          ctx.owner,
          ticket,
          saved.revision,
          "send",
          data.wrapped,
          data.box,
        )
      } else if (
        action === "pair" &&
        exact(data, ...core, "manager", "digest") &&
        encoded(data.digest, 43) &&
        (data.manager === "bitwarden" || data.manager === "1password")
      ) {
        message = approvalMessage(
          ctx.owner,
          ticket,
          saved.revision,
          "pair",
          data.manager,
          data.digest,
        )
      } else return error()
      const current = () => {
        if (!row.valid()) {
          row.finish(error(410))
          return false
        }
        return (
          ctx.active() &&
          !req.signal.aborted &&
          vault(ctx)?.revision === saved.revision
        )
      }
      if (!current() || !(await authorized(saved, data.proof, message)))
        return error(403)
      if (!current()) return error(410)
      if (!(await ctx.ordinary(ticket.sessionId))) {
        row.finish(error(410))
        return error(410)
      }
      if (!current()) return error(410)
      if (action === "send") {
        row.finish(
          reply({ id: ticket.id, wrapped: data.wrapped, box: data.box }),
        )
        return reply({ ok: true })
      }
      const digest = data.digest as string
      if (row.upload || row.attempts.size >= 5 || row.attempts.has(digest))
        return error(409)
      row.attempts.add(digest)
      return await new Promise<Response>((resolve) => {
        const abort = () => upload.finish(error(410))
        const end = Date.now() + this.pairTtl
        const timer = setTimeout(abort, this.pairTtl)
        const upload: Upload = {
          digest,
          valid: () => row.upload === upload && Date.now() < end && current(),
          finish: (res) => {
            if (row.upload !== upload) return
            row.upload = undefined
            clearTimeout(timer)
            req.signal.removeEventListener("abort", abort)
            resolve(res)
          },
        }
        row.upload = upload
        req.signal.addEventListener("abort", abort, { once: true })
      })
    } catch {
      return error()
    }
  }

  // Single-use capability for a local companion. Never a browser session.
  async supply(req: Request) {
    try {
      if (["cookie", "authorization", "origin"].some((h) => req.headers.has(h)))
        return error(403)
      const data = await body(req, 42_000)
      if (
        !exact(data, "token", "box") ||
        !encoded(data.token, 43) ||
        !encoded(data.box, 48, 40000)
      )
        return error()
      const digest = encode(
        await crypto.subtle.digest("SHA-256", decode(data.token)),
      )
      for (const row of this.pending.values()) {
        const upload = row.upload
        if (upload?.digest === digest && upload.valid()) {
          upload.finish(reply({ box: data.box }))
          return reply({ ok: true })
        }
      }
      return error(410)
    } catch {
      return error()
    }
  }
}

export const passwordRequests = new PasswordRequests()
