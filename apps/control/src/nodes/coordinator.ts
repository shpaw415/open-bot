import { isDeepStrictEqual } from "node:util"
import type { Db } from "@open-bot/db"
import type { RoutedEvents } from "../events"
import { desktopSupervisor, type Exchange } from "./controller"
import { readExport } from "./files"
import { type Assignment, binding, unavailable } from "./protocol"
import { probeDesktop, readinessServices } from "./readiness"
import { requireService, type Service } from "./route-protocol"
import type { desktopRoutes, Route } from "./routes"
import {
  connectEvents,
  findMemory,
  type HistoryQuery,
  type PageHook,
  readHistory,
  readStaticFrame,
  submitPageHook,
  submitPrompt,
} from "./service-http"
import { type Upload, writeUploads } from "./uploads"

const maxPreparations = 4

type Move = ReturnType<Db["placement"]["pendingMoves"]>[number]
type Target = Pick<Route, "owner" | "generation">
type Policy = {
  // Read gateways can verify already running services but never prepare
  // a missing desktop through inspection, wake or repair.
  probeOnly?: boolean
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
  const pending = new Map<string, { key: string; job: Promise<void> }>()
  // One result per owner. A persisted container observation alone cannot
  // establish application readiness after a restart or a failed probe.
  const results = new Map<string, { key: string; ready: boolean }>()
  const sleeping = new Map<string, Promise<void>>()
  const stopping = new Map<string, Promise<void>>()
  let retired = false

  function approved(node: string, digest: string) {
    try {
      return !retired && policy.approved(node, digest) === true
    } catch {
      return false
    }
  }
  const supervisor = desktopSupervisor(
    store,
    (node, digest) => policy.lifecycle(node, digest),
    approved,
  )

  function target({ owner, generation }: Target) {
    if (retired) throw unavailable()
    const row = store.activeByGeneration(generation)
    if (!row || row.owner !== owner) throw unavailable()
    const digest = binding(row)
    // The operator binding survives sleep. Prepared services do not.
    const key = `${digest}:${row.revision}`
    const allowed = approved(row.node, digest)
    if (!allowed || row.desired !== "running" || row.observed !== "running") {
      const result = results.get(owner)
      if (result?.key === key && result.ready) results.delete(owner)
      if (!allowed) throw unavailable()
    }
    return { row, digest, key }
  }

  async function prepare(row: Assignment, digest: string) {
    const { owner, generation } = row
    function current() {
      const latest = target({ owner, generation })
      if (
        latest.digest !== digest ||
        latest.row.revision !== row.revision ||
        latest.row.desired !== "running"
      )
        throw unavailable()
      return latest.row
    }
    // A pending resume first advances the node fence. The wake command
    // inspects all members before starting any missing container.
    if (policy.probeOnly) {
      if (row.observed !== "running") throw unavailable()
    } else if (row.revision > 0 && row.observed === "pending") {
      await supervisor.wake(generation)
    } else {
      const state = await supervisor.inspect(generation)
      current()
      if (state !== "running") await supervisor.wake(generation)
    }
    const authorized = () => current().observed === "running"
    const access = { owner, generation, authorized }
    for (const service of readinessServices(row)) {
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
    const entry = begin(request)
    await entry.job
    requireRunning(request, entry.key)
  }

  function requireRunning(request: Target, key: string) {
    const latest = target(request)
    if (
      latest.key !== key ||
      latest.row.desired !== "running" ||
      latest.row.observed !== "running"
    )
      throw unavailable()
  }

  function begin(request: Target) {
    const { generation } = request
    const { row, digest, key } = target(request)
    if (row.desired !== "running") throw unavailable()
    let entry = pending.get(generation)
    if (!entry) {
      if (pending.size >= maxPreparations) throw unavailable()
      const job = prepare(row, digest)
        .then(() => {
          requireRunning(row, key)
          results.set(row.owner, { key, ready: true })
        })
        .catch(() => {
          const latest = store.activeByGeneration(row.generation)
          if (
            !retired &&
            latest?.desired === "running" &&
            latest.revision === row.revision &&
            latest.owner === row.owner
          )
            results.set(row.owner, { key, ready: false })
          throw unavailable()
        })
        .finally(() => pending.delete(generation))
      entry = { key, job }
      pending.set(generation, entry)
    }
    if (entry.key !== key) throw unavailable()
    return entry
  }

  function status(request: Target) {
    const { row, key } = target(request)
    if (row.desired === "sleeping") {
      if (row.observed !== "sleeping")
        return {
          phase: "sleeping",
          error: "Desktop sleep is unconfirmed. Retry Sleep.",
        } as const
      return { phase: "sleeping" } as const
    }
    if (row.desired !== "running") throw unavailable()
    const result = results.get(row.owner)
    if (result?.key === key && result.ready && row.observed === "running")
      return { phase: "running" } as const
    if (pending.get(row.generation)?.key === key)
      return { phase: "starting" } as const
    if (result?.key === key && !result.ready)
      return {
        phase: "sleeping",
        error: "Assigned desktop could not start. Try again.",
      } as const
    return { phase: "sleeping" } as const
  }

  async function sleep(request: Target, revision: number) {
    const { row, digest } = target(request)
    if (row.revision !== revision) throw unavailable()
    const existing = sleeping.get(digest)
    if (existing) return existing
    if (sleeping.size >= maxPreparations) throw unavailable()
    const intent = store.desktopIntent(row, "sleeping")
    results.delete(row.owner)
    // Fence routes immediately. Serialize lifecycle commands on the node
    // and drain any stale probes before accepting a new resume.
    const job = Promise.all([
      supervisor.sleep(row.generation),
      pending.get(row.generation)?.job.catch(() => {}),
    ])
      .then(() => {
        const latest = target(request).row
        if (
          latest.revision !== intent.revision ||
          latest.desired !== "sleeping" ||
          latest.observed !== "sleeping"
        )
          throw unavailable()
      })
      .catch(() => {
        throw unavailable()
      })
      .finally(() => sleeping.delete(digest))
    sleeping.set(digest, job)
    return job
  }

  async function stop(request: Target) {
    const { row, digest } = target(request)
    results.delete(row.owner)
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

  // Retry only the irrevocable source stop. Acknowledgement alone never
  // releases capacity or proves that the original volumes were detached.
  async function retryMoveStop(expected: Move) {
    const move = store.moveByGeneration(expected.generation)
    if (move?.state !== "reserved" || !isDeepStrictEqual(move, expected))
      throw unavailable()
    const source = { owner: move.owner, generation: move.source }
    const { row, digest } = target(source)
    if (
      row.node !== move.node ||
      row.revision !== move.revision ||
      row.desired !== "stopped"
    )
      throw unavailable()
    await stop(source)
    const latest = target(source)
    if (
      latest.digest !== digest ||
      latest.row.revision !== move.revision ||
      latest.row.desired !== "stopped" ||
      latest.row.observed !== "stopped" ||
      !isDeepStrictEqual(store.moveByGeneration(move.generation), move)
    )
      throw unavailable()
  }

  async function open({
    owner,
    generation,
    service,
    signal,
    authorized,
  }: Route) {
    const request = { owner, generation }
    if (
      service === "files" ||
      service === "uploads" ||
      service === "preview" ||
      service === "page"
    )
      throw unavailable() // Dedicated adapters only.
    if (signal.aborted || authorized() !== true) throw unavailable()
    const { row, digest, key } = target(request)
    requireService(row, service) // Reject unsupported services before any wake.
    await ensure(request)
    requireRunning(request, key)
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
          latest.row.revision === row.revision &&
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

  async function staticFrame(
    service: "preview" | "page",
    target: Target,
    authorized: () => boolean,
    signal: AbortSignal,
  ) {
    if (service !== "preview" && service !== "page") throw unavailable()
    const source = observe(service, target, authorized)
    if (!source) throw unavailable()
    return source.request(signal, (stream) =>
      readStaticFrame(stream, signal, source.current),
    )
  }

  async function pageHook(
    target: Target,
    authorized: () => boolean,
    signal: AbortSignal,
    delivery: PageHook,
  ) {
    const source = observe("page", target, authorized)
    if (!source) throw unavailable()
    return source.request(signal, (stream) =>
      submitPageHook(stream, signal, source.current, delivery),
    )
  }

  async function file(
    target: Target,
    authorized: () => boolean,
    signal: AbortSignal,
    relative: string,
  ) {
    const source = observe("files", target, authorized)
    if (!source) throw unavailable()
    return source.request(signal, async (stream) => {
      try {
        return await readExport(stream, relative, signal, source.current)
      } finally {
        stream.close()
      }
    })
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
    batch: Upload[],
  ) {
    if (batch.length) {
      const writer = observe("uploads", target, authorized)
      if (!writer) throw unavailable()
      await writer.request(signal, async (stream) => {
        try {
          await writeUploads(stream, batch, signal, writer.current)
        } finally {
          stream.close()
        }
      })
    }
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

  function memory(
    assignment: Target,
    authorized: () => boolean,
    requireReady = false,
  ) {
    // Validate the binding and memory volume even for a passive health card.
    const source = observe(
      "memory",
      assignment,
      () =>
        authorized() &&
        (!requireReady || status(assignment).phase === "running"),
    )
    if (!source) {
      if (!authorized()) throw unavailable()
      if (requireReady) {
        const phase = status(assignment).phase
        if (phase === "running") throw unavailable()
        return { phase: phase === "sleeping" ? ("asleep" as const) : phase }
      }
      const { row } = target(assignment)
      const phase =
        row.desired !== "running" || row.observed === "inactive"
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
    const result = { ready: 0, sleeping: 0, stopped: 0, unresolved: 0 }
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
          } else if (row.desired === "sleeping") {
            await sleep(row, row.revision)
            result.sleeping++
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
    status,
    sleep,
    start(request: Target, resumeRevision?: number) {
      const { row, digest } = target(request)
      if (row.desired === "sleeping") {
        if (
          row.revision !== resumeRevision ||
          sleeping.has(digest) ||
          pending.has(row.generation) ||
          pending.size >= maxPreparations
        )
          throw unavailable()
        store.desktopIntent(row, "running")
      }
      const state = status(request)
      if (state.phase !== "sleeping") return state
      // Admission is synchronous. The shared job outlives the HTTP request.
      void begin(request).job.catch(() => {})
      return { phase: "starting" } as const
    },
    ensure: (request: Target) => ensure(request),
    open,
    events,
    file,
    staticFrame,
    pageHook,
    history,
    memory,
    screen,
    prompt,
    stop,
    retryMoveStop,
    reconcile() {
      if (retired) return Promise.reject(unavailable())
      pass ??= recover().finally(() => {
        pass = undefined
      })
      return pass
    },
    async shutdown() {
      retired = true
      results.clear()
      routes.shutdown()
      await Promise.allSettled([
        ...Array.from(pending.values(), (entry) => entry.job),
        ...stopping.values(),
        ...sleeping.values(),
        pass,
      ])
    },
  }
}
