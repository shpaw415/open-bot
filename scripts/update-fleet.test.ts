import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { desktopPlacement } from "../apps/control/src/desktop-placement"
import { sshOptions } from "../apps/control/src/nodes/ssh"
import {
  docker,
  forcedKeys,
  run,
  startListener,
} from "../apps/control/src/nodes/ssh-test-support"
import { openDatabase } from "../packages/db/src"
import { placementStore } from "../packages/db/src/placement"
import { scalingJournal } from "../packages/db/src/scaling"
import { probe } from "./register-scaling-nodes"
import { retainImage, rollNode, rolloutPair } from "./roll-scaling-node"
import { nodeGrant } from "./scaling-node"
import { previewScalingPlan } from "./scaling-plan"
import { updateFleet } from "./update-fleet"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})
const save = (path: string, value: unknown) =>
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
const load = (path: string) => JSON.parse(readFileSync(path, "utf8"))
const image = (c: string) => `sha256:${c.repeat(64)}`
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ob-roll-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const plan = join(root, "plan"),
    inventory = join(root, "inventory"),
    path = join(root, "db.sqlite")
  openDatabase(path).close()
  const db = new Database(path)
  cleanup.push(() => db.close())
  const store = placementStore(db)
  const config = load(join(import.meta.dir, "../deploy/scaling.example.json"))
  const images = { agent: image("a"), screen: image("b"), memory: image("c") }
  const candidate = { ...images, agent: image("d") }
  const entries = ["local", "second"].map((id, i) => {
    const dir = join(root, id)
    mkdirSync(dir)
    const capacity = {
      kinds: ["desktop"],
      cpuMillis: 4000,
      memoryMiB: 8192,
      diskMiB: 1024,
      volumeSlots: 3,
    }
    config.manual[i].capacity = capacity
    const peer = {
      address: "127.0.0.1",
      port: 2200 + i,
      user: "pilot",
      knownHosts: join(dir, "hosts"),
      identity: join(dir, "key"),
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
    save(peer.knownHosts, id)
    const base = { id, region: config.region, capacity }
    save(join(dir, "active.json"), { ...base, images })
    save(join(dir, "previous.json"), { ...base, images })
    save(join(dir, "candidate.json"), { ...base, images: candidate })
    return { id, peer, images, candidate }
  })
  save(plan, config)
  save(inventory, entries)
  for (const node of previewScalingPlan(JSON.stringify(config)).manual)
    store.register(node)
  store.quota("desktop", 10, 2)
  const drained = () =>
    scalingJournal(db)
      .manual()
      .filter((n) => n.draining)
      .map((n) => n.id)
  const held = () =>
    store.reserve(
      desktopPlacement(
        { userId: "alice", cpuCores: null, memoryMb: null },
        {
          region: config.region,
          home: "home",
          usrLocal: "usr",
          personalMemory: "memory",
          pinnedNode: null,
          diskMiB: 512,
        },
        "wake",
      ),
      ["local"],
    )
  const ops: string[] = []
  const pins = new Set<string>()
  const hooks = {
    before: (_id: string, _op: string) => {},
    after: (_id: string, _op: string) => {},
    inspect: (_id: string, _file: string) => {},
    alias: false,
  }
  async function exchange(options: string[], line: string) {
    const i = options.includes("2200") ? 0 : 1
    const id = entries[i].id
    const op = line.split(" ")[1]
    ops.push(`${op} ${id}`)
    if (op === "next" || op === "rollback") expect(drained()).toEqual([id])
    hooks.before(id, op)
    const reply = await rollNode(
      join(root, id),
      line,
      async (file, req) => {
        hooks.inspect(id, file)
        const second = i && !hooks.alias
        return [
          req,
          (second ? "b" : "a").repeat(64),
          (second ? "d" : "c").repeat(64),
        ].join(" ")
      },
      (id) => {
        pins.add(id)
      },
    )
    hooks.after(id, op)
    return `${reply}\n`
  }
  const args = (op: string) => [op, plan, inventory, path]
  const update = (op: string) => updateFleet(args(op), exchange)
  const active = (id: string) => load(join(root, id, "active.json")).images
  return {
    update,
    args,
    exchange,
    drained,
    hooks,
    active,
    ops,
    pins,
    candidate,
    images,
    held,
    store,
    db,
    inventory,
    entries,
  }
}

