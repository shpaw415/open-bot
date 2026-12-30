import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import Select from "@shpaw415/mui-lite/Select"
import Switch from "@shpaw415/mui-lite/Switch"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import { ConfigSection } from "./ConfigSection"
import { Chip } from "./chip"
import { confirmDiscard, snapshotDirty } from "./discard-guard"
import { CatalogRecovery, useEditorCatalog } from "./EditorCatalog"
import { readScopeCatalog, ScopePicker } from "./Personalities"
import {
  emptySandboxProfile,
  SANDBOX_EDIT_CAPS,
  sandboxTools,
  type SandboxProfile,
  type SandboxProfileEntry,
  sandboxModelLabel,
  sandboxProfileSummary,
} from "./sandbox"
import Stack from "./stack"
import TextField from "./TextField"
import { Tip } from "./Tip"

// Sandbox profile editor (docs/sandbox-threads-spec.md phase 2): the
// capability grant a sandbox thread launches with — model, skills, MCP
// servers, builtin tools, network, secrets, lifetime, and resource
// limits. The control plane owns validation; this editor mirrors its
// caps for immediate feedback and degrades to manual entry when the
// catalog cannot load.

/** Normalize a profile's model ref for the select: instance refs keep
 * their key, anything provider/model shaped becomes "broker". */
export function sandboxModelChoice(model: string | undefined): string {
  const ref = model?.trim() || "chat"
  if (ref === "chat" || ref === "small") return ref
  return "broker"
}

export function isBrokeredModelRef(model: string | undefined): boolean {
  return sandboxModelChoice(model) === "broker"
}

