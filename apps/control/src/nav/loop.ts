import { type ActionObservation, actionExitCode } from "./action-observation"
import {
  type ActionSpace,
  buildActionSpace,
  buildQuestions,
  buildState,
  type Candidate,
  CONFIDENCE_MIN,
  type Decision,
  goalUrl,
  goalValues,
  type HistoryEntry,
  HUMAN_CHECK_MAX_CLICKS,
  hostOf,
  isBlankPage,
  isCaptchaSolveGoal,
  isHumanCheckLabel,
  isSimpleHumanCheck,
  MAX_STEPS,
  type NavMark,
  NEAR_MISS_MARGIN,
  NONE_VALUE,
  pageIsError,
  pageKey,
  pageNeedsUser,
  type Question,
  quoteCandidates,
  SCROLL_CONFIDENCE_MIN,
  type Snapshot,
  sameUrl,
} from "./action-space"
import { System1Error } from "./client"

export type NavStatus =
  | "held"
  | "done"
  | "blocked"
  | "low_confidence"
  | "needs_user"
  | "need_text"
  | "error"

export type NavResult = {
  status: NavStatus
  steps: number
  url: string
  title: string
  detail: string
  field?: string
  fallback?: "vnc"
  requested_url?: string
  motive?: "redirect"
  action?: ActionObservation
}

export type Act =
  | { kind: "click"; targetId: string }
  | { kind: "type"; targetId: string; text: string }
  | { kind: "enter"; targetId: string }
  | { kind: "select"; targetId: string; label: string }
  | { kind: "scroll"; direction: "up" | "down" }
  | { kind: "wait" }

export type Driver = {
  isHeld?(): boolean
  probe(): Promise<Snapshot>
  // Legacy/native adapters have no verification evidence. Keep their void
  // return compatible; only explicit CDP observations can verify an action.
  // biome-ignore lint/suspicious/noConfusingVoidType: compatible with existing native drivers
  act(action: Act): Promise<void | ActionObservation>
  navigate?(url: string): Promise<void>
  capture?(marks: NavMark[]): Promise<string | null>
}

export type Ask = (input: {
  state: string
  questions: Record<string, Question>
  space: ReturnType<typeof buildActionSpace>
}) => Promise<Decision>

export const DECISION_FAILS = 3

// A ticking clock in body text shouldn't invalidate otherwise stable controls.
function decisionKey(snapshot: Snapshot) {
  return JSON.stringify({
    ...snapshot,
    text: snapshot.text.replace(
      /\b(?:\d{1,2}:\d{2}:\d{2}|\d{13})\b/g,
      (value) =>
        value.includes(":") || Math.abs(Date.now() - Number(value)) < 60000
          ? "<clock>"
          : value,
    ),
  })
}

