import { expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  storageInventory,
  verifyTeamStorage,
} from "../../../../scripts/verify-team-storage"
import type { Peer } from "./ssh"
import { docker, forcedKeys, startListener } from "./ssh-test-support"

function workspace() {
  const dir = mkdtempSync(join(homedir(), ".ob-storage-test-"))
  const path = join(dir, "approval.json")
  return {
    dir,
    path,
    write(data: unknown) {
      writeFileSync(path, JSON.stringify(data), { mode: 0o600 })
    },
    close() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test("storage preflight refuses malformed, expired and ambiguous approvals", () => {
  const dir = "/keys"
  const now = Date.now()
  const peer = (port: number) => ({
    address: "127.0.0.1",
    port,
    user: "test",
    identity: join(dir, String(port)),
    knownHosts: join(dir, "known"),
  })
  const valid = {
    source: peer(1),
    peer: peer(2),
    viewer: peer(3),
    expiresAt: now + 50000,
  }
  expect(storageInventory(valid, now)).toEqual(valid)
  for (const override of [
    { expiresAt: 0 },
    { expiresAt: now + 600000 },
    { viewer: null },
    { source: { ...peer(1), port: 2 } },
    { viewer: { ...peer(3), identity: peer(1).identity } },
    { source: { ...peer(1), command: "untrusted" } },
    { viewer: { ...peer(3), identity: "relative" } },
    { peer: { ...peer(2), address: "untrusted" } },
    { mount: "/data" },
    { peer: { ...peer(2), address: "0.0.0.0" } },
    { viewer: { ...peer(3), address: "::ffff:127.0.0.1" } },
    {
      source: { ...peer(1), address: "::1" },
      peer: { ...peer(2), address: "0:0:0:0:0:0:0:1", port: 1 },
    },
  ]) {
    expect(() => storageInventory({ ...valid, ...override }, now)).toThrow()
  }
})

const exercise = test.skipIf(process.env.TEST_NODE_DOCKER !== "1")
for (const reason of ["expiry", "withdrawal"])
  exercise(
    `approval ${reason} cancels connected clients and hides SSH diagnostics`,
    async () => {
      const { dir, path, write, close } = workspace()
      const peers: Peer[] = []
      const cleanup: (() => Promise<void>)[] = []
      try {
        for (const name of ["source", "peer", "viewer"]) {
          const home = join(dir, name)
          mkdirSync(home, { mode: 0o700 })
          if (!/^\/[a-zA-Z0-9_./-]+$/.test(home))
            throw Error("invalid home path")
          forcedKeys(
            home,
            `echo private-data >&2; exec /bin/cat >${home}/received`,
          )
          const listener = await startListener(home)
          peers.push(listener.peer)
          cleanup.push(listener.disconnect)
        }
        const expiresAt = Date.now() + (reason === "expiry" ? 3000 : 60000)
        write({
          source: peers[0],
          peer: peers[1],
          viewer: peers[2],
          expiresAt,
        })
        const result = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            join(import.meta.dir, "../../../../scripts/verify-team-storage.ts"),
            path,
          ],
          { stdout: "pipe", stderr: "pipe", timeout: 8000 },
        )
        const received = ["source", "peer", "viewer"].map((role) =>
          Bun.file(join(dir, role, "received")),
        )
        for (let i = 0; i < 100 && result.exitCode === null; i++) {
          if (
            (await Promise.all(received.map((file) => file.exists()))).every(
              Boolean,
            )
          )
            break
          await Bun.sleep(50)
        }
        if (reason === "withdrawal") write({})
        expect(await result.exited).toBe(1)
        if (reason === "expiry")
          expect(Date.now()).toBeGreaterThanOrEqual(expiresAt)
        const lines = await Promise.all(received.map((file) => file.text()))
        expect(lines[0]).toMatch(/^ready [0-9a-f-]{36}\n$/)
        expect(new Set(lines).size).toBe(1)
        expect(await new Response(result.stdout).text()).toBe(
          '{"ok":false,"error":"storage probe incomplete"}\n',
        )
        expect(await new Response(result.stderr).text()).toBe("")
      } finally {
        await Promise.all(cleanup.map((stop) => stop()))
        close()
      }
    },
    15000,
  )

