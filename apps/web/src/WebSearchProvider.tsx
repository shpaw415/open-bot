import Button from "@shpaw415/mui-lite/Button"
import { useCallback, useEffect, useRef, useState } from "react"
import { ApiHttpError, api } from "./api"
import { useDirtyFlag } from "./dirty-form"
import {
  CheckCircleIcon,
  GroupsIcon,
  LockIcon,
  RefreshIcon,
  SaveIcon,
  SearchIcon,
  WarningIcon,
} from "./icons"
import { ProviderActions, ProviderCard, ProviderSelect } from "./ProviderCard"
import "./web-search.css"

const path = "/api/web-search/settings"
const providers = {
  "open-bot-ai": "Open-bot AI",
  brave: "Brave Search",
  cloudflare: "Cloudflare Web Search · Ceramic",
  tavily: "Tavily",
  exa: "Exa",
  off: "Off",
}
type Provider = keyof typeof providers
const managedLabels = {
  checking: ["Checking Open-bot AI…", "Vérification d’Open-bot AI…"],
  available: [
    "Web search is available on your Open-bot AI account.",
    "La recherche Web est offerte sur votre compte Open-bot AI.",
  ],
  disconnected: ["Open-bot AI is disconnected.", "Open-bot AI est déconnecté."],
  disabled: [
    "Additional Open-bot AI services are disabled.",
    "Les services supplémentaires d’Open-bot AI sont désactivés.",
  ],
  unsupported: [
    "This Open-bot AI account does not offer web search.",
    "Ce compte Open-bot AI ne propose pas la recherche Web.",
  ],
  unknown: [
    "Could not verify Open-bot AI search availability.",
    "Impossible de vérifier la disponibilité de la recherche Open-bot AI.",
  ],
}
type Availability = keyof typeof managedLabels
type Settings = {
  provider: Provider
  team: boolean
  editable: boolean
  hasKey: boolean
  accountId?: string
  gatewayId?: string
}