// Only a literal, single instruction can finish on an action receipt alone.
// Never infer a missing label, submit a field, or match a clipped prefix.
function exactInstruction(
  goal: string,
  snap: Snapshot,
  space: ActionSpace,
): Decision | null {
  if (
    snap.elementsTruncated ||
    isSimpleHumanCheck(snap) ||
    isBlankPage(snap.url)
  )
    return null
  const click =
    /^(?:click(?: on)?|clique(?:r)? sur) "([^"\r\n]{1,79})"[.]?$/i.exec(
      goal.trim(),
    )
  const type =
    /^(?:type|enter|saisir|saisis) "([^"\r\n]{1,256})" (?:in|into|dans) "([^"\r\n]{1,79})"[.]?$/i.exec(
      goal.trim(),
    )
  const label = click?.[1] ?? type?.[2]
  if (
    !label ||
    isHumanCheckLabel(label) ||
    (type && type[1] !== type[1]?.trim())
  )
    return null
  const rows = snap.elements.filter(
    (row) => row.label.toLowerCase() === label.toLowerCase(),
  )
  const row = rows[0]
  if (
    rows.length !== 1 ||
    !row?.actionable ||
    row.sensitive ||
    row.label !== label ||
    row.editable !== !!type
  )
    return null
  const operation = type ? "TYPE_TEXT" : "CLICK"
  const target = Object.entries(space.heads[operation] ?? {}).find(
    ([, candidate]) => candidate.targetId === row.targetId,
  )?.[0]
  return target
    ? {
        operation,
        target,
        confidence: 1,
        needsUser: 0,
        quote: null,
        textValue: type?.[1] ?? null,
      }
    : null
}

export const SCREEN_HELD_MESSAGE =
  "Stop input. During sign-in, wait for Open-Bot to resume the task automatically. Otherwise wait for the user to finish."

function held(step: number) {
  return result(blankSnapshot, step, "held", SCREEN_HELD_MESSAGE)
}

export async function runNav(opts: {
  goal: string
  extraValues?: string[]
  ask: Ask
  driver: Driver
  maxSteps?: number
  writeText?: (input: {
    goal: string
    label: string
    page: string
  }) => Promise<string>
}): Promise<NavResult> {
  const maxSteps = opts.maxSteps ?? MAX_STEPS
  // System 1 never solves puzzle/text captchas: a solving goal is refused
  // before any navigation or screen interaction. Clicking a single human
  // checkbox is not solving and runs normally.
  if (isCaptchaSolveGoal(opts.goal)) {
    return result(
      blankSnapshot,
      0,
      "needs_user",
      "ob-nav never solves puzzle or text captchas. Bring the page to the user instead.",
    )
  }
  const history: HistoryEntry[] = []
  let waits = 0
  let stale = 0
  let fails = 0
  let humanClicks = 0
  let lastAction: ActionObservation | undefined
  let scrolledBlocked = false
  const excluded = new Set<string>()
  const visitedY = new Set<number>()
  const target = goalUrl(opts.goal)
  const isHeld = () => opts.driver.isHeld?.() === true
  let opened: Opened | NavResult
  try {
    if (isHeld()) return held(0)
    opened = await openGoal(
      opts.driver,
      opts.goal,
      await opts.driver.probe(),
      isHeld,
    )
  } catch (error) {
    if (isHeld()) return held(0)
    return {
      ...result(blankSnapshot, 0, "error", driverMessage(error), "vnc"),
      ...(target ? { requested_url: target } : {}),
    }
  }
  if ("status" in opened) return opened
  let snapshot = opened.snapshot
  const requested = opened.requested
  const redirected = opened.redirected
  // The navigation URL is a destination, never a field value: drop it from
  // the typing pool so --url runs infer real field text instead of typing
  // the URL into search boxes.
  const values = goalValues(opts.goal, opts.extraValues ?? []).filter(
    (value) => value !== requested,
  )
  let retried = false
  const exit = (
    snap: Snapshot,
    step: number,
    status: NavStatus,
    detail: string,
    fallback?: "vnc",
  ): NavResult => ({
    ...result(snap, step, status, detail, fallback),
    ...(requested ? { requested_url: requested } : {}),
    ...(requested && redirected && hostOf(snap.url) !== hostOf(requested)
      ? { motive: "redirect" }
      : {}),
  })
  // Goal words come from the goal text BEFORE the --url fold: for hop goals
  // the start page's own slug words would otherwise match its own title.
  const unfoldedGoal = requested ? opts.goal.replace(requested, " ") : opts.goal
  const goalWords = new Set(
    unfoldedGoal
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3),
  )
  const titleArrived = (snap: Snapshot) => {
    if (!history.some((h) => h.kind === "click" && h.pageChanged)) return null
    const title = snap.title.split(/ [-—–|] /)[0]
    const words = title
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3)
    return words.length > 0 && words.every((w) => goalWords.has(w))
      ? result(snap, step, "done", snap.title || snap.url)
      : null
  }
  // A server-side redirect or a stray handoff can leave the run on a host the
  // goal never named. One re-navigation to the goal url, then give up for real.
  const retryGoal = async (snap: Snapshot): Promise<Snapshot | null> => {
    if (retried || !requested || !opts.driver.navigate) return null
    if (hostOf(snap.url) === hostOf(requested)) return null
    retried = true
    fails = 0
    await opts.driver.navigate(requested)
    return opts.driver.probe()
  }
  // Sitting on the exact goal-named URL is objective arrival — but only for
  // pure-open goals. For hop goals requested is the --url START page, and a
  // dead hop that never left it must not read as success.
  const openOnlyGoal = (() => {
    if (!requested) return false
    const residual = opts.goal
      .replace(requested, " ")
      .replace(/\b(open|go to|visit|navigate to|load|jump to|browse)\b/gi, " ")
      .replace(/[^a-zA-Z0-9]/g, "")
    return residual.length === 0
  })()
  const arrivedExit = (snap: Snapshot, atStep: number) => {
    if (requested && openOnlyGoal && sameUrl(snap.url, requested)) {
      return result(snap, atStep, "done", snap.title || snap.url)
    }
    return null
  }
  // A page-world throw (bot-wall script, torn-down context) must hand off with
  // a usable message instead of aborting the run as a bare "Uncaught".
  let step = 0
  try {
    for (step = 1; step <= maxSteps; step += 1) {
      if (isHeld()) return held(step)
      // Try the human check like any other click, with one retry. Only a
      // check that still stands after that — or escalates into a puzzle,
      // which pageNeedsUser catches — goes to the user.
      if (
        !isBlankPage(snapshot.url) &&
        isSimpleHumanCheck(snapshot) &&
        humanClicks >= HUMAN_CHECK_MAX_CLICKS
      ) {
        return result(
          snapshot,
          step,
          "needs_user",
          "human check did not clear after retry",
        )
      }
      if (!isBlankPage(snapshot.url) && pageNeedsUser(snapshot)) {
        return result(snapshot, step, "needs_user", "the page needs the user")
      }
      if (!isBlankPage(snapshot.url) && pageIsError(snapshot)) {
        return exit(
          snapshot,
          step,
          "blocked",
          snapshot.title
            ? `error page: ${snapshot.title.slice(0, 100)}`
            : "error page",
          "vnc",
        )
      }
      if (
        openOnlyGoal &&
        requested === snapshot.url &&
        !isSimpleHumanCheck(snapshot) &&
        (snapshot.text.trim() || snapshot.elements.length)
      ) {
        const arrived = arrivedExit(snapshot, step)
        if (arrived) return arrived
      }
      const space = buildActionSpace(snapshot, history)
      pruneExcluded(space, excluded)
      const direct =
        step === 1 &&
        opts.driver.isHeld &&
        !requested &&
        !opts.extraValues?.length
          ? exactInstruction(opts.goal, snapshot, space)
          : null
      // Capture before yielding: even an adapter reusing its snapshot object
      // must not silently retarget an index or overwrite an edited value.
      const offered = decisionKey(snapshot)
      const refresh = async () => {
        if (isHeld()) return held(step)
        const fresh = await opts.driver.probe()
        if (isHeld()) return held(step)
        snapshot = fresh
        if (decisionKey(fresh) === offered) return null
        if (pageNeedsUser(fresh))
          return exit(fresh, step, "needs_user", "the page needs the user")
        if (isBlankPage(fresh.url) || pageIsError(fresh))
          return exit(
            fresh,
            step,
            "blocked",
            "page unavailable during inference",
          )
        if (++stale >= DECISION_FAILS || step === maxSteps)
          return exit(fresh, step, "blocked", "page changed during inference")
        excluded.clear()
        waits = 0
        return "stale" as const
      }
      let decision: Decision
      try {
        const ask = () =>
          opts.ask({
            state: buildState(space, snapshot, history, opts.goal),
            questions: buildQuestions(
              space,
              opts.goal,
              values,
              quoteCandidates(snapshot.text),
            ),
            space,
          })
        try {
          decision = direct ?? (await ask())
        } catch (error) {
          // The client already owns transport retries and backoff.
          if (error instanceof System1Error) throw error
          const check = await refresh()
          if (check === "stale") continue
          if (check) return check
          decision = await ask()
        }
      } catch (error) {
        if (isHeld()) return held(step)
        return result(
          snapshot,
          step,
          "error",
          error instanceof Error ? error.message : "decision failed",
          "vnc",
        )
      }
      if (isHeld()) return held(step)
      // Bound browser drivers re-probe after inference. Legacy adapters
      // without browser capabilities only expose their current snapshot.
      if (
        opts.driver.capture ||
        opts.driver.navigate ||
        opts.driver.isHeld ||
        decisionKey(snapshot) !== offered
      ) {
        const check = await refresh()
        if (check === "stale") continue
        if (check) return check
      }
      if (decision.operation !== "TYPE_TEXT") stale = 0
      if (decision.needsUser >= CONFIDENCE_MIN && !isBlankPage(snapshot.url)) {
        if (pageNeedsUser(snapshot)) {
          return result(snapshot, step, "needs_user", "the page needs the user")
        }
        fails += 1
        if (decision.target) {
          excluded.add(`${decision.operation}:${decision.target}`)
        }
        if (fails >= DECISION_FAILS) {
          const retry = await retryGoal(snapshot)
          if (retry) {
            snapshot = retry
            continue
          }
          const arrived = arrivedExit(snapshot, step) ?? titleArrived(snapshot)
          if (arrived) return arrived
          return exit(
            snapshot,
            step,
            "low_confidence",
            redirected
              ? `redirected to ${hostOf(snapshot.url) || snapshot.url}`
              : "false handoff",
            "vnc",
          )
        }
        continue
      }
      const reversible =
        decision.operation === "SCROLL_DOWN" ||
        decision.operation === "SCROLL_UP" ||
        decision.operation === "WAIT"
      // DONE claims the whole goal; a low-confidence DONE is a false success,
      // the worst failure mode, so it keeps the full bar and no near-miss.
      const floor =
        decision.operation === "DONE"
          ? CONFIDENCE_MIN
          : reversible
            ? SCROLL_CONFIDENCE_MIN
            : CONFIDENCE_MIN - NEAR_MISS_MARGIN
      if (decision.operation !== "BLOCKED" && decision.confidence < floor) {
        fails += 1
        if (decision.target) {
          excluded.add(`${decision.operation}:${decision.target}`)
        }
        if (fails >= DECISION_FAILS) {
          const retry = await retryGoal(snapshot)
          if (retry) {
            snapshot = retry
            continue
          }
          const arrived = arrivedExit(snapshot, step) ?? titleArrived(snapshot)
          if (arrived) return arrived
          return exit(
            snapshot,
            step,
            "low_confidence",
            decision.operation,
            "vnc",
          )
        }
        continue
      }
      if (decision.operation === "BLOCKED") {
        fails += 1
        if (snapshot.canScrollDown && !scrolledBlocked) {
          scrolledBlocked = true
          await opts.driver.act({ kind: "scroll", direction: "down" })
          snapshot = await opts.driver.probe()
          continue
        }
        if (fails >= DECISION_FAILS) {
          const retry = await retryGoal(snapshot)
          if (retry) {
            snapshot = retry
            continue
          }
          const arrived = arrivedExit(snapshot, step) ?? titleArrived(snapshot)
          if (arrived) return arrived
          return exit(snapshot, step, "blocked", "no offered move", "vnc")
        }
        continue
      }
      const nearMiss =
        !reversible &&
        decision.operation !== "BLOCKED" &&
        decision.operation !== "DONE" &&
        decision.confidence < CONFIDENCE_MIN
      if (!nearMiss && !reversible && decision.operation !== "TYPE_TEXT") {
        fails = 0
      }
      if (decision.operation === "DONE") {
        // An extraction goal is answered with the model's page_quote pick —
        // a verbatim snippet offered in the question criteria — instead of
        // the page title, which reads as success while saying nothing. The
        // whitespace-normalized substring check keeps an off-list echo from
        // passing as a quote.
        const quote =
          decision.quote &&
          snapshot.text.replace(/\s+/g, " ").includes(decision.quote)
            ? decision.quote
            : null
        return result(
          snapshot,
          step,
          "done",
          quote || snapshot.title || snapshot.url,
        )
      }
      if (decision.operation === "WAIT") {
        waits += 1
        if (waits > 5) {
          return result(
            snapshot,
            step,
            "blocked",
            "the page did not change",
            "vnc",
          )
        }
        await opts.driver.act({ kind: "wait" })
        snapshot = await opts.driver.probe()
        continue
      }
      waits = 0
      const candidate = decision.target
        ? space.heads[decision.operation]?.[decision.target]
        : undefined
      if (
        !candidate &&
        decision.operation !== "SCROLL_DOWN" &&
        decision.operation !== "SCROLL_UP"
      ) {
        return result(snapshot, step, "blocked", "missing target", "vnc")
      }
      if (decision.operation === "TYPE_TEXT") {
        let text = direct?.textValue ?? typedValue(decision, values)
        if (!text && opts.writeText) {
          text = await opts
            .writeText({
              goal: opts.goal,
              label: candidate?.label || "",
              page: snapshot.text,
            })
            .catch(() => "")
          const check = await refresh()
          if (check === "stale") continue
          if (check) return check
        }
        if (!text) {
          return {
            ...result(
              snapshot,
              step,
              "need_text",
              candidate?.label || "field",
              "vnc",
            ),
            field: candidate?.label || "",
          }
        }
        stale = 0
        const before = pageKey(snapshot)
        const evidence = await opts.driver.act({
          kind: "type",
          targetId: candidate?.targetId ?? "",
          text,
        })
        lastAction = evidence || undefined
        if (
          evidence &&
          (actionExitCode(evidence) !== 0 || evidence.nextAction !== "none")
        )
          return {
            ...exit(
              snapshot,
              step,
              "blocked",
              "Action outcome is unverified; inspect before acting again.",
            ),
            action: evidence,
          }
        snapshot = await opts.driver.probe()
        if (direct) {
          if (isHeld()) return held(step)
          const verified = evidence?.verification === "postcondition_met"
          return {
            ...exit(
              snapshot,
              step,
              verified ? "done" : "blocked",
              verified
                ? "Field value verified"
                : "Inspect field before retrying",
            ),
            action: evidence || undefined,
          }
        }
        const pageChanged =
          evidence?.verification === "postcondition_met" ||
          pageKey(snapshot) !== before
        history.push({
          action: candidate?.label || text,
          kind: "type",
          pageChanged,
        })
        // A near-miss that visibly did something cools the counter; one that
        // changed nothing warms it. Same for a full-confidence TYPE that
        // changed nothing: repeating a dead keystroke is thrash.
        if (!pageChanged) {
          fails += 1
          if (fails >= DECISION_FAILS) {
            const arrived =
              arrivedExit(snapshot, step) ?? titleArrived(snapshot)
            if (arrived) return arrived
            return exit(
              snapshot,
              step,
              "low_confidence",
              decision.operation,
              "vnc",
            )
          }
        } else {
          fails = 0
        }
        continue
      }
      const before = pageKey(snapshot)
      const action = actFor(decision.operation, candidate)
      const scrolling =
        decision.operation === "SCROLL_DOWN" ||
        decision.operation === "SCROLL_UP"
      const beforeY = scrolling ? (snapshot.scrollY ?? -1) : -1
      if (scrolling && beforeY >= 0) visitedY.add(Math.round(beforeY / 64))
      // biome-ignore lint/suspicious/noConfusingVoidType: legacy driver return
      let evidence: void | ActionObservation
      try {
        evidence = await opts.driver.act(action)
        lastAction = evidence || undefined
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        if (!/target covered/i.test(message) || !decision.target) throw error
        // The element sat behind a transient overlay: re-probe the fresh
        // page, drop the covered target, and let the model re-decide.
        excluded.add(`${decision.operation}:${decision.target}`)
        snapshot = await opts.driver.probe()
        const arrived = arrivedExit(snapshot, step) ?? titleArrived(snapshot)
        if (arrived) return arrived
        continue
      }
      if (
        evidence &&
        (actionExitCode(evidence) !== 0 || evidence.nextAction !== "none")
      )
        return {
          ...exit(
            snapshot,
            step,
            "blocked",
            "Action outcome is unverified; inspect before acting again.",
          ),
          action: evidence,
        }
      snapshot = await opts.driver.probe()
      if (direct) {
        if (isHeld()) return held(step)
        const verified = evidence?.verification === "observed_change"
        return {
          ...exit(
            snapshot,
            step,
            verified ? "done" : "blocked",
            verified
              ? "Click produced an observed change"
              : "Inspect page before retrying",
          ),
          action: evidence || undefined,
        }
      }
      const pageChanged =
        evidence?.verification === "observed_change" ||
        pageKey(snapshot) !== before
      if (scrolling) {
        let scrollProgress = false
        if (beforeY >= 0 && snapshot.scrollY !== undefined) {
          const cell = Math.round(snapshot.scrollY / 64)
          scrollProgress =
            Math.abs(snapshot.scrollY - beforeY) >= 8 && !visitedY.has(cell)
          if (scrollProgress) visitedY.add(cell)
        }
        if (!scrollProgress) {
          // Scrolling in place or revisiting territory is thrash, not progress.
          fails += 1
          if (fails >= DECISION_FAILS) {
            const retry = await retryGoal(snapshot)
            if (retry) {
              snapshot = retry
              continue
            }
            const arrived =
              arrivedExit(snapshot, step) ?? titleArrived(snapshot)
            if (arrived) return arrived
            return exit(
              snapshot,
              step,
              "low_confidence",
              "scroll made no progress",
              "vnc",
            )
          }
        } else {
          fails = 0
        }
      }
      if (
        decision.operation === "CLICK" &&
        candidate &&
        isHumanCheckLabel(candidate.label)
      ) {
        humanClicks += 1
      }
      history.push({
        action: candidate?.label || decision.operation,
        kind:
          decision.operation === "CLICK"
            ? "click"
            : decision.operation.toLowerCase(),
        pageChanged,
      })
      if (nearMiss) {
        // A near-miss that navigated did its job; one that changed nothing
        // warms the counter toward the fallback handoff.
        if (pageChanged) {
          fails = 0
        } else {
          fails += 1
          if (fails >= DECISION_FAILS) {
            const arrived =
              arrivedExit(snapshot, step) ?? titleArrived(snapshot)
            if (arrived) return arrived
            return exit(
              snapshot,
              step,
              "low_confidence",
              decision.operation,
              "vnc",
            )
          }
        }
      }
    }
  } catch (error) {
    if (isHeld()) return held(step)
    if (lastAction)
      return {
        ...exit(
          snapshot,
          step,
          "blocked",
          "Post-action observation is unavailable; inspect before acting again.",
        ),
        action: { ...lastAction, nextAction: "inspect" },
      }
    const arrived = openOnlyGoal ? arrivedExit(snapshot, step) : null
    if (arrived) return arrived
    return exit(snapshot, step, "blocked", driverMessage(error), "vnc")
  }
  return exit(snapshot, maxSteps, "blocked", "step cap", "vnc")
}

