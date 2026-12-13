import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Select from "@shpaw415/mui-lite/Select"
import TextField from "@shpaw415/mui-lite/TextField"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useState } from "react"
import { api, type Me } from "./api"
import { Backup } from "./Backup"
import { ConfigSection } from "./ConfigSection"
import { CustomSkills } from "./CustomSkills"
import { effortLabel, effortOptions } from "./chat-controls"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import { Endpoints } from "./Endpoints"
import { Hardware } from "./Hardware"
import { useMobile } from "./hooks"
import { ImageProvider } from "./ImageProvider"
import {
  ArrowBackIcon,
  BackupIcon,
  BugReportIcon,
  ChatIcon,
  ComputerIcon,
  ExtensionIcon,
  HubIcon,
  ImageIcon,
  KeyIcon,
  LockIcon,
  LockResetIcon,
  MemoryIcon,
  MicIcon,
  NavigationIcon,
  PersonIcon,
  ProcessesIcon,
  PsychologyIcon,
  PublicIcon,
  ScheduleIcon,
  SecurityIcon,
  TranslateIcon,
  VpnKeyIcon,
} from "./icons"
import { KeyVault } from "./KeyVault"
import { McpView } from "./McpView"
import { Model3dProvider } from "./Model3dProvider"
import { ModelSelect } from "./ModelSelect"
import { Personalities } from "./Personalities"
import { Plugins } from "./Plugins"
import { Processes } from "./Processes"
import { Providers } from "./Providers"
import { Reports } from "./Reports"
import { CONFIG_GROUPS, CONFIG_TAB_LABELS, type ConfigTab } from "./routes"
import { SandboxProfiles } from "./SandboxProfiles"
import { System1 } from "./System1"
import Stack from "./stack"
import { TwoFactor } from "./TwoFactor"
import { useTeamMode } from "./team"
import { QuotaMeter } from "./team-quota"
import { CONFIG_CHAT } from "./texts"
import { VideoProvider } from "./VideoProvider"
import { VikingHealth } from "./VikingHealth"
import { VikingModels } from "./VikingModels"
import { VoiceProvider } from "./VoiceProvider"
import { Watchdog } from "./Watchdog"

type Model = {
  providerID: string
  modelID: string
  name?: string
  variants?: string[]
}

const TAB_ICONS: Record<ConfigTab, React.ReactNode> = {
  providers: <VpnKeyIcon />,
  keys: <KeyIcon />,
  chat: <ChatIcon />,
  memory: <MemoryIcon />,
  nav: <NavigationIcon />,
  media: <ImageIcon />,
  voice: <MicIcon />,
  language: <TranslateIcon />,
  personas: <PersonIcon />,
  skills: <ExtensionIcon />,
  plugins: <ExtensionIcon />,
  mcp: <HubIcon />,
  endpoints: <PublicIcon />,
  backup: <BackupIcon />,
  hardware: <ComputerIcon />,
  processes: <ProcessesIcon />,
  reports: <BugReportIcon />,
  security: <SecurityIcon />,
  sandbox: <LockIcon />,
  account: <LockResetIcon />,
}

/** One short line per section — what it decides, not an app inventory. */
const TAB_DESCRIPTIONS: Record<ConfigTab, string> = {
  providers: "Les services de modèles que cet environnement peut utiliser.",
  keys: "Clés partagées des services et clés des extensions.",
  chat: "Modèle par défaut et profondeur de réflexion de chaque réponse.",
  memory: "Modèles de mémoire de l’assistant (embeddings et langue).",
  nav: "Le modèle de décision rapide qui guide le navigateur.",
  media: "Services de génération d’images, vidéos et modèles 3D.",
  voice: "Dictée vocale et lecture à voix haute dans les conversations.",
  language:
    "La langue des extensions installées — le tableau de bord la suivra aussi.",
  personas: "Personnalités avec lesquelles les conversations démarrent.",
  skills: "Packs d’instructions supplémentaires pour l’assistant.",
  plugins: "Extensions installées, marketplace et politique d’installation.",
  mcp: "Serveurs MCP auxquels l’assistant se connecte.",
  endpoints: "URL publiques qui joignent les pages des extensions.",
  backup: "Instantanés et restauration de cette instance.",
  hardware: "Disque, mémoire et processeur de l’environnement.",
  processes: "Processus de fond lancés par l’assistant — suivi et arrêt.",
  reports: "Bogues et frictions signalés par l’assistant.",
  security: "La protection qui surveille les échanges du modèle.",
  sandbox:
    "Profils de conteneurs jetables pour les invites non fiables — compétences, outils et réseau choisis.",
  account:
    "Double authentification à la connexion : application d’authentification, passkeys et codes de récupération.",
}

