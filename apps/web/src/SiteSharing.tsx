import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import { useState } from "react"
import type {
  Site,
  SiteAction,
  SiteDomain,
  SitesOverview,
} from "../../../packages/hosting"
import Stack from "./stack"

type Controls = {
  t: (en: string, fr: string) => string
  busy: boolean
  run: (action: SiteAction, question?: string) => Promise<void>
}
type OwnerControls = Controls & { site: Site }

export function SharedSites({
  shared,
  busy,
  t,
  run,
}: Controls & { shared: SitesOverview["shared"] }) {
  if (!shared?.length) return null
  return (
    <Stack spacing={1}>
      <Typography variant="h6" component="h3">
        {t("Shared with me", "Sites partagés avec moi")}
      </Typography>
      {shared.map(({ id, build, name, url }) => (
        <div key={url} style={{ overflowWrap: "anywhere" }}>
          <strong>{name}</strong> · {url}{" "}
          <Button
            size="small"
            variant="outlined"
            disabled={busy}
            onClick={() =>
              void run({
                op: "open",
                id,
                build,
                preview: false,
                host: new URL(url).host,
              })
            }
          >
            {t("Open shared site", "Ouvrir le site partagé")}
          </Button>
        </div>
      ))}
    </Stack>
  )
}

function hostnameStatus(status: SiteDomain["status"], t: Controls["t"]) {
  switch (status) {
    case "active":
      return t("Active", "Actif")
    case "pending":
      return t("Pending verification", "Vérification en attente")
    case "renewal-failed":
      return t(
        "Certificate renewal failed",
        "Échec du renouvellement du certificat",
      )
    case "suspended":
      return t("Suspended", "Suspendu")
  }
}

function DomainEntry({
  domain,
  site,
  t,
  busy,
  run,
}: OwnerControls & { domain: SiteDomain }) {
  const { tr } = useDashboardText()
  const { host, status, checkedAt, expiresAt } = domain
  const url = `https://${host}`
  const verify = t("Verify domain", "Vérifier le domaine")
  const detach = t("Detach domain", "Détacher le domaine")
  const common = {
    id: site.id,
    host,
    generation: site.generation,
    confirmed: true,
  } as const
  return (
    <li>
      <strong>{host}</strong> · {hostnameStatus(status, t)}
      {site.active && status === "active" && (
        <div>
          {site.public && (
            <a target="_blank" rel="noopener noreferrer" href={url}>
              {url}
            </a>
          )}
          {(!site.public ||
            site.builds.find((build) => build.id === site.active)?.worker) && (
            <Button
              size="small"
              disabled={busy}
              onClick={() =>
                site.active &&
                void run({
                  op: "open",
                  id: site.id,
                  build: site.active,
                  preview: false,
                  host,
                })
              }
            >
              {site.public
                ? t("Open as a member", "Ouvrir comme membre")
                : t("Open private domain", "Ouvrir le domaine privé")}
            </Button>
          )}
        </div>
      )}
      <Typography variant="caption" component="div">
        {checkedAt !== null && (
          <>
            {t("Last check", "Dernière vérification")} ·{" "}
            {new Date(checkedAt).toLocaleString(tr.locale)}
            <br />
          </>
        )}
        {expiresAt !== null && (
          <>
            {t("Certificate expiry", "Expiration du certificat")} ·{" "}
            {new Date(expiresAt).toLocaleString(tr.locale)}
          </>
        )}
      </Typography>
      <details open={status !== "active"}>
        <summary>{t("DNS records", "Enregistrements DNS")}</summary>
        <dl>
          <dt>
            TXT · <code>_open-bot.{host}</code>
          </dt>
          <dd>
            <code>{domain.proof}</code>
          </dd>
          <dt>
            CNAME · <code>{host}</code>
          </dt>
          <dd>
            <code>{domain.target}</code>
          </dd>
        </dl>
      </details>
      <Button
        size="small"
        disabled={busy}
        onClick={() =>
          void run(
            { op: "verify", ...common },
            [verify, site.name, host].join("\n"),
          )
        }
      >
        {verify}
      </Button>
      <Button
        size="small"
        color="error"
        disabled={busy}
        onClick={() =>
          void run(
            { op: "detach", ...common },
            [
              detach,
              site.name,
              host,
              t(
                "This address will stop serving the site.",
                "Cette adresse ne donnera plus accès au site.",
              ),
            ].join("\n"),
          )
        }
      >
        {detach}
      </Button>
    </li>
  )
}

