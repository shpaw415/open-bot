import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { verifyDesktopHandoff } from "../../../../scripts/verify-desktop-handoff"
import { desktopPlacement } from "../desktop-placement"
import { sha256 } from "../passwords"
import { account, personalMemory } from "./event-test-support"
import { desktopFleet } from "./fleet"
import { binding, command, parseReply } from "./protocol"
import { sshExchange } from "./ssh"
import {
  desktopEntry,
  docker,
  type NodeFixture,
  startNode,
} from "./ssh-test-support"

function checkMounts(
  host: NodeFixture,
  storage: { home: string; usrLocal: string; personalMemory: string },
  running: boolean,
) {
  for (const [name, id] of [
    [storage.home, host.agent],
    [storage.usrLocal, host.agent],
    [storage.personalMemory, host.memory],
  ]) {
    // Include stopped containers. A second, dormant attachment is also unsafe.
    expect(
      docker("ps", "-aq", "--no-trunc", "--filter", `volume=${name}`),
    ).toBe(id)
  }
  expect(
    docker(
      "inspect",
      "-f",
      "{{.State.Running}}",
      host.agent,
      host.memory,
      host.screen,
    ),
  ).toBe([running, running, running].join("\n"))
}

const opencode = process.env.TEST_NODE_OPENCODE === "1"