type Opened = {
  snapshot: Snapshot
  requested: string
  redirected: boolean
}

async function openGoal(
  driver: Driver,
  goal: string,
  snapshot: Snapshot,
  isHeld: () => boolean,
): Promise<Opened | NavResult> {
  if (isHeld()) return held(0)
  const target = goalUrl(goal)
  if (isBlankPage(snapshot.url) && !target) {
    return result(snapshot, 0, "blocked", "no url")
  }
  if (
    !target ||
    (!isBlankPage(snapshot.url) && sameUrl(snapshot.url, target))
  ) {
    return { snapshot, requested: target, redirected: false }
  }
  if (!driver.navigate) {
    return {
      ...result(snapshot, 0, "error", "cannot open url", "vnc"),
      ...(target ? { requested_url: target } : {}),
    }
  }
  await driver.navigate(target)
  if (isHeld()) return held(0)
  snapshot = await driver.probe()
  for (
    let attempt = 0;
    attempt < 8 &&
    (isBlankPage(snapshot.url) ||
      (!snapshot.text.trim() &&
        !snapshot.elements.length &&
        !pageIsError(snapshot) &&
        !pageNeedsUser(snapshot)));
    attempt += 1
  ) {
    if (isHeld()) return held(0)
    await driver.act({ kind: "wait" })
    snapshot = await driver.probe()
  }
  if (isBlankPage(snapshot.url)) {
    return {
      ...result(snapshot, 0, "error", "page did not load", "vnc"),
      ...(target ? { requested_url: target } : {}),
    }
  }
  return {
    snapshot,
    requested: target,
    redirected: hostOf(snapshot.url) !== hostOf(target),
  }
}

