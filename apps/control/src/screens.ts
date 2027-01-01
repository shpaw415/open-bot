import { tabStreams } from "./tab-stream"
import { keyVerificationRule } from "../../../packages/message-sync/plugin-key"
import { bloodAvailability } from "./blood"
import {
  assertLocal,
  dormant,
  helper,
  launchArgs,
  profileEpoch,
  refuse,
} from "./chrome-binding"
import type { Db } from "@open-bot/db"
import { desktopExec, endpoint, opencodeExec } from "./docker"
import { maxThreadScreens } from "./env"
import type { EventHub, HubEvent } from "./events"
import { HttpError } from "./http-error"
import { emittedAtSentence } from "./internal-prompt"
import { lostDesktopProcesses } from "./processes"
import { parseSessionStatusMap } from "./session-state"
import { enqueueDelegationMessage } from "./thread-queue-enqueue"

// A replacement the thread has not been told about yet: owed from the loss
// itself, delivered by whichever allocation finally replaces the screen.
// In between the allocation can be refused (capacity) or fail after the
// browser had started (a readiness timeout) — the next ensure then finds
// the screen "already there", or without the receipt that proved the loss.
const pendingReplacement = new Map<
  string,
  { replaced: NonNullable<EnsuredScreen["replaced"]>; since: number }
>()
// Tombstones already named in a thread's notice: a later restart's notice
// lists only what that restart killed. In memory — a control-plane restart
// may repeat an announcement once.
const announcedLost = new Map<string, number>()
const ANNOUNCED_KEEP_MS = 7 * 24 * 3_600_000

export const DISPLAY_MIN = 2
export const DISPLAY_MAX = 9

const chains = new Map<string, Promise<unknown>>()
const inflight = new Map<string, Promise<ThreadScreenView>>()
const provisionStates = new Map<string, ScreenProvisionState>()
const capacitySnapshots = new Map<
  string,
  { snapshot: ScreenCapacitySnapshot; at: number }
>()

// An allocation receipt stuck in `allocating` older than this (control
// restart, dead screen-up) is read-time settled to failed (#263/#264):
// waitScreenReady itself gives up at 20 s, so 90 s without `ready` means
// the allocation never completed.
export const ALLOCATION_SETTLE_MS = 90_000

export type ScreenCapacitySnapshot = {
  limit: number
  active: number
  held: number
  unverified: boolean
  reason: "occupied" | "status_unverified"
}

export type ScreenWaitQueueReceipt = {
  queuedAt: number
  deadlineAt: number
  position: number
}

export type ScreenProvisionState = {
  sessionId: string
  state: "unallocated" | "allocating" | "ready" | "held" | "capacity" | "failed"
  updatedAt: number
  code?: string
  message?: string
  capacity?: ScreenCapacitySnapshot
  waitQueue?: ScreenWaitQueueReceipt
  // What an `allocating` receipt waits for (#305): the moment the
  // allocation started, the step it has reached, and how many screen
  // operations of the same user were ahead of it when it was admitted.
  since?: number
  step?: ScreenAllocationStep
  queuedAhead?: number
  waitingSeconds?: number
}

export type ScreenAllocationStep =
  | "queued"
  | "starting"
  | "readiness"
  | "replacing"

export function screenProvisionState(
  userId: string,
  sessionId: string,
): ScreenProvisionState {
  const key = `${userId}\0${sessionId}`
  const state = provisionStates.get(key) ?? {
    sessionId,
    state: "unallocated" as const,
    updatedAt: 0,
  }
  const settled = settleProvisionState(
    state,
    Array.from(inflight.keys()).some((k) => k.startsWith(key + "\0")),
    Date.now(),
  )
  if (settled.state === "capacity") {
    const snap = capacitySnapshots.get(key)
    if (snap) return { ...settled, capacity: snap.snapshot }
  }
  if (settled.state === "allocating" && typeof settled.since === "number")
    return {
      ...settled,
      waitingSeconds: Math.max(
        0,
        Math.round((Date.now() - settled.since) / 1000),
      ),
    }
  return settled
}

// Read-time settle, pure for tests: an allocation that never reached ready
// and has nothing inflight settles to failed with the stuck age (#263/#264).
export function settleProvisionState(
  state: ScreenProvisionState,
  inflight: boolean,
  now: number,
): ScreenProvisionState {
  if (
    state.state === "allocating" &&
    !inflight &&
    now - state.updatedAt > ALLOCATION_SETTLE_MS
  ) {
    return {
      ...state,
      state: "failed",
      code: "screen_allocation_stuck",
      message: `allocation started ${Math.round((now - state.updatedAt) / 1000)}s ago but never reached ready — re-run ob-thread screen ${state.sessionId} --ensure to retry`,
    }
  }
  return state
}

async function persistProvisionState(
  userId: string,
  state: ScreenProvisionState,
) {
  await opencodeExec(userId, [
    "sh",
    "-c",
    'dir=/home/agent/.open-bot/screens-state; mkdir -p "$dir"; umask 077; tmp=$(mktemp "$dir/.state.XXXXXX") || exit; printf "%s" "$2" > "$tmp" && mv -f "$tmp" "$dir/$1.json"',
    "sh",
    state.sessionId,
    JSON.stringify(state),
  ])
}

// The on-disk receipt outlives the control process and is what agents and
// humans read (`ob-thread screen`, screens-state). Every state the allocator
// leaves in memory is persisted too: until it was, eviction, release and
// stop only changed the map, and 58 receipts read "ready" over 3 live
// displays (#289).
async function downgradeScreen(
  runtime: Pick<ScreenRuntime, "persist">,
  userId: string,
  sessionId: string,
  code: string,
  message?: string,
): Promise<ScreenProvisionState> {
  const state: ScreenProvisionState = {
    sessionId,
    state: "unallocated",
    code,
    updatedAt: Date.now(),
    ...(message ? { message } : {}),
  }
  provisionStates.set(`${userId}\0${sessionId}`, state)
  capacitySnapshots.delete(`${userId}\0${sessionId}`)
  await runtime.persist(userId, state).catch(() => {})
  return state
}

// A stored allocation whose session dropped off the live listing has lost
// its screen (crash, container restart, desktop-side teardown) while its
// receipt still says ready. The loss must hold across SCREEN_LOST_GRACE_MS
// on two separate ensures before it is retired: a screen that is merely
// starting is unlisted for a few seconds and must never be downgraded.
export const SCREEN_LOST_GRACE_MS = 120_000
const unlistedSince = new Map<string, number>()

export async function reconcileLostScreens(
  db: Db,
  userId: string,
  listed: { sessionId: string }[],
  now: number,
  runtime: Pick<ScreenRuntime, "persist">,
): Promise<string[]> {
  const lost: string[] = []
  for (const row of db.threadScreens(userId)) {
    const key = `${userId}\0${row.sessionId}`
    if (listed.some((item) => item.sessionId === row.sessionId)) {
      unlistedSince.delete(key)
      continue
    }
    const since = unlistedSince.get(key)
    if (since === undefined) {
      unlistedSince.set(key, now)
      continue
    }
    if (now - since < SCREEN_LOST_GRACE_MS) continue
    unlistedSince.delete(key)
    db.clearThreadScreen(userId, row.sessionId)
    await downgradeScreen(
      runtime,
      userId,
      row.sessionId,
      "screen_lost",
      `The display process behind this allocation is gone. Request ob-thread screen ${row.sessionId} --ensure to allocate a new one.`,
    )
    lost.push(row.sessionId)
  }
  return lost
}

