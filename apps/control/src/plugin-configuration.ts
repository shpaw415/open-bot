import { appearanceSlots } from "@open-bot/plugin-kit"
import { readBoundedJson } from "./body-limit"
import { HttpError } from "./http-error"
import { serializePlugins } from "./pack-plugin-state"
import {
  type SetupContext,
  toolStamp,
  checkpoint,
  correctable,
  fresh,
  observation,
  requestCurrent,
  requestRevision,
  proofRevision,
  reply,
  desktopCheck,
  record,
  refuse,
  revision,
  settingPatch,
  snapshot,
  type Snapshot,
} from "./plugin-configuration-state"
import { answerRequest, describeRequest } from "./plugin-configuration-owner"
import {
  deliveries,
  type Delivery,
  installationOf,
  interruptDelivery,
  openDelivery,
} from "./plugin-delivery"
import { dispatchPluginLifecycle } from "./plugin-hooks"
import { installationState } from "./plugin-install-receipts"
import { ensurePluginPageServer, schedulePluginPageRestart } from "./plugin-pages"
import { reapplyPluginConfig } from "./plugins-apply"

export type { SetupContext } from "./plugin-configuration-state"
function selected(value: unknown): string[] | undefined {
  if (value === undefined) return
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 32 ||
    value.some((k) => typeof k !== "string")
  )
    refuse("invalid_workflows", 400)
  return value
}

async function applySettings(ctx: SetupContext, run: Delivery, expected: string, patch: unknown) {
  const { db, user, hub } = ctx
  const saved = await serializePlugins(user.id, async () =>
    db.atomic(() => {
      const s = fresh(ctx, run, expected, true)
      const changes = settingPatch(s, patch)
      if (!changes.size) return
      for (const [k, v] of changes) {
        if (v === null) db.deletePluginSetting(user.id, run.plugin, k)
        else db.setPluginSetting(user.id, run.plugin, k, v)
      }
      const final = fresh(ctx, run)
      delete run.proof
      checkpoint(ctx, run, "work", "settings_saved")
      return final
    }),
  )
  if (!saved) return reply({ state: "unchanged", run: run.id, revision: expected, next: "verify" })
  const synced = await (ctx.sync ?? reapplyPluginConfig)(db, user, saved.row).then(
    () => true,
    () => false,
  )
  // The transaction committed before sync. Finish updating that installation
  // even if the user has since stopped the run, without scheduling agent work.
  const installed = db.installedPlugin(user.id, run.plugin)
  if (installed?.enabled && installationOf(installed) === run.installation) {
    void dispatchPluginLifecycle(db, user.id, "plugin.configChanged", run.plugin)
    if (saved.manifest.dashboard?.pages) schedulePluginPageRestart(db, user.id, installed, hub)
  }
  fresh(ctx, run, saved.plan.revision)
  return reply({
    state: synced ? "applied" : "pending",
    run: run.id,
    revision: saved.plan.revision,
    code: synced ? "settings_saved" : "sync_pending",
    next: "verify",
  })
}

