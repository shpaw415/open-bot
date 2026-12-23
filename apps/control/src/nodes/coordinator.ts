import type { Db } from "@open-bot/db"
import type { RoutedEvents } from "../events"
import { desktopSupervisor, type Exchange } from "./controller"
import { type Assignment, binding, unavailable } from "./protocol"
import { probeDesktop } from "./readiness"
import { requireService, type Service } from "./route-protocol"
import type { desktopRoutes, Route } from "./routes"
import {
  connectEvents,
  findMemory,
  type HistoryQuery,
  readHistory,
  submitPrompt,
} from "./service-http"

const maxPreparations = 4

type Target = Pick<Route, "owner" | "generation">
type Policy = {
  // Require fresh operator approval for this exact grant, including on restart.
  approved: (node: string, digest: string) => boolean
  lifecycle: (node: string, digest: string) => Exchange
  routes: Pick<ReturnType<typeof desktopRoutes>, "open" | "shutdown">
  password: (owner: string, digest: string) => string
}

// One trusted coordinator per pilot controller. No local fallback or automatic
// placement, unmount or removal. A recovery pass operates on one DB snapshot.
export function desktopCoordinator(store: Db["placement"], policy: Policy) {
  const { routes } = policy
  const pending = new Map<string, { digest: string; job: Promise<void> }>()
  const stopping = new Map<string, Promise<void>>()
  let retired = false

  function approved(node: string, digest: string) {
    return !retired && policy.approved(node, digest) === true
  }
  const supervisor = desktopSupervisor(store, (node, digest) => {
    if (!approved(node, digest)) throw unavailable()
    return policy.lifecycle(node, digest)
  })

  function target({ owner, generation }: Target) {
    if (retired) throw unavailable()
    const row = store.activeByGeneration(generation)
    if (!row || row.owner !== owner) throw unavailable()
    const digest = binding(row)
    if (!approved(row.node, digest)) throw unavailable()
    return { row, digest }
  }

  async function prepare(row: Assignment, digest: string) {
    const { owner, generation } = row
    function current() {
      const latest = target({ owner, generation })
      if (latest.digest !== digest || latest.row.desired !== "running")
        throw unavailable()
      return latest.row
    }
    const state = await supervisor.inspect(generation)
    current()
    if (state !== "running") await supervisor.wake(generation)
    const authorized = () => current().observed === "running"
    const access = { owner, generation, authorized }
    const services: Service[] = ["chat", "screen"]
    if (row.volumes.length === 3) services.push("memory")
    for (const service of services) {
      if (!authorized()) throw unavailable()
      await probeDesktop(routes, access, service, () =>
        policy.password(owner, digest),
      )
    }
    if (!authorized()) throw unavailable()
  }

  // Manual, scheduled and startup work share exactly one inspect/repair/probe
  // sequence. Each stream still requires its own live session authorization.
  async function ensure({ owner, generation }: Target, waitForSlot = false) {
    const request = { owner, generation }
    // A pass may overlap manual work outside its snapshot. Wait for capacity
    // rather than reporting each remaining assignment as a node failure.
    while (
      waitForSlot &&
      !pending.has(generation) &&
      pending.size >= maxPreparations
    ) {
      await Promise.race(
        Array.from(pending.values(), (entry) => entry.job),
      ).catch(() => {})
      if (retired) throw unavailable()
    }
    const { row, digest } = target(request)
    if (row.desired !== "running") throw unavailable()
    let entry = pending.get(generation)
    if (!entry) {
      if (pending.size >= maxPreparations) throw unavailable()
      const job = prepare(row, digest)
        .catch(() => {
          throw unavailable()
        })
        .finally(() => pending.delete(generation))
      entry = { digest, job }
      pending.set(generation, entry)
    }
    if (entry.digest !== digest) throw unavailable()
    await entry.job
    const latest = target(request)
    if (
      latest.digest !== digest ||
      latest.row.desired !== "running" ||
      latest.row.observed !== "running"
    )
      throw unavailable()
  }

  async function stop(request: Target) {
    const { row, digest } = target(request)
    let job = stopping.get(digest)
    if (!job) {
      // The supervisor persists stop intent synchronously, even if an
      // inspection is in flight or the SSH operation subsequently fails.
      job = supervisor
        .stop(row.generation)
        .then(() => {})
        .catch(() => {
          throw unavailable()
        })
        .finally(() => stopping.delete(digest))
      stopping.set(digest, job)
    }
    await job
  }

  async function open({
    owner,
    generation,
    service,
    signal,
    authorized,
  }: Route) {
    const request = { owner, generation }
    if (signal.aborted || authorized() !== true) throw unavailable()
    const { row, digest } = target(request)
    requireService(row, service) // Reject unsupported services before any wake.
    await ensure(request)
    if (signal.aborted || !approved(row.node, digest) || authorized() !== true)
      throw unavailable()
    return routes.open({
      ...request,
      service,
      signal,
      authorized: () => approved(row.node, digest) && authorized() === true,
    })
  }

  // Passive routes require a current, independently approved assignment.
  function observe(
    service: Service,
    { owner, generation }: Target,
    authorized: () => boolean,
    invalid?: () => void,
  ) {
    const { digest, row } = target({ owner, generation })
    requireService(row, service)
    function current() {
      let valid = false
      try {
        if (retired || authorized() !== true) return false
        const latest = target({ owner, generation })
        valid =
          latest.digest === digest &&
          latest.row.desired === "running" &&
          latest.row.observed === "running"
        return valid
      } finally {
        if (!valid) invalid?.()
      }
    }
    if (!current()) return null
    async function request<T>(
      signal: AbortSignal,
      send: (
        stream: Awaited<ReturnType<typeof routes.open>>,
        password: () => string,
      ) => Promise<T>,
    ) {
      const stream = await routes.open({
        owner,
        generation,
        service,
        signal,
        authorized: current,
      })
      try {
        if (!current() || signal.aborted) throw unavailable()
        return await send(stream, () => policy.password(owner, digest))
      } catch {
        stream.close()
        throw unavailable()
      }
    }
    return { generation, current, request }
  }

  function events(
    target: Target,
    authorized: () => boolean,
  ): RoutedEvents | null {
    const source = observe("chat", target, authorized)
    if (!source) return null
    return {
      generation: source.generation,
      current: source.current,
      connect: (signal) =>
        source.request(signal, (stream, password) =>
          connectEvents(stream, password(), signal),
        ),
    }
  }

  async function prompt(
    target: Target,
    authorized: () => boolean,
    signal: AbortSignal,
    thread: string,
    body: string,
  ) {
    const source = observe("chat", target, authorized)
    if (!source) throw unavailable()
    await source.request(signal, (stream, password) =>
      submitPrompt(stream, password(), signal, thread, body, source.current),
    )
  }

  function history(target: Target, authorized: () => boolean) {
    const source = observe("chat", target, authorized)
    if (!source) return null
    return {
      current: source.current,
      read: (query: HistoryQuery, signal: AbortSignal) =>
        source.request(signal, (stream, password) =>
          readHistory(stream, password(), signal, query),
        ),
    }
  }

  function screen(
    assignment: Target,
    authorized: () => boolean,
    invalid: () => void,
  ) {
    const source = observe("screen", assignment, authorized, invalid)
    if (!source) return null
    return {
      current: source.current,
      open: (signal: AbortSignal) =>
        source.request(signal, async (stream) => stream),
    }
  }

  function memory(assignment: Target, authorized: () => boolean) {
    const source = observe("memory", assignment, authorized)
    if (!source) {
      if (!authorized()) throw unavailable()
      const { row } = target(assignment)
      const phase =
        row.desired === "stopped" || row.observed === "inactive"
          ? "asleep"
          : "starting"
      return { phase } as const
    }
    return {
      phase: "running" as const,
      current: source.current,
      find: (
        credential: { key: string; peer: string },
        body: string,
        signal: AbortSignal,
      ) =>
        source.request(signal, (stream) =>
          findMemory(stream, credential, signal, body, source.current),
        ),
    }
  }

  async function recover() {
    const result = { ready: 0, stopped: 0, unresolved: 0 }
    // Join work already in flight first, before those results expire.
    const rows = store.active().filter((row) => row.kind === "desktop")
    rows.sort(
      (a, b) =>
        Number(pending.has(a.generation)) - Number(pending.has(b.generation)),
    )
    async function worker() {
      for (let row = rows.pop(); row; row = rows.pop()) {
        if (retired) throw unavailable()
        try {
          if (row.desired === "stopped") {
            await stop(row)
            result.stopped++
          } else {
            await ensure(row, true)
            result.ready++
          }
        } catch {
          // One offline node must not prevent recovery of the others.
          result.unresolved++
        }
      }
    }
    await Promise.all(Array.from({ length: maxPreparations }, worker))
    return result
  }

  let pass: ReturnType<typeof recover> | undefined
  return {
    ensure: (request: Target) => ensure(request),
    open,
    events,
    history,
    memory,
    screen,
    prompt,
    stop,
    reconcile() {
      if (retired) return Promise.reject(unavailable())
      pass ??= recover().finally(() => {
        pass = undefined
      })
      return pass
    },
    async shutdown() {
      retired = true
      routes.shutdown()
      await Promise.allSettled([
        ...Array.from(pending.values(), (entry) => entry.job),
        ...stopping.values(),
        pass,
      ])
    },
  }
}
