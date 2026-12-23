import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { forcedKeys, startListener } from "./ssh-test-support"
import { type WorkerGrant, workerDigest } from "./worker-grant"
import { type Failure, failures } from "./worker-loss-fixture"

export async function workerNode(failure?: Failure) {
  const dir = mkdtempSync(join(homedir(), ".ob-worker-node-"))
  try {
    if (failure !== undefined && !failures.includes(failure))
      throw Error("Invalid test failure")
    const script = join(
      import.meta.dir,
      failure ? "worker-loss-fixture.ts" : "supervise-worker.ts",
    )
    for (const path of [dir, script, process.execPath])
      if (!/^\/[A-Za-z0-9./@_-]+$/.test(path))
        throw Error("Unsupported test path")
    forcedKeys(
      dir,
      `${process.execPath} --no-env-file ${script} ${dir}${failure ? ` ${failure}` : ""}`,
    )
    const listener = await startListener(dir)
    return {
      dir,
      peer: listener.peer,
      provision(grant: WorkerGrant) {
        const hash = workerDigest(grant)
        writeFileSync(join(dir, "worker.json"), JSON.stringify(grant), {
          mode: 0o600,
          flag: "wx",
        })
        writeFileSync(join(dir, "worker.lock"), hash, {
          mode: 0o600,
          flag: "wx",
        })
        return hash
      },
      async close() {
        await listener.disconnect()
        rmSync(dir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}