export function SandboxProfiles() {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const [profiles, setProfiles] = useState<SandboxProfileEntry[] | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [draft, setDraft] = useState<SandboxProfile | null>(null)
  const [draftId, setDraftId] = useState<string | null>(null)
  const [draftBuiltin, setDraftBuiltin] = useState(false)
  const [pristine, setPristine] = useState<Record<string, unknown> | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmId, setConfirmId] = useState("")
  const confirmTimer = useRef<number | null>(null)
  const titleId = useId()

  const load = useCallback(async () => {
    try {
      const body = await api<{ profiles?: SandboxProfileEntry[] }>(
        "/api/sandbox-profiles",
      )
      setProfiles(body.profiles ?? [])
      setError("")
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : liveText.current.tr("échec du chargement"))
    }
  }, [liveText])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(
    () => () => {
      if (confirmTimer.current !== null) clearTimeout(confirmTimer.current)
    },
    [],
  )

  function openEditor(
    entry: SandboxProfileEntry | null,
    preset?: SandboxProfile,
  ) {
    setError("")
    setNotice("")
    const profile = entry
      ? structuredClone(entry.profile)
      : preset
        ? { ...structuredClone(preset), name: "" }
        : emptySandboxProfile()
    setDraft(profile)
    setDraftId(entry && !entry.builtin ? entry.id : null)
    setDraftBuiltin(Boolean(entry?.builtin))
    setPristine(JSON.parse(JSON.stringify(profile)) as Record<string, unknown>)
  }

  /** Escape, backdrop and Cancel share this: real edits ask first. */
  function requestClose() {
    if (busy) return
    if (
      draft &&
      snapshotDirty(
        pristine,
        JSON.parse(JSON.stringify(draft)) as Record<string, unknown>,
      ) &&
      !confirmDiscard()
    )
      return
    setDraft(null)
    setDraftId(null)
    setDraftBuiltin(false)
  }

  function patchProfile(patch: Partial<SandboxProfile>) {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev))
  }

  async function save() {
    if (!draft) return
    setError("")
    setBusy(true)
    try {
      const payload = { ...draft, name: draft.name.trim() }
      if (draftId)
        await api(`/api/sandbox-profiles/${encodeURIComponent(draftId)}`, {
          method: "PUT",
          body: JSON.stringify({ profile: payload }),
        })
      else
        await api("/api/sandbox-profiles", {
          method: "POST",
          body: JSON.stringify({ profile: payload }),
        })
      setDraft(null)
      setDraftId(null)
      setDraftBuiltin(false)
      setNotice(tr("Profil « {0} » enregistré.", payload.name))
      await load()
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : tr("échec de la sauvegarde"),
      )
    } finally {
      setBusy(false)
    }
  }

  async function remove(entry: SandboxProfileEntry) {
    if (confirmId !== entry.id) {
      setConfirmId(entry.id)
      if (confirmTimer.current !== null) clearTimeout(confirmTimer.current)
      confirmTimer.current = window.setTimeout(() => setConfirmId(""), 4000)
      return
    }
    if (confirmTimer.current !== null) clearTimeout(confirmTimer.current)
    setConfirmId("")
    setBusy(true)
    setError("")
    try {
      await api(`/api/sandbox-profiles/${encodeURIComponent(entry.id)}`, {
        method: "DELETE",
      })
      setNotice(tr("Profil « {0} » supprimé.", entry.name))
      await load()
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : tr("échec de la suppression"),
      )
    } finally {
      setBusy(false)
    }
  }

  const entries = profiles ?? []
  const builtins = entries.filter((entry) => entry.builtin)
  const customs = entries.filter((entry) => !entry.builtin)

  function renderCard(entry: SandboxProfileEntry) {
    return (
      <Paper key={entry.id} variant="outlined" sx={{ p: 2 }}>
        <Stack spacing={1.5}>
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            justifyContent="space-between"
            sx={{ flexWrap: "wrap", gap: 1 }}
          >
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography variant="subtitle1">{entry.name}</Typography>
              {entry.builtin ? (
                <Tip title={tr("Intégré — se lit seulement, dupliquez-le pour l'adapter")}>
                  <Chip label={tr("intégré")} size="small" />
                </Tip>
              ) : null}
            </Stack>
            <Stack direction="row" spacing={1}>
              <Button
                size="small"
                disabled={busy}
                onClick={() => openEditor(entry)}
              >
                {entry.builtin ? tr("Voir") : tr("Modifier")}
              </Button>
              {entry.builtin ? null : (
                <Button
                  size="small"
                  color="error"
                  disabled={busy}
                  onClick={() => void remove(entry)}
                >
                  {confirmId === entry.id ? tr("Confirmer ?") : tr("Supprimer")}
                </Button>
              )}
            </Stack>
          </Stack>
          <Typography variant="body2" color="textSecondary">
            {sandboxProfileSummary(entry.profile, tr.fr)} ·{" "}
            {sandboxModelLabel(entry.profile.model, tr.fr)}
          </Typography>
          {entry.profile.instruction ? (
            <Typography
              variant="caption"
              color="textSecondary"
              sx={{ whiteSpace: "pre-wrap" }}
            >
              {entry.profile.instruction}
            </Typography>
          ) : null}
        </Stack>
      </Paper>
    )
  }

  return (
    <ConfigSection
      title={tr("Bac à sable")}
      description={tr("Un profil lance un fil dans un conteneur jetable. Vérifiez l’accès au réseau et aux secrets MCP avant de lancer le fil.")}
    >
      <Stack spacing={2}>
        {error && !draft ? <Alert severity="error">{error}</Alert> : null}
        {notice ? <Alert severity="success">{notice}</Alert> : null}
        {profiles === null ? (
          <Typography variant="body2" color="textSecondary">
            {tr("Chargement…")}
          </Typography>
        ) : (
          <>
            <Stack direction="row" sx={{ flexWrap: "wrap", gap: 1 }}>
              <Button
                variant="outlined"
                disabled={busy || draft !== null}
                data-ob-tour="sandbox.new"
                onClick={() => openEditor(null)}
              >
                {tr("Nouveau profil")}
              </Button>
              {builtins.map((entry) => (
                <Button
                  key={entry.id}
                  disabled={busy || !!draft}
                  onClick={() => openEditor(null, entry.profile)}
                >
                  {tr("Créer à partir de ")}{entry.name}
                </Button>
              ))}
            </Stack>
            <Stack spacing={1.5}>
              {[...builtins, ...customs].map(renderCard)}
            </Stack>
            <Typography variant="caption" color="textSecondary">
              {tr("Lancez un fil bac à sable depuis le composeur (menu « Bac à sable ») ou depuis l'agent avec ob-thread start --sandbox PROFIL.")}
            </Typography>
          </>
        )}
      </Stack>

      <AccessibleDialog
        open={draft !== null}
        fullWidth
        scroll="paper"
        aria-labelledby={titleId}
        slotProps={{ paper: { sx: { maxWidth: 900, minWidth: "45%" } } }}
        onClose={requestClose}
      >
        {draft ? (
          <SandboxProfileForm
            draft={draft}
            draftId={draftId}
            viewOnly={draftBuiltin}
            titleId={titleId}
            error={error}
            busy={busy}
            onClose={requestClose}
            onPatch={patchProfile}
            onSave={() => void save()}
          />
        ) : null}
      </AccessibleDialog>
    </ConfigSection>
  )
}

