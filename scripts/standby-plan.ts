import { randomBytes } from "node:crypto"
import { fields, operatorFile } from "../apps/control/src/nodes/operator-files"
import type { Peer } from "../apps/control/src/nodes/ssh"
import { binding, destinationPin } from "./fence-controller"
import { check } from "./offline-storage"
import type { probe } from "./register-scaling-nodes"
import { type machine, witnessPeer } from "./standby-ssh"
import { observation } from "./standby-witness"

type StandbyPlan = {
  action: "receive" | "promote-and-rotate"
  issuedAt: number
  expiresAt: number
  target: string
  handoff: unknown
  witness: Peer
}

export function standbyPlan(
  path: string,
  expected: StandbyPlan["action"],
  exchange: typeof probe,
  localId: typeof machine,
) {
  const input = operatorFile(path)
  const plan = input.value as StandbyPlan
  fields(plan, [
    "action",
    "issuedAt",
    "expiresAt",
    "target",
    "handoff",
    "witness",
  ])
  const { action, issuedAt, expiresAt, target, handoff, witness } = plan
  const start = Date.now()
  const mono = performance.now()
  check(
    action === expected &&
      Number.isSafeInteger(issuedAt) &&
      Number.isSafeInteger(expiresAt) &&
      issuedAt <= start &&
      start - issuedAt <= 300000 &&
      expiresAt > start,
  )
  const { a, prefix } = binding(handoff, "bind")
  const pin = destinationPin(prefix, target)
  const peer = witnessPeer(path, witness)
  let last = start
  function current(reserveMs = 0) {
    peer.current()
    const now = Date.now()
    check(
      input.current() &&
        now >= last &&
        Math.max(now, start + performance.now() - mono) + reserveMs < expiresAt,
    )
    last = now
  }
  check(localId() === a.standby)
  current()
  async function commit(tree: string, scanMs: number) {
    const command = action === "receive" ? "ob-handoff-v2" : "ob-promote-v2"
    const state = action === "receive" ? "transferred" : "maintenance"
    check(localId() === a.standby)
    // Reserve the SSH timeout and another filesystem pass
    // before asking the witness to commit the transition.
    const timeout = 20000
    current(timeout + scanMs)
    const request = `${command} ${pin} ${tree} ${randomBytes(32).toString("hex")}`
    const signal = AbortSignal.timeout(timeout)
    const sent = performance.now()
    const wall = Date.now()
    const reply = await exchange(peer.options, request, signal)
    check(reply === `${observation(request, state)}\n`)
    current()
    check(
      !signal.aborted &&
        performance.now() - sent < timeout &&
        last - wall < timeout,
    )
  }
  return {
    pin,
    host: peer.host,
    client: peer.client,
    target,
    archiveSha256: a.archiveSha256,
    current,
    commit,
  }
}
