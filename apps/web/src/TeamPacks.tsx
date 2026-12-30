import { useDashboardText } from "./dashboard-language"
import { useEffect, useRef, useState } from "react"
import { ApiHttpError, api } from "./api"
import { useBackLayer } from "./back-nav"
import { useDirtyFlag } from "./dirty-form"
import { AddIcon, ExtensionIcon, MoreVertIcon, RefreshIcon } from "./icons"
import { PackEditor } from "./PackEditor"
import {
  type Data,
  delivery,
  diff,
  download,
  Knowledge,
  matches,
  members,
  mergeReceipts,
  modes as frenchModes,
  englishModes,
  type Pack,
  Picker,
  packsPath as path,
  type Run,
  revisions,
  syncLabel,
  packTabLabel,
  Tabs,
} from "./pack-ui"
import { useTeamMode } from "./team"
import "./team-packs.css"

export function TeamPacks() {
  const team = useTeamMode()
  return team.mode === "team" && !team.unavailable ? <Library /> : null
}
function Library() {
  const { tr } = useDashboardText()
  const modes = tr.fr ? frenchModes : englishModes
  const [data, set] = useState<Data>(),
    [conflict, review] = useState<{ latest?: Data; fields: object }>(),
    [epoch, reset] = useState(0),
    [busy, wait] = useState(false),
    [error, fail] = useState(""),
    [notice, tell] = useState("")
  const [tab, select] = useState("Tous"),
    [q, search] = useState(""),
    [status, filter] = useState(""),
    [sort, order] = useState("az"),
    [creating, create] = useState(false),
    [name, rename] = useState(""),
    [editor, open] = useState<{ id: string; tab: string }>(),
    [dirty, mark] = useState(false)
  const file = useRef<HTMLInputElement>(null),
    backup = useRef<() => void>(null),
    returning = useRef(""),
    transitioned = useRef(false),
    top = useRef<HTMLElement>(null)
  useDirtyFlag(dirty || !!name)
  useBackLayer(
    !!editor || creating,
    () => {
      if (leave()) navigate()
    },
    { name: "team-pack", suspend: busy || !!conflict },
  )
  useEffect(() => {
    let current = true
    api<Data>(path)
      .then((x) => {
        if (current) set(x)
      })
      .catch((e) => {
        if (current) fail(String(e))
      })
    return () => {
      current = false
    }
  }, [])
  useEffect(() => {
    if (conflict) {
      top.current?.querySelector<HTMLElement>(".tp-conflict")?.focus()
      return
    }
    if (!editor && !creating && !transitioned.current) return
    transitioned.current = !!editor || creating
    const previous = Array.from(
      top.current?.querySelectorAll<HTMLElement>("[data-pack]") ?? [],
    ).find((el) => el.dataset.pack === returning.current)
    const el = editor
      ? top.current?.querySelector<HTMLElement>("h2")
      : creating
        ? top.current?.querySelector<HTMLElement>("form input")
        : (previous ??
          top.current?.querySelector<HTMLElement>(
            "[data-create], [aria-pressed=true]",
          ))
    el?.focus()
  }, [editor, creating, conflict])
  useEffect(() => {
    if (!data || busy || conflict) return
    const states = [data.sync, ...data.users.map((u) => u.sync)]
    const fast =
      states.some((s) => s?.state === "pending") ||
      data.packs.some((p) => p.knowledge && !p.knowledge.error)
    if (
      !fast &&
      !states.some((s) => s && syncLabel(s) !== "Synchronisé") &&
      !data.packs.some((p) => p.knowledge || (p.active && !data.sync))
    )
      return
    let cancelled = false,
      loading = false
    const timer = setInterval(
      async () => {
        if (document.hidden || loading) return
        loading = true
        try {
          const next = await api<Data>(path, { cache: "no-store" })
          if (!cancelled)
            set((old) => (old === data ? mergeReceipts(data, next) : old))
        } catch {
          /* Keep the last receipt and try again next tick. */
        } finally {
          loading = false
        }
      },
      fast ? 3000 : 30000,
    )
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [data, busy, conflict])
  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => tell(""), 4000)
    return () => clearTimeout(t)
  }, [notice])
  function leave() {
    return (
      !(dirty || name) ||
      confirm(tr("Abandonner les modifications non enregistrées ?"))
    )
  }
  function navigate(next?: typeof editor) {
    returning.current = editor?.id ?? ""
    open(next)
    mark(false)
    rename("")
    create(false)
    fail("")
    top.current?.scrollIntoView?.({ block: "start" })
  }
  async function recover(fields: object) {
    wait(true)
    try {
      const latest = await api<Data>(path, { cache: "no-store" })
      if (latest.me !== data?.me || latest.version <= (data?.version ?? 0))
        throw Error()
      review({ latest, fields })
    } catch {
      review({ fields })
    } finally {
      wait(false)
    }
  }
  const run: Run = async (op, fields = {}) => {
    if (busy || conflict) return
    wait(true)
    fail("")
    tell("")
    try {
      const next = await api<Data>(
        path,
        op
          ? {
              method: "POST",
              body: JSON.stringify({ ...fields, op, version: data?.version }),
            }
          : undefined,
      )
      set(next)
      if (op === "create" || op === "import") {
        select("Gestion")
        filter("")
        search("")
        if (next.changed) navigate({ id: next.changed, tab: "Général" })
      }
      if (editor && !next.packs.some((x) => x.id === editor.id && x.draft))
        navigate()
      // An update publishes in the same call from the editor: what it moved
      // reaches every recipient at their sync.
      const published =
        op === "update" && (fields as { publish?: unknown }).publish === true
      tell(
        op === "sync"
          ? tr("Synchronisation demandée")
          : published
            ? tr("Mise à jour publiée")
            : op === "publish" || op === "rollback"
              ? tr("Version publiée")
              : op
                ? tr("Modifications enregistrées")
                : tr("Liste actualisée"),
      )
      return next
    } catch (e) {
      if (e instanceof ApiHttpError && e.status === 409) await recover(fields)
      else fail(String(e))
    } finally {
      wait(false)
    }
  }
  async function exportPack(p: Pack) {
    wait(true)
    fail("")
    try {
      const body = data?.admin
        ? await api(path, {
            method: "POST",
            body: JSON.stringify({
              op: "export",
              id: p.id,
              version: data.version,
            }),
          })
        : { format: "team-pack-draft-v1", draft: p.draft }
      download(
        data?.admin ? "archive-portable.json" : "brouillon.json",
        JSON.stringify(body, null, 2),
      )
    } catch (e) {
      if (e instanceof ApiHttpError && e.status === 409) await recover({})
      else fail(String(e))
    } finally {
      wait(false)
    }
  }
  async function importPack(f: File) {
    wait(true)
    try {
      const value = JSON.parse(await f.text())
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        (value.format &&
          !["team-pack-v1", "team-pack-draft-v1"].includes(value.format))
      )
        throw Error()
      const portable = value.format === "team-pack-v1"
      const draft = value.format ? value.draft : value
      if (!draft?.name) throw Error()
      if (
        !data?.admin &&
        (Object.keys(value.snapshots ?? {}).length ||
          draft.plugins?.some((x: { snapshot?: string }) => x.snapshot))
      )
        return fail(tr("Import d’instantanés réservé aux administrateurs."))
      if (
        confirm(
          tr("{0} · Importer « {1} » comme nouveau brouillon ?", portable ? (tr.fr ? "Archive portable" : "Portable archive") : (tr.fr ? "Brouillon sans instantanés" : "Draft without snapshots"), draft.name),
        )
      )
        await run("import", {
          draft,
          snapshots: portable ? value.snapshots : undefined,
        })
    } catch {
      fail(tr("Fichier JSON invalide"))
    } finally {
      wait(false)
    }
  }
  const current = data?.packs.find((p) => p.id === editor?.id)
  const latest = conflict?.latest,
    remote = latest?.packs.find((p) => p.id === editor?.id)
  const keep =
    latest &&
    latest.admin === data?.admin &&
    (editor
      ? remote?.draft && !!remote.policy === !!current?.policy
      : !creating || latest.canCreate)
  const manage = data?.canCreate || data?.packs.some((p) => p.draft)
  const rows =
    data?.packs
      .filter(
        (p) =>
          (tab === "Tous" ||
            (tab === "Mes packs" && p.active) ||
            (tab === "Disponibles" && !p.active && (p.offered || !p.draft)) ||
            (tab === "Gestion" && p.draft)) &&
          (!status ||
            (status === "draft" && !p.revision) ||
            (status === "trial" && p.policy?.trial) ||
            (status === "request" &&
              (p.policy?.requests.length || p.requested)) ||
            status === p.mode) &&
          matches(
            [
              p.name,
              p.description,
              ...(p.items?.personas ?? []),
              ...(p.items?.plugins.map((x) => x.id) ?? []),
            ].join(" "),
            q,
          ),
      )
      .sort((a, b) =>
        sort === "version"
          ? b.revision - a.revision
          : a.name.localeCompare(b.name) * (sort === "az" ? 1 : -1),
      ) ?? []
  return (
    <section className="tp" ref={top}>
      {error ? (
        <div role="alert">
          {error}{" "}
          <button type="button" onClick={() => (data ? fail("") : run(""))}>
            {data ? tr("Fermer") : tr("Réessayer")}
          </button>
        </div>
      ) : (
        <output aria-live="polite">
          {busy ? tr("Opération en cours…") : notice}
        </output>
      )}
      {conflict && (
        <div className="tp-conflict tp-card" role="alert" tabIndex={-1}>
          <strong>{tr("Le catalogue a changé. Aucune action relancée.")}</strong>
          {latest ? (
            <>
              {remote?.draft && (
                <p>
                  {tr("Changements du serveur depuis votre ouverture :")}{"\n"}
                  {diff(current?.draft, remote.draft, latest.packs, tr.fr)}
                  {JSON.stringify([current?.policy, current?.mode]) !==
                  JSON.stringify([remote.policy, remote.mode])
                    ? tr("\nAccès ou déploiement modifiés.")
                    : ""}
                </p>
              )}
              {keep && (dirty || name) && (
                <>
                  <p>
                    {tr("Un nouvel enregistrement de vos modifications locales peut remplacer les changements du serveur. Vérifiez-les avant de continuer.")}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      set(latest)
                      review(undefined)
                    }}
                  >
                    {tr("Conserver mes modifications et réviser")}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  if (!leave()) return
                  set(latest)
                  review(undefined)
                  reset((n) => n + 1)
                  mark(false)
                  if (!remote?.draft || !keep) {
                    navigate()
                    select("Tous")
                  }
                }}
              >
                {tr("Charger la version du serveur")}
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => recover(conflict.fields)}
            >
              {tr("Réessayer la lecture du catalogue")}
            </button>
          )}
          {(dirty || name || editor) && (
            <button
              type="button"
              onClick={() =>
                editor
                  ? backup.current?.()
                  : download(
                      "modifications-locales.json",
                      JSON.stringify(conflict.fields, null, 2),
                    )
              }
            >
              {tr("Exporter mes modifications locales")}
            </button>
          )}
        </div>
      )}
      <fieldset disabled={busy || !!conflict} className="tp-stack">
        {current?.draft && data && editor ? (
          <PackEditor
            key={`${current.id}-${epoch}`}
            backup={backup}
            data={data}
            p={{ ...current, draft: current.draft }}
            initial={editor.tab}
            run={run}
            close={() => {
              if (leave()) navigate()
            }}
            mark={mark}
            exportPack={() => exportPack(current)}
          />
        ) : (
          <>
            <header className="tp-row">
              <p className="tp-grow">
                {tr("Partagez des assistants, des plugins et des ressources.")}
              </p>
              {data?.sync && (
                <small>
                  {tr("Mon bureau · ")}{syncLabel(data.sync, tr.fr)} ·{" "}
                  {new Date(data.sync.time).toLocaleString(tr.locale)} {data.sync.error}
                </small>
              )}
              <button
                type="button"
                disabled={dirty || (!data && !error)}
                aria-label={tr("Actualiser")}
                title={tr("Actualiser")}
                onClick={() => run("")}
              >
                <RefreshIcon />
              </button>
              {data?.canCreate && (
                <>
                  <input
                    hidden
                    type="file"
                    ref={file}
                    accept=".json"
                    onChange={(e) => {
                      const f = e.target.files?.[0]
                      e.target.value = ""
                      if (f) void importPack(f)
                    }}
                  />
                  <button
                    type="button"
                    disabled={dirty || !!name}
                    onClick={() => file.current?.click()}
                  >
                    {tr("Importer")}
                  </button>
                  <button
                    type="button"
                    className="tp-main"
                    disabled={dirty || creating}
                    data-create=""
                    onClick={() => create(true)}
                  >
                    <AddIcon />
                    {tr("Créer un pack")}
                  </button>
                </>
              )}
            </header>
            {!data ? (
              !error && (
                <output
                  className="tp-skeleton"
                  aria-label={tr("Chargement des packs")}
                />
              )
            ) : creating ? (
              <form
                className="tp-card"
                onSubmit={(e) => {
                  e.preventDefault()
                  void run("create", { name })
                }}
              >
                <label>
                  {tr("Nom du pack")}
                  <input
                    required
                    maxLength={80}
                    autoComplete="off"
                    value={name}
                    onChange={(e) => rename(e.target.value)}
                  />
                </label>
                <div className="tp-row">
                  <button type="button" onClick={() => navigate()}>
                    {tr("Annuler")}
                  </button>
                  <button
                    className="tp-main"
                    type="submit"
                    disabled={!name.trim()}
                  >
                    {tr("Créer le brouillon")}
                  </button>
                </div>
              </form>
            ) : (
              <>
                <Tabs
                  items={[
                    "Tous",
                    "Mes packs",
                    "Disponibles",
                    ...(manage ? ["Gestion"] : []),
                    ...(data.admin
                      ? ["Équipe", "Synchronisation", "Activité"]
                      : []),
                  ]}
                  value={tab}
                  select={(v) => {
                    if (v !== tab && leave()) {
                      mark(false)
                      select(v)
                      filter("")
                      search("")
                      fail("")
                    }
                  }}
                />
                {data.admin &&
                ["Équipe", "Synchronisation", "Activité"].includes(tab) ? (
                  <Admin
                    key={`${tab}-${epoch}`}
                    tab={tab}
                    data={data}
                    run={run}
                    mark={mark}
                  />
                ) : (
                  <>
                    <div className="tp-row">
                      <input
                        type="search"
                        autoComplete="off"
                        className="tp-grow"
                        aria-label={tr("Rechercher un pack")}
                        placeholder={tr("Rechercher un pack…")}
                        value={q}
                        onChange={(e) => search(e.target.value)}
                      />
                      <select
                        aria-label={tr.fr ? "Statut" : "Status"}
                        value={status}
                        onChange={(e) => filter(e.target.value)}
                      >
                        <option value="">{tr("Tous les statuts")}</option>
                        {Object.entries(modes).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                        {manage && (
                          <>
                            <option value="draft">{tr("Brouillon")}</option>
                            <option value="trial">{tr("En test")}</option>
                          </>
                        )}
                        <option value="request">{tr("Demandes")}</option>
                      </select>
                      <select
                        aria-label={tr("Trier")}
                        value={sort}
                        onChange={(e) => order(e.target.value)}
                      >
                        <option value="az">{tr("Nom A–Z")}</option>
                        <option value="za">{tr("Nom Z–A")}</option>
                        <option value="version">{tr("Version ↓")}</option>
                      </select>
                      <small>
                        {rows.length} / {data.packs.length}
                      </small>
                    </div>
                    {!rows.length && (
                      <div className="tp-card">
                        <h3>
                          {tr("Aucun pack")}{" "}
                          {data.packs.length ? (tr.fr ? "correspondant" : "matching") : (tr.fr ? "disponible" : "available")}
                        </h3>
                        {data.packs.length ? (
                          <button
                            type="button"
                            onClick={() => {
                              select("Tous")
                              filter("")
                              search("")
                            }}
                          >
                            {tr("Voir tous les packs")}
                          </button>
                        ) : (
                          <p>
                            {data.canCreate
                              ? tr("Créez ou importez votre premier pack.")
                              : tr("Demandez un accès à votre responsable.")}
                          </p>
                        )}
                      </div>
                    )}
                    {rows.map((p) => {
                      const edit = (tab: string) => navigate({ id: p.id, tab }),
                        items = p.draft ?? p.items
                      return (
                        <article className="tp-card" key={p.id}>
                          <div className="tp-row">
                            <ExtensionIcon />
                            <h3 className="tp-grow">{p.name}</h3>
                            <span>
                              {p.revision ? `v${p.revision}` : tr("Brouillon")}
                            </span>
                            {p.policy?.trial && (
                              <span className="tp-warn">{tr("En test")}</span>
                            )}
                            {p.draft && (
                              <details className="tp-menu">
                                <summary aria-label={`Actions · ${p.name}`}>
                                  <MoreVertIcon />
                                </summary>
                                <div>
                                  <button
                                    type="button"
                                    onClick={() => exportPack(p)}
                                  >
                                    {data.admin
                                      ? tr("Exporter l’archive portable")
                                      : tr("Exporter le brouillon sans instantanés")}
                                  </button>
                                  {p.policy && (
                                    <button
                                      type="button"
                                      onClick={() => edit("Historique")}
                                    >
                                      {tr("Historique")}
                                    </button>
                                  )}
                                  {data.admin && (
                                    <button
                                      className="tp-danger"
                                      type="button"
                                      onClick={() =>
                                        confirm(
                                          tr("Supprimer définitivement « {0} » et ses versions pour toute l’équipe ?", p.name),
                                        ) && run("delete", { id: p.id })
                                      }
                                    >
                                      {tr("Supprimer")}
                                    </button>
                                  )}
                                </div>
                              </details>
                            )}
                          </div>
                          {p.description && <p>{p.description}</p>}
                          <Knowledge p={p} />
                          {delivery(p, data.sync, tr.fr) && (
                            <small>{delivery(p, data.sync, tr.fr)}</small>
                          )}
                          {items && (
                            <small>
                              {p.draft ? tr("Brouillon · ") : ""}
                              {items.personas.length}{tr(" assistants ·")}{" "}
                              {items.plugins.length} plugins ·{" "}
                              {Object.keys(items.resources).length}{tr(" types de ressources")}
                            </small>
                          )}
                          {p.items && (
                            <details>
                              <summary>{tr("Contenu publié")}</summary>
                              {[
                                ...p.items.personas,
                                ...p.items.plugins.map(
                                  (x) => `${x.id} (${x.scope})`,
                                ),
                                ...p.items.resources,
                              ].join(" · ") || tr("Vide")}
                            </details>
                          )}
                          <div className="tp-row">
                            <small className="tp-grow">
                              {modes[p.mode]}
                              {p.reach && tr(" · {0} comptes ciblés", p.reach.direct)}
                            </small>
                            {!!p.policy?.requests.length && (
                              <button
                                type="button"
                                className="tp-warn"
                                onClick={() => edit("Accès")}
                              >
                                {p.policy.requests.length}{tr(" demandes")}
                              </button>
                            )}
                            {p.offered && p.mode !== "required" && (
                              <button
                                type="button"
                                onClick={() =>
                                  run("choose", {
                                    id: p.id,
                                    enabled: !p.chosen,
                                  })
                                }
                              >
                                {p.chosen ? tr("Désactiver") : tr("Installer")}
                                <span className="tp-sr"> {p.name}</span>
                              </button>
                            )}
                            {!p.active && !p.offered && !p.draft && (
                              <button
                                type="button"
                                disabled={p.requested}
                                onClick={() => run("request", { id: p.id })}
                              >
                                {p.requested
                                  ? tr("Demande envoyée")
                                  : tr("Demander l’accès")}
                              </button>
                            )}
                            {p.draft && (
                              <button
                                className="tp-main"
                                data-pack={p.id}
                                type="button"
                                aria-label={`${p.policy ? tr("Gérer") : tr("Modifier")} ${p.name}`}
                                onClick={() => edit("Général")}
                              >
                                {p.policy ? tr("Gérer") : tr("Modifier")}
                              </button>
                            )}
                          </div>
                        </article>
                      )
                    })}
                  </>
                )}
              </>
            )}
          </>
        )}
      </fieldset>
    </section>
  )
}

