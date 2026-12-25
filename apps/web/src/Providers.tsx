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
import { api, ApiHttpError, isTeamLockedError, waitForDesktop } from "./api"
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
import { SubscriptionUsageMeters } from "./SubscriptionUsage"
import Stack from "./stack"
import {
  formatRelativeAgo,
  planBadgeLabel,
  snapshotExhausted,
  snapshotTone,
  useNow,
  useSubscriptionUsage,
} from "./subscription-usage"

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
  | "waiting"
  | "check"
  | "ready"
  | "disconnect"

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
  const subNow = useNow(30_000, subUsage.items.length > 0)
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
        subUsage.refresh()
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

  function row(account: Account) {
    const { id, name, sub, connected, signIn } = account
    const visual = providerVisual(id, name)
    const usage = connected ? findUsage(id) : undefined
    const exhausted = usage ? snapshotExhausted(usage, subNow) : false
    const subtitle = connected
      ? sub?.account || t("Connected", "Connecté")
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
            variant={connected ? "outlined" : "contained"}
            onClick={() => {
              setError("")
              setTarget(account)
              setStep(connected ? "manage" : "connect")
            }}
          >
            {connected ? t("Manage", "Gérer") : t("Connect", "Connecter")}
          </Button>
        )}
        {connected ? renderUsageStrip(id, true) : null}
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
              onRestart={() => begin(target, activeMethod)}
              onExit={(success) => {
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
