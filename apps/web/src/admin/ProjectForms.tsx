import { type ReactNode, useId, useState } from "react"
import {
  PROJECT_DESCRIPTION_MAX,
  PROJECT_NAME_MAX,
  PROJECT_SLUG_PATTERN,
  RESERVED_PROJECT_SLUGS,
} from "../../../../packages/team-projects"
import AccessibleDialog from "../AccessibleDialog"
import {
  createAdminVikingProject,
  importAdminUserViking,
  type AdminVikingProject as Project,
  updateAdminVikingProject,
  type VikingProjectVisibility,
} from "../api"
import { slugifyName } from "../references"
import { normalizeSearchText } from "../search"

export type Employee = { id: string; email: string; disabled: boolean }
export type Outcome = { message: string; warning?: boolean; created?: string }
export type Confirmation = {
  title: string
  detail: string
  action: string
  danger?: boolean
  run: () => Promise<Outcome>
}
export type ProjectModal =
  | { kind: "edit"; project?: Project }
  | { kind: "import" }
  | { kind: "confirm"; confirmation: Confirmation }

type Props = {
  fr: boolean
  busy: boolean
  projects: Project[]
  users: Employee[]
  active: boolean
  close: () => void
  submit: (task: () => Promise<Outcome>) => void
  error: string
}

export function ProjectForms({
  modal,
  ...props
}: Props & { modal: ProjectModal }) {
  const { fr, busy, close, submit, error } = props
  const descriptionId = useId()
  function form(
    title: string,
    action: string,
    fields: ReactNode,
    run: () => Promise<Outcome>,
    invalid = false,
    danger = false,
  ) {
    return (
      <AccessibleDialog
        open
        uiProtected
        slotProps={{
          paper: {
            "aria-describedby":
              modal.kind === "confirm" ? descriptionId : undefined,
            lang: fr ? "fr" : "en",
            sx: { width: "min(460px, 92vw)", borderRadius: "16px" },
          },
        }}
        aria-label={title}
        suspendEscape={busy}
        onClose={() => {
          if (!busy) close()
        }}
      >
        <form
          className="project-form"
          lang={fr ? "fr" : "en"}
          onSubmit={(event) => {
            event.preventDefault()
            if (!busy && !invalid) submit(run)
          }}
        >
          <h2>{title}</h2>
          {fields}
          {error && (
            <p className="pj-error" role="alert">
              {error}
            </p>
          )}
          <footer>
            <button type="button" disabled={busy} onClick={close}>
              {fr ? "Annuler" : "Cancel"}
            </button>
            <button
              type="submit"
              className={danger ? "pj-destructive" : "pj-primary"}
              disabled={invalid || busy}
            >
              {busy ? (fr ? "En cours…" : "Saving…") : action}
            </button>
          </footer>
        </form>
      </AccessibleDialog>
    )
  }
  if (modal.kind === "confirm") {
    const { title, action, detail, run, danger } = modal.confirmation
    return form(
      title,
      action,
      <p id={descriptionId}>{detail}</p>,
      run,
      false,
      danger,
    )
  }
  if (modal.kind === "import") return <ImportForm {...props} form={form} />
  return <Editor {...props} form={form} project={modal.project} />
}

type FormProps = Props & {
  form: (
    title: string,
    action: string,
    fields: ReactNode,
    run: () => Promise<Outcome>,
    invalid: boolean,
  ) => ReactNode
}

