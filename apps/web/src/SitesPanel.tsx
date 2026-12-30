import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type Site,
  type SiteAction,
  type SiteBuild,
  type SitesOverview,
  sitesPath,
} from "../../../packages/hosting"
import { ApiHttpError, api } from "./api"
import { useDirtyFlag } from "./dirty-form"
import { SharedSites, SiteSharing } from "./SiteSharing"
import Stack from "./stack"

type Action =
  | SiteAction
  | {
      op: "upload"
      id: string
      file: File
      onUploaded: (build: string) => void
    }
type Reply = {
  ok: true
  id?: string
  token?: string
  build?: string
  url?: string
  code?: string
}
type Run = (action?: Action, question?: string) => Promise<void>
type Translate = (en: string, fr: string) => string
const options = { cache: "no-store", redirect: "error" } as const
const uploadLimit = 10 * 1024 * 1024

// Send only the one-use code to the reviewed origin. Keep both the code and
// the dashboard session out of the URL, and deny the site an opener handle.
function openSite(reply: Reply, expected: string) {
  const origin = new URL(expected)
  if (
    origin.protocol !== "https:" ||
    origin.origin === window.location.origin ||
    !reply.code ||
    reply.url !== `${origin.origin}/_ob/open`
  )
    throw Error("Invalid site handoff")
  const form = document.createElement("form")
  form.method = "post"
  form.action = reply.url
  form.target = "_blank"
  form.rel = "noopener"
  form.dataset.obUiProtected = "true"
  form.dataset.obSecret = ""
  const input = document.createElement("input")
  input.type = "hidden"
  input.name = "code"
  input.value = reply.code
  form.append(input)
  document.body.append(form)
  try {
    form.submit()
  } finally {
    form.remove()
  }
}

