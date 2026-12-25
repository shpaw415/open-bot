import { isDeepStrictEqual } from "node:util"
import type { Db, PlacementRequest } from "@open-bot/db"
import { maxSandboxesInstance, maxSandboxesPerUser } from "../env"
import { leaseLine, leaseStopped } from "./node-lease"
import { unavailable } from "./protocol"
import {
  type CompletionApproval,
  completionBody,
  completionBroker,
  completionPin,
} from "./sandbox-completion"
import {
  type SandboxGrant,
  type SandboxInput,
  sandboxDigest,
  sandboxInput,
  sandboxPolicy,
  sandboxProfile,
  sandboxSnapshot,
} from "./sandbox-grant"
import { type Peer, sshOptions } from "./ssh"

type Login = { owner: string; sessionTokenHash: string }

function currentLogin(db: Db, { owner, sessionTokenHash }: Login) {
  const session = db.sessionByHash(sessionTokenHash)
  const user = db.userById(owner)
  return (
    session?.userId === owner &&
    session.expiresAt > Date.now() &&
    !!user &&
    !user.disabled &&
    !user.mustChangePassword
  )
}

export type SandboxPlan = Pick<
  SandboxGrant,
  "profile" | "image" | "expiresAt" | "idleMs"
> & {
  region: string
  diskMiB: number
  completion?: CompletionApproval
  input?: SandboxInput
}

// Use the same limits for queued demand and the final reservation.
export function sandboxBlock(db: Db, login: Login, expiresAt: number) {
  const remaining = expiresAt - Date.now()
  if (!currentLogin(db, login) || !(remaining > 5000 && remaining <= 120000))
    return "policy" as const
  const active = db.placement.active().filter((row) => row.kind === "sandbox")
  const local = db.liveSandboxes()
  return local.length + active.length < maxSandboxesInstance &&
    local.filter((r) => r.userId === login.owner).length +
      active.filter((r) => r.owner === login.owner).length <
      maxSandboxesPerUser
    ? null
    : ("quota" as const)
}

export function sandboxIntent(owner: string, plan: SandboxPlan) {
  const { profile, image, expiresAt, idleMs, region, diskMiB } = plan
  const snapshot = {
    profile,
    image,
    expiresAt,
    idleMs,
    inputHash: sandboxInput(plan.input).inputHash,
    ...(plan.completion ? { completion: completionPin(plan.completion) } : {}),
  }
  const selected = sandboxPolicy(snapshot)
  const generation = crypto.randomUUID()
  const request: PlacementRequest = {
    kind: "sandbox",
    owner,
    generation,
    workload: generation,
    region,
    pinnedNode: null,
    diskMiB,
    cpuMillis: selected.limits.cpus * 1000,
    memoryMiB: selected.limits.memoryMb,
    volumes: [`scratch-${generation}`],
  }
  return { request, snapshot }
}

export function reserveNodeSandbox(
  db: Db,
  login: Login,
  plan: SandboxPlan,
  ready: readonly string[],
): SandboxGrant {
  return db.atomic(() => {
    const { request, snapshot } = sandboxIntent(login.owner, plan)
    if (sandboxBlock(db, login, snapshot.expiresAt)) throw unavailable()
    const { placement: assignment, created } = db.placement.reserve(
      request,
      ready,
    )
    if (!created) throw unavailable()
    const grant = { assignment, ...snapshot }
    sandboxProfile(grant)
    return grant
  })
}

