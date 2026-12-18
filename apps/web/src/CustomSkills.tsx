import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import Markdown from "react-markdown"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api, fetchUserVikingProjects, type UserVikingProject } from "./api"
import {
  ConfigItemCard,
  EmptyState,
  GhostCards,
  ItemAvatar,
  PluginBadge,
} from "./ConfigList"
import { ConfigSection } from "./ConfigSection"
import { Chip } from "./chip"
import {
  type DirectoryGroup,
  DirectorySection,
  useCollapsedDirs,
} from "./directory-sections"
import { useDirtyFlag } from "./dirty-form"
import { confirmDiscard, snapshotDirty } from "./discard-guard"
import { useEventStream } from "./hooks"
import { CloseIcon, ExtensionIcon, PsychologyIcon, SearchIcon } from "./icons"
import { normalizeSearchText } from "./search"
import Stack from "./stack"
import TextField from "./TextField"
import { Tip } from "./Tip"

export type SkillScopeKind = "personal" | "company" | "project" | "pack"

export type SkillSummary = {
  name: string
  description: string
  runtimeName?: string
  aliases?: string[]
  /** Manifest group label (display only). */
  group?: string | null
  plugin?: { id: string; name: string }
  teamPack?: { id: string; name: string }
  /** Desktop seed skill: listed read-only (Move only, no edit/delete). */
  seed?: boolean
  pending?: boolean
  scope?: SkillScopeKind
  projectSlug?: string
  projectName?: string
  writable?: boolean
  deletable?: boolean
}

type SkillReceipt = {
  state?: "accepted" | "synced"
  pending?: boolean
  status?: string
  sync?: { status: string; attempts: number; lastError?: string }
  syncError?: string
  warning?: string
  danglingRefs?: string[]
}

export function skillStatus(receipt: SkillReceipt) {
  if (
    receipt.pending ||
    receipt.state === "accepted" ||
    receipt.status === "pending"
  ) {
    const sync = receipt.sync
    const error = sync?.lastError || receipt.syncError
    return `Accepted. OpenViking sync ${sync ? `${sync.status.replaceAll("_", " ")} (${sync.attempts} attempts)` : "pending"}.${error ? ` Last attempt: ${error}` : ""}`
  }
  return receipt.state === "synced"
    ? "Synced with OpenViking."
    : "Sync status unavailable."
}

/**
 * Search-field filter over the loaded skills: name, description, group
 * label and owning plugin. Accents and case are ignored like the global
 * search; a blank query keeps the full list.
 */
export function filterSkills(
  skills: SkillSummary[],
  query: string,
  owner = "all",
): SkillSummary[] {
  if (owner !== "all")
    skills = skills.filter(
      (s) =>
        owner ===
        (s.teamPack
          ? "pack"
          : s.plugin
            ? "plugin"
            : s.seed
              ? "builtin"
              : "custom"),
    )
  const q = normalizeSearchText(query.trim())
  if (!q) return skills
  return skills.filter((skill) =>
    [
      skill.name,
      skill.runtimeName ?? "",
      ...(skill.aliases ?? []),
      skill.description,
      skill.group ?? "",
      skill.plugin?.name ?? "",
      skill.plugin?.id ?? "",
      skill.teamPack?.name ?? "",
      skill.teamPack?.id ?? "",
      skill.scope ?? "",
      skill.projectSlug ?? "",
      skill.projectName ?? "",
    ].some((text) => normalizeSearchText(text).includes(q)),
  )
}

type SkillDetail = SkillSummary &
  SkillReceipt & {
    body: string
  }

type CatalogDir = { id: string; kind: string; label: string; position: number }

type Draft = {
  previousName: string
  name: string
  description: string
  body: string
  scope: SkillScopeKind
  projectSlug: string
}

const emptyDraft: Draft = {
  previousName: "",
  name: "",
  description: "",
  body: "",
  scope: "personal",
  projectSlug: "",
}

function skillRowKey(
  skill: Pick<SkillSummary, "name" | "runtimeName" | "scope" | "projectSlug">,
) {
  return `${skill.scope ?? "personal"}:${skill.projectSlug ?? ""}:${skill.runtimeName ?? skill.name}`
}

