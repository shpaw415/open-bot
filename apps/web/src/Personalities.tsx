import { sourceText } from "./translate"
import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useState } from "react"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import {
  ConfigItemCard,
  EmptyState,
  GhostCards,
  ItemAvatar,
  PluginBadge,
} from "./ConfigList"
import { ConfigSection } from "./ConfigSection"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import { confirmDiscard, snapshotDirty } from "./discard-guard"
import { CatalogRecovery, useEditorCatalog } from "./EditorCatalog"
import { FaceIcon, LockIcon, PersonIcon } from "./icons"
import Stack from "./stack"
import TextField from "./TextField"
import { Tip } from "./Tip"

// The Assistant is the one built-in whose skill base is every skill (seed,
// plugin, and custom) rather than the desktop seed set — its MCP base stays
// the seed set. Server-enforced in personas.ts; mirrored here by id.
const ASSISTANT_ID = "assistant"

export type PersonaInfo = {
  id: string
  name: string
  instruction: string
  builtin: boolean
  plugin?: { id: string; name: string }
  teamPack?: string
  skills?: string[] | null
  skillsExtra?: string[] | null
  skillsNone?: boolean
  skillsEffective?: string[] | null
  mcp?: string[] | null
  mcpExtra?: string[] | null
  mcpNone?: boolean
  mcpEffective?: string[] | null
}

// Same shape the server enforces: a stray glob character would re-open the
// whole allowlist under opencode's minimatch.
const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/
const MCP_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/

type Draft = {
  id: string
  name: string
  instruction: string
  // Built-ins scope to a locked live base; extras extend it. The Assistant's
  // skill base is every skill, so it has no skill extras.
  builtin: boolean
  // User personas: the editable base lists (null = all).
  skills: string[] | null
  mcp: string[] | null
  // Block-all flags: the only way to disable every entry on a locked base.
  skillsNone: boolean
  mcpNone: boolean
  // Plugin personas: locked bases plus the user's editable extras.
  pluginName: string | null
  baseLocked: string[] | null
  mcpBaseLocked: string[] | null
  extras: string[]
  mcpExtras: string[]
  skillsTouched: boolean
  mcpTouched: boolean
}

function draftFrom(persona: PersonaInfo): Draft {
  const plugin = persona.plugin ?? null
  // A built-in's locked base is live (filled from the catalog when it
  // arrives), so the draft opens in locked mode with an empty base. The
  // Assistant's skill base fills with the whole catalog, everyone else's
  // with the seed set.
  const builtin = persona.builtin
  return {
    id: persona.id,
    name: persona.name,
    instruction: persona.instruction,
    builtin,
    skills: builtin || plugin ? null : (persona.skills ?? null),
    mcp: builtin || plugin ? null : (persona.mcp ?? null),
    skillsNone: Boolean(persona.skillsNone),
    mcpNone: Boolean(
      persona.mcpNone || (!builtin && !plugin && persona.mcp?.length === 0),
    ),
    pluginName: plugin?.name ?? null,
    // A built-in's base is always locked (empty until the catalog fills
    // it); a plugin's null base stays unrestricted as before.
    baseLocked: builtin
      ? []
      : plugin && persona.skills?.length
        ? persona.skills
        : null,
    mcpBaseLocked: builtin ? [] : plugin ? (persona.mcp ?? null) : null,
    // The Assistant has no skill extras — every skill is already in its base.
    extras: persona.id === ASSISTANT_ID ? [] : (persona.skillsExtra ?? []),
    mcpExtras: persona.mcpExtra ?? [],
    skillsTouched: false,
    mcpTouched: false,
  }
}

function mergeLocked(base: string[] | null, extras: string[]): string[] | null {
  if (base === null) return null
  const merged = [...base]
  for (const name of extras) if (!merged.includes(name)) merged.push(name)
  return merged
}

function restrictedSkills(draft: Draft): string[] | null {
  if (draft.skillsNone) return []
  if (draft.baseLocked !== null)
    return mergeLocked(draft.baseLocked, draft.extras)
  return draft.skills && draft.skills.length > 0 ? draft.skills : null
}

function restrictedMcp(draft: Draft): string[] | null {
  if (draft.mcpNone) return []
  if (draft.mcpBaseLocked !== null)
    return mergeLocked(draft.mcpBaseLocked, draft.mcpExtras)
  return draft.mcp && draft.mcp.length > 0 ? draft.mcp : null
}

type DraftSnapshot = Pick<
  Draft,
  | "id"
  | "name"
  | "instruction"
  | "skills"
  | "extras"
  | "mcp"
  | "mcpExtras"
  | "skillsNone"
  | "mcpNone"
>

function snapshotOf(draft: Draft): DraftSnapshot {
  return {
    id: draft.id,
    name: draft.name,
    instruction: draft.instruction,
    skills: draft.skills,
    extras: draft.extras,
    mcp: draft.mcp,
    mcpExtras: draft.mcpExtras,
    skillsNone: draft.skillsNone,
    mcpNone: draft.mcpNone,
  }
}

function initial(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase()
}

// One allowlist section of the persona dialog (skills or MCP servers),
// rendered as grouped chip clouds: "From <plugin>" sections, the user's
// directories, and Ungrouped. Each group carries a tri-state `All` chip —
// filled when every member is selected, `All · n/m` (outlined) when partial.
// Clicking All batch-allows the group's (search-filtered) members; a click
// that would push the selection past `max` is refused with an inline error,
// never silently clipped. The locked chips are a plugin's base list;
// everything else is the user's. MCP passes noneChip/noneActive/onBlockAll
// for its third state — an empty allowlist blocks every server.
export type ScopeEntry = {
  name: string
  description: string
  dirId: string | null
  pluginName: string | null
  /** Manifest group label (skills only): refines the plugin section title. */
  groupLabel?: string | null
  /** Desktop seed skill: unfiled ones render under the Built-in section. */
  seed?: boolean
}

export type ScopeGroup = { id: string | null; label: string }

