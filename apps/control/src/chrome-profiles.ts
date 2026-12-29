import type {
  ChromeBinding,
  ChromeOperation,
  ChromeProfile,
  Db,
} from "@open-bot/db"
import {
  assertLocal,
  dormant,
  enabled,
  helper,
  launchArgs,
  profileEpoch,
  refuse,
} from "./chrome-binding"
import { desktopLoginHeld, registerProfileLogin } from "./desktop-login"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import {
  cancelScreenWait,
  drainScreenWaiters,
  ensureInner,
  lockUser,
  screenRuntime,
  type ScreenRuntime,
  vncViewPath,
} from "./screens"
import { withSessionSendLock } from "./session-send-lock"
export { profileEpoch }

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
type Data = Record<string, unknown>
type Context = {
  db: Db
  owner: string
  thread: string
  browser: string
  runtime: ScreenRuntime
}
function authorized({ db, owner, browser }: Context) {
  const user = db.userById(owner)
  const session = db.sessionByHash(browser)
  if (
    !user ||
    user.disabled ||
    user.mustChangePassword ||
    !session ||
    session.userId !== owner ||
    session.expiresAt <= Date.now()
  )
    refuse("forbidden")
  assertLocal(db, owner)
}

export function profileLabel(value: unknown) {
  if (typeof value !== "string" || /[\p{Cc}\p{Bidi_Control}]/u.test(value))
    refuse("invalid_label")
  const label = value.normalize("NFKC").trim()
  const normalized = label.toLowerCase()
  if (
    !label ||
    label.length > 40 ||
    ["default", "par défaut"].includes(normalized)
  )
    refuse("invalid_label")
  return { label, normalized }
}

async function command(
  runtime: ScreenRuntime,
  owner: string,
  ...args: string[]
) {
  try {
    return (await runtime.run(owner, "opencode", helper, args)).trim()
  } catch (e) {
    const code =
      e instanceof HttpError && e.code === "screen_image"
        ? "update_required"
        : e instanceof Error &&
            /^(profile_busy|profile_unavailable|screen_held|screen_busy|stale_binding|browser_unverified|profile_storage)$/.test(
              e.message,
            )
          ? e.message
          : "browser_unverified"
    refuse(code)
  }
}

export async function profileList(
  db: Db,
  owner: string,
  thread: string,
  runtime = screenRuntime,
) {
  if (!enabled(owner)) return { enabled: false }
  assertLocal(db, owner)
  const b = db.chrome.binding(owner, thread)
  const operation =
    b?.operationId && b.phase === "login"
      ? db.chrome.operation(owner, b.operationId)
      : undefined
  const rows = db.chrome.bindings(owner)
  const profiles = db.chrome
    .list(owner)
    .map(({ id, label, state, revision, checkedAt }) => {
      const assigned = rows.filter((row) => row.selected === id)
      return {
        id,
        label,
        state,
        revision,
        checkedAt: checkedAt ?? undefined,
        bindings: assigned.map((row) => row.sessionId),
        inUse: assigned.find((row) => row.phase !== "idle")?.sessionId,
      }
    })
  const live = b?.phase === "live"
  const empty =
    (!b || live) &&
    !!db.threadScreen(owner, thread) &&
    (await command(runtime, owner, "empty", thread, b?.epoch ?? "legacy").catch(
      () => "unknown",
    )) === "empty"
  return {
    enabled: true,
    sessionId: thread,
    blocked: b?.phase === "blocked",
    generation: b?.generation ?? 0,
    selected:
      b && ["paused", "blocked", "switching"].includes(b.phase)
        ? "paused"
        : (b?.selected ?? "default"),
    profiles,
    empty,
    path: live ? vncViewPath(thread) + "&epoch=" + b.epoch : undefined,
    login:
      operation && operation.purpose !== "question"
        ? {
            id: operation.id,
            expiresAt: operation.expiresAt,
            profileId: operation.target,
          }
        : undefined,
  }
}

async function freeWriter(c: Context, id: string) {
  const { db, owner, thread, runtime } = c
  if (id === "default") return
  const writer = db.chrome
    .bindings(owner)
    .find(
      (row) =>
        row.selected === id && row.phase !== "idle" && row.sessionId !== thread,
    )
  if (!writer) return
  if (
    writer.phase !== "live" ||
    (await command(runtime, owner, "status", writer.sessionId)) !== "absent"
  )
    refuse("profile_busy")
  dormant(db, owner, writer.sessionId)
}

function verifyQuestion(c: Context, op: ChromeOperation) {
  const q = c.db.threadQuestion(c.owner, c.thread)
  if (op.purpose === "question") {
    if (
      !q ||
      q.id !== op.id ||
      q.state !== "pending" ||
      q.expiresAt <= Date.now()
    )
      refuse()
  } else if (
    desktopLoginHeld(c.owner, c.thread) ||
    (q && ["pending", "answered", "sending"].includes(q.state))
  )
    refuse("screen_busy")
}

