import { readFileSync } from "node:fs"
import { join } from "node:path"
import { asserted } from "./worker-e2e/evidence"

// Use one monotonic clock for the whole child, including SSH setup and
// teardown. Both authenticated requests must fit inside the initial wake.
export async function assignedOverlap(
  dir: string,
  wake: () => Promise<boolean>,
  running: () => Promise<boolean>,
) {
  const start = performance.now()
  let finished: number | undefined
  const startup = wake().finally(() => {
    finished = performance.now()
  })
  void startup.catch(() => {})
  try {
    while (!finished && !(await running())) await Bun.sleep(100)
    if (finished) throw Error("No startup window for assigned orders")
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
          "../apps/control/src/nodes/assigned-orders.test.ts",
        ),
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: dir,
          DATA_DIR: dir,
          OB_ASSIGNED_OVERLAP: "1",
          TEST_NODE_DOCKER: "1",
          TEST_WORKER_DOCKER: "1",
          TEST_WORKER_IMAGE: process.env.TEST_WORKER_IMAGE,
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    )
    const code = await child.exited
    const ended = performance.now()
    const ordersMs = Math.round(ended - began)
    if (code !== 0) throw Error(`Assigned orders failed after ${ordersMs} ms`)
    if (finished) throw Error("Assigned orders outlasted desktop startup")
    const cases = asserted(readFileSync(file, "utf8"), [
      `${title}: commit`,
      `${title}: withdraw`,
    ])
    if (cases !== 2) throw Error("Unexpected assigned order count")
    if (!(await startup) || !finished || !(await running()))
      throw Error("Desktop stopped after wake")
    return {
      cases,
      offsetMs: Math.round(began - start),
      ordersMs,
      startupMs: Math.round(finished - start),
    }
  } finally {
    await startup
  }
}
