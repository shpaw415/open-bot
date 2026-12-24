import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs"
import { dirname, join } from "node:path"
import type { FleetAssets } from "../apps/control/src/nodes/fleet-browser"
import type { ReviewDraft } from "../apps/control/src/nodes/fleet-review"
import {
  fleetFiles,
  operatorFile,
} from "../apps/control/src/nodes/operator-files"
import { desktopReadGateway } from "../apps/control/src/nodes/read-gateway"
import { teamDashboard } from "../apps/control/src/nodes/team-dashboard"
import type { TeamNotes } from "../apps/control/src/nodes/team-memory"
import { openDatabaseReader } from "../packages/db/src/index"
import { terminalReview } from "./fleet-review"
import { fleetViewer } from "./fleet-viewer"

async function dashboardAssets(): Promise<FleetAssets> {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "../apps/web/src/fleet/main.tsx")],
    target: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  })
  const script = build.outputs.find((file) => file.path.endsWith(".js"))
  const style = build.outputs.find((file) => file.path.endsWith(".css"))
  if (!build.success || !script || !style || build.outputs.length !== 2)
    throw new Error("Dashboard build failed")
  return { script: await script.text(), style: await style.text() }
}

// Supply only handles from supervised Team sessions on this controller.
export async function serveTeamDashboard(
  notes: readonly TeamNotes[],
  signal: AbortSignal,
) {
  return teamDashboard(notes, await dashboardAssets(), signal)
}

// Empty, exclusive receipts in the trusted controller directory survive a
// restart and contain neither the reviewed text nor any login credentials.
function claim(directory: string, kind: "turn" | "screen", ids: string[]) {
  const dir = openSync(directory, "r")
  try {
    for (const id of ids) {
      const fd = openSync(join(directory, `.fleet-${kind}-${id}`), "wx", 0o600)
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    }
  } finally {
    // A collision later in the batch still spends every earlier ID.
    try {
      fsyncSync(dir)
    } finally {
      closeSync(dir)
    }
  }
}

export async function serveDesktopFleet(
  args: string[],
  assets?: FleetAssets,
  {
    reviewSignal,
    separateHosts,
    monitorHolds,
    chat,
    review,
    followups,
    workspace,
    viewer,
    apps,
  }: {
    reviewSignal?: AbortSignal
    separateHosts?: boolean
    monitorHolds?: boolean
    chat?: boolean
    review?: ReviewDraft
    followups?: boolean
    workspace?: boolean
    viewer?: string
    apps?: boolean | "interactive"
  } = {},
) {
  if (args.length !== 3) throw new Error("Invalid desktop gateway input")
  const [database, path, approvals] = args
  // Both the recovery hold and the one-use receipts share the database
  // directory. Refuse aliases that would select another authority directory.
  const originalPath = () =>
    realpathSync.native(database) === database &&
    lstatSync(database).nlink === 1
  if (!originalPath()) throw new Error("Invalid controller database path")
  const fleet = fleetFiles(database, path)
  const access = operatorFile(approvals)
  const db = openDatabaseReader(database)
  try {
    const gateway = await desktopReadGateway(
      db,
      fleet.nodes,
      access.value,
      () =>
        !reviewSignal?.aborted &&
        originalPath() &&
        fleet.current() &&
        access.current() &&
        !lstatSync(join(dirname(database), ".standby-hold"), {
          throwIfNoEntry: false,
        }),
      assets,
      {
        separateHosts,
        inspectionSignal: reviewSignal,
        monitorHolds,
        apps,
        review,
        followups,
        workspace,
        claimTurns:
          chat || workspace
            ? (ids) => claim(dirname(database), "turn", ids)
            : undefined,
        viewer:
          viewer === undefined
            ? undefined
            : {
                files: fleetViewer(viewer),
                claim: (ids) => claim(dirname(database), "screen", ids),
              },
      },
    )
    const extend = () =>
      gateway.extend((previous) => {
        const path = join(dirname(database), `.fleet-next-${previous}`)
        if (!lstatSync(path, { throwIfNoEntry: false })) return null
        return operatorFile(path)
      })
    const closed = gateway.closed.finally(() => db.close())
    return { port: gateway.port, close: gateway.close, closed, extend }
  } catch (error) {
    db.close()
    throw error
  }
}

if (import.meta.main) {
  let terminal: ReturnType<typeof terminalReview> | undefined
  try {
    const args = process.argv.slice(2)
    const separateHosts = args[0] === "--separate-hosts"
    if (separateHosts) args.shift()
    const workspace = args[0] === "--workspace"
    const chat = args[0] === "--chat"
    const desktop = workspace || args[0] === "--desktop"
    const dashboard = chat || desktop || args[0] === "--dashboard"
    if (dashboard) args.shift()
    const viewer = desktop ? args.shift() : undefined
    const monitorHolds = desktop && args[0] === "--monitor-holds"
    if (monitorHolds) args.shift()
    const followups = (chat || workspace) && args[0] === "--followups"
    if (followups) args.shift()
    const stopReview = new AbortController()
    if ((chat || workspace) && args[0] === "--review") {
      args.shift()
      terminal = terminalReview(() => stopReview.abort())
    }
    const apps =
      dashboard && !chat && !desktop && args[0] === "--interactive-apps"
        ? "interactive"
        : dashboard && args[0] === "--apps"
    if (apps) args.shift()
    const gateway = await serveDesktopFleet(
      args,
      dashboard ? await dashboardAssets() : undefined,
      {
        separateHosts,
        workspace,
        chat,
        viewer,
        apps,
        monitorHolds,
        followups,
        review: terminal?.review,
        reviewSignal: stopReview.signal,
      },
    )
    const stop = () => void gateway.close()
    if (stopReview.signal.aborted) {
      await gateway.close()
      throw new Error("Review terminal closed")
    }
    stopReview.signal.addEventListener("abort", stop, { once: true })
    if (followups) process.on("SIGUSR2", gateway.extend)
    process.once("SIGHUP", stop)
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
    console.log(JSON.stringify({ port: gateway.port }))
    await gateway.closed
    if (followups) process.off("SIGUSR2", gateway.extend)
  } catch {
    console.error("Desktop read gateway unavailable")
    process.exitCode = 1
  } finally {
    terminal?.close()
  }
}
