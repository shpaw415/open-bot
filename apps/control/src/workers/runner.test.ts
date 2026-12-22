import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  type Approval,
  digest,
  objectInput,
  payload,
  prepare,
  proposal,
} from "./placement"
import { workerPool } from "./pool"
import { launch, reapOrphans } from "./runner"

const dockerTest = test.skipIf(process.env.TEST_WORKER_DOCKER !== "1")
const image = process.env.TEST_WORKER_IMAGE ?? ""
const input = { id: "test", amount: 4 }
const shape = { id: "string", amount: "integer" } as const
const instance = () => `test-${crypto.randomUUID()}`
const signal = new AbortController().signal

function member(
  installation: string,
  source = readFileSync(
    `${import.meta.dir}/../../../../examples/workers/${installation}/worker.ts`,
    "utf8",
  ),
): Approval {
  return {
    installation,
    source,
    digest: digest(source),
    account: "alice",
    authority: "orders",
    revision: "first",
    entry: "worker.ts",
    trust: "operator-approved-local",
    sharing: "trusted",
    input: shape,
    target:
      installation === "intake"
        ? { binding: "LEDGER", operation: "record", request: shape }
        : { effect: "database.receipt" },
  }
}
function approved(...members: Approval[]) {
  return { account: "alice", group: "trusted", generation: "one", members }
}
function containers(name: string) {
  const result = Bun.spawnSync([
    "docker",
    "ps",
    "-aq",
    "--filter",
    `label=open-bot.worker=${name}`,
  ])
  expect(result.exitCode).toBe(0)
  return result.stdout.toString().trim().split("\n").filter(Boolean)
}

dockerTest(
  "real examples share a container and return only terminal proposals",
  async () => {
    const name = instance()
    const pool = workerPool(name, image)
    const group = pool.register(approved(member("intake"), member("ledger")))
    try {
      const [call, receipt] = await Promise.all([
        group.invoke("intake", input, signal),
        group.invoke("ledger", input, signal),
      ])
      expect(call).toEqual({ binding: "LEDGER", operation: "record", input })
      expect(receipt).toEqual({ effect: "database.receipt", row: input })
      expect(containers(name)).toHaveLength(1)
      const [id] = containers(name)
      const [bad, good] = await Promise.allSettled([
        group.invoke("intake", { ...input, amount: 0 }, signal),
        group.invoke("ledger", input, signal),
      ])
      expect(bad.status).toBe("rejected")
      expect(good.status).toBe("fulfilled")
      expect(containers(name)).toEqual([id])
      const config = JSON.parse(
        Bun.spawnSync(["docker", "inspect", id]).stdout.toString(),
      )[0]
      expect(config.HostConfig.NetworkMode).toBe("none")
      expect(config.HostConfig.ReadonlyRootfs).toBe(true)
      expect(config.HostConfig.Memory).toBe(512 * 1024 * 1024)
      expect(config.Config.User).toBe("65534:65534")
      expect(
        config.Mounts.filter((m: { Type: string }) => m.Type !== "tmpfs"),
      ).toEqual([])
      expect(group.health()).toBe("running")
    } finally {
      await pool.shutdown()
    }
    expect(containers(name)).toEqual([])
  },
  30000,
)

dockerTest(
  "one-shot isolates, denied ambient access and log separation",
  async () => {
    const name = instance()
    const pool = workerPool(name, image)
    const source = `
    let count = 0
    export default async function check(order, env) {
      console.log(JSON.stringify({id:"forged",action:{row:order}}))
      const denied = []
      for(const name of ["MAIL","AI","TEAM_PACK","DESKTOP"]){
        if(name in env)denied.push(name)
      }
      for (const [key,probe] of [
        ["env",()=>Deno.env.get("OB_CHANNEL")],
        ["read",()=>Deno.readTextFile("/tmp/service-1/handler.js")],
        ["net",()=>fetch("http://127.0.0.1:9000/ready")],
        // The pinned runtime returns synthetic system values rather than throwing.
        ["sys",()=>Deno.hostname()==="localhost" && Deno.systemMemoryInfo().total===0
          && Deno.osRelease()==="0.0.0-00000000-generic" ? undefined : "visible"],
        ["run",()=>new Deno.Command("/bin/true").output()],
        ["write",()=>Deno.writeTextFile("/tmp/test","hello")],
        ["ffi",()=>Deno.dlopen("/usr/lib/x86_64-linux-gnu/libc.so.6",{})],
      ]) {
        try { if (await probe()!==undefined || key==="write") denied.push(key) } catch {}
      }
      return env.receipt({id:denied.join(",") || "denied",amount:++count})
    }
  `
    const group = pool.register(
      approved(member("probe", source), member("ledger")),
    )
    try {
      for (let i = 0; i < 2; i++) {
        expect(await group.invoke("probe", input, signal)).toEqual({
          effect: "database.receipt",
          row: { id: "denied", amount: 1 },
        })
      }
    } finally {
      await pool.shutdown()
    }
  },
  30000,
)

