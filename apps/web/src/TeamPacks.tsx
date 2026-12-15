import { useEffect, useState } from "react"
import { api } from "./api"
import { useTeamMode } from "./team"
import "./team-packs.css"

type Entry = { id: string; name: string }
type Sync = {
  state: string
  error?: string
  time: number
  target: string
  applied: string
}
type Draft = {
  essential?: boolean
  allowCopies?: boolean
  allowAdditions?: boolean
  priority: number
  name: string
  description: string
  personas: (Entry & { instruction: string })[]
  plugins: {
    id: string
    version: string
    scope?: string
    groupId?: string
    settings?: object
  }[]
  dependencies: string[]
  resources: object
}
type Row = Entry & {
  description: string
  mode: string
  revision: number
  active: boolean
  offered: boolean
  requested: boolean
  items?: {
    plugins: { id: string; scope: string }[]
    personas: string[]
    resources: string[]
  }
  draft?: Draft
  policy?: {
    targets: string[]
    managers: string[]
    editors: string[]
    inherit: string[]
    requests: string[]
    auto: boolean
    discoverable: boolean
    trial?: string
  }
  history?: { at: number; actor: string }[]
}
type Data = {
  version: number
  admin: boolean
  canCreate: boolean
  packs: Row[]
  users: { id: string; email: string; sync?: Sync }[]
  groups: (Entry & { members: string[] })[]
  projects: Entry[]
  sources?: { personas: Entry[]; plugins: string[] }
  audit: { actor: string; op: string; at: number; id: string; origin: string }[]
  sync?: Sync
  creators: string[]
}
const path = "/api/team-packs"
function download(name: string, body: string) {
  const a = document.createElement("a")
  a.href = URL.createObjectURL(new Blob([body]))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
export function TeamPacks() {
  const team = useTeamMode()
  const [data, set] = useState<Data>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [filter, search] = useState("")
  useEffect(() => {
    if (team.mode === "team")
      api<Data>(path)
        .then(set)
        .catch((e) => fail(e.message))
  }, [team.mode])
  if (team.mode !== "team") return null
  async function run(op?: string, fields: object = {}) {
    wait(true)
    fail("")
    try {
      set(
        await api<Data>(
          path,
          op
            ? {
                method: "POST",
                body: JSON.stringify({ ...fields, op, version: data?.version }),
              }
            : undefined,
        ),
      )
    } catch (e) {
      fail(String(e))
    } finally {
      wait(false)
    }
  }
  const users = data?.users.map((u) => ({ id: u.id, name: u.email })) ?? []
  function checks(name: string, items: Entry[], values: string[] = []) {
    return (
      <div className="tp-options">
        {items.map((i) => (
          <label key={i.id}>
            <input
              type="checkbox"
              name={name}
              value={i.id}
              defaultChecked={values.includes(i.id)}
            />{" "}
            {i.name}
          </label>
        ))}
      </div>
    )
  }
  function form(
    title: string,
    op: string,
    group?: Entry & { members: string[] },
  ) {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const f = new FormData(e.currentTarget)
          void run(op, {
            id: group?.id,
            name: f.get("name"),
            members: f.getAll("members"),
          })
        }}
      >
        <input
          name="name"
          required
          placeholder={title}
          aria-label={title}
          defaultValue={group?.name}
        />
        {op === "group" && checks("members", users, group?.members)}
        <button type="submit">{title}</button>
      </form>
    )
  }
  const logs =
    data?.audit.filter((x) =>
      JSON.stringify(x).toLowerCase().includes(filter.toLowerCase()),
    ) ?? []
  return (
    <section className="tp">
      <header>
        <strong>Packs d’équipe</strong>
        <small>{data?.sync?.state}</small>
        <button type="button" disabled={busy} onClick={() => run()}>
          Actualiser
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      {data && (
        <fieldset disabled={busy} key={data.version}>
          {data.admin && (
            <details>
              <summary>Groupes et créateurs · {data.groups.length}</summary>
              {data.groups.map((g) => (
                <details key={g.id}>
                  <summary>
                    {g.name} · {g.members.length}
                  </summary>
                  {form("Enregistrer", "group", g)}
                </details>
              ))}
              {form("Créer un groupe", "group")}
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  void run("creators", {
                    members: new FormData(e.currentTarget).getAll("creator"),
                  })
                }}
              >
                {checks("creator", users, data.creators)}
                <button type="submit">Enregistrer les créateurs</button>
              </form>
            </details>
          )}
          {data.canCreate && (
            <details>
              <summary>Créer ou importer un pack</summary>
              {form("Créer un pack", "create")}
              <label>
                Importer une définition JSON{" "}
                <input
                  type="file"
                  accept=".json"
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file)
                      void file
                        .text()
                        .then((text) =>
                          (() => {
                            const file = JSON.parse(text)
                            return run(
                              "import",
                              file.format === "team-pack-v1"
                                ? {
                                    draft: file.draft,
                                    snapshots: file.snapshots,
                                  }
                                : { draft: file },
                            )
                          })(),
                        )
                        .catch(() => fail("JSON invalide"))
                  }}
                />
              </label>
            </details>
          )}
          {!data.packs.length && <p>Aucun pack disponible pour ce compte.</p>}
          {data.packs.map((p) => {
            const d = p.draft,
              a = p.policy,
              id = p.id
            return (
              <details key={id}>
                <summary>
                  {p.name} · {p.revision ? `v${p.revision}` : "Brouillon"}{" "}
                  {p.active ? " · Actif" : ""}
                </summary>
                <p>{p.description}</p>
                {p.items && (
                  <p>
                    {[
                      ...p.items.personas,
                      ...p.items.plugins.map((x) => `${x.id} (${x.scope})`),
                      ...p.items.resources,
                    ].join(" · ")}
                  </p>
                )}
                {p.offered && p.mode !== "required" && (
                  <button
                    type="button"
                    onClick={() => run("choose", { id, enabled: !p.active })}
                  >
                    {p.active ? "Désactiver" : "Installer"}
                  </button>
                )}
                {!p.active && !p.offered && !d && (
                  <button
                    type="button"
                    disabled={p.requested}
                    onClick={() => run("request", { id })}
                  >
                    {p.requested ? "Demande envoyée" : "Demander l’accès"}
                  </button>
                )}
                {d && (
                  <>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        const f = new FormData(e.currentTarget)
                        try {
                          const draft = {
                            ...d,
                            name: f.get("name"),
                            description: f.get("description"),
                            priority: Number(f.get("priority")),
                            essential: f.has("essential"),
                            allowCopies: f.has("copies"),
                            allowAdditions: f.has("additions"),
                            dependencies: f.getAll("dep"),
                            resources: JSON.parse(String(f.get("resources"))),
                            personas: f.getAll("persona").flatMap((name, i) =>
                              name
                                ? [
                                    {
                                      ...d.personas[i],
                                      name,
                                      instruction: f.getAll("instruction")[i],
                                    },
                                  ]
                                : [],
                            ),
                            plugins: d.plugins.flatMap((x, i) => {
                              const scope = String(f.get(`scope${i}`))
                              return scope === "remove"
                                ? []
                                : [
                                    {
                                      ...x,
                                      settings: JSON.parse(
                                        String(f.get(`settings${i}`)),
                                      ),
                                      scope,
                                      groupId:
                                        scope === "group"
                                          ? f.get(`group${i}`)
                                          : undefined,
                                    },
                                  ]
                            }),
                          }
                          void run("save", { id, draft })
                        } catch {
                          fail("JSON invalide")
                        }
                      }}
                    >
                      <label>
                        Nom
                        <input name="name" defaultValue={d.name} required />
                      </label>
                      <label>
                        Description
                        <input
                          name="description"
                          defaultValue={d.description}
                        />
                      </label>
                      <label>
                        Priorité
                        <input
                          type="number"
                          name="priority"
                          defaultValue={d.priority}
                        />
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          name="copies"
                          defaultChecked={d.allowCopies}
                        />{" "}
                        Autoriser les copies personnelles
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          name="additions"
                          defaultChecked={d.allowAdditions}
                        />{" "}
                        Autoriser les compétences et serveurs MCP
                        supplémentaires
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          name="essential"
                          defaultChecked={d.essential}
                        />{" "}
                        Attendre ce pack avant d’ouvrir le bureau
                      </label>
                      <h4>Assistants · vider le nom pour retirer</h4>
                      {[
                        ...d.personas,
                        { id: "new", name: "", instruction: "" },
                      ].map((x) => (
                        <div key={x.id}>
                          <input
                            aria-label="Assistant"
                            name="persona"
                            defaultValue={x.name}
                            placeholder="Nouvel assistant"
                          />
                          <textarea
                            aria-label="Instructions"
                            name="instruction"
                            defaultValue={x.instruction}
                            placeholder="Instructions"
                          />
                        </div>
                      ))}
                      {d.plugins.map((x, i) => (
                        <div key={x.id}>
                          <label>
                            {x.id} · {x.version} — Base de données{" "}
                            <select
                              name={`scope${i}`}
                              defaultValue={x.scope ?? "personal"}
                            >
                              {[
                                "personal",
                                "group",
                                "pack",
                                "organization",
                                "remove",
                              ].map((s) => (
                                <option key={s}>{s}</option>
                              ))}
                            </select>
                          </label>
                          <select
                            aria-label="Groupe de données"
                            name={`group${i}`}
                            defaultValue={x.groupId}
                          >
                            <option value="">Groupe…</option>
                            {data.groups.map((g) => (
                              <option key={g.id} value={g.id}>
                                {g.name}
                              </option>
                            ))}
                          </select>
                          <label>
                            Paramètres non secrets · JSON (default / enforced)
                            <textarea
                              name={`settings${i}`}
                              defaultValue={JSON.stringify(
                                x.settings ?? {},
                                null,
                                2,
                              )}
                              placeholder='{"city":{"mode":"default","value":"Paris"}}'
                            />
                          </label>
                        </div>
                      ))}
                      <details>
                        <summary>Dépendances et ressources</summary>
                        {checks(
                          "dep",
                          data.packs.filter((x) => x.id !== id),
                          d.dependencies,
                        )}
                        <label>
                          Ressources JSON · sans secrets
                          <textarea
                            name="resources"
                            rows={7}
                            defaultValue={JSON.stringify(d.resources, null, 2)}
                          />
                        </label>
                      </details>
                      <button type="submit">
                        {a?.auto
                          ? "Enregistrer et publier"
                          : "Enregistrer le brouillon"}
                      </button>
                    </form>
                    {data.sources && (
                      <details>
                        <summary>Ajouter depuis mon bureau</summary>
                        {data.sources.personas.map((x) => (
                          <button
                            type="button"
                            key={x.id}
                            onClick={() =>
                              run("transfer", { id, source: x.id })
                            }
                          >
                            Transférer {x.name}
                          </button>
                        ))}
                        {data.sources.plugins.map((source) => (
                          <button
                            type="button"
                            key={source}
                            onClick={() => run("snapshot", { id, source })}
                          >
                            Ajouter {source}
                          </button>
                        ))}
                      </details>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        data.admin
                          ? api(path, {
                              method: "POST",
                              body: JSON.stringify({
                                op: "export",
                                version: data.version,
                                id,
                              }),
                            })
                              .then((x) =>
                                download(
                                  "pack.json",
                                  JSON.stringify(x, null, 2),
                                ),
                              )
                              .catch((e) => fail(String(e)))
                          : download("pack.json", JSON.stringify(d, null, 2))
                      }
                    >
                      Exporter la définition
                    </button>
                  </>
                )}
                {a && (
                  <>
                    <details>
                      <summary>
                        Accès · {a.targets.length} destinataires ·{" "}
                        {a.requests.length} demandes
                      </summary>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault()
                          const f = new FormData(e.currentTarget)
                          void run("assign", {
                            id,
                            targets: f.getAll("targets"),
                            mode: f.get("mode"),
                            discoverable: f.has("visible"),
                            auto: f.has("auto"),
                            editors: f.getAll("editors"),
                            managers: f.getAll("managers"),
                            inherit: f.getAll("inherit"),
                          })
                        }}
                      >
                        <select
                          name="mode"
                          aria-label="Installation"
                          defaultValue={p.mode}
                        >
                          <option value="required">Obligatoire</option>
                          <option value="recommended">Recommandé</option>
                          <option value="available">À la demande</option>
                        </select>
                        {checks(
                          "targets",
                          [
                            { id: "*", name: "Tout le monde" },
                            ...users.map((u) => ({
                              id: `user:${u.id}`,
                              name:
                                u.name +
                                (a.requests.includes(u.id) ? " · demande" : ""),
                            })),
                            ...data.groups.map((g) => ({
                              id: `group:${g.id}`,
                              name: `Groupe · ${g.name}`,
                            })),
                            ...data.projects.map((g) => ({
                              id: `project:${g.id}`,
                              name: `Projet · ${g.name}`,
                            })),
                          ],
                          a.targets,
                        )}
                        {data.admin && (
                          <>
                            <label>
                              <input
                                type="checkbox"
                                name="visible"
                                defaultChecked={a.discoverable}
                              />{" "}
                              Autoriser les demandes
                            </label>
                            <label>
                              <input
                                type="checkbox"
                                name="auto"
                                defaultChecked={a.auto}
                              />{" "}
                              Publication automatique
                            </label>
                            <h4>Éditeurs</h4>
                            {checks("editors", users, a.editors)}
                            <h4>Responsables</h4>
                            {checks("managers", users, a.managers)}
                            <h4>Autoriser l’accès hérité</h4>
                            {checks(
                              "inherit",
                              data.packs.filter((x) =>
                                d?.dependencies.includes(x.id),
                              ),
                              a.inherit,
                            )}
                          </>
                        )}
                        <button type="submit">Appliquer les accès</button>
                      </form>
                    </details>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        void run("publish", {
                          id,
                          trial:
                            new FormData(e.currentTarget).get("trial") ||
                            undefined,
                        })
                      }}
                    >
                      <select aria-label="Déploiement" name="trial">
                        <option value="">Tous les destinataires</option>
                        {data.admin &&
                          data.groups.map((g) => (
                            <option key={g.id} value={g.id}>
                              Test · {g.name}
                            </option>
                          ))}
                      </select>
                      <button type="submit">
                        Publier le brouillon enregistré
                      </button>
                    </form>
                    {a.trial && data.admin && (
                      <button
                        type="button"
                        onClick={() => run("promote", { id })}
                      >
                        Généraliser le test
                      </button>
                    )}
                    <details>
                      <summary>Historique</summary>
                      {p.history?.map((r, i) => (
                        <button
                          type="button"
                          key={r.at}
                          onClick={() =>
                            run("rollback", { id, revision: i + 1 })
                          }
                        >
                          Restaurer v{i + 1} · {new Date(r.at).toLocaleString()}
                        </button>
                      ))}
                      {data.admin && (
                        <button
                          type="button"
                          onClick={() =>
                            confirm(`Supprimer ${p.name} ?`) &&
                            run("delete", { id })
                          }
                        >
                          Supprimer le pack
                        </button>
                      )}
                    </details>
                  </>
                )}
              </details>
            )
          })}
          {data.admin && (
            <>
              <details>
                <summary>Synchronisation</summary>
                <button type="button" onClick={() => run("sync")}>
                  Tout synchroniser
                </button>
                {data.users.map((u) => (
                  <p key={u.id}>
                    {u.email} · {u.sync?.state ?? "—"} {u.sync?.error}{" "}
                    <button
                      type="button"
                      onClick={() => run("sync", { userId: u.id })}
                    >
                      Relancer
                    </button>
                  </p>
                ))}
              </details>
              <details>
                <summary>Activité</summary>
                <input
                  placeholder="Filtrer"
                  aria-label="Filtrer"
                  onChange={(e) => search(e.target.value)}
                />
                <button
                  type="button"
                  onClick={() =>
                    download(
                      "audit.csv",
                      [
                        "at,actor,origin,op,id",
                        ...logs.map((l) =>
                          [l.at, l.actor, l.origin, l.op, l.id].join(","),
                        ),
                      ].join("\n"),
                    )
                  }
                >
                  Exporter CSV
                </button>
                {logs.map((l) => (
                  <p key={l.at}>
                    {new Date(l.at).toLocaleString()} · {l.actor} · {l.origin} ·{" "}
                    {l.op} · {l.id}
                  </p>
                ))}
              </details>
            </>
          )}
        </fieldset>
      )}
    </section>
  )
}