function pruneExcluded(space: ActionSpace, excluded: Set<string>) {
  for (const [operation, head] of Object.entries(space.heads)) {
    for (const key of Object.keys(head)) {
      const candidate = head[key]
      if (
        excluded.has(`${operation}:${key}`) ||
        excluded.has(`${operation}:${candidate.targetId}`)
      ) {
        delete head[key]
      }
    }
    if (Object.keys(head).length === 0) {
      delete space.heads[operation]
      space.operations = space.operations.filter((item) => item !== operation)
    }
  }
}

function typedValue(decision: Decision, values: string[]) {
  if (values.length === 0) return ""
  if (decision.textValue && decision.textValue !== NONE_VALUE) {
    return values.includes(decision.textValue) ? decision.textValue : ""
  }
  return values.length === 1 ? values[0] : ""
}

function actFor(operation: string, candidate: Candidate | undefined): Act {
  if (operation === "SCROLL_DOWN") return { kind: "scroll", direction: "down" }
  if (operation === "SCROLL_UP") return { kind: "scroll", direction: "up" }
  if (operation === "PRESS_ENTER") {
    return { kind: "enter", targetId: candidate?.targetId ?? "" }
  }
  if (operation === "SELECT") {
    return {
      kind: "select",
      targetId: candidate?.targetId ?? "",
      label: candidate?.optionLabel ?? "",
    }
  }
  return { kind: "click", targetId: candidate?.targetId ?? "" }
}

function result(
  snapshot: Snapshot,
  steps: number,
  status: NavStatus,
  detail: string,
  fallback?: "vnc",
): NavResult {
  return {
    status,
    steps,
    url: snapshot.url,
    title: snapshot.title,
    detail,
    ...(fallback ? { fallback } : {}),
  }
}

function driverMessage(error: unknown) {
  return error instanceof Error ? error.message : "screen did not respond"
}

const blankSnapshot: Snapshot = {
  url: "",
  title: "",
  text: "",
  canScrollDown: false,
  canScrollUp: false,
  elements: [],
}
