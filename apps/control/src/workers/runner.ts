import { spawn } from "node:child_process"
import { type Prepared, unavailable } from "./placement"

export interface Runner {
  readonly ready: Promise<void>
  readonly alive: boolean
  invoke(slot: number, body: unknown): Promise<unknown>
  retire(): Promise<void>
}
const maxFrame = 256 * 1024
const containerId = /^[0-9a-f]{64}$/

function owner(instance: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(instance)) throw unavailable()
  return `open-bot.worker=${instance}`
}

async function docker(...args: string[]) {
  const child = Bun.spawn(["docker", ...args], {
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
  for (const id of ids.split("\n")) {
    if (!containerId.test(id)) throw unavailable()
    await docker("rm", "-f", id)
  }
}

export function launch(
  instance: string,
  image: string,
  group: Prepared,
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
    "512m",
    "--memory-swap",
    "512m",
    "--cpus",
    "2",
    "--pids-limit",
    "100",
    "--ulimit",
    "nofile=256:256",
    "--ulimit",
    "core=0:0",
    image,
  )
  function attach(id: string) {
    return spawn("docker", ["start", "-ai", id], {
      stdio: ["pipe", "pipe", "ignore"],
    })
  }

  function retire() {
    if (stopping) return stopping
    for (const p of pending.values()) p.reject(unavailable())
    pending.clear()
    // Remove via the daemon even if the attach process already died.
    stopping = (async () => {
      const id = await created.catch(() => name)
      await docker("rm", "-f", containerId.test(id) ? id : name)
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
        if (end > maxFrame) throw unavailable()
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
      if (buffer.length > maxFrame) throw unavailable()
    }
    failed()
  }
  async function start() {
    const id = await created
    if (stopping || !containerId.test(id)) throw unavailable()
    child = attach(id)
    child.once("error", failed)
    child.once("close", failed)
    child.stdin.on("error", failed)
    void read(child.stdout).catch(failed)
    await send(incarnation, {
      members: group.slots.map(({ key, source }) => ({ key, source })),
    })
  }
  const ready = start().catch(() => {
    failed()
    throw unavailable()
  })
  return {
    ready,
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
