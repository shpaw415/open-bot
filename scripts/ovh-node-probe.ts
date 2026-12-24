import { createHash } from "node:crypto"
import { unavailable } from "../apps/control/src/nodes/protocol"
import { inspectNode } from "./scaling-node"

export function instanceStamp(nonce: string, id: string) {
  return createHash("sha256")
    .update(`ob-nova-v1\n${nonce}\n${id}`)
    .digest("hex")
}

function cloudInit(...args: string[]) {
  const result = Bun.spawnSync(["/usr/bin/cloud-init", ...args], {
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 3000,
    killSignal: "SIGKILL",
  })
  if (result.exitCode !== 0) throw unavailable()
  return result.stdout.toString("utf8").trim()
}

// The only command available to the pool probe key. No host or daemon IDs
// leave the VM in plaintext. A boot marker alone is insufficient.
export async function inspectBoot(
  path: string,
  request: string,
  query = cloudInit,
) {
  if (JSON.parse(query("status", "--format", "json")).status !== "done")
    throw unavailable()
  const id = query("query", "v1.instance_id")
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
    throw unavailable()
  const report = await inspectNode(path, request)
  return `${report} ${instanceStamp(request.split(" ")[2], id)}`
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 2) throw unavailable()
    console.log(
      await inspectBoot(
        "/etc/open-bot/capacity.json",
        process.env.SSH_ORIGINAL_COMMAND ?? "",
      ),
    )
  } catch {
    process.exitCode = 1
  }
}