function sendLocalTurn(agent: string, thread = "") {
  const child = Bun.spawnSync(
    [
      "/usr/bin/docker",
      "--host=unix:///var/run/docker.sock",
      "exec",
      agent,
      "/usr/bin/python3",
      "-IS",
      "-c",
      readFileSync(join(import.meta.dir, "opencode-fixture.py"), "utf8"),
      "send",
      thread,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 45000 },
  )
  const id = child.stdout.toString().trim()
  if (child.exitCode !== 0 || !/^ses_[\w-]{1,128}$/.test(id)) {
    const phase = thread ? "follow-up" : "initial turn"
    throw Error(`Local OpenCode ${phase} failed (exit ${child.exitCode})`)
  }
  return id
}

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  opencode
    ? "real OpenCode history survives an interrupted SSH handoff and accepts a follow-up"
    : "an interrupted SSH handoff survives restart without overlapping mounts or cross-account access",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-move-"))
    const database = join(dir, "pilot.sqlite")
    let db = openDatabase(database)
    let store = db.placement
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
      store.quota("desktop", 2, 1)
      const request = desktopPlacement(
        { userId: "alice", cpuCores: null, memoryMb: null },
        { ...storage, region: "east", pinnedNode: null, diskMiB: 500 },
        "first",
      )
      const { placement } = store.reserve(request, ["a"])
      const fixtureStorage = { ...storage, opencode }
      host = await startNode(placement, "", fixtureStorage)
      const original = desktopEntry(placement, host)
      fleet = desktopFleet(store, [original], () => "fixture")
      await prepare(fleet.coordinator, host, placement)
      // The real home volume belongs to the agent. Do not grant Docker
      // additional capabilities to write or inspect these files as root.
      const homeOwner = opencode ? "1000:1000" : "0:0"
      const ownerOf = (role: string) => (role === "home" ? homeOwner : "0:0")
      const write = (id: string, path: string, value: string, owner = "0:0") =>
        docker(
          "exec",
          "--user",
          owner,
          id,
          "/bin/sh",
          "-c",
          'printf "%s" "$1" > "$2" && chmod 700 "$2"',
          "seed",
          value,
          path,
        )
      const inventory = join(dir, "fleet.json")
      const approval = join(dir, "check.json")
      const args = [database, inventory, approval]
      const script = join(
        import.meta.dir,
        "../../../../scripts/verify-desktop-handoff.ts",
      )
      const save = (value: unknown) =>
        writeFileSync(approval, JSON.stringify(value), { mode: 0o600 })
      const thread = opencode ? sendLocalTurn(host.agent) : "ses_demo"
      const transcript = crypto.randomUUID()
      const seed = (agent: string, text: string) => {
        const file = "/pilot/home/conversation"
        write(agent, file, text)
        docker("exec", "--user", "0:0", agent, "chmod", "644", file)
      }
      if (!opencode) seed(host.agent, transcript)
      writeFileSync(inventory, JSON.stringify([original]), { mode: 0o600 })
      async function captureChat(row: typeof placement) {
        save({
          digest: binding(row),
          revision: row.revision,
          thread,
          expiresAt: Date.now() + 120000,
        })
        const capture = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            script,
            "--capture-chat",
            ...args,
          ],
          { stdout: "pipe", stderr: "pipe", timeout: 35000 },
        )
        expect(await capture.exited).toBe(0)
        expect(await new Response(capture.stderr).text()).toBe("")
        const output = await new Response(capture.stdout).text()
        expect(output).toMatch(/^\{"ok":true,"chatSha256":"[0-9a-f]{64}"\}\n$/)
        return JSON.parse(output).chatSha256 as string
      }
      const chatSha256 = await captureChat(placement)
      const workspace = crypto.randomUUID()
      const memory = `Open Bot handoff ${crypto.randomUUID()}`
      const marker = opencode
        ? "/home/agent/workspace/exports/desktop-handoff.txt"
        : "/pilot/home/marker"
      write(host.agent, marker, workspace, homeOwner)
      docker("exec", "--user", homeOwner, host.agent, "chmod", "644", marker)
      write(host.memory, "/pilot/memory/marker", memory)
      const recordPath = (role: string, file: string) =>
        opencode && role === "home"
          ? `/home/agent/${file}`
          : `/pilot/${role}/${file}`
      const records = [
        [storage.home, "home", "workspace-record", "report"],
        [storage.home, "home", "profile", "browser"],
        [storage.usrLocal, "tools", "tool", "executable"],
        [storage.personalMemory, "memory", "index", "remember"],
      ]
      for (const [, role, file, value] of records)
        write(
          role === "memory" ? host.memory : host.agent,
          recordPath(role, file),
          value,
          ownerOf(role),
        )
      const plan = {
        ...storage,
        source: "first",
        generation: "second",
        node: "a",
        destination: "b",
        owner: "alice",
        revision: 1,
      }
      // Losing SSH does not stop the writers. Unconfirmed sleep cannot move.
      await host.disconnect()
      await expect(fleet.coordinator.sleep(placement, 0)).rejects.toThrow(
        "unavailable",
      )
      checkMounts(host, storage, true)
      expect(() => store.reserveMove(plan, ["b"])).toThrow("stale")
      await host.connect()
      await fleet.coordinator.sleep(placement, 1)
      const { move } = store.reserveMove(plan, ["b"])
      await host.disconnect()
      await expect(fleet.coordinator.retryMoveStop(move)).rejects.toThrow(
        "unavailable",
      )
      await fleet.coordinator.shutdown()
      db.close()

      db = openDatabase(database)
      store = db.placement
      fleet = desktopFleet(store, [original], () => "fixture")
      expect(store.pendingMoves()).toEqual([move])
      expect(fleet.generationFor("alice")).toBeNull()
      expect(store.activeByGeneration("second")).toBeUndefined()
      await expect(fleet.coordinator.ensure(placement)).rejects.toThrow()
      await expect(
        fleet.coordinator.ensure({ owner: "alice", generation: "second" }),
      ).rejects.toThrow()
      const competing = {
        ...request,
        owner: "bob",
        workload: "bob",
        generation: "other",
      }
      expect(() => store.reserve(competing, ["b"])).toThrow("conflict")
      expect(() =>
        store.reserve({ ...competing, volumes: ["x", "y", "z"] }, ["b"]),
      ).toThrow("capacity")
      checkMounts(host, storage, false)

      // Simulate loss of the terminal stop reply before control records it.
      await host.connect()
      const source = store.activeByGeneration("first")
      if (!source) throw Error("Missing source placement")
      const exchange = sshExchange(host.peer)
      const line = command(source, "stop").line
      expect(parseReply(line, await exchange(line))).toBe("stopped")
      const lock = join(host.dir, "lifecycle.lock")
      const fence = `${binding(source)}${".".repeat(source.revision)}X`
      expect(readFileSync(lock, "utf8")).toBe(fence)
      expect(store.activeByGeneration("first")?.observed).toBe("sleeping")
      expect(() =>
        store.commitMove(
          {
            ...plan,
            sourceRemoved: true,
            detached: volumes,
            destinationVerified: true,
          },
          ["b"],
        ),
      ).toThrow("stale")
      await fleet.coordinator.retryMoveStop(move)
      expect(readFileSync(lock, "utf8")).toBe(fence)
      expect(store.activeByGeneration("first")?.observed).toBe("stopped")
      expect(store.pendingMoves()).toEqual([move])
      await expect(
        exchange(command({ ...source, revision: 2 }, "wake").line),
      ).rejects.toThrow("unavailable")
      checkMounts(host, storage, false)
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
      for (const [name, role, file, value] of records)
        expect(
          docker(
            "run",
            "--rm",
            "--pull=never",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--user",
            ownerOf(role),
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
      host = await startNode(replacement, "", fixtureStorage)
      fleet = desktopFleet(
        store,
        [desktopEntry(replacement, host)],
        () => "fixture",
      )
      await prepare(fleet.coordinator, host, replacement)
      checkMounts(host, storage, true)
      expect(fleet.generationFor("bob")).toBeNull()
      for (const service of ["chat", "memory", "screen"] as const)
        await expect(
          fleet.coordinator.open({
            owner: "bob",
            generation: "second",
            service,
            authorized: () => true,
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow("unavailable")
      expect(fleet.coordinator.status(replacement)).toEqual({
        phase: "running",
      })
      const entry = desktopEntry(replacement, host)
      const grant = entry.grants[0]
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
      const before = store.active()
      async function cli(exit: number, withChat = false) {
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            script,
            ...(withChat ? ["--with-chat"] : []),
            ...args,
          ],
          { stdout: "pipe", stderr: "pipe", timeout: 30000 },
        )
        expect(await child.exited).toBe(exit)
        expect(await new Response(child.stderr).text()).toBe("")
        expect(await new Response(child.stdout).text()).toBe(
          exit === 0
            ? withChat
              ? '{"ok":true,"chat":true}\n'
              : '{"ok":true}\n'
            : '{"ok":false,"error":"handoff unavailable"}\n',
        )
      }
      save(check)
      await cli(0)
      await cli(2, true)
      save({ ...check, thread, chatSha256 })
      await cli(2)
      await cli(0, true)
      if (!opencode) {
        seed(host.agent, crypto.randomUUID())
        await cli(2, true)
        seed(host.agent, transcript)
      }
      for (const field of ["workspaceSha256", "memorySha256"]) {
        save({ ...check, thread, chatSha256, [field]: sha256("missing") })
        await cli(2, true)
      }
      save({ ...check, memorySha256: sha256("missing") })
      await cli(2)
      save({ ...check, workspaceSha256: sha256("missing") })
      await expect(verifyDesktopHandoff(args)).rejects.toThrow()
      save(check)
      const running = verifyDesktopHandoff(args)
      save({ ...check, expiresAt: 1 })
      await expect(running).rejects.toThrow()
      if (opencode) {
        // Compare captures only within the same generation. Neither
        // replacement capture substitutes for the source approval.
        const initial = await captureChat(replacement)
        expect(sendLocalTurn(host.agent, thread)).toBe(thread)
        const fresh = { ...check, expiresAt: Date.now() + 120000 }
        save(fresh)
        await cli(0)
        save({ ...fresh, thread, chatSha256 })
        await cli(2, true)
        expect((await captureChat(replacement)) !== initial).toBe(true)
      }
      expect(store.active()).toEqual(before)
      for (const [, role, file, value] of records) {
        const member = role === "memory" ? host.memory : host.agent
        const path = recordPath(role, file)
        const owner = ownerOf(role)
        expect(docker("exec", "--user", owner, member, "cat", path)).toBe(value)
        expect(
          docker(
            "exec",
            "--user",
            owner,
            member,
            "stat",
            "-c",
            "%a:%u:%g",
            path,
          ),
        ).toBe(`700:${owner}`)
      }
    } finally {
      await fleet?.coordinator.shutdown()
      await host?.close()
      db.close()
      rmSync(dir, { recursive: true, force: true })
      if (volumes.length) docker("volume", "rm", ...volumes)
    }
  },
  opencode ? 240000 : 120000,
)
