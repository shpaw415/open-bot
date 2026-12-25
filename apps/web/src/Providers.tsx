import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import Skeleton from "@shpaw415/mui-lite/Skeleton"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useRef, useState } from "react"
import { tourTarget } from "../../../packages/plugin-kit/src/tour-map"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import {
  api,
  ApiHttpError,
  deleteProviderAccount,
  isTeamLockedError,
  type ProviderAccountSummary,
  renameProviderAccount,
  startProviderAccountLogin,
  type SubscriptionProviderId,
  waitForDesktop,
} from "./api"
import { CheckIcon, OpenInNewIcon, RefreshIcon } from "./icons"
import { ProviderLogin } from "./ProviderLogin"
import {
  featuredBrandIds,
  friendlyMethodCopy,
  isFeaturedBrand,
  providerBrandName,
  providerKeyUrl,
  providerVisual,
  remoteMethods,
} from "./provider-brands"
import TextField from "./TextField"
import "./provider-form.css"
import { hasProviderLogo, ProviderLogo } from "./provider-logos"
import { StatusGlyph, SubscriptionUsageMeters } from "./SubscriptionUsage"
import Stack from "./stack"
import {
  formatPercent,
  formatRelativeAgo,
  formatResetCountdown,
  loadProviderAccounts,
  planBadgeLabel,
  snapshotExhausted,
  snapshotTone,
  triggerSubscriptionUsageRefresh,
  useNow,
  useProviderAccounts,
  useSubscriptionUsage,
} from "./subscription-usage"

const MULTI_ACCOUNT_PROVIDERS = new Set<string>([
  "openai",
  "codex",
  "claude-code",
  "antigravity",
])

function isMultiAccountProvider(id: string): id is SubscriptionProviderId {
  return MULTI_ACCOUNT_PROVIDERS.has(id)
}

type Service = { id: string; name: string }
type Subscription = {
  id: string
  label: string
  installed: boolean | null
  loggedIn: boolean | null
  account?: string | null
}
type Catalog = {
  providers: { catalog?: Service[]; connected: string[]; disabled?: string[] }
  cliProviders?: { available: boolean; items: Subscription[] }
  auth?: Record<string, { type?: string; label?: string }[]>
  team?: { mode: string; lockedAuth: boolean }
  selected?: { selectedProvider?: string; selectedModel?: string } | null
}
type Model = { providerID: string; modelID: string; name?: string }

export function accounts(data: Catalog) {
  const subscriptions = new Map(
    data.cliProviders?.items.map((item) => [item.id, item]),
  )
  const names = new Map(
    data.providers.catalog?.map((item) => [item.id, item.name]),
  )
  const ids = new Set([
    ...featuredBrandIds(),
    ...names.keys(),
    ...subscriptions.keys(),
    ...Object.keys(data.auth ?? {}),
    ...data.providers.connected,
    ...(data.providers.disabled ?? []),
  ])
  return [...ids].flatMap((id) => {
    const sub = subscriptions.get(id)
    const connected = sub
      ? sub.loggedIn === true
      : data.providers.connected.includes(id)
    if (
      !connected &&
      (sub
        ? !sub.installed || !data.cliProviders?.available
        : !(
            names.has(id) ||
            data.auth?.[id] ||
            data.providers.disabled?.includes(id)
          ))
    )
      return []
    const methods = sub ? [] : remoteMethods(data.auth?.[id] ?? [])
    const signIn = !!sub || methods.some((m) => m.type === "oauth")
    return [
      {
        id,
        name: providerBrandName(id) ?? sub?.label ?? names.get(id) ?? id,
        sub,
        connected,
        methods,
        signIn,
        featured: signIn && isFeaturedBrand(id),
      },
    ]
  })
}
type Account = ReturnType<typeof accounts>[number]
type Props = {
  language: string
  onChat?: () => void
  onChanged?: () => void
  onPick?: (key: string) => void
}
type Step =
  | "choose"
  | "manage"
  | "connect"
  | "add-account"
  | "waiting"
  | "check"
  | "ready"
  | "disconnect"
  | "delete-account"

type AccountLoginIntent = {
  provider: SubscriptionProviderId
  scope: "personal" | "team"
  label?: string
  replaceAccountId?: string
  activateOnSuccess?: boolean
}

function ProviderAvatar({
  id,
  name,
  connected,
}: {
  id: string
  name: string
  connected?: boolean
}) {
  const visual = providerVisual(id, name)
  return (
    <span
      className={`ob-provider-avatar ${connected ? "is-connected" : ""}`}
      style={{ "--ob-brand-accent": visual.accent } as React.CSSProperties}
      aria-hidden="true"
    >
      {hasProviderLogo(id) ? (
        <ProviderLogo id={id} size={22} />
      ) : (
        <span>{visual.monogram}</span>
      )}
      {connected && (
        <span className="ob-provider-avatar-check">
          <CheckIcon width={11} height={11} />
        </span>
      )}
    </span>
  )
}

function StepPillBar({ phase, fr }: { phase: 1 | 2 | 3; fr: boolean }) {
  const steps = fr
    ? ["Connexion", "Modèle", "Prêt !"]
    : ["Sign in", "Model", "Ready!"]
  return (
    <ol className="ob-flow-pills" aria-label={fr ? "Étapes" : "Progress"}>
      {steps.map((label, idx) => {
        const num = (idx + 1) as 1 | 2 | 3
        const state =
          num < phase ? "is-done" : num === phase ? "is-current" : ""
        return (
          <li key={label} className={`ob-flow-pill ${state}`}>
            <span className="ob-flow-pill-dot" aria-hidden="true">
              {num < phase ? <CheckIcon width={12} height={12} /> : num}
            </span>
            <span>{label}</span>
          </li>
        )
      })}
    </ol>
  )
}

