import { useDashboardText } from "../dashboard-language"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type AdminVikingProjectsBody,
  api,
  deleteAdminVikingProject,
  fetchAdminVikingProjects,
  type AdminVikingProject as Project,
  removeAdminVikingProjectMember,
  setAdminVikingProjectMember,
  updateAdminVikingProject,
  type VikingProjectRole,
} from "../api"
import { useEventStream } from "../hooks"
import {
  AddIcon,
  ChevronDownIcon,
  FolderIcon,
  GroupsIcon,
  LockIcon,
  RefreshIcon,
  SearchIcon,
} from "../icons"
import { normalizeSearchText } from "../search"
import {
  type Confirmation,
  type Employee,
  type Outcome,
  ProjectForms,
  type ProjectModal,
} from "./ProjectForms"
import "./team-projects.css"

export function TeamProjects({
  compact = false,
  busy: parentBusy,
  sharedActive = false,
  fr = false,
}: {
  compact?: boolean
  busy: boolean
  sharedActive?: boolean
  fr?: boolean
}) {
  const { tr } = useDashboardText()
  const [state, setState] = useState<AdminVikingProjectsBody | null>(null)
  const [users, setUsers] = useState<Employee[]>([])
  const [loadError, setLoadError] = useState("")
  const [expanded, setExpanded] = useState(!compact)
  const [open, setOpen] = useState("")
  const [query, setQuery] = useState("")
  const [status, setStatus] = useState<"all" | "active" | "archived">("all")
  const [dialog, setDialog] = useState<ProjectModal | null>(null)
  const [error, setError] = useState("")
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<Outcome | null>(null)
  const receipt = useRef<HTMLOutputElement>(null)
  // A write can reorder the list or move the project outside the current filter.
  useEffect(() => {
    if (notice) receipt.current?.focus()
  }, [notice])
  const busy = parentBusy || saving
  const request = useRef(0)
  const load = useCallback(async () => {
    const current = ++request.current
    try {
      const [projects, accounts] = await Promise.all([
        fetchAdminVikingProjects(),
        api<{ users: Employee[] }>("/api/admin/users"),
      ])
      if (current !== request.current) return
      setState(projects)
      setUsers((accounts.users ?? []).filter((u) => !u.disabled))
      setLoadError("")
    } catch (e) {
      if (current === request.current)
        setLoadError(
          e instanceof Error
            ? e.message
            : fr
              ? "Chargement impossible."
              : "Could not load projects.",
        )
    }
  }, [fr])

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh when Shared OpenViking changes
  useEffect(() => {
    void load()
  }, [load, sharedActive])
  const { subscribe } = useEventStream(true)
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "team.changed") void load()
      }),
    [subscribe, load],
  )

  const projects = state?.projects ?? []
  const active = projects.filter((p) => p.archivedAt === null).length
  const filter = normalizeSearchText(query.trim())
  const matches = projects.filter(
    (p) =>
      (status === "all" || (status === "active") === (p.archivedAt === null)) &&
      (!filter ||
        [p.name, p.slug, p.description, ...p.members.map((m) => m.email)].some(
          (v) => normalizeSearchText(v).includes(filter),
        )),
  )
  function clear() {
    setQuery("")
    setStatus("all")
  }
  function show(next: ProjectModal | null) {
    setError("")
    setDialog(next)
    setNotice(null)
  }
  async function submit(task: () => Promise<Outcome>) {
    if (busy) return
    setSaving(true)
    setError("")
    try {
      const result = await task()
      if (result.created) {
        clear()
        setExpanded(true)
        setOpen(result.created)
      }
      await load()
      setDialog(null)
      if (dialog?.kind === "import") setOpen("")
      setNotice(result)
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : fr
            ? "Échec de l’opération."
            : "Could not save changes.",
      )
    } finally {
      setSaving(false)
    }
  }
  const localNotice = expanded && matches.some((p) => p.id === open)
  const feedback = notice && (
    <output
      ref={receipt}
      tabIndex={-1}
      className={notice.warning ? "pj-warning" : "pj-notice"}
    >
      {notice.message}
    </output>
  )
  const title = fr ? "Projets d’équipe" : "Team projects"
  const refresh = fr ? "Actualiser les projets" : "Refresh projects"
  const filters = [
    ["all", fr ? "Tous" : "All", projects.length],
    ["active", fr ? "Actifs" : "Active", active],
    ["archived", fr ? "Archivés" : "Archived", projects.length - active],
  ] as const
  return (
    <section
      className={`team-projects${compact ? " pj-compact" : ""}`}
      lang={fr ? "fr" : "en"}
      aria-label={title}
      data-ob-ui-protected="true"
    >
      <header className="pj-row">
        <div className="pj-grow">
          {compact ? (
            <>
              <h2>{title}</h2>
              {state && (
                <small>
                  {active}{tr(" active · ")}{projects.length}{tr(" total")}
                </small>
              )}
            </>
          ) : (
            <p>
              {fr
                ? "Partagez des dossiers et gérez les accès de votre équipe."
                : "Share folders and manage your team’s access."}
            </p>
          )}
        </div>
        {compact && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? tr("Hide projects") : tr("Manage projects")}
          </button>
        )}
        {expanded && state?.active && (
          <button
            type="button"
            disabled={busy || !users.length}
            onClick={() => show({ kind: "import" })}
          >
            {fr ? "Importer des données" : "Import user data"}
          </button>
        )}
        <button
          type="button"
          className="pj-primary"
          disabled={busy}
          onClick={() => show({ kind: "edit" })}
        >
          <AddIcon />
          {fr ? "Nouveau projet" : "New team project"}
        </button>
      </header>
      {loadError && (
        <div role="alert" className="pj-row pj-error">
          {loadError}
          <button type="button" onClick={() => void load()}>
            {fr ? "Réessayer" : "Retry"}
          </button>
        </div>
      )}
      {!state && !loadError && (
        <output>{fr ? "Chargement des projets…" : "Loading projects…"}</output>
      )}
      {!localNotice && feedback}
      {expanded && state && (
        <>
          {!state.active && (
            <p className="pj-info">
              {fr
                ? "La mémoire OpenViking partagée est désactivée. Les dossiers se synchronisent quand même en mode équipe."
                : "Shared OpenViking is off. Folders still sync in Team mode."}
            </p>
          )}
          {!!projects.length && (
            <div className="pj-row pj-tools">
              <fieldset aria-label={fr ? "État du projet" : "Project status"}>
                {filters.map(([key, label, count]) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={status === key}
                    onClick={() => setStatus(key)}
                  >
                    {label} <span>{count}</span>
                  </button>
                ))}
              </fieldset>
              <label className="pj-search">
                <SearchIcon />
                <input
                  type="search"
                  autoComplete="off"
                  aria-label={fr ? "Rechercher un projet" : "Find a project"}
                  placeholder={
                    fr
                      ? "Nom, dossier, courriel"
                      : "Name, folder or member email"
                  }
                  value={query}
                  onChange={(e) => setQuery(e.currentTarget.value)}
                />
              </label>
              <button
                type="button"
                title={refresh}
                aria-label={refresh}
                disabled={busy}
                onClick={() => void load()}
              >
                <RefreshIcon />
              </button>
            </div>
          )}
          {filter && matches.length > 0 && (
            <output>
              {matches.length} / {projects.length} {fr ? "projets" : "projects"}
            </output>
          )}
          {!matches.length && (
            <div className="pj-empty" aria-live="polite">
              <FolderIcon />
              {projects.length ? (
                <>
                  <h3>
                    {fr ? "Aucun projet correspondant" : "No matching projects"}
                  </h3>
                  <button type="button" onClick={clear}>
                    {fr ? "Effacer les filtres" : "Clear filters"}
                  </button>
                </>
              ) : (
                <>
                  <h3>
                    {fr ? "Aucun projet d’équipe" : "No team projects yet."}
                  </h3>
                  <p>
                    {fr
                      ? "Créez un projet, puis ajoutez des membres et attribuez leurs rôles."
                      : "Create a project, then add members and choose their roles."}
                  </p>
                </>
              )}
            </div>
          )}
          {matches.map((project) => {
            const selected = open === project.id
            const company = project.visibility === "company"
            const archived = project.archivedAt !== null
            const manage = selected
              ? fr
                ? "Fermer"
                : "Close"
              : fr
                ? "Gérer"
                : "Manage"
            const count = project.members.length
            return (
              <article key={project.id} className={selected ? "pj-open" : ""}>
                <div className="pj-summary">
                  <div className="pj-identity">
                    <div className="pj-folder">
                      <FolderIcon />
                    </div>
                    <div>
                      <h3>{project.name}</h3>
                      {project.description && <p>{project.description}</p>}
                    </div>
                  </div>
                  <div className="pj-meta">
                    <span>
                      {count} {fr ? "membre" : "member"}
                      {count === 1 || (fr && !count) ? "" : "s"}
                    </span>
                    <span
                      className={company ? "pj-access pj-company" : "pj-access"}
                    >
                      {company ? <GroupsIcon /> : <LockIcon />}
                      {company
                        ? fr
                          ? "Toute l’entreprise"
                          : "Company-wide read"
                        : fr
                          ? "Restreint"
                          : "Restricted"}
                    </span>
                    {archived && (
                      <span className="pj-warning">
                        {fr ? "Archivé" : "Archived"}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    aria-label={`${manage} ${project.name}`}
                    aria-expanded={selected}
                    onClick={() => {
                      setOpen(selected ? "" : project.id)
                      setNotice(null)
                    }}
                  >
                    {manage}
                    <ChevronDownIcon />
                  </button>
                </div>
                {selected && localNotice && feedback}
                {selected && (
                  <ProjectDetails
                    project={project}
                    users={users}
                    fr={fr}
                    busy={busy}
                    active={state.active}
                    show={show}
                  />
                )}
              </article>
            )
          })}
        </>
      )}
      {dialog && (
        <ProjectForms
          modal={dialog}
          busy={busy}
          active={!!state?.active}
          fr={fr}
          projects={projects}
          users={users}
          close={() => show(null)}
          submit={submit}
          error={error}
        />
      )}
    </section>
  )
}