// Group by IDs, never by a translated caption. A user directory named
// “Ungrouped” or “Built-in” must stay separate from the default sections.
function scopePickerGroups(entries: ScopeEntry[], dirs: ScopeGroup[], tr = sourceText) {
  const group = (id: string, label: string) => ({ id, label, members: [] as ScopeEntry[] })
  const folders = new Map(dirs.filter(dir => dir.id).map(dir => [dir.id, group("dir:" + dir.id, dir.label)]))
  const plugins = new Map<string, ReturnType<typeof group>>()
  const builtin = group("builtin", tr("Built-in"))
  const ungrouped = group("ungrouped", tr("Ungrouped"))
  for (const entry of entries) {
    const folder = entry.dirId && folders.get(entry.dirId)
    if (folder) folder.members.push(entry)
    else if (entry.pluginName) {
      const key = JSON.stringify([entry.pluginName, entry.groupLabel ?? ""])
      let section = plugins.get(key)
      if (!section) {
        const label = entry.groupLabel
          ? tr("From {0} · {1}", entry.pluginName, entry.groupLabel)
          : tr("From {0}", entry.pluginName)
        section = group("plugin:" + key, label)
        plugins.set(key, section)
      }
      section.members.push(entry)
    } else if (entry.seed) builtin.members.push(entry)
    else ungrouped.members.push(entry)
  }
  return [
    ...[...plugins.values()].sort((a, b) => a.label.localeCompare(b.label, tr.locale)),
    ...folders.values(),
    builtin,
    ungrouped,
  ]
}

export async function readScopeCatalog(signal: AbortSignal) {
  const body = await api<{
    skills?: {
      name: string
      description?: string
      plugin?: { name: string } | null
      group?: string | null
      dirId?: string | null
      seed?: boolean
    }[]
    mcp?: { name: string; plugin?: string | null; dirId?: string | null }[]
    dirs?: { skill?: ScopeGroup[]; mcp?: ScopeGroup[] }
    live?: boolean
  }>("/api/personas/skill-catalog", { signal })
  if (body.live === false) return null
  return {
    skills: (body.skills ?? []).map((skill) => ({
      name: skill.name,
      description: skill.description ?? "",
      pluginName: skill.plugin?.name ?? null,
      groupLabel: skill.group ?? null,
      dirId: skill.dirId ?? null,
      seed: skill.seed ?? false,
    })),
    mcp: (body.mcp ?? []).map((server) => ({
      name: server.name,
      description: "",
      pluginName: server.plugin ?? null,
      dirId: server.dirId ?? null,
    })),
    skillDirs: body.dirs?.skill ?? [],
    mcpDirs: body.dirs?.mcp ?? [],
  }
}

