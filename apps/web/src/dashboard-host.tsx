import Button from "@shpaw415/mui-lite/Button"
import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from "react"
import {
  type DashboardActionName,
  type DashboardDestination,
  type DashboardRequest,
  nativeSlotAllowed,
  parseDashboardRequest,
} from "../../../packages/plugin-kit/src/dashboard-actions"
import AccessibleDialog, {
  DialogTitle,
  DialogContent,
  DialogActions,
} from "./AccessibleDialog"
import {
  activateProviderAccount,
  clientId,
  fetchProviderAccounts,
  mintAccountSwitchApproval,
  releaseAccountSwitchApproval,
  type ProviderAccountSummary,
  type SubscriptionProviderId,
} from "./api"
import type {
  DashboardChat,
  DashboardOperation,
  DashboardPrepared,
} from "./dashboard-chat"
import {
  DashboardPicker,
  type DashboardNavigate,
  type DashboardSelection,
  verifyDashboardSelection,
} from "./dashboard-navigation"
import {
  releaseDashboardApproval,
  reviewDashboardAction,
  verifyDashboardSpeech,
} from "./dashboard-speech"
import { soleReview } from "./desktop/peer"
import { overlayDepth } from "./dialog-a11y"
import type { WindowId } from "./plugin-storage"
import type { InstalledPluginInfo } from "./plugin-ui"
import { uiController } from "./ui-control/runtime"

const labels: Record<DashboardActionName, [string, string]> = {
  "open.home": ["Open Home", "Ouvrir l’accueil"],
  "open.help": ["Open Help", "Ouvrir l’aide"],
  "open.apps": ["Open Apps", "Ouvrir les applications"],
  "open.chat": ["Open Chat", "Ouvrir la conversation"],
  "open.automations": ["Open Automations", "Ouvrir les automatisations"],
  "open.media": ["Open Media", "Ouvrir les médias"],
  "open.projects": ["Open Projects", "Ouvrir les projets"],
  "open.voice": ["Open Voice settings", "Ouvrir les réglages de la voix"],
  "open.language": ["Open Language settings", "Ouvrir les réglages de langue"],
  "chat.dictate": ["Dictate into this draft", "Dicter dans ce brouillon"],
  "chat.readMessage": [
    "Read this reply aloud",
    "Lire cette réponse à voix haute",
  ],
  "chat.autoRead": [
    "Read new replies for 10 minutes",
    "Lire les nouvelles réponses pendant 10 minutes",
  ],
  "chat.insertDraft": ["Append to this draft", "Ajouter au brouillon"],
}

export function dashboardActionLabel(action: DashboardActionName, fr: boolean) {
  return labels[action][fr ? 1 : 0]
}

type Props = {
  fr: boolean
  plugins: InstalledPluginInfo[]
  identity: string
  tourActive: boolean
  navigate: DashboardNavigate
  children: ReactNode
}
type Receipt = { status: "accepted" | "completed"; handle?: string }
export type DashboardCaller = {
  plugin: InstalledPluginInfo
  owner: object
  windowId?: WindowId
  menuThread?: { id: string; title: string }
  valid: () => boolean
  signal?: AbortSignal
}
type Job = {
  caller: DashboardCaller
  request: DashboardRequest
  controller: AbortController
  route: string
  chat?: DashboardChat
  prepared?: DashboardPrepared
  message?: string
  token?: string
  recipient?: string
  resolve: (r: Receipt) => void
  reject: (error: Error) => void
  expires: number
  operation?: DashboardOperation
  handle: string
  committing?: boolean
  choices: { id: string; text: string }[]
}

const active = (chat: DashboardChat) => {
  const el = chat.element()
  return (
    !!el?.isConnected &&
    !el.closest("[hidden]") &&
    el.getClientRects().length > 0
  )
}

function refuse(code: string): never {
  throw Error(code)
}
function stale(): never {
  return refuse("stale_context")
}