function BuildReview({
  site,
  build,
  busy,
  run,
  t,
}: {
  site: Site
  build: SiteBuild
  busy: boolean
  run: Run
  t: Translate
}) {
  const { tr } = useDashboardText()
  // Every new revision starts with the owner's existing audience. Public
  // access is always confirmed again, including when restoring an old build.
  const [isPublic, setPublic] = useState(site.public)
  const worker = build.worker
  const requiresApproval =
    worker && build.approvedAudience !== (isPublic ? "public" : "private")
  const active = build.id === site.active
  const expired = build.expiresAt <= Date.now()
  const ready = site.certificate === "ready"
  const label = active
    ? t("Change audience", "Modifier l’accès")
    : build.promoted
      ? t("Roll back", "Rétablir cette version")
      : t("Promote", "Mettre en ligne")
  const id = site.id
  const open = (preview: boolean) =>
    run({ op: "open", id, build: build.id, preview })
  const privateLabel = site.viewers?.length
    ? t("Owner and invited accounts", "Propriétaire et comptes autorisés")
    : t("Owner only", "Propriétaire seulement")
  const audience = isPublic
    ? t("Public · anyone with the URL", "Public · toute personne ayant le lien")
    : [t("Private", "Privé"), privateLabel].join(" · ")
  return (
    <Stack spacing={1}>
      <Typography variant="body2">
        {t("Revision", "Version")} <code>{build.id}</code> ·{" "}
        {new Date(build.createdAt).toLocaleString(tr.locale)}
        {build.spaFallback && " · SPA"}
      </Typography>
      <Typography variant="caption">
        SHA-256 · <code>{build.digest}</code>
      </Typography>
      {worker && (
        <div>
          <strong>
            Worker · <code>{worker.entry}</code>
          </strong>
          <Typography component="div" variant="caption">
            SHA-256 · <code>{worker.sourceDigest}</code>
          </Typography>
          <ul>
            {worker.routes.map((route) => (
              <li key={route.method + route.path}>
                <code>
                  {route.method} {route.path}
                </code>{" "}
                → {route.handler} ·{" "}
                {route.access === "public"
                  ? t("Site audience", "Public du site")
                  : t("Members only", "Membres uniquement")}
              </li>
            ))}
            {worker.live && (
              <li>
                <code>/live</code> · {t("Member room", "Salon des membres")}
              </li>
            )}
            {worker.database && (
              <li>
                {t(
                  "All HTTP handlers can read the site’s SQLite notes.",
                  "Tous les gestionnaires HTTP peuvent lire les notes SQLite du site.",
                )}
              </li>
            )}
          </ul>
          {build.files.length
            ? t(
                "Preview shows static files only.",
                "L’aperçu affiche uniquement les fichiers statiques.",
              )
            : t("API only. No preview.", "API seule. Aucun aperçu.")}
          {build.approvedAudience && (
            <Typography variant="body2">
              {build.approvedAudience === "public"
                ? t("Approved for public access.", "Accès public approuvé.")
                : t("Approved for private access.", "Accès privé approuvé.")}
            </Typography>
          )}
          {requiresApproval && (
            <Alert severity="warning">
              {t(
                "Operator approval required for this revision and audience.",
                "L’opérateur doit approuver cette version et son public.",
              )}
            </Alert>
          )}
        </div>
      )}
      <div>
        <strong>
          {t("Files", "Fichiers")} ({build.files.length})
        </strong>
        <ul
          style={{ maxHeight: 180, overflowY: "auto", paddingInlineStart: 22 }}
        >
          {build.files.map((file) => (
            <li key={file.path}>
              <details>
                <summary>
                  <code>{file.path}</code> · {file.size.toLocaleString()}{" "}
                  {t("bytes", "octets")}
                </summary>
                SHA-256 · <code>{file.digest}</code>
              </details>
            </li>
          ))}
        </ul>
      </div>
      {!expired && build.files.length > 0 && (
        <div>
          <Button
            size="small"
            variant="outlined"
            disabled={!ready || busy}
            onClick={() => void open(true)}
          >
            {t("Private preview", "Aperçu privé")}
          </Button>{" "}
          {t("Expires", "Expire le")}{" "}
          {new Date(build.expiresAt).toLocaleString(tr.locale)}
          <Typography variant="caption" component="div">
            {build.preview}
          </Typography>
        </div>
      )}
      {expired && (
        <Typography variant="caption">
          {t("Preview expired", "Aperçu expiré")}
        </Typography>
      )}
      {active && (!site.public || worker) && (
        <Button
          disabled={!ready || busy}
          size="small"
          onClick={() => void open(false)}
        >
          {site.public
            ? t("Open as a member", "Ouvrir comme membre")
            : t("Open private site", "Ouvrir le site privé")}
        </Button>
      )}
      {(!expired || build.promoted) && (
        <Stack direction="row" alignItems="center" flexWrap="wrap" spacing={1}>
          <label>
            {t("Audience", "Accès")}{" "}
            <select
              disabled={busy}
              value={isPublic ? "public" : "private"}
              onChange={(e) => setPublic(e.currentTarget.value === "public")}
            >
              <option value="private">{privateLabel}</option>
              <option value="public">{t("Public", "Public")}</option>
            </select>
          </label>
          <Button
            size="small"
            variant="contained"
            disabled={
              busy ||
              !ready ||
              requiresApproval ||
              (active && isPublic === site.public)
            }
            onClick={() =>
              void run(
                {
                  op: "activate",
                  id,
                  generation: site.generation,
                  build: build.id,
                  public: isPublic,
                  confirmed: true,
                },
                [
                  label,
                  site.name,
                  site.url,
                  build.id,
                  build.digest,
                  audience,
                  ...(isPublic ? [] : (site.viewers ?? []).map((v) => v.email)),
                  ...(site.domains ?? []).map((d) => d.host),
                ].join("\n"),
              )
            }
          >
            {label}
          </Button>
        </Stack>
      )}
    </Stack>
  )
}

