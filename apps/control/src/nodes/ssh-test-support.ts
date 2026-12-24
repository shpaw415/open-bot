import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"
import { type Assignment, binding } from "./protocol"

export function run(...args: string[]) {
  const result = Bun.spawnSync(args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 15000,
  })
  if (result.exitCode !== 0) throw Error(`${args[0]} failed`)
  return result.stdout.toString().trim()
}

export const docker = (...args: string[]) =>
  run("/usr/bin/docker", "--host=unix:///var/run/docker.sock", ...args)

export async function startNode(
  placement: Assignment,
  label = "",
  storage?: {
    home: string
    usrLocal: string
    personalMemory: string
    opencode?: boolean
  },
  displaySocket?: string,
) {
  // sshd StrictModes checks the parent directory. Never relax it for /tmp.
  const dir = mkdtempSync(join(homedir(), ".ob-node-test-"))
  const containers: string[] = []
  let listener: Awaited<ReturnType<typeof startListener>> | undefined
  async function close() {
    await listener?.disconnect()
    rmSync(dir, { recursive: true, force: true })
    if (containers.length) docker("rm", "-f", ...containers)
  }
  try {
    const supervisor = join(import.meta.dir, "supervisor.ts")
    for (const path of [supervisor, dir, process.execPath]) {
      if (!/^\/[A-Za-z0-9./@_-]+$/.test(path))
        throw Error("Unsupported fixture path")
    }
    const image = docker(
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      "python:3-alpine",
    )
    const agentImage = process.env.TEST_NODE_AGENT_IMAGE
    if (agentImage && !/^sha256:[a-f0-9]{64}$/.test(agentImage))
      throw Error("Use a pinned agent image ID")
    if (storage?.opencode && (!agentImage || displaySocket))
      throw Error(
        "OpenCode handoff requires a pinned agent without a live display",
      )
    const screenImage = process.env.TEST_NODE_SCREEN_IMAGE
    if (screenImage && !/^sha256:[a-f0-9]{64}$/.test(screenImage))
      throw Error("Use a pinned screen image ID")
    for (let i = 0; i < 4; i++) {
      const real = i === 2 && screenImage
      const opencode = i === 1 && storage?.opencode
      const id = docker(
        "create",
        "--pull=never",
        "--network=none",
        "--cap-drop=ALL",
        "--read-only",
        "--stop-signal=SIGKILL",
        ...(displaySocket && (i === 1 || i === 2)
          ? [`--volume=${displaySocket}:/tmp/.X11-unix`, "--env=TEST_X11=1"]
          : []),
        ...(storage && i === 0
          ? [`--volume=${storage.personalMemory}:/pilot/memory`]
          : []),
        ...(storage && i === 1
          ? [
              `--volume=${storage.home}:${opencode ? "/home/agent" : "/pilot/home"}`,
              `--volume=${storage.usrLocal}:/pilot/tools`,
            ]
          : []),
        ...(i === 1
          ? [
              ...(displaySocket
                ? [
                    "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=8m",
                    "--tmpfs=/home/agent/.open-bot/vnc:rw,nosuid,nodev,noexec,size=1m,uid=1000,gid=1000,mode=0700",
                    "--tmpfs=/run/open-bot/screens:rw,nosuid,nodev,noexec,size=1m,uid=1000,gid=1000,mode=0700",
                  ]
                : []),
              ...(opencode
                ? [
                    "--tmpfs=/tmp:rw,nosuid,nodev,size=256m",
                    "--env=HOME=/home/agent",
                    "--memory=2g",
                    "--security-opt=no-new-privileges",
                  ]
                : [
                    "--tmpfs=/home/agent/workspace:rw,nosuid,nodev,noexec,size=2m,uid=1000,gid=1000,mode=0700",
                  ]),
              "--user=1000:1000",
            ]
          : []),
        ...(real
          ? [
              "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=8m",
              "--entrypoint=/usr/bin/python3",
              real,
            ]
          : i === 1 && agentImage
            ? ["--entrypoint=/usr/bin/python3", agentImage]
            : [image, "python3"]),
        "-IS",
        "-c",
        readFileSync(
          join(
            import.meta.dir,
            real
              ? "screen-fixture.py"
              : opencode
                ? "opencode-fixture.py"
                : "service-fixture.py",
          ),
          "utf8",
        ),
        String([1933, 4096, 6080, 12345][i]),
        label,
      )
      if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Unexpected fixture ID")
      containers.push(id)
    }
    const [memory, agent, screen, other] = containers
    writeFileSync(
      join(dir, "grant.json"),
      JSON.stringify({ binding: binding(placement), memory, agent, screen }),
    )
    writeFileSync(join(dir, "lifecycle.lock"), binding(placement))
    for (const name of [
      "host",
      "key",
      "next",
      "chat",
      "memory",
      "screen",
      "files",
      "hold",
      "uploads",
      "preview",
      "page",
    ])
      run(
        "/usr/bin/ssh-keygen",
        "-q",
        "-t",
        "ed25519",
        "-N",
        "",
        "-f",
        join(dir, name),
      )
    const pub = (name: string) =>
      readFileSync(join(dir, `${name}.pub`), "utf8").trim()
    const routeKeys = [
      "chat",
      "memory",
      "screen",
      "files",
      "hold",
      "uploads",
      "preview",
      "page",
    ]
      .map(
        (service) =>
          `restrict,command="${process.execPath} --no-env-file ${join(import.meta.dir, "serve-route.ts")} ${dir} ${service}" ${pub(service)}\n`,
      )
      .join("")
    const authorize = (name: string, simulatedHost = false) => {
      const command = simulatedHost
        ? join(import.meta.dir, "host-fixture.test-support.ts")
        : supervisor
      writeFileSync(
        join(dir, "authorized_keys"),
        `${routeKeys}restrict,command="${process.execPath} --no-env-file ${command} ${dir}" ${pub(name)}\n`,
      )
    }
    authorize("key")
    listener = await startListener(dir)
    const { peer, pin, disconnect, connect } = listener
    const services = {
      chat: join(dir, "chat"),
      memory: join(dir, "memory"),
      screen: join(dir, "screen"),
    }
    return {
      dir,
      peer,
      services,
      authorize,
      pin,
      agent,
      memory,
      screen,
      other,
      screenImage,
      disconnect,
      connect,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

export type NodeFixture = Awaited<ReturnType<typeof startNode>>

export function desktopEntry(row: Assignment, host: NodeFixture) {
  const { identity: lifecycle, ...peer } = host.peer
  const { owner, node, generation } = row
  return {
    ...peer,
    node,
    grants: [
      {
        owner,
        generation,
        digest: binding(row),
        lifecycle,
        services: host.services,
      },
    ],
  }
}

// Run only the independently provisioned authorized_keys for this fixture.
export async function startListener(dir: string) {
  const pub = (name: string) =>
    readFileSync(join(dir, `${name}.pub`), "utf8").trim()
  let daemon: ReturnType<typeof Bun.spawn> | undefined
  async function disconnect() {
    if (daemon) {
      daemon.kill()
      await daemon.exited
      daemon = undefined
    }
  }
  try {
    const probe = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(),
    })
    const port = probe.port
    await probe.stop(true)
    if (!port) throw Error("No loopback port")
    const address = "127.0.0.1"
    const user = userInfo().username
    const knownHosts = join(dir, "known")
    const pin = (name: string) =>
      writeFileSync(knownHosts, `[${address}]:${port} ${pub(name)}\n`)
    pin("host")
    const config = join(dir, "sshd_config")
    writeFileSync(
      config,
      `Port ${port}
ListenAddress ${address}
HostKey ${dir}/host
PidFile ${dir}/pid
AuthorizedKeysFile ${dir}/authorized_keys
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowUsers ${user}
DisableForwarding yes
PermitUserRC no
PermitTTY no
UsePAM no
`,
    )
    async function connect() {
      if (daemon) throw Error("SSH fixture already connected")
      const pid = join(dir, "pid")
      rmSync(pid, { force: true })
      daemon = Bun.spawn(["/usr/sbin/sshd", "-D", "-e", "-f", config], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      })
      for (let i = 0; i < 60 && daemon.exitCode === null; i++) {
        if (
          (await Bun.file(pid).exists()) &&
          readFileSync(pid, "utf8").trim() === String(daemon.pid)
        )
          return
        await Bun.sleep(50)
      }
      throw Error("SSH fixture failed to start")
    }
    await connect()
    const peer = {
      address,
      user,
      port,
      knownHosts,
      identity: join(dir, "key"),
    }

    return { peer, pin, disconnect, connect }
  } catch (error) {
    await disconnect()
    throw error
  }
}

export function leaseKeys(
  dir: string,
  kind: "team" | "sandbox",
  grant: unknown,
  digest: string,
  script = join(import.meta.dir, `supervise-${kind}.ts`),
) {
  for (const file of [script, dir, process.execPath])
    if (!/^\/[A-Za-z0-9./@_-]+$/.test(file))
      throw Error("unsupported fixture path")
  forcedKeys(dir, `${process.execPath} --no-env-file ${script} ${dir}`)
  writeFileSync(join(dir, `${kind}.json`), JSON.stringify(grant), {
    mode: 0o600,
  })
  writeFileSync(join(dir, `${kind}.lock`), digest, { mode: 0o600 })
}

export function forcedKeys(dir: string, command: string) {
  for (const name of ["host", "key"])
    run(
      "/usr/bin/ssh-keygen",
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(dir, name),
    )
  const pub = readFileSync(join(dir, "key.pub"), "utf8").trim()
  writeFileSync(
    join(dir, "authorized_keys"),
    `restrict,command="${command}" ${pub}\n`,
  )
}