export type AccountSwitchReviewJob = {
  id: string
  caller: DashboardCaller
  provider: SubscriptionProviderId
  accountId: string
  approvalToken: string
  currentAccount: ProviderAccountSummary | null
  targetAccount: ProviderAccountSummary
  resolve: (receipt: {
    status:
      | "completed"
      | "pending_drain"
      | "queued_for_boot"
      | "denied"
      | "busy"
      | "unavailable"
    provider: SubscriptionProviderId
    accountId: string
  }) => void
  expires: number
  committing?: boolean
  cleanup?: () => void
}

const VALID_OAUTH_PROVIDERS = new Set<string>([
  "openai",
  "codex",
  "claude-code",
  "antigravity",
])
const SWITCH_DENY_COOLDOWN_MS = 5_000

// The coordinator belongs to one authenticated shell. Chat and frame identities
// are object capabilities and are never serialized into history or app messages.
export class DashboardCoordinator {
  chats = new Set<DashboardChat>()
  jobs = new Set<Job>()
  review?: Job
  accountReview?: AccountSwitchReviewJob
  private accountReviewPending = false
  private rates = new Map<string, number[]>()
  private accountListRates = new Map<string, number[]>()
  private accountSwitchRates = new Map<string, number[]>()
  private accountDenyUntil = new Map<string, number>()
  constructor(
    public props: Props,
    private render: (job?: Job) => void,
    private renderAccountReview?: (job?: AccountSwitchReviewJob) => void,
  ) {}

  private accountsAuthorized(
    caller: DashboardCaller,
    scope: "read" | "switch",
  ) {
    const p = this.props.plugins.find((p) => p.id === caller.plugin.id)
    const grants = p?.manifest.permissions?.providerAccounts
    return (
      !!p?.enabled &&
      !!p.frameRevision &&
      p.frameRevision === caller.plugin.frameRevision &&
      p.pluginId === caller.plugin.pluginId &&
      Array.isArray(grants) &&
      grants.includes(scope) &&
      !caller.signal?.aborted &&
      caller.valid() &&
      !document.hidden &&
      !this.props.tourActive &&
      !uiController.snapshot().held
    )
  }

  endAccountReview(
    job: AccountSwitchReviewJob,
    status: "completed" | "pending_drain" | "queued_for_boot" | "denied" | "busy" | "unavailable",
  ) {
    if (this.accountReview !== job) return
    this.accountReview = undefined
    job.cleanup?.()
    this.renderAccountReview?.(undefined)
    if (!job.committing && job.approvalToken) {
      void releaseAccountSwitchApproval(job.approvalToken).catch(() => {})
    }
    if (status === "denied") {
      this.accountDenyUntil.set(
        job.caller.plugin.id,
        Date.now() + SWITCH_DENY_COOLDOWN_MS,
      )
    }
    job.resolve({
      status,
      provider: job.provider,
      accountId: job.accountId,
    })
  }

  async commitAccountReview(job: AccountSwitchReviewJob) {
    if (this.accountReview !== job || job.committing) return
    if (
      !this.accountsAuthorized(job.caller, "switch") ||
      overlayDepth() !== 1 ||
      Date.now() >= job.expires
    ) {
      this.endAccountReview(job, "unavailable")
      return
    }
    job.committing = true
    try {
      const switched = await activateProviderAccount(job.accountId, {
        approvalToken: job.approvalToken,
      })
      this.endAccountReview(job, switched.status)
    } catch {
      this.endAccountReview(job, "unavailable")
    }
  }