export function WebSearchProvider({ fr }: { fr: boolean }) {
  const t = (en: string, french: string) => (fr ? french : en)
  const [saved, setSaved] = useState<Settings>()
  const [provider, setProvider] = useState<Provider>("open-bot-ai")
  const [apiKey, setApiKey] = useState("")
  const [accountId, setAccountId] = useState("")
  const [gatewayId, setGatewayId] = useState("")
  const [status, setStatus] = useState<
    "loading" | "ready" | "saving" | "saved" | "error"
  >("loading")

  const reset = useCallback((settings: Settings) => {
    setSaved(settings)
    setProvider(settings.provider)
    setAccountId(settings.accountId ?? "")
    setGatewayId(settings.gatewayId ?? "")
    setApiKey("")
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    api<Settings>(path, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) {
          reset(data)
          setStatus("ready")
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus("error")
      })
    return () => controller.abort()
  }, [reset])

  const showManaged = !!saved && provider === "open-bot-ai"
  const [managed, setManaged] = useState<Availability>("checking")
  const pending = useRef<AbortController | null>(null)
  const recheck = useCallback(() => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setManaged("checking")
    api<{ managed: Availability }>(`${path}?check=managed`, {
      signal: controller.signal,
    })
      .then((data) => {
        if (!controller.signal.aborted)
          setManaged(
            Object.hasOwn(managedLabels, data.managed)
              ? data.managed
              : "unknown",
          )
      })
      .catch(() => {
        if (!controller.signal.aborted) setManaged("unknown")
      })
  }, [])
  useEffect(() => {
    if (!showManaged) return
    recheck()
    window.addEventListener("ob-managed-ai-change", recheck)
    return () => {
      pending.current?.abort()
      window.removeEventListener("ob-managed-ai-change", recheck)
    }
  }, [showManaged, recheck])

  const cloudflare = provider === "cloudflare"
  const direct = provider !== "open-bot-ai" && provider !== "off"
  const changedAccount =
    cloudflare &&
    (accountId !== (saved?.accountId ?? "") ||
      gatewayId !== (saved?.gatewayId ?? ""))
  const dirty =
    !!saved && (provider !== saved.provider || !!apiKey || changedAccount)
  useDirtyFlag(dirty)
  const reuse = saved?.hasKey && provider === saved.provider && !changedAccount
  const busy = status === "saving"
  const invalid =
    (showManaged && managed !== "available") ||
    (direct && !reuse && !apiKey.trim()) ||
    (cloudflare &&
      (!/^[a-f\d]{32}$/i.test(accountId.trim()) ||
        !/^[\w-]{0,64}$/.test(gatewayId.trim())))

  async function save() {
    if (!saved || !dirty || busy || invalid) return
    setStatus("saving")
    try {
      reset(
        await api<Settings>(path, {
          method: "PUT",
          body: JSON.stringify({
            team: saved.team,
            provider,
            ...(direct ? { apiKey: apiKey.trim() } : {}),
            ...(cloudflare ? { accountId, gatewayId } : {}),
          }),
        }),
      )
      setStatus("saved")
    } catch (error) {
      if (
        showManaged &&
        error instanceof ApiHttpError &&
        error.body.error === "managed_unavailable"
      ) {
        setManaged("unknown")
        setStatus("ready")
      } else setStatus("error")
    }
  }

  const name = (id: Provider) =>
    id === "off" ? t("Off", "Désactivée") : providers[id]
  const cost = t(
    "Searches may incur charges.",
    "Des frais peuvent s’appliquer.",
  )
  const changeProvider = (value: Provider) => {
    if (!saved) return
    reset(saved)
    setManaged("checking")
    setProvider(value)
    setStatus("ready")
  }

  return (
    <div data-ob-ui-protected="true">
      <ProviderCard
        className="ob-web-search"
        title={t("Web search", "Recherche Web")}
        icon={<SearchIcon />}
        description={
          <>
            {t("The desktop command", "La commande du bureau")}{" "}
            <code>ob-web-search</code>{" "}
            {t(
              "sends queries to the selected provider.",
              "envoie les requêtes au fournisseur sélectionné.",
            )}
            {!saved?.editable && ` ${cost}`}
          </>
        }
        aside={
          saved?.team &&
          saved.editable && (
            <span className="ob-search-scope">
              <GroupsIcon width={18} height={18} />
              {t("Applies to the whole team", "Pour toute l’équipe")}
            </span>
          )
        }
      >
        {status === "loading" && (
          <output>{t("Loading…", "Chargement…")}</output>
        )}
        {saved && (
          <>
            <div className="ob-search-fields" data-provider={provider}>
              {saved.editable ? (
                <ProviderSelect
                  label={t("Search provider", "Fournisseur de recherche")}
                  value={provider}
                  disabled={busy}
                  onChange={(event) =>
                    changeProvider(event.currentTarget.value as Provider)
                  }
                >
                  {(Object.keys(providers) as Provider[]).map((id) => (
                    <option key={id} value={id}>
                      {name(id)}
                    </option>
                  ))}
                </ProviderSelect>
              ) : (
                <div className="ob-search-locked">
                  <LockIcon width={17} height={17} />
                  <span>
                    <strong>{name(saved.provider)}</strong> ·{" "}
                    {t("Managed by your team", "Géré par votre équipe")}
                  </span>
                </div>
              )}
              {showManaged && (
                <ManagedStatus
                  fr={fr}
                  managed={managed}
                  editable={saved.editable}
                  busy={busy}
                  onCheck={recheck}
                />
              )}
              {saved.editable && cloudflare && (
                <>
                  <label className="ob-provider-field">
                    {t(
                      "Cloudflare account ID",
                      "Identifiant du compte Cloudflare",
                    )}
                    <input
                      autoComplete="off"
                      placeholder={t(
                        "32 hexadecimal characters",
                        "32 caractères hexadécimaux",
                      )}
                      disabled={busy}
                      value={accountId}
                      onChange={(e) => setAccountId(e.currentTarget.value)}
                    />
                  </label>
                  <label className="ob-provider-field">
                    {t("AI Gateway ID", "Identifiant AI Gateway")}
                    <input
                      autoComplete="off"
                      placeholder="default"
                      disabled={busy}
                      value={gatewayId}
                      onChange={(e) => setGatewayId(e.currentTarget.value)}
                    />
                  </label>
                </>
              )}
              {saved.editable && direct && (
                <label className="ob-provider-field">
                  {cloudflare
                    ? t("Cloudflare API token", "Jeton API Cloudflare")
                    : t("API key", "Clé API")}
                  <input
                    key={provider}
                    type="password"
                    autoComplete="new-password"
                    disabled={busy}
                    placeholder={
                      reuse
                        ? t(
                            "Saved · enter a replacement",
                            "Enregistrée · saisir pour remplacer",
                          )
                        : undefined
                    }
                    value={apiKey}
                    onChange={(e) => setApiKey(e.currentTarget.value)}
                  />
                </label>
              )}
            </div>
            {saved.editable && cloudflare && (
              <p>
                {t(
                  "Use a token with Workers AI Read and AI Gateway Read. Changing the account or gateway requires the token again.",
                  "Utilisez un jeton avec les droits de lecture Workers AI et AI Gateway. Saisissez-le à nouveau si vous changez de compte ou de passerelle.",
                )}
              </p>
            )}
            {saved.editable && saved.hasKey && provider !== saved.provider && (
              <output className="ob-search-removal">
                <WarningIcon width={17} height={17} />
                {t(
                  "Saving removes the previous search key.",
                  "L’enregistrement efface l’ancienne clé de recherche.",
                )}
              </output>
            )}
            {saved.editable && (
              <ProviderActions cost={cost}>
                <div className="ob-search-buttons">
                  {dirty && (
                    <Button
                      variant="text"
                      color="secondary"
                      disabled={busy}
                      onClick={() => changeProvider(saved.provider)}
                    >
                      {t("Cancel", "Annuler")}
                    </Button>
                  )}
                  <Button
                    variant="contained"
                    startIcon={<SaveIcon width={18} height={18} />}
                    disabled={!dirty || busy || invalid}
                    onClick={save}
                  >
                    {busy
                      ? t("Saving…", "Enregistrement…")
                      : t("Save search provider", "Enregistrer le fournisseur")}
                  </Button>
                </div>
              </ProviderActions>
            )}
          </>
        )}
        {status === "saved" && !dirty && (
          <output className="ob-search-saved">
            <CheckCircleIcon width={18} height={18} />
            {t("Search provider saved.", "Fournisseur enregistré.")}
          </output>
        )}
        {status === "error" && (
          <p role="alert">
            {saved
              ? t(
                  "Could not save search settings. Check the fields and try again.",
                  "Enregistrement impossible. Vérifiez les champs et réessayez.",
                )
              : t(
                  "Could not load search settings. Reload the page to try again.",
                  "Chargement des paramètres de recherche impossible. Rechargez la page.",
                )}
          </p>
        )}
      </ProviderCard>
    </div>
  )
}

