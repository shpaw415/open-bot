import { expect, test } from "bun:test"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { serveDesktopFleet } from "../../../../scripts/serve-desktop-fleet"
import { verifyDesktopFleet } from "../../../../scripts/verify-desktop-fleet"
import { account, personalMemory } from "./event-test-support"
import { fleetFixture } from "./fixture.test-support"
import { binding } from "./protocol"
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
    const { db, store, request, placement, second, close } =
      fleetFixture(database)
    const hosts: NodeFixture[] = []
    try {
      const nodes: ReturnType<typeof desktopEntry>[] = []
      const approvals = []
      for (const row of [placement, second]) {
        const { owner } = row
        const login = account(db, owner, owner, 120_000)
        personalMemory(db, owner, `fixture-root${owner}`, `fixture${owner}`)
        const host = await startNode(row, owner)
        hosts.push(host)
        const entry = desktopEntry(row, host)
        nodes.push(entry)
        const active = store.started(row.node, row.generation)
        approvals.push({
          digest: entry.grants[0].digest,
          tokenHash: login.sessionTokenHash,
          revision: active.revision,
          expiresAt: login.sessionExpiresAt,
        })
      }
      // Omit an unready third desktop from the browser approvals. Its
      // intentionally unavailable keys must not prevent the two-user trial.
      store.quota("desktop", 3, 1)
      const { placement: unused } = store.reserve(
        {
          ...request,
          owner: "carol",
          workload: "carol",
          generation: "wake3",
          volumes: ["home3", "local3", "viking3"],
        },
        ["node"],
      )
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
      const access = join(dir, "approvals.json")
      const turn = {
        id: "a".repeat(32),
        providerID: "fixture",
        modelID: "chat",
        thread: "ses_demo",
        textHash: "b".repeat(64),
      }
      const chat = { ...approvals[0], turn }
      const approve = (logins: unknown[]) =>
        writeFileSync(access, JSON.stringify(logins), { mode: 0o600 })
      const launch = () =>
        serveDesktopFleet(
          [...args, access],
          { script: "", style: "" },
          { chat: true, separateHosts: true },
        )
      approve([chat, approvals[1]])
      await expect(launch()).rejects.toThrow()
      // Change only the second lifecycle identity. Both service stacks still
      // run through the original restricted SSH keys and Docker containers.
      other.authorize("key", true)
      await check(0, ["ready", "ready"], true)
      // The unapproved second grant cannot establish separation.
      approve([chat])
      await expect(launch()).rejects.toThrow()
      approve([chat, approvals[1]])
      const services = nodes[0].grants[0].services
      const chatKey = services.chat
      services.chat = join(first.dir, "next")
      save()
      await check(1, ["chat", "ready"], true)
      await expect(launch()).rejects.toThrow()
      services.chat = chatKey
      save()
      // Withdraw a login while both host challenges are pending. Retain
      // the same turn ID until a complete, current check succeeds.
      const pending = launch()
      db.setDisabled("bob", true)
      await expect(pending).rejects.toThrow()
      db.setDisabled("bob", false)
      const receipt = join(dir, `.fleet-turn-${turn.id}`)
      expect(existsSync(receipt)).toBeFalse()
      nodes[0].grants.push({
        owner: unused.owner,
        generation: unused.generation,
        digest: binding(unused),
        lifecycle: join(first.dir, "unused"),
        services: {
          chat: join(first.dir, "unused-chat"),
          memory: join(first.dir, "unused-memory"),
          screen: join(first.dir, "unused-screen"),
        },
      })
      save()
      const gateway = await launch()
      try {
        expect(existsSync(receipt)).toBeTrue()
        expect(gateway.port).toBeGreaterThan(0)
      } finally {
        await gateway.close()
      }
      nodes[0].grants.pop()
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
  90000,
)