export function screenProvisionLine(userId: string, sessionId: string): string {
  const state = screenProvisionState(userId, sessionId)
  const prefix = `This thread's screen id (also your session id, for ob-thread --from) is ${sessionId}.`
  const waitHint =
    state.state === "capacity" && state.waitQueue
      ? ` A bounded wait is queued (position ${state.waitQueue.position}, until ${new Date(state.waitQueue.deadlineAt).toISOString()}); you will be notified automatically when a slot frees without taking another thread's screen.`
      : ""
  const detail =
    state.state === "allocating"
      ? 'Screen allocation is in progress (a cold relaunch can take about a minute; browser CLIs wait for it boundedly and exit 3 with state "provisioning" when it is still not up — rerun the same command once after ~30s, never switch screens).'
      : `Screen is ${state.state}${state.code ? ` (${state.code})` : ""}${state.message ? `: ${state.message}` : "."}${waitHint}`
  return `${prefix} ${detail} Inspect with ob-thread screen ${sessionId}; request authoritative recovery with ob-thread screen ${sessionId} --ensure. Do not guess a display, port, or another thread's screen.`
}

// Probe the running image, including the persistent CLI volume. Never cache
// across sleep/replacement or start a container to discover a capability.
export async function browserModes(userId: string) {
  const lazy = process.env.OPEN_BOT_LAZY_SCREENS === "1"
  const blood = bloodAvailability()
  let compatible = false
  if (lazy || blood === "ready") {
    try {
      const result = await opencodeExec(userId, ["/opt/open-bot/browser-v1"], 2000)
      compatible = result.code === 0 && result.stdout.trim() === "v1"
    } catch { /* Old, stopped or busy desktop. Keep eager behavior. */ }
  }
  return {
    screens: !lazy ? "eager" : compatible ? "lazy" : "incompatible",
    blood: blood === "ready" && !compatible ? "incompatible" : blood,
  }
}

export function lazyScreenLine(sessionId: string, hold: "held" | "free" | "unverified") {
  return [
    vncSystemLine(sessionId),
    "The screen starts on first use. Never assume it is ready. Exit 3 means wait and retry the same request. Do not replay uncertain input.",
    hold === "held" ? holdSystemLine() : hold === "unverified" ?
      "Hold status unknown. Verify release before any input." : "",
  ].filter(Boolean).join(" ")
}

export async function provisionScreenPrompt(
  db: Db,
  userId: string,
  sessionId: string,
  budgetMs = 4000,
  runtime = screenRuntime,
  hub?: EventHub,
  options: {
    cron?: boolean
    modes?: typeof browserModes
    checkHold?: typeof screenHeldBounded
  } = {},
): Promise<string> {
  const { modes = browserModes, checkHold = screenHeldBounded, cron } = options
  const choice = await modes(userId)
  const hint = choice.blood === "ready"
    ? ` For plain reads use authorized HTTP first. For self-contained HTML drafts and extraction pipe HTML to ob-blood --session ${sessionId} screenshot|text|links|markdown. No secrets or network. Use Chrome for live sites, interaction and final frame QA. Follow the desktop skill for fallback.`
    : ""
  if (choice.screens === "lazy") {
    const hold = await checkHold(userId, sessionId)
    return screenPromptContext(db, userId, sessionId, lazyScreenLine(sessionId, hold) + hint)
  }
  if (cron) {
    const screen = await ensureThreadScreen(db, userId, sessionId, runtime, hub)
    return screenPromptContext(db, userId, sessionId, screen.system + hint)
  }
  // A fresh prompt cancels any superseded wait before re-evaluating capacity.
  cancelScreenWait(userId, sessionId)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const screen = await Promise.race([
      ensureThreadScreen(db, userId, sessionId, runtime, hub ?? registeredScreenHub).catch(
        (error: unknown) => {
          if (error instanceof HttpError && error.code === "screen_capacity") {
            enqueueScreenWait(db, userId, sessionId, {
              runtime,
              hub: hub ?? registeredScreenHub,
            })
          }
          return null
        },
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs)
      }),
    ])
    return screenPromptContext(
      db,
      userId,
      sessionId,
      (screen?.system ?? screenProvisionLine(userId, sessionId)) + hint,
    )
  } finally {
    clearTimeout(timer)
  }
}

export type ThreadScreenView = {
  sessionId: string
  display: number
  rfbPort: number
  host: string
  path: string
  system: string
  held?: boolean
}

export type AliveScreen = {
  sessionId: string
  display: number
  lastActive?: number
  held?: boolean
}

export function screenSessionId(id: string): string | null {
  const trimmed = id.trim()
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(trimmed)) return null
  return trimmed
}

export function rfbPortFor(display: number) {
  return 5900 + display
}

export function vncHost(port: number) {
  return `computer::${port}`
}

export function capturePath(port: number) {
  return `/tmp/open-bot-${port}.png`
}

export function holdSystemLine() {
  return "The user holds this screen. Do not click, type, inspect, capture, record or run ob-chrome, ob-nav, ob-page, or ob-vnc. Wait for the user to hand control back."
}

export function vncSystemLine(sessionId: string, port?: number) {
  return [
    `This thread's screen id (also your session id, for ob-thread --from) is ${sessionId}.`,
    `Drive it only with ob-chrome, ob-page, ob-nav, ob-vnc, or ob-record --session ${sessionId}.`,
    "Do not call vncdo. Do not run xclip or xsel. Paste with ob-vnc paste. Do not pass a host or port.",
    "Do not use 5900, computer:5900, computer::5900, or $OPEN_BOT_VNC.",
    port ? `A single colon is a display number. The vncdo address is ${vncHost(port)}, and ob-vnc already uses it.` : "Use only the managed session commands.",
    `Go to a page with ob-chrome --session ${sessionId} navigate URL — it prints verified arrival with the observed url, title, heading and text, or an explicit loading/dialog/failed/unknown receipt. Follow navigation.nextAction; preserve the current tab/draft and do not replay an uncertain action. A fresh tab is automatic only when no page target remains; tab new explicitly opens another. Manage tabs with ob-chrome --session ${sessionId} tab list | tab new [URL] | tab switch N | tab close [N] (bare tab lists; the flat tabs/newtab/switch/closetab verbs still work; tab close refuses the last tab until you add --last). A native dialog (beforeunload, confirm, prompt) is answered only by you: ob-chrome --session ${sessionId} dialog stay|leave [--text TEXT] — exit 0 means the dialog is confirmed closed, any other code means read its receipt. Check where you are with ob-chrome --session ${sessionId} url.`,
    `Read and act on the page with ob-page --session ${sessionId} (read, scroll, click, type). Reserve ob-nav --session ${sessionId} --goal for a real multi-step page goal; never for a single quote or heading (navigate already returns those), and it costs a decision-model run per step.`,
    `When a page misbehaves, debug with ob-chrome --session ${sessionId}: console (recent console messages and errors), network (request log; network N --body adds one response body), metrics (heap, DOM nodes, layout counts), dom (read the page HTML, --selector for matches), eval "JS" (run JavaScript in the page to inspect or change the DOM), and cache clear --reload to bust the cache while developing. For design/responsive work, ob-chrome --session ${sessionId} viewport mobile [PRESET] | WxH [--dpr N] [--landscape] puts the page in a phone viewport (device emulation with touch + mobile user agent; viewport list names the presets, viewport rotate flips it, bare viewport reports the live size) until viewport off.`,
    `Capture with ob-vnc --session ${sessionId} capture ${port ? capturePath(port) : "/tmp/open-bot-" + sessionId + ".png"}. Add 2 when text is hard to read. That restores the screen. Clicks stay in live-screen pixels. Record the screen to video for debugging with ob-record --session ${sessionId} start [--fps N] [--duration SEC] [--output FILE], then ob-record --session ${sessionId} stop (status/list inspect recordings; files land in ~/.open-bot/recordings/${sessionId}/, 15fps and a 600s auto-stop by default).`,
    "A relaunch opens a blank page: Chromium was restarted — navigate back with ob-chrome. Do not call the screen dark.",
    `Native apps: install with sudo apt-get and launch with ob-app --session ${sessionId}; a standalone Chrome window is ob-app launch chrome.`,
    "ob-vnc pixels are the last resort.",
    "For a plugin API key, follow the secret skill first. Only a current browser-approved card permits hands-free retrieval. Suppress browser action output, including errors. No captures, recording or network inspection around keys.",
    "Allow up to twenty fallback actions per task. Complete authorized steps yourself. Outside owner-only decisions, hand over only on request or after a concrete blocker. Say what you tried.",
    `For a requested share of this thread’s managed Chrome tab to a verified private receiver, the foreground agent operates the native chooser. Read desktop/tab-sharing.md first. Use ob-chrome --session ${sessionId} share protect SOURCE_ID RECEIVER_ID, fresh screen captures and ob-vnc --session ${sessionId} --dialog. Verify picture and requested audio. Keep the pair open, use exact tab IDs and recover known technical interruptions in this task. Never approve personal device capture, guess a target or retry a user stop, denial or uncertain result.`,
    "For website login use the correct authorized session or credentials you already know and are authorized to use on that exact site. Never ask for passwords, codes or cookies, extract saved secrets or put them in chat, command arguments or logs.",
    "Only the original foreground chat may load the passwords skill to request one login when the owner explicitly asks to share it for this exact site. Never use ob-password in background work or while the owner holds the screen. Stop on denial or uncertain delivery. Never retry.",
    "If credentials are missing, unsafe to enter or rejected, or verification is required, only the original foreground conversation may hand over VNC for sign-in. Workers and council members report the site and blocker to the coordinator. Scheduled jobs leave a note for the user. Never request credentials or start a sign-in handover from background work.",
    "For a foreground handover, open the site in this thread's Chrome. Explain that the desktop is shared. Tell the user to stop Live Assist and Teach, take control, sign in on the site, and return control. End with ![screen](open-bot://screen) in chat. Stop until control returns.",
    "Outside sign-in, for a non-secret human check, a single I'm-not-a-robot or I-am-human checkbox or button is yours to click — click it, wait, continue when it clears, and if it still stands click it once more (two clicks at most). Only if it still will not clear, or it escalates into a puzzle, image-select, slider, type-the-characters, or audio captcha (never solve or bypass those), stop and end with ![screen](open-bot://screen).",
    "If the user takes control of the screen embedded in chat, stop all input and observation until they give it back.",
    keyVerificationRule(),
  ].join(" ")
}