function Admin({
  data,
  run,
  tab,
  mark,
}: {
  data: Data
  run: Run
  tab: string
  mark: (b: boolean) => void
}) {
  const { tr } = useDashboardText()
  const [q, search] = useState(""),
    [id, choose] = useState(""),
    [name, rename] = useState(""),
    [ids, pick] = useState<string[]>(),
    [base, remember] = useState<{ members: string[]; name: string }>(),
    [op, filter] = useState("")
  const group = data.groups.find((g) => g.id === id),
    users = members(data),
    saved = id ? (group?.members ?? []) : data.creators,
    values = ids ?? saved
  const added = saved.filter((x) => !base?.members.includes(x)),
    removed = base?.members.filter((x) => !saved.includes(x)) ?? []
  const changed =
    base &&
    (added.length || removed.length || base.name !== (group?.name ?? ""))
  const capture = () => remember({ members: saved, name: group?.name ?? "" })
  const describe = (list: string[]) =>
    list.map((x) => users.find((u) => u.id === x)?.name ?? x).join(", ")
  function reset(key: string) {
    remember(undefined)
    choose(key)
    rename(data.groups.find((x) => x.id === key)?.name ?? "")
    pick(undefined)
    mark(false)
  }
  if (tab === "Équipe")
    return (
      <div className="tp-card">
        <label>
          {tr("Groupes et créateurs")}
          <select
            value={id}
            onChange={(e) => {
              if (
                ids === undefined ||
                confirm(tr("Abandonner les modifications ?"))
              )
                reset(e.target.value)
            }}
          >
            <option value="">{tr("Créateurs de packs")}</option>
            <option value="new">{tr("+ Nouveau groupe")}</option>
            {data.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} ({g.members.length})
              </option>
            ))}
          </select>
        </label>
        {id && (
          <label>
            {tr("Nom du groupe")}
            <input
              maxLength={80}
              autoComplete="off"
              value={name}
              onChange={(e) => {
                if (!base) capture()
                rename(e.target.value)
                pick(values)
                mark(true)
              }}
            />
          </label>
        )}
        <Picker
          key={id}
          title={id ? tr("Membres") : tr("Créateurs")}
          items={users}
          value={values}
          change={(x) => {
            if (!base) capture()
            pick(x)
            mark(true)
          }}
        />
        {changed && (
          <div className="tp-stack">
            <strong>{tr("Modifications sur le serveur")}</strong>
            {!!added.length && <p>{tr("Ajouts : ")}{describe(added)}</p>}
            {!!removed.length && <p>{tr("Retraits : ")}{describe(removed)}</p>}
            {group && base.name !== group.name && (
              <p>
                {tr("Nom : ")}{base.name} → {group.name}
              </p>
            )}
            <button
              type="button"
              onClick={() => {
                pick([
                  ...new Set([
                    ...values.filter((x) => !removed.includes(x)),
                    ...added,
                  ]),
                ])
                if (group && base.name !== group.name) rename(group.name)
                capture()
              }}
            >
              {tr("Intégrer les changements et vérifier")}
            </button>
          </div>
        )}
        <div className="tp-row">
          <button type="button" onClick={() => reset(id)}>
            {tr("Annuler")}
          </button>
          <button
            className="tp-main"
            disabled={!!changed || !ids || (!!id && !name.trim())}
            type="button"
            onClick={async () => {
              const result = await run(id ? "group" : "creators", {
                id: group?.id,
                name,
                members: values,
              })
              if (result) {
                reset(id ? (result.changed ?? id) : "")
                rename(name.trim())
              }
            }}
          >
            {tr("Enregistrer")}
          </button>
        </div>
      </div>
    )
  const field = (
    <input
      type="search"
      autoComplete="off"
      aria-label={tr("Filtrer {0}", packTabLabel(tab, tr.fr))}
      placeholder={tr("Filtrer…")}
      value={q}
      onChange={(e) => search(e.target.value)}
    />
  )
  if (tab === "Synchronisation")
    return (
      <>
        <div className="tp-row">
          {field}
          <button type="button" onClick={() => run("sync")}>
            {tr("Synchroniser tout le monde")}
          </button>
        </div>
        {data.packs
          .filter((p) => p.knowledge)
          .map((p) => (
            <div key={p.id}>
              {p.name} · <Knowledge p={p} />
            </div>
          ))}
        {data.users
          .filter((u) => matches(u.email, q))
          .map((u) => (
            <div className="tp-row" key={u.id}>
              <div className="tp-grow">
                {u.email}
                <p>
                  {syncLabel(u.sync, tr.fr)}{" "}
                  {u.sync?.time && new Date(u.sync.time).toLocaleString(tr.locale)}
                </p>
                {u.sync && (
                  <small>
                    {tr("Cible : ")}{revisions(u.sync.target, data.packs)}{tr(" · Appliquée :")}{" "}
                    {revisions(u.sync.applied, data.packs)}
                  </small>
                )}
                {u.sync?.error && (
                  <small className="tp-danger">{u.sync.error}</small>
                )}
              </div>
              <button
                type="button"
                aria-label={tr("Relancer la synchronisation de {0}", u.email)}
                onClick={() => run("sync", { userId: u.id })}
              >
                {tr("Relancer")}
              </button>
            </div>
          ))}
      </>
    )
  const logs = data.audit
    .map((x) => [
      new Date(x.at).toLocaleString(tr.locale),
      users.find((u) => u.id === x.actor)?.name ?? x.actor,
      x.origin,
      x.op,
      // What an update moved rides beside the pack it moved it in.
      `${data.packs.find((p) => p.id === x.id)?.name ?? x.id}${x.detail ? ` — ${x.detail}` : ""}`,
      x.id,
    ])
    .filter((row) => (!op || op === row[3]) && matches(row.join(" "), q))
  return (
    <>
      <div className="tp-row">
        {field}
        <select
          aria-label="Action"
          value={op}
          onChange={(e) => filter(e.target.value)}
        >
          <option value="">{tr("Toutes les actions")}</option>
          {[...new Set(data.audit.map((x) => x.op))].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        <button
          type="button"
          onClick={() =>
            download(
              "activite.csv",
              [["Date", "Auteur", "Origine", "Action", "Objet", "ID"], ...logs]
                .map((row) =>
                  row
                    .map(
                      (v) =>
                        `"${v.replace(/^[=+@-]/, "'$&").replaceAll('"', '""')}"`,
                    )
                    .join(","),
                )
                .join("\r\n"),
            )
          }
        >
          {tr("Exporter CSV (")}{logs.length})
        </button>
      </div>
      {!logs.length && <p>{tr("Aucune activité")}</p>}
      {logs.map(([date, user, origin, action, target], i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: read-only audit entries have no unique event ID
        <div className="tp-row" key={`${date}-${i}`}>
          <strong>{action}</strong>
          <div className="tp-grow">{target}</div>
          <small>
            {user} · {origin} · {date}
          </small>
        </div>
      ))}
    </>
  )
}
