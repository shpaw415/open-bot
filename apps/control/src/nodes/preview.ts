import type { Db } from "@open-bot/db"
import { wakeableSessionRow } from "../delegations"
import type { desktopCoordinator } from "./coordinator"
import { sessionRows } from "./session-snapshot"
import {
  type FrameApproval,
  type FrameController,
  staticFramePilot,
} from "./static-frame"

export function previewPilot(
  db: Db,
  coordinator: FrameController &
    Pick<ReturnType<typeof desktopCoordinator>, "history">,
  select: (owner: string) => string | null,
) {
  const frame = staticFramePilot<string>(db, coordinator, select, {
    service: "preview",
    endpoint: "/api/preview/frame",
    prefix: "/api/preview/frame/",
    handles: (path) =>
      path === "/api/preview" || path.startsWith("/api/preview/"),
    valid: (_, thread) =>
      /^ses_[\w-]{1,128}$/.test(thread) && !db.sandboxBySession(thread),
    async mint(input, grant, current, signal) {
      if (Object.keys(input).length !== 1 || input.sessionId !== grant.binding)
        return false
      const source = coordinator.history(grant, current)
      if (!source) return false
      const rows = sessionRows(
        db,
        await source.read({ kind: "sessions" }, signal),
      )
      const row = rows.find((row) => row.id === grant.binding)
      return !!row?.title?.trim() && wakeableSessionRow(row) && source.current()
    },
  })
  return {
    ...frame,
    approve: (approval: FrameApproval & { thread: string }) =>
      frame.approve(approval, approval.thread),
  }
}