test("stage both sets, switch one idle host per call, then roll back in reverse order", async () => {
  const f = fixture()
  expect(await f.update("stage")).toEqual({
    checked: 2,
    changed: 0,
    remaining: 2,
  })
  expect(f.pins).toEqual(
    new Set([image("a"), image("b"), image("c"), image("d")]),
  )
  expect(f.active("local")).toEqual(f.images)
  expect(await f.update("next")).toMatchObject({ node: "local", remaining: 1 })
  expect(f.active("local")).toEqual(f.candidate)
  expect(f.active("second")).toEqual(f.images)
  expect(f.drained()).toEqual([])
  expect(await f.update("next")).toMatchObject({ node: "second", remaining: 0 })
  expect((await f.update("next")).changed).toBe(0)
  f.hooks.inspect = (_, path) => {
    if (path.endsWith("candidate.json")) throw Error("broken image")
  }
  expect(await f.update("rollback")).toMatchObject({
    node: "second",
    remaining: 1,
  })
  expect(await f.update("rollback")).toMatchObject({
    node: "local",
    remaining: 0,
  })
  expect(f.active("local")).toEqual(f.images)
  expect(f.drained()).toEqual([])
})

test("ineligible fleet, existing drains, live cloud operation and active or stopped owners block updates", async () => {
  const f = fixture()
  await expect(f.update("bad")).rejects.toThrow()
  f.store.drain("second", true)
  await expect(f.update("next")).rejects.toThrow()
  expect(f.ops).toEqual([])
  f.store.drain("second", false)
  f.held()
  await expect(f.update("next")).rejects.toThrow()
  f.store.stop("local", "wake")
  f.store.stopped("local", "wake")
  await expect(f.update("next")).rejects.toThrow()
  f.store.reserveMove(
    {
      node: "local",
      generation: "move",
      source: "wake",
      revision: 0,
      owner: "alice",
      destination: "second",
      home: "home",
      usrLocal: "usr",
      personalMemory: "memory",
    },
    ["second"],
  )
  save(f.inventory, [...f.entries].reverse())
  await expect(f.update("next")).rejects.toThrow()
  expect(f.drained()).toEqual([])
  expect(f.ops).not.toContain("next second")
  const g = fixture()
  scalingJournal(g.db).next(null, { phase: "starting", policy: "a".repeat(64) })
  await expect(g.update("next")).rejects.toThrow()
  expect(g.ops).toEqual([])
})

test("alias, changed credentials and a failed candidate anywhere stop before drain", async () => {
  const f = fixture()
  f.hooks.alias = true
  await expect(f.update("next")).rejects.toThrow()
  f.hooks.alias = false
  f.hooks.inspect = (id, file) => {
    if (id === "second" && file.endsWith("candidate.json")) throw Error()
  }
  await expect(f.update("next")).rejects.toThrow()
  f.hooks.inspect = () => {}
  f.hooks.after = () => save(f.inventory, f.entries)
  await expect(f.update("next")).rejects.toThrow()
  expect(f.drained()).toEqual([])
  expect(f.active("local")).toEqual(f.images)
  expect(f.ops).not.toContain("next local")
})

test("lost acknowledgements, failed final inspection and revoked approval keep the node drained across retries", async () => {
  for (const mode of ["lost", "probe", "revoke", "identity"]) {
    const f = fixture()
    f.hooks.before = (_, op) => {
      if (op === "next" && mode === "identity") f.hooks.alias = true
    }
    if (mode === "identity") save(f.inventory, [...f.entries].reverse())
    f.hooks.after = (_, op) => {
      if (op !== "next") return
      if (mode === "lost") throw Error()
      if (mode === "revoke") save(f.inventory, f.entries)
    }
    f.hooks.inspect = (_, file) => {
      if (mode === "probe" && file.endsWith("active.json")) throw Error()
    }
    await expect(f.update("next")).rejects.toThrow()
    expect(f.drained()).toEqual([mode === "identity" ? "second" : "local"])
    expect(f.active("local")).toEqual(
      mode === "identity" ? f.images : f.candidate,
    )
    const count = f.ops.length
    await expect(f.update("next")).rejects.toThrow()
    expect(f.ops).toHaveLength(count)
  }
})

test("concurrent controllers cannot dispatch a second activation", async () => {
  const f = fixture()
  let competing: Promise<unknown> | undefined
  f.hooks.before = () => {
    competing ??= expect(f.update("next")).rejects.toThrow()
  }
  await f.update("next")
  await competing
  expect(f.ops.filter((op) => op.startsWith("next"))).toEqual(["next local"])
})

test("refuse cross-role pins and never overwrite a conflicting retention tag", async () => {
  const f = fixture()
  f.entries[0].candidate = {
    agent: image("b"),
    screen: image("a"),
    memory: image("c"),
  }
  save(f.inventory, f.entries)
  await expect(f.update("stage")).rejects.toThrow()
  expect(f.ops).toEqual([])
  const calls: string[][] = []
  expect(() =>
    retainImage(image("a"), (...args) => {
      calls.push(args)
      return image("b")
    }),
  ).toThrow()
  expect(calls).toHaveLength(1)
})