export function holdFile(sessionId: string) {
  return `/home/agent/.open-bot/vnc/${sessionId}.hold`
}

export function vncViewPath(sessionId: string) {
  return `desktop/view/websockify?token=${sessionId}`
}

export function threadScreenCap(raw = maxThreadScreens) {
  if (!Number.isFinite(raw) || raw < 1) return 1
  const slots = DISPLAY_MAX - DISPLAY_MIN + 1
  return Math.min(slots, Math.floor(raw))
}

export function parseScreenList(text: string): AliveScreen[] {
  const out: AliveScreen[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const [sessionId, displayRaw, stampRaw, heldRaw] = trimmed.split(/\s+/)
    const display = Number(displayRaw)
    if (!sessionId || !screenSessionId(sessionId)) continue
    if (
      !Number.isInteger(display) ||
      display < DISPLAY_MIN ||
      display > DISPLAY_MAX
    ) {
      continue
    }
    const stamp = Number(stampRaw)
    out.push({
      sessionId,
      display,
      ...(heldRaw === "held" ? { held: true } : {}),
      ...(Number.isFinite(stamp) && stamp > 0
        ? { lastActive: stamp }
        : undefined),
    })
  }
  return out
}

export function screensToStop(
  alive: { sessionId: string; lastActiveAt: number }[],
  cap: number,
): string[] {
  if (alive.length < cap) return []
  const sorted = [...alive].sort(
    (a, b) =>
      a.lastActiveAt - b.lastActiveAt || a.sessionId.localeCompare(b.sessionId),
  )
  return sorted.slice(0, alive.length - cap + 1).map((row) => row.sessionId)
}

// busy === null means the opencode status check failed: fail closed and evict
// nothing — a 429 on the next ensure beats killing a screen that is mid-task.
export function evictionPlan(
  alive: { sessionId: string; lastActiveAt: number }[],
  cap: number,
  busy: string[] | null,
): string[] {
  if (busy === null) return []
  const needed = Math.max(0, alive.length - cap + 1)
  const candidates = alive.filter((row) => !busy.includes(row.sessionId))
  if (candidates.length < needed) return []
  return screensToStop(candidates, candidates.length - needed + 1)
}

export function pickDisplay(
  aliveDisplays: number[],
  preferred: number | null,
): number | null {
  if (
    preferred !== null &&
    preferred >= DISPLAY_MIN &&
    preferred <= DISPLAY_MAX &&
    !aliveDisplays.includes(preferred)
  ) {
    return preferred
  }
  for (let display = DISPLAY_MIN; display <= DISPLAY_MAX; display++) {
    if (!aliveDisplays.includes(display)) return display
  }
  return null
}

function view(sessionId: string, display: number): ThreadScreenView {
  const port = rfbPortFor(display)
  return {
    sessionId,
    display,
    rfbPort: port,
    host: vncHost(port),
    path: vncViewPath(sessionId),
    system: vncSystemLine(sessionId, port),
  }
}

// Session ids with a turn in flight on this desktop's opencode server, or
// null when the check itself failed (the caller must then fail closed).
async function busySessions(userId: string, db: Db): Promise<string[] | null> {
  try {
    const desktop = db.desktop(userId)
    if (!desktop) return []
    const base = await endpoint(userId, "opencode", 4096)
    const response = await fetch(`${base}/session/status`, {
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
      },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return null
    const status = parseSessionStatusMap(await response.json())
    if (!status) return null
    return Object.entries(status)
      .filter(([, row]) => row?.type && row.type !== "idle")
      .map(([id]) => id)
  } catch {
    return null
  }
}

// Screen operations of one user run one at a time. This counts the ones
// admitted and not finished, so an allocation can say how many are ahead of
// it on that queue (#305).
const lockDepth = new Map<string, number>()

export function lockUser<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(userId) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  lockDepth.set(userId, (lockDepth.get(userId) ?? 0) + 1)
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  chains.set(userId, settled)
  void settled.finally(() => {
    const left = (lockDepth.get(userId) ?? 1) - 1
    if (left > 0) lockDepth.set(userId, left)
    else lockDepth.delete(userId)
  })
  return run
}

async function runScript(
  userId: string,
  role: "opencode" | "computer",
  script: string,
  args: string[],
) {
  const result = await desktopExec(userId, role, [script, ...args])
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new HttpError(
        503,
        "Desktop image is missing per-thread screens. Rebuild images, then sleep and start the desktop.",
        "screen_image",
      )
    }
    throw new HttpError(
      502,
      detail || "could not start the thread screen",
      "screen_failed",
    )
  }
  return result.stdout
}

async function stopProcesses(
  userId: string,
  sessionId: string,
  purge: boolean,
  note = "",
) {
  const args = [sessionId]
  if (purge) args.push("--purge")
  if (note) args.push("--note", note.replace(/\s+/g, "-"))
  await runScript(userId, "opencode", "/opt/open-bot/screen-down.sh", args)
  await runScript(userId, "computer", "/opt/open-bot/vnc-down.sh", [sessionId])
}

type EnsuredScreen = ThreadScreenView & {
  /** Set when this allocation replaced a screen the session already had:
   * the previous one was lost (desktop restart, crash, eviction). */
  replaced?: "desktop_restart" | "evicted" | "released"
}

