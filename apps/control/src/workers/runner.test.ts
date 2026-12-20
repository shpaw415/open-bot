import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { type Approval, digest, prepare } from "./placement"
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