function toolPatch(s: Snapshot, patch: Record<string, unknown>) {
  const { inputs, resetInputs, toolRevision } = patch
  if (
    Object.keys(patch).some((k) => !["inputs", "resetInputs", "toolRevision"].includes(k)) ||
    (inputs === undefined) === (resetInputs === undefined) ||
    typeof toolRevision !== "string" ||
    (inputs !== undefined ? !record(inputs) : !Array.isArray(resetInputs))
  )
    refuse("invalid_tool_patch", 400)
  const keys = record(inputs) ? Object.keys(inputs) : (resetInputs as unknown[])
  if (
    !keys.length ||
    keys.length !== new Set(keys).size ||
    keys.some((k) => typeof k !== "string" || !s.c.inputs?.includes(k))
  )
    refuse("invalid_tool_input", 400)
  return {
    keys,
    action: inputs !== undefined ? ("apply" as const) : ("reset" as const),
    toolRevision,
    inputs,
    resetInputs,
  }
}
// A second CLI request cannot reconcile a write while the first is still
// running. After a disconnect or restart only an installed read can resolve it.
const writing = new Set<string>()
const toolVersion = (s: Snapshot, v?: string) => revision([s.plan.revision, v])
async function structured(ctx: SetupContext, run: Delivery, s: Snapshot, patch?: unknown) {
  const check = ctx.desktop ?? desktopCheck
  if (!s.c.inputs?.length) refuse("no_structured_inputs")
  if (writing.has(run.id))
    return reply({ state: "pending", run: run.id, code: "write_in_progress", next: "inspect" })
  const change =
    patch === undefined
      ? undefined
      : record(patch)
        ? toolPatch(s, patch)
        : refuse("invalid_tool_patch", 400)
  const before = await check(s, "inspect")
  fresh(ctx, run, s.plan.revision)
  const describe = (out: typeof before) => ({
    configured: out.configured,
    toolRevision: toolVersion(s, out.revision),
    run: run.id,
    revision: s.plan.revision,
  })
  if (!change) {
    if (run.state === "uncertain" && run.code === "inspect_before_retry" && !run.request) {
      if (!before.revision || !Array.isArray(before.configured)) refuse("inspect_before_retry")
      checkpoint(ctx, run, "work", "tool_inspected")
    }
    return reply({ state: "inspected", ...describe(before) })
  }
  if (change.toolRevision !== toolVersion(s, before.revision)) refuse("stale_tool_revision")
  const message = {
    inputs: change.inputs,
    resetInputs: change.resetInputs,
    ifCurrent: before.revision,
  }
  const plan = await check(s, "plan", message)
  fresh(ctx, run, s.plan.revision)
  if (plan.revision !== before.revision || typeof plan.changed !== "boolean")
    refuse("invalid_tool_plan")
  if (!plan.changed) return reply({ state: "unchanged", ...describe(before) })
  delete run.proof
  checkpoint(ctx, run, "uncertain", "inspect_before_retry")
  writing.add(run.id)
  try {
    const result = await check(s, change.action, message)
    fresh(ctx, run, s.plan.revision)
    const after = await check(s, "inspect")
    fresh(ctx, run, s.plan.revision)
    if (
      after.revision === before.revision ||
      result.revision !== after.revision ||
      change.keys.some((k) => after.configured?.includes(String(k)) !== (change.action === "apply"))
    )
      refuse("inspect_before_retry")
    checkpoint(ctx, run, "work", "tool_saved")
    return reply({ state: "applied", ...describe(after), next: "verify" })
  } finally {
    writing.delete(run.id)
  }
}

function ask(ctx: SetupContext, run: Delivery, s: Snapshot, input: string, tool?: string) {
  describeRequest(ctx, s, input)
  run.request = {
    id: crypto.randomUUID(),
    input,
    revision: requestRevision(s, input),
    tool,
    expires: Date.now() + 600000,
  }
  checkpoint(ctx, run, "pending", "owner_required")
  ctx.hub.emit(ctx.user.id, { type: "plugins.changed" })
  return reply({
    state: "pending",
    run: run.id,
    code: run.code,
    input,
    request: run.request.id,
    next: "await_owner",
  })
}