export async function ensureInner(
  db: Db,
  userId: string,
  sessionId: string,
  runtime: ScreenRuntime,
  // The receipt as it was before this ensure touched it: the eviction and
  // release codes are the evidence of WHY a screen has to be replaced.
  prior: ScreenProvisionState | undefined,
  hooks: {
    onReplacing?: () => Promise<void>
    args?: string[]
    switchLive?: boolean
  } = {},
): Promise<EnsuredScreen> {
  const key = `${userId}\0${sessionId}`
  const owed = pendingReplacement.get(key)
  const listed = parseScreenList(
    await runtime.run(userId, "opencode", "/opt/open-bot/screen-list.sh", []),
  )
  if (
    listed.some((screen, index) =>
      listed.some(
        (other, j) => j !== index && other.display === screen.display,
      ),
    )
  )
    throw new HttpError(
      409,
      "Conflicting live display claims; refusing to drive another session's screen.",
      "screen_binding_conflict",
    )
  await reconcileLostScreens(db, userId, listed, Date.now(), runtime)
  const row = db.threadScreen(userId, sessionId)
  const current = listed.find((item) => item.sessionId === sessionId)
  if (await runtime.held(userId, sessionId)) {
    if (hooks.switchLive) refuse("screen_held")
    if (current) {
      if (owed) pendingReplacement.delete(key)
      return {
        ...view(sessionId, current.display),
        held: true,
        system: `${vncSystemLine(sessionId, rfbPortFor(current.display))} ${holdSystemLine()}`,
        ...(owed ? { replaced: owed.replaced } : {}),
      }
    }
    throw new HttpError(
      423,
      "The user holds this screen. Stop input until they return control.",
      "screen_held",
    )
  }
  if (current) {
    const port = rfbPortFor(current.display)
    await runtime.run(userId, "opencode", hooks.switchLive ? helper : "/opt/open-bot/screen-up.sh", [
      ...(hooks.switchLive ? ["switch"] : []), sessionId,
      String(current.display), ...(hooks.args ?? []),
    ])
    await runtime.run(userId, "computer", "/opt/open-bot/vnc-up.sh", [
      sessionId,
      String(current.display),
      String(port),
    ])
    await runtime.ready(userId, current.display)
    db.upsertThreadScreen({
      userId,
      sessionId,
      display: current.display,
      rfbPort: port,
      lastActiveAt: Date.now(),
    })
    // A replacement that failed at readiness left the browser up: this
    // "already there" pass is where its notice is finally delivered.
    if (owed) pendingReplacement.delete(key)
    return owed
      ? { ...view(sessionId, current.display), replaced: owed.replaced }
      : view(sessionId, current.display)
  }

  // The session is not listed: any allocation below replaces a screen that
  // was lost under it (#288). The eviction and release receipts say so
  // exactly; anything else (a restart, a crash) is a restart-class loss
  // and is not guessed further.
  const replacing: EnsuredScreen["replaced"] =
    prior?.code === "screen_evicted"
      ? "evicted"
      : prior?.code === "screen_released"
        ? "released"
        : (row !== undefined && row !== null) ||
            prior?.state === "ready" ||
            prior?.state === "held" ||
            prior?.code === "screen_lost"
          ? "desktop_restart"
          : (owed?.replaced ?? undefined)
  if (replacing) {
    // Owed from the loss itself, not from the allocation: a capacity
    // refusal below overwrites the receipt's code, which is the evidence
    // the next attempt would have read — and the row can be gone by then.
    // The notice is owed until an allocation delivers it.
    pendingReplacement.set(key, { replaced: replacing, since: Date.now() })
    for (const [other, entry] of pendingReplacement)
      if (Date.now() - entry.since > ANNOUNCED_KEEP_MS)
        pendingReplacement.delete(other)
  }

  const stored = db.threadScreens(userId)
  // CLI tools drive screens without bumping lastActiveAt in the DB; the
  // desktop keeps a fresh stamp (screen-up/screen-heal touch last-active) so
  // a screen mid-task is never the least-recently-used victim.
  const alive = listed.map((item) => ({
    sessionId: item.sessionId,
    lastActiveAt: Math.max(
      stored.find((saved) => saved.sessionId === item.sessionId)
        ?.lastActiveAt ?? 0,
      (item.lastActive ?? 0) * 1000,
    ),
  }))
  // Hoisted for the capacity receipt below: null means the status check
  // itself failed, which is the "unverified" capacity reason.
  const busy = await runtime.busy(userId, db)
  const victims = evictionPlan(
    alive,
    threadScreenCap(),
    busy === null
      ? null
      : [
          ...busy,
          ...(db.chrome?.bindings(userId) ?? [])
            .filter((b) => ["login", "switching", "blocked"].includes(b.phase))
            .map((b) => b.sessionId),
          ...listed.filter((row) => row.held).map((row) => row.sessionId),
        ],
  )
  // One failing teardown must not abort the others: a victim whose
  // screen-down fails simply stays alive and keeps its display below.
  const evicted: string[] = []
  const failedEvictions: unknown[] = []
  for (const victim of victims) {
    try {
      await runtime.run(userId, "opencode", "/opt/open-bot/screen-down.sh", [
        victim,
        "--note",
        "lru",
      ])
      await runtime.run(userId, "computer", "/opt/open-bot/vnc-down.sh", [
        victim,
      ])
      dormant(db, userId, victim)
      db.clearThreadScreen(userId, victim)
      await downgradeScreen(runtime, userId, victim, "screen_evicted")
      evicted.push(victim)
    } catch (error) {
      failedEvictions.push(error)
    }
  }
  const busyDisplays = listed
    .filter((item) => !evicted.includes(item.sessionId))
    .map((item) => item.display)
  const display = pickDisplay(busyDisplays, row?.display ?? null)
  if (display === null || busyDisplays.length >= threadScreenCap()) {
    // Authoritative capacity receipt (#235/#236/#248/#250): the caller can
    // distinguish real occupancy from an unverifiable busy-status check,
    // with counts, instead of a bare "occupied or unverified" shrug. No
    // other screen's identity is exposed.
    const cap = threadScreenCap()
    const heldCount = listed.filter((item) => item.held).length
    const evictionNote =
      failedEvictions.length > 0
        ? ` ${failedEvictions.length} idle screen(s) could not be evicted (desktop-side teardown failed); re-request --ensure shortly.`
        : ""
    const snapshot: ScreenCapacitySnapshot =
      busy === null
        ? {
            limit: cap,
            active: busyDisplays.length - heldCount,
            held: heldCount,
            unverified: true,
            reason: "status_unverified",
          }
        : {
            limit: cap,
            active: busyDisplays.length - heldCount,
            held: heldCount,
            unverified: false,
            reason: "occupied",
          }
    capacitySnapshots.set(`${userId}\0${sessionId}`, {
      snapshot,
      at: Date.now(),
    })
    throw new HttpError(
      429,
      busy === null
        ? `Thread screen capacity could not be verified: ${listed.length} screen(s) alive (${heldCount} held) of ${cap}, but the busy-status check failed — refusing to evict. Re-request --ensure shortly; no other screen was taken.${evictionNote}`
        : `Thread screen capacity is occupied: ${busyDisplays.length - heldCount} active + ${heldCount} held of ${cap}. Wait for a screen to free, then request --ensure; no other screen was taken.${evictionNote}`,
      "screen_capacity",
    )
  }
  const port = rfbPortFor(display)
  if (replacing) {
    // A failure below (a readiness timeout after the browser started) must
    // not cost the thread its notice. And a screen that read `ready` while
    // dead reads `allocating` while it is being replaced, not `ready`.
    await hooks.onReplacing?.()
  }
  await runtime.run(userId, "opencode", "/opt/open-bot/screen-up.sh", [
    sessionId,
    String(display),
    ...(hooks.args ?? []),
  ])
  await runtime.run(userId, "computer", "/opt/open-bot/vnc-up.sh", [
    sessionId,
    String(display),
    String(port),
  ])
  await runtime.ready(userId, display)
  db.upsertThreadScreen({
    userId,
    sessionId,
    display,
    rfbPort: port,
    lastActiveAt: Date.now(),
  })
  pendingReplacement.delete(key)
  return replacing
    ? { ...view(sessionId, display), replaced: replacing }
    : view(sessionId, display)
}