async function stopScreen(c: Context, expected: string, release = false) {
  const { runtime, owner, thread, db } = c
  const before = await command(runtime, owner, "status", thread)
  if (before !== "absent") {
    if (before !== expected && !(before === "crashed" && !release)) refuse()
    await runtime.run(owner, "opencode", "/opt/open-bot/screen-down.sh", [
      thread,
      release ? "--release" : "--expect",
      expected,
    ])
  }
  const result = await runtime.run(
    owner,
    "computer",
    "/opt/open-bot/vnc-down.sh",
    [thread, "--verify"],
  )
  if (result.trim() !== "stopped") refuse("update_required")
  if ((await command(runtime, owner, "status", thread)) !== "absent")
    refuse("browser_unverified")
  db.clearThreadScreen(owner, thread)
  cancelScreenWait(owner, thread)
}

function paused(b: ChromeBinding): ChromeBinding {
  return {
    ...b,
    selected: "paused",
    phase: "paused",
    generation: b.generation + 1,
    epoch: crypto.randomUUID(),
    operationId: null,
  }
}

async function edit(
  c: Context,
  op: ChromeOperation,
  profile: ChromeProfile,
  name?: ReturnType<typeof profileLabel>,
) {
  const { db, owner, runtime } = c
  if (name) {
    db.atomic(() => {
      db.chrome.begin(op)
      db.chrome.update({ ...profile, ...name })
      db.chrome.mark(owner, op.id, "complete")
    })
    return
  }
  const bindings = db.chrome
    .bindings(owner)
    .filter((row) => row.selected === profile.id)
  if (bindings.some((row) => row.phase !== "idle")) refuse("profile_busy")
  db.atomic(() => {
    db.chrome.begin(op)
    for (const row of bindings) db.chrome.bind(paused(row))
    db.chrome.update({ ...profile, state: "deleting" })
  })
  try {
    await command(runtime, owner, "delete", profile.id, profile.nonce)
    db.atomic(() => {
      db.chrome.remove(owner, profile.id)
      db.chrome.mark(owner, op.id, "complete")
    })
  } catch (error) {
    db.chrome.mark(owner, op.id, "failed")
    throw error
  }
}

