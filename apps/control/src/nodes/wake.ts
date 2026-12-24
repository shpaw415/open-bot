import type { Db } from "@open-bot/db"
import { csrfErrorForCookieMutation } from "../backup-api"
import { readBoundedBytes } from "../body-limit"
import { teamMode } from "../team"
import type { desktopCoordinator } from "./coordinator"
import type { DesktopProgress } from "./desktop-progress"
import { isDesktopPath } from "./screen"

export type ProgressGrant = {
  source: DesktopProgress
  // Independent of the assignment selector. A queued generation may
  // never authorize services, storage, a wake or a lifecycle change.
  select: (owner: string, tokenHash: string) => string | null
}

export type WakeApproval = (request: {
  owner: string
  generation: string
  tokenHash: string
}) => boolean

export type PowerApproval = (
  request: Parameters<WakeApproval>[0] & {
    action: "sleep" | "resume"
    revision: number
  },
) => boolean

function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

export function dashboardWake(
  db: Db,
  coordinator: Pick<
    ReturnType<typeof desktopCoordinator>,
    "status" | "start" | "sleep"
  >,
  select: (owner: string) => string | null,
  approved: WakeApproval,
  power?: PowerApproval,
  progress?: ProgressGrant,
) {
  if (progress && progress.source.db !== db)
    throw new Error("Desktop progress requires the same pilot database")
  function eligible(owner: string) {
    const user = db.userById(owner)
    return (
      !!user &&
      !user.disabled &&
      !user.mustChangePassword &&
      teamMode(db) === "personal"
    )
  }
  function assignment(owner: string) {
    if (!eligible(owner)) return null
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
    holdOpen?: () => void,
  ) {
    const host = `127.0.0.1:${port}`
    const origin = `http://${host}`
    const denied = () => json({ error: "forbidden" }, 403)
    try {
      const start =
        url.pathname === "/api/desktop/start" && req.method === "POST"
      const sleep =
        !!power && url.pathname === "/api/desktop/stop" && req.method === "POST"
      if (
        (!start &&
          !sleep &&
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
      if (!target && progress && !start && !sleep && eligible(login.userId)) {
        const owner = login.userId
        const generation = progress.select(owner, tokenHash)
        if (!generation) return denied()
        const info = progress.source.read(owner, generation)
        if (!info) return denied()
        const { stage, validForMs } = info
        if (
          progress.select(owner, tokenHash) !== generation ||
          select(owner) !== null
        )
          return denied()
        const current = db.sessionByHash(tokenHash)
        if (
          current?.id !== login.id ||
          current.userId !== owner ||
          current.expiresAt <= Date.now() ||
          req.signal.aborted ||
          !eligible(owner) ||
          !["queued", "provisioning", "prepared"].includes(stage) ||
          !Number.isSafeInteger(validForMs) ||
          validForMs <= 0 ||
          validForMs > 15000
        )
          return denied()
        return json({ phase: "starting", provisioning: { stage, validForMs } })
      }
      if (!target) return denied()
      if (!start && !sleep) return json(coordinator.status(target))
      const placement = db.placement.activeByGeneration(target.generation)
      if (!placement || placement.owner !== target.owner) return denied()
      const { revision, desired } = placement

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
        db.placement.activeByGeneration(target.generation)?.revision !==
          revision ||
        (start && approved({ ...target, tokenHash }) !== true)
      )
        return denied()
      if (
        (sleep || desired === "sleeping") &&
        power?.({
          ...target,
          tokenHash,
          revision,
          action: sleep ? "sleep" : "resume",
        }) !== true
      )
        return denied()
      if (sleep) {
        holdOpen?.()
        await coordinator.sleep(target, revision)
        return json({ phase: "sleeping" })
      }
      return json(
        coordinator.start(
          target,
          desired === "sleeping" ? revision : undefined,
        ),
      )
    } catch {
      return json({ error: "Assigned desktop unavailable" }, 503)
    }
  }
  return { serve, phase, readyGeneration, handles: isDesktopPath }
}
