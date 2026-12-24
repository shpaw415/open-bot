import type { Db } from "@open-bot/db"
import { csrfErrorForCookieMutation } from "../backup-api"
import { readBoundedBytes } from "../body-limit"
import type { ScalingView } from "./scaling-view"

export type ScalingAdmin = {
  db: Db
  view: () => ScalingView
  pause: () => void
}

function reply(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

export async function scalingAdmin(
  pilot: ScalingAdmin | undefined,
  req: Request,
  url: URL,
  tokenHash: string,
  port: number,
) {
  if (!pilot) return reply({ error: "not found" }, 404)
  const host = `127.0.0.1:${port}`
  const origin = `http://${host}`
  const deny = () => reply({ error: "forbidden" }, 403)
  const pause =
    req.method === "POST" && url.pathname === "/api/admin/scaling/pause"
  try {
    if (
      (!pause &&
        (req.method !== "GET" || url.pathname !== "/api/admin/scaling")) ||
      !port ||
      url.search ||
      req.headers.get("host") !== host ||
      req.headers.has("authorization") ||
      req.headers.has("upgrade") ||
      req.headers.has("x-open-bot-desktop-handle") ||
      (req.headers.has("origin") && req.headers.get("origin") !== origin) ||
      (pause &&
        (req.headers.get("origin") !== origin ||
          req.headers.get("x-open-bot-scaling") !== "pause" ||
          csrfErrorForCookieMutation(req, url, origin))) ||
      req.signal.aborted
    )
      return deny()

    const db = pilot.db
    function admin() {
      const login = tokenHash && db.sessionByHash(tokenHash)
      if (!login || login.expiresAt <= Date.now()) return null
      const user = db.userById(login.userId)
      return user?.role === "admin" &&
        !user.disabled &&
        !user.mustChangePassword
        ? login
        : null
    }
    const login = admin()
    if (!login) return deny()
    if (pause) {
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(5000)])
      try {
        await readBoundedBytes(req, 0, undefined, undefined, signal)
      } catch {
        return deny()
      }
      const current = admin()
      if (
        signal.aborted ||
        current?.id !== login.id ||
        current.userId !== login.userId
      )
        return deny()
      pilot.pause()
    }
    return reply(pilot.view())
  } catch {
    return reply({ error: "Scaling status unavailable" }, 503)
  }
}
