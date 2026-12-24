import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import {
  docker,
  forcedKeys,
  run,
  startListener,
} from "../apps/control/src/nodes/ssh-test-support"
import { openDatabase } from "../packages/db/src"
import {
  manualTargets,
  probe,
  registerScalingNodes,
} from "./register-scaling-nodes"
import { availableMemoryMiB, nodeGrant } from "./scaling-node"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})
const image = (c: string) => `sha256:${c.repeat(64)}`
function save(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
}
function fixture(home = tmpdir()) {
  const root = mkdtempSync(join(home, ".ob-capacity-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const plan = join(root, "plan")
  const inventory = join(root, "inventory")
  const path = join(root, "control.sqlite")
  openDatabase(path).close()
  const db = new Database(path)
  cleanup.push(() => db.close())
  const rows = () =>
    db.query("SELECT id,draining FROM placement_nodes ORDER BY id").all()
  const config = JSON.parse(
    readFileSync(
      join(import.meta.dir, "../deploy/scaling.example.json"),
      "utf8",
    ),
  )
  const entries = ["local", "second"].map((id, i) => {
    const dir = join(root, id)
    mkdirSync(dir)
    const peer = {
      address: "127.0.0.1",
      port: 2200 + i,
      user: "pilot",
      identity: join(dir, "identity"),
      knownHosts: join(dir, "pin"),
    }
    run(
      "/usr/bin/ssh-keygen",
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      peer.identity,
    )
    save(peer.knownHosts, `pin${id}`)
    const images: Record<string, string> = {
      agent: image("a"),
      screen: image("b"),
      memory: image("c"),
      worker: image("d"),
    }
    if (!i) images.sandbox = image("e")
    return { id, peer, images }
  })
  const update = () => {
    save(plan, config)
    save(inventory, entries)
  }
  update()
  return {
    root,
    db,
    entries,
    config,
    update,
    plan,
    inventory,
    path,
    rows,
    check: ["--check", plan, inventory],
    register: ["--register", plan, inventory, path],
  }
}

async function reply(options: string[], request: string) {
  const first = options.includes("2200")
  return `${request} ${(first ? "a" : "b").repeat(64)} ${(first ? "c" : "d").repeat(64)}\n`
}

test("Linux available memory rounds down and refuses ambiguous or missing evidence", () => {
  const total = "MemTotal:        8192 kB\n"
  const available = "MemAvailable:    3071 kB\n"
  expect(availableMemoryMiB(`${total}MemFree: 0 kB\n${available}`)).toBe(2)
  expect(availableMemoryMiB(`${total}MemAvailable: 0 kB\n`)).toBe(0)
  for (const invalid of [
    total,
    available,
    total + total + available,
    total + available + available,
    `${total}MemAvailable: 8193 kB`,
    `${total}MemAvailable: -1 kB`,
    `${total}MemAvailable: 1024 MB`,
    `${total}MemAvailable: 1.5 kB`,
    `${total}MemAvailable:unexpected: 1 kB`,
    `MemTotal: 9007199254740992 kB\n${available}`,
  ]) {
    expect(() => availableMemoryMiB(invalid)).toThrow("unavailable")
  }
})

test("check is read only, first registration is atomic, drained and never overwrites", async () => {
  const f = fixture()
  expect(await registerScalingNodes(f.check, reply)).toEqual({
    checked: 2,
    registeredDraining: 0,
  })
  expect(f.rows()).toEqual([])
  f.db.exec(
    "CREATE TRIGGER refuse BEFORE INSERT ON placement_nodes WHEN NEW.id = 'second' BEGIN SELECT RAISE(ABORT,'refused'); END",
  )
  await expect(registerScalingNodes(f.register, reply)).rejects.toThrow()
  expect(f.rows()).toEqual([])
  f.db.exec("DROP TRIGGER refuse")
  expect(await registerScalingNodes(f.register, reply)).toEqual({
    checked: 2,
    registeredDraining: 2,
  })
  expect(f.rows()).toEqual([
    { id: "local", draining: 1 },
    { id: "second", draining: 1 },
  ])
  f.db.exec("UPDATE placement_nodes SET draining=0")
  await expect(registerScalingNodes(f.register, reply)).rejects.toThrow()
  expect(f.rows()).toEqual([
    { id: "local", draining: 0 },
    { id: "second", draining: 0 },
  ])
  expect(f.db.query("SELECT * FROM placement_quotas").all()).toEqual([])
})

test("invalid inventory, duplicate credentials and budget freeze stop before SSH", async () => {
  const f = fixture()
  let called = false
  async function fail(): Promise<never> {
    called = true
    throw Error()
  }
  const [a, b] = f.entries
  for (const entries of [
    [a],
    [a, a],
    [a, { ...b, peer: a.peer }],
    [a, { ...b, id: "other" }],
    [a, { ...b, peer: { ...b.peer, identity: a.peer.identity } }],
    [a, { ...b, images: { ...b.images, worker: "latest" } }],
    [a, { ...b, images: { ...b.images, agent: b.images.screen } }],
    [a, { ...b, images: { ...b.images, extra: image("f") } }],
    [{ ...a, images: b.images }, b],
  ]) {
    save(f.inventory, entries)
    await expect(registerScalingNodes(f.register, fail)).rejects.toThrow()
  }
  f.update()
  writeFileSync(
    f.inventory,
    JSON.stringify(f.entries).replace("2200", "2199.99999999999999999999"),
  )
  await expect(registerScalingNodes(f.register, fail)).rejects.toThrow()
  f.update()
  const secondKey = readFileSync(b.peer.identity)
  writeFileSync(b.peer.identity, readFileSync(a.peer.identity))
  await expect(registerScalingNodes(f.register, fail)).rejects.toThrow()
  writeFileSync(b.peer.identity, secondKey)
  f.config.budgetMicros = 89000000
  f.update()
  await expect(registerScalingNodes(f.register, fail)).rejects.toThrow()
  expect(called).toBeFalse()
  expect(f.rows()).toEqual([])
})

test("reject stale, malformed, repeated machine or daemon, and failed responses", async () => {
  const f = fixture()
  let prior = ""
  await registerScalingNodes(f.check, async (opts, line) => {
    prior = line
    return reply(opts, line)
  })
  for (const alter of [
    (s: string) => `${s}more`,
    (s: string) => s.slice(0, -1),
    (s: string) => s.replace(/[ab]{64} /, `${"a".repeat(64)} `),
    (s: string) => s.replace(/[cd]{64}\n/, `${"c".repeat(64)}\n`),
    (s: string) => prior + s.slice(prior.length),
    () => {
      throw Error()
    },
  ]) {
    await expect(
      registerScalingNodes(f.register, async (opts, line) =>
        alter(await reply(opts, line)),
      ),
    ).rejects.toThrow()
    expect(f.rows()).toEqual([])
  }
})

test("withdrawal of any reviewed file during a later response cancels registration", async () => {
  const f = fixture()
  const { identity, knownHosts } = f.entries[0].peer
  for (const file of [f.plan, f.inventory, identity, knownHosts]) {
    await expect(
      registerScalingNodes(f.register, async (opts, line) => {
        if (opts.includes("2201")) {
          writeFileSync(`${file}.new`, readFileSync(file), { mode: 0o600 })
          renameSync(`${file}.new`, file)
        }
        return reply(opts, line)
      }),
    ).rejects.toThrow()
    expect(f.rows()).toEqual([])
  }
  chmodSync(identity, 0o644)
  await expect(registerScalingNodes(f.register, reply)).rejects.toThrow()
})

test("database replacement cannot redirect a pending registration", async () => {
  const f = fixture()
  await expect(
    registerScalingNodes(f.register, async (opts, line) => {
      if (opts.includes("2201")) {
        renameSync(f.path, `${f.path}.original`)
        writeFileSync(f.path, "new")
      }
      return reply(opts, line)
    }),
  ).rejects.toThrow()
  expect(readFileSync(f.path, "utf8")).toBe("new")
  expect(f.rows()).toEqual([])
})

test("grant digest binds all capacity, role pins, node and region independent of member order", () => {
  const f = fixture()
  const { id, images } = f.entries[0]
  const capacity = f.config.manual[0].capacity
  const grant = { id, images, region: f.config.region, capacity }
  const { digest } = nodeGrant(grant)
  expect(
    nodeGrant({
      ...grant,
      capacity: { ...capacity, kinds: [...capacity.kinds].reverse() },
    }).digest,
  ).toBe(digest)
  for (const change of [
    { id: "different" },
    { region: "west" },
    { capacity: { ...capacity, diskMiB: 500 } },
    { images: { ...images, worker: image("f") } },
  ])
    expect(nodeGrant({ ...grant, ...change }).digest).not.toBe(digest)
})

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "real SSH inspects all role pins and refuses two aliases of one Docker host",
  async () => {
    const f = fixture(homedir())
    const listeners: Awaited<ReturnType<typeof startListener>>[] = []
    const pin = (name: string) =>
      docker("image", "inspect", "--format", "{{.Id}}", name)
    const common = {
      agent: pin("open-bot-opencode:local"),
      screen: pin("open-bot-computer:local"),
      memory: pin("ghcr.io/volcengine/openviking:latest"),
      worker: process.env.TEST_WORKER_IMAGE ?? "",
    }
    const sandbox = pin("open-bot-sandbox:local")
    const script = join(import.meta.dir, "scaling-node.ts")
    try {
      for (const [index, entry] of f.entries.entries()) {
        const dir = join(f.root, entry.id)
        const path = join(dir, "grant.json")
        for (const value of [script, process.execPath, path])
          if (!/^\/[a-zA-Z0-9_./@-]+$/.test(value))
            throw Error("Invalid fixture path")
        forcedKeys(dir, `${process.execPath} --no-env-file ${script} ${path}`)
        const listener = await startListener(dir)
        listeners.push(listener)
        chmodSync(listener.peer.knownHosts, 0o600)
        entry.peer = listener.peer
        entry.images = index ? common : { ...common, sandbox }
        const { id, capacity } = f.config.manual[index]
        save(path, {
          id,
          capacity,
          region: f.config.region,
          images: entry.images,
        })
        save(f.plan, { ...f.config, manual: [f.config.manual[index]] })
        save(f.inventory, [entry])
        const [target] = manualTargets(f.plan, f.inventory, "telemetry").targets
        const request = `ob-memory-v1 ${target.grant.digest} ${"a".repeat(64)}`
        const report = await probe(target.options, request)
        expect(report.startsWith(`${request} `)).toBeTrue()
        expect(report.slice(request.length + 1)).toMatch(
          /^[a-f0-9]{64} [a-f0-9]{64} [0-9]+\n$/,
        )
        await expect(
          probe(target.options, `${request} extra`),
        ).rejects.toThrow()
        expect(await registerScalingNodes(f.check)).toEqual({
          checked: 1,
          registeredDraining: 0,
        })
      }
      f.update()
      await expect(registerScalingNodes(f.register)).rejects.toThrow()
      expect(f.rows()).toEqual([])
      f.config.manual.pop()
      f.entries.pop()
      f.config.manual[0].capacity.memoryMiB++
      f.update()
      await expect(registerScalingNodes(f.register)).rejects.toThrow()
      f.config.manual[0].capacity.memoryMiB--
      f.update()
      const proc = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "register-scaling-nodes.ts"),
          ...f.register,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      expect(await proc.exited).toBe(0)
      expect(await new Response(proc.stderr).text()).toBe("")
      expect(await new Response(proc.stdout).text()).toBe(
        '{"checked":1,"registeredDraining":1}\n',
      )
      expect(f.rows()).toEqual([{ id: "local", draining: 1 }])
      const grantPath = join(f.root, "local", "grant.json")
      const raw = readFileSync(grantPath, "utf8")
      for (const invalid of [
        raw.replace("8000", "7999.99999999999999999"),
        raw.replace(common.worker, image("f")),
      ]) {
        writeFileSync(grantPath, invalid)
        await expect(registerScalingNodes(f.check)).rejects.toThrow()
      }
    } finally {
      await Promise.all(listeners.map((l) => l.disconnect()))
    }
  },
  60000,
)