function ManagedStatus({
  fr,
  managed,
  editable,
  busy,
  onCheck,
}: {
  fr: boolean
  managed: Availability
  editable: boolean
  busy: boolean
  onCheck: () => void
}) {
  const t = (en: string, french: string) => (fr ? french : en)
  const unavailable = managed !== "checking" && managed !== "available"
  const Icon = unavailable
    ? WarningIcon
    : managed === "available"
      ? CheckCircleIcon
      : RefreshIcon
  return (
    <div className="ob-search-status" data-state={managed}>
      <Icon width={20} height={20} />
      <div>
        <output>{managedLabels[managed][Number(fr)]}</output>
        {unavailable && (
          <p>
            {!editable
              ? t(
                  "Contact your team administrator.",
                  "Contactez votre administrateur d’équipe.",
                )
              : managed === "disconnected" || managed === "disabled"
                ? t(
                    "Connect Open-bot AI and enable all services in Providers.",
                    "Connectez Open-bot AI et activez tous les services dans Services IA.",
                  )
                : t(
                    "Try again or choose another provider.",
                    "Réessayez ou choisissez un autre fournisseur.",
                  )}
          </p>
        )}
      </div>
      {unavailable && (
        <Button
          variant="outlined"
          color="secondary"
          startIcon={<RefreshIcon width={18} height={18} />}
          disabled={busy}
          onClick={onCheck}
        >
          {t("Check again", "Vérifier à nouveau")}
        </Button>
      )}
    </div>
  )
}