function DefaultModelSection({
  me,
  onChanged,
  locked,
}: {
  me: Me
  onChanged: () => void
  locked: boolean
}) {
  const [models, setModels] = useState<Model[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [selected, setSelected] = useState(
    me.model?.providerID && me.model.modelID
      ? `${me.model.providerID}/${me.model.modelID}`
      : "",
  )
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  // Dirty = differs from the last saved value. Toggling back to the saved
  // model goes clean again; a failed save stays dirty because the saved
  // value never moved. The shell's registry (internal nav + beforeunload)
  // picks the flag up via useDirtyFlag.
  const savedSelection =
    me.model?.providerID && me.model.modelID
      ? `${me.model.providerID}/${me.model.modelID}`
      : ""
  const dirty = !loading && selected !== savedSelection
  useDirtyFlag(dirty)

  const loadModels = useCallback(async () => {
    setError("")
    setLoading(true)
    try {
      const body = await api<{ models?: Model[] }>("/api/models")
      setModels(
        (body.models ?? []).filter((item) => item.providerID && item.modelID),
      )
    } catch (caught) {
      setModels([])
      setError(
        caught instanceof Error ? caught.message : "failed to load models",
      )
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadModels()
  }, [loadModels])

  async function save() {
    setError("")
    setSaved(false)
    const split = selected.indexOf("/")
    const providerID = split > 0 ? selected.slice(0, split) : ""
    const modelID = split > 0 ? selected.slice(split + 1) : ""
    if (!providerID || !modelID) {
      setError("pick a model first")
      return
    }
    setSaving(true)
    try {
      await api("/api/model", {
        method: "PUT",
        body: JSON.stringify({ providerID, modelID }),
      })
      setSaved(true)
      onChanged()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "save failed")
    } finally {
      setSaving(false)
    }
  }

  const shortLabel = selected ? (selected.split("/").pop() ?? selected) : ""

  return (
    <ConfigSection
      icon={<ChatIcon />}
      title={CONFIG_CHAT.modelTitle}
      description={
        locked ? CONFIG_CHAT.modelLocked : CONFIG_CHAT.modelDescription
      }
      status={
        locked
          ? { label: CONFIG_CHAT.locked, color: "warning" }
          : selected
            ? { label: shortLabel, color: "primary" }
            : models.length > 0
              ? { label: CONFIG_CHAT.notSet }
              : null
      }
    >
      <Stack spacing={1.5}>
        {error ? <Alert severity="error">{error}</Alert> : null}
        {saved ? (
          <Alert severity="success">{CONFIG_CHAT.savedModel}</Alert>
        ) : null}
        {loading && models.length === 0 ? (
          <Stack spacing={1} aria-busy="true">
            <Box className="ob-skeleton" sx={{ height: 40 }} />
            <output className="ob-sr-status">
              {CONFIG_CHAT.loadingModels}
            </output>
          </Stack>
        ) : (
          <ModelSelect
            name="default-model"
            label={CONFIG_CHAT.modelLabel}
            models={models}
            value={selected}
            disabled={models.length === 0 || locked}
            userId={me.id}
            onSelect={(value) => {
              setSelected(value)
              setSaved(false)
            }}
          />
        )}
        {locked ? (
          <Typography variant="caption" color="textSecondary">
            {CONFIG_CHAT.modelLockedHint}
          </Typography>
        ) : (
          <Stack direction="row" spacing={1}>
            <Button
              variant="contained"
              disabled={saving || !selected}
              onClick={() => void save()}
            >
              {saving ? CONFIG_CHAT.saving : CONFIG_CHAT.saveModel}
            </Button>
            {dirty && !saving ? (
              <Chip size="small" variant="outlined" color="warning">
                {CONFIG_CHAT.unsaved}
              </Chip>
            ) : null}
            <Button
              variant="text"
              disabled={loading}
              onClick={() => void loadModels()}
            >
              {CONFIG_CHAT.reloadList}
            </Button>
          </Stack>
        )}
        {!selected && models.length > 0 ? (
          <Typography variant="caption" color="textSecondary">
            {CONFIG_CHAT.noDefaultYet}
          </Typography>
        ) : null}
      </Stack>
    </ConfigSection>
  )
}

function ThinkingEffortSection({
  me,
  onChanged,
}: {
  me: Me
  onChanged: () => void
}) {
  const [models, setModels] = useState<Model[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [effort, setEffort] = useState(me.model?.thinkingEffort ?? "")
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  // Same compare-with-saved rule as the model section; the shell registry
  // (internal nav + beforeunload) picks this up via useDirtyFlag.
  const savedEffort = me.model?.thinkingEffort ?? ""
  const effortDirty = !loading && effort !== savedEffort
  useDirtyFlag(effortDirty)
  const loadModels = useCallback(async () => {
    setError("")
    setLoading(true)
    try {
      const body = await api<{ models?: Model[] }>("/api/models")
      setModels(
        (body.models ?? []).filter((item) => item.providerID && item.modelID),
      )
    } catch (caught) {
      setModels([])
      setError(
        caught instanceof Error ? caught.message : "failed to load models",
      )
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadModels()
  }, [loadModels])

  // A default-model change can drop an effort the new model does not support;
  // follow the server value when it moves.
  useEffect(() => {
    setEffort(me.model?.thinkingEffort ?? "")
  }, [me.model?.thinkingEffort])

  const selectedKey =
    me.model?.providerID && me.model.modelID
      ? `${me.model.providerID}/${me.model.modelID}`
      : ""
  const variants =
    models.find((item) => `${item.providerID}/${item.modelID}` === selectedKey)
      ?.variants ?? []
  const options = effortOptions(variants, effort)

  async function save() {
    setError("")
    setSaved(false)
    setSaving(true)
    try {
      await api("/api/thinking", {
        method: "PUT",
        body: JSON.stringify({ effort }),
      })
      setSaved(true)
      onChanged()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "save failed")
    } finally {
      setSaving(false)
    }
  }

  return (
    <ConfigSection
      icon={<PsychologyIcon />}
      title={CONFIG_CHAT.effortTitle}
      description={CONFIG_CHAT.effortDescription}
      status={
        effort
          ? { label: effortLabel(effort), color: "primary" }
          : variants.length > 0
            ? { label: CONFIG_CHAT.effortModelDefault }
            : null
      }
    >
      <Stack spacing={1.5}>
        {error ? <Alert severity="error">{error}</Alert> : null}
        {saved ? (
          <Alert severity="success">{CONFIG_CHAT.savedEffort}</Alert>
        ) : null}
        {!selectedKey ? (
          <Typography variant="body2" color="textSecondary">
            {CONFIG_CHAT.effortPickModelFirst}
          </Typography>
        ) : loading && models.length === 0 ? (
          <Stack spacing={1} aria-busy="true">
            <Box className="ob-skeleton" sx={{ height: 40 }} />
            <output className="ob-sr-status">
              {CONFIG_CHAT.loadingModels}
            </output>
          </Stack>
        ) : options.length === 0 ? (
          <Typography variant="body2" color="textSecondary">
            {CONFIG_CHAT.effortNoVariants}
          </Typography>
        ) : (
          <Select
            name="thinking-effort"
            label={CONFIG_CHAT.effortTitle}
            value={effort}
            onSelect={(value: string) => {
              setEffort(value)
              setSaved(false)
            }}
          >
            {options.map((variant) => (
              <option key={variant} value={variant}>
                {variant === ""
                  ? CONFIG_CHAT.effortModelDefault
                  : effortLabel(variant)}
              </option>
            ))}
          </Select>
        )}
        <Stack direction="row" spacing={1}>
          <Button
            variant="contained"
            disabled={saving || !selectedKey || options.length === 0}
            onClick={() => void save()}
          >
            {saving ? CONFIG_CHAT.saving : CONFIG_CHAT.saveEffort}
          </Button>
          {effortDirty && !saving ? (
            <Chip size="small" variant="outlined" color="warning">
              {CONFIG_CHAT.unsaved}
            </Chip>
          ) : null}
          <Button
            variant="text"
            disabled={loading}
            onClick={() => void loadModels()}
          >
            {CONFIG_CHAT.reloadList}
          </Button>
        </Stack>
      </Stack>
    </ConfigSection>
  )
}

function StepCapSection({ me, onChanged }: { me: Me; onChanged: () => void }) {
  const defaultCap = me.agentStepCapDefault ?? 512
  const savedValue = me.agentStepCap != null ? String(me.agentStepCap) : ""
  const [value, setValue] = useState(savedValue)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState("")
  const dirty = value.trim() !== savedValue
  useDirtyFlag(dirty)

  useEffect(() => {
    setValue(me.agentStepCap != null ? String(me.agentStepCap) : "")
  }, [me.agentStepCap])

  async function save() {
    setError("")
    setSaved(false)
    const trimmed = value.trim()
    let stepCap: number | null = null
    if (trimmed !== "") {
      const parsed = Number(trimmed)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100000) {
        setError(CONFIG_CHAT.stepCapInvalid)
        return
      }
      stepCap = parsed
    }
    setSaving(true)
    try {
      await api("/api/agent-cap", {
        method: "PUT",
        body: JSON.stringify({ stepCap }),
      })
      setSaved(true)
      onChanged()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "save failed")
    } finally {
      setSaving(false)
    }
  }

  const effective =
    value.trim() === "" ? defaultCap : Number(value) || defaultCap

  return (
    <ConfigSection
      icon={<PsychologyIcon />}
      title={CONFIG_CHAT.stepCapTitle}
      description={CONFIG_CHAT.stepCapDescription}
      status={{ label: String(effective), color: "primary" }}
    >
      <Stack spacing={1.5}>
        {error ? <Alert severity="error">{error}</Alert> : null}
        {saved ? (
          <Alert severity="success">{CONFIG_CHAT.stepCapSaved}</Alert>
        ) : null}
        <TextField
          label={CONFIG_CHAT.stepCapLabel}
          type="number"
          value={value}
          placeholder={CONFIG_CHAT.stepCapPlaceholder}
          onChange={(event) => {
            setValue(event.currentTarget.value)
            setSaved(false)
          }}
          sx={{ maxWidth: 220 }}
        />
        <Stack direction="row" spacing={1}>
          <Button
            variant="contained"
            disabled={saving || !dirty}
            onClick={() => void save()}
          >
            {saving ? CONFIG_CHAT.saving : CONFIG_CHAT.saveStepCap}
          </Button>
          {dirty && !saving ? (
            <Chip size="small" variant="outlined" color="warning">
              {CONFIG_CHAT.unsaved}
            </Chip>
          ) : null}
        </Stack>
        <Typography variant="caption" color="textSecondary">
          {CONFIG_CHAT.stepCapHint}
        </Typography>
      </Stack>
    </ConfigSection>
  )
}