// One controller, one session, one forced command. Partial means control has
// taken the launch and cannot yet prove whether the node created the sandbox.
export async function runNodeSandbox(
  db: Db,
  input: SandboxGrant,
  approval: Login & {
    peer: Peer
    digest: string
    current: (node: string) => boolean
    completion?: CompletionApproval
    input?: SandboxInput
  },
  signal: AbortSignal,
) {
  const grant = structuredClone(input)
  sandboxProfile(grant)
  const { assignment: row, expiresAt, idleMs } = grant
  const { node, generation } = row
  const digest = sandboxDigest(grant)
  const { inputHash, payload } = sandboxInput(approval.input)
  const { owner, sessionTokenHash } = approval
  const options = sshOptions(approval.peer)
  const store = db.placement
  const lifetime = new AbortController()
  const completion = approval.completion
  const broker = completion
    ? completionBroker(
        db,
        grant,
        completion,
        AbortSignal.any([signal, lifetime.signal]),
      )
    : undefined
  let expected = row
  function authorized() {
    try {
      return (
        owner === row.owner &&
        inputHash === grant.inputHash &&
        approval.digest === digest &&
        approval.current(node) &&
        approval.completion === completion &&
        (broker ? broker.current() : grant.completion === undefined) &&
        currentLogin(db, { owner, sessionTokenHash }) &&
        isDeepStrictEqual(expected, store.activeByGeneration(generation)) &&
        !signal.aborted &&
        Date.now() < expiresAt - 5000 &&
        expiresAt <= Date.now() + 120000
      )
    } catch {
      return false
    }
  }
  expected = db.atomic(() => {
    if (!authorized()) throw unavailable()
    return store.observe(node, generation, "running", "partial", 0)
  })
  let child: ReturnType<typeof connect> | undefined
  function connect() {
    return Bun.spawn(["/usr/bin/ssh", ...options, `ob-sandbox-v1 ${digest}`], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 165000,
      killSignal: "SIGKILL",
    })
  }
  try {
    child = connect()
    const reader = child.stdout.getReader()
    let launched = false
    let idleUntil = Infinity
    const turn = completion?.turn
    let requested = false
    let answer: string | undefined
    for (;;) {
      const match =
        /^(start|starting|running|completion|turn|confirmed|failed) ([a-f0-9-]{36})$/.exec(
          await leaseLine(reader),
        )
      if (
        !match ||
        (match[1] === "start") === launched ||
        (match[1] === "turn" &&
          (!turn || requested || expected.observed !== "running")) ||
        (match[1] === "completion" && turn && !requested) ||
        (match[1] === "confirmed" && !answer) ||
        (match[1] === "failed" && !requested) ||
        (match[1] === "completion" &&
          (!broker || expected.observed !== "running")) ||
        (expected.observed === "running" && match[1] === "starting")
      )
        throw unavailable()
      const [, phase, nonce] = match
      let allow = authorized() && performance.now() < idleUntil
      let data = allow && !launched && payload ? ` ${payload}` : ""
      const confirmed = allow && phase === "confirmed"
      if (phase === "confirmed" || phase === "failed") allow = false
      if (allow && phase === "turn" && completion) {
        requested = true
        data = ` ${sandboxSnapshot(completionBody(completion)).payload}`
        idleUntil = performance.now() + idleMs
      }
      if (allow && phase === "completion") {
        const reply = broker?.poll()
        if (!reply) allow = false
        else {
          if (turn && reply !== "wait")
            answer = Buffer.from(reply, "base64").toString("utf8")
          data = ` ${reply}`
          idleUntil = performance.now() + idleMs
        }
      }
      if (allow && phase === "running" && expected.observed !== "running") {
        expected = store.started(node, generation)
        idleUntil = performance.now() + idleMs
      }
      if (!allow) {
        if (!confirmed) lifetime.abort()
        expected = store.stop(node, generation)
      }
      launched = true
      await child.stdin.write(`${allow ? "allow" : "stop"} ${nonce}${data}\n`)
      await child.stdin.flush()
      if (!allow) {
        const nodeConfirmed = await leaseStopped(
          reader,
          nonce,
          phase === "confirmed",
        )
        if ((await child.exited) !== 0) throw unavailable()
        const deliver = confirmed && nodeConfirmed && authorized()
        lifetime.abort()
        store.removed(node, generation)
        return {
          wasRunning: expected.observed === "running",
          ...(deliver && answer ? { answer } : {}),
        }
      }
    }
  } catch {
    lifetime.abort()
    try {
      child?.kill("SIGKILL")
      await child?.exited
    } finally {
      store.stop(node, generation)
    }
    throw unavailable()
  }
}
