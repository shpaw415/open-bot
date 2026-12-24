import type { Db } from "@open-bot/db"
import {
  dashboardSessionCurrent,
  EventHub,
  type EventsSocketData,
} from "../events"
import { SessionBusyTracker } from "../session-busy"
import type { desktopCoordinator } from "./coordinator"

// Pilot only. Selection is a trusted, live grant for the owner and generation.
// No local fallback, including during reassignment or when the node is down.
export function desktopEventHub(
  db: Db,
  coordinator: Pick<ReturnType<typeof desktopCoordinator>, "events">,
  generationFor: (owner: string) => string | null,
) {
  function enabled(owner: string) {
    const user = db.userById(owner)
    return !!user && !user.disabled && !user.mustChangePassword
  }
  return new EventHub(
    async (owner) => {
      if (!enabled(owner)) return null
      const generation = generationFor(owner)
      if (!generation) return null
      return coordinator.events(
        { owner, generation },
        () => enabled(owner) && generationFor(owner) === generation,
      )
    },
    undefined,
    undefined,
    new SessionBusyTracker(),
    undefined,
    {
      foregroundOnly: true,
      authorize: (owner, socket) => {
        const data = socket.data as EventsSocketData | undefined
        return (
          data?.kind === "events" &&
          data.userId === owner &&
          dashboardSessionCurrent(db, data)
        )
      },
    },
  )
}
