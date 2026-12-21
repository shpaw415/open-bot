import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import CheckBox from "@shpaw415/mui-lite/CheckBox"
import FormControlLabel from "@shpaw415/mui-lite/FormControlLabel"
import Paper from "@shpaw415/mui-lite/Paper"
import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "../AccessibleDialog"
import {
  type AdminVikingProject,
  type AdminVikingProjectsBody,
  api,
  createAdminVikingProject,
  deleteAdminVikingProject,
  fetchAdminVikingProjects,
  importAdminUserViking,
  removeAdminVikingProjectMember,
  setAdminVikingProjectMember,
  updateAdminVikingProject,
  type VikingProjectRole,
  type VikingProjectVisibility,
} from "../api"
import { Chip } from "../chip"
import { useEventStream } from "../hooks"
import { AddIcon } from "../icons"
import { slugifyName } from "../references"
import { normalizeSearchText } from "../search"
import Stack from "../stack"
import TextField from "../TextField"
import { useOperation } from "./TeamSections"

type AdminUser = {
  id: string
  email: string
  role: "admin" | "user"
  disabled: boolean
}

export function TeamProjects({
  compact = false,
  busy: parentBusy,
  sharedActive = false,
}: {
  compact?: boolean
  busy: boolean
  sharedActive?: boolean
}) {
  const [state, setState] = useState<AdminVikingProjectsBody | null>(null)
  const [users, setUsers] = useState<AdminUser[]>([])
  const [loadError, setLoadError] = useState("")
  const [createOpen, setCreateOpen] = useState(false)
  const [createError, setCreateError] = useState("")
  const [importOpen, setImportOpen] = useState(false)
  const [importError, setImportError] = useState("")
  const [deleteTarget, setDeleteTarget] = useState<AdminVikingProject | null>(
    null,
  )
  const [expanded, setExpanded] = useState(!compact)
  const [query, setQuery] = useState("")
  const [customSlug, setCustomSlug] = useState<string | null>(null)
  const [newName, setNewName] = useState("")
  const newSlug =
    customSlug ?? (slugifyName(normalizeSearchText(newName)) ?? "").slice(0, 63)
  const [newDesc, setNewDesc] = useState("")
  const [newVisibility, setNewVisibility] =
    useState<VikingProjectVisibility>("restricted")
  const [memberPick, setMemberPick] = useState<
    Record<string, { userId: string; role: VikingProjectRole }>
  >({})
  const [importUser, setImportUser] = useState("")
  const [importSkills, setImportSkills] = useState(true)
  const [importResources, setImportResources] = useState(false)
  const [importProject, setImportProject] = useState("")
  const op = useOperation()
  const busy = parentBusy || op.busy

  const load = useCallback(async () => {
    setLoadError("")
    try {
      const [projBody, userBody] = await Promise.all([
        fetchAdminVikingProjects(),
        api<{ users: AdminUser[] }>("/api/admin/users"),
      ])
      setState(projBody)
      setUsers(userBody.users ?? [])
    } catch (error) {
      setLoadError(
        error instanceof Error ? error.message : "Could not load projects",
      )
    }
  }, [])

  // The deps are the trigger: reload when the shared toggle or Team mode flips.
  // biome-ignore lint/correctness/useExhaustiveDependencies: sharedActive is the reload trigger
  useEffect(() => {
    void load()
  }, [load, sharedActive])

  const { subscribe } = useEventStream(true)
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "team.changed") void load()
    })
  }, [subscribe, load])

  const projects = state?.projects ?? []
  const activeCount = projects.filter((p) => p.archivedAt === null).length

  const filter = normalizeSearchText(query.trim())
  const matches = filter
    ? projects.filter((p) =>
        [p.name, p.slug, p.description, ...p.members.map((m) => m.email)].some(
          (value) => normalizeSearchText(value).includes(filter),
        ),
      )
    : projects

  return (
    <Paper
      variant="outlined"
      sx={{ p: 1.5, minWidth: 0, overflowWrap: "anywhere" }}
    >
      <Stack spacing={1.25} lang="en" data-ob-ui-protected="true">
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
          <Stack sx={{ flex: "1 1 210px" }}>
            {compact && <strong>Team projects</strong>}
            <Typography variant="body2" color="textSecondary">
              {state
                ? `${activeCount} active · ${projects.length} total`
                : !loadError && "Loading projects…"}
            </Typography>
          </Stack>
          {compact && (
            <Button
              variant="outlined"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? "Hide projects" : "Manage projects"}
            </Button>
          )}
          <Button
            variant="contained"
            startIcon={<AddIcon />}
            disabled={busy}
            onClick={() => {
              setCustomSlug(null)
              setNewName("")
              setNewDesc("")
              setNewVisibility("restricted")
              setCreateError("")
              setCreateOpen(true)
            }}
          >
            New team project
          </Button>
        </Stack>
        {loadError && <Alert severity="error">{loadError}</Alert>}
        {op.feedback("projects")}
        {expanded && (
          <Typography variant="body2">
            Each project gives members a shared folder under{" "}
            <code>~/workspace/shared/</code> and optional OpenViking memory.
            Viewers have read-only access. Archiving makes the folder read-only
            for everyone.
          </Typography>
        )}
        {expanded && state && !state.active && (
          <Alert severity="info">
            Shared OpenViking is off. You can set up projects and members now.
            Folders sync in Team mode even when shared memory is off.
          </Alert>
        )}
        {expanded && (
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            flexWrap="wrap"
          >
            {(projects.length > 1 || query) && (
              <TextField
                label="Find a project"
                placeholder="Name, folder or member email"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                sx={{ flex: "1 1 230px" }}
              />
            )}
            {state?.active && (
              <Button
                variant="outlined"
                disabled={busy || users.length === 0}
                onClick={() => {
                  setImportUser(users[0]?.id ?? "")
                  setImportSkills(true)
                  setImportResources(false)
                  setImportProject("")
                  setImportError("")
                  setImportOpen(true)
                }}
              >
                Import user data
              </Button>
            )}
            <Button variant="text" disabled={busy} onClick={() => void load()}>
              Refresh
            </Button>
          </Stack>
        )}
        {expanded && state && !matches.length && (
          <Typography variant="body2" color="textSecondary">
            {filter ? "No matching projects." : "No team projects yet."}
          </Typography>
        )}
        {expanded &&
          matches.map((project) => {
            const pick = memberPick[project.id] ?? {
              userId: "",
              role: "editor" as VikingProjectRole,
            }
            const existingIds = new Set(project.members.map((m) => m.userId))
            const candidates = users.filter(
              (u) => !u.disabled && !existingIds.has(u.id),
            )
            return (
              <Paper key={project.id} variant="outlined" sx={{ p: 1.25 }}>
                <Stack spacing={1}>
                  <Stack
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    flexWrap="wrap"
                  >
                    <strong>{project.name}</strong>
                    <code>
                      {project.desktopPath ??
                        `/home/agent/workspace/shared/${project.slug}`}
                    </code>
                    <code>{project.uri}/</code>
                    <Chip
                      size="small"
                      color={
                        project.visibility === "company"
                          ? "secondary"
                          : undefined
                      }
                      variant={
                        project.visibility === "company"
                          ? undefined
                          : "outlined"
                      }
                    >
                      {project.visibility === "company"
                        ? "Company-wide read"
                        : "Restricted"}
                    </Chip>
                    {project.archivedAt !== null && (
                      <Chip size="small" color="warning">
                        Archived
                      </Chip>
                    )}
                  </Stack>
                  {project.description && (
                    <Typography variant="body2" color="textSecondary">
                      {project.description}
                    </Typography>
                  )}
                  <Stack direction="row" spacing={1} flexWrap="wrap">
                    <Button
                      size="small"
                      variant="outlined"
                      disabled={busy}
                      onClick={() =>
                        void op.run("projects", async () => {
                          await updateAdminVikingProject(project.id, {
                            visibility:
                              project.visibility === "restricted"
                                ? "company"
                                : "restricted",
                          })
                          await load()
                          return `Updated visibility for ${project.slug}.`
                        })
                      }
                    >
                      {project.visibility === "restricted"
                        ? "Make company-wide readable"
                        : "Restrict to members"}
                    </Button>
                    <Button
                      size="small"
                      variant="outlined"
                      disabled={busy}
                      onClick={() =>
                        void op.run("projects", async () => {
                          await updateAdminVikingProject(project.id, {
                            archived: project.archivedAt === null,
                          })
                          await load()
                          return project.archivedAt === null
                            ? `Archived ${project.slug} (now read-only).`
                            : `Unarchived ${project.slug}.`
                        })
                      }
                    >
                      {project.archivedAt === null ? "Archive" : "Unarchive"}
                    </Button>
                    <Button
                      size="small"
                      color="error"
                      disabled={busy}
                      onClick={() => setDeleteTarget(project)}
                    >
                      Delete
                    </Button>
                  </Stack>
                  <Stack spacing={0.5}>
                    <Typography variant="caption" color="textSecondary">
                      Members ({project.members.length}) — instance admins
                      always have full access.
                    </Typography>
                    {project.members.map((member) => (
                      <Stack
                        key={member.userId}
                        direction="row"
                        spacing={1}
                        alignItems="center"
                        flexWrap="wrap"
                      >
                        <Typography variant="body2">{member.email}</Typography>
                        <Select
                          name={`role-${project.id}-${member.userId}`}
                          label="Role"
                          value={member.role}
                          disabled={busy}
                          sx={{ width: 130 }}
                          onSelect={(nextRole: string) => {
                            const role =
                              nextRole === "viewer" ||
                              nextRole === "editor" ||
                              nextRole === "admin"
                                ? nextRole
                                : member.role
                            void op.run("projects", async () => {
                              await setAdminVikingProjectMember(
                                project.id,
                                member.userId,
                                role,
                              )
                              await load()
                              return `Updated ${member.email} to ${role} on ${project.slug}.`
                            })
                          }}
                        >
                          <option value="viewer">Viewer</option>
                          <option value="editor">Editor</option>
                          <option value="admin">Admin</option>
                        </Select>
                        <Button
                          size="small"
                          color="error"
                          disabled={busy}
                          onClick={() =>
                            void op.run("projects", async () => {
                              await removeAdminVikingProjectMember(
                                project.id,
                                member.userId,
                              )
                              await load()
                              return `Removed ${member.email} from ${project.slug}.`
                            })
                          }
                        >
                          Remove
                        </Button>
                      </Stack>
                    ))}
                    {candidates.length > 0 && (
                      <Stack
                        direction="row"
                        spacing={1}
                        alignItems="center"
                        flexWrap="wrap"
                        sx={{ mt: 0.5 }}
                      >
                        <Select
                          name={`add-user-${project.id}`}
                          label="Add employee"
                          value={pick.userId}
                          disabled={busy}
                          sx={{ width: 220 }}
                          onSelect={(userId: string) =>
                            setMemberPick((prev) => ({
                              ...prev,
                              [project.id]: { ...pick, userId },
                            }))
                          }
                        >
                          {[
                            <option key="none" value="">
                              Select employee…
                            </option>,
                            ...candidates.map((u) => (
                              <option key={u.id} value={u.id}>
                                {u.email}
                              </option>
                            )),
                          ]}
                        </Select>
                        <Select
                          name={`add-role-${project.id}`}
                          label="Role"
                          value={pick.role}
                          disabled={busy}
                          sx={{ width: 130 }}
                          onSelect={(role: string) =>
                            setMemberPick((prev) => ({
                              ...prev,
                              [project.id]: {
                                ...pick,
                                role:
                                  role === "viewer" ||
                                  role === "editor" ||
                                  role === "admin"
                                    ? role
                                    : "editor",
                              },
                            }))
                          }
                        >
                          <option value="viewer">Viewer</option>
                          <option value="editor">Editor</option>
                          <option value="admin">Admin</option>
                        </Select>
                        <Button
                          size="small"
                          variant="outlined"
                          disabled={busy || !pick.userId}
                          onClick={() =>
                            void op.run("projects", async () => {
                              await setAdminVikingProjectMember(
                                project.id,
                                pick.userId,
                                pick.role,
                              )
                              setMemberPick((prev) => ({
                                ...prev,
                                [project.id]: { userId: "", role: "editor" },
                              }))
                              await load()
                              return `Added member to ${project.slug}.`
                            })
                          }
                        >
                          Add
                        </Button>
                      </Stack>
                    )}
                  </Stack>
                </Stack>
              </Paper>
            )
          })}
      </Stack>

      {createOpen && (
        <AccessibleDialog uiProtected open onClose={() => setCreateOpen(false)}>
          <DialogTitle>New team project</DialogTitle>
          <DialogContent>
            <Stack spacing={1} sx={{ mt: 0.5 }}>
              {createError && <Alert severity="error">{createError}</Alert>}
              <TextField
                label="Display name"
                placeholder="Acme API"
                value={newName}
                disabled={busy}
                onChange={(e) => setNewName(e.currentTarget.value)}
              />
              <TextField
                label="Folder name (project ID)"
                placeholder="acme-api"
                value={newSlug}
                disabled={busy}
                onChange={(e) =>
                  setCustomSlug(e.currentTarget.value.toLowerCase())
                }
              />
              <Typography variant="caption" color="textSecondary">
                Use up to 63 letters (a–z), digits, hyphens or underscores.
                Start with a letter or digit.
              </Typography>
              <TextField
                label="Description (optional)"
                value={newDesc}
                disabled={busy}
                onChange={(e) => setNewDesc(e.currentTarget.value)}
              />
              <Select
                name="new-project-visibility"
                label="Visibility"
                value={newVisibility}
                disabled={busy}
                onSelect={(v: string) =>
                  setNewVisibility(v === "company" ? "company" : "restricted")
                }
              >
                <option value="restricted">
                  Restricted (assigned members only)
                </option>
                <option value="company">
                  Company-wide (all employees can read)
                </option>
              </Select>
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button
              variant="contained"
              disabled={busy || !newSlug.trim() || !newName.trim()}
              onClick={() => {
                setCreateError("")
                void op.run("projects", async () => {
                  try {
                    const res = await createAdminVikingProject({
                      slug: newSlug.trim(),
                      name: newName.trim(),
                      description: newDesc.trim(),
                      visibility: newVisibility,
                    })
                    setCreateOpen(false)
                    setQuery("")
                    setExpanded(true)
                    await load()
                    if (state?.active && !res.upstreamProvisioned) {
                      return {
                        warning: true,
                        message: `Created project "${res.project.slug}", but OpenViking account provisioning did not confirm yet (it will provision on first access).`,
                      }
                    }
                    return `Created project "${res.project.slug}".`
                  } catch (error) {
                    const msg =
                      error instanceof Error
                        ? error.message
                        : "Could not create project."
                    setCreateError(msg)
                    throw error
                  }
                })
              }}
            >
              Create
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}

      {deleteTarget && (
        <AccessibleDialog
          uiProtected
          open
          onClose={() => setDeleteTarget(null)}
        >
          <DialogTitle>Delete project "{deleteTarget.name}"?</DialogTitle>
          <DialogContent>
            This removes the project, all memberships, and its OpenViking
            account ({deleteTarget.accountId}) including every document and
            memory stored in it.
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDeleteTarget(null)}>Cancel</Button>
            <Button
              variant="contained"
              color="error"
              disabled={busy}
              onClick={() => {
                const target = deleteTarget
                setDeleteTarget(null)
                void op.run("projects", async () => {
                  const res = await deleteAdminVikingProject(target.id)
                  await load()
                  if (state?.active && !res.upstreamDeleted) {
                    return {
                      warning: true,
                      message: `Deleted project "${target.slug}" from open-bot, but its OpenViking account (${target.accountId}) could not be deleted upstream.`,
                    }
                  }
                  return `Deleted project "${target.slug}".`
                })
              }}
            >
              Delete
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}

      {importOpen && (
        <AccessibleDialog uiProtected open onClose={() => setImportOpen(false)}>
          <DialogTitle>Import from a user's personal OpenViking</DialogTitle>
          <DialogContent>
            <Stack spacing={1} sx={{ mt: 0.5 }}>
              {importError && <Alert severity="error">{importError}</Alert>}
              <Typography variant="body2">
                Copy custom skills and optionally resources from an employee's
                running personal OpenViking container into the shared server.
                Their personal volume is never deleted.
              </Typography>
              <Select
                name="import-user"
                label="Employee"
                value={importUser}
                disabled={busy}
                onSelect={setImportUser}
              >
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.email}
                  </option>
                ))}
              </Select>
              <FormControlLabel
                label="Import personal custom skills"
                control={
                  <CheckBox
                    checked={importSkills}
                    disabled={busy}
                    onChange={(e) => setImportSkills(e.currentTarget.checked)}
                  />
                }
              />
              <FormControlLabel
                label="Import personal resources"
                control={
                  <CheckBox
                    checked={importResources}
                    disabled={busy}
                    onChange={(e) =>
                      setImportResources(e.currentTarget.checked)
                    }
                  />
                }
              />
              {importResources && (
                <Select
                  name="import-project"
                  label="Destination for resources"
                  value={importProject}
                  disabled={busy}
                  onSelect={setImportProject}
                >
                  {[
                    <option key="company" value="">
                      Company space (viking://resources/company/imported)
                    </option>,
                    ...projects
                      .filter((p) => p.archivedAt === null)
                      .map((p) => (
                        <option key={p.id} value={p.slug}>
                          {`Project: ${p.name} (${p.slug})`}
                        </option>
                      )),
                  ]}
                </Select>
              )}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setImportOpen(false)}>Cancel</Button>
            <Button
              variant="contained"
              disabled={
                busy || !importUser || (!importSkills && !importResources)
              }
              onClick={() => {
                setImportError("")
                void op.run("projects", async () => {
                  try {
                    const res = await importAdminUserViking({
                      userId: importUser,
                      includeSkills: importSkills,
                      includeResources: importResources,
                      targetProjectSlug: importProject || null,
                    })
                    setImportOpen(false)
                    const skipped =
                      res.skillsSkipped.length + res.resourcesFailed.length
                    return {
                      warning: skipped > 0,
                      message: `Imported ${res.skillsImported.length} skill(s) and ${res.resourcesImported.length} resource(s)${skipped > 0 ? ` (${res.skillsSkipped.length} skill(s) skipped, ${res.resourcesFailed.length} resource(s) failed)` : ""}.`,
                    }
                  } catch (error) {
                    const msg =
                      error instanceof Error ? error.message : "Import failed."
                    setImportError(msg)
                    throw error
                  }
                })
              }}
            >
              Import
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}
    </Paper>
  )
}