function verificationIssue(
  ctx: SetupContext,
  run: Delivery,
  code: string,
  state: "blocked" | "pending" | "failed" = "blocked",
  missing?: string[],
) {
  const row = ctx.db.installedPlugin(ctx.user.id, run.plugin)
  if (
    ctx.current() &&
    row &&
    installationOf(row) === run.installation &&
    run.state !== "uncertain" &&
    (run.code !== code || run.state === "ready")
  ) {
    delete run.failures
    delete run.proof
    // The journal CAS prevents an older probe replacing a newer decision.
    if (state === "failed") checkpoint(ctx, run, "failed", code)
    else checkpoint(ctx, run, "work", code, state === "pending" ? "syncing" : "blocked")
  }
  return reply({ state, run: run.id, code, missing, next: state === "failed" ? "repair" : "plan" })
}
async function verify(ctx: SetupContext, run: Delivery, s: Snapshot) {
  try {
    return await probe(ctx, run, s)
  } catch (error) {
    const code = error instanceof HttpError ? error.code : "desktop_unverified"
    if (code === "stale_run" || code === "unauthorized") throw error
    return verificationIssue(
      ctx,
      run,
      code,
      code === "check_failed" ? "failed" : code === "sync_pending" ? "pending" : "blocked",
    )
  }
}
async function probe(ctx: SetupContext, run: Delivery, s: Snapshot) {
  const check = ctx.desktop ?? desktopCheck
  const block = (code: string, state: "pending" | "blocked" = "blocked") =>
    verificationIssue(ctx, run, code, state)
  if (s.plan.missing.length)
    return verificationIssue(ctx, run, "missing_inputs", "blocked", s.plan.missing)
  if (s.restarting) return block("restart_pending", "pending")
  try {
    await check(s, "readback")
  } catch (e) {
    if (!(e instanceof HttpError) || e.code !== "sync_pending") throw e
    fresh(ctx, run, s.plan.revision)
    try {
      await (ctx.sync ?? reapplyPluginConfig)(ctx.db, ctx.user, s.row)
    } catch {
      return block("sync_pending", "pending")
    }
    fresh(ctx, run, s.plan.revision)
    if (s.manifest.dashboard?.pages) {
      schedulePluginPageRestart(ctx.db, ctx.user.id, s.row, ctx.hub)
      return block("restart_pending", "pending")
    }
    await check(s, "readback")
  }
  fresh(ctx, run, s.plan.revision)
  if (s.manifest.dashboard?.pages) {
    try {
      await ensurePluginPageServer(ctx.user.id, s.row, ctx.hub)
    } catch {
      return block("page_unavailable")
    }
    s = fresh(ctx, run, s.plan.revision)
    if (!s.generation || s.restarting) return block("restart_pending", "pending")
  }
  const stamp = observation(s)
  const required = s.selected.flatMap((w) => w.inputs ?? [])
  const inspected = s.c.inputs?.length ? await check(s, "inspect") : undefined
  if (required.some((k) => !inspected?.configured?.includes(k))) return block("missing_tool_input")
  const toolReceipt = toolStamp(s, inspected?.revision)
  const confirmed = (id: string) =>
    run.proof?.some(
      (p) =>
        p.id === id &&
        p.revision === proofRevision(s, id) &&
        p.tool === toolReceipt &&
        p.until > Date.now(),
    ) ?? false
  // The outcome tool can itself need the provider or appearance. Authorize
  // that prerequisite first, then run every check against the new state.
  const activation =
    s.checks.find((t) => {
      if (t.kind !== "appearance") return false
      const pack = s.manifest.dashboard?.appearance?.packs?.find((p) => p.id === t.pack)
      return (
        !pack ||
        appearanceSlots.some(
          (slot) => pack[slot] && s.appearance?.selection[slot] !== run.plugin + ":" + pack[slot],
        )
      )
    }) ??
    s.checks.find(
      (t) => t.kind === "provider" && (!s.providers.get(t.id)?.active || !confirmed(t.id)),
    )
  if (activation) {
    if (run.state === "uncertain") return block("check_receipt")
    const latest = fresh(ctx, run, s.plan.revision)
    if (latest.restarting || stamp !== observation(latest)) return block("runtime_changed")
    return ask(ctx, run, latest, "check/" + activation.id, toolReceipt)
  }
  const checks = s.checks.filter((t) => t.kind === "tool").map((t) => t.id)
  const tool = checks.length ? await check(s, "verify", { checks }) : undefined
  if (tool && toolReceipt && toolStamp(s, tool.revision) !== toolReceipt)
    return block("stale_tool_revision")
  const results = s.checks.map((t) => {
    const pass =
      t.kind === "tool"
        ? tool?.values?.[t.field] === t.equals
        : t.kind === "owner" || t.kind === "provider"
          ? confirmed(t.id)
          : true
    return { id: t.id, state: pass ? "passed" : t.kind === "tool" ? "failed" : "pending" }
  })
  if (toolReceipt && toolStamp(s, (await check(s, "inspect")).revision) !== toolReceipt)
    return block("stale_tool_revision")
  await check(s, "readback")
  const latest = fresh(ctx, run, s.plan.revision)
  if (latest.restarting || stamp !== observation(latest)) return block("runtime_changed")
  if (results.some((r) => r.state === "failed")) {
    const failures = results.filter((r) => r.state === "failed").map((r) => r.id)
    const changed = JSON.stringify(failures) !== JSON.stringify(run.failures)
    run.failures = failures
    if ((run.state !== "failed" || changed) && run.state !== "uncertain")
      checkpoint(ctx, run, "failed", "outcome_failed")
    return reply({ state: "failed", run: run.id, code: run.code, results, next: "repair" })
  }
  delete run.failures
  const pending = results.find((r) => r.state === "pending")
  if (pending && run.state === "uncertain") return block("check_receipt")
  if (pending) return ask(ctx, run, s, "check/" + pending.id, toolReceipt)
  delete run.request
  checkpoint(ctx, run, "ready", "verified")
  return reply({
    state: "ready",
    run: run.id,
    workflows: s.plan.workflows,
    results,
    revision: s.plan.revision,
  })
}