function Editor({
  fr,
  busy,
  projects,
  active,
  form,
  project,
}: FormProps & { project?: Project }) {
  const [name, setName] = useState(project?.name ?? "")
  const [description, describe] = useState(project?.description ?? "")
  const [custom, setCustom] = useState<string | null>(null)
  const [visibility, setVisibility] =
    useState<VikingProjectVisibility>("restricted")
  const hint = useId()
  const slug =
    project?.slug ??
    custom ??
    (slugifyName(normalizeSearchText(name)) ?? "").slice(0, 63)
  const slugError =
    project || (!name && !slug)
      ? ""
      : !PROJECT_SLUG_PATTERN.test(slug)
        ? fr
          ? "Utilisez 1 à 63 caractères (a–z, 0–9, - ou _). Commencez par une lettre ou un chiffre."
          : "Use 1–63 characters (a–z, 0–9, - or _). Start with a letter or digit."
        : RESERVED_PROJECT_SLUGS.has(slug)
          ? fr
            ? "Ce nom de dossier est réservé."
            : "This folder name is reserved."
          : projects.some((p) => p.slug === slug)
            ? fr
              ? "Ce dossier appartient déjà à un projet."
              : "Another project already uses this folder."
            : ""
  const title = project
    ? fr
      ? "Modifier le projet"
      : "Edit project"
    : fr
      ? "Nouveau projet d’équipe"
      : "New team project"
  return form(
    title,
    project ? (fr ? "Enregistrer" : "Save") : fr ? "Créer le projet" : "Create",
    <>
      <label>
        {fr ? "Nom du projet" : "Project name"}
        <input
          autoComplete="off"
          required
          maxLength={PROJECT_NAME_MAX}
          placeholder="Acme API"
          value={name}
          disabled={busy}
          onChange={(e) => setName(e.currentTarget.value)}
        />
      </label>
      <label>
        {fr ? "Nom du dossier" : "Folder name"}
        <input
          required
          autoComplete="off"
          placeholder="acme-api"
          value={slug}
          aria-describedby={hint}
          aria-invalid={!!slugError}
          disabled={busy || !!project}
          onChange={(e) => setCustom(e.currentTarget.value.toLowerCase())}
        />
        <small
          id={hint}
          aria-live="polite"
          className={slugError ? "pj-error" : ""}
        >
          {slugError || <code>~/workspace/shared/{slug || "…"}</code>}
        </small>
      </label>
      <label>
        {fr ? "Description (facultative)" : "Description (optional)"}
        <textarea
          rows={2}
          maxLength={PROJECT_DESCRIPTION_MAX}
          value={description}
          disabled={busy}
          onChange={(e) => describe(e.currentTarget.value)}
        />
        <small>
          {description.length} / {PROJECT_DESCRIPTION_MAX}
        </small>
      </label>
      {!project && (
        <label>
          {fr ? "Accès par défaut" : "Default access"}
          <select
            value={visibility}
            disabled={busy}
            onChange={(e) =>
              setVisibility(
                e.currentTarget.value === "company" ? "company" : "restricted",
              )
            }
          >
            <option value="restricted">
              {fr ? "Restreint" : "Restricted"}
            </option>
            <option value="company">
              {fr ? "Lecture pour toute l’entreprise" : "Company-wide read"}
            </option>
          </select>
          <small>
            {visibility === "company"
              ? fr
                ? "Toute l’entreprise pourra lire les fichiers du projet."
                : "Everyone in the company will be able to read project files."
              : fr
                ? "Ajoutez les membres après la création du projet."
                : "Add members after creating the project."}
          </small>
        </label>
      )}
    </>,
    async () => {
      const values = { name: name.trim(), description: description.trim() }
      if (project) {
        await updateAdminVikingProject(project.id, values)
        return { message: fr ? "Projet mis à jour." : "Project updated." }
      }
      const result = await createAdminVikingProject({
        ...values,
        slug,
        visibility,
      })
      const warning = active && !result.upstreamProvisioned
      const message = fr
        ? `Projet « ${values.name} » créé.`
        : `Created “${values.name}”.`
      return {
        created: result.project.id,
        warning,
        message:
          message +
          (warning
            ? fr
              ? " OpenViking réessaiera au premier accès."
              : " OpenViking will retry setup on first access."
            : ""),
      }
    },
    !name.trim() ||
      !slug ||
      !!slugError ||
      name.length > PROJECT_NAME_MAX ||
      description.length > PROJECT_DESCRIPTION_MAX,
  )
}

function ImportForm({ fr, busy, users, projects, form }: FormProps) {
  const [userId, pick] = useState("")
  const [skills, setSkills] = useState(true)
  const [resources, setResources] = useState(false)
  const [target, setTarget] = useState("")
  const destinations = projects.filter((p) => p.archivedAt === null)
  return form(
    fr ? "Importer depuis OpenViking" : "Import from OpenViking",
    fr ? "Importer" : "Import",
    <>
      <p>
        {fr
          ? "Copiez des données personnelles vers l’espace partagé. Le service OpenViking de la personne doit être en marche. Les originaux sont conservés."
          : "Copy personal data into the shared space. The employee’s OpenViking must be running. Originals are kept."}
      </p>
      <label>
        {fr ? "Compte source" : "Source account"}
        <select
          required
          value={userId}
          disabled={busy}
          onChange={(e) => pick(e.currentTarget.value)}
        >
          <option value="">
            {fr ? "Choisir un compte" : "Choose an account"}
          </option>
          {users.map((u) => (
            <option key={u.id} value={u.id}>
              {u.email}
            </option>
          ))}
        </select>
      </label>
      <label>
        <input
          type="checkbox"
          checked={skills}
          disabled={busy}
          onChange={(e) => setSkills(e.currentTarget.checked)}
        />
        {fr ? "Compétences personnalisées" : "Custom skills"}
      </label>
      <label>
        <input
          type="checkbox"
          checked={resources}
          disabled={busy}
          onChange={(e) => setResources(e.currentTarget.checked)}
        />
        {fr ? "Ressources personnelles" : "Personal resources"}
      </label>
      {resources && (
        <label>
          {fr ? "Destination des ressources" : "Resource destination"}
          <select
            value={target}
            disabled={busy}
            onChange={(e) => setTarget(e.currentTarget.value)}
          >
            <option value="">
              {fr ? "Espace de l’entreprise" : "Company space"}
            </option>
            {destinations.map((p) => (
              <option key={p.id} value={p.slug}>
                {p.name} ({p.slug})
              </option>
            ))}
          </select>
        </label>
      )}
    </>,
    async () => {
      const result = await importAdminUserViking({
        userId,
        includeSkills: skills,
        includeResources: resources,
        targetProjectSlug: (resources && target) || null,
      })
      const skipped =
        result.skillsSkipped.length + result.resourcesFailed.length
      return {
        warning: skipped > 0,
        message: fr
          ? `Compétences importées ${result.skillsImported.length} · Ressources importées ${result.resourcesImported.length} · Éléments ignorés ${skipped}`
          : `Imported ${result.skillsImported.length} skills and ${result.resourcesImported.length} resources. Skipped ${skipped}.`,
      }
    },
    !users.some((u) => u.id === userId) ||
      (!skills && !resources) ||
      !!(resources && target && !destinations.some((p) => p.slug === target)),
  )
}