// Screen-only operations must never start a turn. Keep one pending update
// per thread across control restarts, independent of the allocation's lifetime.
function screenNotices(db: Db, userId: string): Map<string, string> {
  const raw = db.getSetting(`screen_notices:${userId}`)
  return new Map(raw ? JSON.parse(raw) : [])
}

export function screenPromptContext(
  db: Db,
  userId: string,
  sessionId: string,
  system: string,
) {
  try {
    const pending = screenNotices(db, userId)
    const notice = pending.get(sessionId)
    if (!notice) return system
    pending.delete(sessionId)
    db.setSetting(`screen_notices:${userId}`, JSON.stringify([...pending]))
    return `${system}\n${notice}`
  } catch (caught) {
    console.error("screen context unavailable", caught)
    return system
  }
}

async function rememberScreenReplacement(
  db: Db,
  userId: string,
  sessionId: string,
  replaced: NonNullable<EnsuredScreen["replaced"]>,
  runtime: ScreenRuntime,
) {
  // Only the job list is best-effort: a desktop that cannot answer must
  // not cost the thread its notice. Jobs are attached to a restart only:
  // eviction and release stop the screen's processes, not the user's jobs,
  // and old restart tombstones must not read as "died with it".
  let lost: Exclude<Awaited<ReturnType<typeof lostDesktopProcesses>>, null> = []
  // Null is "the desktop could not say", which is not "nothing died".
  let unknown = false
  if (replaced === "desktop_restart") {
    try {
      const read = runtime.lost
        ? await runtime.lost(userId, sessionId)
        : await lostDesktopProcesses(userId, sessionId)
      unknown = read === null
      lost = read ?? []
    } catch {
      unknown = true
    }
    // Only what this restart killed: a tombstone an earlier restart's
    // notice already named is not "died with it" again.
    lost = lost.filter((job) => !announcedLost.has(job.id))
    for (const [id, at] of announcedLost)
      if (Date.now() - at > ANNOUNCED_KEEP_MS) announcedLost.delete(id)
  }
  try {
    const cause =
      replaced === "evicted"
        ? "The previous screen was evicted to free capacity."
        : replaced === "released"
          ? "The previous screen was released."
          : "The desktop restarted or the screen crashed under the previous one."
    const emittedAt = Date.now()
    const lines = [
      `[screen] This thread's screen was re-provisioned: ${cause} ${emittedAtSentence(emittedAt)} Ignore this browser reset unless the task needs Chrome. It reopened at about:blank with a new tab id and no session cookies; the persistent profile is kept.`,
    ]
    if (unknown) {
      lines.push(
        "Which background jobs died with it could not be read (the desktop was too busy to answer):",
        `- run \`ob-process lost --session ${sessionId}\` for the tombstones, and \`ob-process relaunch ID\` to resume one`,
      )
    } else if (lost.length > 0) {
      lines.push(
        `${lost.length} background job(s) died with it (no exit status — a receipt written just before the kill may be incomplete):`,
      )
      for (const job of lost)
        lines.push(
          `- ${job.name} (${job.id})${job.lastPhase ? `, last phase: ${job.lastPhase}` : ""} — resume with \`${job.relaunch}\``,
        )
    }
    const pending = screenNotices(db, userId)
    // Replace stale browser information but retain earlier job losses.
    const previous = pending.get(sessionId)?.split("\n").slice(1) ?? []
    pending.delete(sessionId)
    pending.set(
      sessionId,
      [...new Set([...lines, ...previous])].join("\n").slice(0, 8192),
    )
    db.setSetting(
      `screen_notices:${userId}`,
      JSON.stringify([...pending].slice(-256)),
    )
    for (const job of lost) announcedLost.set(job.id, Date.now())
  } catch (caught) {
    console.error("screen replacement context not saved", caught)
  }
}

// A desktop left running across the upgrade may still have a reserved
// tab. Never expose that tab as an ordinary VNC hold or to Live Assist.
// New desktops cannot create these reservations. Never wake one to check.
export async function screenReservedOnUpgrade(
  db: Db,
  userId: string,
  sessionId: string,
) {
  const saved = db.getSetting("desktop-login-holds-v1")
  if (!saved || saved === "[]") return false
  const id = screenSessionId(sessionId)
  if (!id) return true
  try {
    const rows = JSON.parse(saved)
    if (!Array.isArray(rows)) return true
    if (!rows.some(row => row[1] === userId && row[2] === id)) return false
    const result = await opencodeExec(userId, [
      "sh", "-c", 'test ! -e "$1.login" && test ! -s "$1.hold"',
      "sh", holdFile(id).slice(0, -5),
    ], 4000)
    return result.code !== 0
  } catch {
    return true
  }
}

export async function screenHeld(userId: string, sessionId: string) {
  const id = screenSessionId(sessionId)
  if (!id) return false
  try {
    const result = await opencodeExec(userId, [
      "sh", "-c", 'test -f "$1.hold" || test -f "$1.login"', "sh", holdFile(id).slice(0, -5),
    ])
    return result.code === 0
  } catch {
    return false
  }
}

/**
 * The hold probe for request paths that must answer promptly. It is a
 * `docker exec` into the desktop, and a desktop mid-relaunch (Chromium cold
 * start on a saturated CPU) can take tens of seconds to run even a `test -f`
 * — which used to hold the whole screen route past every client deadline
 * (#279). The probe is a fast-path short-circuit, never the only guard:
 * provisioning itself re-checks the hold inside `ensureInner`, and the input
 * tools read the `.hold` file locally before acting. So an unanswered probe
 * degrades to "unverified" instead of blocking the receipt.
 */
const HOLD_PROBE_BUDGET_MS = Number(
  process.env.OPEN_BOT_SCREEN_HOLD_BUDGET_MS ?? 4_000,
)

