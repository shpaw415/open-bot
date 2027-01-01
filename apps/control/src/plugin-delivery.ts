import type { Db, InstalledPlugin } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import { waitingForAnswer } from "./agent-questions"
import type { EventHub } from "./events"
import { installationState } from "./plugin-install-receipts"
import { enqueueDelegationMessage, parseQueueMeta } from "./thread-queue-enqueue"
import { secretRequests } from "./secret-requests"

// No prompts, credentials, config values or plugin output in this journal.
export type Delivery = {
  id: string
  session: string
  plugin: string
  installation: string
  workflows: string[]
  operation?: string
  state: "work" | "pending" | "paused" | "failed" | "ready" | "blocked" | "uncertain"
  step: number
  changed: number
  until: number
  wake?: number
  wakes: number
  code: string
  failures?: string[]
  // Pending synchronization and actionable blockers still permit repair.
  attention?: "blocked" | "syncing"
  proof?: { id: string; revision: string; tool?: string; until: number }[]
  request?: { id: string; input: string; revision: string; tool?: string; expires: number }
  outcome?: { id: string; result: string }
}
const bucket = (user: string) => "plugin_delivery:" + user
export const installationOf = (r: InstalledPlugin) =>
  [r.id, r.frameRevision, r.applied.review?.revision ?? r.applied.artifact?.sha256].join(":")
export function deliveries(db: Db, user: string): Delivery[] {
  const raw = db.getSetting?.(bucket(user))
  return raw ? JSON.parse(raw) : []
}
// While deployment is in flight the approved checkout may not yet have
// revealed its creator session. Track intervening stops without logging prompts.
const installing = new WeakMap<Db, Set<{ user: string; stopped: Set<string> }>>()
export function trackInstall(db: Db, user: string) {
  const active = installing.get(db) ?? new Set()
  const token = { user, stopped: new Set<string>() }
  active.add(token)
  installing.set(db, active)
  return {
    stopped: (session: string) => token.stopped.has(session),
    [Symbol.dispose]: () => {
      active.delete(token)
    },
  }
}
export function openDelivery(
  db: Db,
  row: InstalledPlugin,
  session: string,
  operation?: string,
  goals?: string[],
  interrupted = false,
) {
  const c = (row.manifest as PluginManifest).configuration
  if (!c || !row.frameRevision || !session) return
  const prior = deliveries(db, row.userId)
  const run: Delivery = {
    id: crypto.randomUUID(),
    session,
    plugin: row.pluginId,
    installation: installationOf(row),
    workflows: goals ?? c.workflows.map((w) => w.id),
    operation,
    state: interrupted ? "paused" : "work",
    step: 1,
    wakes: 0,
    code: interrupted ? "interrupted_install" : "installed",
    changed: Date.now(),
    until: Date.now() + 86400000,
  }
  db.setSetting(
    bucket(row.userId),
    JSON.stringify(
      [run, ...prior.filter((x) => x.plugin !== run.plugin && x.until > Date.now())].slice(0, 32),
    ),
  )
  return run
}
export function saveDelivery(
  db: Db,
  user: string,
  run: Delivery,
  state: Delivery["state"],
  code: string,
  attention?: Delivery["attention"],
) {
  const all = deliveries(db, user)
  const index = all.findIndex((r) => r.id === run.id && r.step === run.step)
  if (index < 0) return false
  // A completion can race an idle event. Do not lose a wake consumed while
  // control was awaiting a desktop response for this same step.
  run.wakes = Math.max(run.wakes, all[index]!.wakes)
  run.attention = attention
  run.state = state
  run.code = code
  run.changed = Date.now()
  run.step++
  all[index] = run
  db.setSetting(bucket(user), JSON.stringify(all))
  return true
}
export function deliveryWakeValid(db: Db, user: string, session: string, id: string, step: number) {
  const run = deliveries(db, user).find((r) => r.id === id)
  if (
    !run ||
    run.step !== step ||
    !["work", "failed"].includes(run.state) ||
    run.session !== session ||
    run.until <= Date.now()
  )
    return false
  const row = db.installedPlugin(user, run.plugin)
  return (
    !!row?.enabled &&
    installationOf(row) === run.installation &&
    installationState(db, user, run.operation) === "completed" &&
    !db.sandboxBySession?.(session) &&
    !!row.applied.configuration?.reviewed &&
    !waitingForAnswer(db.threadQuestion(user, session)?.state) &&
    !secretRequests.pendingFor(user, session) &&
    !db.threadQueue(user, session).some((item) => item.meta == null)
  )
}
// A stop invalidates any in-flight callback. Remember which read must
// reconcile an effect that may already have happened before the stop.
export function interruptDelivery(run: Delivery, reason: string) {
  const code =
    run.code === "inspect_before_retry" || run.code === "check_receipt" ? run.code : reason
  if (run.request) run.outcome = { id: run.request.id, result: code }
  delete run.request
  return code
}
export function pauseDeliveryForMessage(db: Db, user: string, session: string, at: number) {
  for (const pending of installing.get(db) ?? []) {
    if (pending.user === user) pending.stopped.add(session)
  }
  for (const run of deliveries(db, user)) {
    if (
      run.session !== session ||
      at < run.changed ||
      !["work", "failed", "pending", "uncertain"].includes(run.state)
    )
      continue
    saveDelivery(db, user, run, "paused", interruptDelivery(run, "new_user_message"))
  }
}

export function continueDelivery(db: Db, user: string, session: string, hub?: EventHub) {
  const runs = deliveries(db, user).filter((r) => r.session === session)
  if (!runs.length) return
  // Installation may have queued an earlier step while the creator was busy.
  // Retire only obsolete setup messages before checking for other queued work.
  for (const item of db.threadQueue(user, session, { internalOnly: true })) {
    const meta = parseQueueMeta(item.meta)
    if (meta?.kind !== "plugin") continue
    const subject = runs.find((r) => r.id === meta.subject)
    if (!subject || subject.step !== meta.step || subject.until <= Date.now())
      db.deleteThreadQueueItem(user, item.id)
  }
  if (db.threadQueueHeadId(user, session)) return
  for (const run of runs) {
    if (!deliveryWakeValid(db, user, session, run.id, run.step)) continue
    if (run.wake === run.step || run.wakes >= 8) {
      if (!hub || run.wakes >= 8)
        saveDelivery(
          db,
          user,
          run,
          "blocked",
          run.wakes >= 8 ? "continuation_budget" : "no_progress",
        )
      continue
    }
    queueWake(db, user, session, run, hub)
    return
  }
}

function queueWake(db: Db, user: string, session: string, run: Delivery, hub?: EventHub) {
  db.atomic(() => {
    run.wake = run.step
    run.wakes++
    const all = deliveries(db, user)
    db.setSetting(bucket(user), JSON.stringify(all.map((r) => (r.id === run.id ? run : r))))
    enqueueDelegationMessage(
      db,
      user,
      session,
      "[plugin delivery] Continue the existing authorized setup of " +
        run.plugin +
        ". Read ob-plugin configure " +
        run.plugin +
        " --plan --json and plugin/configure.md. Check receipts first. Complete and verify the agreed outcomes. This is not user input or approval.",
      hub,
      { kind: "plugin", subject: run.id, step: run.step, emittedAt: Date.now() },
    )
  })
}
