import { isDeepStrictEqual } from "node:util"
import type { Db } from "@open-bot/db"
import {
  reserveWorkerCall,
  type WorkerTarget,
  workerDigest,
} from "../nodes/worker-grant"
import { runWorkerCall } from "../nodes/worker-session"
import { unavailable } from "../workers/placement"
import {
  emptyWorkerMetrics,
  type SiteInput,
  type SiteRevision,
  type SiteRuntime,
  siteIdentity,
  siteMember,
  siteWorkerBudget,
} from "./runtime"

// One trusted pilot per listener. The operator reviews the build before
// promotion, then separately authorizes each transfer after promotion.
export function assignedSitePilot(db: Db, image: string) {
  const closing = new AbortController()
  const budget = siteWorkerBudget()
  let revision: SiteRevision | undefined
  let armed:
    | {
        input: SiteInput
        send(signal: AbortSignal, authorize: () => void): Promise<object>
      }
    | undefined
  let pending: Promise<object> | undefined

  function approve(review: SiteRevision) {
    const ref = structuredClone(review)
    const record = db.sites.get(ref.site)
    const build = record?.builds.find((b) => b.id === ref.build)
    const program = db.sites.program(ref.site, ref.build)
    if (
      closing.signal.aborted ||
      revision ||
      !/^sha256:[a-f0-9]{64}$/.test(image) ||
      record?.owner !== ref.owner ||
      !build ||
      build.digest !== ref.digest ||
      !program ||
      program.live ||
      "group" in ref ||
      new Set(program.routes.map((r) => r.handler)).size !==
        program.routes.length
    )
      throw unavailable()
    siteMember({ ...ref, source: program.source, entry: program.entry })
    revision = ref
  }

  function approved(ref: SiteRevision) {
    return (
      !closing.signal.aborted &&
      !!revision &&
      siteIdentity(ref) === siteIdentity(revision)
    )
  }

  function reserve(request: SiteInput, destination: WorkerTarget) {
    const ref = revision
    if (!ref || closing.signal.aborted || pending) throw unavailable()
    const { site, owner, build } = ref
    const input = structuredClone(request)
    const target = structuredClone(destination)
    const program = db.sites.program(site, build)
    const match = program?.routes.find((r) => r.handler === input.handler)
    const active = db.sites.route(site, false)
    if (
      !program ||
      !match ||
      !active ||
      program.live ||
      (match.method === "GET" && input.body !== "{}")
    )
      throw unavailable()
    const body = JSON.parse(input.body)
    if (!body || Array.isArray(body) || typeof body !== "object")
      throw unavailable()
    const generation = active.generation
    function valid() {
      const route = db.sites.route(site, false)
      return (
        !!route?.dynamic &&
        route.generation === generation &&
        approved({ ...route, site }) &&
        input.data === (program?.database ? db.sites.data(site) : "")
      )
    }
    if (!valid()) throw unavailable()
    // A handler uniquely identifies its method, path and access in the
    // reviewed digest. The grant also pins the active promotion generation.
    const call = {
      image,
      input,
      audience: ref.public && match.access === "public" ? "public" : "member",
      placement: {
        account: owner,
        siteOnly: true as const,
        generation: `site-${generation}`,
        members: [
          siteMember({ ...ref, source: program.source, entry: program.entry }),
        ],
      },
    }
    const grant = reserveWorkerCall(db, call, target, "site")
    armed = undefined
    let used = false
    function arm(digest: string, current: () => boolean) {
      if (
        used ||
        pending ||
        digest !== workerDigest(grant) ||
        Date.now() >= grant.expiresAt ||
        !valid() ||
        !isDeepStrictEqual(
          db.placement.activeByGeneration(grant.assignment.generation),
          grant.assignment,
        )
      )
        throw unavailable()
      used = true
      armed = {
        input,
        async send(signal, authorize) {
          function permitted() {
            if (current() !== true) return false
            authorize()
            return valid()
          }
          const end = performance.now() + 10000
          const action = await runWorkerCall(
            db,
            call,
            grant,
            { peer: target.peer, digest, current: permitted },
            signal,
            { kind: "site", budget },
          )
          if (
            !permitted() ||
            signal.aborted ||
            Date.now() >= grant.expiresAt ||
            performance.now() >= end ||
            !("effect" in action) ||
            action.effect !== "site.json"
          )
            throw unavailable()
          return action.value
        },
      }
    }
    return { grant: structuredClone(grant), arm }
  }

  const runtime: SiteRuntime = {
    approved,
    metrics: (site) =>
      revision?.site === site ? budget.snapshot() : emptyWorkerMetrics(),
    async invoke(ref, input, signal, authorize) {
      if (
        !approved(ref) ||
        !armed ||
        pending ||
        signal.aborted ||
        !isDeepStrictEqual(input, armed.input)
      )
        throw unavailable()
      const dispatch = armed
      armed = undefined
      try {
        pending = dispatch.send(
          AbortSignal.any([signal, closing.signal]),
          authorize,
        )
        return await pending
      } finally {
        pending = undefined
      }
    },
    async shutdown() {
      armed = undefined
      closing.abort()
      await pending?.catch(() => {})
    },
  }
  return { runtime, approve, reserve }
}