  async requestAccounts(
    caller: DashboardCaller,
    raw: unknown,
  ): Promise<unknown> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      refuse("invalid_request")
    const req = raw as Record<string, unknown>
    const now = Date.now()
    if (req.op === "list") {
      if (
        Object.keys(req).some((k) => k !== "op" && k !== "provider") ||
        (req.provider !== undefined &&
          (typeof req.provider !== "string" ||
            !VALID_OAUTH_PROVIDERS.has(req.provider)))
      ) {
        refuse("invalid_request")
      }
      if (!this.accountsAuthorized(caller, "read")) refuse("unavailable")
      const hits = (this.accountListRates.get(caller.plugin.id) ?? []).filter(
        (t) => t > now - 60_000,
      )
      if (hits.length >= 30) refuse("rate_limited")
      this.accountListRates.set(caller.plugin.id, [...hits, now])
      const provider = req.provider as SubscriptionProviderId | undefined
      const res = await fetchProviderAccounts(provider)
      // Re-verify caller authorization after async fetch (frame may have hidden/unloaded).
      if (!this.accountsAuthorized(caller, "read")) refuse("unavailable")
      const sanitized = res.accounts
        .filter((a) => a.scope === "personal")
        .map((a) => ({
          accountId: a.accountId,
          label: a.label,
          provider: a.provider,
          active: a.active,
          weeklyRemainingPct: a.weeklyRemainingPct,
          shortWindowRemainingPct: a.shortWindowRemainingPct,
          resetAt: a.resetAt,
          weeklyResetAt: a.weeklyResetAt,
          shortWindowResetAt: a.shortWindowResetAt,
          status: a.status,
          observedAt: a.observedAt,
          stale: a.stale,
        }))
      return { accounts: sanitized }
    }
    if (req.op === "switch") {
      if (
        Object.keys(req).some(
          (k) => k !== "op" && k !== "provider" && k !== "accountId",
        ) ||
        typeof req.provider !== "string" ||
        !VALID_OAUTH_PROVIDERS.has(req.provider) ||
        typeof req.accountId !== "string" ||
        !req.accountId
      ) {
        refuse("invalid_request")
      }
      const provider = req.provider as SubscriptionProviderId
      const accountId = req.accountId
      if (!this.accountsAuthorized(caller, "switch")) refuse("unavailable")
      if (
        this.review ||
        this.accountReview ||
        this.accountReviewPending ||
        overlayDepth() ||
        uiController.snapshot().busy
      ) {
        return { status: "busy", provider, accountId }
      }
      if ((this.accountDenyUntil.get(caller.plugin.id) ?? 0) > now) {
        return { status: "denied", provider, accountId }
      }
      const hits = (
        this.accountSwitchRates.get(caller.plugin.id) ?? []
      ).filter((t) => t > now - 60_000)
      if (hits.length >= 10) refuse("rate_limited")
      this.accountSwitchRates.set(caller.plugin.id, [...hits, now])

      // Synchronously reserve the sole-review slot before any async await so
      // concurrent ticks from a plugin cannot race past the review guard.
      this.accountReviewPending = true
      let mintedToken = ""
      try {
        let fetched: ProviderAccountSummary[]
        try {
          fetched = (await fetchProviderAccounts(provider)).accounts.filter(
            (a) => a.scope === "personal",
          )
        } catch {
          return { status: "unavailable", provider, accountId }
        }
        if (
          !this.accountsAuthorized(caller, "switch") ||
          this.review ||
          this.accountReview ||
          overlayDepth() ||
          uiController.snapshot().busy
        ) {
          return { status: "busy", provider, accountId }
        }
        const target = fetched.find((a) => a.accountId === accountId)
        if (!target || target.status === "reauth_required") {
          // Return generic "unavailable" pre-consent without leaking account details.
          return { status: "unavailable", provider, accountId }
        }
        if (target.active) {
          return { status: "completed", provider, accountId }
        }
        const currentAccount = fetched.find((a) => a.active) ?? null
        // Pre-mint the single-use approval BEFORE showing the dialog so the
        // server-side SHA-256 fingerprint binds the exact account state shown
        // to the user (preventing TOCTOU swaps between display and click).
        let minted: { token: string; expiresAt: number }
        try {
          minted = await mintAccountSwitchApproval({
            pluginId: caller.plugin.pluginId,
            installId: caller.plugin.id,
            revision: caller.plugin.frameRevision ?? "",
            provider,
            accountId,
          })
          mintedToken = minted.token
        } catch {
          return { status: "unavailable", provider, accountId }
        }
        if (
          !this.accountsAuthorized(caller, "switch") ||
          this.review ||
          this.accountReview ||
          overlayDepth() ||
          uiController.snapshot().busy
        ) {
          void releaseAccountSwitchApproval(mintedToken).catch(() => {})
          mintedToken = ""
          return { status: "busy", provider, accountId }
        }
        const expires = Math.min(Date.now() + 60_000, minted.expiresAt)
        const tokenForJob = mintedToken
        mintedToken = ""
        return await new Promise((resolve) => {
          const job: AccountSwitchReviewJob = {
            id: crypto.randomUUID(),
            caller,
            provider,
            accountId,
            approvalToken: tokenForJob,
            currentAccount,
            targetAccount: target,
            resolve,
            expires,
          }
          const onAbort = () => this.endAccountReview(job, "unavailable")
          caller.signal?.addEventListener("abort", onAbort, { once: true })
          const timer = window.setTimeout(
            () => this.endAccountReview(job, "unavailable"),
            Math.max(1_000, expires - Date.now()),
          )
          job.cleanup = () => {
            window.clearTimeout(timer)
            caller.signal?.removeEventListener("abort", onAbort)
          }
          this.accountReview = job
          this.accountReviewPending = false
          this.renderAccountReview?.(job)
        })
      } finally {
        this.accountReviewPending = false
        if (mintedToken) {
          void releaseAccountSwitchApproval(mintedToken).catch(() => {})
        }
      }
    }
    refuse("invalid_request")
  }

  private authorized(caller: DashboardCaller, action: DashboardActionName) {
    const p = this.props.plugins.find((p) => p.id === caller.plugin.id)
    return (
      !!p?.enabled &&
      !!p.frameRevision &&
      p.frameRevision === caller.plugin.frameRevision &&
      p.pluginId === caller.plugin.pluginId &&
      p.manifest.permissions?.dashboardActions?.includes(action) &&
      !caller.signal?.aborted &&
      caller.valid() &&
      !document.hidden &&
      !this.props.tourActive &&
      !uiController.snapshot().held
    )
  }

  allowed(job: Job) {
    const { caller, request, chat } = job
    return (
      this.authorized(caller, request.action) &&
      !job.controller.signal.aborted &&
      (!job.route || location.href === job.route) &&
      Date.now() < job.expires &&
      (!chat || (this.chats.has(chat) && active(chat)))
    )
  }

  check = () => {
    for (const job of this.jobs) {
      if (!this.allowed(job))
        this.end(job, Date.now() >= job.expires ? "timeout" : "stale_context")
    }
    if (
      this.accountReview &&
      (!this.accountsAuthorized(this.accountReview.caller, "switch") ||
        Date.now() >= this.accountReview.expires)
    ) {
      this.endAccountReview(this.accountReview, "unavailable")
    }
  }

  clear = () => {
    for (const j of this.jobs) this.end(j, "stale_context")
    if (this.accountReview) {
      this.endAccountReview(this.accountReview, "unavailable")
    }
  }

  end(job: Job, error?: string) {
    if (!this.jobs.delete(job)) return
    if (this.review === job) {
      this.review = undefined
      this.render()
    }
    job.controller.abort()
    if (job.token) releaseDashboardApproval(job.token)
    if (error) job.reject(Error(error))
    else job.resolve({ status: "completed" })
  }

  async request(
    caller: DashboardCaller,
    value: unknown,
    bound?: DashboardChat,
    message?: string,
  ): Promise<Receipt> {
    const request = parseDashboardRequest(value)
    if (!request) refuse("invalid_request")
    const { action } = request
    if (request.op || request.enabled === false) {
      const job = [...this.jobs].find(
        (j) =>
          j.caller.owner === caller.owner &&
          j.request.action === action &&
          j.operation &&
          (action === "chat.autoRead" || request.handle === j.handle),
      )
      if (!job) stale()
      if (request.op === "stop" && action === "chat.dictate") {
        job.operation!.stop()
        return { status: "accepted" }
      }
      this.end(job)
      return { status: "completed" }
    }
    // Check the grant before even consulting chat state. A refusal should
    // reveal nothing about available replies or another recording in progress.
    if (!this.authorized(caller, action)) refuse("unavailable")
    if (
      this.review ||
      this.accountReview ||
      this.accountReviewPending ||
      overlayDepth() ||
      uiController.snapshot().busy
    )
      refuse("busy")
    const now = Date.now()
    const rates = (this.rates.get(caller.plugin.id) ?? []).filter(
      (time) => time > now - 60_000,
    )
    if (rates.length >= 10) refuse("rate_limited")
    this.rates.set(caller.plugin.id, [...rates, now])
    let chat: DashboardChat | undefined
    if (action.startsWith("chat.")) {
      const chats = [...this.chats].filter(active)
      chat = bound ?? (chats.length === 1 ? chats[0] : undefined)
      if (!chat || !this.chats.has(chat)) refuse("unavailable")
    }
    const choices = action === "chat.readMessage" ? chat!.messages() : []
    if (action === "chat.readMessage" && !choices.length) refuse("unavailable")
    if (
      !message &&
      action === "chat.readMessage" &&
      request.target === "latestReply"
    )
      message = choices.at(-1)?.id
    if (message && !choices.some((c) => c.id === message)) stale()
    const prepared =
      request.target === "pick" && !message
        ? undefined
        : chat?.prepare(request, message)
    return new Promise((resolve, reject) => {
      const job: Job = {
        caller,
        request,
        chat,
        prepared,
        message,
        choices,
        controller: new AbortController(),
        resolve,
        reject,
        route: location.href,
        expires: now + 60_000,
        handle: clientId(),
      }
      this.jobs.add(job)
      if (!this.allowed(job)) return this.end(job, "unavailable")
      this.review = job
      caller.signal?.addEventListener(
        "abort",
        () => this.end(job, "stale_context"),
        { once: true, signal: job.controller.signal },
      )
      const p = caller.plugin
      void reviewDashboardAction(
        {
          pluginId: p.pluginId,
          installId: p.id,
          revision: p.frameRevision!,
          action,
        },
        job.controller.signal,
      )
        .then((result) => {
          if (!this.jobs.has(job)) return releaseDashboardApproval(result.token)
          job.token = result.token
          if (!this.allowed(job)) return this.end(job, "stale_context")
          if (result.provider)
            job.recipient = result.provider + " · " + result.scope
          this.render(job)
        })
        .catch(() => this.end(job, "unavailable"))
    })
  }

  async accept(job: Job, selection?: DashboardSelection) {
    if (job.committing) return
    job.committing = true
    if (this.review !== job || !job.token || !this.allowed(job))
      return this.end(job, "stale_context")
    try {
      if (
        job.request.pick &&
        (!selection || !(await verifyDashboardSelection(selection)))
      )
        stale()
      if (
        !(await verifyDashboardSpeech(job.token)) ||
        this.review !== job ||
        !this.allowed(job) ||
        overlayDepth() !== 1
      )
        stale()
      this.review = undefined
      this.render()
      const r = job.request
      if (!job.chat) {
        job.route = ""
        const result = await this.props.navigate(
          r.action.slice(5) as DashboardDestination,
          r.target === "beside" ? "beside" : "current",
          job.caller.windowId,
          selection,
        )
        if (result !== "accepted" && result !== "completed")
          return this.end(job, result)
        job.resolve({ status: result })
        return this.end(job)
      }
      if (!job.prepared?.valid()) stale()
      job.expires =
        Date.now() + (r.action === "chat.autoRead" ? 600_000 : 240_000)
      const op = (job.operation = job.prepared!.start(
        job.controller.signal,
        job.token,
      ))
      if (r.action !== "chat.insertDraft")
        job.resolve({ status: "accepted", handle: job.handle })
      void op.done.then(
        () => this.end(job),
        () => this.end(job, "unavailable"),
      )
    } catch {
      this.end(job, "stale_context")
    }
  }
}

