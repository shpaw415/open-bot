import { expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { desktopPlacement } from "../desktop-placement"
import { desktopFleet } from "./fleet"
import {
  desktopEntry,
  docker,
  type NodeFixture,
  startNode,
} from "./ssh-test-support"

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "a stopped SSH desktop hands all retained volumes to a fresh generation without overlapping mounts",
  async () => {
    const db = openDatabase(":memory:")
    const store = db.placement
    // A cold service can still be binding its port after Docker confirms
    // startup. Allow one more probe pass only for a fully running group.
    async function prepare(
      controller: ReturnType<typeof desktopFleet>["coordinator"],
      group: NodeFixture,
      row: ReturnType<typeof store.active>[number],
    ) {
      try {
        await controller.ensure(row)
      } catch (error) {
        if (store.activeByGeneration(row.generation)?.observed !== "running")
          throw error
        const starts = () =>
          docker(
            "inspect",
            "--format",
            "{{.State.StartedAt}}",
            group.memory,
            group.agent,
            group.screen,
          )
        const before = starts()
        await controller.ensure(row)
        expect(starts()).toBe(before)
      }
    }
    const volumes: string[] = []
    function volume() {
      const name = docker("volume", "create")
      if (!/^[a-f0-9]{64}$/.test(name)) throw Error("Unexpected test volume")
      volumes.push(name)
      return name
    }
    let host: NodeFixture | undefined
    let fleet: ReturnType<typeof desktopFleet> | undefined
    try {
      const storage = {
        home: volume(),
        usrLocal: volume(),
        personalMemory: volume(),
      }
      for (const id of ["a", "b"])
        store.register({
          id,
          kinds: ["desktop"],
          region: "east",
          cpuMillis: 4000,
          memoryMiB: 8192,
          diskMiB: 500,
          volumeSlots: 3,
        })
      store.quota("desktop", 1, 1)
      const request = desktopPlacement(
        { userId: "alice", cpuCores: null, memoryMb: null },
        { ...storage, region: "east", pinnedNode: null, diskMiB: 500 },
        "first",
      )
      const { placement } = store.reserve(request, ["a"])
      host = await startNode(placement, "", storage)
      const original = desktopEntry(placement, host)
      fleet = desktopFleet(store, [original], () => "fixture")
      await prepare(fleet.coordinator, host, placement)
      const write = (id: string, path: string, value: string) =>
        docker(
          "exec",
          "--user",
          "0:0",
          id,
          "/bin/sh",
          "-c",
          'printf "%s" "$1" > "$2" && chmod 700 "$2"',
          "seed",
          value,
          path,
        )
      const records = [
        [storage.home, "home", "workspace", "report"],
        [storage.home, "home", "profile", "browser"],
        [storage.usrLocal, "tools", "tool", "executable"],
        [storage.personalMemory, "memory", "index", "remember"],
      ]
      for (const [, role, file, value] of records)
        write(
          role === "memory" ? host.memory : host.agent,
          `/pilot/${role}/${file}`,
          value,
        )
      await fleet.coordinator.sleep(placement, 0)
      const { move } = store.reserveMove(
        {
          ...storage,
          source: "first",
          generation: "second",
          node: "a",
          destination: "b",
          owner: "alice",
          revision: 1,
        },
        ["b"],
      )
      expect(fleet.generationFor("alice")).toBeNull()
      expect(await fleet.coordinator.reconcile()).toMatchObject({
        stopped: 1,
        ready: 0,
      })
      await fleet.coordinator.shutdown()
      await host.close()
      host = undefined
      const detached = volumes.filter(
        (name) => docker("ps", "-aq", "--filter", `volume=${name}`) === "",
      )
      expect(detached).toEqual(volumes)
      const image = docker(
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        "python:3-alpine",
      )
      for (const [name, , file, value] of records)
        expect(
          docker(
            "run",
            "--rm",
            "--pull=never",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            `--volume=${name}:/data:ro`,
            image,
            "cat",
            `/data/${file}`,
          ),
        ).toBe(value)
      expect(
        store.commitMove(
          { ...move, sourceRemoved: true, detached, destinationVerified: true },
          ["b"],
        ).created,
      ).toBe(true)
      expect(() => desktopFleet(store, [original], () => "fixture")).toThrow()
      const replacement = store.active()[0]
      expect(replacement).toMatchObject({
        generation: "second",
        node: "b",
        revision: 0,
        observed: "pending",
      })
      host = await startNode(replacement, "", storage)
      fleet = desktopFleet(
        store,
        [desktopEntry(replacement, host)],
        () => "fixture",
      )
      await prepare(fleet.coordinator, host, replacement)
      expect(fleet.coordinator.status(replacement)).toEqual({
        phase: "running",
      })
      for (const [, role, file, value] of records) {
        const member = role === "memory" ? host.memory : host.agent
        const path = `/pilot/${role}/${file}`
        expect(docker("exec", "--user", "0:0", member, "cat", path)).toBe(value)
        expect(
          docker(
            "exec",
            "--user",
            "0:0",
            member,
            "stat",
            "-c",
            "%a:%u:%g",
            path,
          ),
        ).toBe("700:0:0")
      }
    } finally {
      await fleet?.coordinator.shutdown()
      await host?.close()
      db.close()
      if (volumes.length) docker("volume", "rm", ...volumes)
    }
  },
  60000,
)