export function ScopePicker(props: {
  sectionTitle: string
  caption: string
  filterLabel: string
  allChip: string
  emptyBase: string
  noMatch: string
  loading: string
  manualLabel: string
  manualPlaceholder: string
  manualError: string
  entries: ScopeEntry[]
  dirs: ScopeGroup[]
  max: number
  runtimeEntry?: string
  baseLocked: string[] | null
  selected: string[]
  catalogLoading: boolean
  catalogFailed: boolean
  filter: string
  manual: string
  lockedTitle: string
  unrestrictedPlugin?: boolean
  noneChip?: string
  noneActive?: boolean
  onBlockAll?: () => void
  onFilter: (value: string) => void
  onManual: (value: string) => void
  onManualAdd: () => void
  onToggle: (name: string) => void
  onToggleGroup: (names: string[], select: boolean) => void
  onClearAll: () => void
}) {
  const { tr } = useDashboardText()
  const query = props.filter.trim().toLowerCase()
  const pool = new Map<string, ScopeEntry>()
  for (const entry of props.entries) pool.set(entry.name, entry)
  for (const name of props.baseLocked ?? [])
    if (!pool.has(name))
      pool.set(name, {
        name,
        description: "",
        dirId: null,
        pluginName: null,
      })
  for (const name of props.selected)
    if (!pool.has(name))
      pool.set(name, {
        name,
        description: "",
        dirId: null,
        pluginName: null,
      })
  const matches = (entry: ScopeEntry) =>
    !query ||
    entry.name.toLowerCase().includes(query) ||
    entry.description.toLowerCase().includes(query)
  // Selected count for the live cap counter.
  const cap = props.selected.filter((name) => name !== props.runtimeEntry).length
  const capTone =
    cap >= props.max
      ? "error"
      : cap >= props.max - (props.max >= 32 ? 8 : 2)
        ? "warning"
        : undefined
  const atCap = cap >= props.max
  const groups = scopePickerGroups([...pool.values()], props.dirs, tr)
  const grouped = groups
    .map((group) => ({
      group,
      members: group.members,
      visible: group.members.filter(matches),
    }))
    .filter((item) => item.visible.length > 0)
  const [groupError, setGroupError] = useState<string>("")
  const blockToggle = props.noneChip ? (
    <Chip
      size="small"
      variant={props.noneActive ? "filled" : "outlined"}
      aria-pressed={props.noneActive}
      onClick={props.onBlockAll}
      sx={{ borderRadius: "8px" }}
    >
      {props.noneChip}
    </Chip>
  ) : null
  if (props.unrestrictedPlugin || props.noneActive)
    return (
      <Stack spacing={1} alignItems="flex-start">
        <Typography variant="subtitle2">{props.sectionTitle}</Typography>
        <Typography variant="caption" color="textSecondary">
          {props.noneActive
            ? tr("Blocked. Select the chip again to restore access.")
            : tr("{0} already allows {1}.", props.lockedTitle, props.allChip.toLowerCase())}
        </Typography>
        {blockToggle}
      </Stack>
    )
  const clearGroupError = () => {
    if (groupError) setGroupError("")
  }
  function toggleGroup(members: ScopeEntry[], select: boolean) {
    const selectable = members.filter(
      (entry) => !(props.baseLocked ?? []).includes(entry.name),
    )
    if (select) {
      const adding = selectable.filter(
        (entry) => !props.selected.includes(entry.name),
      )
      if (adding.length === 0) return
      if (cap + adding.filter((entry) => entry.name !== props.runtimeEntry).length > props.max) {
        setGroupError(
          tr("This would exceed the limit of {0} — select fewer.", props.max),
        )
        return
      }
      props.onToggleGroup(
        adding.map((entry) => entry.name),
        true,
      )
      clearGroupError()
      return
    }
    const removing = selectable.filter((entry) =>
      props.selected.includes(entry.name),
    )
    if (removing.length === 0) return
    props.onToggleGroup(
      removing.map((entry) => entry.name),
      false,
    )
    clearGroupError()
  }
  return (
    <Box>
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        sx={{ flexWrap: "wrap", rowGap: 0.5 }}
      >
        <Typography variant="subtitle2">{props.sectionTitle}</Typography>
        <Chip
          size="small"
          variant="outlined"
          color={capTone}
          sx={{ borderRadius: "8px" }}
        >
          {cap} / {props.max}
        </Chip>
      </Stack>
      <Typography
        variant="caption"
        color="textSecondary"
        sx={{ display: "block", mb: 1 }}
      >
        {props.caption}
      </Typography>
      {props.baseLocked !== null ? (
        <Stack spacing={1.25} sx={{ mb: 1.25 }}>
          <Box>
            <Typography
              variant="caption"
              color="textSecondary"
              sx={{ display: "block", mb: 0.5 }}
            >
              {tr("From ")}{props.lockedTitle}
            </Typography>
            <Stack
              direction="row"
              spacing={0.75}
              useFlexGap
              sx={{ flexWrap: "wrap", rowGap: 0.75 }}
            >
              {props.baseLocked.length === 0 ? (
                <Typography variant="caption" color="textSecondary">
                  {props.emptyBase}
                </Typography>
              ) : (
                props.baseLocked.map((name) => (
                  <ScopeChip
                    key={name}
                    name={name}
                    locked
                    selected
                    lockedTitle={props.lockedTitle}
                    onToggle={props.onToggle}
                  />
                ))
              )}
            </Stack>
          </Box>
          <Typography
            variant="caption"
            color="textSecondary"
            sx={{ display: "block", mb: 0.5 }}
          >
            {tr("Added by you")}
          </Typography>
        </Stack>
      ) : null}
      <Stack spacing={1}>
        <TextField
          label={props.filterLabel}
          value={props.filter}
          placeholder={tr("Search by name or description…")}
          onChange={(event) => props.onFilter(event.currentTarget.value)}
        />
        {props.catalogFailed && !props.catalogLoading ? (
          <Alert severity="info" sx={{ py: 0.75 }}>
            {tr("The live list is unavailable — add entries by name below.")}
          </Alert>
        ) : null}
        {groupError ? (
          <Alert severity="warning" sx={{ py: 0.75 }}>
            {groupError}
          </Alert>
        ) : null}
        {atCap ? (
          <Typography variant="caption" color="error">
            {tr("Limit reached: ")}{props.max} maximum.
          </Typography>
        ) : null}
        <Box
          sx={{
            maxHeight: 320,
            overflowY: "auto",
            borderRadius: "8px",
            border: "1px solid rgba(var(--text-main), 0.12)",
            p: 1,
          }}
        >
          {props.catalogLoading ? (
            <Typography variant="caption" color="textSecondary">
              {props.loading}
            </Typography>
          ) : (
            <Stack spacing={1.5}>
              {props.baseLocked === null || props.noneChip ? (
                <Stack
                  direction="row"
                  spacing={0.75}
                  useFlexGap
                  sx={{ flexWrap: "wrap", rowGap: 0.75 }}
                >
                  {props.baseLocked === null ? (
                    <Chip
                      size="small"
                      variant="outlined"
                      onClick={props.onClearAll}
                      sx={{
                        borderRadius: "8px",
                        color:
                          props.selected.length === 0
                            ? "rgba(var(--text-main), 0.5)"
                            : undefined,
                      }}
                    >
                      {props.allChip}
                    </Chip>
                  ) : null}
                  {blockToggle}
                </Stack>
              ) : null}
              {grouped.length === 0 ? (
                <Typography variant="caption" color="textSecondary">
                  {query
                    ? tr("No results for « {0} »", props.filter.trim())
                    : props.noMatch}
                </Typography>
              ) : (
                grouped.map(({ group, members, visible }) => {
                  const selectable = members.filter(
                    (entry) => !(props.baseLocked ?? []).includes(entry.name),
                  )
                  const selectedCount = selectable.filter((entry) =>
                    props.selected.includes(entry.name),
                  ).length
                  const allSelected =
                    selectable.length > 0 && selectedCount === selectable.length
                  const partial = selectedCount > 0 && !allSelected
                  return (
                    <Box key={group.id}>
                      <Stack
                        direction="row"
                        spacing={0.75}
                        alignItems="center"
                        sx={{ mb: 0.5, flexWrap: "wrap", rowGap: 0.5 }}
                      >
                        <Typography
                          variant="caption"
                          color="textSecondary"
                          sx={{ overflow: "hidden", textOverflow: "ellipsis" }}
                        >
                          {group.label}
                        </Typography>
                        <Tip
                          title={
                            allSelected
                              ? tr("Unselect the whole group")
                              : tr("Allow the whole group")
                          }
                        >
                          <Chip
                            size="small"
                            variant={allSelected ? "filled" : "outlined"}
                            disabled={atCap && !allSelected}
                            aria-pressed={allSelected}
                            onClick={() => toggleGroup(visible, !allSelected)}
                            sx={{ borderRadius: "8px" }}
                          >
                            {partial
                              ? `${props.allChip.split(" ")[0]} · ${selectedCount}/${selectable.length}`
                              : props.allChip.split(" ")[0]}
                          </Chip>
                        </Tip>
                      </Stack>
                      <Stack
                        direction="row"
                        spacing={0.75}
                        useFlexGap
                        sx={{ flexWrap: "wrap", rowGap: 0.75 }}
                      >
                        {visible.map((entry) => (
                          <ScopeChip
                            key={entry.name}
                            name={entry.name}
                            locked={(props.baseLocked ?? []).includes(
                              entry.name,
                            )}
                            selected={props.selected.includes(entry.name)}
                            lockedTitle={props.lockedTitle}
                            onToggle={(name) => {
                              clearGroupError()
                              props.onToggle(name)
                            }}
                            title={entry.description || undefined}
                          />
                        ))}
                      </Stack>
                    </Box>
                  )
                })
              )}
            </Stack>
          )}
        </Box>
        {props.catalogFailed || props.manual !== "" ? (
          <Stack direction="row" spacing={1} alignItems="center">
            <TextField
              label={props.manualLabel}
              value={props.manual}
              placeholder={props.manualPlaceholder}
              disabled={atCap}
              onChange={(event) => props.onManual(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  props.onManualAdd()
                }
              }}
              sx={{ maxWidth: 280 }}
            />
            <Button
              size="small"
              variant="text"
              disabled={atCap}
              onClick={props.onManualAdd}
            >
              {tr("Add")}
            </Button>
          </Stack>
        ) : null}
        {props.manualError ? (
          <Typography variant="caption" color="error">
            {props.manualError}
          </Typography>
        ) : null}
      </Stack>
    </Box>
  )
}