const UNGROUPED_LABEL = "Ungrouped"
const BUILTIN_LABEL = "Built-in"

export function CustomSkills() {
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [sharedViking, setSharedViking] = useState(false)
  const [companyWrite, setCompanyWrite] = useState(false)
  const [writableProjects, setWritableProjects] = useState<UserVikingProject[]>(
    [],
  )
  const [skillQuery, setSkillQuery] = useState("")
  const [owner, setOwner] = useState("all")
  const [partial, setPartial] = useState("")
  const [detail, setDetail] = useState<SkillDetail | null>(null)
  const [receipt, setReceipt] = useState<SkillReceipt | null>(null)
  const latest = useRef(0)
  // Deferred like the threads filter: typing stays live, the list
  // recomputes off the critical path.
  const deferredSkillQuery = useDeferredValue(skillQuery)
  const shownSkills = useMemo(
    () => filterSkills(skills, deferredSkillQuery, owner),
    [skills, deferredSkillQuery, owner],
  )
  const searchingSkills = deferredSkillQuery.trim() !== "" || owner !== "all"
  const [dirs, setDirs] = useState<CatalogDir[]>([])
  const [dirOf, setDirOf] = useState<Map<string, string>>(new Map())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState("")
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  // The draft as it opened: closing asks before dropping real edits.
  const [pristine, setPristine] = useState<Draft | null>(null)
  const titleId = useId()
  const groupTitleId = useId()
  const moveTitleId = useId()
  const [confirmName, setConfirmName] = useState("")
  const [groupConfirm, setGroupConfirm] = useState("")
  // Group create (id null) / rename (id set) dialog.
  const [groupDraft, setGroupDraft] = useState<{
    id: string | null
    label: string
  } | null>(null)
  const [moveSkill, setMoveSkill] = useState<string | null>(null)
  const groupDirty =
    !!groupDraft &&
    groupDraft.label !== (dirs.find((d) => d.id === groupDraft.id)?.label ?? "")
  useDirtyFlag(groupDirty || snapshotDirty(pristine, draft))
  function closeGroup() {
    if (!busy && (!groupDirty || confirmDiscard())) setGroupDraft(null)
  }
  const [collapsed, toggleCollapsed] = useCollapsedDirs(
    "ob.dirs.collapsed.skills",
  )

  const loadDirs = useCallback(async () => {
    try {
      const body = await api<{
        dirs?: CatalogDir[]
        items?: { name: string; dirId: string }[]
      }>("/api/catalog/dirs?kind=skill")
      setDirs(body.dirs ?? [])
      setDirOf(
        new Map((body.items ?? []).map((item) => [item.name, item.dirId])),
      )
    } catch {
      // Directory organization is optional: the tab still lists skills.
      setDirs([])
      setDirOf(new Map())
    }
  }, [])

  const load = useCallback(async () => {
    const request = ++latest.current
    setError("")
    setLoading(true)
    try {
      const body = await api<{
        skills?: SkillSummary[]
        partial?: boolean
        note?: string
        sharedViking?: boolean
        companyWrite?: boolean
      }>("/api/skills")
      if (request !== latest.current) return
      setPartial(
        body.partial ? body.note || "Only pending skills are available." : "",
      )
      setSkills(body.skills ?? [])
      const isShared = Boolean(body.sharedViking)
      setSharedViking(isShared)
      setCompanyWrite(Boolean(body.companyWrite))
      if (isShared) {
        void fetchUserVikingProjects()
          .then((proj) => {
            if (request === latest.current) {
              setWritableProjects(proj.projects.filter((p) => p.canWrite))
            }
          })
          .catch(() => {})
      } else {
        setWritableProjects([])
      }
    } catch (caught) {
      if (request !== latest.current) return
      setError(
        caught instanceof Error ? caught.message : "failed to load skills",
      )
    } finally {
      if (request === latest.current) setLoading(false)
    }
    await loadDirs()
  }, [loadDirs])

  useEffect(() => {
    void load()
  }, [load])

  const { subscribe } = useEventStream(true)
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "catalog.changed" || event.type === "team.changed")
        void load()
    })
  }, [subscribe, load])

  function openNew() {
    setDetail(null)
    setReceipt(null)
    setError("")
    setSaved("")
    setConfirmName("")
    setDraft(emptyDraft)
    setPristine(emptyDraft)
  }

  async function openEdit(skillSummary: SkillSummary) {
    setReceipt(null)
    setError("")
    setSaved("")
    setConfirmName("")
    setBusy(true)
    try {
      const qs = new URLSearchParams({
        name: skillSummary.name,
        scope: skillSummary.scope ?? "personal",
      })
      if (skillSummary.projectSlug) {
        qs.set("project", skillSummary.projectSlug)
      }
      const skill = await api<SkillDetail>(`/api/skills?${qs.toString()}`)
      setDetail(skill)
      const next: Draft = {
        previousName: skill.name,
        name: skill.name,
        description: skill.description,
        body: skill.body,
        scope: skill.scope ?? skillSummary.scope ?? "personal",
        projectSlug: skill.projectSlug ?? skillSummary.projectSlug ?? "",
      }
      setDraft(next)
      setPristine(next)
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "failed to load skill",
      )
    } finally {
      setBusy(false)
    }
  }

  /** Escape, backdrop and Cancel share this: real edits ask first. */
  function requestClose() {
    if (busy) return
    if (
      snapshotDirty(
        pristine as Record<string, unknown> | null,
        (draft ?? null) as Record<string, unknown> | null,
      ) &&
      !confirmDiscard()
    )
      return
    setDraft(null)
    setPristine(null)
  }

  async function save() {
    if (!draft) return
    setError("")
    setSaved("")
    setBusy(true)
    try {
      const result = await api<SkillReceipt>("/api/skills", {
        method: "PUT",
        body: JSON.stringify({
          name: draft.name.trim(),
          description: draft.description.trim(),
          body: draft.body,
          previousName: draft.previousName,
          ...(draft.scope !== "personal" ? { scope: draft.scope } : {}),
          ...(draft.scope === "project" && draft.projectSlug
            ? { project: draft.projectSlug }
            : {}),
        }),
      })
      setDraft(null)
      setPristine(null)
      setReceipt(result)
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "save failed")
    } finally {
      setBusy(false)
    }
  }

  async function remove(skill: SkillSummary) {
    setReceipt(null)
    setError("")
    setSaved("")
    setBusy(true)
    try {
      await api("/api/skills", {
        method: "DELETE",
        body: JSON.stringify({
          name: skill.name,
          ...(skill.scope && skill.scope !== "personal"
            ? { scope: skill.scope }
            : {}),
          ...(skill.projectSlug ? { project: skill.projectSlug } : {}),
        }),
      })
      if (
        draft &&
        (draft.previousName === skill.name || draft.name === skill.name) &&
        draft.scope === (skill.scope ?? "personal") &&
        draft.projectSlug === (skill.projectSlug ?? "")
      ) {
        setDraft(null)
        setPristine(null)
      }
      setConfirmName("")
      setSaved("Removed.")
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "remove failed")
    } finally {
      setBusy(false)
    }
  }

  async function saveGroup() {
    if (!groupDraft) return
    const label = groupDraft.label.trim()
    if (!label) return
    setBusy(true)
    setError("")
    try {
      if (groupDraft.id) {
        await api(`/api/catalog/dirs/${encodeURIComponent(groupDraft.id)}`, {
          method: "PUT",
          body: JSON.stringify({ label }),
        })
        setSaved("Group renamed.")
      } else {
        await api("/api/catalog/dirs", {
          method: "POST",
          body: JSON.stringify({ kind: "skill", label }),
        })
        setSaved("Group created. Move skills into it from their card.")
      }
      setGroupDraft(null)
      await loadDirs()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "save failed")
    } finally {
      setBusy(false)
    }
  }

  async function removeGroup(id: string) {
    setBusy(true)
    setError("")
    try {
      await api(`/api/catalog/dirs/${encodeURIComponent(id)}`, {
        method: "DELETE",
      })
      setGroupConfirm("")
      setSaved("Group removed. Its skills moved to the ungrouped list.")
      await loadDirs()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "remove failed")
    } finally {
      setBusy(false)
    }
  }

  // The client sends the full ordered id list; unknown ids are ignored.
  async function reorderGroups(ids: string[]) {
    setBusy(true)
    setError("")
    try {
      await api("/api/catalog/dirs/reorder", {
        method: "PUT",
        body: JSON.stringify({ kind: "skill", ids }),
      })
      await loadDirs()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "reorder failed")
    } finally {
      setBusy(false)
    }
  }

  async function assign(name: string, dirId: string | null) {
    setBusy(true)
    setError("")
    try {
      await api("/api/catalog/dirs/assign", {
        method: "PUT",
        body: JSON.stringify({ kind: "skill", names: [name], dirId }),
      })
      setMoveSkill(null)
      await loadDirs()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "move failed")
    } finally {
      setBusy(false)
    }
  }

  // Sections: plugin groups (locked, "From <plugin>") → user groups
  // (position order) → Ungrouped (always last). A manifest `group` label
  // refines a plugin section title.
  const sections = useMemo(() => {
    type Bucket = { key: string; group: DirectoryGroup; skills: SkillSummary[] }
    const userBuckets = new Map<string, Bucket>()
    for (const dir of dirs)
      userBuckets.set(`dir:${dir.id}`, {
        key: `dir:${dir.id}`,
        group: { id: dir.id, label: dir.label, count: 0 },
        skills: [],
      })
    const packBuckets = new Map<string, Bucket>()
    const pluginBuckets = new Map<string, Bucket>()
    const projectBuckets = new Map<string, Bucket>()
    let companyBucket: Bucket | null = null
    let builtin: Bucket | null = null
    let ungrouped: Bucket | null = null
    const bucketFor = (skill: SkillSummary): Bucket => {
      if (skill.teamPack) {
        const key = `pack:${skill.teamPack.id}`
        let bucket = packBuckets.get(key)
        if (!bucket) {
          bucket = {
            key,
            group: {
              id: null,
              label: `Team pack · ${skill.teamPack.name}`,
              count: 0,
              locked: true,
            },
            skills: [],
          }
          packBuckets.set(key, bucket)
        }
        return bucket
      }
      if (skill.scope === "company") {
        if (!companyBucket) {
          companyBucket = {
            key: "scope:company",
            group: {
              id: null,
              label: "Company skills",
              count: 0,
              locked: true,
            },
            skills: [],
          }
        }
        return companyBucket
      }
      if (skill.scope === "project" && skill.projectSlug) {
        const key = `scope:project:${skill.projectSlug}`
        let bucket = projectBuckets.get(key)
        if (!bucket) {
          bucket = {
            key,
            group: {
              id: null,
              label: `Project · ${skill.projectName || skill.projectSlug}`,
              count: 0,
              locked: true,
            },
            skills: [],
          }
          projectBuckets.set(key, bucket)
        }
        return bucket
      }
      if (skill.plugin) {
        const key = `plugin:${skill.plugin.id}:${skill.group ?? ""}`
        let bucket = pluginBuckets.get(key)
        if (!bucket) {
          bucket = {
            key,
            group: {
              id: null,
              label: skill.group
                ? `From ${skill.plugin.name} · ${skill.group}`
                : `From ${skill.plugin.name}`,
              count: 0,
              locked: true,
              badge: <PluginBadge plugin={skill.plugin} />,
            },
            skills: [],
          }
          pluginBuckets.set(key, bucket)
        }
        return bucket
      }
      const dirId = dirOf.get(skill.name)
      const bucket = dirId ? userBuckets.get(`dir:${dirId}`) : undefined
      if (bucket) return bucket
      // Unfiled seed skills get their own read-only Built-in section so
      // Ungrouped stays for what the user actually filed nowhere.
      if (skill.seed) {
        if (!builtin)
          builtin = {
            key: "builtin",
            group: { id: null, label: BUILTIN_LABEL, count: 0, locked: true },
            skills: [],
          }
        return builtin
      }
      if (!ungrouped)
        ungrouped = {
          key: "ungrouped",
          group: { id: null, label: UNGROUPED_LABEL, count: 0 },
          skills: [],
        }
      return ungrouped
    }
    for (const skill of shownSkills) {
      const bucket = bucketFor(skill)
      bucket.skills.push(skill)
      bucket.group.count++
    }
    return [
      ...[...packBuckets.values()].sort((a, b) =>
        a.group.label.localeCompare(b.group.label),
      ),
      ...(companyBucket ? [companyBucket] : []),
      ...[...projectBuckets.values()].sort((a, b) =>
        a.group.label.localeCompare(b.group.label),
      ),
      ...[...pluginBuckets.values()].sort((a, b) =>
        a.group.label.localeCompare(b.group.label),
      ),
      ...userBuckets.values(),
      ...(builtin ? [builtin] : []),
      ...(ungrouped ? [ungrouped] : []),
    ]
  }, [shownSkills, dirs, dirOf])

  const groupActions = (dir: CatalogDir, index: number) => (
    <Stack direction="row" spacing={0.25} alignItems="center">
      <Button
        size="small"
        variant="text"
        disabled={busy || index === 0}
        aria-label={`Move ${dir.label} up`}
        onClick={() => {
          const ids = dirs.map((d) => d.id)
          ;[ids[index - 1], ids[index]] = [ids[index], ids[index - 1]]
          void reorderGroups(ids)
        }}
      >
        ↑
      </Button>
      <Button
        size="small"
        variant="text"
        disabled={busy || index === dirs.length - 1}
        aria-label={`Move ${dir.label} down`}
        onClick={() => {
          const ids = dirs.map((d) => d.id)
          ;[ids[index + 1], ids[index]] = [ids[index], ids[index + 1]]
          void reorderGroups(ids)
        }}
      >
        ↓
      </Button>
      <Button
        size="small"
        variant="text"
        disabled={busy}
        onClick={() => setGroupDraft({ id: dir.id, label: dir.label })}
      >
        Rename
      </Button>
      <Button
        size="small"
        variant="text"
        color="error"
        disabled={busy}
        onClick={() => {
          if (groupConfirm === dir.id) {
            void removeGroup(dir.id)
            return
          }
          setGroupConfirm(dir.id)
        }}
      >
        {groupConfirm === dir.id ? "Confirm delete" : "Delete"}
      </Button>
    </Stack>
  )

  const skillCard = (skill: SkillSummary) => {
    const rowKey = skillRowKey(skill)
    const isSharedScope = skill.scope === "company" || skill.scope === "project"
    const canEdit =
      !skill.seed && !skill.plugin && !skill.teamPack && skill.writable !== false
    const canDelete =
      !skill.seed &&
      !skill.plugin &&
      !skill.teamPack &&
      (skill.deletable ?? skill.writable !== false)
    return (
      <ConfigItemCard
        key={rowKey}
        avatar={
          <ItemAvatar
            tone={
              skill.teamPack || skill.plugin || isSharedScope
                ? "secondary"
                : skill.seed
                  ? "muted"
                  : "primary"
            }
          >
            <PsychologyIcon width={20} height={20} />
          </ItemAvatar>
        }
        title={skill.name}
        badge={
          skill.pending ? (
            <Chip size="small" color="warning">
              Pending sync
            </Chip>
          ) : skill.teamPack ? (
            <Tip
              title={`Team pack skill (${skill.teamPack.name}) — managed by your team pack; read-only here`}
            >
              <Chip size="small" color="secondary">
                {skill.teamPack.name}
              </Chip>
            </Tip>
          ) : skill.plugin ? (
            <PluginBadge plugin={skill.plugin} />
          ) : skill.scope === "company" ? (
            <Chip size="small" color="secondary">
              {skill.writable ? "Company" : "Company · read-only"}
            </Chip>
          ) : skill.scope === "project" ? (
            <Chip size="small" color="secondary">
              {`${skill.projectSlug ?? "Project"}${skill.writable ? "" : " · read-only"}`}
            </Chip>
          ) : skill.seed ? (
            <Tip title="Desktop seed skill — updated with open-bot; can be filed into a group but not edited here">
              <Chip
                size="small"
                variant="outlined"
                sx={{ borderRadius: "8px" }}
              >
                Built-in
              </Chip>
            </Tip>
          ) : undefined
        }
        description={skill.description}
        pluginOwned={Boolean(skill.plugin)}
        actions={
          <>
            {canEdit ? (
              <Button
                size="small"
                variant="text"
                disabled={busy}
                onClick={() => void openEdit(skill)}
              >
                Edit
              </Button>
            ) : null}
            {skill.plugin || skill.teamPack || isSharedScope ? null : (
              <Button
                size="small"
                variant="text"
                disabled={busy}
                onClick={() => setMoveSkill(skill.name)}
              >
                Move
              </Button>
            )}
            {canDelete ? (
              <Button
                size="small"
                variant="text"
                color="error"
                disabled={busy}
                onClick={() => {
                  if (confirmName === rowKey) {
                    void remove(skill)
                    return
                  }
                  setConfirmName(rowKey)
                }}
              >
                {confirmName === rowKey ? "Confirm delete" : "Delete"}
              </Button>
            ) : null}
          </>
        }
      />
    )
  }

  return (
    <ConfigSection
      icon={<ExtensionIcon />}
      title="Custom skills"
      description="Skills give the agent reusable instructions. Describe when to use them, then write the steps. Built-in and plugin skills are read-only here."
      status={
        !loading && skills.length > 0
          ? {
              label: searchingSkills
                ? `${shownSkills.length} / ${skills.length}`
                : `${skills.length}`,
            }
          : null
      }
    >
      <Stack spacing={1.5}>
        {error && !draft ? <Alert severity="error">{error}</Alert> : null}
        {saved ? <Alert severity="success">{saved}</Alert> : null}
        {receipt && (
          <Alert severity={receipt.state === "synced" ? "success" : "info"}>
            {skillStatus(receipt)}
          </Alert>
        )}
        {partial && (
          <Alert severity="warning">Partial results: {partial}</Alert>
        )}
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
          <Select
            {...tourTarget('skill.owner')}
            name="skill-owner"
            label="Owner"
            value={owner}
            onSelect={setOwner}
          >
            <option value="all">All owners</option>
            <option value="custom">Custom</option>
            <option value="pack">Team pack</option>
            <option value="builtin">Built-in</option>
            <option value="plugin">Plugin</option>
          </Select>
          <Button
            disabled={busy || loading}
            onClick={() => {
              setReceipt(null)
              void load()
            }}
          >
            Refresh skills
          </Button>
        </Stack>
        {skills.length > 0 ? (
          /* Native field like the threads/apps filters: real placeholder
             + aria-label, Escape or ✕ clears. It filters the skills
             already loaded; it is not a server search. */
          <label className="ob-filter-field">
            <SearchIcon width={14} height={14} />
            <input
              {...tourTarget('skill.search')}
              value={skillQuery}
              onChange={(event) => setSkillQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSkillQuery("")
              }}
              placeholder="Filter skills"
              aria-label="Filter skills"
              type="search"
              autoComplete="off"
            />
            {skillQuery ? (
              <button
                type="button"
                className="ob-filter-clear"
                aria-label="Clear skill filter"
                onClick={() => setSkillQuery("")}
              >
                <CloseIcon width={13} height={13} />
              </button>
            ) : null}
          </label>
        ) : null}
        {loading && skills.length === 0 ? (
          <>
            <Alert severity="info">
              Loading skills — this starts your desktop if it was asleep…
            </Alert>
            <GhostCards />
          </>
        ) : skills.length === 0 && (error || partial) ? null : skills.length ===
          0 ? (
          <EmptyState
            icon={<PsychologyIcon width={24} height={24} />}
            title="No skills yet"
            subtext="Add one below, or ask the agent to create one. Plugins can install their own."
          />
        ) : searchingSkills && shownSkills.length === 0 ? (
          <EmptyState
            icon={<PsychologyIcon width={24} height={24} />}
            title="No skills match these filters"
            subtext="Try another term, or clear the filter to see every skill."
          />
        ) : (
          <Stack spacing={2}>
            {sections.map((section) => {
              // While searching, groups with no match disappear entirely
              // (their saved collapse state is untouched).
              if (searchingSkills && section.skills.length === 0) return null
              const dirIndex =
                section.group.id !== null
                  ? dirs.findIndex((d) => d.id === section.group.id)
                  : -1
              return (
                <DirectorySection
                  key={section.key}
                  group={
                    section.group.id !== null && dirIndex >= 0
                      ? {
                          ...section.group,
                          actions: groupActions(
                            dirs[dirIndex] as CatalogDir,
                            dirIndex,
                          ),
                        }
                      : section.group
                  }
                  collapsed={collapsed}
                  onToggle={toggleCollapsed}
                  emptyText={
                    section.group.locked
                      ? "No skills in this group yet."
                      : section.group.id !== null
                        ? "No skills here — use Move on a skill card."
                        : "Everything not in a group lands here."
                  }
                >
                  {section.skills.map(skillCard)}
                </DirectorySection>
              )
            })}
          </Stack>
        )}
        {draft ? (
          <AccessibleDialog
            open
            fullWidth
            scroll="paper"
            aria-labelledby={titleId}
            slotProps={{ paper: { sx: { maxWidth: 900, minWidth: "45%" } } }}
            onClose={requestClose}
          >
            <DialogTitle id={titleId}>
              {draft.previousName
                ? `Edit skill${draft.scope === "company" ? " (Company)" : draft.scope === "project" && draft.projectSlug ? ` (Project: ${draft.projectSlug})` : ""}`
                : "New skill"}
            </DialogTitle>
            <DialogContent>
              <Stack spacing={2} sx={{ mt: 1 }}>
                {error ? <Alert severity="error">{error}</Alert> : null}
                {detail && (
                  <Alert
                    severity={
                      detail.sync?.status === "blocked" ? "warning" : "info"
                    }
                  >
                    {skillStatus(detail)}
                  </Alert>
                )}
                {detail && (detail.warning || detail.danglingRefs?.length) ? (
                  <Alert severity="warning">
                    {detail.warning ||
                      `Missing files: ${detail.danglingRefs?.join(", ")}`}
                  </Alert>
                ) : null}
                {sharedViking &&
                !draft.previousName &&
                (companyWrite || writableProjects.length > 0) ? (
                  <Select
                    name="skill-scope"
                    label="Scope"
                    disabled={busy}
                    value={
                      draft.scope === "project"
                        ? `project:${draft.projectSlug}`
                        : draft.scope
                    }
                    onSelect={(value: string) => {
                      if (value === "company") {
                        setDraft({
                          ...draft,
                          scope: "company",
                          projectSlug: "",
                        })
                      } else if (value.startsWith("project:")) {
                        setDraft({
                          ...draft,
                          scope: "project",
                          projectSlug: value.slice("project:".length),
                        })
                      } else {
                        setDraft({
                          ...draft,
                          scope: "personal",
                          projectSlug: "",
                        })
                      }
                    }}
                  >
                    {[
                      <option key="personal" value="personal">
                        Personal (only you)
                      </option>,
                      ...(companyWrite
                        ? [
                            <option key="company" value="company">
                              Company (all employees)
                            </option>,
                          ]
                        : []),
                      ...writableProjects.map((project) => (
                        <option
                          key={project.id}
                          value={`project:${project.slug}`}
                        >
                          {`Project: ${project.name} (${project.slug})`}
                        </option>
                      )),
                    ]}
                  </Select>
                ) : null}
                <TextField
                  {...(!draft.previousName && tourTarget('skill.name'))}
                  label="Name"
                  disabled={busy}
                  value={draft.name}
                  placeholder="my-skill"
                  onChange={(event) =>
                    setDraft({ ...draft, name: event.currentTarget.value })
                  }
                />
                <Typography variant="caption" color="textSecondary">
                  Kebab-case, up to 64 letters, numbers, hyphens, or
                  underscores.
                </Typography>
                <TextField
                  {...(!draft.previousName && tourTarget('skill.description'))}
                  label="Description"
                  disabled={busy}
                  value={draft.description}
                  placeholder="When the agent should load this skill"
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      description: event.currentTarget.value,
                    })
                  }
                />
                <TextField
                  {...(!draft.previousName && tourTarget('skill.instructions'))}
                  label="Instructions"
                  disabled={busy}
                  value={draft.body}
                  multiline
                  rows={12}
                  placeholder="# My skill"
                  onChange={(event) =>
                    setDraft({ ...draft, body: event.currentTarget.value })
                  }
                />
                <Typography variant="caption">
                  Include all steps in one Markdown file. Companion files are
                  not uploaded.
                </Typography>
                <details
                  style={{ overflowWrap: "anywhere", overflowX: "auto" }}
                >
                  <summary>Preview instructions</summary>
                  <Markdown
                    skipHtml
                    disallowedElements={["img", "a"]}
                    unwrapDisallowed
                  >
                    {draft.body}
                  </Markdown>
                </details>
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button variant="text" disabled={busy} onClick={requestClose}>
                Cancel
              </Button>
              <Button
                {...(!draft.previousName && tourTarget('skill.save'))}
                variant="contained"
                disabled={
                  busy ||
                  !draft.name.trim() ||
                  !draft.description.trim() ||
                  !draft.body.trim()
                }
                onClick={() => void save()}
              >
                Save skill
              </Button>
            </DialogActions>
          </AccessibleDialog>
        ) : null}
        {groupDraft ? (
          <AccessibleDialog
            open
            aria-labelledby={groupTitleId}
            onClose={closeGroup}
          >
            <DialogTitle id={groupTitleId}>
              {groupDraft.id ? "Rename group" : "New group"}
            </DialogTitle>
            <DialogContent>
              <Stack spacing={2} sx={{ mt: 1 }}>
                {error ? <Alert severity="error">{error}</Alert> : null}
                <TextField
                  {...(!groupDraft.id && tourTarget('skill.group.name'))}
                  label="Label"
                  value={groupDraft.label}
                  placeholder="Research, Writing…"
                  autoFocus
                  onChange={(event) =>
                    setGroupDraft({
                      ...groupDraft,
                      label: event.currentTarget.value,
                    })
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault()
                      void saveGroup()
                    }
                  }}
                />
                <Typography variant="caption" color="textSecondary">
                  Organization only — groups never change which skills a persona
                  can allow.
                </Typography>
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button variant="text" disabled={busy} onClick={closeGroup}>
                Cancel
              </Button>
              <Button
                {...(!groupDraft.id && tourTarget('skill.group.save'))}
                variant="contained"
                disabled={busy || !groupDraft.label.trim()}
                onClick={() => void saveGroup()}
              >
                {groupDraft.id ? "Save" : "Create group"}
              </Button>
            </DialogActions>
          </AccessibleDialog>
        ) : null}
        {moveSkill ? (
          <AccessibleDialog
            open
            aria-labelledby={moveTitleId}
            onClose={() => setMoveSkill(null)}
          >
            <DialogTitle id={moveTitleId}>Move « {moveSkill} »</DialogTitle>
            <DialogContent>
              <Stack spacing={2} sx={{ mt: 1 }}>
                <Select
                  name="move-skill-dir"
                  label="Group"
                  value={dirOf.get(moveSkill) ?? ""}
                  onSelect={(value: string) => {
                    void assign(moveSkill, value || null)
                  }}
                >
                  {[
                    <option key="none" value="">
                      {UNGROUPED_LABEL}
                    </option>,
                    ...dirs.map((dir) => (
                      <option key={dir.id} value={dir.id}>
                        {dir.label}
                      </option>
                    )),
                  ]}
                </Select>
                <Typography variant="caption" color="textSecondary">
                  Picking a group moves the skill immediately.
                </Typography>
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button variant="text" onClick={() => setMoveSkill(null)}>
                Close
              </Button>
            </DialogActions>
          </AccessibleDialog>
        ) : null}
        <Stack direction="row" spacing={1}>
          <Button
            variant="contained"
            disabled={busy || loading}
            data-ob-tour="skill.new"
            onClick={openNew}
          >
            Add skill
          </Button>
          <Button
            {...tourTarget('skill.group')}
            variant="text"
            disabled={busy || loading}
            onClick={() => setGroupDraft({ id: null, label: "" })}
          >
            New group
          </Button>
        </Stack>
      </Stack>
    </ConfigSection>
  )
}