export const DashboardContext = createContext<DashboardCoordinator | null>(null)
const PluginList = createContext<Pick<Props, "fr" | "plugins">>({
  fr: false,
  plugins: [],
})
export function useDashboardPlugin(
  pluginId: string,
  installId?: string,
  revision?: string,
) {
  return useContext(PluginList).plugins.find(
    (p) =>
      p.enabled &&
      !!revision &&
      p.frameRevision === revision &&
      p.id === installId &&
      p.pluginId === pluginId,
  )
}
let nativeHost: DashboardCoordinator | undefined

export function useDashboardChat(chat: DashboardChat | null) {
  const host = useContext(DashboardContext)
  useLayoutEffect(() => {
    if (!host || !chat) return
    host.chats.add(chat)
    return () => {
      host.chats.delete(chat)
      host.check()
    }
  }, [host, chat])
}

export function DashboardHost(props: Props) {
  const [job, render] = useState<Job>()
  const [accountJob, renderAccount] = useState<AccountSwitchReviewJob>()
  const host = useMemo(
    () => new DashboardCoordinator(props, render, renderAccount),
    [props.identity],
  )
  const list = useMemo(
    () => ({ fr: props.fr, plugins: props.plugins }),
    [props.plugins, props.fr],
  )
  useLayoutEffect(() => {
    host.props = props
    host.check()
  })
  useLayoutEffect(() => {
    nativeHost = host
    const stop = uiController.subscribe(host.check)
    const timer = setInterval(() => {
      if (host.jobs.size || host.accountReview) host.check()
    }, 250)
    document.addEventListener("visibilitychange", host.check)
    window.addEventListener("pagehide", host.clear)
    return () => {
      if (nativeHost === host) nativeHost = undefined
      clearInterval(timer)
      stop()
      document.removeEventListener("visibilitychange", host.check)
      window.removeEventListener("pagehide", host.clear)
      host.clear()
    }
  }, [host])
  return (
    <DashboardContext.Provider value={host}>
      <PluginList.Provider value={list}>{props.children}</PluginList.Provider>
      {job && <Review key={job.handle} job={job} host={host} fr={props.fr} />}
      {accountJob && (
        <AccountSwitchReview
          key={accountJob.id}
          job={accountJob}
          host={host}
          fr={props.fr}
        />
      )}
    </DashboardContext.Provider>
  )
}