const LANGUAGE_OPTIONS = [
  { value: "en", label: "English" },
  { value: "fr", label: "Français" },
]

function LanguageSection({ me, onChanged }: { me: Me; onChanged: () => void }) {
  const [selected, setSelected] = useState(me.language)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState("")
  // Dirty = differs from the last saved value; toggling back goes clean.
  const dirty = selected !== me.language
  useDirtyFlag(dirty)

  async function save() {
    setError("")
    setSaved(false)
    setSaving(true)
    try {
      await api("/api/language", {
        method: "PUT",
        body: JSON.stringify({ language: selected }),
      })
      setSaved(true)
      onChanged()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "save failed")
    } finally {
      setSaving(false)
    }
  }

  return (
    <ConfigSection
      icon={<TranslateIcon />}
      title="Langue"
      description="Appliquée aux extensions installées — leurs pages, outils et mentions. Le tableau de bord utilisera la même langue."
      status={{
        label:
          LANGUAGE_OPTIONS.find((option) => option.value === selected)?.label ??
          selected,
        color: "primary",
      }}
    >
      <Stack spacing={1.5}>
        {error ? <Alert severity="error">{error}</Alert> : null}
        {saved ? (
          <Alert severity="success">
            Langue enregistrée. Les extensions la reçoivent à la prochaine
            synchronisation.
          </Alert>
        ) : null}
        <Select
          name="instance-language"
          label="Langue"
          value={selected}
          onSelect={(value: string) => {
            setSelected(value)
            setSaved(false)
          }}
        >
          {LANGUAGE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
        <Stack direction="row" spacing={1}>
          <Button
            variant="contained"
            disabled={saving || !dirty}
            onClick={() => void save()}
          >
            {saving ? "Enregistrement…" : "Enregistrer"}
          </Button>
          {dirty && !saving ? (
            <Chip size="small" variant="outlined" color="warning">
              non enregistré
            </Chip>
          ) : null}
        </Stack>
        <Typography variant="caption" color="textSecondary">
          Les pages d’extensions déjà ouvertes prennent la langue au prochain
          chargement.
        </Typography>
      </Stack>
    </ConfigSection>
  )
}

