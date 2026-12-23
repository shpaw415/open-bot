import { SelectedDestination } from "../dashboard-arrival"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import {
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "../AccessibleDialog"
import { api, ensureDesktopReady } from "../api"
import { patchSearch, searchParam, usePaneNav } from "../back-nav"
import type { EventStream } from "../hooks"
import {
  AddIcon,
  ContentCopyIcon,
  EditIcon,
  FolderIcon,
  RefreshIcon,
} from "../icons"
import { OPEN_PROJECT_EVENT, takePendingProject } from "../open-project"
import { configPath, PARAM_FILE, PARAM_PROJECT, workspacePath } from "../routes"
import { normalizeSearchText } from "../search"
import { Ide } from "./Ide"
import { groupProjects } from "./project-groups"
import type { ProjectInfo } from "./types"
import "./projects.css"

type Action =
  | { kind: "create" | "link" }
  | { kind: "rename" | "remove"; project: ProjectInfo }
const labels = {
  create: "Nouveau projet",
  link: "Lier un dossier",
  rename: "Renommer le projet",
  remove: "Retirer de la liste",
}
const categories = {
  all: "Tous",
  shared: "Partagés",
  general: "Généraux",
  plugins: "Extensions",
}
const collator = new Intl.Collator("fr", { numeric: true, sensitivity: "base" })
const date = new Intl.DateTimeFormat("fr", { dateStyle: "medium" })

// Mirror the control plane's projectName, slugifyName and resolveCustomProjectPath.
export function projectDraft(name: string, folder: string) {
  const path = folder
    .trim()
    .replace(/^~\//, "/home/agent/")
    .replace(/\/+$/g, "")
  const display = name.trim().replace(/\s+/g, " ")
  const effective = display || path.split("/").pop() || ""
  const slug = effective
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "")
  const invalid =
    folder.trim() &&
    (!path.startsWith("/home/agent/") ||
      path.length > 256 ||
      path.includes("\\") ||
      path.includes("\0") ||
      path
        .slice(12)
        .split("/")
        .some((part) => !part || part === "." || part === ".."))
  return {
    name: display,
    path,
    slug,
    error: invalid
      ? "Indiquez un dossier sous /home/agent, par exemple ~/workspace/site."
      : effective.length > 80
        ? "Choisissez un nom de 80 caractères maximum."
        : effective && !slug
          ? "Le nom doit contenir une lettre de A à Z ou un chiffre."
          : "",
  }
}

function ProjectDialog({
  action,
  projects,
  canCreateShared,
  close,
  commit,
}: {
  action: Action
  projects: ProjectInfo[]
  canCreateShared: boolean
  close: () => void
  commit: (project: ProjectInfo, action: Action) => void
}) {
  const target = "project" in action ? action.project : null
  const link = action.kind === "link"
  const remove = action.kind === "remove"
  const create = action.kind === "create"
  const [name, setName] = useState(target?.name ?? "")
  const [folder, setFolder] = useState("")
  const [shared, setShared] = useState(false)
  const [visibility, setVisibility] = useState<"restricted" | "company">(
    "restricted",
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const heading = useId()
  const draft = projectDraft(name, folder)
  const path =
    target?.path ??
    (link
      ? draft.path
      : draft.slug
        ? shared
          ? `/home/agent/workspace/shared/${draft.slug}`
          : `/home/agent/workspace/${draft.slug}`
        : "")
  const stale =
    target &&
    !projects.some(
      (p) =>
        p.id === target.id && p.name === target.name && p.path === target.path,
    )
  const problem = stale
    ? "Ce projet a changé. Fermez cette fenêtre et vérifiez la liste."
    : remove
      ? ""
      : draft.error ||
        (projects.some((p) => p.id !== target?.id && p.path === path)
          ? "Ce dossier est déjà lié."
          : !shared &&
              projects.some(
                (p) =>
                  !p.shared && p.id !== target?.id && p.name === draft.name,
              )
            ? "Ce nom est déjà utilisé."
            : "")
  const disabled =
    busy ||
    !!problem ||
    (!remove &&
      (!draft.slug || (link && !draft.path) || draft.name === target?.name))
  async function submit() {
    if (disabled) return
    setError("")
    setBusy(true)
    try {
      const endpoint = target
        ? `/api/projects/${encodeURIComponent(target.id)}`
        : "/api/projects"
      if (remove && target) {
        await api(endpoint, { method: "DELETE" })
        commit(target, action)
      } else {
        if (!target && !(create && shared)) await ensureDesktopReady()
        const { project } = await api<{ project: ProjectInfo }>(endpoint, {
          method: target ? "PATCH" : "POST",
          body: JSON.stringify({
            name: draft.name,
            ...(link ? { path: draft.path } : {}),
            ...(create && shared ? { shared: true, visibility } : {}),
          }),
        })
        commit(project, action)
      }
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Opération non confirmée. Vérifiez la liste avant de réessayer.",
      )
      setBusy(false)
    }
  }
  return (
    <AccessibleDialog
      open
      aria-labelledby={heading}
      suspendEscape={busy}
      onClose={() => !busy && close()}
    >
      <DialogTitle id={heading}>{labels[action.kind]}</DialogTitle>
      <DialogContent>
        <form
          className="project-fields"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          {link && (
            <label>
              Dossier existant sur le bureau Open-bot
              <input
                required
                disabled={busy}
                value={folder}
                autoComplete="off"
                placeholder="~/workspace/mon-site"
                onChange={(e) => {
                  setFolder(e.currentTarget.value)
                  setError("")
                }}
              />
            </label>
          )}
          {!remove && (
            <label>
              {link ? "Nom du projet (facultatif)" : "Nom du projet"}
              <input
                required={!link}
                disabled={busy}
                value={name}
                autoComplete="off"
                placeholder={
                  link
                    ? draft.path.split("/").pop() || "Nom du dossier"
                    : "Mon application"
                }
                onChange={(e) => {
                  setName(e.currentTarget.value)
                  setError("")
                }}
              />
            </label>
          )}
          {create && canCreateShared && (
            <>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={shared}
                  onChange={(e) => setShared(e.currentTarget.checked)}
                />
                Partager avec l’équipe (dossier synchronisé sur les bureaux)
              </label>
              {shared && (
                <label>
                  Accès par défaut
                  <select
                    disabled={busy}
                    value={visibility}
                    onChange={(e) =>
                      setVisibility(
                        e.currentTarget.value === "company"
                          ? "company"
                          : "restricted",
                      )
                    }
                  >
                    <option value="restricted">
                      Restreint aux membres du projet
                    </option>
                    <option value="company">
                      Lecture pour toute l’entreprise
                    </option>
                  </select>
                </label>
              )}
            </>
          )}
          {remove ? (
            <p>
              « {target?.name} » disparaîtra de la liste et des mentions
              @projects. Les fichiers restent dans ce dossier. Vous pourrez le
              lier à nouveau.
            </p>
          ) : (
            <p>
              {target
                ? "Seul le nom affiché change. Le dossier reste à son emplacement actuel."
                : link
                  ? "Le dossier doit déjà exister sous /home/agent. Sans nom, le projet reprend celui du dossier."
                  : shared
                    ? "Crée un volume partagé synchronisé automatiquement sur le bureau de chaque utilisateur ayant accès (gérez les membres dans Paramètres → Projets d’équipe)."
                    : "Open-bot crée ce dossier sur le bureau ou utilise son contenu s’il existe déjà."}
            </p>
          )}
          {!remove && (
            <button hidden type="submit" disabled={disabled}>
              Enregistrer
            </button>
          )}
          {path && <code>{path}</code>}
          {(problem || error) && (
            <Alert severity="error">{problem || error}</Alert>
          )}
        </form>
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={close}>
          Annuler
        </Button>
        <Button
          disabled={disabled}
          variant="contained"
          color={remove ? "error" : "primary"}
          onClick={() => void submit()}
        >
          {busy
            ? "En cours…"
            : remove
              ? labels.remove
              : target
                ? "Enregistrer"
                : link
                  ? "Lier et ouvrir"
                  : "Créer et ouvrir"}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

function ProjectDesktop({
  children,
  name,
  onBack,
}: {
  children: ReactNode
  name: string
  onBack: () => void
}) {
  const [attempt, retry] = useState(0)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    let current = true
    void ensureDesktopReady().then(
      () => current && setReady(true),
      (e) => {
        if (current) setError(e instanceof Error ? e.message : String(e))
      },
    )
    return () => {
      current = false
    }
  }, [attempt])
  if (ready) return children
  return (
    <div className="ob-scroll project-shelf" lang="fr">
      <h2>{name}</h2>
      {error ? (
        <>
          <p role="alert">Impossible de démarrer le bureau : {error}</p>
          <Button onClick={() => {
            setError("")
            retry((n) => n + 1)
          }}>Réessayer</Button>
        </>
      ) : (
        <output>Démarrage du bureau pour ouvrir le projet…</output>
      )}
      <Button onClick={onBack}>Retour aux projets</Button>
    </div>
  )
}

export function Projects({
  subscribe,
  threadBar,
  onThreadDock,
}: {
  subscribe?: EventStream["subscribe"]
  threadBar?: ReactNode
  onThreadDock?: (el: HTMLDivElement | null) => void
}) {
  const nav = usePaneNav()
  const { pushSearch, active, pathname } = nav
  const visible = pathname === workspacePath("projects")
  const id = visible ? searchParam(nav.search, PARAM_PROJECT) : ""
  const [projects, setProjects] = useState<ProjectInfo[] | null>(null)
  const [canCreateShared, setCanCreateShared] = useState(false)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState("")
  const [action, setAction] = useState<Action | null>(null)
  useEffect(() => {
    if (!visible || id) setAction(null)
  }, [visible, id])
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<keyof typeof categories>("all")
  const [sort, setSort] = useState("recent")
  const generation = useRef(0)
  const latest = useRef(nav)
  latest.current = nav
  const load = useCallback(async () => {
    const request = ++generation.current
    setLoading(true)
    try {
      const body = await api<{
        projects: ProjectInfo[]
        canCreateShared?: boolean
      }>("/api/projects")
      if (request !== generation.current) return
      if (!Array.isArray(body.projects)) throw new Error("Invalid project list")
      setProjects(body.projects)
      setCanCreateShared(Boolean(body.canCreateShared))
      setFailed(false)
    } catch {
      if (request === generation.current) setFailed(true)
    } finally {
      if (request === generation.current) setLoading(false)
    }
  }, [])
  useEffect(() => {
    if (!visible) return
    void load()
    const unsubscribe = subscribe?.((event) => {
      if (event.type === "projects.changed" || event.type === "team.changed") void load()
    })
    return () => {
      generation.current++
      unsubscribe?.()
    }
  }, [load, subscribe, visible])
  const open = useCallback(
    (projectId: string) =>
      pushSearch({ [PARAM_PROJECT]: projectId, [PARAM_FILE]: null }),
    [pushSearch],
  )
  useEffect(() => {
    if (!visible || !active) return
    function consume() {
      const pending = takePendingProject()
      if (pending) open(pending)
    }
    consume()
    window.addEventListener(OPEN_PROJECT_EVENT, consume)
    return () => window.removeEventListener(OPEN_PROJECT_EVENT, consume)
  }, [active, visible, open])

  // Keep an open editor alive if the registration disappears during a refresh.
  const selected = projects?.find((p) => p.id === id)
  const last = useRef<ProjectInfo | null>(null)
  useEffect(() => {
    if (selected) last.current = selected
    else if (last.current?.id !== id) last.current = null
  }, [id, selected])
  const editor = selected ?? (last.current?.id === id ? last.current : null)
  const deferred = useDeferredValue(query)
  const groups = useMemo(() => {
    const words = normalizeSearchText(deferred.trim()).split(/\s+/)
    const filtered = (projects ?? []).filter((p) => {
      const text = normalizeSearchText(
        `${p.name} ${p.path} ${p.path.replace(/^\/home\/agent\//, "~/")}`,
      )
      return words.every((w) => text.includes(w))
    })
    filtered.sort((a, b) =>
      sort === "name"
        ? collator.compare(a.name, b.name)
        : (a.createdAt - b.createdAt) * (sort === "recent" ? -1 : 1),
    )
    return groupProjects(filtered)
  }, [projects, sort, deferred])
  const count =
    groups.shared.length + groups.general.length + groups.plugins.length
  function commit(project: ProjectInfo, change: Action) {
    generation.current++
    setProjects((old) => {
      const rest = (old ?? []).filter((p) => p.id !== project.id)
      return change.kind === "remove" ? rest : [...rest, project]
    })
    setAction(null)
    void load()
    if (change.kind === "remove")
      setNotice(
        `« ${project.name} » retiré. Fichiers conservés dans ${project.path}.`,
      )
    else if (change.kind === "rename")
      setNotice(`Projet renommé : ${project.name}.`)
    else if (
      latest.current.pathname === workspacePath("projects") &&
      latest.current.search === nav.search
    )
      open(project.id)
  }
  async function copy(project: ProjectInfo) {
    try {
      await navigator.clipboard.writeText(project.path)
      setNotice(`Chemin de « ${project.name} » copié.`)
    } catch {
      setNotice(`Chemin à copier : ${project.path}`)
    }
  }
  function backToProjects() {
    void load()
    nav.backOr(
      workspacePath("projects") +
        patchSearch(nav.search, { [PARAM_PROJECT]: null, [PARAM_FILE]: null }),
    )
  }
  if (editor)
    return (
      <div style={{ height: "100%", minHeight: 0, position: "relative" }}>
        <ProjectDesktop key={editor.id} name={editor.name} onBack={backToProjects}>
          <Ide
            project={editor}
            subscribe={subscribe}
            threadBar={threadBar}
            onThreadDock={onThreadDock}
            onBack={backToProjects}
          />
        </ProjectDesktop>
      </div>
    )
  return (
    <div className="ob-scroll project-shelf" lang="fr">
      {visible && projects && !loading && !failed && <SelectedDestination page="projects" />}
      <div className="project-inner">
        <header>
          <h1>Projets</h1>
          {canCreateShared && (
            <button
              type="button"
              data-ob-ui-protected="true"
              onClick={() => pushSearch(
                { [PARAM_PROJECT]: null, [PARAM_FILE]: null },
                { pathname: configPath("team-projects") },
              )}
            >
              Gérer les projets d’équipe
            </button>
          )}
          <button type="button" onClick={() => setAction({ kind: "link" })}>
            Lier un dossier
          </button>
          <button
            type="button"
            className="project-primary"
            data-ob-tour="projects.add"
            onClick={() => setAction({ kind: "create" })}
          >
            <AddIcon /> Nouveau projet
          </button>
        </header>
        <p>
          Ouvrez un dossier dans l’éditeur ou tapez <code>@projects/</code> dans
          une conversation pour le joindre au contexte.
        </p>
        {notice && (
          <Alert severity="info" onClose={() => setNotice("")}>
            {notice}
          </Alert>
        )}
        {failed && (
          <Alert
            severity="error"
            action={
              <Button disabled={loading} onClick={load}>
                Réessayer
              </Button>
            }
          >
            Impossible de charger les projets.{" "}
            {projects ? "Dernière liste connue." : ""}
          </Alert>
        )}
        {id && projects && !failed && !loading && (
          <Alert
            severity="warning"
            onClose={() =>
              pushSearch(
                { [PARAM_PROJECT]: null, [PARAM_FILE]: null },
                { replace: true },
              )
            }
          >
            Ce projet ne figure plus dans la liste.
          </Alert>
        )}
        {!projects && !failed && (
          <>
            <output className="ob-sr-status">Chargement des projets</output>
            {[1, 2, 3].map((i) => (
              <div className="ob-skeleton project-placeholder" key={i} />
            ))}
          </>
        )}
        {projects?.length === 0 && (
          <div className="project-empty">
            <FolderIcon width={40} height={40} />
            <h2>Aucun projet</h2>Créez un espace de travail ou liez un dossier
            existant du bureau Open-bot.
          </div>
        )}
        {!!projects?.length && (
          <>
            <div className="project-tools">
              <input
                type="search"
                autoComplete="off"
                aria-label="Rechercher un projet"
                data-ob-tour="projects.search"
                placeholder="Nom ou chemin du dossier…"
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation()
                    setQuery("")
                  }
                }}
              />
              <select
                aria-label="Trier les projets"
                value={sort}
                onChange={(e) => setSort(e.currentTarget.value)}
              >
                <option value="recent">Plus récents</option>
                <option value="old">Plus anciens</option>
                <option value="name">Nom A–Z</option>
              </select>
              <button
                type="button"
                disabled={loading}
                aria-label="Actualiser les projets"
                onClick={load}
              >
                <RefreshIcon />
              </button>
            </div>
            <div className="project-tools">
              {(["all", "shared", "general", "plugins"] as const)
                .filter((key) => key !== "shared" || groups.shared.length > 0)
                .map((key) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={category === key}
                    onClick={() => setCategory(key)}
                  >
                    {categories[key]} ·{" "}
                    {key === "all" ? count : groups[key].length}
                  </button>
                ))}
            </div>
            {!(category === "all" ? count : groups[category].length) && (
              <div className="project-empty">
                Aucun résultat.{" "}
                <button
                  type="button"
                  onClick={() => {
                    setQuery("")
                    setCategory("all")
                  }}
                >
                  Effacer les filtres
                </button>
              </div>
            )}
            {(["shared", "general", "plugins"] as const).map(
              (key) =>
                (category === "all" || category === key) &&
                groups[key].length > 0 && (
                  <section key={key}>
                    <h2>
                      {categories[key]} <small>{groups[key].length}</small>
                    </h2>
                    {groups[key].map((p) => (
                      <article key={p.id}>
                        <button
                          type="button"
                          className="project-open"
                          aria-label={`Ouvrir ${p.name}`}
                          onClick={() => open(p.id)}
                        >
                          <span aria-hidden="true">
                            {p.name.slice(0, 2).toUpperCase()}
                          </span>
                          <span>
                            <strong>{p.name}</strong>
                            <code>{p.path}</code>
                          </span>
                        </button>
                        <small>
                          {p.shared
                            ? [
                                p.archived
                                  ? "Archivé · lecture seule"
                                  : p.readOnly
                                    ? "Lecture seule"
                                    : p.role === "admin"
                                      ? "Admin"
                                      : "Éditeur",
                                p.mountPending
                                  ? "Montage en attente (tour actif)"
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")
                            : `Créé le ${date.format(p.createdAt)}`}
                        </small>
                        <div className="project-actions">
                          <button
                            type="button"
                            title="Copier le chemin"
                            aria-label={`Copier le chemin de ${p.name}`}
                            onClick={() => void copy(p)}
                          >
                            <ContentCopyIcon />
                          </button>
                          {!p.shared && (
                            <>
                              <button
                                type="button"
                                title="Renommer"
                                aria-label={`Renommer ${p.name}`}
                                onClick={() =>
                                  setAction({ kind: "rename", project: p })
                                }
                              >
                                <EditIcon />
                              </button>
                              <button
                                type="button"
                                aria-label={`Retirer ${p.name} de la liste`}
                                onClick={() =>
                                  setAction({ kind: "remove", project: p })
                                }
                              >
                                Retirer
                              </button>
                            </>
                          )}
                        </div>
                      </article>
                    ))}
                  </section>
                ),
            )}
          </>
        )}
      </div>
      {action && visible && (
        <ProjectDialog
          action={action}
          projects={projects ?? []}
          canCreateShared={canCreateShared}
          close={() => setAction(null)}
          commit={commit}
        />
      )}
    </div>
  )
}
