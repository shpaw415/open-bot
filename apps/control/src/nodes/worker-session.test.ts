import { expect, test } from "bun:test"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { digest } from "../workers/placement"
import { controlResources } from "../workers/resources"
import { account } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { docker, forcedKeys, startListener } from "./ssh-test-support"
import {
  decodeWorkerFrame,
  encodeWorkerFrame,
  reserveWorkerCall,
  type WorkerCall,
  workerDigest,
} from "./worker-grant"
import { runWorkerCall } from "./worker-session"

const image = process.env.TEST_WORKER_IMAGE ?? `sha256:${"a".repeat(64)}`
const peer = {
  address: "127.0.0.1",
  port: 2222,
  user: "test",
  identity: "/keys/test",
  knownHosts: "/keys/hosts",
}
function setup(installation = "ledger") {
  const state = fixture()
  const owner = crypto.randomUUID()
  account(state.db, owner)
  const source = readFileSync(
    join(
      import.meta.dir,
      `../../../../examples/workers/${installation}/worker.ts`,
    ),
    "utf8",
  )
  const shape = { id: "string", amount: "integer" } as const
  const input = { id: "synthetic-test-order", amount: 4 }
  const call: WorkerCall = {
    placement: {
      account: owner,
      generation: "deployment-v1",
      members: [
        {
          account: owner,
          installation,
          source,
          digest: digest(source),
          authority: "orders",
          revision: "reviewed-revision",
          entry: "worker.ts",
          trust: "operator-approved-local",
          input: shape,
          target:
            installation === "ledger"
              ? { effect: "database.receipt" }
              : { binding: "LEDGER", operation: "record", request: shape },
        },
      ],
    },
    input,
    image,
    audience: "orders",
  }
  const target = {
    peer,
    node: "node",
    region: "east",
    diskMiB: 128,
    expiresAt: Date.now() + 90000,
  }
  return { ...state, owner, input, call, target }
}

test("one bounded plugin slot reserves its assigned node without a desktop, source or input", () => {
  const { db, store, call, owner, target, close } = setup()
  try {
    const grant = reserveWorkerCall(db, call, target)
    expect(grant.assignment).toMatchObject({
      node: "node",
      kind: "worker",
      owner,
      volumes: [],
      cpuMillis: 2000,
      memoryMiB: 512,
    })
    expect(JSON.stringify(grant)).not.toContain("synthetic-test-order")
    expect(JSON.stringify(grant)).not.toContain("env.receipt")
    expect(() => reserveWorkerCall(db, call, target)).toThrow()
    expect(store.active().filter((row) => row.kind === "worker")).toHaveLength(
      1,
    )
    expect(db.desktop(owner)).toBeFalsy()
  } finally {
    close()
  }
})

test("site, shared, room and unapproved requests cannot reserve a runner", () => {
  const { db, store, call, target, close } = setup()
  try {
    const p = call.placement
    for (const change of [
      { placement: { ...p, siteOnly: true as const } },
      { placement: { ...p, group: "shared" } },
      {
        placement: {
          ...p,
          members: [
            { ...p.members[0], target: { effect: "object.commit" as const } },
          ],
        },
      },
      { audience: "" },
      { image: "mutable" },
      { input: { id: "no-amount" } },
    ])
      expect(() =>
        reserveWorkerCall(db, { ...call, ...change }, target),
      ).toThrow()
    expect(() =>
      reserveWorkerCall(db, call, { ...target, expiresAt: Date.now() - 1 }),
    ).toThrow()
    expect(store.active().some((row) => row.kind === "worker")).toBe(false)
  } finally {
    close()
  }
})

