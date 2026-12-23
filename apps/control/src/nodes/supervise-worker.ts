import { join } from "node:path"
import { digest, unavailable } from "../workers/placement"
import { checkWorkerImage, launchMembers } from "../workers/runner"
import { type Renew, runNodeLease } from "./node-lease"
import { operatorFile } from "./operator-files"
import {
  checkWorkerGrant,
  decodeWorkerFrame,
  encodeWorkerFrame,
  type WorkerGrant,
  workerDigest,
} from "./worker-grant"

async function execute(grant: WorkerGrant, ask: Renew) {
  try {
    await checkWorkerImage(grant.image)
  } catch {
    await ask("failed")
    return
  }
  let source = ""
  let deadline = 0
  if (
    !(await ask("start", (frame) => {
      const data = decodeWorkerFrame(frame) as {
        source: string
        deadline: number
      }
      if (
        typeof data.source !== "string" ||
        digest(data.source) !== grant.sourceHash ||
        !Number.isSafeInteger(data.deadline) ||
        data.deadline > grant.expiresAt ||
        data.deadline > Date.now() + 10000 ||
        data.deadline <= Date.now()
      )
        throw unavailable()
      source = data.source
      deadline = data.deadline
    }))
  )
    return
  const end = performance.now() + Math.min(10000, deadline - Date.now())
  const runner = launchMembers(
    `node-${grant.assignment.generation}`,
    grant.image,
    [{ key: grant.slot, source }],
  )
  let timer: Timer | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(unavailable()),
      Math.max(0, end - performance.now()),
    )
  })
  let result: string | undefined
  function current() {
    return Date.now() < deadline && performance.now() < end
  }
  try {
    await Promise.race([runner.ready, timeout])
    let input: unknown
    if (
      !(await ask("running", (frame) => {
        if (digest(frame) !== grant.inputHash) throw unavailable()
        input = decodeWorkerFrame(frame)
      }))
    )
      return
    if (!current()) throw unavailable()
    result = encodeWorkerFrame(
      await Promise.race([runner.invoke(0, input), timeout]),
    )
  } catch {
    // Only the subsequent successful removal can produce a cleanup receipt.
  } finally {
    clearTimeout(timer)
    await runner.retire()
  }
  if (result && current()) await ask("confirmed", undefined, result)
  else await ask("failed")
}

export async function superviseWorker(directory: string, request: string) {
  const file = operatorFile(join(directory, "worker.json"))
  const grant = file.value as WorkerGrant
  checkWorkerGrant(grant)
  const hash = workerDigest(grant)
  if (request !== `ob-worker-v1 ${hash}`) throw unavailable()
  await runNodeLease(
    directory,
    "worker",
    hash,
    grant.expiresAt,
    file.current,
    (ask) => execute(grant, ask),
  )
}

if (import.meta.main) {
  try {
    await superviseWorker(
      process.argv[2],
      process.env.SSH_ORIGINAL_COMMAND ?? "",
    )
    process.exit(0)
  } catch {
    process.exit(1)
  }
}
