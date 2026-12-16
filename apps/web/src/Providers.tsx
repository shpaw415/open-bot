import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import Skeleton from "@shpaw415/mui-lite/Skeleton"
import TextField from "@shpaw415/mui-lite/TextField"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import { api, isTeamLockedError, waitForDesktop } from "./api"
import { CheckCircleIcon, RefreshIcon } from "./icons"
import { ProviderLogin } from "./ProviderLogin"
import Stack from "./stack"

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
const brands = new Map([
  ["codex", "ChatGPT"],
  ["claude-code", "Claude"],
  ["antigravity", "Google Gemini"],
  ["github-copilot", "GitHub Copilot"],
  ["muse-code", "Muse"],
])
const keyPages = new Map([
  ["openai", "https://platform.openai.com/api-keys"],
  ["google", "https://aistudio.google.com/apikey"],
  ["anthropic", "https://console.anthropic.com/settings/keys"],
  ["openrouter", "https://openrouter.ai/keys"],
])

export function accounts(data: Catalog) {
  const subscriptions = new Map(
    data.cliProviders?.items.map((item) => [item.id, item]),
  )
  const names = new Map(
    data.providers.catalog?.map((item) => [item.id, item.name]),
  )
  const ids = new Set([
    ...brands.keys(),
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
    const methods = sub ? [] : (data.auth?.[id] ?? [])
    const signIn = !!sub || methods.some((m) => m.type === "oauth")
    return [
      {
        id,
        name: brands.get(id) ?? sub?.label ?? names.get(id) ?? id,
        sub,
        connected,
        methods,
        signIn,
        featured: signIn && brands.has(id),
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

export function Providers({ language, onChat, onChanged, onPick }: Props) {
  const fr = language === "fr"
  const t = (en: string, french: string) => (fr ? french : en)
  const [data, setData] = useState<Catalog>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState("")
  const [target, setTarget] = useState<Account>()
  const [step, setStep] = useState<Step>("choose")
  const [login, setLogin] = useState("")
  const [query, setQuery] = useState("")
  const [models, setModels] = useState<Model[]>([])
  const [model, setModel] = useState("")
  const revision = useRef(0)
  const locked = data?.team?.lockedAuth
  const managed = t(
    "Your team administrator manages AI accounts. Contact them for access.",
    "L’administrateur de votre équipe gère les comptes IA. Contactez-le pour obtenir un accès.",
  )
  const retry = t("Try again", "Réessayer")
  const failed = t(
    "Sign-in was interrupted. Try again or check the connection.",
    "Connexion interrompue. Réessayez ou vérifiez la connexion.",
  )
  async function run(
    work: (current: () => boolean) => Promise<void>,
    message: string,
  ) {
    const request = ++revision.current
    const current = () => revision.current === request
    setBusy(true)
    setError("")
    try {
      await work(current)
    } catch (e) {
      if (current()) setError(isTeamLockedError(e) ? managed : message)
    } finally {
      if (current()) setBusy(false)
    }
  }
  function refresh() {
    void run(
      async (current) => {
        if (!onPick) {
          await api("/api/desktop/start", { method: "POST" })
          await waitForDesktop()
        }
        if (!current()) return
        const next = await api<Catalog>("/api/providers")
        if (current()) setData(next)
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
    setModels([])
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
        await api("/api/model", {
          method: "PUT",
          body: JSON.stringify({ providerID: account.id, modelID: model }),
        })
        if (!current()) return
        onChanged?.()
        back()
        if (start && onChat) onChat()
        else refresh()
      },
      t(
        "Could not save this model. Try again.",
        "Impossible d’enregistrer ce modèle. Réessayez.",
      ),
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
  function row(account: Account) {
    const { id, name, sub, connected, signIn } = account
    return (
      <Paper
        key={id}
        variant="outlined"
        sx={{
          p: 1.5,
          display: "flex",
          alignItems: "center",
          gap: 1,
          flexWrap: "wrap",
        }}
      >
        {connected && <CheckCircleIcon />}
        <div style={{ flex: "1 1 125px", overflowWrap: "anywhere" }}>
          <Typography variant="subtitle1">
            {name}
            {isDefault(account) && connected
              ? t(" · Default", " · Par défaut")
              : ""}
          </Typography>
          <Typography variant="body2" color="textSecondary">
            {connected
              ? sub?.account || t("Connected", "Connecté")
              : sub && sub.label !== name
                ? `${t("Via", "Avec")} ${sub.label}`
                : signIn
                  ? t("Sign in with your account", "Avec votre compte")
                  : t("API key", "Clé API")}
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
      </Paper>
    )
  }
  const list = (
    <Stack spacing={1.5} sx={{ maxWidth: 720, width: "100%" }}>
      {error && step === "choose" && <Alert severity="error">{error}</Alert>}
      <Stack direction="row" alignItems="center" spacing={1}>
        <Typography variant="h6" sx={{ flex: 1 }}>
          {connected.length || locked
            ? t("AI accounts", "Comptes IA")
            : t("Which AI do you use?", "Quelle IA utilisez-vous ?")}
        </Typography>
        <Button
          {...(!onPick && tourTarget('providers.refresh'))}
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
              <Typography variant="body2">
                {t(
                  "1. Connect an account → 2. Choose a model → 3. Chat",
                  "1. Connecter un compte → 2. Choisir un modèle → 3. Discuter",
                )}
              </Typography>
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
                        "Use an existing account to chat. Your plan’s limits apply.",
                        "Utilisez votre compte pour discuter. Les limites de votre forfait s’appliquent.",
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
                <details open={!featured.length || !!query}>
                  <summary>
                    {t(
                      "Other services and API keys",
                      "Autres services et clés API",
                    )}
                  </summary>
                  <Stack spacing={1} sx={{ mt: 2 }}>
                    <TextField
                      {...(!onPick && tourTarget('providers.search'))}
                      label={t("Search services", "Rechercher un service")}
                      value={query}
                      onChange={(e) => setQuery(e.currentTarget.value)}
                    />
                    <div style={{ maxHeight: 320, overflowY: "auto" }}>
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
  const connect = t("Connect", "Connecter")
  const checkLabel = t("Check connection", "Vérifier la connexion")
  const logout = t("Disconnect", "Déconnecter")
  const title =
    target?.name ?? t("Connect an AI account", "Connecter un compte IA")
  const content = target && (
    <Stack spacing={2}>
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
            <>
              <Typography>
                {target.sub?.account ?? t("Connected", "Connecté")}
              </Typography>
              <Button variant="contained" onClick={() => check(target)}>
                {checkLabel}
              </Button>
              <Button onClick={() => setStep("connect")}>
                {t("Reconnect", "Reconnecter")}
              </Button>
              <Button color="error" onClick={() => setStep("disconnect")}>
                {logout}
              </Button>
            </>
          )}
          {step === "disconnect" && (
            <>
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
            </>
          )}
          {step === "connect" && (
            <>
              <Typography>
                {target.signIn
                  ? t(
                      "Approve access with your account, then come back here. Your plan’s limits apply.",
                      "Autorisez l’accès avec votre compte, puis revenez ici. Les limites de votre forfait s’appliquent.",
                    )
                  : t(
                      "Get a secret API key from this service’s account settings. Usage may be billed separately.",
                      "Créez une clé API secrète dans les paramètres du service. Des frais distincts peuvent s’appliquer.",
                    )}
              </Typography>
              {keyPages.has(target.id) && (
                <a
                  href={keyPages.get(target.id)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t("Get an API key", "Obtenir une clé API")}
                </a>
              )}
              {target.methods.length ? (
                target.methods.map((m, index) => (
                  <Button
                    key={m.label ?? m.type ?? String(index)}
                    disabled={busy}
                    variant={m.type === "oauth" ? "contained" : "outlined"}
                    onClick={() => begin(target, m.label ?? m.type)}
                  >
                    {m.label ||
                      (m.type === "oauth"
                        ? connect
                        : t("Use an API key", "Utiliser une clé API"))}
                  </Button>
                ))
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
            </>
          )}
          {step === "waiting" && (
            <ProviderLogin
              key={login}
              id={login}
              provider={target.id}
              fr={fr}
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
            <output>
              {step === "check"
                ? t(
                    "Checking available models…",
                    "Vérification des modèles disponibles…",
                  )
                : t("Please wait…", "Veuillez patienter…")}
            </output>
          )}
          {step === "check" && !busy && (
            <>
              <Button onClick={() => check(target)}>{retry}</Button>
              <Button
                onClick={() => {
                  setStep("connect")
                  setError("")
                }}
              >
                {t("Sign in again", "Se reconnecter")}
              </Button>
            </>
          )}
          {step === "ready" && (
            <>
              <Alert severity="success">
                {t(
                  "Connected. Your chat models are available.",
                  "Compte connecté. Vos modèles sont disponibles.",
                )}
              </Alert>
              <Typography variant="body2">
                {onPick
                  ? t(
                      "This choice applies only to this chat.",
                      "Ce choix s’applique uniquement à cette discussion.",
                    )
                  : t(
                      "Chats without a pinned model use this default.",
                      "Les discussions sans modèle épinglé utilisent ce choix par défaut.",
                    )}
              </Typography>
              <label>
                {t("Chat model", "Modèle de discussion")}
                <select
                  style={{ width: "100%", padding: 10, font: "inherit" }}
                  value={model}
                  disabled={busy}
                  onChange={(e) => setModel(e.currentTarget.value)}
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
                <Button disabled={busy} onClick={() => save(target, false)}>
                  {t("Set as default", "Définir par défaut")}
                </Button>
              )}
            </>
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