// All admission, including a question claim, uses prompt -> owner screen lock
// order. Never hold either across a human step.
async function transition(c: Context, input: Data, hub?: EventHub) {
  const { db, owner, thread, runtime, browser } = c
  authorized(c)
  const { action, operationId, generation } = input
  if (
    typeof action !== "string" ||
    ![
      "create",
      "switch",
      "check",
      "release",
      "rename",
      "delete",
      "question",
    ].includes(action) ||
    typeof operationId !== "string" ||
    !uuid.test(operationId) ||
    !Number.isSafeInteger(generation)
  )
    refuse()
  const isQuestion = action === "question"
  const create = action === "create" || (isQuestion && input.id === "create")
  const login = isQuestion || create || action === "check"
  const fingerprint = new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        thread,
        action,
        generation,
        input.id,
        input.label,
        input.revision,
        input.skipConfirmation,
        browser,
      ]),
    )
    .digest("hex")
  const prior = db.chrome.operation(owner, operationId)
  if (prior) {
    if (
      prior.fingerprint !== fingerprint ||
      !["complete", "login"].includes(prior.state) ||
      isQuestion
    )
      refuse()
    return
  }
  const source = db.chrome.binding(owner, thread)
  if (
    (source?.generation ?? 0) !== generation ||
    (isQuestion && (source?.epoch ?? "") !== input.expectedEpoch)
  )
    refuse()
  const releasing = action === "release"
  const target = create ? crypto.randomUUID() : releasing ? "paused" : input.id
  if (
    typeof target !== "string" ||
    !(
      uuid.test(target) ||
      target === "default" ||
      (releasing && target === "paused")
    )
  )
    refuse()
  const profile = db.chrome.profile(owner, target)
  if (
    !releasing &&
    !create &&
    target !== "default" &&
    (!profile || profile.revision !== input.revision)
  )
    refuse()
  const name =
    create || action === "rename" ? profileLabel(input.label) : undefined
  if (
    name &&
    db.chrome
      .list(owner)
      .some((p) => p.id !== target && p.normalized === name.normalized)
  )
    refuse("duplicate_label")
  const op: ChromeOperation = {
    userId: owner,
    sessionId: thread,
    source: source?.selected ?? "default",
    target,
    generation: Number(generation),
    id: operationId,
    purpose: action,
    state: "reserved",
    fingerprint,
    expiresAt: Date.now() + 900000,
  }
  if (action === "rename" || action === "delete") {
    if (!profile || (profile.state === "deleting" && action !== "delete"))
      refuse()
    if (action === "delete" && input.label !== profile.label)
      refuse("invalid_label")
    await edit(c, op, profile, name)
    return
  }
  if (source && ["login", "switching"].includes(source.phase))
    refuse("screen_busy")
  if (
    profile &&
    profile.state !== "ready" &&
    !(action === "check" && profile.state === "review")
  )
    refuse("needs_review")
  if (action === "check" && !profile) refuse()
  verifyQuestion(c, op)
  const busy = await runtime.busy(owner, db)
  if (!busy || busy.includes(thread)) refuse("screen_busy")
  await command(runtime, owner, "idle", thread)
  const status = await command(runtime, owner, "status", thread)
  const cold = status === "absent"
  if (
    input.skipConfirmation !== undefined &&
    (input.skipConfirmation !== true ||
      action !== "switch" ||
      (await command(runtime, owner, "empty", thread, status)) !== "empty")
  )
    refuse()
  if (!cold && status !== "crashed" && status !== (source?.epoch ?? "legacy")) {
    // A crash can leave an earlier writer running after a reservation.
    // Only an explicit, epoch-checked release may retire that writer.
    if (
      !releasing ||
      source?.phase !== "blocked" ||
      !(uuid.test(status) || status === "legacy")
    )
      refuse()
  }
  if (!releasing) {
    await freeWriter(c, target)
    if (profile && (cold || target !== source?.selected))
      await command(runtime, owner, "check", profile.id, profile.nonce)
  }
  authorized(c)
  verifyQuestion(c, op)
  const next: ChromeBinding = {
    userId: owner,
    sessionId: thread,
    selected: target,
    generation: Number(generation) + 1,
    epoch: crypto.randomUUID(),
    phase: "switching",
    operationId,
  }
  db.atomic(() => {
    db.chrome.begin(op)
    if (create && name)
      db.chrome.add({
        userId: owner,
        id: target,
        nonce: crypto.randomUUID(),
        ...name,
        revision: 1,
        state: "pending",
        checkedAt: null,
      })
  })
  let reserved = false
  try {
    if (create)
      await command(
        runtime,
        owner,
        "create",
        target,
        db.chrome.profile(owner, target)!.nonce,
      )
    authorized(c)
    verifyQuestion(c, op)
    db.chrome.bind(next)
    reserved = true
    cancelScreenWait(owner, thread)
    if (releasing) {
      await stopScreen(c, status, true)
      db.atomic(() => {
        db.chrome.bind({ ...next, phase: "paused", operationId: null })
        db.chrome.mark(owner, op.id, "complete")
      })
      return
    }
    const args = launchArgs(db, next, login ? operationId : undefined)
    await ensureInner(db, owner, thread, runtime, undefined, {
      args,
      switchLive: !cold && status !== "crashed",
    })
    if ((await command(runtime, owner, "status", thread)) !== next.epoch)
      refuse()
    authorized(c)
    verifyQuestion(c, op)
    if (!login && !cold && status !== "crashed")
      await command(runtime, owner, "publish", thread, next.epoch)
    db.atomic(() => {
      db.chrome.bind({
        ...next,
        phase: login ? "login" : "live",
        operationId: login ? operationId : null,
      })
      db.chrome.mark(owner, operationId, login ? "login" : "complete")
    })
    if (login && !isQuestion)
      registerProfileLogin(
        db,
        hub!,
        {
          id: operationId,
          userId: owner,
          threadId: thread,
          expiresAt: op.expiresAt,
        },
        browser,
      )
  } catch (error) {
    const actual = reserved
      ? await command(runtime, owner, "status", thread).catch(() => "unknown")
      : status
    const unchanged = actual === status && status !== "crashed"
    db.atomic(() => {
      if (reserved) {
        if (unchanged) {
          if (source) db.chrome.bind(source)
          else db.chrome.forget(owner, thread)
        } else db.chrome.bind({ ...next, phase: "blocked" })
      }
      const candidate = db.chrome.profile(owner, target)
      if (candidate && (create || (login && !unchanged)))
        db.chrome.update({ ...candidate, state: "review" })
      db.chrome.mark(owner, operationId, "failed")
    })
    if (
      error instanceof HttpError &&
      /^(profile_busy|profile_unavailable|screen_held|screen_busy|stale_binding|browser_unverified|profile_storage)$/.test(
        error.message,
      )
    )
      refuse(error.message)
    if (
      error instanceof HttpError &&
      [
        "screen_capacity",
        "profile_busy",
        "screen_held",
        "screen_busy",
        "profile_storage",
        "update_required",
      ].includes(error.code)
    )
      throw error
    refuse("browser_unverified")
  }
}