function SiteCard({
  site,
  busy,
  run,
  t,
}: {
  site: Site
  busy: boolean
  run: Run
  t: Translate
}) {
  const { tr } = useDashboardText()
  const { id, builds, traffic, operations } = site
  const [choice, select] = useState(builds[0]?.id ?? "")
  const selected = choice ? builds.find((b) => b.id === choice) : builds[0]
  const storage =
    operations?.storageBytes ??
    builds.flatMap((b) => b.files).reduce((sum, f) => sum + f.size, 0)
  const [file, choose] = useState<File>()
  const input = useRef<HTMLInputElement>(null)
  const rotate = site.hasToken
    ? t("Rotate upload token", "Renouveler le jeton de dépôt")
    : t("Create upload token", "Créer un jeton de dépôt")
  const remove = t(
    "Delete site and all revisions",
    "Supprimer le site et toutes ses versions",
  )
  const revoke = t("Revoke upload token", "Révoquer le jeton de dépôt")
  return (
    <Paper
      variant="outlined"
      sx={{ p: 2, minWidth: 0, overflowWrap: "anywhere" }}
    >
      <Stack spacing={1.5}>
        <Typography component="h3" variant="h6">
          {site.name} ·{" "}
          {site.public ? t("Public", "Public") : t("Private", "Privé")}
        </Typography>
        <Typography variant="body2">
          ID · <code>{id}</code>
          <br />
          {t("Domain", "Domaine")} · {site.domain} ·{" "}
          {site.certificate === "ready"
            ? t("TLS ready", "TLS prêt")
            : t("TLS unavailable", "TLS indisponible")}
          <br />
          {site.public &&
          site.active &&
          site.certificate === "ready" &&
          site.url.startsWith("https://") ? (
            <a target="_blank" rel="noopener noreferrer" href={site.url}>
              {site.url}
            </a>
          ) : (
            site.url
          )}
          <br />
          {site.active ? (
            <>
              {t("Live revision", "Version en ligne")} ·{" "}
              <code>{site.active}</code>
            </>
          ) : (
            t("Not published", "Hors ligne")
          )}
        </Typography>
        <Typography variant="body2">
          {t("Storage", "Stockage")} · {storage.toLocaleString()}{" "}
          {t("bytes", "octets")}
          <br />
          {t("Since restart", "Depuis le redémarrage")} · {traffic.requests}{" "}
          {t("requests", "requêtes")} · {traffic.bytes.toLocaleString()}{" "}
          {t("bytes", "octets")} · {traffic.denied} {t("denied", "refusées")}
        </Typography>
        {operations && (
          <details>
            <summary>{t("Hosting metrics", "Mesures d’hébergement")}</summary>
            <Typography variant="body2">
              {t("Static responses", "Réponses statiques")} ·{" "}
              {operations.staticResponses.toLocaleString()}
              {" · "}
              {t("Cache revalidations (304)", "Revalidations du cache (304)")} ·{" "}
              {operations.revalidated.toLocaleString()}
              <br />
              {t(
                "Mean static processing time",
                "Temps moyen de traitement statique",
              )}{" "}
              ·{" "}
              {operations.staticResponses
                ? `${operations.staticMeanMs.toFixed(2)} ms`
                : "—"}
              <br />
              {t("Open WebSockets", "WebSockets ouverts")} ·{" "}
              {operations.activeSockets}
              {operations.worker && (
                <>
                  <br />
                  {t("Worker calls", "Appels Worker")} ·{" "}
                  {operations.worker.workerCalls.toLocaleString()}
                  {" · "}
                  {t("Cold starts", "Démarrages à froid")} ·{" "}
                  {operations.worker.coldStarts.toLocaleString()}
                  <br />
                  {t("Total queue time", "Attente cumulée")} ·{" "}
                  {operations.worker.queueMs.toFixed(2)} ms
                  {" · "}
                  {t("Worker quota refusals", "Refus liés au quota Worker")} ·{" "}
                  {operations.worker.workerDenied.toLocaleString()}
                </>
              )}
            </Typography>
          </details>
        )}
        {site.failures.length > 0 && (
          <details>
            <summary>
              {t("Recent failures", "Échecs récents")} ({site.failures.length})
            </summary>
            <ul>
              {site.failures.map((f) => (
                <li key={f.at}>
                  {new Date(f.at).toLocaleString(tr.locale)} · {f.message}
                </li>
              ))}
            </ul>
          </details>
        )}
        <div>
          <label>
            {t(
              "Uncompressed USTAR archive (.tar, up to 10 MiB)",
              "Archive USTAR non compressée (.tar, 10 Mio maximum)",
            )}
            <br />
            <input
              ref={input}
              type="file"
              accept=".tar,application/x-tar"
              disabled={busy}
              style={{ maxWidth: "100%" }}
              onChange={(e) => choose(e.currentTarget.files?.[0])}
            />
          </label>
          {file && file.size > uploadLimit && (
            <Alert severity="error">
              {t("Archive too large", "Archive trop volumineuse")}
            </Alert>
          )}
          <Button
            size="small"
            disabled={busy || !file?.size || file.size > uploadLimit}
            onClick={() => {
              if (!file) return
              if (input.current) input.current.value = ""
              choose(undefined)
              void run({ op: "upload", id, file, onUploaded: select })
            }}
          >
            {t("Upload for review", "Déposer pour examen")}
          </Button>
        </div>
        {builds.length > 0 && (
          <>
            <label>
              {t("Review revision", "Examiner la version")}{" "}
              <select
                value={selected?.id ?? ""}
                disabled={busy}
                style={{ maxWidth: "100%" }}
                onChange={(e) => select(e.currentTarget.value)}
              >
                {!selected && (
                  <option value="" disabled>
                    {t(
                      "Revision unavailable. Select another.",
                      "Version indisponible. Choisissez-en une autre.",
                    )}
                  </option>
                )}
                {builds.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.id === site.active
                      ? t("Live", "En ligne")
                      : b.promoted
                        ? t("Previous", "Précédente")
                        : t("Draft", "Brouillon")}{" "}
                    · {b.id.slice(0, 12)}
                  </option>
                ))}
              </select>
            </label>
            {selected && (
              <BuildReview
                key={`${site.generation}/${selected.id}`}
                site={site}
                build={selected}
                busy={busy}
                run={run}
                t={t}
              />
            )}
          </>
        )}
        <SiteSharing site={site} busy={busy} t={t} run={run} />
        <details>
          <summary>
            {t("Upload token and deletion", "Jeton de dépôt et suppression")}
          </summary>
          <Typography variant="body2">
            {t(
              "A token can upload drafts to this site until revoked. Only you can publish.",
              "Le jeton permet de déposer des brouillons sur ce site jusqu’à sa révocation. Vous seul pouvez publier.",
            )}
          </Typography>
          <Button
            disabled={busy}
            onClick={() =>
              void run(
                { op: "rotate", id, confirmed: true },
                `${rotate} · ${site.name}?`,
              )
            }
          >
            {rotate}
          </Button>
          {site.hasToken && (
            <Button
              disabled={busy}
              onClick={() =>
                void run(
                  { op: "revoke", id, confirmed: true },
                  `${revoke} · ${site.name}?`,
                )
              }
            >
              {revoke}
            </Button>
          )}
          <Button
            disabled={busy}
            color="error"
            onClick={() =>
              void run(
                {
                  op: "remove",
                  id,
                  generation: site.generation,
                  confirmed: true,
                },
                `${remove}?\n${site.name}\n${site.url}`,
              )
            }
          >
            {remove}
          </Button>
        </details>
      </Stack>
    </Paper>
  )
}