function ProjectDetails({
  project: p,
  users,
  fr,
  busy,
  active,
  show,
}: {
  project: Project
  users: Employee[]
  fr: boolean
  busy: boolean
  active: boolean
  show: (modal: ProjectModal) => void
}) {
  const [draftRoles, setDraftRoles] = useState<
    Record<string, VikingProjectRole>
  >({})
  const [userId, select] = useState("")
  const [role, choose] = useState<VikingProjectRole>("editor")
  const archived = p.archivedAt !== null
  const company = p.visibility === "company"
  const candidates = users.filter(
    (u) => !p.members.some((m) => m.userId === u.id),
  )
  const employee = candidates.find((u) => u.id === userId)
  const roles = {
    viewer: fr ? "Lecture" : "Viewer",
    editor: fr ? "Édition" : "Editor",
    admin: fr ? "Administration" : "Admin",
  }
  const options = Object.entries(roles).map(([id, label]) => (
    <option key={id} value={id}>
      {label}
    </option>
  ))
  const confirm = (confirmation: Confirmation) =>
    show({ kind: "confirm", confirmation })
  const access = company
    ? fr
      ? "Restreindre l’accès"
      : "Restrict access"
    : fr
      ? "Ouvrir la lecture à tous"
      : "Allow company-wide read"
  const archive = archived
    ? fr
      ? "Restaurer"
      : "Restore"
    : fr
      ? "Archiver"
      : "Archive"
  const remove = fr ? "Retirer" : "Remove"
  const grant = (
    person: Employee | Project["members"][number],
    next: VikingProjectRole,
  ) => {
    const existing = "userId" in person
    const id = existing ? person.userId : person.id
    // The dialog owns the pending role. Cancelling leaves the saved role visible.
    if (existing) {
      setDraftRoles((prev) => {
        const copy = { ...prev }
        delete copy[id]
        return copy
      })
    }
    confirm({
      title: fr
        ? `Attribuer le rôle « ${roles[next]} » à ${person.email} ?`
        : `Assign the ${roles[next]} role to ${person.email}?`,
      detail:
        (fr ? `Projet « ${p.name} ». ` : `Project “${p.name}”. `) +
        (next === "admin"
          ? fr
            ? "Ce rôle permet de modifier et de supprimer le contenu du projet."
            : "This role can edit and delete project content."
          : next === "editor"
            ? fr
              ? "Ce rôle permet de lire et de modifier les fichiers."
              : "This role can read and edit files."
            : fr
              ? "Ce rôle donne un accès en lecture seule."
              : "This role gives read-only access.") +
        (archived
          ? fr
            ? " Ce projet reste en lecture seule tant qu’il est archivé."
            : " This project stays read-only while archived."
          : ""),
      action: existing
        ? fr
          ? "Modifier le rôle"
          : "Change role"
        : fr
          ? "Ajouter"
          : "Add",
      run: async () => {
        await setAdminVikingProjectMember(p.id, id, next)
        if (!existing) {
          select("")
          choose("editor")
        }
        return {
          message: fr
            ? `Accès de ${person.email} mis à jour dans « ${p.name} ».`
            : `Updated access for ${person.email} in “${p.name}”.`,
        }
      },
    })
  }
  return (
    <div className="pj-details">
      {archived && (
        <p className="pj-warning">
          {fr
            ? "Projet archivé en lecture seule."
            : "Archived projects are read-only."}
        </p>
      )}
      <div className="pj-row">
        <div className="pj-grow">
          <h4>{fr ? "Accès au projet" : "Project access"}</h4>
          <p>
            {company
              ? fr
                ? "Toute l’entreprise peut lire les fichiers."
                : "Everyone in the company can read files."
              : fr
                ? "Accès réservé aux membres, aux bénéficiaires des packs et aux administrateurs de l’instance."
                : "Only members, team pack recipients with access and instance admins can open this project."}
          </p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            confirm({
              title: fr
                ? `${access} pour « ${p.name} » ?`
                : `${access} for “${p.name}”?`,
              detail: company
                ? fr
                  ? "Les personnes sans autre droit d’accès perdront la lecture du projet."
                  : "People without another grant will lose access."
                : fr
                  ? "Tous les employés pourront lire les fichiers et la mémoire de ce projet."
                  : "All employees will be able to read this project’s files and memory.",
              action: access,
              run: async () => {
                await updateAdminVikingProject(p.id, {
                  visibility: company ? "restricted" : "company",
                })
                return {
                  message: fr
                    ? `Accès à « ${p.name} » mis à jour.`
                    : `Updated access for “${p.name}”.`,
                }
              },
            })
          }
        >
          {access}
        </button>
      </div>
      <h4>
        {fr ? "Membres" : "Members"} ({p.members.length})
      </h4>
      {p.members.map((m) => {
        const next = draftRoles[m.userId] ?? m.role
        return (
          <div key={m.userId} className="pj-row pj-member">
            <span className="pj-grow">{m.email}</span>
            <select
              aria-label={(fr ? "Rôle de " : "Role for ") + m.email}
              disabled={busy}
              value={next}
              onChange={(e) => {
                const role = e.currentTarget.value as VikingProjectRole
                setDraftRoles((prev) => ({ ...prev, [m.userId]: role }))
              }}
            >
              {options}
            </select>
            {next !== m.role ? (
              <button
                type="button"
                disabled={busy}
                className="pj-primary"
                aria-label={
                  (fr ? "Appliquer le rôle à " : "Apply role to ") + m.email
                }
                onClick={() => grant(m, next)}
              >
                {fr ? "Appliquer" : "Apply"}
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                aria-label={`${remove} ${m.email}`}
                onClick={() =>
                  confirm({
                    title: fr
                      ? `Retirer ${m.email} de « ${p.name} » ?`
                      : `Remove ${m.email} from “${p.name}”?`,
                    detail: fr
                      ? "Les autres droits d’accès, par exemple ceux d’un pack ou de l’entreprise, restent en vigueur."
                      : "Other access through a pack, company sharing or instance administration remains in effect.",
                    action: remove,
                    danger: true,
                    run: async () => {
                      await removeAdminVikingProjectMember(p.id, m.userId)
                      return {
                        message: fr
                          ? `${m.email} retiré du projet « ${p.name} ».`
                          : `Removed ${m.email} from “${p.name}”.`,
                      }
                    },
                  })
                }
              >
                {remove}
              </button>
            )}
          </div>
        )
      })}
      {!!candidates.length && (
        <div className="pj-row pj-member">
          <select
            className="pj-grow"
            aria-label={fr ? "Nouveau membre" : "New member"}
            disabled={busy}
            value={employee?.id ?? ""}
            onChange={(e) => select(e.currentTarget.value)}
          >
            <option value="">
              {fr ? "Choisir un membre" : "Choose member"}
            </option>
            {candidates.map((u) => (
              <option key={u.id} value={u.id}>
                {u.email}
              </option>
            ))}
          </select>
          <select
            aria-label={fr ? "Rôle du nouveau membre" : "New member role"}
            value={role}
            disabled={busy}
            onChange={(e) => choose(e.currentTarget.value as VikingProjectRole)}
          >
            {options}
          </select>
          <button
            type="button"
            disabled={busy || !employee}
            onClick={() => employee && grant(employee, role)}
          >
            {fr ? "Ajouter" : "Add"}
          </button>
        </div>
      )}
      <details>
        <summary>{fr ? "Dossier et mémoire" : "Folder and memory"}</summary>
        <code>{p.desktopPath ?? `/home/agent/workspace/shared/${p.slug}`}</code>
        {active && <code>{p.uri}/</code>}
      </details>
      <footer className="pj-row">
        <button
          type="button"
          disabled={busy}
          onClick={() => show({ kind: "edit", project: p })}
        >
          {fr ? "Modifier le projet" : "Edit project"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            confirm({
              title: fr
                ? `${archive} « ${p.name} » ?`
                : `${archive} “${p.name}”?`,
              detail: archived
                ? fr
                  ? "Les droits d’écriture seront rétablis selon les rôles."
                  : "Write access will resume according to each role."
                : fr
                  ? "Le projet sera en lecture seule jusqu’à sa restauration."
                  : "The project will be read-only until restored.",
              action: archive,
              run: async () => {
                await updateAdminVikingProject(p.id, { archived: !archived })
                return {
                  message: fr
                    ? `Projet « ${p.name} » ${archived ? "restauré" : "archivé"}.`
                    : `${archived ? "Restored" : "Archived"} “${p.name}”.`,
                }
              },
            })
          }
        >
          {archive}
        </button>
        <button
          className="pj-error"
          type="button"
          disabled={busy}
          onClick={() =>
            confirm({
              title: fr ? `Supprimer « ${p.name} » ?` : `Delete “${p.name}”?`,
              detail:
                (fr
                  ? "Le dossier partagé, ses fichiers et les adhésions seront supprimés définitivement. "
                  : "This permanently deletes the shared folder, its files and all memberships. ") +
                (active
                  ? fr
                    ? "La suppression de la mémoire du projet sera demandée à OpenViking."
                    : "OpenViking will be asked to delete the project’s memory."
                  : fr
                    ? "OpenViking est désactivé. La mémoire existante ne sera pas supprimée."
                    : "Shared OpenViking is off. Any existing project memory will remain."),
              action: fr ? "Supprimer définitivement" : "Permanently delete",
              danger: true,
              run: async () => {
                const result = await deleteAdminVikingProject(p.id)
                const warning = active && !result.upstreamDeleted
                return {
                  warning,
                  message:
                    (fr
                      ? `Projet « ${p.name} » supprimé.`
                      : `Deleted “${p.name}”.`) +
                    (warning
                      ? fr
                        ? ` Échec de la suppression du compte OpenViking ${p.accountId}.`
                        : ` Could not delete OpenViking account ${p.accountId}.`
                      : ""),
                }
              },
            })
          }
        >
          {fr ? "Supprimer" : "Delete"}
        </button>
      </footer>
    </div>
  )
}
