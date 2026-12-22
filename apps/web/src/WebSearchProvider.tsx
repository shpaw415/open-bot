import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import { useCallback, useEffect, useState } from "react"
import { api } from "./api"
import { useDirtyFlag } from "./dirty-form"
import TextField from "./TextField"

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
    } catch {
      setStatus("error")
    }
  }

  const name = (id: Provider) =>
    id === "off" ? t("Off", "Désactivée") : providers[id]
  return (
    <div data-ob-ui-protected="true">
      <Paper
        variant="outlined"
        sx={{ display: "grid", gap: 1.5, p: 2, mb: 1.5 }}
      >
        <strong>{t("Web search", "Recherche Web")}</strong>
        <small>
          {t("The desktop command", "La commande du bureau")}{" "}
          <code>ob-web-search</code>{" "}
          {t(
            "sends queries to this provider. Searches may incur charges.",
            "transmet les requêtes à ce fournisseur. Des frais peuvent s’appliquer.",
          )}
        </small>
        {status === "loading" && (
          <output>{t("Loading…", "Chargement…")}</output>
        )}
        {saved &&
          (!saved.editable ? (
            <span>
              {name(saved.provider)} ·{" "}
              {t("Managed by your team", "Géré par votre équipe")}
            </span>
          ) : (
            <>
              {saved.team && (
                <strong>
                  {t(
                    "Changes apply to the whole team.",
                    "Ce choix s’applique à toute l’équipe.",
                  )}
                </strong>
              )}
              <label style={{ display: "grid", gap: 6 }}>
                {t("Search provider", "Fournisseur de recherche")}
                <select
                  style={{ maxWidth: "100%", padding: 8 }}
                  value={provider}
                  disabled={busy}
                  onChange={(event) => {
                    reset(saved)
                    setProvider(event.currentTarget.value as Provider)
                    setStatus("ready")
                  }}
                >
                  {(Object.keys(providers) as Provider[]).map((id) => (
                    <option key={id} value={id}>
                      {name(id)}
                    </option>
                  ))}
                </select>
              </label>
              {provider === "open-bot-ai" && (
                <small>
                  {t(
                    "Connect Open-bot AI and enable all services under Providers. Check that Web search appears in Available services.",
                    "Connectez Open-bot AI et activez tous les services dans Fournisseurs. Vérifiez que Recherche Web figure dans les services disponibles.",
                  )}
                </small>
              )}
              {cloudflare && (
                <>
                  <small>
                    {t(
                      "Use a token with Workers AI Read and AI Gateway Read. Changing the account or gateway requires the token again.",
                      "Utilisez un jeton avec les droits de lecture Workers AI et AI Gateway. Saisissez-le à nouveau si vous changez de compte ou de passerelle.",
                    )}
                  </small>
                  <TextField
                    label={t(
                      "Cloudflare account ID",
                      "Identifiant du compte Cloudflare",
                    )}
                    placeholder={t(
                      "32 hexadecimal characters",
                      "32 caractères hexadécimaux",
                    )}
                    disabled={busy}
                    value={accountId}
                    onChange={(e) =>
                      setAccountId((e.target as HTMLInputElement).value)
                    }
                  />
                  <TextField
                    label={t("AI Gateway ID", "Identifiant AI Gateway")}
                    placeholder="default"
                    disabled={busy}
                    value={gatewayId}
                    onChange={(e) =>
                      setGatewayId((e.target as HTMLInputElement).value)
                    }
                  />
                </>
              )}
              {direct && (
                <TextField
                  key={provider}
                  type="password"
                  disabled={busy}
                  label={
                    cloudflare
                      ? t("Cloudflare API token", "Jeton API Cloudflare")
                      : t("API key", "Clé API")
                  }
                  placeholder={
                    reuse
                      ? t(
                          "Saved · enter a replacement",
                          "Enregistrée · saisir pour remplacer",
                        )
                      : undefined
                  }
                  value={apiKey}
                  onChange={(e) =>
                    setApiKey((e.target as HTMLInputElement).value)
                  }
                />
              )}
              {saved.hasKey && provider !== saved.provider && (
                <small>
                  {t(
                    "Saving removes the previous search key.",
                    "L’enregistrement efface l’ancienne clé de recherche.",
                  )}
                </small>
              )}
              <div>
                <Button
                  variant="contained"
                  disabled={!dirty || busy || invalid}
                  onClick={save}
                >
                  {t("Save search provider", "Enregistrer le fournisseur")}
                </Button>
                {dirty && (
                  <Button
                    disabled={busy}
                    onClick={() => {
                      reset(saved)
                      setStatus("ready")
                    }}
                  >
                    {t("Cancel", "Annuler")}
                  </Button>
                )}
              </div>
            </>
          ))}
        {status === "saved" && !dirty && (
          <output>
            {t("Search provider saved.", "Fournisseur enregistré.")}
          </output>
        )}
        {status === "error" && (
          <span role="alert">
            {t(
              "Could not load or save search settings. Check the fields and reload the page.",
              "Impossible de charger ou d’enregistrer la configuration. Vérifiez les champs et rechargez la page.",
            )}
          </span>
        )}
      </Paper>
    </div>
  )
}