exercise(
  "two SSH writers exchange locks and renames, a read-only viewer observes restore and cleanup",
  async () => {
    await probe("shared")
  },
  60000,
)
exercise(
  "a writable viewer blocks writes before probing",
  async () => {
    await probe("writable")
  },
  60000,
)
exercise(
  "a different filesystem cannot pass the shared mount check",
  async () => {
    await probe("split")
  },
  60000,
)

exercise(
  "a backup mount pointing to the project is refused before creating files",
  async () => {
    await probe("alias")
  },
  60000,
)

exercise(
  "a nonempty project stays untouched",
  async () => {
    await probe("occupied")
  },
  60000,
)

async function probe(
  mode: "shared" | "writable" | "split" | "alias" | "occupied",
) {
  const { dir, path, write, close } = workspace()
  const clients: Record<string, Peer> = {}
  const cleanup: (() => Promise<void>)[] = []
  const containers: string[] = []
  try {
    const image = docker(
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      "python:3-alpine",
    )
    for (const sub of ["project", "other", "backup"])
      mkdirSync(join(dir, sub), { mode: 0o700 })
    for (const role of ["source", "peer", "viewer"]) {
      const home = join(dir, role)
      mkdirSync(home, { mode: 0o700 })
      const source = join(
        dir,
        mode === "split" && role === "peer" ? "other" : "project",
      )
      const ro = role === "viewer" && mode !== "writable" ? ",readonly" : ""
      const id = docker(
        "run",
        "-d",
        "--pull=never",
        "--network=none",
        "--user=1000:1000",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--read-only",
        "--mount",
        `type=bind,src=${source},dst=/project${ro}`,
        "--mount",
        `type=bind,src=${import.meta.dir}/team-storage.py,dst=/probe.py,readonly`,
        ...(role === "source"
          ? [
              "--mount",
              `type=bind,src=${dir}/${mode === "alias" ? "project" : "backup"},dst=/backup`,
            ]
          : []),
        image,
        "sleep",
        "120",
      )
      if (!/^[a-f0-9]{64}$/.test(id)) throw Error("container unavailable")
      containers.push(id)
      forcedKeys(
        home,
        `exec /usr/bin/docker --host=unix:///var/run/docker.sock exec -i ${id} python3 -IB /probe.py ${role}`,
      )
      const listener = await startListener(home)
      clients[role] = listener.peer
      cleanup.push(listener.disconnect)
    }
    const sentinel = join(dir, "project", "untouched")
    if (mode === "occupied") writeFileSync(sentinel, "private")
    write({ ...clients, expiresAt: Date.now() + 60000 })
    if (mode === "shared") {
      expect(await verifyTeamStorage([path])).toEqual({
        ok: true,
        scope: "disposable-mounts",
        placementAuthorized: false,
      })
    } else {
      await expect(verifyTeamStorage([path])).rejects.toThrow()
    }
    if (mode === "occupied") {
      expect(readdirSync(join(dir, "project"))).toEqual(["untouched"])
      expect(readFileSync(sentinel, "utf8")).toBe("private")
      expect(readdirSync(join(dir, "backup"))).toEqual([])
    } else if (mode === "split") {
      expect(readdirSync(join(dir, "project"))).toHaveLength(1)
      expect(readdirSync(join(dir, "other"))).toHaveLength(0)
    } else {
      expect(readdirSync(join(dir, "project"))).toEqual([])
      expect(readdirSync(join(dir, "backup"))).toEqual([])
    }
  } finally {
    await Promise.all(cleanup.map((stop) => stop()))
    if (containers.length) docker("rm", "-f", ...containers)
    close()
  }
}