function ScopeChip({
  name,
  locked,
  selected,
  lockedTitle,
  onToggle,
  title,
}: {
  name: string
  locked: boolean
  selected: boolean
  lockedTitle: string
  onToggle: (name: string) => void
  title?: string
}) {
  const { tr } = useDashboardText()
  const chip = (
    <Chip
      size="small"
      variant={selected && !locked ? "filled" : "outlined"}
      disabled={locked}
      onClick={locked ? undefined : () => onToggle(name)}
      icon={
        locked ? (
          <LockIcon width={13} height={13} style={{ marginLeft: "8px" }} />
        ) : undefined
      }
      sx={{ borderRadius: "8px" }}
    >
      {name}
    </Chip>
  )
  if (!locked) return title ? <Tip title={title}>{chip}</Tip> : chip
  return (
    <Tip key={name} title={tr("From {0} — always allowed", lockedTitle)}>
      {chip}
    </Tip>
  )
}

function scopedDescription(kind: string, names: string[], tr = sourceText): string {
  const head = names.slice(0, 2).join(", ")
  const rest = names.length - 2
  return rest > 0
    ? tr("Only loads {0}: {1}, +{2} more", kind, head, rest)
    : tr("Only loads {0}: {1}", kind, head)
}

export function Personalities() {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const [personas, setPersonas] = useState<PersonaInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState("")
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  // The draft as it opened: closing compares against this so an intact
  // form closes silently and real edits ask before being dropped.
  const [pristine, setPristine] = useState<DraftSnapshot | null>(null)
  const [confirmId, setConfirmId] = useState("")
  const [filter, setFilter] = useState("")
  const [manualName, setManualName] = useState("")
  const [mcpFilter, setMcpFilter] = useState("")
  const [manualMcp, setManualMcp] = useState("")
  const titleId = useId()

  const load = useCallback(async () => {
    setError("")
    setLoading(true)
    try {
      const body = await api<{ personas?: PersonaInfo[] }>("/api/personas")
      setPersonas(body.personas ?? [])
    } catch (caught) {
      setPersonas([])
      setError(
        caught instanceof Error
          ? caught.message
          : liveText.current.tr("failed to load personalities"),
      )
    } finally {
      setLoading(false)
    }
  }, [liveText])

  useEffect(() => {
    void load()
  }, [load])

  // The scope catalog is only needed inside the dialog; a failure falls back
  // to free-text entry and never blocks saving. Keyed by the persona the
  // dialog opened for, so keystrokes in the draft never refetch it.
  const catalogFor = draft ? (draft.id ?? "new") : null
  const scope = useEditorCatalog(catalogFor, readScopeCatalog)
  const catalog = scope.data
  useEffect(() => {
    if (catalogFor === null) return
    setFilter("")
    setManualName("")
    setMcpFilter("")
    setManualMcp("")
  }, [catalogFor])

  useEffect(() => {
    if (!catalog) return
    // The locked base isn't part of the dirty snapshot. Keep all user edits.
    setDraft((prev) =>
      prev?.builtin
        ? {
            ...prev,
            baseLocked: catalog.skills
              .filter((skill) => prev.id === ASSISTANT_ID || skill.seed)
              .map((skill) => skill.name),
            mcpBaseLocked: catalog.mcp
              .filter((server) => !server.pluginName)
              .map((server) => server.name),
          }
        : prev,
    )
  }, [catalog])

  function openNew() {
    setError("")
    setSaved("")
    setConfirmId("")
    const fresh: Draft = {
      id: "",
      name: "",
      instruction: "",
      builtin: false,
      skills: null,
      mcp: null,
      skillsNone: false,
      mcpNone: false,
      pluginName: null,
      baseLocked: null,
      mcpBaseLocked: null,
      extras: [],
      mcpExtras: [],
      skillsTouched: false,
      mcpTouched: false,
    }
    setDraft(fresh)
    setPristine(snapshotOf(fresh))
  }

  function openEdit(persona: PersonaInfo) {
    setError("")
    setSaved("")
    setConfirmId("")
    const next = draftFrom(persona)
    setDraft(next)
    setPristine(snapshotOf(next))
  }

  function toggleSkill(name: string) {
    if (!draft) return
    // The Assistant's skills are locked to all — only Block all can change them.
    if (draft.id === ASSISTANT_ID) return
    if (draft.baseLocked !== null) {
      setDraft({
        ...draft,
        skillsNone: false,
        extras: draft.extras.includes(name)
          ? draft.extras.filter((item) => item !== name)
          : [...draft.extras, name],
        skillsTouched: true,
      })
      return
    }
    const current = draft.skills ?? []
    const next = current.includes(name)
      ? current.filter((item) => item !== name)
      : [...current, name]
    setDraft({
      ...draft,
      skillsNone: false,
      skills: next,
      skillsTouched: true,
    })
  }

  function toggleMcp(name: string) {
    if (!draft) return
    if (draft.mcpBaseLocked !== null) {
      setDraft({
        ...draft,
        mcpNone: false,
        mcpExtras: draft.mcpExtras.includes(name)
          ? draft.mcpExtras.filter((item) => item !== name)
          : [...draft.mcpExtras, name],
        mcpTouched: true,
      })
      return
    }
    const current = draft.mcp ?? []
    const next = current.includes(name)
      ? current.filter((item) => item !== name)
      : [...current, name]
    setDraft({ ...draft, mcpNone: false, mcp: next, mcpTouched: true })
  }

  /** Block-all toggles: every skill / server off, on any persona kind. */
  function toggleSkillsNone() {
    if (!draft) return
    setDraft({
      ...draft,
      skillsNone: !draft.skillsNone,
      skillsTouched: true,
    })
  }

  function toggleMcpNone() {
    if (!draft) return
    setDraft({ ...draft, mcpNone: !draft.mcpNone, mcpTouched: true })
  }

  function clearSkills() {
    if (!draft) return
    if (draft.baseLocked !== null) {
      setDraft({ ...draft, extras: [], skillsTouched: true })
      return
    }
    setDraft({ ...draft, skills: null, skillsTouched: true })
  }

  // Batch allow/deny a whole group (directory or plugin section). The picker
  // only sends names that are selectable and change state; the cap check ran
  // there too — this stays the single write path into the draft.
  function toggleSkillsGroup(names: string[], select: boolean) {
    if (!draft || names.length === 0) return
    if (draft.id === ASSISTANT_ID) return
    if (draft.baseLocked !== null) {
      const extras = select
        ? [...draft.extras, ...names.filter((n) => !draft.extras.includes(n))]
        : draft.extras.filter((n) => !names.includes(n))
      setDraft({
        ...draft,
        skillsNone: select ? false : draft.skillsNone,
        extras,
        skillsTouched: true,
      })
      return
    }
    const current = draft.skills ?? []
    const next = select
      ? [...current, ...names.filter((n) => !current.includes(n))]
      : current.filter((n) => !names.includes(n))
    setDraft({
      ...draft,
      skillsNone: select ? false : draft.skillsNone,
      skills: next,
      skillsTouched: true,
    })
  }

  function toggleMcpGroup(names: string[], select: boolean) {
    if (!draft || names.length === 0) return
    if (draft.mcpBaseLocked !== null) {
      const extras = select
        ? [
            ...draft.mcpExtras,
            ...names.filter((n) => !draft.mcpExtras.includes(n)),
          ]
        : draft.mcpExtras.filter((n) => !names.includes(n))
      setDraft({
        ...draft,
        mcpNone: select ? false : draft.mcpNone,
        mcpExtras: extras,
        mcpTouched: true,
      })
      return
    }
    const current = draft.mcp ?? []
    const next = select
      ? [...current, ...names.filter((n) => !current.includes(n))]
      : current.filter((n) => !names.includes(n))
    setDraft({
      ...draft,
      mcpNone: select ? false : draft.mcpNone,
      mcp: next,
      mcpTouched: true,
    })
  }

  function clearMcp() {
    if (!draft) return
    if (draft.mcpBaseLocked !== null) {
      setDraft({ ...draft, mcpExtras: [], mcpTouched: true })
      return
    }
    setDraft({ ...draft, mcp: null, mcpTouched: true })
  }

  function addManual() {
    const name = manualName.trim()
    if (!draft || !name) return
    if (draft.id === ASSISTANT_ID) return
    if (!SKILL_NAME.test(name)) {
      setError(
        tr("Skill names use lowercase letters, digits, hyphens, or underscores."),
      )
      return
    }
    setError("")
    setManualName("")
    if (draft.baseLocked !== null) {
      if (draft.baseLocked.includes(name) || draft.extras.includes(name)) return
      setDraft({
        ...draft,
        skillsNone: false,
        extras: [...draft.extras, name],
        skillsTouched: true,
      })
      return
    }
    const current = draft.skills ?? []
    if (current.includes(name)) return
    setDraft({
      ...draft,
      skillsNone: false,
      skills: [...current, name],
      skillsTouched: true,
    })
  }

  function addManualMcp() {
    const name = manualMcp.trim()
    if (!draft || !name) return
    if (!MCP_NAME.test(name)) {
      setError(
        tr("MCP server names use letters, digits, dots, hyphens, or underscores."),
      )
      return
    }
    setError("")
    setManualMcp("")
    if (draft.mcpBaseLocked !== null) {
      if (draft.mcpBaseLocked.includes(name) || draft.mcpExtras.includes(name))
        return
      setDraft({
        ...draft,
        mcpNone: false,
        mcpExtras: [...draft.mcpExtras, name],
        mcpTouched: true,
      })
      return
    }
    const current = draft.mcp ?? []
    if (current.includes(name)) return
    setDraft({
      ...draft,
      mcpNone: false,
      mcp: [...current, name],
      mcpTouched: true,
    })
  }

  const [copy, setCopy] = useState<{
    source: PersonaInfo
    slug: string
  } | null>(null)
  const dirty =
    !!draft &&
    (snapshotDirty(pristine, snapshotOf(draft)) || !!manualName || !!manualMcp)
  useDirtyFlag(dirty || !!copy?.slug)
  function closeCopy() {
    if (!busy && (!copy?.slug || confirmDiscard())) setCopy(null)
  }
  async function duplicate() {
    if (!copy || busy) return
    setError("")
    setBusy(true)
    try {
      const created = await api<PersonaInfo>(
        `/api/personas/${encodeURIComponent(copy.source.id)}/clone`,
        {
          method: "POST",
          body: JSON.stringify({ clonedId: copy.slug.trim() }),
        },
      )
      setCopy(null)
      openEdit(created)
      await load()
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : tr("Could not duplicate personality"),
      )
    } finally {
      setBusy(false)
    }
  }

  /** Escape, backdrop and Cancel share this: real edits ask first. */
  function requestClose() {
    if (busy) return
    if (dirty && !confirmDiscard()) return
    setDraft(null)
    setPristine(null)
  }

  async function save() {
    if (!draft) return
    if (manualName.trim() || manualMcp.trim()) {
      setError(tr("Add or clear the typed skill or server name before saving."))
      return
    }
    setError("")
    setSaved("")
    setBusy(true)
    try {
      const restricted = restrictedSkills(draft)
      const mcpRestricted = restrictedMcp(draft)
      const body: Record<string, unknown> = {}
      if (!draft.builtin) {
        body.name = draft.name.trim()
        body.instruction = draft.instruction.trim()
      }
      // Ownership, not the presence of a list, decides which fields are writable.
      if (draft.builtin || draft.pluginName !== null) {
        if (draft.skillsTouched) {
          if (draft.baseLocked !== null) body.skillsExtra = draft.extras
          body.skillsNone = draft.skillsNone
        }
        if (draft.mcpTouched) {
          if (draft.mcpBaseLocked !== null) body.mcpExtra = draft.mcpExtras
          body.mcpNone = draft.mcpNone
        }
      } else {
        if (draft.skillsTouched || restricted) {
          // a block-all needs no list — the flag carries it
          if (!draft.skillsNone) body.skills = restricted
          if (draft.skillsTouched) body.skillsNone = draft.skillsNone
        }
        if (draft.mcpTouched || mcpRestricted) {
          if (!draft.mcpNone) body.mcp = mcpRestricted
          if (draft.mcpTouched) body.mcpNone = draft.mcpNone
        }
      }
      const payload = JSON.stringify(body)
      if (draft.id) {
        await api(`/api/personas/${encodeURIComponent(draft.id)}`, {
          method: "PUT",
          body: payload,
        })
      } else {
        await api("/api/personas", { method: "POST", body: payload })
      }
      const scopeNote = draft.builtin
        ? draft.skillsNone || draft.mcpNone
          ? tr("Blocked entries stay off; unblock to bring them back.")
          : draft.id === ASSISTANT_ID
            ? tr("All skills and built-in MCP servers stay on; your MCP additions load too.")
            : tr("Built-in skills and MCP servers stay on; your additions load too.")
        : [
            restricted
              ? restricted.length > 0
                ? tr("Only the allowed skills load in new threads.")
                : tr("Every skill is blocked in new threads.")
              : "",
            mcpRestricted
              ? mcpRestricted.length > 0
                ? tr("Only the allowed MCP servers load in new threads.")
                : tr("Every MCP server is blocked in new threads.")
              : "",
          ]
            .filter(Boolean)
            .join(" ")
      setDraft(null)
      setPristine(null)
      setSaved(
        tr("Saved. Start a new thread and pick it.{0}", scopeNote ? ` ${scopeNote}` : ""),
      )
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("save failed"))
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string) {
    setError("")
    setSaved("")
    setBusy(true)
    try {
      await api(`/api/personas/${encodeURIComponent(id)}`, { method: "DELETE" })
      if (draft?.id === id) {
        setDraft(null)
        setPristine(null)
      }
      setConfirmId("")
      setSaved(tr("Removed. Threads that used it fall back to Assistant."))
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("remove failed"))
    } finally {
      setBusy(false)
    }
  }

  const customCount = personas.filter(
    (persona) => !persona.builtin && !persona.plugin,
  ).length

  const lockedTitle =
    draft?.pluginName ?? (draft?.builtin ? tr("the desktop") : tr("the plugin"))

  return (
    <ConfigSection
      icon={<PersonIcon />}
      title={tr("Personalities")}
      description={tr("Pick a personality when starting a thread. Duplicate one to customize its instructions and choose which skills and MCP servers it can use.")}
      status={
        personas.length > 0
          ? {
              label: tr("{0} total · {1} custom", personas.length, customCount),
            }
          : null
      }
    >
      <Stack spacing={1.5} sx={{ position: "relative" }}>
        {error && !draft && !copy ? (
          <Alert severity="error">{error}</Alert>
        ) : null}
        {copy && (
          <AccessibleDialog open aria-labelledby={titleId} onClose={closeCopy}>
            <DialogTitle id={titleId}>{tr("Duplicate ")}{copy.source.name}</DialogTitle>
            <DialogContent>
              <Stack spacing={2}>
                {error && <Alert severity="error">{error}</Alert>}
                <Typography variant="body2">
                  {tr("Create an independent custom personality with the current scope. You can edit it after creation.")}
                </Typography>
                <TextField
                  autoFocus
                  disabled={busy}
                  label={tr("New ID")}
                  placeholder={tr.base === "fr" ? "mon-assistant" : "my-assistant"}
                  value={copy.slug}
                  onChange={(event) =>
                    setCopy({ ...copy, slug: event.currentTarget.value })
                  }
                />
                <Typography variant="caption">
                  {tr("Start with a lowercase letter or digit. Hyphens and underscores allowed. Maximum 48 characters.")}
                </Typography>
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button disabled={busy} onClick={closeCopy}>
                {tr("Cancel")}
              </Button>
              <Button
                variant="contained"
                disabled={
                  busy || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(copy.slug.trim())
                }
                onClick={() => void duplicate()}
              >
                {tr("Create copy")}
              </Button>
            </DialogActions>
          </AccessibleDialog>
        )}
        {saved ? <Alert severity="success">{saved}</Alert> : null}
        {loading && personas.length === 0 ? (
          <GhostCards />
        ) : personas.length === 0 ? (
          <EmptyState
            icon={<FaceIcon width={24} height={24} />}
            title={tr("No personalities yet")}
            subtext={tr("Add one below, or ask the bot to create one. Plugins can install their own.")}
          />
        ) : (
          personas.map((persona) => {
            const restricted = persona.skillsNone
              ? []
              : (persona.skillsEffective ?? null)
            const mcpRestricted = persona.mcpNone
              ? []
              : (persona.mcpEffective ?? null)
            const builtinExtras = (persona.skillsExtra ?? []).length
            const builtinMcpExtras = (persona.mcpExtra ?? []).length
            return (
              <ConfigItemCard
                key={persona.id}
                avatar={
                  persona.builtin ? (
                    <Tip title={tr("Built-in — scope extends with added skills, cannot be deleted")}>
                      <ItemAvatar tone="muted">
                        <LockIcon width={20} height={20} />
                      </ItemAvatar>
                    </Tip>
                  ) : (
                    <ItemAvatar tone={persona.plugin ? "secondary" : "primary"}>
                      {initial(persona.name)}
                    </ItemAvatar>
                  )
                }
                title={persona.name}
                badge={
                  <>
                    {persona.teamPack && <small>{tr("Équipe · ")}{persona.teamPack}</small>}
                    {persona.plugin ? (
                      <PluginBadge plugin={persona.plugin} />
                    ) : null}
                    {persona.builtin ? (
                      <Tip title={tr("Built-in — scope extends with added skills, cannot be deleted")}>
                        <LockIcon
                          width={16}
                          height={16}
                          style={{
                            color: "rgba(var(--text-main), 0.6)",
                            flexShrink: 0,
                          }}
                        />
                      </Tip>
                    ) : null}
                    {persona.builtin ? (
                      <>
                        {restricted ? null : persona.id === ASSISTANT_ID ? (
                          <Tip
                            title={
                              persona.skillsNone
                                ? tr("Every skill is blocked for this personality")
                                : tr("Every skill loads — seed, plugin, and custom")
                            }
                          >
                            <Chip
                              size="small"
                              variant="outlined"
                              sx={{ borderRadius: "8px", flexShrink: 0 }}
                            >
                              {persona.skillsNone
                                ? tr("Skills blocked")
                                : tr("All skills")}
                            </Chip>
                          </Tip>
                        ) : (
                          <Tip title={tr("Only the desktop's built-in skills load by default")}>
                            <Chip
                              size="small"
                              variant="outlined"
                              sx={{ borderRadius: "8px", flexShrink: 0 }}
                            >
                              {tr("Built-in skills")}
                              {builtinExtras ? ` +${builtinExtras}` : tr(" only")}
                            </Chip>
                          </Tip>
                        )}
                        {!mcpRestricted && (
                          <Tip title={tr("Servers not owned by a plugin, plus your additions")}>
                            <Chip
                              size="small"
                              variant="outlined"
                              sx={{ borderRadius: "8px", flexShrink: 0 }}
                            >
                              {tr("Non-plugin MCP")}
                              {builtinMcpExtras ? ` +${builtinMcpExtras}` : ""}
                            </Chip>
                          </Tip>
                        )}
                      </>
                    ) : (
                      <>
                        {!restricted && (
                          <Chip size="small" variant="outlined">
                            {tr("All skills")}
                          </Chip>
                        )}
                        {!mcpRestricted && (
                          <Chip size="small" variant="outlined">
                            {tr("All MCP")}
                          </Chip>
                        )}
                      </>
                    )}
                    {restricted ? (
                      <Tip
                        title={
                          restricted.length > 0
                            ? tr("Allowed skills: {0}", restricted.join(", "))
                            : tr("Every skill is blocked for this personality")
                        }
                      >
                        <Chip
                          size="small"
                          variant="outlined"
                          sx={{ borderRadius: "8px", flexShrink: 0 }}
                        >
                          {restricted.length === 0
                            ? tr("Skills blocked")
                            : tr("{0} skills only", restricted.length)}
                        </Chip>
                      </Tip>
                    ) : null}
                    {mcpRestricted ? (
                      <Tip
                        title={
                          mcpRestricted.length > 0
                            ? tr("Allowed MCP servers: {0}", mcpRestricted.join(", "))
                            : tr("Every MCP server is blocked for this personality")
                        }
                      >
                        <Chip
                          size="small"
                          variant="outlined"
                          sx={{ borderRadius: "8px", flexShrink: 0 }}
                        >
                          {mcpRestricted.length === 0
                            ? tr("MCP blocked")
                            : tr("{0} {1} only", mcpRestricted.length, mcpRestricted.length === 1
                                  ? (tr.base === "fr" ? "serveur" : "server")
                                  : (tr.base === "fr" ? "serveurs" : "servers"))}
                        </Chip>
                      </Tip>
                    ) : null}
                  </>
                }
                description={
                  persona.builtin
                    ? persona.instruction ||
                      tr("Default voice. No extra instructions.")
                    : persona.instruction ||
                      (restricted
                        ? scopedDescription(tr.base === "fr" ? "compétences" : "skills", restricted, tr)
                        : mcpRestricted
                          ? mcpRestricted.length > 0
                            ? scopedDescription(tr("MCP servers"), mcpRestricted, tr)
                            : tr("MCP is blocked for this personality")
                          : tr("Default voice. No extra instructions."))
                }
                pluginOwned={Boolean(persona.plugin)}
                actions={
                  <>
                    <Button
                      size="small"
                      variant="text"
                      disabled={busy}
                      onClick={() => {
                        setError("")
                        setSaved("")
                        setCopy({ source: persona, slug: "" })
                      }}
                    >
                      {tr("Duplicate")}
                    </Button>
                    {persona.builtin ? (
                      <Button
                        size="small"
                        variant="text"
                        disabled={busy}
                        onClick={() => openEdit(persona)}
                      >
                        {tr("Edit scope")}
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="small"
                          variant="text"
                          disabled={busy}
                          onClick={() => openEdit(persona)}
                        >
                          {persona.plugin ? tr("Edit scope & details") : tr("Edit")}
                        </Button>
                        <Button
                          size="small"
                          variant="text"
                          color="error"
                          disabled={busy}
                          onClick={() => {
                            if (confirmId === persona.id) {
                              void remove(persona.id)
                              return
                            }
                            setConfirmId(persona.id)
                          }}
                        >
                          {confirmId === persona.id
                            ? tr("Confirm delete")
                            : tr("Delete")}
                        </Button>
                      </>
                    )}
                  </>
                }
              />
            )
          })
        )}
        {draft ? (
          <AccessibleDialog
            open
            fullWidth
            scroll="paper"
            aria-labelledby={titleId}
            slotProps={{ paper: { sx: { maxWidth: 900, minWidth: "45%" } } }}
            onClose={() => {
              requestClose()
            }}
          >
            <DialogTitle id={titleId}>
              {draft.builtin
                ? tr("Scope for {0}", draft.name)
                : draft.id
                  ? tr("Edit personality")
                  : tr("New personality")}
            </DialogTitle>
            <DialogContent>
              <Stack spacing={2} sx={{ mt: 1 }}>
                {error ? <Alert severity="error">{error}</Alert> : null}
                {draft.builtin ? (
                  <Typography variant="caption" color="textSecondary">
                    {draft.id === ASSISTANT_ID
                      ? tr("Assistant defaults to all skills and non-plugin MCP servers. Add plugin servers or block either category.")
                      : tr("Defaults to built-in skills and non-plugin MCP servers. Add extras or block either category.")}
                  </Typography>
                ) : (
                  <>
                    <TextField
                      {...(!draft.id && tourTarget('persona.name'))}
                      label={tr("Name")}
                      value={draft.name}
                      placeholder={tr("Brand designer")}
                      onChange={(event) =>
                        setDraft({ ...draft, name: event.currentTarget.value })
                      }
                    />
                    <TextField
                      {...(!draft.id && tourTarget('persona.instructions'))}
                      label={tr("How to behave")}
                      value={draft.instruction}
                      multiline
                      rows={6}
                      placeholder={tr("Speak as a brand designer. Prefer concrete visual choices. Keep replies short.")}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          instruction: event.currentTarget.value,
                        })
                      }
                    />
                  </>
                )}
                <CatalogRecovery {...scope} subject={tr("du catalogue")} />
                <ScopePicker
                  sectionTitle={tr("Allowed skills")}
                  unrestrictedPlugin={
                    draft.pluginName !== null && draft.baseLocked === null
                  }
                  caption={
                    draft.builtin
                      ? draft.id === ASSISTANT_ID
                        ? tr("Every skill loads — seed, plugin, and custom. There is nothing to add; Block all skills turns skills off.")
                        : tr("Desktop built-in skills always load. Add plugin or custom skills on top.")
                      : draft.pluginName
                        ? tr("Select extra skills below. Locked skills come from the plugin.")
                        : tr("Empty means all skills. A restricted persona loads only the ones listed.")
                  }
                  filterLabel={tr("Search skills")}
                  allChip={tr("All skills")}
                  emptyBase={
                    draft.builtin
                      ? draft.id === ASSISTANT_ID
                        ? tr("All skills (loading the list…)")
                        : tr("Loading the desktop's built-in skills…")
                      : tr("All skills (no restriction declared)")
                  }
                  noMatch={tr("No skills match the filter.")}
                  loading={tr("Loading skills…")}
                  manualLabel={tr("Add skill by name")}
                  manualPlaceholder={tr("research")}
                  manualError={error}
                  entries={catalog?.skills ?? []}
                  dirs={catalog?.skillDirs ?? []}
                  max={64}
                  baseLocked={draft.baseLocked}
                  selected={
                    draft.baseLocked !== null
                      ? draft.extras
                      : (draft.skills ?? [])
                  }
                  catalogLoading={scope.status === "loading"}
                  catalogFailed={!catalog}
                  filter={filter}
                  manual={manualName}
                  lockedTitle={lockedTitle}
                  onFilter={setFilter}
                  onManual={setManualName}
                  onManualAdd={addManual}
                  onToggle={toggleSkill}
                  onToggleGroup={toggleSkillsGroup}
                  onClearAll={clearSkills}
                  noneChip={tr("Block all skills")}
                  noneActive={draft.skillsNone}
                  onBlockAll={toggleSkillsNone}
                />
                <ScopePicker
                  sectionTitle={tr("Allowed MCP servers")}
                  unrestrictedPlugin={
                    draft.pluginName !== null && draft.mcpBaseLocked === null
                  }
                  caption={
                    draft.builtin
                      ? tr("Desktop built-in MCP servers (the ones no plugin owns) always load. Add servers on top.")
                      : draft.pluginName
                        ? tr("Select extra MCP servers below. Locked servers come from the plugin.")
                        : tr("Empty means all servers. A restricted persona loads only the listed servers' tools.")
                  }
                  filterLabel={tr("Search servers")}
                  allChip={tr("All servers")}
                  emptyBase={
                    draft.builtin
                      ? tr("Loading the desktop's built-in MCP servers…")
                      : tr("No servers included. Only the servers you add will load.")
                  }
                  noMatch={tr("No servers match the filter.")}
                  loading={tr("Loading servers…")}
                  manualLabel={tr("Add server by name")}
                  manualPlaceholder="stock"
                  manualError=""
                  entries={catalog?.mcp ?? []}
                  dirs={catalog?.mcpDirs ?? []}
                  max={16}
                  runtimeEntry="openviking"
                  baseLocked={draft.mcpBaseLocked}
                  selected={
                    draft.mcpBaseLocked !== null
                      ? draft.mcpExtras
                      : (draft.mcp ?? [])
                  }
                  catalogLoading={scope.status === "loading"}
                  catalogFailed={!catalog}
                  filter={mcpFilter}
                  manual={manualMcp}
                  lockedTitle={lockedTitle}
                  onFilter={setMcpFilter}
                  onManual={setManualMcp}
                  onManualAdd={addManualMcp}
                  onToggle={toggleMcp}
                  onToggleGroup={toggleMcpGroup}
                  onClearAll={clearMcp}
                  noneChip={tr("Block all servers")}
                  noneActive={draft.mcpNone}
                  onBlockAll={toggleMcpNone}
                />
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button variant="text" disabled={busy} onClick={requestClose}>
                {tr("Cancel")}
              </Button>
              <Button
                {...(!draft.id && tourTarget('persona.save'))}
                variant="contained"
                disabled={
                  busy ||
                  (!draft.builtin &&
                    (!draft.name.trim() || !draft.instruction.trim()))
                }
                onClick={() => void save()}
              >
                {draft.builtin ? tr("Save scope") : tr("Save personality")}
              </Button>
            </DialogActions>
          </AccessibleDialog>
        ) : null}
        <Button
          variant="contained"
          disabled={busy || loading}
          data-ob-tour="persona.new"
          onClick={openNew}
        >
          {tr("Add personality")}
        </Button>
      </Stack>
    </ConfigSection>
  )
}