export function Providers({ language, onChat, onChanged, onPick }: Props) {
  const fr = language === "fr"
  const t = (en: string, french: string) => (fr ? french : en)
  const [data, setData] = useState<Catalog>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState("")
  const [syncPending, setSyncPending] = useState(false)
  const [target, setTarget] = useState<Account>()
  const [step, setStep] = useState<Step>("choose")
  const [login, setLogin] = useState("")
  const [activeMethod, setActiveMethod] = useState<string | undefined>()
  const [query, setQuery] = useState("")
  const [models, setModels] = useState<Model[]>([])
  const [suggestedId, setSuggestedId] = useState("")
  const [model, setModel] = useState("")
  const revision = useRef(0)
  const subUsage = useSubscriptionUsage(true)
  const providerAccounts = useProviderAccounts(true)
  const subNow = useNow(
    30_000,
    subUsage.items.length > 0 || providerAccounts.accounts.length > 0,
  )
  const [accountIntent, setAccountIntent] = useState<AccountLoginIntent | null>(
    null,
  )
  const [newAccountLabel, setNewAccountLabel] = useState("")
  const [newAccountScope, setNewAccountScope] = useState<"personal" | "team">(
    "personal",
  )
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState("")
  const [deleteTarget, setDeleteTarget] =
    useState<ProviderAccountSummary | null>(null)
  const [accountNotice, setAccountNotice] = useState("")
  const locked = data?.team?.lockedAuth
  const managed = t(
    "Your team administrator manages AI accounts. Contact them for access.",
    "L’administrateur de votre équipe gère les comptes IA. Contactez-le pour obtenir un accès.",
  )
  const retry = t("Try again", "Réessayer")
  const failed = t(
    "Sign-in was interrupted. No worries — you can try again right away.",
    "La connexion a été interrompue. Pas de souci — vous pouvez réessayer tout de suite.",
  )
  async function run(
    work: (current: () => boolean) => Promise<void>,
    message: string | ((error: unknown) => string),
  ) {
    const request = ++revision.current
    const current = () => revision.current === request
    setBusy(true)
    setError("")
    try {
      await work(current)
    } catch (e) {
      if (current())
        setError(
          isTeamLockedError(e)
            ? managed
            : typeof message === "function"
              ? message(e)
              : message,
        )
    } finally {
      if (current()) setBusy(false)
    }
  }
  function refresh() {
    setSyncPending(false)
    void run(
      async (current) => {
        if (!onPick) {
          await api("/api/desktop/start", { method: "POST" })
          await waitForDesktop()
        }
        if (!current()) return
        const next = await api<Catalog>("/api/providers")
        if (current()) setData(next)
        if (!onPick) {
          void triggerSubscriptionUsageRefresh().finally(() => {
            void loadProviderAccounts()
          })
        } else {
          providerAccounts.reload()
        }
      },
      t(
        "Could not load AI accounts. Refresh to try again.",
        "Impossible de charger les comptes IA. Actualisez la liste.",
      ),
    )
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: only wake the desktop on mount
  useEffect(() => {
    refresh()
    return () => {
      revision.current++
    }
  }, [])
  function back() {
    revision.current++
    setBusy(false)
    setStep("choose")
    setTarget(undefined)
    setError("")
    setLogin("")
    setActiveMethod(undefined)
    setAccountIntent(null)
    setNewAccountLabel("")
    setNewAccountScope("personal")
    setRenamingId(null)
    setRenameDraft("")
    setDeleteTarget(null)
    setModels([])
    setSuggestedId("")
  }
  const saving = busy && step !== "check"
  function cancel() {
    if (saving) return
    if (
      step === "waiting" &&
      !window.confirm(
        t(
          "Leave sign-in? You may need to start again.",
          "Quitter la connexion ? Vous devrez peut-être recommencer.",
        ),
      )
    )
      return
    back()
  }
  function begin(account: Account, method?: string) {
    if (locked || busy) return
    setActiveMethod(method)
    setAccountIntent(null)
    void run(async (current) => {
      const result = await api<{ id: string }>("/api/providers/login", {
        method: "POST",
        body: JSON.stringify({ provider: account.id, method }),
      })
      if (!result.id) throw new Error()
      if (current()) {
        setLogin(result.id)
        setStep("waiting")
      }
    }, failed)
  }
  function beginAccountLogin(account: Account, intent: AccountLoginIntent) {
    if (locked || busy) return
    setTarget(account)
    setAccountIntent(intent)
    setActiveMethod(undefined)
    setAccountNotice("")
    const preferredOauthMethod =
      intent.provider === "openai"
        ? (account.methods.find((m) => m.type === "oauth")?.label ?? undefined)
        : undefined
    void run(async (current) => {
      const result = await startProviderAccountLogin({
        provider: intent.provider,
        scope: intent.scope,
        ...(intent.label?.trim() ? { label: intent.label.trim() } : {}),
        ...(intent.replaceAccountId
          ? { replaceAccountId: intent.replaceAccountId }
          : {}),
        ...(intent.activateOnSuccess !== undefined
          ? { activateOnSuccess: intent.activateOnSuccess }
          : {}),
        ...(preferredOauthMethod ? { method: preferredOauthMethod } : {}),
      })
      if (!result.id) throw new Error()
      if (current()) {
        setLogin(result.id)
        setStep("waiting")
      }
    }, failed)
  }
  function handleSwitchAccount(acc: ProviderAccountSummary) {
    if (locked || providerAccounts.switchingId) return
    setError("")
    setAccountNotice("")
    void providerAccounts
      .switchAccount(acc.accountId, { fr })
      .then((res) => {
        if (!res) return
        if (res.status === "queued_for_boot") {
          setAccountNotice(
            t(
              "Switched — applies next time your desktop starts.",
              "Compte changé — actif au prochain démarrage de l’environnement.",
            ),
          )
        } else if (res.status === "pending_drain") {
          setAccountNotice(
            t(
              "Queued — switching once active chats finish.",
              "En file d’attente — changement dès la fin des discussions en cours.",
            ),
          )
        } else {
          setAccountNotice(
            t(
              `Switched active account to ${acc.label}.`,
              `Compte actif basculé vers ${acc.label}.`,
            ),
          )
          onChanged?.()
        }
      })
  }
  function handleSaveRename(acc: ProviderAccountSummary) {
    const trimmed = renameDraft.trim()
    if (!trimmed) return
    void run(
      async (current) => {
        await renameProviderAccount(acc.accountId, trimmed)
        if (!current()) return
        setRenamingId(null)
        setRenameDraft("")
        providerAccounts.reload()
      },
      t("Could not rename account.", "Impossible de renommer ce compte."),
    )
  }
  function handleDeleteAccount(acc: ProviderAccountSummary) {
    void run(
      async (current) => {
        await deleteProviderAccount(acc.accountId)
        const next = await api<Catalog>("/api/providers")
        if (!current()) return
        setData(next)
        setDeleteTarget(null)
        setStep(target ? "manage" : "choose")
        providerAccounts.reload()
        subUsage.reload()
        onChanged?.()
      },
      t("Could not remove account.", "Impossible de supprimer ce compte."),
    )
  }
  function check(account: Account) {
    setStep("check")
    void run(async (current) => {
      for (const delay of [0, 1500, 3500]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
        if (!current()) return
        try {
          const next = await api<Catalog>("/api/providers")
          if (!current()) return
          setData(next)
          if (next.team?.lockedAuth) {
            back()
            return
          }
          if (!accounts(next).some((a) => a.id === account.id && a.connected))
            continue
          const result = await api<{ models: Model[] }>("/api/models")
          if (!current()) return
          const available = result.models.filter(
            (m) => m.providerID === account.id && m.modelID,
          )
          if (!available.length) continue
          const saved =
            next.selected?.selectedProvider === account.id
              ? next.selected.selectedModel
              : null
          const suggested =
            available.find((m) => m.modelID === saved) ??
            available.find((m) => /sonnet|flash|mini/i.test(m.modelID)) ??
            available[0]
          setModels(available)
          setSuggestedId(suggested.modelID)
          setModel(suggested.modelID)
          setStep("ready")
          return
        } catch {
          /* The service may still be restarting. Retry reads only. */
        }
      }
      if (current())
        setError(
          t(
            "No chat models found yet. Check again or sign in again.",
            "Aucun modèle disponible pour le moment. Vérifiez à nouveau ou reconnectez-vous.",
          ),
        )
    }, failed)
  }
  function save(account: Account, start: boolean) {
    if (onPick) {
      onPick(`${account.id}/${model}`)
      return
    }
    void run(
      async (current) => {
        const result = await api<{ desktopSyncPending?: boolean }>(
          "/api/model",
          {
            method: "PUT",
            body: JSON.stringify({ providerID: account.id, modelID: model }),
          },
        )
        if (!current()) return
        setData(
          (prev) =>
            prev && {
              ...prev,
              selected: { selectedProvider: account.id, selectedModel: model },
            },
        )
        setSyncPending(!!result.desktopSyncPending)
        back()
        onChanged?.()
        if (start && !result.desktopSyncPending) onChat?.()
      },
      (error) => {
        if (!(error instanceof ApiHttpError))
          return t(
            "Could not confirm the save. Check your connection and refresh.",
            "Enregistrement non confirmé. Vérifiez votre connexion et actualisez la liste.",
          )
        if (error.status === 401)
          return t(
            "Sign in again to save this model.",
            "Reconnectez-vous pour enregistrer ce modèle.",
          )
        if (error.body.code === "model_retired")
          return t(
            "This model has retired. Choose another model.",
            "Ce modèle a été retiré. Choisissez-en un autre.",
          )
        if (error.body.code === "model_changed")
          return t(
            "The default changed elsewhere. Refresh and try again.",
            "Le modèle par défaut a changé ailleurs. Actualisez la liste et réessayez.",
          )
        return t(
          `Could not save this model (HTTP ${error.status}). Try again.`,
          `Impossible d’enregistrer ce modèle (HTTP ${error.status}). Réessayez.`,
        )
      },
    )
  }
  function disconnect(account: Account) {
    void run(
      async (current) => {
        const result = await api<{ ok?: boolean; note?: string }>(
          "/api/providers/logout",
          { method: "POST", body: JSON.stringify({ provider: account.id }) },
        )
        const next = await api<Catalog>("/api/providers")
        if (!current()) return
        setData(next)
        if (
          result.ok === false ||
          accounts(next).some((a) => a.id === account.id && a.connected)
        )
          throw new Error()
        back()
        onChanged?.()
        if (result.note) setError(result.note)
      },
      t(
        "Could not confirm disconnection. Refresh the account list.",
        "Déconnexion non confirmée. Actualisez la liste.",
      ),
    )
  }
  const all = data ? accounts(data) : []
  const connected = all.filter((a) => a.connected)
  const featured = all.filter((a) => !a.connected && a.featured)
  const other = all
    .filter(
      (a) =>
        !a.connected &&
        !a.featured &&
        `${a.name} ${a.id}`.toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort((a, b) => a.name.localeCompare(b.name))
  const isDefault = (account: Account) =>
    account.id === data?.selected?.selectedProvider

  function findUsage(providerId: string) {
    return (
      subUsage.items.find(
        (item) => item.provider === providerId && item.scope === "personal",
      ) ?? subUsage.items.find((item) => item.provider === providerId)
    )
  }

  function renderUsageStrip(providerId: string, grid = false) {
    const usage = findUsage(providerId)
    if (!usage || (!usage.fiveHour && !usage.weekly)) return null
    const tone = snapshotTone(usage, subUsage.thresholdPercent, subNow)
    const badge = planBadgeLabel(usage, fr)
    const ago = formatRelativeAgo(usage.observedAt, subNow, fr)
    const err = usage.error || subUsage.error
    return (
      <div className="ob-sub-provider-strip">
        <div className="ob-sub-provider-head">
          {badge || tone === "critical" ? (
            <div className="ob-sub-badges">
              {badge ? <span className="ob-sub-badge">{badge}</span> : null}
              {tone === "critical" ? (
                <span className="ob-sub-badge" data-tone="critical">
                  {t(
                    `Alert ≤ ${subUsage.thresholdPercent}%`,
                    `Alerte ≤ ${subUsage.thresholdPercent} %`,
                  )}
                </span>
              ) : null}
            </div>
          ) : null}
          <span className="ob-sub-meter-meta">
            {usage.stale
              ? t(
                  `Cached${ago ? ` · ${ago}` : ""}`,
                  `En cache${ago ? ` · ${ago}` : ""}`,
                )
              : t(
                  `Updated ${ago || "just now"}`,
                  `Mis à jour ${ago || "à l’instant"}`,
                )}
          </span>
        </div>
        {err ? (
          <output className="ob-sub-error-note">
            <span>
              {t(
                "Could not refresh limits — showing last cached snapshot.",
                "Actualisation impossible — affichage des dernières données en cache.",
              )}
            </span>
          </output>
        ) : null}
        <SubscriptionUsageMeters
          item={usage}
          threshold={subUsage.thresholdPercent}
          fr={fr}
          grid={grid}
          now={subNow}
        />
      </div>
    )
  }

  function accountsForProvider(providerId: string): ProviderAccountSummary[] {
    return providerAccounts.accounts.filter((a) => a.provider === providerId)
  }

  function statusLabel(status: ProviderAccountSummary["status"]): string {
    switch (status) {
      case "exhausted":
        return t("Exhausted", "Épuisé")
      case "critical":
        return t("Critical", "Critique")
      case "warning":
        return t("Low", "Bas")
      case "reauth_required":
        return t("Reconnect required", "Reconnexion requise")
      case "rate_limited":
        return t("Rate limited", "Limité")
      case "error":
        return t("Check failed", "Erreur")
      case "ok":
        return t("Ready", "Prêt")
      default:
        return t("Pending", "En attente")
    }
  }

  function renderProviderAccountsList(account: Account, inModal = false) {
    if (!isMultiAccountProvider(account.id)) return null
    const list = accountsForProvider(account.id)
    if (list.length === 0 && !inModal) return null
    const providerId = account.id
    return (
      <div className="ob-oauth-accounts-box">
        <div className="ob-oauth-accounts-head">
          <strong>
            {t("Connected accounts", "Comptes connectés")} ({list.length})
          </strong>
          {!locked && (
            <Button
              size="small"
              variant="outlined"
              disabled={busy}
              onClick={() => {
                setError("")
                setTarget(account)
                setNewAccountLabel("")
                setNewAccountScope(
                  providerId === "openai" && data?.team?.mode === "team"
                    ? "team"
                    : "personal",
                )
                setStep("add-account")
              }}
            >
              {t("+ Add account", "+ Ajouter un compte")}
            </Button>
          )}
        </div>
        {list.length === 0 ? (
          <Typography variant="body2" color="textSecondary">
            {t(
              "No saved OAuth accounts yet. Add an account to track weekly quota and switch in 1 click.",
              "Aucun compte OAuth enregistré. Ajoutez un compte pour suivre son quota hebdomadaire et basculer en 1 clic.",
            )}
          </Typography>
        ) : (
          <div className="ob-oauth-accounts-list">
            {list.map((acc) => {
              const pendingTarget =
                providerAccounts.pendingSwitches[
                  `${acc.scope}:${acc.provider}`
                ]
              const isSwitching =
                providerAccounts.switchingId === acc.accountId ||
                pendingTarget === acc.accountId
              const wkPct =
                acc.weeklyRemainingPct !== null
                  ? formatPercent(acc.weeklyRemainingPct, fr)
                  : null
              const fhPct =
                acc.shortWindowRemainingPct !== null
                  ? formatPercent(acc.shortWindowRemainingPct, fr)
                  : null
              const wkReset = formatResetCountdown(
                acc.weeklyResetAt ?? acc.resetAt,
                subNow,
                fr,
              )
              const fhReset = formatResetCountdown(
                acc.shortWindowResetAt,
                subNow,
                fr,
              )
              const isRenaming = renamingId === acc.accountId
              return (
                <div
                  key={acc.accountId}
                  className={`ob-oauth-account-row ${acc.active ? "is-active" : ""}`}
                  data-status={acc.status}
                >
                  <div className="ob-oauth-account-main">
                    <div className="ob-oauth-account-title">
                      {isRenaming ? (
                        <div className="ob-oauth-rename-inline">
                          <TextField
                            label={t("Label", "Nom")}
                            value={renameDraft}
                            onChange={(e) =>
                              setRenameDraft(e.currentTarget.value)
                            }
                          />
                          <Button
                            size="small"
                            variant="contained"
                            disabled={busy || !renameDraft.trim()}
                            onClick={() => handleSaveRename(acc)}
                          >
                            {t("Save", "Enregistrer")}
                          </Button>
                          <Button
                            size="small"
                            onClick={() => {
                              setRenamingId(null)
                              setRenameDraft("")
                            }}
                          >
                            {t("Cancel", "Annuler")}
                          </Button>
                        </div>
                      ) : (
                        <>
                          <strong>{acc.label}</strong>
                          {acc.active && (
                            <span className="ob-default-pill">
                              {t("Active", "Actif")}
                            </span>
                          )}
                          {acc.scope === "team" && (
                            <span className="ob-sub-badge">
                              {t("Team", "Équipe")}
                            </span>
                          )}
                          {acc.planType && (
                            <span className="ob-sub-badge">{acc.planType}</span>
                          )}
                          <span
                            className="ob-sub-badge"
                            data-tone={
                              acc.status === "exhausted" ||
                              acc.status === "critical" ||
                              acc.status === "reauth_required"
                                ? "critical"
                                : acc.status === "warning" ||
                                    acc.status === "rate_limited"
                                  ? "warning"
                                  : undefined
                            }
                          >
                            {(acc.status === "exhausted" ||
                              acc.status === "critical" ||
                              acc.status === "reauth_required") && (
                              <StatusGlyph tone="critical" size={11} />
                            )}
                            {(acc.status === "warning" ||
                              acc.status === "rate_limited") && (
                              <StatusGlyph tone="warning" size={11} />
                            )}
                            {statusLabel(acc.status)}
                          </span>
                        </>
                      )}
                    </div>
                    {acc.accountHint && (
                      <div className="ob-oauth-account-hint">
                        {acc.accountHint}
                      </div>
                    )}
                    <div className="ob-oauth-account-metrics">
                      <span>
                        {t("Weekly:", "Hebdo :")}{" "}
                        <strong>{wkPct ?? "—"}</strong>
                        {wkReset ? ` (${t("resets", "réinit.")} ${wkReset})` : ""}
                      </span>
                      <span>
                        {t("5h:", "5 h :")} <strong>{fhPct ?? "—"}</strong>
                        {fhReset ? ` (${fhReset})` : ""}
                      </span>
                    </div>
                  </div>
                  {!locked && !isRenaming && (
                    <div className="ob-oauth-account-actions">
                      {!acc.active && acc.status !== "reauth_required" && (
                        <Button
                          size="small"
                          variant="contained"
                          disabled={
                            busy ||
                            isSwitching ||
                            Boolean(providerAccounts.switchingId)
                          }
                          onClick={() => handleSwitchAccount(acc)}
                        >
                          {isSwitching
                            ? t("Switching…", "Changement…")
                            : t("Switch", "Basculer")}
                        </Button>
                      )}
                      {acc.status === "reauth_required" && (
                        <Button
                          size="small"
                          variant="contained"
                          disabled={busy}
                          onClick={() =>
                            beginAccountLogin(account, {
                              provider: acc.provider,
                              scope: acc.scope,
                              label: acc.label,
                              replaceAccountId: acc.accountId,
                              activateOnSuccess: acc.active,
                            })
                          }
                        >
                          {t("Reconnect", "Reconnecter")}
                        </Button>
                      )}
                      {inModal && (
                        <>
                          <Button
                            size="small"
                            variant="outlined"
                            disabled={busy}
                            onClick={() => {
                              setRenamingId(acc.accountId)
                              setRenameDraft(acc.label)
                            }}
                          >
                            {t("Rename", "Renommer")}
                          </Button>
                          {acc.status !== "reauth_required" && (
                            <Button
                              size="small"
                              variant="outlined"
                              disabled={busy}
                              onClick={() =>
                                beginAccountLogin(account, {
                                  provider: acc.provider,
                                  scope: acc.scope,
                                  label: acc.label,
                                  replaceAccountId: acc.accountId,
                                  activateOnSuccess: acc.active,
                                })
                              }
                            >
                              {t("Reconnect", "Reconnecter")}
                            </Button>
                          )}
                          <Button
                            size="small"
                            color="error"
                            disabled={busy}
                            onClick={() => {
                              setTarget(account)
                              setDeleteTarget(acc)
                              setStep("delete-account")
                            }}
                          >
                            {t("Remove", "Supprimer")}
                          </Button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  function row(account: Account) {
    const { id, name, sub, connected, signIn } = account
    const visual = providerVisual(id, name)
    const usage = connected ? findUsage(id) : undefined
    const exhausted = usage ? snapshotExhausted(usage, subNow) : false
    const savedAccounts = accountsForProvider(id)
    const subtitle = connected
      ? sub?.account || t("Connected", "Connecté")
      : savedAccounts.length > 0
        ? t(
            `${savedAccounts.length} saved account(s)`,
            `${savedAccounts.length} compte(s) enregistré(s)`,
          )
        : visual.tagline
          ? fr
            ? visual.tagline.fr
            : visual.tagline.en
          : signIn
            ? t("Sign in with your account", "Avec votre compte")
            : t("Connect with an API key", "Connexion par clé API")
    return (
      <Paper
        key={id}
        variant="outlined"
        className={`ob-provider-row ${connected ? "is-connected" : ""} ${exhausted ? "is-exhausted" : ""}`}
        sx={{
          p: 1.5,
          display: "flex",
          alignItems: "center",
          gap: 1.25,
          flexWrap: "wrap",
        }}
      >
        <ProviderAvatar id={id} name={name} connected={connected} />
        <div style={{ flex: "1 1 135px", overflowWrap: "anywhere" }}>
          <Typography variant="subtitle1" className="ob-provider-name-row">
            <span>{name}</span>
            {isDefault(account) && connected && (
              <span className="ob-default-pill">
                {t("Default", "Par défaut")}
              </span>
            )}
          </Typography>
          <Typography variant="body2" color="textSecondary">
            {subtitle}
          </Typography>
        </div>
        {connected && !locked && (
          <Button
            variant="contained"
            disabled={busy}
            onClick={() => {
              setTarget(account)
              check(account)
            }}
          >
            {t("Choose model", "Choisir un modèle")}
          </Button>
        )}
        {!locked && (
          <Button
            disabled={busy}
            variant={connected || savedAccounts.length > 0 ? "outlined" : "contained"}
            onClick={() => {
              setError("")
              setTarget(account)
              setStep(
                connected || savedAccounts.length > 0 ? "manage" : "connect",
              )
            }}
          >
            {connected || savedAccounts.length > 0
              ? t("Manage", "Gérer")
              : t("Connect", "Connecter")}
          </Button>
        )}
        {connected ? renderUsageStrip(id, true) : null}
        {renderProviderAccountsList(account, false)}
      </Paper>
    )
  }

  const list = (
    <Stack spacing={1.5} sx={{ maxWidth: 720, width: "100%" }}>
      {syncPending && step === "choose" && (
        <Alert severity="warning">
          {t(
            "Default saved. The desktop hasn’t applied it yet. Restart the desktop before chatting.",
            "Modèle par défaut enregistré. Redémarrez le bureau pour appliquer ce choix avant de discuter.",
          )}
        </Alert>
      )}
      {error && step === "choose" && <Alert severity="error">{error}</Alert>}
      {providerAccounts.error && step === "choose" && (
        <Alert severity="error">{providerAccounts.error}</Alert>
      )}
      {(accountNotice || providerAccounts.notice) && step === "choose" && (
        <Alert severity="info">{accountNotice || providerAccounts.notice}</Alert>
      )}
      <Stack direction="row" alignItems="center" spacing={1}>
        <Typography variant="h6" sx={{ flex: 1 }}>
          {connected.length || locked
            ? t("AI accounts", "Comptes IA")
            : t("Pick your favorite AI", "Choisissez votre IA préférée")}
        </Typography>
        <Button
          {...(!onPick && tourTarget("providers.refresh"))}
          size="small"
          disabled={busy}
          startIcon={<RefreshIcon />}
          onClick={refresh}
        >
          {t("Refresh", "Actualiser")}
        </Button>
      </Stack>
      {busy && step === "choose" ? (
        <>
          <Skeleton height={72} />
          <Skeleton height={72} />
        </>
      ) : (
        data && (
          <>
            {locked && <Alert severity="info">{managed}</Alert>}
            {!locked && (
              <StepPillBar
                phase={
                  connected.length ? (data.selected?.selectedModel ? 3 : 2) : 1
                }
                fr={fr}
              />
            )}
            {data.selected?.selectedProvider && data.selected.selectedModel && (
              <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                {t("Default model: ", "Modèle par défaut : ")}
                {data.selected.selectedProvider}/{data.selected.selectedModel}
              </Typography>
            )}
            {connected.map(row)}
            {!locked && (
              <>
                <Typography variant="body2" color="textSecondary">
                  {connected.length
                    ? t("Connect another account", "Connecter un autre compte")
                    : t(
                        "Connect an account you already have — it takes about 30 seconds, no technical setup needed.",
                        "Connectez un compte que vous utilisez déjà — environ 30 secondes, aucune configuration technique requise.",
                      )}
                </Typography>
                {featured.map(row)}
                {data.cliProviders?.available === false && (
                  <Alert severity="info">
                    {t(
                      "Subscription sign-in is unavailable. Ask your administrator to check this desktop.",
                      "Connexion par abonnement indisponible. Demandez à votre administrateur de vérifier cet environnement.",
                    )}
                  </Alert>
                )}
                <details
                  className="ob-other-providers"
                  open={!featured.length || !!query}
                >
                  <summary>
                    {t(
                      "Other services and API keys",
                      "Autres services et clés API",
                    )}
                  </summary>
                  <Stack spacing={1} sx={{ mt: 2 }}>
                    <TextField
                      {...(!onPick && tourTarget("providers.search"))}
                      label={t("Search services", "Rechercher un service")}
                      value={query}
                      onChange={(e) => setQuery(e.currentTarget.value)}
                    />
                    <div
                      className="ob-provider-scroll"
                      style={{ maxHeight: 320, overflowY: "auto" }}
                    >
                      {other.length
                        ? other.map(row)
                        : t("No matching service", "Aucun service trouvé")}
                    </div>
                  </Stack>
                </details>
              </>
            )}
          </>
        )
      )}
    </Stack>
  )
  const checkLabel = t("Check connection", "Vérifier la connexion")
  const logout = t("Disconnect", "Déconnecter")
  const title =
    target?.name ?? t("Connect an AI account", "Connecter un compte IA")
  const targetVisual = target ? providerVisual(target.id, target.name) : null
  const targetKeyUrl = target ? providerKeyUrl(target.id) : undefined
  const showModalStepper =
    step === "connect" ||
    step === "waiting" ||
    step === "check" ||
    step === "ready"
  const modalPhase: 1 | 2 | 3 = step === "ready" ? 3 : step === "check" ? 2 : 1

  const content = target && (
    <Stack spacing={2}>
      {showModalStepper && !locked && (
        <StepPillBar phase={modalPhase} fr={fr} />
      )}
      {error && <Alert severity="error">{error}</Alert>}
      {providerAccounts.error && (
        <Alert severity="error">{providerAccounts.error}</Alert>
      )}
      {(accountNotice || providerAccounts.notice) && (
        <Alert severity="info">
          {accountNotice || providerAccounts.notice}
        </Alert>
      )}
      {locked ? (
        <Alert severity="info">{managed}</Alert>
      ) : (
        <>
          {data?.team?.mode === "team" && (
            <Alert severity="info">
              {target.sub
                ? t(
                    "This account is only for your desktop.",
                    "Ce compte est réservé à votre environnement.",
                  )
                : t(
                    "Changes to this connection can affect your whole team.",
                    "Ces modifications peuvent affecter toute votre équipe.",
                  )}
            </Alert>
          )}
          {step === "manage" && (
            <div className="ob-login-card">
              <div className="ob-connect-banner">
                <ProviderAvatar
                  id={target.id}
                  name={target.name}
                  connected={target.connected}
                />
                <div>
                  <strong>{target.name}</strong>
                  <div className="ob-step-hint">
                    {target.sub?.account ?? t("Connected", "Connecté")}
                  </div>
                </div>
              </div>
              <div className="ob-login-inline-actions">
                <Button variant="contained" onClick={() => check(target)}>
                  {checkLabel}
                </Button>
                <Button variant="outlined" onClick={() => setStep("connect")}>
                  {t("Reconnect", "Reconnecter")}
                </Button>
                <Button color="error" onClick={() => setStep("disconnect")}>
                  {logout}
                </Button>
              </div>
              {renderUsageStrip(target.id, false)}
              {renderProviderAccountsList(target, true)}
            </div>
          )}
          {step === "add-account" && isMultiAccountProvider(target.id) && (
            <div className="ob-login-card">
              <Typography variant="subtitle1">
                {t(
                  `Add another ${target.name} account`,
                  `Ajouter un autre compte ${target.name}`,
                )}
              </Typography>
              <Typography variant="body2" color="textSecondary">
                {t(
                  "Sign in happens in an isolated temporary session so your active chats stay uninterrupted.",
                  "La connexion s’effectue dans une session isolée afin de ne pas interrompre vos discussions en cours.",
                )}
              </Typography>
              <TextField
                label={t("Account label (optional)", "Nom du compte (optionnel)")}
                placeholder={t("e.g. Work #2", "ex. Travail #2")}
                value={newAccountLabel}
                onChange={(e) => setNewAccountLabel(e.currentTarget.value)}
              />
              {target.id === "openai" && data?.team?.mode === "team" && (
                <label className="ob-model-label">
                  <span>{t("Account scope", "Portée du compte")}</span>
                  <select
                    className="ob-model-select"
                    value={newAccountScope}
                    onChange={(e) =>
                      setNewAccountScope(
                        e.currentTarget.value === "team" ? "team" : "personal",
                      )
                    }
                  >
                    <option value="team">
                      {t("Team shared broker", "Courtier partagé d’équipe")}
                    </option>
                    <option value="personal">
                      {t("Personal (for personal mode)", "Personnel (mode personnel)")}
                    </option>
                  </select>
                </label>
              )}
              <div className="ob-login-inline-actions">
                <Button
                  variant="contained"
                  disabled={busy}
                  onClick={() =>
                    beginAccountLogin(target, {
                      provider: target.id as SubscriptionProviderId,
                      scope: newAccountScope,
                      label: newAccountLabel.trim() || undefined,
                    })
                  }
                >
                  {t("Continue to sign in", "Continuer vers la connexion")}
                </Button>
                <Button
                  variant="outlined"
                  disabled={busy}
                  onClick={() => setStep("manage")}
                >
                  {t("Back", "Retour")}
                </Button>
              </div>
            </div>
          )}
          {step === "delete-account" && deleteTarget && (
            <div className="ob-login-card">
              <Typography variant="subtitle1">
                {t(
                  `Remove ${deleteTarget.label}?`,
                  `Supprimer ${deleteTarget.label} ?`,
                )}
              </Typography>
              <Typography variant="body2" color="textSecondary">
                {deleteTarget.active
                  ? deleteTarget.scope === "team"
                    ? t(
                        "This is the active team OpenAI account. Removing it disables the shared team OpenAI broker until you activate another team account.",
                        "C’est le compte OpenAI d’équipe actif. Le supprimer désactive le courtier partagé jusqu’à ce que vous activiez un autre compte.",
                      )
                    : t(
                        "This is your active account. Removing it signs out this provider on your desktop without automatically switching to another standby account.",
                        "C’est votre compte actif. Le supprimer déconnecte ce fournisseur sur votre environnement sans basculer automatiquement vers un compte en veille.",
                      )
                  : t(
                      "Its encrypted credentials will be permanently deleted from the vault.",
                      "Ses identifiants chiffrés seront définitivement supprimés du coffre-fort.",
                    )}
              </Typography>
              <div className="ob-login-inline-actions">
                <Button
                  variant="contained"
                  color="error"
                  disabled={busy}
                  onClick={() => handleDeleteAccount(deleteTarget)}
                >
                  {t("Remove account", "Supprimer le compte")}
                </Button>
                <Button
                  variant="outlined"
                  disabled={busy}
                  onClick={() => {
                    setDeleteTarget(null)
                    setStep("manage")
                  }}
                >
                  {t("Cancel", "Annuler")}
                </Button>
              </div>
            </div>
          )}
          {step === "disconnect" && (
            <div className="ob-login-card">
              <Typography>
                {isDefault(target)
                  ? t(
                      "This is your default account. Choose another default before chatting again.",
                      "C’est votre compte par défaut. Choisissez-en un autre avant de discuter à nouveau.",
                    )
                  : t(
                      "Chats using this account will need a different model.",
                      "Les discussions liées à ce compte nécessiteront un autre modèle.",
                    )}
              </Typography>
              <Button
                variant="contained"
                color="error"
                disabled={busy}
                onClick={() => disconnect(target)}
              >
                {logout} {target.name}
              </Button>
            </div>
          )}
          {step === "connect" && (
            <div className="ob-login-card">
              <div className="ob-connect-banner">
                <ProviderAvatar id={target.id} name={target.name} />
                <div>
                  <strong>
                    {t(`Connect ${target.name}`, `Connecter ${target.name}`)}
                  </strong>
                  <div className="ob-step-hint">
                    {targetVisual?.quickSteps
                      ? fr
                        ? targetVisual.quickSteps.fr
                        : targetVisual.quickSteps.en
                      : target.signIn
                        ? t(
                            "Follow the steps to sign in with your provider.",
                            "Suivez les étapes pour vous connecter à votre compte.",
                          )
                        : t(
                            "Paste a personal API key from your account settings.",
                            "Collez une clé API personnelle depuis les paramètres de votre compte.",
                          )}
                  </div>
                </div>
              </div>
              {target.signIn && (
                <p className="ob-step-hint">
                  {t(
                    "Your existing plan’s limits apply. You can disconnect anytime.",
                    "Les limites de votre forfait s’appliquent. Vous pouvez déconnecter à tout moment.",
                  )}
                </p>
              )}
              {targetKeyUrl && (
                <a
                  className="ob-login-ext-link"
                  href={targetKeyUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t("Get an API key", "Obtenir une clé API")}{" "}
                  <OpenInNewIcon width={14} height={14} />
                </a>
              )}
              {target.methods.length ? (
                <div className="ob-login-choices">
                  {target.methods.map((m, index) => {
                    const copy = friendlyMethodCopy(m, target.name, fr)
                    return (
                      <button
                        key={m.label ?? m.type ?? String(index)}
                        type="button"
                        disabled={busy}
                        className={`ob-login-choice-btn ${m.type === "oauth" ? "is-primary" : ""}`}
                        onClick={() => begin(target, m.label ?? m.type)}
                      >
                        <span className="ob-login-choice-copy">
                          <strong>{copy.title}</strong>
                          <small>{copy.subtitle}</small>
                        </span>
                        <span
                          className="ob-login-choice-arrow"
                          aria-hidden="true"
                        >
                          →
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <Button
                  variant="contained"
                  disabled={busy}
                  onClick={() => begin(target)}
                >
                  {t("Continue with", "Continuer avec")} {target.name}
                </Button>
              )}
              {error && (
                <Button onClick={() => check(target)}>{checkLabel}</Button>
              )}
            </div>
          )}
          {step === "waiting" && (
            <ProviderLogin
              key={login}
              id={login}
              provider={target.id}
              providerName={target.name}
              fr={fr}
              onRestart={() => {
                if (accountIntent) beginAccountLogin(target, accountIntent)
                else begin(target, activeMethod)
              }}
              onExit={(success) => {
                if (accountIntent) {
                  if (success) {
                    const savedIntent = accountIntent
                    setAccountIntent(null)
                    setLogin("")
                    providerAccounts.reload()
                    subUsage.reload()
                    void api<Catalog>("/api/providers")
                      .then((next) => setData(next))
                      .catch(() => {})
                    const hasActiveTeamOpenAi =
                      savedIntent.provider === "openai" &&
                      savedIntent.scope === "personal" &&
                      data?.team?.mode === "team" &&
                      providerAccounts.accounts.some(
                        (a) =>
                          a.provider === "openai" &&
                          a.scope === "team" &&
                          a.active,
                      )
                    if (
                      !savedIntent.replaceAccountId &&
                      !hasActiveTeamOpenAi &&
                      (savedIntent.activateOnSuccess === true ||
                        accountsForProvider(savedIntent.provider).length === 0)
                    ) {
                      check(target)
                    } else {
                      setStep("manage")
                      setAccountNotice(
                        savedIntent.replaceAccountId
                          ? t(
                              "Account reconnected and saved in the encrypted vault.",
                              "Compte reconnecté et enregistré dans le coffre-fort chiffré.",
                            )
                          : t(
                              "Account saved in the encrypted vault.",
                              "Compte enregistré dans le coffre-fort chiffré.",
                            ),
                      )
                    }
                  } else {
                    setStep("manage")
                    setError(failed)
                  }
                  return
                }
                if (success) check(target)
                else {
                  setStep("connect")
                  setError(failed)
                }
              }}
            />
          )}
          {busy && (
            <output className="ob-login-hero">
              <div className="ob-login-spinner" aria-hidden="true" />
              <div className="ob-login-hero-text">
                <strong>
                  {step === "check"
                    ? t(
                        `Finding your ${target.name} models…`,
                        `Recherche de vos modèles ${target.name}…`,
                      )
                    : t("Just a second…", "Un instant…")}
                </strong>
                <span>
                  {step === "check"
                    ? t(
                        "Checking available models…",
                        "Vérification des modèles disponibles…",
                      )
                    : t("Please wait…", "Veuillez patienter…")}
                </span>
              </div>
            </output>
          )}
          {step === "check" && !busy && (
            <div className="ob-login-inline-actions">
              <Button variant="contained" onClick={() => check(target)}>
                {retry}
              </Button>
              <Button
                variant="outlined"
                onClick={() => {
                  setStep("connect")
                  setError("")
                }}
              >
                {t("Sign in again", "Se reconnecter")}
              </Button>
            </div>
          )}
          {step === "ready" && (
            <div className="ob-login-card">
              <output className="ob-login-celebrate">
                <span className="ob-celebrate-badge" aria-hidden="true">
                  <CheckIcon width={26} height={26} />
                </span>
                <div>
                  <strong>
                    {t(
                      `You’re connected to ${target.name}!`,
                      `Vous êtes connecté à ${target.name} !`,
                    )}
                  </strong>
                  <span>
                    {t(
                      "Connected. Your chat models are available.",
                      "Compte connecté. Vos modèles sont disponibles.",
                    )}
                  </span>
                </div>
              </output>
              <Typography variant="body2" color="textSecondary">
                {onPick
                  ? t(
                      "This choice applies only to this chat.",
                      "Ce choix s’applique uniquement à cette discussion.",
                    )
                  : t(
                      "Chats without a pinned model use this default. You can change it anytime.",
                      "Les discussions sans modèle épinglé utilisent ce choix par défaut. Vous pouvez le changer à tout moment.",
                    )}
              </Typography>
              <label className="ob-model-label">
                <span className="ob-model-label-top">
                  <span>{t("Chat model", "Modèle de discussion")}</span>
                  {model && model === suggestedId && (
                    <span className="ob-recommended-pill">
                      {t("Recommended", "Recommandé")}
                    </span>
                  )}
                </span>
                <select
                  className="ob-model-select"
                  value={model}
                  disabled={busy}
                  onChange={(e) => {
                    setError("")
                    setModel(e.currentTarget.value)
                  }}
                >
                  {models.map((m) => (
                    <option key={m.modelID} value={m.modelID}>
                      {m.name && m.name !== m.modelID
                        ? `${m.name} · ${m.modelID}`
                        : m.modelID}
                    </option>
                  ))}
                </select>
              </label>
              <div className="ob-login-inline-actions">
                {(onPick || onChat) && (
                  <Button
                    variant="contained"
                    disabled={busy}
                    onClick={() => save(target, true)}
                  >
                    {onPick
                      ? t("Use in this chat", "Utiliser dans cette discussion")
                      : t(
                          "Set as default and start chatting",
                          "Définir par défaut et discuter",
                        )}
                  </Button>
                )}
                {!onPick && (
                  <Button
                    variant={onChat ? "outlined" : "contained"}
                    disabled={busy}
                    onClick={() => save(target, false)}
                  >
                    {t("Set as default", "Définir par défaut")}
                  </Button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </Stack>
  )
  if (onPick)
    return target ? (
      <Stack spacing={2}>
        <Typography variant="h6">{title}</Typography>
        {content}
        <Button disabled={saving} onClick={cancel}>
          {t("Back to accounts", "Retour aux comptes")}
        </Button>
      </Stack>
    ) : (
      list
    )
  return (
    <>
      {list}
      {target && (
        <AccessibleDialog
          open
          suspendEscape={saving}
          onClose={cancel}
          aria-label={title}
        >
          <DialogTitle>{title}</DialogTitle>
          <DialogContent>{content}</DialogContent>
          <DialogActions>
            <Button disabled={saving} onClick={cancel}>
              {step === "ready"
                ? t("Close without saving", "Fermer sans enregistrer")
                : t("Cancel", "Annuler")}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}
    </>
  )
}
