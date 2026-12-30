import { useDashboardText } from "./dashboard-language"
import { type Ref, useEffect, useImperativeHandle, useState } from "react"
import { api } from "./api"
import { ArrowBackIcon } from "./icons"
import {
  compareVersions,
  type Data,
  type Draft,
  diff,
  download,
  Knowledge,
  members,
  modes as frenchModes,
  englishModes,
  movableTo,
  restricted as needsAdmin,
  type Pack,
  Picker,
  type PluginReleases,
  type Policy,
  packsPath,
  type ReleaseListing,
  type Run,
  Tabs,
} from "./pack-ui"

export function PackEditor({
  data,
  p,
  initial,
  run,
  close,
  mark,
  exportPack,
  backup,
}: {
  data: Data
  p: Pack & { draft: Draft }
  initial: string
  run: Run
  close: () => void
  mark: (b: boolean) => void
  exportPack: () => void
  backup?: Ref<() => void>
}) {
  const { tr } = useDashboardText()
  const modes = tr.fr ? frenchModes : englishModes
  const [tab, select] = useState(initial),
    [draft, set] = useState<Draft>(),
    [access, update] = useState<Policy & { mode: Pack["mode"] }>(),
    [trial, target] = useState(""),
    [json, raw] = useState<string>(),
    [schemaDrafts, setSchemaDrafts] = useState<Record<number, string>>({})
  const d = draft ?? p.draft,
    a = access ?? (p.policy && { ...p.policy, mode: p.mode }),
    users = members(data),
    history = p.history ?? [],
    live = p.live ?? p.revision,
    baseline = history[live - 1]?.content
  const modified = !!draft || json !== undefined,
    dirty = modified || !!access
  useEffect(() => mark(dirty), [dirty, mark])
  const edit = (patch: Partial<Draft>) => set({ ...d, ...patch })
  // What the marketplace offers the pack's marketplace pins — read for the
  // administrators who may move them when the contents are first shown, and
  // again on request. A pin is never moved while edits are unsaved: the move
  // is written to the saved draft and published from there.
  const [updates, setUpdates] = useState<Updates>()
  const updatable = data.admin && d.plugins.some((x) => !x.snapshot)
  async function check() {
    if (!updatable) return
    setUpdates({ state: "loading" })
    try {
      const listing = await api<ReleaseListing>(
        `${packsPath}?releases=${encodeURIComponent(p.id)}`,
        { cache: "no-store" },
      )
      setUpdates({ state: "ready", plugins: listing.plugins })
    } catch {
      setUpdates({ state: "failed" })
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once per editor when the contents are first shown, then only on request
  useEffect(() => {
    if (tab === "Contenu" && updatable && updates === undefined) void check()
  }, [tab, updatable, updates])
  const policy = (patch: Partial<Policy & { mode: Pack["mode"] }>) => {
    if (a) update({ ...a, ...patch })
  }
  const audience = p.reach
    ? !tr.fr ? `${p.reach.direct} targeted accounts · ${p.reach.active} assigned, including ${p.reach.inherited} indirectly` : `${p.reach.direct} comptes ciblés · ${p.reach.active} attribués dont ${p.reach.inherited} hors ciblage direct`
    : tr("Audience indisponible")
  const destination = trial
    ? tr("Test · {0} ({1} destinataires effectifs sur {2} éligibles)", data.groups.find((g) => g.id === trial)?.name, p.reach?.trials[trial] ?? 0, p.reach?.eligibleTrials?.[trial] ?? 0)
    : tr("Tous les destinataires")
  const packDatabases = Array.isArray(d.resources.databases)
    ? (d.resources.databases as PackDbDraft[])
    : []
  let invalid = ""
  if (json !== undefined)
    try {
      const value = JSON.parse(json)
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw Error()
    } catch {
      invalid = tr("Contenu : un objet JSON valide est requis.")
    }
  if (
    !invalid &&
    packDatabases.some((dbItem, idx) => {
      if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(dbItem.id ?? "")) return true
      if (dbItem.scope === "group" && !dbItem.groupId) return true
      const rawSchema = schemaDrafts[idx]
      if (rawSchema !== undefined) {
        try {
          const parsed = JSON.parse(rawSchema)
          if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.tables))
            return true
        } catch {
          return true
        }
      }
      return false
    })
  )
    invalid =
      tr("Contenu : vérifiez l’identifiant, le groupe et le schéma JSON de chaque base SQLite partagée.")
  if (!d.name.trim() || !Number.isSafeInteger(d.priority))
    invalid = tr("Général : nom et priorité entière requis.")
  if (d.personas.some((x) => !x.name.trim() || !x.instruction.trim()))
    invalid =
      tr("Contenu : complétez le nom et les instructions de chaque assistant.")
  if (
    d.plugins.some(
      (x) =>
        (x.scope === "group" && !x.groupId) ||
        Object.keys(x.settings ?? {}).some((k) => !k.trim()),
    )
  )
    invalid = tr("Contenu : précisez le groupe et les clés des paramètres.")
  const content =
    json !== undefined && !invalid ? { ...d, resources: JSON.parse(json) } : d
  useImperativeHandle(
    backup,
    () => () =>
      download(
        "modifications-locales.json",
        JSON.stringify(
          {
            format: "local-edits",
            draft: content,
            resourcesText: json,
            access,
            trial,
          },
          null,
          2,
        ),
      ),
    [content, json, access, trial],
  )
  const restricted = needsAdmin(content, data.admin)
  const next = history.length + 1
  async function save(publish: boolean) {
    if (invalid || (publish && (access || restricted))) return
    if (
      publish &&
      !confirm(
        tr("Publier « {0} » en v{1} ?\n{2} · {3}\n{4}\n{5}{6}", d.name, next, destination, modes[p.mode], audience, p.policy?.trial ? (tr.fr ? "Le test en cours sera remplacé.\n" : "This replaces the current test.\n") : "", diff(baseline, content, data.packs, tr.fr)),
      )
    )
      return
    if (
      await run(publish ? "publish" : "save", {
        id: p.id,
        draft: content,
        draftOnly: !publish,
        trial: publish ? trial || undefined : undefined,
      })
    ) {
      set(undefined)
      raw(undefined)
      if (publish) target("")
    }
  }
  // Moves a marketplace pin to another approved release and publishes it in
  // the same call: the revision reaches every recipient at their sync.
  async function move(x: Pin, version: string) {
    if (dirty || !version || version === x.version) return
    const newer = compareVersions(version, x.version) > 0
    if (
      !confirm(
        tr("{0} {1} · v{2} → v{3} et publier « {4} » en v{5} ?\n{6} · {7}\n{8}\n{9}Chaque destinataire reçoit cette version : les bureaux en activité tout de suite, les autres au prochain réveil.", newer ? tr("Mettre à jour") : tr.fr ? "Revenir à" : "Roll back to", x.id, x.version, version, d.name, next, destination, modes[p.mode], audience, p.policy?.trial ? (tr.fr ? "Le test en cours sera remplacé.\n" : "This replaces the current test.\n") : ""),
      )
    )
      return
    if (
      await run("update", {
        id: p.id,
        plugin: x.id,
        target: version,
        publish: true,
        trial: trial || undefined,
      })
    )
      target("")
  }
  function source(op: string, id: string, label: string) {
    if (
      !dirty &&
      confirm(
        `${label} ?${a?.auto ? tr(" Publication immédiate pour tous les destinataires. {0}", audience) : tr(" Le brouillon enregistré sera mis à jour.")}`,
      )
    )
      void run(op, { id: p.id, source: id })
  }
  return (
    <>
      <div className="tp-row">
        <button type="button" onClick={close}>
          <ArrowBackIcon />
          {tr("Retour à la liste des packs")}
        </button>
        <h2 tabIndex={-1} className="tp-grow">
          {d.name || tr("Sans nom")}
        </h2>
        {dirty && <span className="tp-warn">{tr("Non enregistré")}</span>}
        <button type="button" disabled={modified} onClick={exportPack}>
          {data.admin
            ? tr("Exporter l’archive portable")
            : tr("Exporter le brouillon sans instantanés")}
        </button>
      </div>
      <Knowledge p={p} />
      <Tabs
        items={[
          "Général",
          "Contenu",
          ...(a ? ["Accès", "Déploiement", "Historique"] : []),
        ]}
        value={tab}
        select={select}
      />
      {tab === "Général" && (
        <div className="tp-card">
          <label>
            {tr("Nom du pack")}
            <input
              required
              maxLength={80}
              autoComplete="off"
              value={d.name}
              onChange={(e) => edit({ name: e.target.value })}
            />
          </label>
          <label>
            {tr("Description")}
            <textarea
              rows={3}
              maxLength={1000}
              value={d.description}
              onChange={(e) => edit({ description: e.target.value })}
            />
          </label>
          <label>
            {tr("Priorité")}
            <input
              type="number"
              value={Number.isNaN(d.priority) ? "" : d.priority}
              onChange={(e) => edit({ priority: e.target.valueAsNumber })}
            />
          </label>
          {(
            [
              ["essential", tr("Pack essentiel")],
              ["allowCopies", tr("Autoriser les copies")],
              [
                "allowAdditions",
                tr("Autoriser les compétences et serveurs MCP supplémentaires"),
              ],
            ] as const
          ).map(([k, title]) => (
            <label key={k}>
              <input
                type="checkbox"
                checked={!!d[k]}
                onChange={(e) => edit({ [k]: e.target.checked })}
              />
              {title}
            </label>
          ))}
        </div>
      )}
      {tab === "Contenu" && (
        <>
          <div className="tp-row">
            <h3 className="tp-grow">{tr("Assistants · ")}{d.personas.length}</h3>
            <button
              type="button"
              onClick={() =>
                edit({
                  personas: [
                    ...d.personas,
                    { id: crypto.randomUUID(), name: "", instruction: "" },
                  ],
                })
              }
            >
              + Assistant
            </button>
          </div>
          {d.personas.map((x) => {
            const patch = (v: Partial<typeof x>) =>
              edit({
                personas: d.personas.map((y) => (y === x ? { ...x, ...v } : y)),
              })
            return (
              <div className="tp-card" key={x.id}>
                <label>
                  {tr("Nom de l’assistant")}
                  <input
                    value={x.name}
                    autoComplete="off"
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                </label>
                <label>
                  Instructions
                  <textarea
                    rows={4}
                    value={x.instruction}
                    onChange={(e) => patch({ instruction: e.target.value })}
                  />
                </label>
                <button
                  type="button"
                  className="tp-danger"
                  onClick={() =>
                    edit({ personas: d.personas.filter((y) => y !== x) })
                  }
                >
                  {tr("Retirer l’assistant")}
                </button>
              </div>
            )
          })}
          <h3>Plugins · {d.plugins.length}</h3>
          {d.plugins.map((x) => (
            <Plugin
              key={x.id}
              item={x}
              pins={d.plugins}
              data={data}
              change={(v) =>
                edit({
                  plugins: d.plugins.map((y) => (y === x ? { ...x, ...v } : y)),
                })
              }
              remove={() => edit({ plugins: d.plugins.filter((y) => y !== x) })}
              updates={
                data.admin && !x.snapshot
                  ? {
                      // A pin the last reading does not know (added since) is
                      // unread, not unreadable.
                      state:
                        updates?.state === "ready" &&
                        !updates.plugins.some((r) => r.id === x.id)
                          ? "idle"
                          : (updates?.state ?? "idle"),
                      release:
                        updates?.state === "ready"
                          ? updates.plugins.find((r) => r.id === x.id)
                          : undefined,
                      check,
                      update: (version) => move(x, version),
                      locked: dirty,
                    }
                  : undefined
              }
            />
          ))}
          <div className="tp-row">
            <h3 className="tp-grow">
              {tr("Bases SQLite partagées · ")}{packDatabases.length}
            </h3>
            <button
              type="button"
              disabled={json !== undefined}
              onClick={() => {
                const nextId = `shared-db-${packDatabases.length + 1}`
                const nextList: PackDbDraft[] = [
                  ...packDatabases,
                  {
                    id: nextId,
                    name: "Données partagées",
                    scope: "pack",
                    schema: {
                      tables: [
                        {
                          name: "records",
                          columns: [
                            { name: "id", type: "text", primaryKey: true },
                            { name: "payload", type: "text", notNull: true },
                            { name: "updated_at", type: "integer", notNull: true },
                          ],
                        },
                      ],
                    },
                  },
                ]
                edit({
                  resources: { ...d.resources, databases: nextList },
                })
              }}
            >
              {tr("+ Base SQLite partagée")}
            </button>
          </div>
          {packDatabases.map((dbItem, idx) => {
            const setDatabases = (nextList: PackDbDraft[]) => {
              const nextResources = { ...d.resources }
              if (nextList.length > 0) nextResources.databases = nextList
              else delete nextResources.databases
              edit({ resources: nextResources })
            }
            const patchDb = (patch: Partial<PackDbDraft>) =>
              setDatabases(
                packDatabases.map((item, i) =>
                  i === idx ? { ...item, ...patch } : item,
                ),
              )
            const schemaText =
              schemaDrafts[idx] ?? JSON.stringify(dbItem.schema, null, 2)
            return (
              <div className="tp-card" key={`${dbItem.id}-${idx}`}>
                <label>
                  {tr("Identifiant (a-z, 0-9, tirets)")}
                  <input
                    value={dbItem.id}
                    autoComplete="off"
                    onChange={(e) => patchDb({ id: e.target.value.trim() })}
                  />
                </label>
                <label>
                  {tr("Nom")}
                  <input
                    value={dbItem.name ?? ""}
                    autoComplete="off"
                    onChange={(e) =>
                      patchDb({ name: e.target.value || undefined })
                    }
                  />
                </label>
                <label>
                  {tr("Portée de partage")}
                  <select
                    value={dbItem.scope ?? "pack"}
                    onChange={(e) =>
                      patchDb({
                        scope: e.target.value as PackDbDraft["scope"],
                        groupId:
                          e.target.value === "group"
                            ? dbItem.groupId
                            : undefined,
                      })
                    }
                  >
                    <option value="pack">Pack</option>
                    <option value="group">{tr("Groupe")}</option>
                    <option value="organization">{tr("Organisation")}</option>
                  </select>
                </label>
                {dbItem.scope === "group" && (
                  <label>
                    {tr("Groupe")}
                    <select
                      value={dbItem.groupId ?? ""}
                      onChange={(e) => patchDb({ groupId: e.target.value })}
                    >
                      <option value="">{tr("Choisir…")}</option>
                      {data.groups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label>
                  {tr("Plugins autorisés (vide = tous les plugins du pack, séparés par virgules)")}
                  <input
                    value={(dbItem.plugins ?? []).join(", ")}
                    autoComplete="off"
                    placeholder="plugin-a, plugin-b"
                    onChange={(e) => {
                      const list = e.target.value
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean)
                      patchDb({ plugins: list.length ? list : undefined })
                    }}
                  />
                </label>
                <label>
                  {tr("Schéma SQLite (JSON)")}
                  <textarea
                    rows={6}
                    value={schemaText}
                    onChange={(e) => {
                      const nextText = e.target.value
                      setSchemaDrafts((prev) => ({ ...prev, [idx]: nextText }))
                      try {
                        const parsed = JSON.parse(nextText)
                        if (
                          parsed &&
                          typeof parsed === "object" &&
                          Array.isArray(parsed.tables)
                        ) {
                          patchDb({ schema: parsed })
                        }
                      } catch {
                        // validation message shown above until valid JSON
                      }
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="tp-danger"
                  onClick={() => {
                    setSchemaDrafts({})
                    setDatabases(packDatabases.filter((_, i) => i !== idx))
                  }}
                >
                  {tr("Retirer la base partagée")}
                </button>
              </div>
            )
          })}
          {data.sources && (
            <div className="tp-card">
              <h3>{tr("Ajouter depuis mon bureau")}</h3>
              {dirty && (
                <small>
                  {tr("Enregistrez vos modifications avant de transférer un élément.")}
                </small>
              )}
              <div className="tp-row">
                {data.sources.personas.map((x) => (
                  <button
                    key={x.id}
                    type="button"
                    disabled={dirty}
                    onClick={() =>
                      source("transfer", x.id, `Transférer ${x.name}`)
                    }
                  >
                    {tr("Transférer ")}{x.name}
                  </button>
                ))}
                {data.sources.plugins.map((id) => (
                  <button
                    key={id}
                    type="button"
                    disabled={dirty}
                    onClick={() =>
                      source("snapshot", id, `Ajouter ou remplacer ${id}`)
                    }
                  >
                    {tr("Ajouter ")}{id}
                  </button>
                ))}
              </div>
            </div>
          )}
          <Picker
            title={tr("Dépendances")}
            items={data.packs.filter((x) => x.id !== p.id)}
            value={d.dependencies}
            change={(dependencies) => edit({ dependencies })}
          />
          <div className="tp-card">
            <h3>{tr("Ressources · sans secrets")}</h3>
            {json === undefined ? (
              <>
                <label>
                  {tr("Instructions communes (AGENTS.md)")}
                  <textarea
                    value={String(d.resources.agentsMd ?? "")}
                    onChange={(e) =>
                      edit({
                        resources: {
                          ...d.resources,
                          agentsMd: e.target.value || undefined,
                        },
                      })
                    }
                  />
                </label>
                {(["model", "ttsVoice", "voiceLanguage"] as const).map(
                  (key, i) => {
                    const defaults = (d.resources.defaults ?? {}) as Record<
                      string,
                      string
                    >
                    return (
                      <label key={key}>
                        {
                          [
                            tr("Modèle (fournisseur/modèle)"),
                            tr("Voix"),
                            tr("Langue vocale"),
                          ][i]
                        }
                        <input
                          value={defaults[key] ?? ""}
                          autoComplete="off"
                          onChange={(e) => {
                            const values = {
                              ...defaults,
                              [key]: e.target.value,
                            }
                            if (!values[key]) delete values[key]
                            edit({
                              resources: {
                                ...d.resources,
                                defaults: Object.keys(values).length
                                  ? values
                                  : undefined,
                              },
                            })
                          }}
                        />
                      </label>
                    )
                  },
                )}
                <button
                  type="button"
                  onClick={() => raw(JSON.stringify(d.resources, null, 2))}
                >
                  {tr("Toutes les ressources · JSON avancé")}
                </button>
              </>
            ) : (
              <>
                <label>
                  {tr("Ressources JSON")}
                  <textarea
                    rows={12}
                    value={json}
                    onChange={(e) => raw(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  disabled={!!invalid}
                  onClick={() => {
                    set(content)
                    raw(undefined)
                  }}
                >
                  {tr("Revenir aux champs")}
                </button>
              </>
            )}
          </div>
        </>
      )}
      {tab === "Accès" && a && (
        <>
          <p>{audience}</p>
          {!!a.requests.length && (
            <div className="tp-card">
              <h3>{tr("Demandes en attente")}</h3>
              {a.requests.map((id) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={a.targets.includes(`user:${id}`)}
                    onChange={(e) =>
                      policy({
                        targets: e.target.checked
                          ? [...a.targets, `user:${id}`]
                          : a.targets.filter((x) => x !== `user:${id}`),
                      })
                    }
                  />
                  {users.find((u) => u.id === id)?.name ?? id}
                </label>
              ))}
            </div>
          )}
          <Picker
            title={tr("Destinataires")}
            items={[
              { id: "*", name: tr.fr ? "Tout le monde" : "Everyone" },
              ...users.map((x) => ({ ...x, id: `user:${x.id}` })),
              ...data.groups.map((x) => ({
                id: `group:${x.id}`,
                name: `Groupe · ${x.name}`,
              })),
              ...data.projects.map((x) => ({
                id: `project:${x.id}`,
                name: `Projet · ${x.name}`,
              })),
            ]}
            value={a.targets}
            change={(targets) => policy({ targets })}
          />
          {data.admin && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={a.discoverable}
                  onChange={(e) => policy({ discoverable: e.target.checked })}
                />
                {tr("Autoriser les demandes")}
              </label>
              {(["editors", "managers", "inherit"] as const).map((k, i) => (
                <Picker
                  key={k}
                  title={
                    [
                      tr("Éditeurs"),
                      tr("Responsables"),
                      tr("Autoriser l’accès hérité aux dépendances enregistrées"),
                    ][i] ?? k
                  }
                  items={
                    k === "inherit"
                      ? data.packs.filter((x) =>
                          p.draft?.dependencies.includes(x.id),
                        )
                      : users
                  }
                  value={a[k]}
                  change={(v) => policy({ [k]: v })}
                />
              ))}
            </>
          )}
        </>
      )}
      {tab === "Déploiement" && a && (
        <div className="tp-card">
          <p>{audience}</p>
          <label>
            Installation
            <select
              value={a.mode}
              onChange={(e) => policy({ mode: e.target.value as Pack["mode"] })}
            >
              {Object.entries(modes).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          {data.admin && (
            <label>
              <input
                type="checkbox"
                checked={a.auto}
                onChange={(e) => policy({ auto: e.target.checked })}
              />
              {tr("Publier automatiquement les transferts et ajouts depuis le bureau et les enregistrements standard des responsables via l’API. « Enregistrer le brouillon » ne publie jamais.")}
            </label>
          )}
          {data.admin && (
            <label>
              {tr("Déploiement")}
              <select value={trial} onChange={(e) => target(e.target.value)}>
                <option value="">{tr("Tous les destinataires")}</option>
                {data.groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    Test · {g.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {a.trial && (
            <p>
              Test v{history.length} ·{" "}
              {data.groups.find((g) => g.id === a.trial)?.name}
            </p>
          )}
          {a.trial && data.admin && (
            <button
              type="button"
              disabled={dirty}
              onClick={() =>
                confirm(
                  tr("Généraliser le test v{0} à tous les destinataires ? {1}", history.length, audience),
                ) && run("promote", { id: p.id })
              }
            >
              {tr("Généraliser le test")}
            </button>
          )}
          <h3>{tr("Changements depuis ")}{live ? `v${live}` : tr("la création")}</h3>
          <p>{diff(baseline, content, data.packs, tr.fr)}</p>
          <small>{destination}</small>
        </div>
      )}
      {tab === "Historique" && (
        <>
          {!history.length && <p>{tr("Aucune version publiée.")}</p>}
          {history
            .map((r, i) => (
              <div className="tp-card" key={r.at}>
                <strong>
                  v{i + 1} {live === i + 1 ? tr("· En production") : ""}
                </strong>
                <small>
                  {new Date(r.at).toLocaleString(tr.locale)} ·{" "}
                  {users.find((u) => u.id === r.actor)?.name ?? r.actor}
                </small>
                <p>
                  {tr("Comparaison avec le brouillon :")}
                  {`\n${diff(r.content, content, data.packs, tr.fr)}`}
                </p>
                <div className="tp-row">
                  <button
                    type="button"
                    disabled={dirty}
                    onClick={() => {
                      set(r.content)
                      select("Général")
                    }}
                  >
                    {tr("Charger comme brouillon")}
                  </button>
                  {needsAdmin(r.content, data.admin) ? (
                    <small>{tr("Restauration réservée aux administrateurs.")}</small>
                  ) : (
                    <button
                      type="button"
                      disabled={dirty}
                      onClick={() =>
                        confirm(
                          tr("Remplacer le brouillon et publier immédiatement v{0} en v{1} pour tous les destinataires ?\n{2}\nLes accès actuels sont conservés. Tout test en cours prendra fin.", i + 1, next, audience),
                        ) && run("rollback", { id: p.id, revision: i + 1 })
                      }
                    >
                      {tr("Restaurer et publier")}
                    </button>
                  )}
                </div>
              </div>
            ))
            .reverse()}
        </>
      )}
      <footer className="tp-row">
        {invalid && <small role="alert">{invalid}</small>}
        {dirty && (
          <button
            type="button"
            onClick={() => {
              if (
                confirm(tr("Annuler les modifications du contenu et des accès ?"))
              ) {
                set(undefined)
                raw(undefined)
                update(undefined)
              }
            }}
          >
            {tr("Annuler")}
          </button>
        )}
        {access && (
          <button
            type="button"
            className="tp-main"
            onClick={async () => {
              if (
                confirm(
                  tr("Appliquer immédiatement les accès et les règles de déploiement ?"),
                ) &&
                (await run("assign", { ...access, id: p.id }))
              )
                update(undefined)
            }}
          >
            {tr("Appliquer les accès")}
          </button>
        )}
        {modified && (
          <button
            type="button"
            disabled={!modified || !!invalid}
            onClick={() => save(false)}
          >
            {tr("Enregistrer sans publier")}
          </button>
        )}
        {a && (
          <>
            {restricted && (
              <small>
                {tr("Publication réservée aux administrateurs pour ce contenu.")}
              </small>
            )}
            <button
              type="button"
              className="tp-main"
              disabled={restricted || !!invalid || !!access}
              onClick={() => save(true)}
            >
              {trial
                ? tr("Publier le test")
                : modified
                  ? tr("Enregistrer et publier")
                  : tr("Publier")}
            </button>
          </>
        )}
      </footer>
    </>
  )
}

type PackDbDraft = {
  id: string
  name?: string
  description?: string
  scope?: "pack" | "group" | "organization"
  groupId?: string
  plugins?: string[]
  schema: { tables: unknown[] }
}

type Pin = Draft["plugins"][number]
// The marketplace's answer for the pack's pins, as an administrator reads it.
type Updates =
  | { state: "idle" | "loading" | "failed" }
  | { state: "ready"; plugins: PluginReleases[] }
// What one pin's card is told about moving it: where the reading stands, its
// own listing once read, how to read again, how to move it, and whether
// unsaved edits hold the move back.
type PluginUpdates = {
  state: Updates["state"]
  release?: PluginReleases
  check: () => void
  update: (version: string) => void
  locked: boolean
}
function Plugin({
  item: x,
  pins,
  data,
  change,
  remove,
  updates,
}: {
  item: Pin
  pins: Pin[]
  data: Data
  change: (v: Partial<Pin>) => void
  remove: () => void
  updates?: PluginUpdates
}) {
  const { tr } = useDashboardText()
  const entries = Object.entries(x.settings ?? {})
  function replace(i: number, key: string, rule: (typeof entries)[number][1]) {
    entries[i] = [key, rule]
    change({ settings: Object.fromEntries(entries) })
  }
  // The releases this pin may move to, newest first; the one chosen, the
  // newest until the administrator chooses another.
  const { state, release, check, update, locked } = updates ?? {}
  const choices = release ? movableTo(release, x.version) : []
  const [target, choose] = useState("")
  const goal = target || choices[0] || ""
  // What the listing says of this pin, and how it reads.
  const status: [string, string] | null = !updates
    ? null
    : state === "loading"
      ? [tr("Vérification des mises à jour…"), ""]
      : state === "idle"
        ? null
        : !release
          ? [
              tr("Impossible de lire les versions au marketplace. Réessayez."),
              "tp-warn",
            ]
          : release.error
            ? [
                tr("Impossible de lire les versions au marketplace : {0}", release.error),
                "tp-warn",
              ]
            : release.latest && release.latest !== x.version
              ? [tr("Mise à jour disponible · v{0}", release.latest), "tp-warn"]
              : release.latest
                ? [
                    tr("À jour · v{0} est la dernière version approuvée", x.version),
                    "tp-ok",
                  ]
                : [
                    tr("Aucune version de ce plugin n’est approuvée au marketplace"),
                    "tp-warn",
                  ]
  return (
    <div className="tp-card">
      <strong>
        {x.id} · {x.version}
      </strong>
      {data.admin && x.snapshot && (
        <small>
          {tr("Instantané local figé : pour une autre version, remplacez-le avec « Ajouter ")}{x.id}{tr(" » depuis votre bureau, plus bas.")}
        </small>
      )}
      {updates && (status || state === "idle") && (
        <div className="tp-row">
          {status && (
            <small className={`tp-grow${status[1] ? ` ${status[1]}` : ""}`}>
              {status[0]}
            </small>
          )}
          {state !== "loading" && (
            <button type="button" onClick={check}>
              {state === "idle" ? tr("Vérifier les mises à jour") : tr("Revérifier")}
            </button>
          )}
        </div>
      )}
      {updates && choices.length > 1 && (
        <div className="tp-row">
          <select
            aria-label={tr("Version cible de {0}", x.id)}
            value={goal}
            onChange={(e) => choose(e.target.value)}
          >
            {choices.map((v) => {
              const marks = [
                ...(v === release?.latest ? [tr("dernière")] : []),
                ...(v === x.version ? ["actuelle"] : []),
              ]
              return (
                <option key={v} value={v}>
                  {v}
                  {marks.length ? ` (${marks.join(", ")})` : ""}
                </option>
              )
            })}
          </select>
          <button
            type="button"
            className="tp-main"
            disabled={locked || !goal || goal === x.version}
            onClick={() => update?.(goal)}
          >
            {compareVersions(goal, x.version) < 0
              ? tr("Revenir à")
              : tr("Mettre à jour")}{" "}
            {tr("et publier")}
          </button>
        </div>
      )}
      {data.admin &&
        !x.snapshot &&
        pins.some((p) => p.id !== x.id && !p.snapshot) && (
          <details>
            <summary>
              {tr("Dérogations de compatibilité (")}
              {Object.keys(x.dependencyOverrides ?? {}).length})
            </summary>
            <small>
              {tr("Autoriser ")}{x.id} v{x.version}{tr(" à utiliser ces versions même si elles sont incompatibles. Cette extension pourrait cesser de fonctionner.")}
            </small>
            {pins
              .filter((p) => p.id !== x.id && !p.snapshot)
              .map((p) => (
                <label key={p.id}>
                  <input
                    type="checkbox"
                    checked={x.dependencyOverrides?.[p.id] === p.version}
                    onChange={(event) => {
                      const overrides = { ...x.dependencyOverrides }
                      if (event.target.checked) overrides[p.id] = p.version
                      else delete overrides[p.id]
                      change({
                        dependencyOverrides: Object.keys(overrides).length
                          ? overrides
                          : undefined,
                      })
                    }}
                  />
                  {p.id} v{p.version}
                </label>
              ))}
          </details>
        )}
      {updates && locked && choices.length > 1 && (
        <small>
          {tr("Enregistrez vos modifications avant de mettre à jour un plugin.")}
        </small>
      )}
      <label>
        {tr("Base de données")}
        <select
          value={x.scope ?? "personal"}
          onChange={(e) =>
            change({ scope: e.target.value, groupId: undefined })
          }
        >
          <option value="personal">{tr("Personnelle")}</option>
          <option value="group">{tr("Groupe")}</option>
          <option value="pack">Pack</option>
          <option value="organization">{tr("Organisation")}</option>
        </select>
      </label>
      {x.scope === "group" && (
        <label>
          {tr("Groupe")}
          <select
            value={x.groupId ?? ""}
            onChange={(e) => change({ groupId: e.target.value })}
          >
            <option value="">{tr("Choisir…")}</option>
            {data.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {entries.map(([key, r], i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: controlled fields must keep focus while the key changes
        <div className="tp-row" key={i}>
          <input
            aria-label={tr("Clé")}
            autoComplete="off"
            value={key}
            onChange={(e) => {
              if (!Object.hasOwn(x.settings ?? {}, e.target.value))
                replace(i, e.target.value, r)
            }}
          />
          <input
            aria-label={tr("Valeur")}
            autoComplete="off"
            value={r.value}
            onChange={(e) => replace(i, key, { ...r, value: e.target.value })}
          />
          <select
            aria-label={tr("Règle")}
            value={r.mode}
            onChange={(e) => replace(i, key, { ...r, mode: e.target.value })}
          >
            <option value="default">{tr("Par défaut")}</option>
            <option value="enforced">{tr("Imposé")}</option>
          </select>
          <button
            type="button"
            onClick={() =>
              change({
                settings: Object.fromEntries(
                  entries.filter(([k]) => k !== key),
                ),
              })
            }
          >
            {tr("Retirer")}
          </button>
        </div>
      ))}
      <div className="tp-row">
        <button
          type="button"
          disabled={Object.hasOwn(x.settings ?? {}, "")}
          onClick={() =>
            replace(entries.length, "", { mode: "default", value: "" })
          }
        >
          {tr("+ Paramètre non secret")}
        </button>
        <button type="button" className="tp-danger" onClick={remove}>
          {tr("Retirer le plugin")}
        </button>
      </div>
    </div>
  )
}
