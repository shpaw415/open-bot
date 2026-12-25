import { expect, test } from "bun:test"
import { join } from "node:path"
import { desktopSupervisor } from "./controller"
import { desktopCoordinator } from "./coordinator"
import { fixture } from "./fixture.test-support"
import { binding, command } from "./protocol"
import { verifyRoutes } from "./route-test-support"
import { desktopRoutes } from "./routes"
import { sshExchange, sshOptions } from "./ssh"
import { docker, run, startNode } from "./ssh-test-support"
import { verifyUploadWriter } from "./upload-test-support"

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
    let node: Awaited<ReturnType<typeof startNode>> | undefined
    try {
      node = await startNode(placement)
      const {
        dir,
        peer,
        authorize,
        pin,
        agent,
        memory,
        screen,
        other,
        screenImage,
      } = node
      let exchange = sshExchange(peer)
      const client = desktopSupervisor(store, () => exchange)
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
      close()
      await node?.close()
    }
  },
  60000,
)
