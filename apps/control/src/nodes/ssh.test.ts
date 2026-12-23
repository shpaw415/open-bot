import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"
import { desktopSupervisor } from "./controller"
import { desktopCoordinator } from "./coordinator"
import { fixture } from "./fixture.test-support"
import { binding, command } from "./protocol"
import { verifyRoutes } from "./route-test-support"
import { desktopRoutes } from "./routes"
import { sshExchange, sshOptions } from "./ssh"
import { verifyUploadWriter } from "./upload-test-support"

function run(...args: string[]) {
  const result = Bun.spawnSync(args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 15000,
  })
  if (result.exitCode !== 0) throw Error(`${args[0]} failed`)
  return result.stdout.toString().trim()
}

test.skipIf(!Bun.which("/usr/bin/ssh"))(
  "missing assigned identity never selects ambient SSH keys",
  () => {
    const identity = "/nonexistent/open-bot-missing-key"
    const options = sshOptions({
      address: "127.0.0.1",
      port: 2222,
      user: "node",
      identity,
      knownHosts: "/nonexistent/known",
    })
    const config = run("/usr/bin/ssh", "-G", ...options).split("\n")
    expect(config.filter((line) => line.startsWith("identityfile "))).toEqual([
      `identityfile ${identity}`,
    ])
    expect(config).toContain("certificatefile none")
    expect(config).toContain("identityagent none")
  },
)

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "restricted SSH supervises only the granted containers and supports key rotation",
  async () => {
    const { db, placement, store, close } = fixture()
    // sshd StrictModes checks the parent directory. Never relax it for /tmp.
    const dir = mkdtempSync(join(homedir(), ".ob-node-test-"))
    const containers: string[] = []
    let daemon: ReturnType<typeof Bun.spawn> | undefined
    const docker = (...args: string[]) =>
      run("/usr/bin/docker", "--host=unix:///var/run/docker.sock", ...args)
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
      const screenImage = process.env.TEST_NODE_SCREEN_IMAGE
      if (screenImage && !/^sha256:[a-f0-9]{64}$/.test(screenImage))
        throw Error("Use a pinned screen image ID")
      for (let i = 0; i < 4; i++) {
        const real = i === 2 && screenImage
        const id = docker(
          "create",
          "--pull=never",
          "--network=none",
          "--cap-drop=ALL",
          "--read-only",
          "--stop-signal=SIGKILL",
          ...(i === 1
            ? [
                "--tmpfs=/home/agent/workspace:rw,nosuid,nodev,noexec,size=2m,uid=1000,gid=1000,mode=0700",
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
              real ? "screen-fixture.py" : "service-fixture.py",
            ),
            "utf8",
          ),
          String([1933, 4096, 6080, 12345][i]),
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
        "uploads",
        "preview",
        "page",
      ]
        .map(
          (service) =>
            `restrict,command="${process.execPath} --no-env-file ${join(import.meta.dir, "serve-route.ts")} ${dir} ${service}" ${pub(service)}\n`,
        )
        .join("")
      const authorize = (name: string) =>
        writeFileSync(
          join(dir, "authorized_keys"),
          `${routeKeys}restrict,command="${process.execPath} --no-env-file ${supervisor} ${dir}" ${pub(name)}\n`,
        )
      authorize("key")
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
      daemon = Bun.spawn(["/usr/sbin/sshd", "-D", "-e", "-f", config], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      })
      const peer = {
        address,
        user,
        port,
        knownHosts,
        identity: join(dir, "key"),
      }
      let exchange = sshExchange(peer)
      const client = desktopSupervisor(store, () => exchange)
      for (let i = 0; i < 30 && daemon.exitCode === null; i++) {
        if (await Bun.file(join(dir, "pid")).exists()) break
        await Bun.sleep(50)
      }
      expect(daemon.exitCode).toBeNull()
      expect(await client.inspect("wake1")).toBe("stopped")
      pin("next")
      await expect(client.wake("wake1")).rejects.toThrow()
      pin("host")
      const next = sshExchange({ ...peer, identity: join(dir, "next") })
      await expect(next(command(placement, "wake").line)).rejects.toThrow()
      await expect(
        exchange(command({ ...placement, generation: "wrong" }, "wake").line),
      ).rejects.toThrow()
      expect(await client.inspect("wake1")).toBe("stopped")
      const actions: string[] = []
      const release = Promise.withResolvers<void>()
      const coordinator = desktopCoordinator(store, {
        approved: (node, digest) =>
          node === placement.node && digest === binding(placement),
        lifecycle: () => async (line) => {
          actions.push(line.split(" ")[3])
          await release.promise
          return exchange(line)
        },
        routes: desktopRoutes(store, (_node, _digest, service) => ({
          ...peer,
          identity: join(dir, service),
        })),
        password: () => "fixture",
      })
      try {
        const { verifyDashboardEvents } = await import("./event-test-support")
        const assets = screenImage
          ? new Map(
              ["vnc.html", "app/ui.js", "core/rfb.js"].map((file) => [
                file,
                Buffer.from(
                  docker(
                    "run",
                    "--rm",
                    "--pull=never",
                    "--network=none",
                    "--read-only",
                    "--cap-drop=ALL",
                    "--entrypoint=/usr/bin/base64",
                    screenImage,
                    "-w0",
                    `/usr/share/novnc/${file}`,
                  ),
                  "base64",
                ),
              ]),
            )
          : undefined
        await verifyDashboardEvents(
          db,
          coordinator,
          async () => {
            const race = Promise.all([
              coordinator.reconcile(),
              coordinator.ensure(placement),
              coordinator.open({
                owner: placement.owner,
                generation: placement.generation,
                service: "chat",
                signal: new AbortController().signal,
                authorized: () => true,
              }),
            ])
            release.resolve()
            const [report, , stream] = await race
            stream.close()
            expect(report).toEqual({
              ready: 1,
              sleeping: 0,
              stopped: 0,
              unresolved: 0,
            })
          },
          assets,
        )
        expect(actions).toEqual(["inspect", "wake", "sleep", "wake"])
        await expect(
          exchange(command({ ...placement, revision: 1 }, "sleep").line),
        ).rejects.toThrow()
      } finally {
        release.resolve()
        await coordinator.shutdown()
      }
      await verifyRoutes(store, placement, (service) => ({
        ...peer,
        identity: join(dir, service),
      }))
      verifyUploadWriter(agent)
      const started = () =>
        docker(
          "inspect",
          "--format",
          "{{.State.StartedAt}}",
          memory,
          agent,
          screen,
        )
      const stamp = started()
      authorize("next")
      await expect(client.stop("wake1")).rejects.toThrow()
      expect(store.active()[0]).toMatchObject({
        desired: "stopped",
        observed: "running",
      })
      exchange = next
      expect(await client.stop("wake1")).toBe("stopped")
      await expect(exchange(command(placement, "wake").line)).rejects.toThrow()
      expect(started()).toBe(stamp)
      expect(docker("inspect", "--format", "{{.State.Status}}", other)).toBe(
        "created",
      )
      expect(store.active()[0].observed).toBe("stopped")
    } finally {
      if (daemon) {
        daemon.kill()
        await daemon.exited
      }
      close()
      rmSync(dir, { recursive: true, force: true })
      if (containers.length) docker("rm", "-f", ...containers)
    }
  },
  60000,
)