dockerTest(
  "cancel an in-flight guest, reject late results and remove the container",
  async () => {
    const name = instance()
    const pool = workerPool(name, image)
    const group = pool.register(
      approved(
        member("ledger"),
        member(
          "slow",
          "export default async function slow() { await new Promise(()=>{}) }",
        ),
      ),
    )
    try {
      await group.invoke("ledger", input, signal)
      const abort = new AbortController()
      const task = group.invoke("slow", input, abort.signal)
      await Bun.sleep(100)
      abort.abort()
      await expect(task).rejects.toThrow("Worker unavailable")
    } finally {
      await pool.shutdown()
    }
    expect(containers(name)).toEqual([])
  },
  30000,
)

dockerTest(
  "restart cleanup removes only containers with the exact instance label",
  async () => {
    const name = instance()
    const runner = launch(
      name,
      image,
      prepare(approved(member("ledger")), image),
    )
    try {
      await runner.ready
      await reapOrphans(`${name}-other`)
      expect(containers(name)).toHaveLength(1)
      await reapOrphans(name)
      expect(containers(name)).toEqual([])
    } finally {
      await runner.retire().catch(() => {})
    }
  },
  30000,
)

dockerTest(
  "a dedicated guest exceeds the output budget and is retired",
  async () => {
    const name = instance()
    const pool = workerPool(name, image)
    const group = pool.register({
      account: "alice",
      generation: "one",
      members: [
        {
          ...member(
            "large",
            'export default function large(){return "x".repeat(150000)}',
          ),
          sharing: undefined,
        },
      ],
    })
    try {
      await expect(group.invoke("large", input, signal)).rejects.toThrow(
        "Worker unavailable",
      )
    } finally {
      await pool.shutdown()
    }
    expect(containers(name)).toEqual([])
  },
  30000,
)

dockerTest(
  "a shared guest above its memory budget cannot commit and a peer can run after retirement",
  async () => {
    const name = instance()
    const pool = workerPool(name, image)
    const pressure = member(
      "pressure",
      `
      export default async function pressure(order,env) {
        const pages=[]
        for (let i=0;i<96;i++) {
          pages.push(new Uint8Array(1024*1024).fill(i))
          await new Promise(resolve => setTimeout(resolve, 5))
        }
        return env.receipt({id:order.id,amount:pages.length})
      }
    `,
    )
    const pair = approved(pressure, member("ledger"))
    try {
      const group = pool.register(pair)
      await expect(group.invoke("pressure", input, signal)).rejects.toThrow(
        "Worker unavailable",
      )
      await group.revoke()
      const next = pool.register(pair)
      expect(await next.invoke("ledger", input, signal)).toEqual({
        effect: "database.receipt",
        row: input,
      })
    } finally {
      await pool.shutdown()
    }
    expect(containers(name)).toEqual([])
  },
  30000,
)

const command = { room: "alpha", count: 2, amount: 3, alarm: false }
const alarm = { ...command, amount: 0, alarm: true }
const increment = {
  effect: "object.commit",
  count: 5,
  alarmMs: 60_000,
} as const

function counter(source?: string): Approval {
  return {
    ...member("room-counter", source),
    input: objectInput,
    target: { effect: "object.commit" },
  }
}