export async function screenHeldBounded(
  userId: string,
  sessionId: string,
  budgetMs = HOLD_PROBE_BUDGET_MS,
): Promise<"held" | "free" | "unverified"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      (async (): Promise<"held" | "free" | "unverified"> => {
        try {
          const result = await opencodeExec(userId, [
            "sh", "-c", 'if [ -f "$1.hold" ] || [ -f "$1.login" ]; then echo held; else echo free; fi',
            "hold", holdFile(sessionId).slice(0, -5),
          ], budgetMs)
          const status = result.stdout.trim()
          if (result.code === 0 && (status === "free" || status === "held"))
            return status
        } catch { /* A failed exec conveys no authority to drive. */ }
        return "unverified" as const
      })(),
      new Promise<"unverified">((resolve) => {
        timer = setTimeout(() => resolve("unverified"), budgetMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// Match the lock order of screen-up/down. Finish in-flight commands and
// stop any recording before acknowledging takeover, including on touch.
export const screenHoldScript = `
  gate=/run/open-bot/screens/.commands/$2
  # Restart removes the command files but preserves a manual hold. In
  # that case only release can proceed, still under the control lock.
  if [ "$3" = take ] || [ -e "$gate.lock" ] || [ -e "$gate.ticket" ]; then
    exec 6<"$gate.lock"
    flock -w 8 6
  fi
  if [ "$3" = take ]; then
    # A different session can otherwise reclaim this display after a crash.
    exec 8<"/run/open-bot/screens/.display-$5.lock"
    flock -s -w 3 8
  fi
  exec 4>"$1.control-lock"
  flock -w 3 4
  test ! -f "$1.login"
  test ! -s "$1.hold"
  if [ "$3" = take ]; then
    session=$2
    epoch=$4
    display=$5
    . /opt/open-bot/screen-ticket.sh
    set -f
    check_browser() {
      ticket=$(cat "$gate.ticket") || return 1
      set -- $ticket
      guard_current "$@" && [ "$1" = "$epoch" ] && [ "$5" = "$display" ]
    }
    check_browser || exit 42
    if [ -f "$HOME/.open-bot/recordings/$2/current.json" ]; then
      result=$(ob-record --session "$2" stop)
      printf '%s' "$result" | jq -e '.recording == false' >/dev/null
      test ! -f "$HOME/.open-bot/recordings/$2/current.json"
    fi
    # Finish any shared profile copy admitted before this handover.
    exec 5<"$HOME/.config"
    flock -s -w 3 5
    # A browser or X server may have died while the recorder stopped.
    # Require the actual Xvfb owner as well as the current browser ticket.
    listing=$(/opt/open-bot/screen-list.sh)
    printf '%s\\n' "$listing" | awk -v id="$session" -v d="$display" '
      $2 == d { count++; if ($1 == id) found++ }
      END { exit !(count == 1 && found == 1) }
    ' || exit 42
    check_browser || exit 42
    touch "$1.hold"
  else
    touch "$1.hold-ended"
    rm -f "$1.hold"
  fi
`

// Serialize with release, eviction and profile changes. The allocation
// can change while this request waits for the per-user queue.
export async function setScreenHold(
  userId: string,
  sessionId: string,
  screen: ThreadScreenView | null,
  db: Db,
  hub?: EventHub,
  execute = opencodeExec,
) {
  const id = screenSessionId(sessionId)
  if (!id) throw new HttpError(400, "invalid thread id", "bad_session")
  const changed = () => new HttpError(409, "The screen changed. Reopen it to take control.", "screen_changed")
  await lockUser(userId, async () => {
    const binding = db.chrome?.binding(userId, id)
    if (screen) {
      const path = vncViewPath(id) + (binding ? "&epoch=" + binding.epoch : "")
      if (
        screen.sessionId !== id ||
        screen.path !== path ||
        (binding && binding.phase !== "live") ||
        db.threadScreen(userId, id)?.display !== screen.display
      )
        throw changed()
    }
    // Discard pending delivery before takeover, including a rapid take/release.
    if (screen) tabStreams.end(userId, id)
    const result = await execute(userId, [
      "sh", "-ec", screenHoldScript, "sh", holdFile(id).slice(0, -5), id,
      ...(screen ? ["take", binding?.epoch ?? "legacy", String(screen.display)] : ["release"]),
    ], 35_000)
    if (screen) tabStreams.end(userId, id)
    if (result.code === 42) throw changed()
    if (result.code !== 0) {
      throw new HttpError(
        502,
        result.stderr.trim() || "could not update screen control",
        "screen_hold",
      )
    }
  })
  if (!screen)
    void drainScreenWaiters(db, userId, screenRuntime, hub ?? registeredScreenHub)
}

async function waitScreenReady(userId: string, display: number) {
  const deadline = Date.now() + 20_000
  do {
    const [browser, vnc] = await Promise.all([
      opencodeExec(userId, [
        "curl",
        "-fsS",
        "--max-time",
        "2",
        "-o",
        "/dev/null",
        `http://127.0.0.1:${9222 + display}/json/version`,
      ]),
      desktopExec(userId, "computer", [
        "bash",
        "-c",
        'IFS= read -r -t 2 banner < /dev/tcp/127.0.0.1/"$1"; case "$banner" in "RFB "*) exit 0 ;; esac; exit 1',
        "sh",
        String(rfbPortFor(display)),
      ]),
    ])
    if (browser.code === 0 && vnc.code === 0) return
    await Bun.sleep(200)
  } while (Date.now() < deadline)
  throw new HttpError(
    504,
    "Screen processes started but browser/VNC readiness could not be verified.",
    "screen_not_ready",
  )
}

export type ScreenRuntime = {
  run: typeof runScript
  busy: typeof busySessions
  held: typeof screenHeld
  ready: typeof waitScreenReady
  persist: typeof persistProvisionState
  stop: typeof stopProcesses
  lost?: typeof lostDesktopProcesses
}
export const screenRuntime: ScreenRuntime = {
  run: runScript,
  busy: busySessions,
  held: screenHeld,
  ready: waitScreenReady,
  persist: persistProvisionState,
  stop: stopProcesses,
  lost: lostDesktopProcesses,
}

export function ensureThreadScreen(
  db: Db,
  userId: string,
  sessionId: string,
  runtime = screenRuntime,
  _hub?: EventHub,
) {
  const id = screenSessionId(sessionId)
  if (!id) throw new HttpError(400, "invalid thread id", "bad_session")
  const key = `${userId}\0${id}`
  const requestedEpoch = profileEpoch(db, userId, id)
  const pendingKey = key + "\0" + requestedEpoch
  const existing = inflight.get(pendingKey)
  if (existing) return existing
  // A healthy screen stays `ready` while it is re-ensured (every prompt
  // re-ensures): publishing `allocating` here made a working screen read
  // as still-provisioning for the length of the check (#288/#305). The
  // receipt's code rides along, so an eviction or release stays visible
  // as the reason the next allocation is a replacement.
  const previous = provisionStates.get(key)
  const allocating = previous?.state !== "ready" && previous?.state !== "held"
  // An allocation says what it waits for (#305): the per-user lock it queues
  // on and how many screen operations are ahead of it there, then the step
  // it has reached — counted from the moment it started, so a long wait
  // reads as a long queue and not as a hung allocator.
  const since = allocating ? Date.now() : null
  const queuedAhead = lockDepth.get(userId) ?? 0
  const allocatingNow = (step: ScreenAllocationStep): ScreenProvisionState => ({
    sessionId: id,
    state: "allocating",
    updatedAt: Date.now(),
    since: since ?? Date.now(),
    step,
    queuedAhead,
  })
  if (allocating) {
    provisionStates.set(key, {
      ...allocatingNow("queued"),
      ...(previous?.code
        ? { code: previous.code, message: previous.message }
        : {}),
    })
  }
  // Receipts are written in order: a step marked without awaiting its write
  // must never land on disk after the ready or failed receipt that follows
  // it. The map is updated at once; the disk write queues.
  let writes = Promise.resolve()
  const publish = (state: ScreenProvisionState) => {
    provisionStates.set(key, state)
    writes = writes.then(() => runtime.persist(userId, state).catch(() => {}))
    return writes
  }
  // A step is reported from the map at once and written nowhere: the receipt
  // on disk is for the states that outlive a control restart (the queued
  // allocation and the outcome). One step per write would add three docker
  // execs to every allocation and hold its `ready` behind them, on the
  // saturated desktop a long allocation is about.
  const mark = (step: ScreenAllocationStep) => {
    const now = provisionStates.get(key)
    if (now?.state !== "allocating" || now.step === step) return
    provisionStates.set(key, { ...now, ...allocatingNow(step) })
  }
  // Only a real allocation reports its steps: a healthy screen re-ensured
  // stays `ready` through the same calls.
  const stepped: ScreenRuntime = {
    ...runtime,
    run: (owner, container, script, args) => {
      if (since !== null && !script.endsWith("screen-list.sh"))
        mark(script.endsWith("-down.sh") ? "replacing" : "starting")
      return runtime.run(owner, container, script, args)
    },
    ready: (owner, display) => {
      if (since !== null) mark("readiness")
      return runtime.ready(owner, display)
    },
    stop: (owner, session, purge, note) => {
      if (since !== null) mark("replacing")
      return runtime.stop(owner, session, purge, note)
    },
  }
  const job = lockUser(userId, async () => {
    // Read under the lock: an operation that ran before this one may have
    // changed the receipt since the call.
    const prior = provisionStates.get(key) ?? previous
    const { waitingSeconds: _waited, ...current } = screenProvisionState(
      userId,
      id,
    )
    await publish(current)
    try {
      if (requestedEpoch !== profileEpoch(db, userId, id)) refuse()
      let binding = db.chrome?.binding(userId, id)
      let args: string[] | undefined
      const ticket = async () =>
        (
          await runtime.run(userId, "opencode", helper, ["status", id, "--phase"])
        ).trim()
      if (binding) {
        assertLocal(db, userId)
        if (binding.phase !== "live" && binding.phase !== "idle")
          refuse("needs_review")
        const status = await ticket()
        if (status === "pending:" + binding.epoch) {
          // Control may have stopped after committing a switch and before
          // publishing its ticket. Only complete that exact live binding.
          const current = db.chrome.binding(userId, id)
          if (
            current?.phase !== "live" ||
            current.operationId !== null ||
            current.epoch !== binding.epoch ||
            current.selected !== binding.selected
          )
            refuse("needs_review")
          args = launchArgs(db, current)
          await runtime.run(userId, "opencode", helper, [
            "publish",
            id,
            current.epoch,
          ])
          if ((await ticket()) !== current.epoch) refuse()
        } else if (status !== binding.epoch) {
          if (!["absent", "crashed"].includes(status)) refuse()
          if (binding.selected !== "default") {
            const other = db.chrome
              .bindings(userId)
              .find(
                (b) =>
                  b.selected === binding!.selected &&
                  b.sessionId !== id &&
                  !["idle", "paused"].includes(b.phase),
              )
            if (other) {
              if (
                other.phase !== "live" ||
                (
                  await runtime.run(userId, "opencode", helper, [
                    "status",
                    other.sessionId,
                  ])
                ).trim() !== "absent"
              )
                refuse("profile_busy")
              dormant(db, userId, other.sessionId)
            }
          }
          binding = {
            ...binding,
            phase: "idle",
            epoch: crypto.randomUUID(),
            generation: binding.generation + 1,
          }
          db.chrome.bind(binding)
        }
        args ??= launchArgs(db, binding)
      }
      const view = await ensureInner(db, userId, id, stepped, prior, {
        args,
        onReplacing: () => publish(allocatingNow("replacing")),
      })
      if (binding) {
        if ((await ticket()) !== binding.epoch) refuse()
        if (binding.phase === "idle")
          db.chrome.bind({ ...binding, phase: "live" })
        view.path += "&epoch=" + binding.epoch
      }
      await publish({
        sessionId: id,
        state: view.held ? "held" : "ready",
        updatedAt: Date.now(),
      })
      cancelScreenWait(userId, id)
      if (view.replaced)
        await rememberScreenReplacement(db, userId, id, view.replaced, runtime)
      const { replaced: _replaced, ...plain } = view
      return plain
    } catch (error) {
      const code = error instanceof HttpError ? error.code : "screen_failed"
      const key = `${userId}\0${id}`
      const snap = capacitySnapshots.get(key)
      await publish({
        sessionId: id,
        state:
          code === "screen_capacity"
            ? "capacity"
            : code === "screen_held"
              ? "held"
              : "failed",
        updatedAt: Date.now(),
        code,
        message: (error instanceof Error
          ? error.message
          : "Screen provisioning failed"
        ).slice(0, 500),
        ...(code === "screen_capacity" && snap
          ? { capacity: snap.snapshot }
          : {}),
      })
      throw error
    }
  }).finally(() => {
    inflight.delete(pendingKey)
  })
  inflight.set(pendingKey, job)
  return job
}

const SCREEN_WAIT_INTERVAL_MS = 2_000
const SCREEN_WAIT_MAX_SECONDS = 240

// Bounded FIFO capacity wait queue (#377): when a prompt or council relaunch
// hits screen_capacity (429), enqueue one bounded wait per session instead of
// dropping the thread or taking another screen. Releasing a screen, stopping a
// screen, clearing a user hold, or a busy sibling going idle (`session.idle`)
// drains the queue head-first, allocates the freed slot, and notifies the
// waiting thread via a durable `notice` wake.
type ScreenWaiter = {
  db: Db
  userId: string
  sessionId: string
  queuedAt: number
  deadlineAt: number
  timer: ReturnType<typeof setTimeout>
  runtime: ScreenRuntime
  hub?: EventHub
}

let registeredScreenHub: EventHub | undefined
const screenWaiters = new Map<string, ScreenWaiter[]>()
const drainingUsers = new Set<string>()

export function registerScreenHub(hub: EventHub) {
  registeredScreenHub = hub
}

function syncWaitQueueReceipts(userId: string) {
  const queue = screenWaiters.get(userId) ?? []
  queue.forEach((entry, index) => {
    const key = `${userId}\0${entry.sessionId}`
    const current = provisionStates.get(key)
    if (current && current.state === "capacity") {
      provisionStates.set(key, {
        ...current,
        waitQueue: {
          queuedAt: entry.queuedAt,
          deadlineAt: entry.deadlineAt,
          position: index + 1,
        },
      })
    }
  })
}

export function screenWaitQueueFor(userId: string): ScreenWaitQueueReceipt[] & { sessionId?: string }[] {
  return (screenWaiters.get(userId) ?? []).map((entry, idx) => ({
    sessionId: entry.sessionId,
    queuedAt: entry.queuedAt,
    deadlineAt: entry.deadlineAt,
    position: idx + 1,
  })) as ScreenWaitQueueReceipt[] & { sessionId?: string }[]
}

export function resetScreenWaitersForTest() {
  for (const queue of screenWaiters.values()) {
    for (const waiter of queue) clearTimeout(waiter.timer)
  }
  screenWaiters.clear()
  drainingUsers.clear()
}

export function cancelScreenWait(userId: string, sessionId: string): boolean {
  const queue = screenWaiters.get(userId)
  if (!queue) return false
  const idx = queue.findIndex((w) => w.sessionId === sessionId)
  if (idx === -1) return false
  const [removed] = queue.splice(idx, 1)
  if (removed) clearTimeout(removed.timer)
  if (queue.length === 0) screenWaiters.delete(userId)
  else syncWaitQueueReceipts(userId)
  const key = `${userId}\0${sessionId}`
  const current = provisionStates.get(key)
  if (current?.waitQueue) {
    const { waitQueue: _dropped, ...rest } = current
    provisionStates.set(key, rest)
  }
  return true
}

export function enqueueScreenWait(
  db: Db,
  userId: string,
  sessionId: string,
  options?: {
    waitSeconds?: number
    runtime?: ScreenRuntime
    hub?: EventHub
  },
): ScreenWaitQueueReceipt {
  const id = screenSessionId(sessionId) ?? sessionId
  const queue = screenWaiters.get(userId) ?? []
  const existingIdx = queue.findIndex((w) => w.sessionId === id)
  if (existingIdx !== -1) {
    const existing = queue[existingIdx]!
    const receipt = {
      queuedAt: existing.queuedAt,
      deadlineAt: existing.deadlineAt,
      position: existingIdx + 1,
    }
    syncWaitQueueReceipts(userId)
    return receipt
  }
  const requested =
    typeof options?.waitSeconds === "number" && Number.isFinite(options.waitSeconds)
      ? Math.max(1, Math.min(Math.floor(options.waitSeconds), SCREEN_WAIT_MAX_SECONDS))
      : SCREEN_WAIT_MAX_SECONDS
  const now = Date.now()
  const deadlineAt = now + requested * 1000
  const hub = options?.hub ?? registeredScreenHub
  const runtime = options?.runtime ?? screenRuntime
  const waiter: ScreenWaiter = {
    db,
    userId,
    sessionId: id,
    queuedAt: now,
    deadlineAt,
    runtime,
    hub,
    timer: setTimeout(() => {
      if (!cancelScreenWait(userId, id)) return
      const at = Date.now()
      const text = `[screen] Bounded screen wait timed out without a free slot. ${emittedAtSentence(at)} Retry with ob-thread screen ${id} --ensure --wait 60 once another thread finishes.`
      try {
        enqueueDelegationMessage(db, userId, id, text, hub, {
          kind: "notice",
          subject: "screen-wait-timeout",
          emittedAt: at,
        })
      } catch {
        // Best-effort notice on timeout.
      }
    }, requested * 1000),
  }
  waiter.timer.unref?.()
  queue.push(waiter)
  screenWaiters.set(userId, queue)
  syncWaitQueueReceipts(userId)
  return {
    queuedAt: now,
    deadlineAt,
    position: queue.length,
  }
}

export async function drainScreenWaiters(
  db: Db,
  userId: string,
  runtime = screenRuntime,
  hub = registeredScreenHub,
): Promise<string[]> {
  const queue = screenWaiters.get(userId)
  if (!queue || queue.length === 0 || drainingUsers.has(userId)) return []
  drainingUsers.add(userId)
  const woken: string[] = []
  try {
    while (true) {
      const active = screenWaiters.get(userId)
      const head = active?.[0]
      if (!head) break
      if (Date.now() >= head.deadlineAt) {
        cancelScreenWait(userId, head.sessionId)
        continue
      }
      try {
        const view = await ensureThreadScreen(
          head.db ?? db,
          userId,
          head.sessionId,
          head.runtime ?? runtime,
          head.hub ?? hub,
        )
        cancelScreenWait(userId, head.sessionId)
        const at = Date.now()
        const text = `[screen] A screen slot freed up and is ready for this thread. ${emittedAtSentence(at)} Display :${view.display} is now allocated to ${head.sessionId}; continue browser work without switching screens.`
        try {
          enqueueDelegationMessage(
            head.db ?? db,
            userId,
            head.sessionId,
            text,
            head.hub ?? hub,
            {
              kind: "notice",
              subject: "screen-ready",
              emittedAt: at,
            },
          )
        } catch {
          // Best-effort wake notice.
        }
        woken.push(head.sessionId)
        // Wake at most one waiter per capacity-release event: the newly
        // allocated session stays idle until its queued notice flushes, so
        // looping immediately to the next waiter would evict it right back.
        break
      } catch (error) {
        if (error instanceof HttpError && error.code === "screen_capacity") {
          break
        }
        cancelScreenWait(userId, head.sessionId)
      }
    }
  } finally {
    drainingUsers.delete(userId)
  }
  return woken
}

export function dispatchScreenCapacityWake(
  db: Db,
  hub: EventHub,
  userId: string,
  event: HubEvent,
) {
  const queue = screenWaiters.get(userId)
  if (!queue || queue.length === 0) return
  if (
    event.type === "session.idle" ||
    (event.type === "session.status" &&
      (event.properties as { status?: { type?: string } } | undefined)?.status
        ?.type === "idle")
  ) {
    void drainScreenWaiters(db, userId, screenRuntime, hub).catch(() => {})
  }
}

// Bounded wait for capacity (#248/#250/#263): retries the ensure on
// screen_capacity until a screen frees or the deadline passes, so the
// caller blocks once instead of hammering manual --ensure calls. Every
// refusal is capacity-specific; any other failure surfaces immediately.
export async function ensureThreadScreenWait(
  db: Db,
  userId: string,
  sessionId: string,
  waitSeconds: number,
  runtime = screenRuntime,
  hub?: EventHub,
): Promise<ThreadScreenView> {
  const requested = Number.isFinite(waitSeconds) ? Math.floor(waitSeconds) : 0
  const capped = Math.max(0, Math.min(requested, SCREEN_WAIT_MAX_SECONDS))
  const deadline = Date.now() + capped * 1000
  const startedAt = Date.now()
  for (;;) {
    try {
      return await ensureThreadScreen(db, userId, sessionId, runtime, hub)
    } catch (error) {
      if (
        !(error instanceof HttpError) ||
        error.code !== "screen_capacity" ||
        Date.now() >= deadline
      ) {
        if (error instanceof HttpError && error.code === "screen_capacity") {
          error.message = `${error.message} (waited ${Math.round((Date.now() - startedAt) / 1000)}s of ${capped}s without capacity)`
        }
        throw error
      }
      const sleep = Math.min(
        SCREEN_WAIT_INTERVAL_MS,
        Math.max(0, deadline - Date.now()),
      )
      if (sleep > 0) await Bun.sleep(sleep)
    }
  }
}

// Coordinator yield (#252): release YOUR OWN unused screen lease without
// destroying thread data — the processes stop (no --purge), the allocation
// row clears, and the same session can re-ensure later. Refuses when the
// user holds the screen; never touches another session's screen.
export async function releaseThreadScreen(
  db: Db,
  userId: string,
  sessionId: string,
  runtime = screenRuntime,
  hub?: EventHub,
): Promise<{ released: boolean; keptData: true }> {
  const id = screenSessionId(sessionId)
  if (!id) throw new HttpError(400, "invalid thread id", "bad_session")
  if (await runtime.held(userId, id)) {
    throw new HttpError(
      423,
      "The user holds this screen. It cannot be released until they return control.",
      "screen_held",
    )
  }
  if (!db.threadScreen(userId, id)) {
    throw new HttpError(
      404,
      "no screen allocated to this thread — nothing to release",
      "screen_not_allocated",
    )
  }
  // Serialized with ensure: a release racing an in-flight allocation for
  // the same session must not split the decision.
  await lockUser(userId, async () => {
    if (await runtime.held(userId, id)) {
      throw new HttpError(
        423,
        "The user holds this screen. It cannot be released until they return control.",
        "screen_held",
      )
    }
    const binding = db.chrome?.binding(userId, id)
    if (binding && binding.phase !== "live") refuse()
    await runtime.stop(userId, id, false, "released")
    dormant(db, userId, id)
    db.clearThreadScreen(userId, id)
    await downgradeScreen(runtime, userId, id, "screen_released")
  })
  void drainScreenWaiters(db, userId, runtime, hub ?? registeredScreenHub)
  return { released: true, keptData: true }
}

export async function stopThreadScreen(
  db: Db,
  userId: string,
  sessionId: string,
  purge = true,
) {
  const id = screenSessionId(sessionId)
  if (!id) return Promise.resolve()
  cancelScreenWait(userId, id)
  return lockUser(userId, async () => {
    try {
      await stopProcesses(userId, id, purge)
      if (purge) db.chrome?.forget(userId, id)
      else dormant(db, userId, id)
    } catch {
      // desktop may be asleep, or the image has not been rebuilt yet
    }
    db.clearThreadScreen(userId, id)
    // Not awaited: thread deletion must not wait on the desktop, which may
    // be asleep — the receipt is best-effort like the teardown above.
    void downgradeScreen(screenRuntime, userId, id, "screen_stopped")
  }).finally(() => {
    void drainScreenWaiters(db, userId, screenRuntime, registeredScreenHub)
  })
}

export async function resolveRootSession(
  base: string,
  auth: HeadersInit,
  sessionId: string,
) {
  let current = screenSessionId(sessionId)
  if (!current) throw new HttpError(400, "invalid thread id", "bad_session")
  for (let depth = 0; depth < 4; depth++) {
    const res = await fetch(`${base}/session/${encodeURIComponent(current)}`, {
      headers: auth,
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new HttpError(404, "thread not found", "thread_missing")
    const body = (await res.json().catch(() => null)) as {
      parentID?: unknown
    } | null
    const parent =
      typeof body?.parentID === "string" ? screenSessionId(body.parentID) : null
    if (!parent || parent === current) return current
    current = parent
  }
  return current
}