function SandboxProfileForm({
  draft,
  draftId,
  viewOnly,
  titleId,
  error,
  busy,
  onClose,
  onPatch,
  onSave,
}: {
  draft: SandboxProfile
  draftId: string | null
  viewOnly: boolean
  titleId: string
  error: string
  busy: boolean
  onClose: () => void
  onPatch: (patch: Partial<SandboxProfile>) => void
  onSave: () => void
}) {
  const { tr } = useDashboardText()
  const [listError, setListError] = useState("")
  const [skillFilter, setSkillFilter] = useState("")
  const scope = useEditorCatalog(draftId ?? "new", readScopeCatalog)
  const catalog = scope.data
  const [manualSkill, setManualSkill] = useState("")
  const [mcpFilter, setMcpFilter] = useState("")
  const [manualMcp, setManualMcp] = useState("")

  const modelChoice = sandboxModelChoice(draft.model)
  const brokered = modelChoice === "broker"
  const brokeredValue = isBrokeredModelRef(draft.model)
    ? (draft.model ?? "")
    : ""

  function toggleSkill(name: string) {
    if (draft.skills.includes(name))
      onPatch({ skills: draft.skills.filter((item) => item !== name) })
    else if (draft.skills.length >= SANDBOX_EDIT_CAPS.skillsMax)
      setListError(tr("Compétences : max {0}", SANDBOX_EDIT_CAPS.skillsMax))
    else {
      setListError("")
      onPatch({ skills: [...draft.skills, name] })
    }
  }

  function toggleSkillsGroup(names: string[], select: boolean) {
    if (!select) {
      onPatch({ skills: draft.skills.filter((name) => !names.includes(name)) })
      return
    }
    const adding = names.filter((name) => !draft.skills.includes(name))
    const room = SANDBOX_EDIT_CAPS.skillsMax - draft.skills.length
    if (adding.length > room) {
      setListError(tr("Compétences : max {0}", SANDBOX_EDIT_CAPS.skillsMax))
      return
    }
    setListError("")
    onPatch({ skills: [...draft.skills, ...adding] })
  }

  function toggleMcp(name: string) {
    if (draft.mcp.includes(name))
      onPatch({ mcp: draft.mcp.filter((item) => item !== name) })
    else if (draft.mcp.length >= SANDBOX_EDIT_CAPS.mcpMax)
      setListError(tr("Serveurs MCP : max {0}", SANDBOX_EDIT_CAPS.mcpMax))
    else {
      setListError("")
      onPatch({ mcp: [...draft.mcp, name] })
    }
  }

  function toggleMcpGroup(names: string[], select: boolean) {
    if (!select) {
      onPatch({ mcp: draft.mcp.filter((name) => !names.includes(name)) })
      return
    }
    const adding = names.filter((name) => !draft.mcp.includes(name))
    const room = SANDBOX_EDIT_CAPS.mcpMax - draft.mcp.length
    if (adding.length > room) {
      setListError(tr("Serveurs MCP : max {0}", SANDBOX_EDIT_CAPS.mcpMax))
      return
    }
    setListError("")
    onPatch({ mcp: [...draft.mcp, ...adding] })
  }

  function addManual(kind: "skills" | "mcp") {
    const raw = kind === "skills" ? manualSkill.trim() : manualMcp.trim()
    if (!raw) return
    const name = raw.toLowerCase()
    if (kind === "skills") {
      setManualSkill("")
      toggleSkill(name)
    } else {
      setManualMcp("")
      toggleMcp(name)
    }
  }

  const canSave =
    !busy &&
    !viewOnly &&
    draft.name.trim().length > 0 &&
    draft.name.trim().length <= SANDBOX_EDIT_CAPS.nameMax &&
    (!brokered ||
      /^[a-z0-9._-]+\/\S+$/.test(brokeredValue.trim().toLowerCase()))

  return (
    <>
      <DialogTitle id={titleId}>
        {viewOnly
          ? tr("Profil intégré « {0} »", draft.name)
          : draftId
            ? tr("Modifier le profil")
            : tr("Nouveau profil de bac à sable")}
      </DialogTitle>
      <DialogContent>
        <Paper
          variant="outlined"
          sx={{ p: 1.5, mb: 2, overflowWrap: "anywhere" }}
        >
          <Typography variant="subtitle2">
            {tr("Accès du profil · ")}{sandboxModelLabel(draft.model, tr.fr)}
          </Typography>
          <Typography variant="body2">
            {sandboxProfileSummary(draft, tr.fr)} ·{" "}
            {draft.mcpSecrets && draft.mcp.length
              ? tr("secrets MCP autorisés")
              : tr("sans secrets MCP")}
            <br />
            {tr("Outils :")}{" "}
            {sandboxTools(tr.fr).filter(
              ({ key }) =>
                key !== "task" &&
                draft.tools[key] &&
                (key !== "webfetch" || draft.network === "on"),
            )
              .map(({ key }) => key)
              .join(", ") || "aucun"}
            <br />
            {draft.ttlMinutes}{tr(" min maximum · ")}{draft.idleMinutes}{tr(" min d’inactivité · ")}{draft.limits.memoryMb}{tr(" Mo · ")}{draft.limits.cpus} CPU
            · {draft.limits.pids}{tr(" processus · ")}{draft.limits.steps}{tr(" étapes")}
          </Typography>
          <Typography variant="caption">
            {tr("Une personnalité peut restreindre ces accès. Hors ligne, les serveurs MCP distants sont indisponibles.")}
          </Typography>
        </Paper>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {error ? <Alert severity="error">{error}</Alert> : null}
          {viewOnly ? (
            <Alert severity="info">
              {tr("Les profils intégrés se lisent seulement — « Nouveau profil » part de zéro pour en adapter un.")}
            </Alert>
          ) : null}
          <TextField
            {...(!draftId && tourTarget('sandbox.name'))}
            label={tr("Nom (max {0})", SANDBOX_EDIT_CAPS.nameMax)}
            value={draft.name}
            placeholder={tr.fr ? "recherche-non-fiable" : "untrusted-search"}
            disabled={busy || viewOnly}
            onChange={(event) => onPatch({ name: event.currentTarget.value })}
          />
          <Select
            name="sandbox-model"
            label={tr("Modèle")}
            value={modelChoice}
            disabled={busy || viewOnly}
            onSelect={(value) => {
              if (value === "chat" || value === "small")
                onPatch({ model: value })
              else onPatch({ model: "" })
            }}
          >
            <option value="chat">{tr("Modèle de l'instance (chat)")}</option>
            <option value="small">{tr("Modèle de l'instance (small)")}</option>
            <option value="broker">{tr("Clé du coffre (fournisseur/modèle)")}</option>
          </Select>
          {brokered ? (
            <TextField
              label={tr("Fournisseur/modèle")}
              value={brokeredValue}
              placeholder="xai/grok-4.5"
              disabled={busy || viewOnly}
              onChange={(event) =>
                onPatch({ model: event.currentTarget.value })
              }
            />
          ) : null}
          <Typography variant="caption" color="textSecondary">
            {brokered
              ? tr("Le plan de contrôle appelle le fournisseur avec votre clé du coffre — la clé n'entre jamais dans le conteneur. Fournisseurs : openai, xai, openrouter, google.")
              : tr("Le fil tourne sur le modèle de conversation de l'instance.")}
          </Typography>
          <TextField
            label={tr("Consigne du profil (max {0})", SANDBOX_EDIT_CAPS.instructionMax)}
            value={draft.instruction}
            multiline
            rows={4}
            placeholder={tr("Examine les fichiers copiés et résume sans exécuter de code.")}
            disabled={busy || viewOnly}
            onChange={(event) =>
              onPatch({ instruction: event.currentTarget.value })
            }
          />
          <CatalogRecovery {...scope} subject={tr("du catalogue")} />
          <ScopePicker
            sectionTitle={tr("Compétences autorisées")}
            caption={tr("Seules les compétences listées sont copiées dans le conteneur. Vide = aucune.")}
            filterLabel={tr("Chercher une compétence")}
            allChip={tr("Toutes")}
            emptyBase={tr("Aucune compétence (bac à sable minimal)")}
            noMatch={tr("Aucune compétence ne correspond.")}
            loading={tr("Chargement des compétences…")}
            manualLabel={tr("Ajouter par nom")}
            manualPlaceholder={tr("research")}
            manualError={listError}
            entries={catalog?.skills ?? []}
            dirs={catalog?.skillDirs ?? []}
            max={SANDBOX_EDIT_CAPS.skillsMax}
            baseLocked={null}
            selected={draft.skills}
            catalogLoading={scope.status === "loading"}
            catalogFailed={!catalog}
            filter={skillFilter}
            manual={manualSkill}
            lockedTitle=""
            onFilter={setSkillFilter}
            onManual={setManualSkill}
            onManualAdd={() => addManual("skills")}
            onToggle={toggleSkill}
            onToggleGroup={toggleSkillsGroup}
            onClearAll={() => onPatch({ skills: [] })}
          />
          <ScopePicker
            sectionTitle={tr("Serveurs MCP autorisés")}
            caption={tr("Seuls les serveurs listés tournent dans le conteneur. Un serveur distant exige le réseau.")}
            filterLabel={tr("Chercher un serveur")}
            allChip={tr("Tous")}
            emptyBase={tr("Aucun serveur MCP")}
            noMatch={tr("Aucun serveur ne correspond.")}
            loading={tr("Chargement des serveurs…")}
            manualLabel={tr("Ajouter par nom")}
            manualPlaceholder="stock"
            manualError={listError}
            entries={catalog?.mcp ?? []}
            dirs={catalog?.mcpDirs ?? []}
            max={SANDBOX_EDIT_CAPS.mcpMax}
            baseLocked={null}
            selected={draft.mcp}
            catalogLoading={scope.status === "loading"}
            catalogFailed={!catalog}
            filter={mcpFilter}
            manual={manualMcp}
            lockedTitle=""
            onFilter={setMcpFilter}
            onManual={setManualMcp}
            onManualAdd={() => addManual("mcp")}
            onToggle={toggleMcp}
            onToggleGroup={toggleMcpGroup}
            onClearAll={() => onPatch({ mcp: [] })}
          />
          <Stack spacing={1}>
            <Typography variant="subtitle2">{tr("Outils intégrés")}</Typography>
            {sandboxTools(tr.fr).map((tool) => (
              <Stack
                key={tool.key}
                direction="row"
                spacing={2}
                alignItems="center"
                justifyContent="space-between"
              >
                <Box>
                  <Typography variant="body2">{tool.label}</Typography>
                  <Typography variant="caption" color="textSecondary">
                    {tool.hint}
                  </Typography>
                </Box>
                <Switch
                  checked={draft.tools[tool.key]}
                  disabled={busy || tool.key === "task" || viewOnly}
                  onChange={(event) =>
                    onPatch({
                      tools: {
                        ...draft.tools,
                        [tool.key]: event.currentTarget.checked,
                      },
                    })
                  }
                />
              </Stack>
            ))}
          </Stack>
          <Select
            name="sandbox-network"
            label={tr("Réseau")}
            value={draft.network}
            disabled={busy || viewOnly}
            onSelect={(value) =>
              onPatch({ network: value === "on" ? "on" : "off" })
            }
          >
            <option value="off">{tr("Hors ligne (réseau interne uniquement)")}</option>
            <option value="on">{tr("Internet autorisé")}</option>
          </Select>
          {draft.network === "on" ? (
            <Alert severity="warning">
              {tr("Réseau ouvert : l'invite non fiable peut joindre Internet (et en extraire des données). Un serveur MCP distant l'exige.")}
            </Alert>
          ) : null}
          <Stack
            direction="row"
            spacing={2}
            alignItems="center"
            justifyContent="space-between"
          >
            <Box>
              <Typography variant="body2">
                {tr("Secrets MCP dans le conteneur")}
              </Typography>
              <Typography variant="caption" color="textSecondary">
                {tr("Copie les en-têtes et clés des serveurs MCP dans le bac à sable.")}
              </Typography>
            </Box>
            <Switch
              checked={draft.mcpSecrets}
              disabled={busy || viewOnly}
              onChange={(event) =>
                onPatch({ mcpSecrets: event.currentTarget.checked })
              }
            />
          </Stack>
          {draft.mcpSecrets ? (
            <Alert severity="warning">
              {tr("Tout secret présent dans le conteneur est lisible par l'invite non fiable — n'activez que pour des serveurs sans valeur sensible.")}
            </Alert>
          ) : null}
          <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap", gap: 2 }}>
            <TextField
              {...(!draftId && tourTarget('sandbox.lifetime'))}
              label={tr("Durée de vie (min)")}
              type="number"
              value={draft.ttlMinutes}
              disabled={busy || viewOnly}
              onChange={(event) =>
                onPatch({ ttlMinutes: Number(event.currentTarget.value) || 0 })
              }
            />
            <TextField
              label={tr("Inactivité avant arrêt (min)")}
              type="number"
              value={draft.idleMinutes}
              disabled={busy || viewOnly}
              onChange={(event) =>
                onPatch({ idleMinutes: Number(event.currentTarget.value) || 0 })
              }
            />
          </Stack>
          <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap", gap: 2 }}>
            <TextField
              label={tr("Mémoire (Mo)")}
              type="number"
              value={draft.limits.memoryMb}
              disabled={busy || viewOnly}
              onChange={(event) =>
                onPatch({
                  limits: {
                    ...draft.limits,
                    memoryMb: Number(event.currentTarget.value) || 0,
                  },
                })
              }
            />
            <TextField
              label={tr("CPU (cœurs)")}
              type="number"
              value={draft.limits.cpus}
              disabled={busy || viewOnly}
              onChange={(event) =>
                onPatch({
                  limits: {
                    ...draft.limits,
                    cpus: Number(event.currentTarget.value) || 0,
                  },
                })
              }
            />
            <TextField
              label={tr("Processus max")}
              type="number"
              value={draft.limits.pids}
              disabled={busy || viewOnly}
              onChange={(event) =>
                onPatch({
                  limits: {
                    ...draft.limits,
                    pids: Number(event.currentTarget.value) || 0,
                  },
                })
              }
            />
            <TextField
              label={tr("Étapes max")}
              type="number"
              value={draft.limits.steps}
              disabled={busy || viewOnly}
              onChange={(event) =>
                onPatch({
                  limits: {
                    ...draft.limits,
                    steps: Number(event.currentTarget.value) || 0,
                  },
                })
              }
            />
          </Stack>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="text" disabled={busy} onClick={onClose}>
          {viewOnly ? tr("Fermer") : tr("Annuler")}
        </Button>
        {viewOnly ? null : (
          <Button {...(!draftId && tourTarget('sandbox.save'))} disabled={!canSave} onClick={onSave}>
            {busy ? tr("Enregistrement…") : tr("Enregistrer")}
          </Button>
        )}
      </DialogActions>
    </>
  )
}