function renderSection(
  tab: ConfigTab,
  me: Me,
  onChanged: () => void,
  readOnly: boolean,
  lockedModel: boolean,
) {
  switch (tab) {
    case "providers":
      return <Providers />
    case "keys":
      return (
        <>
          <QuotaMeter />
          <KeyVault isAdmin={me.role === "admin"} />
        </>
      )
    case "chat":
      return (
        <>
          <DefaultModelSection
            me={me}
            onChanged={onChanged}
            locked={lockedModel}
          />
          <ThinkingEffortSection me={me} onChanged={onChanged} />
          <StepCapSection me={me} onChanged={onChanged} />
        </>
      )
    case "memory":
      return (
        <>
          <VikingHealth />
          <VikingModels endpoint="/api/viking" />
        </>
      )
    case "nav":
      return <System1 />
    case "media":
      return (
        <>
          <ImageProvider readOnly={readOnly} />
          <VideoProvider readOnly={readOnly} />
          <Model3dProvider readOnly={readOnly} />
        </>
      )
    case "voice":
      return <VoiceProvider />
    case "language":
      return <LanguageSection me={me} onChanged={onChanged} />
    case "personas":
      return <Personalities />
    case "skills":
      return <CustomSkills />
    case "backup":
      return <Backup me={me} />
    case "plugins":
      return <Plugins isAdmin={me.role === "admin"} />
    case "mcp":
      return <McpView />
    case "endpoints":
      return <Endpoints />
    case "hardware":
      return <Hardware />
    case "processes":
      return <Processes />
    case "reports":
      return <Reports />
    case "security":
      return <Watchdog />
    case "sandbox":
      return <SandboxProfiles />
    case "account":
      return <TwoFactor />
  }
}