test("review binds exact owner, source, revision, audience, input, assignment, destination and image before SSH", async () => {
  const { db, store, call, target, close } = setup()
  try {
    const grant = reserveWorkerCall(db, call, target)
    const approval = { peer, digest: workerDigest(grant), current: () => true }
    const signal = AbortSignal.timeout(5000)
    const p = call.placement
    const m = p.members[0]
    const source = `${m.source}\n`
    for (const change of [
      { placement: { ...p, account: "other" } },
      { placement: { ...p, generation: "other" } },
      { placement: { ...p, members: [{ ...m, revision: "other" }] } },
      {
        placement: {
          ...p,
          members: [{ ...m, source, digest: digest(source) }],
        },
      },
      { input: { id: "changed", amount: 1 } },
      { audience: "other" },
      { image: `sha256:${"c".repeat(64)}` },
    ])
      await expect(
        runWorkerCall(db, { ...call, ...change }, grant, approval, signal),
      ).rejects.toThrow()
    for (const stale of [
      { peer: { ...peer, port: 2223 } },
      { digest: "wrong" },
      { current: () => false },
    ])
      await expect(
        runWorkerCall(db, call, grant, { ...approval, ...stale }, signal),
      ).rejects.toThrow()
    await expect(
      runWorkerCall(db, call, grant, approval, AbortSignal.abort()),
    ).rejects.toThrow()
    const cancel = new AbortController()
    await expect(
      runWorkerCall(
        db,
        call,
        grant,
        {
          ...approval,
          current: () => {
            cancel.abort()
            return true
          },
        },
        cancel.signal,
      ),
    ).rejects.toThrow()
    expect(store.activeByGeneration(grant.assignment.generation)).toEqual(
      grant.assignment,
    )
  } finally {
    close()
  }
})

test("frames reject ambiguous JSON, invalid encoding and oversize values", () => {
  expect(decodeWorkerFrame(encodeWorkerFrame({ value: "🌍" }))).toEqual({
    value: "🌍",
  })
  for (const input of [Infinity, NaN, { a: undefined }, "x".repeat(8192)])
    expect(() => encodeWorkerFrame(input)).toThrow()
  for (const data of [
    "e30",
    "e30=\n",
    Buffer.from('{"a":1,"a":2}').toString("base64"),
  ])
    expect(() => decodeWorkerFrame(data)).toThrow()
})

const sshTest = test.skipIf(
  process.env.TEST_NODE_DOCKER !== "1" ||
    process.env.TEST_WORKER_DOCKER !== "1",
)
for (const scenario of [
  "receipt",
  "binding",
  "withdraw",
  "late-withdraw",
  "failure",
] as const)
  sshTest(
    `assigned Worker through real Docker and SSH: ${scenario}`,
    async () => {
      const { db, store, call, target, owner, input, close } = setup(
        scenario === "binding" ? "intake" : "ledger",
      )
      const dir = mkdtempSync(join(homedir(), ".ob-worker-node-"))
      let listener: Awaited<ReturnType<typeof startListener>> | undefined
      try {
        const script = join(import.meta.dir, "supervise-worker.ts")
        for (const path of [dir, script, process.execPath])
          if (!/^\/[A-Za-z0-9./@_-]+$/.test(path))
            throw Error("Unsupported test path")
        forcedKeys(dir, `${process.execPath} --no-env-file ${script} ${dir}`)
        listener = await startListener(dir)
        if (scenario === "failure") input.amount = 0
        const grant = reserveWorkerCall(db, call, {
          ...target,
          peer: listener.peer,
        })
        const hash = workerDigest(grant)
        writeFileSync(join(dir, "worker.json"), JSON.stringify(grant), {
          mode: 0o600,
        })
        writeFileSync(join(dir, "worker.lock"), hash, { mode: 0o600 })
        const { generation } = grant.assignment
        let charged = false
        let submitted = false
        const current = () => {
          if (store.activeByGeneration(generation)?.observed === "running") {
            charged ||= controlResources.usage(owner).reservations === 1
            if (scenario === "withdraw") return false
            if (scenario === "late-withdraw" && submitted) return false
            submitted = true
          }
          return true
        }
        const targetPeer = listener.peer
        const send = () =>
          runWorkerCall(
            db,
            call,
            grant,
            { peer: targetPeer, digest: hash, current },
            AbortSignal.timeout(15000),
          )
        if (scenario === "receipt") {
          const calls = await Promise.allSettled([send(), send()])
          expect(calls.filter((r) => r.status === "fulfilled")).toEqual([
            {
              status: "fulfilled",
              value: { effect: "database.receipt", row: input },
            },
          ])
        } else if (scenario === "binding")
          expect(await send()).toEqual({
            binding: "LEDGER",
            operation: "record",
            input,
          })
        else await expect(send()).rejects.toThrow()
        expect(charged).toBe(true)
        expect(store.activeByGeneration(generation)).toMatchObject({
          desired: "stopped",
          observed: "stopped",
        })
        expect(controlResources.usage(owner).reservations).toBe(0)
        expect(
          docker(
            "ps",
            "-aq",
            "--filter",
            `label=open-bot.worker=node-${generation}`,
          ),
        ).toBe("")
        expect(readFileSync(join(dir, "worker.lock"), "utf8")).toBe(`${hash}X`)
        expect(db.desktop(owner)).toBeFalsy()
        await expect(send()).rejects.toThrow()
      } finally {
        await listener?.disconnect()
        rmSync(dir, { recursive: true, force: true })
        close()
      }
    },
    40000,
  )

