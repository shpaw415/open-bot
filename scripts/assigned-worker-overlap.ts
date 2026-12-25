import { copyFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fixture } from "../apps/control/src/nodes/fixture.test-support"
import { docker, startNode } from "../apps/control/src/nodes/ssh-test-support"
import { gatewayEvidence, gatewayReports } from "./gateway-evidence"
import { asserted } from "./worker-e2e/evidence"

// The order owner already exists when the other desktop wakes. Copy only
// its inspectable identifiers. The test child receives no lifecycle key.
async function withSleepingOwner<T>(dir: string, run: () => Promise<T>) {
  const { placement, close } = fixture()
  close()
  const node = await startNode(placement)
  let evidence: T
  try {
    copyFileSync(join(node.dir, "grant.json"), join(dir, "grant.json"))
    evidence = await run()
    const states = docker(
      "inspect",
      "--format",
      "{{.State.Status}}",
      node.memory,
      node.agent,
      node.screen,
    )
    if (states !== "created\ncreated\ncreated")
      throw Error("Order owner desktop changed during wake")
  } catch (error) {
    await node
      .close()
      .catch(() => console.error("Stopped owner fixture cleanup failed"))
    throw error
  }
  await node.close()
  return evidence
}

export async function assignedOverlap(
  dir: string,
  wake: () => Promise<boolean>,
  running: () => Promise<boolean>,
  mode: "broker" | "gateway",
) {
  const gateway = mode === "gateway"
  const run = () =>
    duringStartup(wake, running, async () => {
      const began = performance.now()
      const file = join(dir, "assigned.xml")
      const title = "assigned orders over two restricted SSH connections"
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "test",
          "--reporter=junit",
          `--reporter-outfile=${file}`,
          join(
            import.meta.dir,
            gateway
              ? "../apps/control/src/nodes/order-gateway.test.ts"
              : "../apps/control/src/nodes/assigned-orders.test.ts",
          ),
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            TMPDIR: dir,
            DATA_DIR: dir,
            ...(gateway
              ? { OB_GATEWAY_REPORT_DIR: dir }
              : { OB_ASSIGNED_OVERLAP: "1" }),
            TEST_NODE_DOCKER: "1",
            TEST_WORKER_DOCKER: "1",
            TEST_WORKER_IMAGE: process.env.TEST_WORKER_IMAGE,
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      )
      const code = await child.exited
      if (!gateway && code !== 0)
        throw Error(
          `Assigned orders failed after ${Math.round(performance.now() - began)} ms`,
        )
      const xml = code === 0 ? readFileSync(file, "utf8") : ""
      const evidence = gateway
        ? gatewayEvidence(code, gatewayReports(dir), xml)
        : {
            cases: asserted(xml, [`${title}: commit`, `${title}: withdraw`]),
          }
      if (!gateway && evidence.cases !== 2)
        throw Error("Unexpected assigned order count")
      return evidence
    })
  return gateway ? withSleepingOwner(dir, run) : run()
}

export async function duringStartup(
  wake: () => Promise<boolean>,
  running: () => Promise<boolean>,
  deliver: () => Promise<{
    cases: number
    reports?: ReturnType<typeof gatewayEvidence>["reports"]
  }>,
) {
  const start = performance.now()
  let finished: number | undefined
  async function startDesktop() {
    try {
      return await wake()
    } catch {
      // Do not include provider errors or overwrite a failed delivery.
      return false
    } finally {
      finished = performance.now()
    }
  }
  const startup = startDesktop()
  try {
    while (finished === undefined && !(await running())) await Bun.sleep(100)
    if (finished !== undefined) {
      if (!(await startup)) throw Error("Desktop wake failed")
      throw Error("No startup window for assigned orders")
    }
    const began = performance.now()
    const evidence = await deliver()
    const ended = performance.now()
    const ordersMs = Math.round(ended - began)
    if (!(await startup) || finished === undefined)
      throw Error("Desktop wake failed")
    if (ended >= finished)
      throw Error(
        `Assigned orders outlasted desktop startup ${JSON.stringify({ ordersMs, startupMs: Math.round(finished - start), ...evidence })}`,
      )
    if (!(await running())) throw Error("Desktop stopped after wake")
    return {
      ...evidence,
      offsetMs: Math.round(began - start),
      ordersMs,
      startupMs: Math.round(finished - start),
    }
  } finally {
    // Always settle the wake without overwriting an earlier delivery error.
    await startup
  }
}