export function Config({
  me,
  tab,
  onTab,
  onChanged,
}: {
  me: Me
  /** Active section from the URL; "" only on the mobile group list. */
  tab: ConfigTab | ""
  onTab: (next: ConfigTab | "") => void
  onChanged: () => void
}) {
  const mobile = useMobile()
  const team = useTeamMode()
  const readOnly = team.mode === "team" && me.role !== "admin"
  const [group, setGroup] = useState<string>(CONFIG_GROUPS[0]?.key ?? "ai")

  if (!tab) {
    // The goal-oriented summary on every screen size: pick a group, then a
    // section — 16 flat entries never help anyone choose. Direct section
    // URLs keep working and the desktop sidebar mirrors these groups.
    return (
      <Box className="ob-scroll ob-view-enter">
        <Stack
          spacing={1.5}
          sx={{ p: 1.5, maxWidth: 640, width: "100%", mx: "auto" }}
        >
          <Stack spacing={0.25}>
            <Typography variant="h6" component="h1">
              Paramètres
            </Typography>
            <Typography variant="body2" color="textSecondary">
              Choisissez un groupe, puis une section.
            </Typography>
          </Stack>
          <Select
            name="config-group"
            label="Groupe"
            value={group}
            onSelect={(value: string) => setGroup(value)}
          >
            {CONFIG_GROUPS.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {entry.label}
              </option>
            ))}
          </Select>
          {(CONFIG_GROUPS.find((entry) => entry.key === group)?.tabs ?? []).map(
            (entry) =>
              entry === "cron" ? (
                <Button
                  key={entry}
                  variant="outlined"
                  startIcon={<ScheduleIcon />}
                  onClick={() => onTab("cron" as ConfigTab)}
                  sx={{ justifyContent: "flex-start" }}
                >
                  {CONFIG_TAB_LABELS[entry]}
                </Button>
              ) : (
                <Button
                  key={entry}
                  variant="outlined"
                  startIcon={TAB_ICONS[entry]}
                  onClick={() => onTab(entry)}
                  sx={{ justifyContent: "flex-start" }}
                >
                  <Stack sx={{ alignItems: "flex-start" }}>
                    <Typography variant="subtitle2" component="span">
                      {CONFIG_TAB_LABELS[entry]}
                    </Typography>
                    <Typography
                      variant="caption"
                      color="textSecondary"
                      component="span"
                      sx={{ whiteSpace: "normal", textAlign: "left" }}
                    >
                      {TAB_DESCRIPTIONS[entry]}
                    </Typography>
                  </Stack>
                </Button>
              ),
          )}
        </Stack>
      </Box>
    )
  }

  const activeTab: ConfigTab = (tab || "chat") as ConfigTab

  return (
    <Box className="ob-scroll ob-view-enter">
      <Stack
        spacing={2}
        sx={{ p: mobile ? 1.5 : 2, maxWidth: 1024, mx: "auto", width: "100%" }}
      >
        <Stack direction="row" spacing={1} alignItems="center">
          {mobile ? (
            <IconButton
              size="small"
              aria-label="Retour aux sections des paramètres"
              onClick={() => onTab("")}
            >
              <ArrowBackIcon />
            </IconButton>
          ) : null}
          <Stack spacing={0.25} sx={{ minWidth: 0 }}>
            <Typography
              variant="h6"
              component="h1"
              sx={{ whiteSpace: "nowrap" }}
            >
              {CONFIG_TAB_LABELS[activeTab]}
            </Typography>
            <Typography variant="body2" color="textSecondary">
              {TAB_DESCRIPTIONS[activeTab]}
            </Typography>
          </Stack>
        </Stack>
        {renderSection(
          activeTab,
          me,
          onChanged,
          readOnly,
          // Same rule as the server (`effectiveSelection`, PUT /api/model):
          // the team lock binds non-admins only, so an admin's own default
          // model stays editable while the lock is on.
          team.lockModelPicker && me.role !== "admin",
        )}
      </Stack>
    </Box>
  )
}
