import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { verifyDesktopHandoff } from "../../../../scripts/verify-desktop-handoff"
import { desktopPlacement } from "../desktop-placement"
import { sha256 } from "../passwords"
import { account, personalMemory } from "./event-test-support"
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
    const dir = mkdtempSync(join(tmpdir(), "ob-move-"))
    const database = join(dir, "pilot.sqlite")
    const db = openDatabase(database)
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
      account(db, "alice")
      personalMemory(db, "alice", "fixture-root", "fixture")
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
      const workspace = crypto.randomUUID()
      const memory = `Open Bot handoff ${crypto.randomUUID()}`
      write(host.agent, "/pilot/home/marker", workspace)
      docker(
        "exec",
        "--user",
        "0:0",
        host.agent,
        "chmod",
        "644",
        "/pilot/home/marker",
      )
      write(host.memory, "/pilot/memory/marker", memory)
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
      const entry = desktopEntry(replacement, host)
      const grant = entry.grants[0]
      const inventory = join(dir, "fleet.json")
      const approval = join(dir, "check.json")
      const args = [database, inventory, approval]
      writeFileSync(
        inventory,
        JSON.stringify([
          {
            ...entry,
            grants: [
              {
                ...grant,
                services: { ...grant.services, files: join(host.dir, "files") },
              },
            ],
          },
        ]),
        { mode: 0o600 },
      )
      const check = {
        digest: grant.digest,
        move: store.moveByGeneration("second"),
        revision: 0,
        expiresAt: Date.now() + 120000,
        workspaceSha256: sha256(workspace),
        memorySha256: sha256(memory),
      }
      const save = (value: unknown) =>
        writeFileSync(approval, JSON.stringify(value), { mode: 0o600 })
      const before = store.active()
      async function cli(exit: number) {
        const script = join(
          import.meta.dir,
          "../../../../scripts/verify-desktop-handoff.ts",
        )
        const child = Bun.spawn(
          [process.execPath, "--no-env-file", script, ...args],
          { stdout: "pipe", stderr: "pipe", timeout: 30000 },
        )
        expect(await child.exited).toBe(exit)
        expect(await new Response(child.stderr).text()).toBe("")
        expect(await new Response(child.stdout).text()).toBe(
          exit === 0
            ? '{"ok":true}\n'
            : '{"ok":false,"error":"handoff unavailable"}\n',
        )
      }
      save(check)
      await cli(0)
      save({ ...check, memorySha256: sha256("missing") })
      await cli(2)
      save({ ...check, workspaceSha256: sha256("missing") })
      await expect(verifyDesktopHandoff(args)).rejects.toThrow()
      save(check)
      const running = verifyDesktopHandoff(args)
      save({ ...check, expiresAt: 1 })
      await expect(running).rejects.toThrow()
      expect(store.active()).toEqual(before)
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
      rmSync(dir, { recursive: true, force: true })
      if (volumes.length) docker("volume", "rm", ...volumes)
    }
  },
  120000,
)