test("a budget freeze blocks forward rollout but preserves verified rollback", async () => {
  const f = fixture()
  await f.update("next")
  const plan = f.args("next")[1]
  save(plan, { ...load(plan), budgetMicros: 89000000 })
  await expect(f.update("next")).rejects.toThrow()
  expect(await f.update("rollback")).toMatchObject({
    node: "local",
    remaining: 0,
  })
  expect(f.active("local")).toEqual(f.images)
})

test("an image cannot change roles across nodes in either release", async () => {
  const f = fixture()
  // A distinct local pair on the second host still conflicts with the first.
  f.entries[1].images = {
    agent: image("e"),
    screen: image("f"),
    memory: image("c"),
  }
  f.entries[1].candidate = {
    agent: image("e"),
    screen: image("d"),
    memory: image("c"),
  }
  save(f.inventory, f.entries)
  await expect(f.update("stage")).rejects.toThrow()
  await expect(f.update("rollback")).rejects.toThrow()
  expect(f.ops).toEqual([])
})

test("the update entry point rejects malformed fleet arguments without running Compose", () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "update.ts"),
      "--fleet",
      "next",
      "--force",
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  expect(result.exitCode).toBe(1)
  expect(result.stdout.toString()).toBe("")
  expect(result.stderr.toString()).not.toContain("--force")
})

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "real SSH stages and keeps two local Docker images through activation and rollback",
  async () => {
    const dir = mkdtempSync(join(homedir(), ".ob-roll-"))
    const tags: string[] = []
    let listener: Awaited<ReturnType<typeof startListener>> | undefined
    try {
      const script = join(import.meta.dir, "roll-scaling-node.ts")
      for (const path of [process.execPath, script, dir])
        if (!/^\/[A-Za-z0-9_./@-]+$/.test(path))
          throw Error("Invalid fixture path")
      forcedKeys(dir, `${process.execPath} --no-env-file ${script} ${dir}`)
      listener = await startListener(dir)
      chmodSync(listener.peer.knownHosts, 0o600)
      const opts = sshOptions(listener.peer)
      function create(name: string) {
        const tag = `ob-roll-fixture:${crypto.randomUUID()}`
        const archive = join(dir, `${name}.tar`)
        writeFileSync(join(dir, "marker"), tag)
        run("/usr/bin/tar", "-cf", archive, "-C", dir, "marker")
        docker("image", "import", archive, tag)
        tags.push(tag)
        const id = docker("image", "inspect", "--format", "{{.Id}}", tag)
        const retained = `open-bot-rollout:sha256-${id.slice(7)}`
        expect(docker("image", "ls", "-q", retained)).toBe("")
        tags.push(retained)
        const value = {
          id: "local",
          region: "test",
          capacity: {
            cpuMillis: 1000,
            memoryMiB: 1024,
            diskMiB: 1,
            volumeSlots: 1,
            kinds: ["sandbox"],
          },
          images: { sandbox: id },
        }
        save(join(dir, `${name}.json`), value)
        if (name === "previous") save(join(dir, "active.json"), value)
        return nodeGrant(value)
      }
      const previous = create("previous"),
        candidate = create("candidate")
      const pair = rolloutPair(previous, candidate)
      for (const [op, from, to] of [
        ["next", "previous", "candidate"],
        ["rollback", "candidate", "previous"],
      ]) {
        const nonce = crypto.randomUUID().replaceAll("-", "").repeat(2)
        const request = [
          "ob-roll-v1",
          op === "next" ? "stage" : "fallback",
          pair,
          nonce,
        ].join(" ")
        const reply = await probe(opts, request)
        const prefix = `${request} ${from} `
        expect(reply.startsWith(prefix)).toBeTrue()
        const fingerprint = reply.slice(prefix.length).trim()
        const activate = ["ob-roll-v1", op, pair, nonce].join(" ")
        expect(await probe(opts, `${activate} ${fingerprint}`)).toBe(
          `${activate} ${to} ${fingerprint}\n`,
        )
        expect(load(join(dir, "active.json"))).toEqual(
          load(join(dir, `${to}.json`)),
        )
        await expect(
          probe(opts, `${activate} ${fingerprint}`),
        ).rejects.toThrow()
      }
      for (const tag of [tags[1], tags[3]])
        expect(docker("image", "inspect", "--format", "{{.Id}}", tag)).toBe(
          `sha256:${tag.split("sha256-")[1]}`,
        )
      await expect(probe(opts, "not-an-update")).rejects.toThrow()
    } finally {
      await listener?.disconnect()
      for (const tag of tags.reverse())
        if (docker("image", "ls", "-q", tag)) docker("image", "rm", tag)
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
