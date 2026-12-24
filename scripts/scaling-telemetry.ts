import { randomBytes } from "node:crypto"
import { unavailable } from "../apps/control/src/nodes/protocol"
import { type NovaBootstrap, prepareBootstrap } from "./ovh-bootstrap"
import { instanceStamp } from "./ovh-node-probe"
import type { NovaProof } from "./ovh-nova"
import { manualTargets, probe } from "./register-scaling-nodes"
import { freshnessMs } from "./scaling-demand"
import { type Hosts, serviceScheduler } from "./scaling-scheduler"
import type { SpendEvidence } from "./scaling-spend"

type Args = Parameters<typeof serviceScheduler>[0]
type Inventory = { plan: string; inventory: string; reserveMiB: number }
type Activity = {
  current: () => boolean
  // Always sample idle state after the last SSH response.
  idle: () => Hosts["idle"]
}
type Target = Pick<
  ReturnType<typeof manualTargets>["targets"][number],
  "grant" | "options"
> & { machine?: string }

function ensure(condition: unknown): asserts condition {
  if (!condition) throw unavailable()
}

function reading(
  target: Target,
  nonce: string,
  line: string,
  reserveMiB: number,
) {
  const { grant, machine } = target
  const prefix = `ob-memory-v1 ${grant.digest} ${nonce} `
  ensure(line.startsWith(prefix) && line.length <= 384)
  const match =
    /^([a-f0-9]{64}) ([a-f0-9]{64}) (0|[1-9][0-9]{0,9})(?: ([a-f0-9]{64}))?\n$/.exec(
      line.slice(prefix.length),
    )
  ensure(
    match && match[4] === (machine ? instanceStamp(nonce, machine) : undefined),
  )
  const raw = Number(match[3])
  ensure(raw <= 0x7fffffff)
  return {
    host: match[1],
    daemon: match[2],
    availableMiB: Math.min(
      grant.capacity.memoryMiB,
      Math.max(0, raw - reserveMiB),
    ),
  }
}

// Use one challenge across the entire inventory to catch aliases, including
// a managed VM pointing back to a manual host. No stable IDs in the sample.
async function collect(
  targets: Target[],
  reserveMiB: number,
  exchange: typeof probe,
  signal: AbortSignal,
  valid: () => boolean,
) {
  const nonce = randomBytes(32).toString("hex")
  const hosts = new Set<string>()
  const daemons = new Set<string>()
  const manual: Hosts["manual"] = []
  let managed: Hosts["managed"]
  for (let i = 0; i < targets.length; i += 4) {
    ensure(valid())
    const batch = targets.slice(i, i + 4)
    const results = await Promise.allSettled(
      batch.map(async (target) => {
        const reply = await exchange(
          target.options,
          `ob-memory-v1 ${target.grant.digest} ${nonce}`,
          signal,
        )
        return { target, ...reading(target, nonce, reply, reserveMiB) }
      }),
    )
    ensure(valid())
    for (const result of results) {
      ensure(result.status === "fulfilled")
      const { target, host, daemon, availableMiB } = result.value
      ensure(!hosts.has(host) && !daemons.has(daemon))
      hosts.add(host)
      daemons.add(daemon)
      const id = target.grant.id
      if (target.machine)
        managed = { id, machine: target.machine, availableMiB }
      else manual.push({ id, availableMiB })
    }
  }
  return { manual, managed }
}

// No ambient inventory, automatic timer or provider credentials on the nodes.
// A failed sample pauses the scheduler before Nova can observe or mutate.
export function monitoredScalingPilot(
  db: Args[0],
  { plan, inventory, reserveMiB }: Inventory,
  config: Args[2],
  bootstrap: NovaBootstrap,
  waits: Args[4],
  send?: Args[5],
  exchange = probe,
) {
  ensure(
    Number.isSafeInteger(reserveMiB) &&
      reserveMiB > 0 &&
      reserveMiB <= 0x7fffffff,
  )
  const fleet = manualTargets(plan, inventory, "telemetry", bootstrap)
  const boot = prepareBootstrap(fleet.text, bootstrap, exchange)
  const scheduler = serviceScheduler(
    [db, fleet.text, config, bootstrap, waits, send, exchange],
    [
      ...fleet.targets.map(({ grant, peer }) => ({
        ...peer,
        id: grant.id,
        images: grant.images,
      })),
      {
        id: null,
        address: boot.address,
        port: 22,
        identity: bootstrap.identity,
        knownHosts: bootstrap.knownHosts,
        images: structuredClone(bootstrap.images),
      },
    ],
  )
  // A managed host gets a new approved SSH pin only for a new lifecycle.
  let managed: ReturnType<typeof boot.probeTarget> | undefined
  function tick(
    activity: Activity,
    token: string,
    spend?: SpendEvidence,
    input?: NovaProof,
  ) {
    const proof = structuredClone(input)
    const { current, idle } = activity
    return scheduler.tick(
      async (stop) => {
        try {
          const observedAt = performance.now()
          const signal = AbortSignal.any([
            stop,
            AbortSignal.timeout(freshnessMs),
          ])
          let withdrawn = false
          function active() {
            if (
              withdrawn ||
              signal.aborted ||
              current() !== true ||
              performance.now() >= observedAt + freshnessMs
            )
              withdrawn = true
            return !withdrawn
          }
          ensure(active() && fleet.current())
          const targets: Target[] = [...fleet.targets]
          let pin: (() => boolean) | undefined
          if (proof?.state === "verified") {
            const row = scheduler.status()
            ensure(
              row &&
                (row.phase === "starting" || row.phase === "ready") &&
                row.node === proof.node &&
                row.policy === proof.policy &&
                (row.machine === null || row.machine === proof.machine) &&
                /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(
                  proof.machine,
                ),
            )
            if (managed?.grant.id !== row.node)
              managed = boot.probeTarget(row.node)
            pin = managed.current
            targets.push({ ...managed, machine: proof.machine })
          }
          function telemetryCurrent() {
            try {
              if (!fleet.current() || (pin && !pin())) withdrawn = true
            } catch {
              withdrawn = true
            }
            return !withdrawn
          }
          const sample = await collect(
            targets,
            reserveMiB,
            exchange,
            signal,
            () => active() && telemetryCurrent(),
          )
          const observation = structuredClone(idle())
          ensure(active() && telemetryCurrent())
          return {
            ...sample,
            observedAt,
            current: active,
            telemetryCurrent,
            idle: observation,
          }
        } catch {
          throw unavailable()
        }
      },
      token,
      spend,
      proof,
    )
  }
  return { ...scheduler, tick }
}
