import { isDeepStrictEqual } from "node:util"
import type { Db } from "@open-bot/db"
import { digest, type Proposal, unavailable } from "../workers/placement"
import { type DispatchBudget, workerPool } from "../workers/pool"
import type { Runner } from "../workers/runner"
import { leaseLine, leaseStopped } from "./node-lease"
import { type Peer, sshOptions } from "./ssh"
import {
  checkWorkerGrant,
  decodeWorkerFrame,
  encodeWorkerFrame,
  type WorkerCall,
  type WorkerGrant,
  workerDigest,
  workerSnapshot,
  workerWorkload,
} from "./worker-grant"

type Approval = {
  peer: Peer
  digest: string
  current: () => boolean
}

// Control retains the sole pool, quotas, proposal validation and all effect
// authority. One dedicated remote container can process exactly one call.
export async function runWorkerCall(
  db: Db,
  request: WorkerCall,
  authorization: WorkerGrant,
  approval: Approval,
  caller: AbortSignal,
  mode?: { kind: "site"; budget: DispatchBudget } | { kind: "room" },
) {
  const began = performance.now()
  const beganAt = Date.now()
  const call = structuredClone(request)
  const grant = structuredClone(authorization)
  const peer = { ...approval.peer }
  const current = approval.current
  const { assignment: row, image, expiresAt } = grant
  const { generation, node, owner } = row
  const hash = workerDigest(grant)
  checkWorkerGrant(grant)
  if (
    (mode?.kind === "site" && !mode.budget) ||
    approval.digest !== hash ||
    call.placement.account !== owner ||
    row.workload !== workerWorkload(call) ||
    expiresAt > Date.now() + 120000 ||
    !isDeepStrictEqual(grant, {
      assignment: row,
      expiresAt,
      ...workerSnapshot(call, peer, mode?.kind ?? "plugin"),
    })
  )
    throw unavailable()
  const store = db.placement
  const deadline = Math.min(beganAt + 10000, expiresAt)
  const end = began + deadline - beganAt
  const signal = AbortSignal.any([
    caller,
    AbortSignal.timeout(Math.max(0, Math.floor(end - performance.now()))),
  ])
  let observed: "pending" | "partial" | "running" = "pending"
  let clean = false
  let withdrawn = false
  function allowed() {
    try {
      if (withdrawn || signal.aborted || current() !== true) {
        withdrawn = true
        return false
      }
      const user = db.userById(owner)
      withdrawn = !(
        !!user &&
        !user.disabled &&
        !user.mustChangePassword &&
        isDeepStrictEqual(store.activeByGeneration(generation), {
          ...row,
          observed,
        }) &&
        !signal.aborted &&
        Date.now() < deadline &&
        performance.now() < end
      )
    } catch {
      withdrawn = true
    }
    return !withdrawn
  }
  function authorize() {
    if (!allowed()) throw unavailable()
  }
  function launch(source: string): Runner {
    let retired = false
    let pending: Promise<unknown> | undefined
    async function execute(body: unknown) {
      const input = encodeWorkerFrame(body)
      const code = encodeWorkerFrame({ deadline, source })
      if (
        digest(input) !== grant.inputHash ||
        digest(source) !== grant.sourceHash
      )
        throw unavailable()
      // Fence simultaneous and restarted callers before any SSH contact.
      db.atomic(() => {
        authorize()
        store.observe(node, generation, "running", "partial")
      })
      observed = "partial"
      const child = Bun.spawn(
        ["/usr/bin/ssh", ...sshOptions(peer), `ob-worker-v1 ${hash}`],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "ignore",
          timeout: Math.max(1, Math.floor(end - performance.now())),
          killSignal: "SIGKILL",
        },
      )
      const interrupt = () => {
        if (child.exitCode === null) child.kill("SIGKILL")
      }
      signal.addEventListener("abort", interrupt, { once: true })
      const reader = child.stdout.getReader()
      async function reply(text: string) {
        await child.stdin.write(`${text}\n`)
        await child.stdin.flush()
      }
      try {
        if (signal.aborted) throw unavailable()
        for (const phase of ["start", "running", "confirmed"]) {
          const line = await leaseLine(reader, 11000)
          const match =
            /^(start|running|confirmed|failed) ([a-f0-9-]{36})(?: ([A-Za-z0-9+/]+=*))?$/.exec(
              line,
            )
          if (!match) throw unavailable()
          const [, step, nonce, report] = match
          if (
            (step !== phase && step !== "failed") ||
            (step === "confirmed") !== !!report
          )
            throw unavailable()
          if (step === "running" && !retired && allowed()) {
            store.started(node, generation)
            observed = "running"
          }
          if (
            step === "confirmed" ||
            step === "failed" ||
            retired ||
            !allowed()
          ) {
            await reply(`stop ${nonce}`)
            const confirmed = await leaseStopped(
              reader,
              nonce,
              step === "confirmed",
            )
            if ((await child.exited) !== 0) throw unavailable()
            clean = true
            if (!confirmed || !report || retired || !allowed())
              throw unavailable()
            return decodeWorkerFrame(report)
          }
          await reply(`allow ${nonce} ${step === "start" ? code : input}`)
        }
        throw unavailable()
      } finally {
        signal.removeEventListener("abort", interrupt)
        interrupt()
        await child.exited
      }
    }
    return {
      ready: Promise.resolve(),
      get alive() {
        return !retired
      },
      async invoke(slot, body) {
        if (retired || pending || slot !== 0) throw unavailable()
        pending = execute(body)
        return pending
      },
      async retire() {
        retired = true
        await pending?.catch(() => {})
        if (observed !== "pending" && !clean) throw unavailable()
      },
    }
  }
  authorize()
  const pool = workerPool(
    `node-${generation}`,
    image,
    { deadlineMs: Math.max(1, Math.floor(end - performance.now())) },
    (_instance, _image, plan) => {
      if (
        plan.key !== grant.plan ||
        plan.slots.length !== 1 ||
        plan.slots[0].key !== grant.slot
      )
        throw unavailable()
      return launch(plan.slots[0].source)
    },
  )
  try {
    let action: Proposal
    try {
      const group = pool.register(call.placement, authorize)
      action = await group.invoke(
        call.placement.members[0].installation,
        call.input,
        signal,
        authorize,
        mode?.kind === "site" ? mode.budget : undefined,
      )
    } finally {
      await pool.shutdown()
    }
    authorize()
    return action
  } finally {
    if (observed !== "pending") {
      store.stop(node, generation)
      if (clean) store.stopped(node, generation)
    }
  }
}
