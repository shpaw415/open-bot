import { spawn } from "node:child_process"
import type { Db } from "@open-bot/db"
import { names } from "./env"
import { matchesLoginRefusal } from "./nav/desktop-login-sites"
import {
  type WebsiteBrowser,
  type WebsiteView,
  websitePipe,
} from "./website-browser"
import { WebsiteViewer } from "./website-viewer"

export function startDesktopGuide(
  owner: string,
  thread: string,
  id: string,
  origin: string,
  epoch?: string,
) {
  const child = spawn(
    "docker",
    [
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      ...(epoch ? ["-e", "OPEN_BOT_LOGIN_EPOCH=" + epoch] : []),
      names(owner).opencode,
      "bun",
      "/opt/open-bot/nav/desktop-guided.ts",
      thread,
      id,
      origin,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  )
  return websitePipe(child, () => child.kill())
}

type Step = {
  state:
    | "guided"
    | "checking"
    | "aiEntry"
    | "aiEmail"
    | "aiCode"
    | "accountPicker"
    | "persistence"
    | "rejected"
    | "unsupported"
    | "review"
    | "desktop"
  stage?: string
  reason?: string
  image?: string
  identifier?: WebsiteView["identifier"]
  error?: string
}

const stopReasons = new Set([
  "challenge",
  "steam_guard",
  "ai_password",
  "ai_challenge",
  "account_picker",
  "changed",
  "correction_changed",
  "destination",
  "locked",
  "limited",
  "denied",
  "recovery",
  "timeout",
  "unconfirmed",
  "unavailable",
])

function canCheckStatus(step: Step) {
  return (
    step.state === "unsupported" &&
    ["unknown", "changed", "timeout"].includes(step.reason ?? "")
  )
}

// The owner can request a submit, never declare its outcome. Only a fresh
// negative response following that submit consumes one of the two attempts.
export class DesktopSteps {
  private step: Step = { state: "checking", reason: "loading" }
  private revision: string = crypto.randomUUID()
  private viewer?: WebsiteViewer
  private submitted?: string
  private deadline = Date.now() + 30000
  private awaitingApproval = false
  private failures = 0
  private aiChoices = new Set<string>()
  private stamp?: string
  private confirmAgain = false
  private identifier?: WebsiteView["identifier"]
  private reported = false
  constructor(
    private start: () => WebsiteBrowser,
    private db: Db,
    private owner: string,
    private session: string,
    private current: () => boolean,
    private ai: boolean,
    private report?: (change: NonNullable<WebsiteView["loginChange"]>) => void,
  ) {
    this.chrome = start()
  }
  private chrome: WebsiteBrowser

  get reviewed() {
    return this.step.state === "review" ? this.stamp : undefined
  }
  get fallback() {
    return this.failures === 2 && this.step.state === "desktop"
  }
  get waitingForViewer() {
    return this.step.state === "guided" && !!this.viewer
  }
  get result() {
    return {
      ...this.step,
      revision: this.revision,
      attemptsUsed: this.failures,
    }
  }
  canFinish(revision: unknown) {
    return !!this.reviewed && this.revision === revision
  }
  private account(view: WebsiteView) {
    if (
      view.phase !== "account" ||
      !view.image ||
      !view.generation ||
      !/^[a-f0-9]{64}$/.test(view.generation)
    )
      return
    this.stamp = view.generation
    return this.set({
      state: "review",
      image: view.image,
      ...(this.confirmAgain && { error: "review_again" }),
    })
  }
  private async reviewDesktop() {
    this.chrome = this.start()
    try {
      const view = await this.chrome
        .run({ action: "review" })
        .catch((): WebsiteView => ({}))
      if (!this.current()) return this.stop("closed")
      return (
        this.account(view) ??
        this.set({
          state: "desktop",
          reason:
            view.error &&
            ["stillSigningIn", "wrongPage", "wrongTab", "tabClosed"].includes(
              view.error,
            )
              ? view.error
              : "notReady",
        })
      )
    } finally {
      this.chrome.close()
    }
  }
  close() {
    this.viewer?.close(true)
    this.chrome.close()
  }
  private set(step: Step) {
    if (step.state !== "checking" && step.state !== "unsupported")
      this.awaitingApproval = false
    if (step.state !== "checking") this.confirmAgain = false
    this.viewer?.close(true)
    this.revision = crypto.randomUUID()
    this.step = step
    return this.result
  }
  private stop(reason?: string) {
    this.submitted = undefined
    return this.set({
      state: "unsupported",
      reason: reason && stopReasons.has(reason) ? reason : "unknown",
    })
  }
  private async run(command: Record<string, unknown>) {
    const view = await this.chrome
      .run(command)
      .catch((): WebsiteView => ({ reason: "unavailable" }))
    if (!this.current()) return this.stop("closed")
    if (this.ai && (view.phase === "password" || view.phase === "credentials"))
      return this.stop("ai_password")
    const change = view.loginChange
    if (
      command.action === "inspect" &&
      !this.ai &&
      change &&
      !this.reported &&
      ((change === "location" && view.phase === "checking") ||
        ((change === "unmapped" || change === "location") &&
          view.phase === "unsupported" &&
          view.reason === "changed") ||
        ((change === "form" || change === "location") &&
          (view.phase === "username" ||
            view.phase === "credentials" ||
            view.phase === "password")))
    ) {
      this.reported = true
      this.report?.(change)
    }
    if (view.identifier) this.identifier = view.identifier
    if (view.phase === "rejected") {
      if (
        !this.submitted ||
        !view.reason ||
        !matchesLoginRefusal(this.submitted, view.reason)
      )
        return this.stop(view.reason)
      const submitted = this.submitted
      this.submitted = undefined
      if (++this.failures === 2) {
        this.close()
        return this.set({
          state: "desktop",
          reason: view.reason,
          identifier: this.identifier,
        })
      }
      // An expired AI code needs a fresh request even if the old field is
      // editable. Other corrections still require a new edit and submission.
      const stage =
        this.ai && view.reason === "expired_code"
          ? undefined
          : view.correctionStage
      return this.set({
        ...(stage === submitted
          ? { state: "guided" as const, stage }
          : { state: "rejected" as const }),
        reason: view.reason,
        identifier: this.identifier,
      })
    }
    const approval =
      view.phase === "device" || (this.ai && view.phase === "aiInbox")
    if (view.phase === "checking" || approval) {
      // A last look can discover a new approval step, but cannot renew a
      // pending one, even after a timeout or a transient loading screen.
      if (command.finalCheck && (!approval || this.awaitingApproval))
        return this.stop("unconfirmed")
      if (approval) {
        this.submitted = undefined
        if (!this.awaitingApproval) this.deadline = Date.now() + 120000
        this.awaitingApproval = true
      }
      // A slow response is inconclusive. Refresh can still observe the one
      // outstanding submission without sending it again.
      const overdue = Date.now() - this.deadline
      if (overdue > 0) {
        if (this.submitted && overdue <= 20000)
          return this.set({ state: "checking", reason: "slow" })
        return this.set({ state: "unsupported", reason: "timeout" })
      }
      return this.set({
        state: "checking",
        reason: approval ? view.phase : "loading",
        ...(view.phase === "device" && view.image && { image: view.image }),
      })
    }
    this.submitted = undefined
    if (view.phase === "persistence" || view.phase === "accountPicker")
      return this.set({ state: view.phase })
    if (
      this.ai &&
      (view.phase === "aiEntry" ||
        view.phase === "aiEmail" ||
        view.phase === "aiCode")
    ) {
      // A stale page must never offer a second code request on a new revision.
      if (this.aiChoices.has(view.phase)) return this.stop("ai_challenge")
      return this.set({ state: view.phase })
    }
    const account = this.account(view)
    if (account) return account
    if (
      view.phase &&
      ["username", "credentials", "password", "code"].includes(view.phase)
    )
      return this.set({
        state: "guided",
        stage: view.phase,
        identifier: view.identifier ?? this.identifier,
        ...(view.error &&
          this.step.stage === view.phase &&
          this.step.reason && { reason: this.step.reason }),
        error: view.error,
      })
    return this.stop(view.reason)
  }

  async handle(action: string, input: Record<string, unknown>) {
    if (!this.current()) return { state: "interrupted" }
    // Never reopen guided entry after the second confirmed rejection.
    if (this.failures === 2) {
      if (action === "recheck" && this.reviewed) {
        this.confirmAgain = true
        return this.reviewDesktop()
      }
      if (input.revision !== this.revision) return this.result
      if (action === "back" && this.reviewed)
        return this.set({ state: "desktop", reason: "returned" })
      if (
        (action === "review" && this.fallback) ||
        (action === "refresh" && this.reviewed)
      )
        return this.reviewDesktop()
      return this.result
    }
    if (action === "status" || action === "open") {
      if (this.step.state === "checking") return this.run({ action: "inspect" })
      return this.result
    }
    const refresh = action === "refresh" && input.revision === this.revision
    if (refresh && canCheckStatus(this.step)) {
      const result = await this.run({ action: "inspect", finalCheck: true })
      return canCheckStatus(result) ? this.stop("unconfirmed") : result
    }
    if (action === "recheck" || (refresh && this.step.state === "review")) {
      // Keep a failed confirmation distinct from a voluntary preview
      // refresh, even if the updated account page is still loading.
      this.confirmAgain = action === "recheck"
      this.deadline = Date.now() + 30000
      return this.run({ action: "inspect" })
    }
    if (input.revision !== this.revision) return this.result
    if (
      ((action === "stay" || action === "once") &&
        this.step.state === "persistence") ||
      (action === "enterEmail" && this.step.state === "accountPicker") ||
      (action === "openLogin" && this.step.state === "aiEntry") ||
      (action === "chooseEmail" && this.step.state === "aiEmail") ||
      (action === "sendCode" && this.step.state === "aiCode")
    ) {
      if (this.ai) this.aiChoices.add(this.step.state)
      this.deadline = Date.now() + 30000
      return this.run({ action })
    }
    if (action === "retry" && this.step.state === "rejected") {
      this.aiChoices.clear()
      this.deadline = Date.now() + 30000
      return this.run({ action: "retry" })
    }
    const stage = this.step.stage
    if (this.step.state !== "guided" || !stage) return this.result
    if (action === "attach") {
      // Only replace an unclaimed ticket. A reconnect or a second tab must
      // never take the fields away from someone who is typing.
      if (this.viewer?.connected) return { state: "busy" }
      this.viewer?.close(true)
      const revision = this.revision
      const viewer: WebsiteViewer = new WebsiteViewer({
        db: this.db,
        owner: this.owner,
        session: this.session,
        chrome: this.chrome,
        stage,
        en: input.en === true,
        readOnly: false,
        current: () =>
          this.viewer === viewer &&
          this.current() &&
          this.revision === revision,
        blocked: (reason) => {
          if (this.viewer === viewer) this.stop(reason)
        },
        disconnected: () => {
          if (this.viewer === viewer) this.viewer = undefined
        },
      })
      this.viewer = viewer
      return { state: "ticket", ticket: viewer.ticket }
    }
    if (action === "commit") {
      const generation = this.viewer?.take(input.epoch, input.sequence)
      if (!generation) return { ...this.result, error: "stale" }
      this.submitted = stage
      this.deadline = Date.now() + 30000
      return this.run({ action: "commit", generation })
    }
    return this.result
  }
}
