import { spawn } from "node:child_process"
import { workingBytes } from "./memory"
import { type Prepared, unavailable } from "./placement"
import { workerLimits } from "./resources"

export interface Runner {
  memoryBytes?(): number | undefined
  readonly ready: Promise<void>
  readonly alive: boolean
  invoke(slot: number, body: unknown): Promise<unknown>
  retire(): Promise<void>
}
const maxFrame = workerLimits.frameBytes
const containerId = /^[0-9a-f]{64}$/

function owner(instance: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(instance)) throw unavailable()
  return `open-bot.worker=${instance}`
}

// Keep create, attach and removal on one local daemon throughout the lease,
// even if a different Docker context is selected while control runs.
const localHost = "--host=unix:///var/run/docker.sock"
async function docker(...args: string[]) {
  const child = Bun.spawn(["docker", localHost, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    // A caller can expire before Docker finishes creating the container.
    // Keep the pool slot charged and obtain its ID for cleanup independently
    // of the ten-second request deadline.
    timeout: args[0] === "create" || args[0] === "rm" ? 60000 : 10000,
    killSignal: "SIGKILL",
  })
  const output = await new Response(child.stdout).text()
  if ((await child.exited) !== 0) throw unavailable()
  return output.trim()
}

export async function checkWorkerImage(image: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw unavailable()
  const capabilities = await docker(
    "info",
    "--format",
    "{{.OSType}} {{.Architecture}} {{.CgroupVersion}} {{.CgroupDriver}} {{.MemoryLimit}} {{.SwapLimit}} {{.PidsLimit}} {{.CPUCfsQuota}} {{.CPUCfsPeriod}} {{.SecurityOptions}}",
  )
  if (
    !capabilities.startsWith(
      "linux x86_64 2 systemd true true true true true ",
    ) ||
    !capabilities.includes("name=seccomp,profile=builtin")
  )
    throw unavailable()
  const [local] = JSON.parse(await docker("image", "inspect", image))
  if (
    local.Id !== image ||
    local.Os !== "linux" ||
    local.Architecture !== "amd64" ||
    local.Config.User !== "65534:65534" ||
    local.Config.Volumes ||
    local.Config.Labels?.["org.open-bot.worker.invocation"] !== "ack-v1" ||
    JSON.stringify(local.Config.Entrypoint) !==
      '["/usr/local/bin/bun","--no-install","/opt/supervisor.js"]'
  )
    throw unavailable()
}

// Call once before accepting work, holding the exclusive instance lease.
// No global name-prefix cleanup, including when two instances share a daemon.
export async function reapOrphans(instance: string) {
  const ids = await docker(
    "ps",
    "-aq",
    "--no-trunc",
    "--filter",
    `label=${owner(instance)}`,
  )
  if (!ids) return
  const owned = ids.split("\n")
  if (!owned.every((id) => containerId.test(id))) throw unavailable()
  await docker("rm", "-f", ...owned)
}

export function launch(
  instance: string,
  image: string,
  group: Prepared,
): Runner {
  return launchMembers(instance, image, group.slots)
}

// The isolated node receives only reviewed slot keys and compiled source.
// Placement, bindings and effect authority remain on control.
export function launchMembers(
  instance: string,
  image: string,
  slots: readonly { key: string; source: string }[],
): Runner {
  if (!/^sha256:[a-f0-9]{64}$/.test(image) || process.arch !== "x64")
    throw unavailable()
  const label = owner(instance)
  const incarnation = crypto.randomUUID()
  const name = `ob-edge-${incarnation}`
  const pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >()
  let runningId: string | undefined
  let child: ReturnType<typeof attach> | undefined
  let stopping: Promise<void> | undefined
  const created = docker(
    "create",
    "--pull",
    "never",
    "-i",
    "--name",
    name,
    "--label",
    label,
    "--platform",
    "linux/amd64",
    "--network",
    "none",
    "--read-only",
    "--no-healthcheck",
    "--log-driver",
    "none",
    "--tmpfs",
    "/tmp:size=96m,noexec,nosuid,nodev,mode=1777",
    "--user",
    "65534:65534",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    `${workerLimits.memoryMiB}m`,
    "--memory-swap",
    `${workerLimits.memoryMiB}m`,
    "--cpus",
    String(workerLimits.cpus),
    "--pids-limit",
    "100",
    "--ulimit",
    "nofile=256:256",
    "--ulimit",
    "core=0:0",
    image,
  )
  function attach(id: string) {
    return spawn("docker", [localHost, "start", "-ai", id], {
      stdio: ["pipe", "pipe", "ignore"],
    })
  }

  function retire() {
    if (stopping) return stopping
    for (const p of pending.values()) p.reject(unavailable())
    pending.clear()
    // Remove via the daemon even if the attach process already died.
    stopping = (async () => {
      const id = await created.catch(() => "")
      if (containerId.test(id)) {
        await docker("rm", "-f", id)
        return
      }
      // Creation can time out after reaching Docker. Never delete by name.
      const owned = await docker(
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `label=${label}`,
        "--filter",
        `name=^/${name}$`,
      )
      if (!containerId.test(owned)) throw unavailable()
      await docker("rm", "-f", owned)
    })()
    child?.stdin.destroy()
    child?.kill("SIGKILL")
    return stopping
  }
  function failed() {
    void retire().catch(() => {}) // Startup reconciliation retries a failed removal.
  }
  function send(id: string, data: object) {
    return new Promise<unknown>((resolve, reject) => {
      if (stopping || !child || pending.has(id)) throw unavailable()
      const line = `${JSON.stringify({ id, ...data })}\n`
      if (
        Buffer.byteLength(line) >
        (id === incarnation ? 8 * 1024 * 1024 : 128 * 1024)
      )
        throw unavailable()
      pending.set(id, { resolve, reject })
      child.stdin.write(line)
    })
  }
  async function read(stream: AsyncIterable<Buffer>) {
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let buffer = ""
    for await (const bytes of stream) {
      buffer += decoder.decode(bytes, { stream: true })
      for (;;) {
        const end = buffer.indexOf("\n")
        if (end === -1) break
        if (
          end > maxFrame ||
          Buffer.byteLength(buffer.slice(0, end)) > maxFrame
        )
          throw unavailable()
        const frame = JSON.parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        const task = pending.get(frame.id)
        if (
          !task ||
          frame.incarnation !== incarnation ||
          Object.keys(frame).length !== 3 ||
          (frame.id === incarnation
            ? frame.ready !== true
            : !Object.hasOwn(frame, "action"))
        )
          throw unavailable()
        pending.delete(frame.id)
        task.resolve(frame.action)
      }
      if (Buffer.byteLength(buffer) > maxFrame) throw unavailable()
    }
    failed()
  }
  async function start() {
    const id = await created
    if (stopping || !containerId.test(id)) throw unavailable()
    runningId = id
    child = attach(id)
    child.once("error", failed)
    child.once("close", failed)
    child.stdin.on("error", failed)
    void read(child.stdout).catch(failed)
    await send(incarnation, {
      members: slots.map(({ key, source }) => ({ key, source })),
    })
  }
  const ready = start().catch(() => {
    failed()
    throw unavailable()
  })
  return {
    ready,
    memoryBytes() {
      if (!runningId || stopping) return
      try {
        return workingBytes(runningId)
      } catch {
        // Control may have no view of the daemon's cgroup namespace.
        return undefined
      }
    },
    get alive() {
      return !stopping
    },
    async invoke(slot, body) {
      await ready
      return send(crypto.randomUUID(), { slot, body })
    },
    retire,
  }
}