export function SitesPanel({ fr = false }: { fr?: boolean }) {
  const t: Translate = (en, frText) => (fr ? frText : en)
  const [overview, setOverview] = useState<SitesOverview>()
  const sites = overview?.sites
  const [expanded, expand] = useState(false)
  const [name, setName] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [secret, setSecret] = useState<{ value: string; id: string }>()
  const active = useRef<AbortController | null>(null)
  useDirtyFlag(busy || !!secret)
  const refresh = useCallback(async (signal: AbortSignal) => {
    const overview = await api<SitesOverview>(sitesPath, { ...options, signal })
    if (!Array.isArray(overview.sites)) throw Error("No hosting overview")
    if (!signal.aborted) setOverview(overview)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller
    // Existing control versions and operators without hosting expose no panel.
    refresh(controller.signal).catch(() => {})
    return () => controller.abort()
  }, [refresh])
  const run: Run = async (action, question) => {
    const signal = active.current?.signal
    if (
      busy ||
      secret ||
      !signal ||
      signal.aborted ||
      (question && !window.confirm(question))
    )
      return
    setBusy(true)
    setError("")
    try {
      if (action) {
        const upload = action.op === "upload"
        const result = await api<Reply>(
          upload
            ? `${sitesPath}/${encodeURIComponent(action.id)}/upload`
            : sitesPath,
          {
            ...options,
            signal,
            method: "POST",
            headers: upload ? { "content-type": "application/x-tar" } : {},
            body: upload ? action.file : JSON.stringify(action),
          },
        )
        if (signal.aborted) return
        if (!result.ok) throw Error("No receipt")
        if (action.op === "open") {
          const site = sites?.find((row) => row.id === action.id)
          const dest = action.preview
            ? site?.builds.find((b) => b.id === action.build)?.preview
            : action.host
              ? `https://${action.host}`
              : site?.url
          if (!dest) throw Error("No origin")
          return openSite(result, dest)
        }
        if (action.op === "create") setName("")
        // A duplicate upload can return an older revision. A deploy token can
        // also upload another draft before refresh. Review this receipt only.
        if (action.op === "upload") {
          if (!result.build) throw Error("Missing revision")
          action.onUploaded(result.build)
        }
        if (action.op === "rotate") {
          if (!result.token) throw Error("No token")
          setSecret({ id: action.id, value: result.token })
        }
      }
      await refresh(signal)
    } catch (err) {
      if (signal.aborted) return
      if (err instanceof ApiHttpError && [401, 403].includes(err.status)) {
        setOverview(undefined)
        setSecret(undefined)
        return
      }
      if (
        err instanceof ApiHttpError &&
        err.status === 429 &&
        action?.op === "verify"
      ) {
        setError(
          t(
            "Domain checks are limited. Wait a moment and refresh the site list.",
            "Le nombre de vérifications est limité. Patientez puis actualisez les sites.",
          ),
        )
      } else if (err instanceof ApiHttpError && err.status === 400) {
        setError(`${t("Request refused", "Demande refusée")} · ${err.message}`)
      } else {
        // No action retry against a stale generation or an ambiguous result.
        setOverview(undefined)
        setError(
          t(
            "Refresh the site list to check the result before retrying.",
            "Actualisez la liste des sites pour vérifier le résultat avant de réessayer.",
          ),
        )
      }
    } finally {
      setBusy(false)
    }
  }
  if (!sites && !error && !secret) return null
  return (
    <section
      data-ob-ui-protected="true"
      aria-label={t("Hosting", "Hébergement")}
      aria-busy={busy}
    >
      <Stack spacing={1.5}>
        <Stack direction="row" alignItems="center" flexWrap="wrap" spacing={1}>
          <Typography variant="h6" component="h2">
            {t("Hosting", "Hébergement")}
          </Typography>
          <Button
            size="small"
            aria-expanded={expanded}
            disabled={busy || !!secret}
            onClick={() => expand(!expanded)}
          >
            Sites
          </Button>
          {expanded && (
            <Button
              size="small"
              disabled={busy || !!secret}
              onClick={() => void run()}
            >
              {t("Refresh sites", "Actualiser les sites")}
            </Button>
          )}
        </Stack>
        {expanded && (
          <>
            <Typography variant="body2">
              {t(
                "Publish static files while the desktop sleeps. Include open-bot.app.json and your built assets in the archive.",
                "Publiez des fichiers statiques pendant la veille du bureau. Ajoutez open-bot.app.json et les fichiers générés à l’archive.",
              )}
            </Typography>
            {error && <Alert severity="error">{error}</Alert>}
            {secret && (
              <div data-ob-secret="" data-ob-ui-sensitive="true">
                <Alert severity="warning">
                  {t(
                    "Save this upload token now. It is shown only once.",
                    "Conservez ce jeton de dépôt. Il ne sera plus affiché.",
                  )}{" "}
                  · {secret.id}
                </Alert>
                <input
                  aria-label={t("Upload token", "Jeton de dépôt")}
                  value={secret.value}
                  readOnly
                  style={{ width: "100%", boxSizing: "border-box" }}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button onClick={() => setSecret(undefined)}>
                  {t("Dismiss", "Masquer")}
                </Button>
              </div>
            )}
            {sites && (
              <>
                <SharedSites
                  shared={overview?.shared}
                  busy={busy || !!secret}
                  t={t}
                  run={run}
                />
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (name.trim())
                      void run({ op: "create", name: name.trim() })
                  }}
                >
                  <label>
                    {t("Site name", "Nom du site")}{" "}
                    <input
                      type="text"
                      disabled={busy || !!secret}
                      maxLength={64}
                      value={name}
                      onChange={(e) => setName(e.currentTarget.value)}
                      required
                    />
                  </label>
                  <Button
                    type="submit"
                    size="small"
                    variant="outlined"
                    disabled={busy || !!secret || !name.trim()}
                  >
                    {t("Create site", "Créer un site")}
                  </Button>
                </form>
                {sites.map((site) => (
                  <SiteCard
                    key={site.id}
                    site={site}
                    busy={busy || !!secret}
                    t={t}
                    run={run}
                  />
                ))}
              </>
            )}
          </>
        )}
      </Stack>
    </section>
  )
}
