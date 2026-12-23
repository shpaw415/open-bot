import type { Db } from "@open-bot/db"
import { csrfErrorForCookieMutation } from "../backup-api"
import { readBoundedBytes } from "../body-limit"
import { teamMode } from "../team"
import type { desktopCoordinator } from "./coordinator"
import { isDesktopPath } from "./screen"

export type WakeApproval = (request: {
  owner: string
  generation: string
  tokenHash: string
}) => boolean

function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

export function dashboardWake(
  db: Db,
  coordinator: Pick<ReturnType<typeof desktopCoordinator>, "status" | "start">,
  select: (owner: string) => string | null,
  approved: WakeApproval,
) {
  function assignment(owner: string) {
    const user = db.userById(owner)
    if (
      !user ||
      user.disabled ||
      user.mustChangePassword ||
      teamMode(db) !== "personal"
    )
      return null
    const generation = select(owner)
    return generation ? { owner, generation } : null
  }

  function selectedStatus(owner: string) {
    try {
      const target = assignment(owner)
      if (target) return { ...target, ...coordinator.status(target) }
    } catch {
      // Account information stays available when its desktop is unavailable.
    }
    return null
  }

  function readyGeneration(owner: string) {
    const status = selectedStatus(owner)
    return status?.phase === "running" ? status.generation : null
  }

  function phase(owner: string) {
    return selectedStatus(owner)?.phase ?? "sleeping"
  }

  async function serve(
    req: Request,
    url: URL,
    tokenHash: string,
    port: number,
  ) {
    const host = `127.0.0.1:${port}`
    const origin = `http://${host}`
    const denied = () => json({ error: "forbidden" }, 403)
    try {
      const start =
        url.pathname === "/api/desktop/start" && req.method === "POST"
      if (
        (!start &&
          !(url.pathname === "/api/desktop" && req.method === "GET")) ||
        url.search ||
        !port ||
        req.headers.get("host") !== host ||
        req.headers.has("authorization") ||
        req.headers.has("upgrade") ||
        (req.headers.has("origin") && req.headers.get("origin") !== origin) ||
        csrfErrorForCookieMutation(req, url, origin) ||
        req.signal.aborted
      )
        return denied()
      const login = tokenHash && db.sessionByHash(tokenHash)
      if (!login || login.expiresAt <= Date.now())
        return json({ error: "unauthorized" }, 401)
      const target = assignment(login.userId)
      if (!target) return denied()
      if (!start) return json(coordinator.status(target))

      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(5000)])
      try {
        await readBoundedBytes(req, 0, undefined, undefined, signal)
      } catch {
        return denied()
      }
      const current = db.sessionByHash(tokenHash)
      if (
        signal.aborted ||
        current?.id !== login.id ||
        current.userId !== target.owner ||
        current.expiresAt <= Date.now() ||
        assignment(target.owner)?.generation !== target.generation ||
        approved({ ...target, tokenHash }) !== true
      )
        return denied()
      return json(coordinator.start(target))
    } catch {
      return json({ error: "Assigned desktop unavailable" }, 503)
    }
  }
  return { serve, phase, readyGeneration, handles: isDesktopPath }
}