async function agent(ctx: SetupContext, id: string, b: Record<string, unknown>) {
  const { db, user } = ctx
  const { action, sessionId } = b
  if (
    typeof action !== "string" ||
    !["plan", "inspect", "apply", "pause", "resume", "request", "verify"].includes(action)
  )
    refuse("invalid_action", 400)
  if (
    sessionId !== undefined &&
    (typeof sessionId !== "string" || !/^ses_[\w-]{1,128}$/.test(sessionId))
  )
    refuse("invalid_session", 400)
  const goals = selected(b.workflows)
  const row = db.installedPlugin(user.id, id)
  if (!row) refuse("not_installed", 404)
  let run = deliveries(db, user.id).find(
    (r) => r.plugin === id && r.installation === installationOf(row),
  )
  if (
    action === "plan" &&
    sessionId &&
    run &&
    !b.run &&
    (run.until <= Date.now() || (run.state === "ready" && (run.session !== sessionId || goals)))
  )
    run = undefined
  if (b.run !== undefined && b.run !== run?.id) refuse("stale_run")
  if (run && sessionId && run.session !== sessionId) refuse("wrong_session")
  if (run && goals && JSON.stringify(goals) !== JSON.stringify(run.workflows))
    refuse("workflow_change")
  const s = snapshot(db, user, id, run?.workflows ?? goals)
  if (!run && action === "plan" && sessionId && (!s.plan.problems.length || correctable(s))) {
    if (!(await ctx.live(sessionId)) || !ctx.current()) refuse("invalid_session", 403)
    const concurrent = deliveries(db, user.id).find(
      (r) => r.plugin === id && r.installation === installationOf(row),
    )
    if (concurrent && concurrent.until > Date.now() && concurrent.state !== "ready")
      refuse("stale_run")
    if (s.plan.revision !== snapshot(db, user, id, goals).plan.revision) refuse("stale_revision")
    run = openDelivery(db, row, sessionId, undefined, goals)
  }
  if (run?.state === "pending" && run.request && !requestCurrent(s, run.request)) {
    run.outcome = { id: run.request.id, result: "expired_or_changed" }
    delete run.request
    checkpoint(ctx, run, "paused", "request_expired_or_changed")
  }
  const operation = installationState(db, user.id, run?.operation)
  const problems = s.plan.problems.slice()
  if (operation !== "completed") problems.push("installation_" + operation)
  if (!run) problems.push("session_required")
  if (run && run.until <= Date.now()) problems.push("run_expired")
  const repair = correctable(s, problems)
  const structuredPatch = record(b.patch) && ("inputs" in b.patch || "resetInputs" in b.patch)
  if (action === "plan")
    return reply({
      ...s.plan,
      problems,
      run: run?.id,
      operation: run?.operation,
      state: problems.length ? "blocked" : run?.state === "pending" ? "pending" : "planned",
      progress: run?.state === "ready" ? "previously_verified" : (run?.attention ?? run?.state),
      code: run?.code,
      outcome: run?.outcome,
      next:
        (repair ? undefined : problems[0]) ??
        (run?.state === "pending" && run.request
          ? "await_owner"
          : run?.state === "paused" || run?.state === "blocked"
            ? "resume"
            : run?.state === "uncertain"
              ? run.request
                ? "check_receipt"
                : "inspect"
              : repair
                ? "correct_invalid_settings"
                : s.plan.missing.length
                  ? "resolve_inputs"
                  : "verify"),
    })
  if (!run) refuse(problems[0] ?? "session_required")
  if (action === "pause") {
    checkpoint(ctx, run, "paused", interruptDelivery(run, "paused"))
    return reply({ state: "paused", run: run.id })
  }
  if (problems.length && action === "verify" && run.state === "ready")
    return verificationIssue(ctx, run, problems[0]!)
  const correction = repair && ((action === "apply" && !structuredPatch) || action === "resume")
  if (problems.length && !correction)
    return reply({
      state: operation === "running" ? "pending" : "blocked",
      code: problems[0],
      run: run.id,
      next: "plan",
    })
  if (run.state === "pending" && run.request)
    return reply({
      state: "pending",
      run: run.id,
      request: run.request.id,
      input: run.request.input,
      next: "await_owner",
    })
  if ((run.state === "paused" || run.state === "blocked") && action !== "resume")
    return reply({ state: "blocked", code: run.code, run: run.id, next: "resume" })
  if (!(await ctx.live(run.session))) refuse("invalid_session", 403)
  const now = fresh(ctx, run, s.plan.revision, correction)
  if (action === "inspect") return structured(ctx, run, now)
  if (action === "resume") {
    if (run.state !== "paused" && run.state !== "blocked" && run.state !== "failed")
      refuse("cannot_resume")
    if (run.code === "continuation_budget") refuse("continuation_budget")
    if (run.code === "inspect_before_retry") {
      checkpoint(ctx, run, "uncertain", "inspect_before_retry")
      return reply({ state: "resumed", run: run.id, next: "inspect" })
    }
    checkpoint(ctx, run, "work", "resumed")
    return reply({ state: "resumed", run: run.id, next: "plan" })
  }
  if (run.state === "uncertain" && (action !== "verify" || run.code === "inspect_before_retry"))
    return reply({
      state: "blocked",
      run: run.id,
      code: run.code,
      next: run.request ? "check_receipt" : "inspect",
    })
  if (action === "apply") {
    if (b.revision !== s.plan.revision) refuse("stale_revision")
    return structuredPatch
      ? structured(ctx, run, now, b.patch)
      : applySettings(ctx, run, s.plan.revision, b.patch)
  }
  if (action === "request") {
    if (
      !sessionId ||
      typeof b.input !== "string" ||
      (!b.input.startsWith("vault/") && !b.input.startsWith("config/"))
    )
      refuse("invalid_request", 400)
    return ask(ctx, run, now, b.input)
  }
  return verify(ctx, run, now)
}

export async function handleConfiguration(req: Request, id: string | undefined, ctx: SetupContext) {
  try {
    if (!ctx.current()) refuse("unauthorized", 403)
    if (req.method === "GET" && !id)
      return await answerRequest(ctx, new URL(req.url).searchParams.get("session"), null)
    if (req.method !== "POST" || !req.headers.get("content-type")?.startsWith("application/json"))
      refuse("invalid_request", 400)
    const body: unknown = await readBoundedJson(req, 65536)
    if (!record(body) || !ctx.current()) refuse("invalid_request", 400)
    if (!id) return await answerRequest(ctx, body.session, body)
    return await agent(ctx, id, body)
  } catch (e) {
    const code = e instanceof HttpError ? e.code : "configuration_unavailable"
    const failed = code === "check_failed"
    return reply(
      { state: failed ? "failed" : "blocked", code, next: failed ? "repair" : "plan" },
      e instanceof HttpError ? e.status : 409,
    )
  }
}