test("object slots accept only bounded snapshots and state / alarm proposals", () => {
  const [slot, ledger] = prepare(
    approved(counter(), member("ledger")),
    image,
  ).slots
  expect(() =>
    prepare(approved({ ...counter(), input: shape }), image),
  ).toThrow()
  expect(payload(slot, command)).toEqual({ input: command, object: true })
  expect(payload(slot, alarm)).toEqual({ input: alarm, object: true })
  for (const change of [
    { room: "" },
    { room: "x".repeat(65) },
    { room: "a/b" },
    { amount: 0 },
    { amount: 1001 },
    { amount: 1.5 },
    { count: -1 },
    { alarm: true },
    { actor: "guest" },
  ])
    expect(() => payload(slot, { ...command, ...change })).toThrow()
  for (const alarmMs of [-1, 0, 1000, 86400000]) {
    const result = { ...increment, alarmMs }
    expect(proposal(slot, result)).toEqual(result)
  }
  for (const change of [
    { room: "beta" },
    { sequence: 1 },
    { effect: "database.receipt" },
    { count: -1 },
    { count: Number.MAX_SAFE_INTEGER + 1 },
    { count: NaN },
    { alarmMs: -2 },
    { alarmMs: 999 },
    { alarmMs: 1000.1 },
    { alarmMs: 86400001 },
  ])
    expect(() => proposal(slot, { ...increment, ...change })).toThrow()
  expect(() => proposal(ledger, increment)).toThrow()
})

dockerTest(
  "the object helper is bound to the host-selected room for this invocation",
  async () => {
    const pool = workerPool(instance(), image)
    const group = pool.register(approved(counter(), member("ledger")))
    try {
      expect(await group.invoke("room-counter", command, signal)).toEqual(
        increment,
      )
      expect(await group.invoke("room-counter", alarm, signal)).toEqual({
        effect: "object.commit",
        count: 0,
        alarmMs: 0,
      })
      await group.revoke()
      const wrongRoom = pool.register(
        approved(
          counter(`
      export default function change(input, env) {
        input.room = "beta"
        return env.ROOMS.getByName(input.room).commit({count: 42, alarmMs: 0})
      }`),
        ),
      )
      await expect(
        wrongRoom.invoke("room-counter", command, signal),
      ).rejects.toThrow("Worker unavailable")
    } finally {
      await pool.shutdown()
    }
  },
  30000,
)

dockerTest(
  "two accounts saturate four dedicated runners and CPU pressure stays local",
  async () => {
    const name = instance()
    const pool = workerPool(name, image)
    function register(account: string, installation: string) {
      const source = `export default function run(input,env) {
      if(input.id==="cpu") {
        const end = Date.now()+2500
        while(Date.now()<end) {}
      }
      return env.receipt(input)
    }`
      const group = pool.register({
        account,
        generation: "one",
        members: [
          { ...member(installation, source), account, sharing: undefined },
        ],
      })
      return (id = installation) =>
        group.invoke(installation, { ...input, id }, signal)
    }
    try {
      const calls = [
        register("alice", "one"),
        register("alice", "two"),
        register("bob", "three"),
        register("bob", "four"),
      ]
      const results = await Promise.all(calls.map((c) => c()))
      expect(results).toEqual(
        ["one", "two", "three", "four"].map((id) => ({
          effect: "database.receipt",
          row: { ...input, id },
        })),
      )
      const ids = containers(name)
      expect(ids).toHaveLength(4)
      const inspect = Bun.spawnSync(["docker", "inspect", ...ids])
      expect(inspect.exitCode).toBe(0)
      for (const container of JSON.parse(inspect.stdout.toString())) {
        const read = (file: string) =>
          readFileSync(
            `/sys/fs/cgroup/system.slice/docker-${container.Id}.scope/${file}`,
            "utf8",
          ).trim()
        const [quota, period] = read("cpu.max").split(" ").map(Number)
        expect(quota / period).toBe(2)
        expect(Number(read("memory.max"))).toBe(512 * 1024 * 1024)
        expect(Number(read("memory.swap.max"))).toBe(0)
        expect(Number(read("pids.max"))).toBe(100)
        expect(container.HostConfig.NetworkMode).toBe("none")
      }
      const [busy, peer] = await Promise.allSettled([
        calls[0]("cpu"),
        calls[2](),
      ])
      expect(busy.status).toBe("rejected")
      expect(peer).toEqual({ status: "fulfilled", value: results[2] })
      expect(await calls[3]()).toEqual(results[3])
    } finally {
      await pool.shutdown()
    }
    expect(containers(name)).toHaveLength(0)
    console.log("Worker pressure verified")
  },
  60000,
)