function underLock(c: Context, input: Data, hub?: EventHub) {
  return withSessionSendLock(c.owner, c.thread, () =>
    lockUser(c.owner, () => transition(c, input, hub)),
  )
}

export async function changeProfile(
  db: Db,
  hub: EventHub,
  owner: string,
  thread: string,
  browser: string,
  input: Data,
  runtime = screenRuntime,
) {
  if (
    input.action === "question" ||
    Object.keys(input).some(
      (k) =>
        ![
          "action",
          "sessionId",
          "label",
          "revision",
          "generation",
          "id",
          "operationId",
          "skipConfirmation",
        ].includes(k),
    )
  )
    refuse()
  const context = { db, owner, thread, browser, runtime }
  await underLock(context, input, hub)
  authorized(context)
  if (input.action === "release")
    void drainScreenWaiters(db, owner, runtime, hub)
  return profileList(db, owner, thread, runtime)
}

export async function claimGoogleProfile(
  db: Db,
  owner: string,
  thread: string,
  id: string,
  browser: string,
  input: Data,
  runtime = screenRuntime,
) {
  if (
    !profileEpoch(db, owner, thread) &&
    !input.profileExpectedEpoch &&
    (input.profileId === undefined || input.profileId === "default")
  )
    return ""
  await underLock(
    { db, owner, thread, browser, runtime },
    {
      action: "question",
      operationId: id,
      id: input.profileId,
      label: input.profileLabel,
      revision: input.profileRevision,
      generation: input.profileGeneration,
      expectedEpoch: input.profileExpectedEpoch,
    },
  )
  return profileEpoch(db, owner, thread)
}

export async function settleGoogleProfile(
  db: Db,
  owner: string,
  thread: string,
  id: string,
  epoch: string,
  confirmed: boolean,
  browser?: string,
  runtime = screenRuntime,
) {
  if (!epoch) return !profileEpoch(db, owner, thread)
  return lockUser(owner, async () => {
    const b = db.chrome.binding(owner, thread)
    const op = db.chrome.operation(owner, id)
    if (!b || !op || op.sessionId !== thread || b.epoch !== epoch)
      return !confirmed && (!b || b.operationId !== id)
    if (op.state === "complete" || op.state === "failed")
      return !confirmed || op.state === "complete"
    if (b.operationId !== id || b.phase !== "login") return false
    const profile = db.chrome.profile(owner, b.selected)
    if (
      !confirmed &&
      b.selected === "default" &&
      ["absent", "crashed"].includes(
        await command(runtime, owner, "status", thread),
      )
    ) {
      await stopScreen({ db, owner, thread, runtime, browser: "" }, epoch)
      db.atomic(() => {
        db.chrome.bind({ ...b, phase: "idle", operationId: null })
        db.chrome.mark(owner, id, "failed")
      })
      return true
    }
    if (confirmed || b.selected === "default") {
      if (confirmed) assertLocal(db, owner)
      if ((await command(runtime, owner, "status", thread)) !== epoch)
        return false
      if (confirmed) {
        const context = { db, owner, thread, browser: browser ?? "", runtime }
        authorized(context)
        if (op.expiresAt <= Date.now()) refuse()
        if (op.purpose === "question") verifyQuestion(context, op)
      }
      await command(runtime, owner, "publish", thread, epoch)
    } else {
      await stopScreen({ db, owner, thread, runtime, browser: "" }, epoch)
    }
    db.atomic(() => {
      if (profile)
        db.chrome.update({
          ...profile,
          state: confirmed ? "ready" : "review",
          checkedAt: confirmed ? Date.now() : profile.checkedAt,
        })
      db.chrome.bind({
        ...b,
        phase: confirmed || !profile ? "live" : "idle",
        operationId: null,
      })
      db.chrome.mark(owner, id, confirmed ? "complete" : "failed")
    })
    return true
  })
}

// Control can die between reserving the directory and recording a sign-in
// hold. A recovered operation must never submit a form or dispatch a turn.
export function recoverChromeProfiles(db: Db) {
  db.atomic(() => {
    for (const op of db.chrome.unfinished()) {
      const { userId: owner, sessionId: thread } = op
      const row = db.chrome.binding(owner, thread)
      if (op.state === "login" && desktopLoginHeld(owner, thread)) continue
      if (row?.operationId === op.id)
        db.chrome.bind({ ...row, phase: "blocked" })
      const target = db.chrome.profile(owner, op.target)
      if (
        target &&
        (target.state === "pending" ||
          (row?.operationId === op.id &&
            ["check", "question"].includes(op.purpose)))
      )
        db.chrome.update({ ...target, state: "review" })
      db.chrome.mark(owner, op.id, "failed")
    }
  })
}