function AddEntry({
  kind,
  site,
  busy,
  run,
  t,
}: OwnerControls & { kind: "claim" | "invite" }) {
  const [entry, setEntry] = useState("")
  const domain = kind === "claim"
  const label = domain
    ? t("Hostname", "Nom d’hôte")
    : t("Account email", "Courriel du compte")
  const button = domain
    ? t("Add domain", "Ajouter un domaine")
    : t("Grant access", "Autoriser l’accès")
  const value = entry.trim()
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!value || busy) return
        const common = {
          id: site.id,
          generation: site.generation,
          confirmed: true,
        } as const
        void run(
          domain
            ? { op: "claim", host: value, ...common }
            : { op: "invite", email: value, ...common },
          [
            button,
            site.name,
            site.url,
            value,
            domain
              ? t(
                  "Once verified, this domain will serve the live site.",
                  "Une fois vérifié, ce domaine diffusera le site en ligne.",
                )
              : t(
                  "This account can view current and future live revisions.",
                  "Ce compte pourra consulter les versions en ligne actuelles et futures.",
                ),
          ].join("\n"),
        )
      }}
    >
      <label>
        {label}{" "}
        <input
          type={domain ? "text" : "email"}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          required
          style={{ maxWidth: "100%", boxSizing: "border-box" }}
          disabled={busy}
          value={entry}
          maxLength={domain ? 243 : 254}
          placeholder={domain ? "www.example.org" : "name@example.org"}
          onChange={(e) => setEntry(e.currentTarget.value)}
        />
      </label>{" "}
      <Button
        size="small"
        variant="outlined"
        type="submit"
        disabled={busy || !value}
      >
        {button}
      </Button>
    </form>
  )
}

export function SiteSharing(props: OwnerControls) {
  const { tr } = useDashboardText()
  const { site, busy, t, run } = props
  const { domains, viewers, audit } = site
  const remove = t("Remove access", "Retirer l’accès")
  return (
    <>
      {domains && (
        <details>
          <summary>
            {t("Custom domains", "Domaines personnalisés")} ({domains.length})
          </summary>
          <Stack spacing={1}>
            <Typography variant="body2">
              {t(
                "Add a hostname, keep both DNS records in place and ask the operator to configure HTTPS. Verify within 24 hours.",
                "Ajoutez un nom d’hôte, conservez les deux enregistrements DNS et demandez à l’administrateur de configurer HTTPS. Vérifiez le domaine dans les 24 heures.",
              )}
            </Typography>
            <AddEntry key={site.generation} {...props} kind="claim" />
            {domains.length > 0 && (
              <ul>
                {domains.map((domain) => (
                  <DomainEntry key={domain.host} {...props} domain={domain} />
                ))}
              </ul>
            )}
          </Stack>
        </details>
      )}
      {viewers && (
        <details data-ob-ui-sensitive="true">
          <summary>
            {t("Private viewers", "Accès privé")} ({viewers.length})
          </summary>
          <Stack spacing={1}>
            <Typography variant="body2">
              {t(
                "Grant an existing account access to the live site under Hosting → Sites → Shared with me. Previews stay owner-only.",
                "Autorisez un compte existant à consulter le site en ligne sous Hébergement → Sites → Sites partagés avec moi. Les aperçus restent réservés au propriétaire.",
              )}{" "}
              {t(
                "To keep desktops asleep, send viewers the sign-in link and hostname.",
                "Pour laisser les bureaux en veille, transmettez le lien de connexion et le nom d’hôte.",
              )}{" "}
              <a
                href="/api/hosting/visit"
                target="_blank"
                rel="noopener noreferrer"
              >
                {window.location.origin}/api/hosting/visit
              </a>{" "}
              · <code>{site.domain}</code>
              {site.public && (
                <>
                  {" "}
                  {t(
                    "Anyone can visit while the site is public.",
                    "Tant que le site est public, tout le monde peut le consulter.",
                  )}
                </>
              )}
            </Typography>
            <AddEntry key={site.generation} {...props} kind="invite" />
            {viewers.length > 0 && (
              <ul>
                {viewers.map(({ id, email }) => (
                  <li key={id}>
                    {email}{" "}
                    <Button
                      size="small"
                      color="error"
                      disabled={busy}
                      onClick={() =>
                        void run(
                          {
                            op: "uninvite",
                            id: site.id,
                            generation: site.generation,
                            userId: id,
                            confirmed: true,
                          },
                          [remove, site.name, site.url, email].join("\n"),
                        )
                      }
                    >
                      {remove}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Stack>
        </details>
      )}
      {!!audit?.length && (
        <details>
          <summary>{t("Recent activity", "Activité récente")}</summary>
          <ul style={{ maxHeight: 200, overflowY: "auto" }}>
            {audit.map(({ at, event, detail }, ordinal) => (
              <li key={JSON.stringify([at, event, detail, ordinal])}>
                {new Date(at).toLocaleString(tr.locale)} · {eventLabel(event, t)}{" "}
                {detail}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  )
}

function eventLabel(event: string, t: Controls["t"]) {
  switch (event) {
    case "promote-public":
      return t("Published publicly", "Publication publique")
    case "promote-private":
      return t("Published privately", "Publication privée")
    case "token-rotate":
      return t("Upload token issued", "Jeton de dépôt créé")
    case "token-revoke":
      return t("Upload token revoked", "Jeton de dépôt révoqué")
    case "viewer-add":
      return t("Access granted", "Accès accordé")
    case "viewer-remove":
      return t("Access removed", "Accès retiré")
    case "domain-claim":
      return t("Domain added", "Domaine ajouté")
    case "domain-detach":
      return t("Domain detached", "Domaine détaché")
    case "domain-expire":
      return t("Domain expired", "Domaine expiré")
    case "domain-active":
      return t("Domain activated", "Domaine activé")
    case "domain-suspended":
      return t("Domain suspended", "Domaine suspendu")
    case "domain-renewal-failed":
      return t(
        "Certificate renewal failed",
        "Échec du renouvellement du certificat",
      )
    default:
      return event
  }
}
