import type { Db, User } from "@open-bot/db"
import { desktopDeathInfo, desktopPhase, endpoint } from "./docker"

// One resolution policy for thread reads, council status and council cleanup.
// A transient phase-probe failure is not proof that a known container stopped.
export async function resolveDesktopDaemon(db: Db, user: Pick<User, "id">) {
  const desktop = db.desktop(user.id)
  if (!desktop)
    return {
      ready: false as const,
      status: 409,
      error: "desktop not found",
      phase: "unknown",
    }
  const phase = await desktopPhase(user.id).catch(() => "unknown")
  if (phase !== "running") {
    const death = await desktopDeathInfo(user.id).catch(() => null)
    if (!death?.running)
      return {
        ready: false as const,
        status: 409,
        error: "desktop is not running",
        phase,
        ...(death
          ? {
              desktop: {
                running: false,
                oomKilled: death.oomKilled,
                exitCode: death.exitCode,
              },
            }
          : {}),
      }
  }
  try {
    return {
      ready: true as const,
      phase,
      base: await endpoint(user.id, "opencode", 4096),
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
        "content-type": "application/json",
      },
    }
  } catch {
    return {
      ready: false as const,
      status: 502,
      error: "desktop is not reachable",
      phase,
    }
  }
}
