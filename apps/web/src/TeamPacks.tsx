import { useEffect, useRef, useState } from "react"
import { api } from "./api"
import { useBackLayer } from "./back-nav"
import { useDirtyFlag } from "./dirty-form"
import { AddIcon, ExtensionIcon, MoreVertIcon, RefreshIcon } from "./icons"
import { PackEditor } from "./PackEditor"
import {
  type Data,
  download,
  matches,
  members,
  modes,
  type Pack,
  Picker,
  type Run,
  Tabs,
} from "./pack-ui"
import { useTeamMode } from "./team"
import "./team-packs.css"

const path = "/api/team-packs"
export function TeamPacks() {
  return useTeamMode().mode === "team" ? <Library /> : null
}
function Library() {
  const [data, set] = useState<Data>(),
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
    top = useRef<HTMLElement>(null)
  useDirtyFlag(dirty || !!name)
  useBackLayer(
    !!editor || creating,
    () => {
      if (leave()) navigate()
    },
    { name: "team-pack", suspend: busy },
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
    if (!notice) return
    const t = setTimeout(() => tell(""), 4000)
    return () => clearTimeout(t)
  }, [notice])
  function leave() {
    return (
      !(dirty || name) ||
      confirm("Abandonner les modifications non enregistrées ?")
    )
  }
  function navigate(next?: typeof editor) {
    open(next)
    mark(false)
    rename("")
    create(false)
    fail("")
    top.current?.scrollIntoView?.({ block: "start" })
  }
  const run: Run = async (op, fields = {}) => {
    if (busy) return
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
      tell(
        op === "sync"
          ? "Synchronisation demandée"
          : op === "publish" || op === "rollback"
            ? "Version publiée"
            : op
              ? "Modifications enregistrées"
              : "Liste actualisée",
      )
      return next
    } catch (e) {
      fail(String(e))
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
        : p.draft
      download("pack.json", JSON.stringify(body, null, 2))
    } catch (e) {
      fail(String(e))
    } finally {
      wait(false)
    }
  }
  async function importPack(f: File) {
    wait(true)
    try {
      const value = JSON.parse(await f.text())
      if (!value || typeof value !== "object") throw Error()
      if (
        confirm(
          `Importer « ${value.draft?.name ?? value.name ?? f.name} » comme nouveau brouillon ?`,
        )
      )
        await run(
          "import",
          value.format === "team-pack-v1"
            ? { draft: value.draft, snapshots: value.snapshots }
            : { draft: value },
        )
    } catch {
      fail("Fichier JSON invalide")
    } finally {
      wait(false)
    }
  }
  const current = data?.packs.find((p) => p.id === editor?.id)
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
            {data ? "Fermer" : "Réessayer"}
          </button>
        </div>
      ) : (
        <output aria-live="polite">
          {busy ? "Opération en cours…" : notice}
        </output>
      )}
      <fieldset disabled={busy} className="tp-stack">
        {current?.draft && data && editor ? (
          <PackEditor
            key={current.id}
            data={data}
            p={current}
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
              <div className="tp-grow">
                <h2>Packs d’équipe</h2>
                <p>Partagez des assistants, des plugins et des ressources.</p>
              </div>
              {data?.sync && <small>Sync · {data.sync.state}</small>}
              <button
                type="button"
                disabled={dirty || (!data && !error)}
                aria-label="Actualiser"
                title="Actualiser"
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
                    Importer
                  </button>
                  <button
                    type="button"
                    className="tp-main"
                    disabled={dirty || creating}
                    onClick={() => create(true)}
                  >
                    <AddIcon />
                    Créer un pack
                  </button>
                </>
              )}
            </header>
            {!data ? (
              !error && (
                <output
                  className="tp-skeleton"
                  aria-label="Chargement des packs"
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
                  Nom du pack
                  <input
                    required
                    maxLength={80}
                    value={name}
                    onChange={(e) => rename(e.target.value)}
                  />
                </label>
                <div className="tp-row">
                  <button type="button" onClick={() => navigate()}>
                    Annuler
                  </button>
                  <button
                    className="tp-main"
                    type="submit"
                    disabled={!name.trim()}
                  >
                    Créer le brouillon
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
                    key={tab}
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
                        className="tp-grow"
                        aria-label="Rechercher un pack"
                        placeholder="Rechercher un pack…"
                        value={q}
                        onChange={(e) => search(e.target.value)}
                      />
                      <select
                        aria-label="Statut"
                        value={status}
                        onChange={(e) => filter(e.target.value)}
                      >
                        <option value="">Tous les statuts</option>
                        {Object.entries(modes).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                        {manage && (
                          <>
                            <option value="draft">Brouillon</option>
                            <option value="trial">En test</option>
                          </>
                        )}
                        <option value="request">Demandes</option>
                      </select>
                      <select
                        aria-label="Trier"
                        value={sort}
                        onChange={(e) => order(e.target.value)}
                      >
                        <option value="az">Nom A–Z</option>
                        <option value="za">Nom Z–A</option>
                        <option value="version">Version ↓</option>
                      </select>
                      <small>
                        {rows.length} / {data.packs.length}
                      </small>
                    </div>
                    {!rows.length && (
                      <div className="tp-card">
                        <h3>
                          Aucun pack{" "}
                          {data.packs.length ? "correspondant" : "disponible"}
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
                            Voir tous les packs
                          </button>
                        ) : (
                          <p>
                            {data.canCreate
                              ? "Créez ou importez votre premier pack."
                              : "Demandez un accès à votre responsable."}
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
                              {p.revision ? `v${p.revision}` : "Brouillon"}
                            </span>
                            {p.active && <span className="tp-ok">Actif</span>}
                            {p.policy?.trial && (
                              <span className="tp-warn">En test</span>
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
                                    Exporter
                                  </button>
                                  {p.policy && (
                                    <button
                                      type="button"
                                      onClick={() => edit("Historique")}
                                    >
                                      Historique
                                    </button>
                                  )}
                                  {data.admin && (
                                    <button
                                      className="tp-danger"
                                      type="button"
                                      onClick={() =>
                                        confirm(
                                          `Supprimer définitivement « ${p.name} » et ses versions pour toute l’équipe ?`,
                                        ) && run("delete", { id: p.id })
                                      }
                                    >
                                      Supprimer
                                    </button>
                                  )}
                                </div>
                              </details>
                            )}
                          </div>
                          {p.description && <p>{p.description}</p>}
                          {items && (
                            <small>
                              {p.draft ? "Brouillon · " : ""}
                              {items.personas.length} assistants ·{" "}
                              {items.plugins.length} plugins ·{" "}
                              {Object.keys(items.resources).length} types de
                              ressources
                            </small>
                          )}
                          {p.items && (
                            <details>
                              <summary>Contenu publié</summary>
                              {[
                                ...p.items.personas,
                                ...p.items.plugins.map(
                                  (x) => `${x.id} (${x.scope})`,
                                ),
                                ...p.items.resources,
                              ].join(" · ") || "Vide"}
                            </details>
                          )}
                          <div className="tp-row">
                            <small className="tp-grow">
                              {modes[p.mode]}
                              {p.reach && ` · ${p.reach.direct} comptes ciblés`}
                            </small>
                            {!!p.policy?.requests.length && (
                              <button
                                type="button"
                                className="tp-warn"
                                onClick={() => edit("Accès")}
                              >
                                {p.policy.requests.length} demandes
                              </button>
                            )}
                            {p.offered && p.mode !== "required" && (
                              <button
                                type="button"
                                onClick={() =>
                                  run("choose", {
                                    id: p.id,
                                    enabled: !p.active,
                                  })
                                }
                              >
                                {p.active ? "Désactiver" : "Installer"}
                              </button>
                            )}
                            {!p.active && !p.offered && !p.draft && (
                              <button
                                type="button"
                                disabled={p.requested}
                                onClick={() => run("request", { id: p.id })}
                              >
                                {p.requested
                                  ? "Demande envoyée"
                                  : "Demander l’accès"}
                              </button>
                            )}
                            {p.draft && (
                              <button
                                className="tp-main"
                                type="button"
                                onClick={() => edit("Général")}
                              >
                                {p.policy ? "Gérer" : "Modifier"}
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
  const [q, search] = useState(""),
    [id, choose] = useState(""),
    [name, rename] = useState(""),
    [ids, pick] = useState<string[]>(),
    [op, filter] = useState("")
  const group = data.groups.find((g) => g.id === id),
    users = members(data),
    values = ids ?? (id ? (group?.members ?? []) : data.creators)
  function reset(key: string) {
    choose(key)
    rename(data.groups.find((x) => x.id === key)?.name ?? "")
    pick(undefined)
    mark(false)
  }
  if (tab === "Équipe")
    return (
      <div className="tp-card">
        <label>
          Groupes et créateurs
          <select
            value={id}
            onChange={(e) => {
              if (
                ids === undefined ||
                confirm("Abandonner les modifications ?")
              )
                reset(e.target.value)
            }}
          >
            <option value="">Créateurs de packs</option>
            <option value="new">+ Nouveau groupe</option>
            {data.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} ({g.members.length})
              </option>
            ))}
          </select>
        </label>
        {id && (
          <label>
            Nom du groupe
            <input
              maxLength={80}
              value={name}
              onChange={(e) => {
                rename(e.target.value)
                pick(values)
                mark(true)
              }}
            />
          </label>
        )}
        <Picker
          key={id}
          title={id ? "Membres" : "Créateurs"}
          items={users}
          value={values}
          change={(x) => {
            pick(x)
            mark(true)
          }}
        />
        <div className="tp-row">
          <button type="button" onClick={() => reset(id)}>
            Annuler
          </button>
          <button
            className="tp-main"
            disabled={!ids || (!!id && !name.trim())}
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
            Enregistrer
          </button>
        </div>
      </div>
    )
  const field = (
    <input
      type="search"
      aria-label={`Filtrer ${tab}`}
      placeholder="Filtrer…"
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
            Synchroniser tout le monde
          </button>
        </div>
        {data.users
          .filter((u) => matches(u.email, q))
          .map((u) => (
            <div className="tp-row" key={u.id}>
              <div className="tp-grow">
                {u.email}
                <p>
                  {u.sync?.state ?? "En attente"}{" "}
                  {u.sync?.time && new Date(u.sync.time).toLocaleString()}
                </p>
                {u.sync?.error && (
                  <small className="tp-danger">{u.sync.error}</small>
                )}
              </div>
              <button
                type="button"
                onClick={() => run("sync", { userId: u.id })}
              >
                Relancer
              </button>
            </div>
          ))}
      </>
    )
  const logs = data.audit
    .map((x) => [
      new Date(x.at).toLocaleString(),
      users.find((u) => u.id === x.actor)?.name ?? x.actor,
      x.origin,
      x.op,
      data.packs.find((p) => p.id === x.id)?.name ?? x.id,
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
          <option value="">Toutes les actions</option>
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
          Exporter CSV ({logs.length})
        </button>
      </div>
      {!logs.length && <p>Aucune activité</p>}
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