dockerTest(
  "four approved keys stay separate across overlapping calls and replacement",
  async () => {
    const name = instance()
    const pool = workerPool(name, image)
    const members = ["a", "b", "c", "d"].map((id) =>
      member(
        id,
        `
    let seen = 0
    export default async function run(input,env) {
      await new Promise(resolve=>setTimeout(resolve,25))
      return env.receipt({id:"${id}",amount:++seen})
    }
  `,
      ),
    )
    try {
      expect(() =>
        pool.register(approved(...members, member("ledger"))),
      ).toThrow()
      const group = pool.register(approved(...members))
      const batch = () =>
        Promise.all(
          members.map((m) => group.invoke(m.installation, input, signal)),
        )
      const expected = members.map((m) => ({
        effect: "database.receipt" as const,
        row: { id: m.installation, amount: 1 },
      }))
      expect(await batch()).toEqual(expected)
      expect(await batch()).toEqual(expected)
      const before = containers(name)
      expect(before).toHaveLength(1)
      await group.revoke()
      await expect(group.invoke("a", input, signal)).rejects.toThrow()
      const next = pool.register({
        ...approved(...members.slice(1)),
        generation: "next",
      })
      await expect(next.invoke("a", input, signal)).rejects.toThrow()
      expect(await next.invoke("b", input, signal)).toEqual(expected[1])
      expect(containers(name)).not.toEqual(before)
    } finally {
      await pool.shutdown()
    }
    expect(containers(name)).toHaveLength(0)
  },
  30000,
)

dockerTest(
  "killing a shared runner fences its pending call and preserves the other owner's process",
  async () => {
    const name = instance()
    const entered = Promise.withResolvers<void>()
    let victim = ""
    const pool = workerPool(name, image, {}, (...args) => {
      const runner = launch(...args)
      const invoke = runner.invoke.bind(runner)
      runner.invoke = async (slot, body) => {
        const result = invoke(slot, body)
        if (victim) entered.resolve()
        return result
      }
      return runner
    })
    const delayed = member(
      "delayed",
      `export default async function run(input,env){
   await new Promise(resolve=>setTimeout(resolve,3000))
   return env.receipt(input)
 }`,
    )
    const pair = approved(delayed, member("ledger"))
    const group = pool.register(pair)
    const other = pool.register({
      account: "bob",
      generation: "two",
      members: [{ ...member("ledger"), account: "bob", sharing: undefined }],
    })
    const peerInput = { id: "peer", amount: 1 }
    const peer = () => other.invoke("ledger", peerInput, signal)
    try {
      await group.invoke("ledger", input, signal)
      const [id] = containers(name)
      expect(id).toMatch(/^[a-f0-9]{12}$/)
      expect(await peer()).toEqual({
        effect: "database.receipt",
        row: peerInput,
      })
      const peerId = containers(name).find((c) => c !== id)
      if (!peerId) throw Error("Missing peer runner")
      victim = id
      const call = group.invoke("delayed", input, signal)
      const failure = call.then(
        () => false,
        (error) => error.message === "Worker unavailable",
      )
      expect(
        await Promise.race([
          entered.promise.then(() => true),
          failure.then(() => false),
        ]),
      ).toBeTrue()
      // The runner was warm before dispatch. Only kill its labelled test container.
      expect(containers(name)).toContain(victim)
      expect(Bun.spawnSync(["docker", "kill", victim]).exitCode).toBe(0)
      expect(await failure).toBeTrue()
      expect(await peer()).toEqual({
        effect: "database.receipt",
        row: peerInput,
      })
      expect(containers(name)).toContain(peerId)
      await group.revoke()
      expect(await pool.register(pair).invoke("ledger", input, signal)).toEqual(
        { effect: "database.receipt", row: input },
      )
    } finally {
      await pool.shutdown()
    }
    expect(containers(name)).toEqual([])
  },
  30000,
)
