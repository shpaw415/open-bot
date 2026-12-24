import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { verifyDesktopFleet } from "../../../../scripts/verify-desktop-fleet"
import { account, personalMemory } from "./event-test-support"
import { fleetFixture } from "./fixture.test-support"
import {
  desktopEntry,
  docker,
  type NodeFixture,
  startNode,
} from "./ssh-test-support"

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "operator preflight reports each host without repairing drift or retaining withdrawn access",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-inspect-"))
    const database = join(dir, "pilot.sqlite")
    const inventory = join(dir, "inventory.json")
    const args = [database, inventory]
    const { db, store, placement, second, close } = fleetFixture(database)
    const hosts: NodeFixture[] = []
    try {
      const nodes: ReturnType<typeof desktopEntry>[] = []
      for (const row of [placement, second]) {
        const { owner } = row
        account(db, owner)
        personalMemory(db, owner, `fixture-root${owner}`, `fixture${owner}`)
        const host = await startNode(row, owner)
        hosts.push(host)
        nodes.push(desktopEntry(row, host))
        store.started(row.node, row.generation)
      }
      const before = store.active()
      const save = () =>
        writeFileSync(inventory, JSON.stringify(nodes), { mode: 0o600 })
      save()
      const [first, other] = hosts
      docker("start", other.memory, other.agent, other.screen)
      async function check(exit: number, results: string[], separate = false) {
        const cli = join(
          import.meta.dir,
          "../../../../scripts/verify-desktop-fleet.ts",
        )
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            cli,
            ...(separate ? ["--separate-hosts"] : []),
            ...args,
          ],
          {
            stdout: "pipe",
            stderr: "pipe",
            timeout: 20000,
          },
        )
        expect(await child.exited).toBe(exit)
        expect(await new Response(child.stderr).text()).toBe("")
        expect(await new Response(child.stdout).text()).toBe(
          `${JSON.stringify({ ok: exit === 0, results, ...(separate ? { separateHosts: exit === 0 } : {}) })}\n`,
        )
      }
      await check(1, ["inspect", "ready"])
      expect(
        docker("inspect", "--format", "{{.State.Status}}", first.agent),
      ).toBe("created")
      docker("start", first.memory, first.agent, first.screen)
      await check(0, ["ready", "ready"])
      // Different keys, ports and grants still reach one Docker daemon.
      await check(1, ["host-conflict", "host-conflict"], true)
      // Change only the second lifecycle identity. Both service stacks still
      // run through the original restricted SSH keys and Docker containers.
      other.authorize("key", true)
      await check(0, ["ready", "ready"], true)
      const services = nodes[0].grants[0].services
      const chat = services.chat
      services.chat = join(first.dir, "next")
      save()
      await check(1, ["chat", "ready"], true)
      services.chat = chat
      save()
      other.authorize("key")
      other.pin("next")
      await check(1, ["ready", "inspect"])
      other.pin("host")
      for (const service of ["chat", "screen", "memory"] as const) {
        const correct = services[service]
        services[service] = join(first.dir, "next")
        save()
        await check(1, [service, "ready"])
        services[service] = correct
      }
      save()
      const running = verifyDesktopFleet(args)
      db.setDisabled("alice", true)
      expect(await running).toEqual({
        ok: false,
        results: ["assignment", "ready"],
      })
      db.setDisabled("alice", false)
      const replacing = verifyDesktopFleet(args)
      save()
      await expect(replacing).rejects.toThrow()
      expect(store.active()).toEqual(before)
      for (const host of hosts)
        expect(readFileSync(join(host.dir, "lifecycle.lock")).length).toBe(64)
    } finally {
      close()
      rmSync(dir, { recursive: true, force: true })
      await Promise.all(hosts.map((host) => host.close()))
    }
  },
  60000,
)