function AccountSwitchReview({
  job,
  host,
  fr,
}: {
  job: AccountSwitchReviewJob
  host: DashboardCoordinator
  fr: boolean
}) {
  const [busy, setBusy] = useState(false)
  const title = fr ? "Changer de compte IA" : "Switch AI account"
  const cancel = () => {
    if (!busy) host.endAccountReview(job, "denied")
  }
  const pct =
    job.targetAccount.weeklyRemainingPct !== null
      ? `${Math.round(job.targetAccount.weeklyRemainingPct)}${fr ? " %" : "%"}`
      : null
  return (
    <AccessibleDialog open uiProtected onClose={cancel} aria-label={title}>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <p>
          <strong>
            <bdi>{job.caller.plugin.name}</bdi> ·{" "}
            <bdi>{job.caller.plugin.pluginId}</bdi>
          </strong>
        </p>
        <p>
          {fr
            ? `Fournisseur : ${job.provider}`
            : `Provider: ${job.provider}`}
        </p>
        {job.currentAccount ? (
          <p>
            {fr ? "Compte actif actuel : " : "Current active account: "}
            <strong>
              <bdi>{job.currentAccount.label}</bdi>
            </strong>
          </p>
        ) : null}
        <p>
          {fr ? "Nouveau compte cible : " : "Target account: "}
          <strong>
            <bdi>{job.targetAccount.label}</bdi>
          </strong>
          {pct
            ? fr
              ? ` (${pct} hebdo restant)`
              : ` (${pct} weekly remaining)`
            : ""}
        </p>
        <p>
          {fr
            ? "Si une discussion est en cours, le changement attendra sa fin. Si l’environnement est en veille, il s’appliquera au prochain démarrage."
            : "If a chat is currently running, the switch waits for it to finish. If your desktop is sleeping, it applies on the next start."}
        </p>
      </DialogContent>
      <DialogActions>
        <Button autoFocus disabled={busy} onClick={cancel}>
          {fr ? "Refuser" : "Cancel"}
        </Button>
        <Button
          variant="contained"
          disabled={busy}
          onClick={(e) => {
            if (
              !e.nativeEvent.isTrusted ||
              !soleReview(e.currentTarget) ||
              busy
            )
              return
            setBusy(true)
            void host.commitAccountReview(job)
          }}
        >
          {fr ? "Confirmer le changement" : "Switch account"}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

function Review({
  job,
  host,
  fr,
}: {
  job: Job
  host: DashboardCoordinator
  fr: boolean
}) {
  const menuThread = job.caller.menuThread
  const [selection, setSelection] = useState<DashboardSelection | undefined>(
    () => (menuThread ? { destination: "chat", id: menuThread.id } : undefined),
  )
  const [picked, pick] = useState(job.message)
  const [busy, setBusy] = useState(false)
  const r = job.request
  const title = dashboardActionLabel(r.action, fr)
  const cancel = () => host.end(job, "denied")
  const preview = job.choices.find((c) => c.id === picked)?.text ?? r.text
  return (
    <AccessibleDialog open uiProtected onClose={cancel} aria-label={title}>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <strong>
          <bdi>{job.caller.plugin.name}</bdi> ·{" "}
          <bdi>{job.caller.plugin.pluginId}</bdi>
        </strong>
        {job.chat && (
          <p>
            {fr
              ? "Autoriser cette action dans la conversation visible uniquement."
              : "Allow this action in the visible conversation only."}
          </p>
        )}
        {r.target === "beside" && (
          <p>
            {fr
              ? "Cette action peut remplacer l’autre volet ou ouvrir la page ici sur mobile."
              : "This can replace the other pane or open here on mobile."}
          </p>
        )}
        {location.pathname === "/desk" &&
          r.action.startsWith("open.") &&
          r.action !== "open.chat" && (
            <p>
              {fr
                ? "Quitter le bureau pour le mode classique."
                : "Leave Desktop and switch to Classic."}
            </p>
          )}
        {menuThread && (
          <p>
            {fr ? "Conversation choisie" : "Selected conversation"} ·{" "}
            <bdi>{menuThread.title}</bdi>
          </p>
        )}
        {r.pick && !menuThread && (
          <fieldset disabled={busy} style={{ border: 0, padding: 0 }}>
            <DashboardPicker
              destination={r.action.slice(5) as DashboardDestination}
              fr={fr}
              onChange={setSelection}
            />
          </fieldset>
        )}
        {r.target === "pick" && !job.message && (
          <select
            disabled={busy}
            aria-label={title}
            value={picked ?? ""}
            onChange={(e) => {
              const id = e.target.value
              const text = job.choices.find((c) => c.id === id)?.text
              try {
                if (
                  !text ||
                  job.chat?.messages().find((c) => c.id === id)?.text !== text
                )
                  stale()
                job.prepared = job.chat!.prepare(r, id)
                pick(id)
              } catch {
                host.end(job, "stale_context")
              }
            }}
          >
            <option value="">
              {fr ? "Choisir une réponse" : "Choose a reply"}
            </option>
            {job.choices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.text.slice(0, 80)}
              </option>
            ))}
          </select>
        )}
        {preview && (
          <pre
            dir="auto"
            style={{
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              maxHeight: "30vh",
              overflow: "auto",
            }}
          >
            {preview}
          </pre>
        )}
        {job.recipient && (
          <p>
            {r.action === "chat.dictate"
              ? fr
                ? "Le son du micro sera transmis pour transcription. Le texte reste dans le brouillon."
                : "Microphone audio will be sent for transcription into your draft."
              : fr
                ? "Le texte des réponses sera transmis pour lecture."
                : "Reply text will be sent for speech synthesis."}{" "}
            <bdi>{job.recipient}</bdi>.{" "}
            {fr ? "Des frais peuvent s’appliquer." : "Charges may apply."}
          </p>
        )}
      </DialogContent>
      <DialogActions>
        <Button autoFocus onClick={cancel}>
          {fr ? "Annuler" : "Cancel"}
        </Button>
        <Button
          disabled={
            busy || (!!r.pick && !selection) || (!!job.chat && !job.prepared)
          }
          onClick={(e) => {
            if (
              !e.nativeEvent.isTrusted ||
              !soleReview(e.currentTarget) ||
              busy
            )
              return
            setBusy(true)
            void host.accept(job, selection)
          }}
        >
          {fr ? "Autoriser" : "Allow"}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

export function requestNativeAction(
  event: Event,
  plugin: InstalledPluginInfo,
  commandId: string,
  slot: string,
  windowId?: WindowId,
  chat?: DashboardChat,
  message?: string,
  selectedThread?: { id: string; title: string },
) {
  const host = nativeHost
  const dashboard = plugin.manifest.dashboard
  const cmd = dashboard?.nativeCommands?.find((c) => c.id === commandId)
  if (
    !host ||
    !event.isTrusted ||
    !cmd ||
    !["click", "keydown"].includes(event.type)
  )
    return
  const action = cmd.action
  if (slot === "search" || slot === "shortcut") {
    if (!action.startsWith("open.") || (slot === "shortcut" && !cmd.shortcut))
      return
  } else if (
    !nativeSlotAllowed(action, slot) ||
    !dashboard?.contributions?.some(
      (c) => c.command === cmd.id && c.slot === slot,
    )
  )
    return
  if (action === "chat.readMessage" && (!message || !chat)) return
  if (action === "chat.dictate" && !chat) return
  const request: DashboardRequest = { action }
  if (action === "chat.autoRead") request.enabled = true
  if (action === "chat.readMessage") request.target = "pick"
  const origin = location.href
  const windowKey =
    windowId ??
    (event.target instanceof Element
      ? event.target
          .closest("[data-dashboard-window]")
          ?.getAttribute("data-dashboard-window")
      : undefined)
  const from = windowKey === "1" ? 1 : windowKey === "2" ? 2 : windowId
  if (slot === "workspace.dock") request.target = "beside"
  // Only the host thread menu supplies a preselected conversation. The same
  // passive membership check as the picker runs again on confirmation.
  const menuThread =
    slot === "thread.contextMenu" && action === "open.chat"
      ? selectedThread
      : undefined
  if (
    slot === "thread.contextMenu" &&
    action === "open.chat" &&
    !menuThread?.id
  )
    return
  if (menuThread) request.pick = true
  const caller = {
    plugin,
    owner: {},
    windowId: from,
    menuThread,
    valid: () => nativeHost === host,
  }
  setTimeout(() => {
    if (!caller.valid() || location.href !== origin) return
    void host
      .request(
        caller,
        request,
        action.startsWith("chat.") ? chat : undefined,
        message,
      )
      .catch((error) => {
        if (error.message === "denied") return
        window.dispatchEvent(
          new CustomEvent("ob-plugin-command-toast", {
            detail:
              plugin.pluginId +
              " · " +
              (host.props.fr ? "Action indisponible" : "Action unavailable"),
          }),
        )
      })
  }, 0)
}

export function DashboardButtons({
  slot,
  chat,
  message,
}: {
  slot: string
  chat?: DashboardChat | null
  message?: string
}) {
  const { plugins, fr } = useContext(PluginList)
  const buttons = plugins.flatMap((p) =>
    !p.enabled
      ? []
      : (p.manifest.dashboard?.nativeCommands ?? []).flatMap((cmd) => {
          if (
            !p.manifest.permissions?.dashboardActions?.includes(cmd.action) ||
            !nativeSlotAllowed(cmd.action, slot) ||
            !p.manifest.dashboard?.contributions?.some(
              (c) => c.slot === slot && c.command === cmd.id,
            )
          )
            return []
          if (cmd.action.startsWith("chat.") && !chat) return []
          if (cmd.action === "chat.readMessage" && !message) return []
          return [
            <button
              key={p.id + ":" + cmd.id}
              type="button"
              data-ob-ui-protected="true"
              className="ob-dashboard-action"
              onClick={(e) =>
                requestNativeAction(
                  e.nativeEvent,
                  p,
                  cmd.id,
                  slot,
                  undefined,
                  chat ?? undefined,
                  message,
                )
              }
            >
              {dashboardActionLabel(cmd.action, fr)} · <bdi>{p.name}</bdi>
            </button>,
          ]
        }),
  )
  if (!buttons.length) return null
  return buttons.length === 1 ? (
    buttons[0]
  ) : (
    <details className="ob-dashboard-actions">
      <summary>{fr ? "Actions des extensions" : "Plugin actions"}</summary>
      {buttons}
    </details>
  )
}