// This case intentionally leaves a failed removal charged. Run it outside
// the other pool tests so its reservation dies only with the controller.
sshTest(
  "interrupted SSH holds capacity and the occurrence without delaying caller abort",
  async () => {
    if (process.env.OB_WORKER_LOSS_CHILD !== "1") {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "test",
          "--timeout",
          "15000",
          import.meta.path,
          "-t",
          "interrupted SSH holds capacity",
        ],
        {
          env: { ...process.env, OB_WORKER_LOSS_CHILD: "1" },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 18000,
        },
      )
      const output = await new Response(child.stderr).text()
      expect(await child.exited).toBe(0)
      expect(output).toContain("1 pass")
      return
    }
    for (const mode of [
      "abort",
      "expire",
      "during-approval",
      "slow-approval",
    ]) {
      const { db, store, owner, call, target, close } = setup()
      const dir = mkdtempSync(join(homedir(), ".ob-worker-loss-"))
      let listener: Awaited<ReturnType<typeof startListener>> | undefined
      try {
        if (!/^\/[a-zA-Z0-9_./-]+$/.test(dir)) throw Error("Invalid test path")
        const marker = join(dir, "sent")
        forcedKeys(
          dir,
          `echo start ${crypto.randomUUID()}; read verdict nonce rest && echo $verdict >${marker}; exec /bin/cat >/dev/null`,
        )
        listener = await startListener(dir)
        const peer = listener.peer
        const grant = reserveWorkerCall(db, call, {
          ...target,
          peer,
          expiresAt:
            Date.now() +
            (mode === "expire" || mode === "slow-approval" ? 1700 : 60000),
        })
        const cancel = new AbortController()
        const latest = () =>
          store.activeByGeneration(grant.assignment.generation)
        let delayed = false
        const current = () => {
          if (mode === "slow-approval" && latest()?.observed === "partial") {
            delayed = true
            Bun.sleepSync(Math.max(0, grant.expiresAt - Date.now() + 50))
          }
          if (mode === "during-approval" && latest()?.observed === "partial")
            cancel.abort()
          return true
        }
        const send = () =>
          runWorkerCall(
            db,
            call,
            grant,
            { peer, current, digest: workerDigest(grant) },
            cancel.signal,
          )
        const began = performance.now()
        const outcome = send().then(
          () => true,
          () => false,
        )
        if (mode === "abort") {
          for (let i = 0; i < 100 && !existsSync(marker); i++)
            await Bun.sleep(20)
          cancel.abort()
        }
        const interrupted = performance.now()
        expect(await outcome).toBe(false)
        expect(performance.now() - began).toBeLessThan(4000)
        if (mode === "abort")
          expect(performance.now() - interrupted).toBeLessThan(1000)
        if (mode === "during-approval" || mode === "slow-approval") {
          expect(
            mode === "during-approval" ? cancel.signal.aborted : delayed,
          ).toBe(true)
          if (existsSync(marker))
            expect(readFileSync(marker, "utf8")).not.toContain("allow")
        } else expect(readFileSync(marker, "utf8")).toBe("allow\n")
        expect(latest()).toMatchObject({
          desired: "stopped",
          observed: "partial",
        })
        expect(controlResources.usage(owner)).toMatchObject({
          reservations: 1,
          cleanupFailed: 1,
        })
        await expect(
          runWorkerCall(
            db,
            call,
            grant,
            { peer, current: () => true, digest: workerDigest(grant) },
            new AbortController().signal,
          ),
        ).rejects.toThrow()
      } finally {
        await listener?.disconnect()
        rmSync(dir, { recursive: true, force: true })
        close()
      }
    }
  },
  25000,
)
