import { AppearanceSettings } from "./AppearanceSettings"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import { api, type Me } from "./api"
import { Backup } from "./Backup"
import { ConfigSection } from "./ConfigSection"
import { CustomSkills } from "./CustomSkills"
import { effortLabel, effortOptions } from "./chat-controls"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import { Endpoints } from "./Endpoints"
import { Hardware } from "./Hardware"
import { BLOCKED_CONFIG_TABS } from "@open-bot/nav-dom/routes"
import type { AnyConfigTab } from "./routes"
import { normalizeSearchText, webSearchKeywords } from "./search"
import TextField from "./TextField"
import "./settings.css"
import { useChatModelList } from "./chat-model-list"
import { Experiences } from "./Experiences"
import { ImageProvider } from "./ImageProvider"
import {
  BackupIcon,
  BoltIcon,
  BugReportIcon,
  ChatIcon,
  ComputerIcon,
  ExtensionIcon,
  FolderIcon,
  HubIcon,
  ImageIcon,
  KeyIcon,
  LockIcon,
  LockResetIcon,
  MemoryIcon,
  MicIcon,
  NavigationIcon,
  NotificationsIcon,
  PersonIcon,
  ProcessesIcon,
  PsychologyIcon,
  PublicIcon,
  ScheduleIcon,
  SecurityIcon,
  TranslateIcon,
  VpnKeyIcon,
} from "./icons"
import { KeyVault, VaultShortcut } from "./KeyVault"
import { ManagedAI } from "./ManagedAI"
import { McpView } from "./McpView"
import { Model3dProvider } from "./Model3dProvider"
import { type NotifyPolicy, useNotifyPolicy } from "./notify-policy"
import { ModelSelect } from "./ModelSelect"
import { NotificationSettings } from "./NotificationSettings"
import { Personalities } from "./Personalities"
import { ConnectorAccess } from "./ConnectorAccess"
import { PluginProviders } from "./PluginProviders"
import { Workers } from "./Workers"
import { Plugins } from "./Plugins"
import { Processes } from "./Processes"
import { Providers } from "./Providers"
import { Reports } from "./Reports"
import { CONFIG_GROUPS, CONFIG_TAB_LABELS, type ConfigTab, visibleConfigTab } from "./routes"
import { SandboxProfiles } from "./SandboxProfiles"
import { System1 } from "./System1"
import Stack from "./stack"
import { TeamProjects } from "./admin/TeamProjects"
import { TeamPacks } from './TeamPacks'
import { TwoFactor } from "./TwoFactor"
import { resetTeamModeCache, useTeamMode } from "./team"
import { QuotaMeter } from "./team-quota"
import { CONFIG_CHAT } from "./texts"
import { VideoProvider } from "./VideoProvider"
import { VikingHealth } from "./VikingHealth"
import { VikingModels } from "./VikingModels"
import { VoiceProvider } from "./VoiceProvider"
import { WebSearchProvider } from "./WebSearchProvider"
import { Watchdog } from "./Watchdog"

const TAB_ICONS: Record<AnyConfigTab, React.ReactNode> = {
  cron: <ScheduleIcon />,
  providers: <VpnKeyIcon />,
  keys: <KeyIcon />,
  chat: <ChatIcon />,
  memory: <MemoryIcon />,
  nav: <NavigationIcon />,
  media: <ImageIcon />,
  voice: <MicIcon />,
  language: <TranslateIcon />,
  personas: <PersonIcon />,
  packs: <PersonIcon />,
  "team-projects": <FolderIcon />,
  skills: <ExtensionIcon />,
  appearance: <ImageIcon />,
  plugins: <ExtensionIcon />,
  mcp: <HubIcon />,
  workers: <BoltIcon />,
  endpoints: <PublicIcon />,
  backup: <BackupIcon />,
  hardware: <ComputerIcon />,
  processes: <ProcessesIcon />,
  reports: <BugReportIcon />,
  security: <SecurityIcon />,
  sandbox: <LockIcon />,
  account: <LockResetIcon />,
  notifications: <NotificationsIcon />,
}

/**
 * The overview's note for the Notifications card: how many types are muted,
 * read from the copy the shell holds (the overview fetches nothing; the
 * store's own subscription repaints the note when the server's copy lands).
 */
function mutedNotifyLabel(policy: NotifyPolicy, fr: boolean): string {
  const muted = Object.values(policy.types).filter(
    (allowed) => allowed === false,
  ).length
  if (muted === 0) return ""
  return fr
    ? `${muted} type${muted > 1 ? "s" : ""} coupé${muted > 1 ? "s" : ""}`
    : `${muted} muted`
}

/** One short line per section — what it decides, not an app inventory. */
const TAB_DESCRIPTIONS: Record<AnyConfigTab, string> = {
  cron: "Ouvrir les tâches planifiées et leurs résultats.",
  providers: "Connectez un compte IA pour discuter avec Open-bot.",
  keys: "Clés partagées des services et clés des extensions.",
  chat: "Modèle par défaut et profondeur de réflexion de chaque réponse.",
  memory: "Modèles de mémoire de l’assistant (embeddings et langue).",
  nav: "Le modèle de décision rapide qui guide le navigateur.",
  media: "Services de génération d’images, vidéos et modèles 3D.",
  voice: "Dictée vocale et lecture à voix haute dans les conversations.",
  language: "Langue des pages, outils et mentions pour toute l’instance.",
  personas: "Personnalités avec lesquelles les conversations démarrent.",
  "team-projects": "Créer des projets partagés et gérer les membres et leurs accès.",
  packs: "Assistants, extensions et ressources partagés par votre équipe.",
  skills: "Packs d’instructions supplémentaires pour l’assistant.",
  appearance: "Thèmes, couleurs, typographie, bureau et sons des extensions.",
  plugins: "Extensions installées, marketplace et politique d’installation.",
  mcp: "Serveurs MCP auxquels l’assistant se connecte.",
  workers: "Déployer et surveiller les Workers, gérer les accès, les webhooks et les salons.",
  endpoints: "Sites hébergés et pages publiques des extensions.",
  backup: "Instantanés et restauration de cette instance.",
  hardware: "Disque, mémoire et processeur de l’environnement.",
  processes: "Processus de fond lancés par l’assistant — suivi et arrêt.",
  reports: "Bogues et frictions signalés par l’assistant.",
  security: "La protection qui surveille les échanges du modèle.",
  sandbox:
    "Profils de conteneurs jetables pour les invites non fiables — compétences, outils et réseau choisis.",
  account:
    "Double authentification à la connexion : application d’authentification, passkeys et codes de récupération.",
  notifications:
    "Quelles alertes peuvent quitter la page — notification du navigateur ou du système et son — par type et par conversation.",
}

function DefaultModelSection({
  me,
  onChanged,
  locked,
}: {
  me: Me
  onChanged: (profile?: Me) => void
  locked: boolean
}) {
  const { models, loading, paused, error: listError, reload } = useChatModelList()
  const [error, setError] = useState("")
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
  const savedEffort = me.model?.thinkingEffort ?? ""
  // A clean editor follows shared profile changes, including the other pane.
  const [draft, setDraft] = useState<{
    base: string
    selected: string
    effort: string
  } | null>(null)
  const baseline = JSON.stringify([savedSelection, savedEffort])
  const selected = draft?.selected ?? savedSelection
  const effort = draft?.effort ?? savedEffort
  const conflict = draft !== null && draft.base !== baseline
  function edit(next: string, level: string) {
    setDraft(
      next === savedSelection && level === savedEffort
        ? null
        : { base: draft?.base ?? baseline, selected: next, effort: level },
    )
    setSaved(false)
    setError("")
  }
  const choice = models.find((item) => `${item.providerID}/${item.modelID}` === selected)
  const variants = choice?.variants ?? []
  const missingEffort = !!choice && !!effort && !variants.includes(effort)
  const options = effortOptions(variants, effort)
  const dirty = draft !== null
  useDirtyFlag(dirty)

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
    let written = false
    try {
      const changedModel = selected !== savedSelection
      await api(changedModel ? "/api/model" : "/api/thinking", {
        method: "PUT",
        body: JSON.stringify(
          changedModel
            ? { providerID, modelID, thinkingEffort: effort }
            : { effort },
        ),
      })
      written = true
      const profile = await api<Me>("/api/me")
      onChanged(profile)
      if (
        profile.model?.providerID !== providerID ||
        profile.model.modelID !== modelID ||
        (profile.model.thinkingEffort ?? "") !== effort
      ) {
        setError(
          "Le modèle ou le niveau de réflexion enregistré diffère du choix demandé. Vérifiez les options disponibles.",
        )
        return
      }
      setDraft(null)
      setSaved(true)
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : String(caught)
      setError(written
        ? `Enregistrement accepté, mais impossible d’actualiser le profil : ${reason}`
        : `Échec de l’enregistrement : ${reason}`)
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
      <div className="ob-provider-form">
        {error ? <Alert severity="error">{error}</Alert> : null}
        {listError && <Alert severity="warning">Impossible d’actualiser la liste des modèles : {listError}</Alert>}
        {paused && <Alert severity="info">Bureau inactif. Actualiser la liste démarre le bureau.</Alert>}
        {missingEffort && <Alert severity="warning">Le niveau de réflexion sélectionné est indisponible.</Alert>}
        {selected && !choice && !loading && !listError && !paused && (
          <Alert severity="warning">Le modèle sélectionné est indisponible.</Alert>
        )}
        {conflict && (
          <Alert severity="warning">
            Le choix enregistré a changé dans un autre volet. Annulez ce
            brouillon pour utiliser les nouvelles valeurs.
          </Alert>
        )}
        {saved && !dirty ? (
          <Alert severity="success">{CONFIG_CHAT.savedModel}</Alert>
        ) : null}
        {loading && models.length === 0 && !selected ? (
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
            disabled={saving || models.length === 0 || locked}
            userId={me.id}
            onSelect={(value) => {
              if (value === selected) return
              const next = models.find(
                (item) => `${item.providerID}/${item.modelID}` === value,
              )
              edit(value, next?.variants?.includes(effort) ? effort : "")
            }}
          />
        )}
        {locked ? (
          <Typography variant="caption" color="textSecondary">
            {CONFIG_CHAT.modelLockedHint}
          </Typography>
        ) : null}
        {!selected && models.length > 0 ? (
          <Typography variant="caption" color="textSecondary">
            {CONFIG_CHAT.noDefaultYet}
          </Typography>
        ) : null}
        {!selected ? (
          <Typography variant="body2" color="textSecondary">
            {CONFIG_CHAT.effortPickModelFirst}
          </Typography>
        ) : options.length === 0 ? (
          <Typography variant="body2" color="textSecondary">
            {CONFIG_CHAT.effortNoVariants}
          </Typography>
        ) : (
          <Select
            {...tourTarget('chat.default.effort')}
            name="thinking-effort"
            disabled={saving || !choice}
            label={CONFIG_CHAT.effortTitle}
            value={effort}
            onSelect={(value: string) => {
              edit(selected, value)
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
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
          <Button
            {...tourTarget('chat.default.save')}
            variant="contained"
            disabled={
              saving ||
              loading ||
              !dirty ||
              paused ||
              missingEffort ||
              conflict ||
              !selected ||
              !choice ||
              (locked && selected !== savedSelection)
            }
            onClick={() => void save()}
          >
            {saving ? CONFIG_CHAT.saving : "Enregistrer"}
          </Button>
          {dirty && (
            <Button
              disabled={saving}
              onClick={() => {
                setDraft(null)
                setError("")
                setSaved(false)
              }}
            >
              Annuler
            </Button>
          )}
          {dirty && !saving ? (
            <Chip size="small" variant="outlined" color="warning">
              {CONFIG_CHAT.unsaved}
            </Chip>
          ) : null}
          <Button
            {...tourTarget('chat.reload')}
            variant="text"
            disabled={loading || saving}
            onClick={reload}
          >
            {CONFIG_CHAT.reloadList}
          </Button>
        </Stack>
      </div>
    </ConfigSection>
  )
}

function useSettingDraft(source: string) {
  const [draft, setDraft] = useState<{ base: string; value: string } | null>(
    null,
  )
  const dirty = draft !== null && draft.value !== source
  useDirtyFlag(dirty)
  useEffect(() => {
    if (draft?.value === source) setDraft(null)
  }, [source, draft])
  return {
    value: draft?.value ?? source,
    dirty,
    conflict: dirty && draft?.base !== source,
    edit: (value: string) =>
      setDraft(
        value === source ? null : { base: draft?.base ?? source, value },
      ),
  }
}

function StepCapSection({ me, onChanged }: { me: Me; onChanged: () => void }) {
  const defaultCap = me.agentStepCapDefault ?? 512
  const savedValue = me.agentStepCap != null ? String(me.agentStepCap) : ""
  const { value, edit: setValue, dirty, conflict } = useSettingDraft(savedValue)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState("")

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
      setValue(stepCap === null ? "" : String(stepCap))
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
        {conflict && (
          <Alert severity="warning">
            La limite a changé. Annulez pour charger la nouvelle valeur.
          </Alert>
        )}
        {saved && !dirty ? (
          <Alert severity="success">{CONFIG_CHAT.stepCapSaved}</Alert>
        ) : null}
        <TextField
          label={CONFIG_CHAT.stepCapLabel}
          disabled={saving}
          data-ob-tour="chat.limit"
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
            {...tourTarget('chat.limit.save')}
            variant="contained"
            disabled={saving || !dirty || conflict}
            onClick={() => void save()}
          >
            {saving ? CONFIG_CHAT.saving : CONFIG_CHAT.saveStepCap}
          </Button>
          {dirty && (
            <Button
              disabled={saving}
              onClick={() => {
                setValue(savedValue)
                setError("")
              }}
            >
              Annuler
            </Button>
          )}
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
  const [pending, setPending] = useState(false)
  const {
    value: selected,
    edit: setSelected,
    dirty,
    conflict,
  } = useSettingDraft(me.language)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState("")

  async function save() {
    setError("")
    setSaved(false)
    setSaving(true)
    try {
      const result = await api<{ configSync?: string }>("/api/language", {
        method: "PUT",
        body: JSON.stringify({ language: selected }),
      })
      setPending(Boolean(result.configSync))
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
      title="Toute l’instance"
      description="Ce choix modifie les pages, les outils et les mentions des extensions pour tous les utilisateurs. La langue du tableau de bord reste inchangée."
      status={{
        label:
          LANGUAGE_OPTIONS.find((option) => option.value === selected)?.label ??
          selected,
        color: "primary",
      }}
    >
      <Stack spacing={1.5}>
        {error ? <Alert severity="error">{error}</Alert> : null}
        {conflict && (
          <Alert severity="warning">
            La langue a changé. Annulez pour charger la nouvelle valeur.
          </Alert>
        )}
        {saved && !dirty ? (
          <Alert severity={pending ? "warning" : "success"}>
            {pending
              ? "Langue enregistrée. Certaines extensions attendent encore la synchronisation."
              : "Langue des extensions enregistrée."}
          </Alert>
        ) : null}
        <Select
          {...tourTarget('language.select')}
          name="instance-language"
          disabled={saving}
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
            {...tourTarget('language.save')}
            variant="contained"
            disabled={saving || !dirty || conflict}
            onClick={() => void save()}
          >
            {saving ? "Enregistrement…" : "Enregistrer"}
          </Button>
          {dirty && (
            <Button
              disabled={saving}
              onClick={() => {
                setSelected(me.language)
                setError("")
              }}
            >
              Annuler
            </Button>
          )}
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
  onChanged: (profile?: Me) => void,
  readOnly: boolean,
  lockedModel: boolean,
  onTab: (next: AnyConfigTab | "") => void,
  onChat?: () => void,
) {
  const openWorkers = me.role === "admin" ? () => onTab("workers") : undefined
  switch (tab) {
    case "providers":
      return (
        <>
        <a href="/setup">{me.language === "fr" ? "Relancer la configuration guidée" : "Run guided setup"}</a>
        <ManagedAI fr={me.language === "fr"} onChanged={onChanged} />
        <div data-ob-ui-protected="true">
        <WebSearchProvider fr={me.language === "fr"} />
        <ConnectorAccess fr={me.language === "fr"} />
        <PluginProviders fr={me.language === "fr"} onChanged={onChanged} />
        </div>
        <Providers
          language={me.language}
          onChanged={() => onChanged()}
          onChat={onChat}
        />
        </>
      )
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
          <details>
            <summary {...tourTarget('chat.advanced')}>Paramètres avancés · Limite d’étapes</summary>
            <StepCapSection me={me} onChanged={onChanged} />
          </details>
        </>
      )
    case "memory":
      return (
        <>
          <VikingHealth />
          <Experiences />
          <VikingModels endpoint="/api/viking" isAdmin={me.role === "admin"} />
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
    case "team-projects":
      return me.role === "admin" ? (
        <TeamProjects busy={readOnly} fr />
      ) : (
        <Alert severity="info">Seuls les administrateurs peuvent gérer les projets d’équipe.</Alert>
      )
    case 'packs': return <TeamPacks/>
    case "personas":
      return <Personalities />
    case "skills":
      return <CustomSkills />
    case "backup":
      return <Backup me={me} />
    case "appearance":
      return <AppearanceSettings fr={me.language === "fr"} />
    case "plugins":
      return <Plugins onAppearance={() => onTab("appearance")} isAdmin={me.role === "admin"} language={me.language} onWorkers={openWorkers} />
    case "workers":
      return me.role === "admin" ? (
        <Workers key={me.id} fr={me.language === "fr"} onSites={() => onTab("endpoints")} />
      ) : (
        <Alert severity="info">
          {me.language === "fr" ? "Accès réservé aux administrateurs." : "Administrator access required."}
        </Alert>
      )
    case "mcp":
      return <McpView />
    case "endpoints":
      return <Endpoints fr={me.language === "fr"} onWorkers={openWorkers} />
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
    case "notifications":
      return <NotificationSettings me={me} />
  }
}

const aliases: Record<AnyConfigTab, string> = {
  account:
    "2fa totp password security login recovery codes passkey mot de passe",
  language: "language english french français anglais",
  chat: "steps limite étapes model thinking effort reasoning default",
  providers: `token login provider fournisseur oauth abonnement subscription ${webSearchKeywords.join(" ")}`,
  keys: "token vault credentials api key secret coffre",
  skills: "skills instructions",
  personas: "personas agents personalities",
  "team-projects": "team company shared projects members permissions openviking dossiers",
  packs: 'team packs groups équipes groupes',
  memory: "openviking embedding vlm semantic search health",
  media: "images videos 3d generation",
  voice: "speech voice microphone stt tts audio",
  nav: "system1 clef jev browser navigation",
  appearance: "theme thème couleurs styles apparence appearance bureau chat sounds",
  plugins: "plugins marketplace update mises à jour",
  workers: "supabase edge bindings sqlite rooms websockets secrets déploiements",
  endpoints: "webhook url endpoints sites hosting hébergement",
  hardware: "hardware cpu ram disk storage",
  processes: "processes tasks logs",
  security: "watchdog security protection",
  backup: "backup restore reset réinitialisation",
  sandbox: "sandbox isolation permissions",
  notifications:
    "notifications push natives navigateur système alertes son mute couper conversations ob-ask réponses",
  reports: "reports bugs diagnostic",
  mcp: "mcp tools remote outils",
  cron: "cron automations schedule",
}

export function matchingSettings(query: string) {
  const words = normalizeSearchText(query.trim()).split(/\s+/)
  return CONFIG_GROUPS.map((group) => ({
    ...group,
    tabs: group.tabs.filter((tab) => {
      const text = normalizeSearchText(
        [
          group.label,
          CONFIG_TAB_LABELS[tab],
          TAB_DESCRIPTIONS[tab],
          aliases[tab],
        ].join(" "),
      )
      return words.every((word) => text.includes(word))
    }),
  })).filter((group) => group.tabs.length)
}

export function Config({
  me,
  tab,
  onTab,
  onChat,
  onChanged,
}: {
  me: Me
  /** Empty on the overview; cron is a shortcut to Automations. */
  tab: ConfigTab | ""
  onTab: (next: AnyConfigTab | "") => void
  onChat?: () => void
  onChanged: (profile?: Me) => void
}) {
  const team = useTeamMode()
  const notifyPolicy = useNotifyPolicy()
  const readOnly = !!team.unavailable || (team.mode === "team" && me.role !== "admin")
  const locked = readOnly && team.lockModelPicker
  const [query, setQuery] = useState("")
  const root = useRef<HTMLDivElement>(null)
  const scroll = useRef(0)
  const previous = useRef(tab)
  useLayoutEffect(() => {
    if (previous.current === tab || !root.current) return
    previous.current = tab
    root.current.scrollTop = tab ? 0 : scroll.current
    root.current
      .querySelector<HTMLElement>("h1")
      ?.focus({ preventScroll: true })
  }, [tab])

  if (!tab) {
    const teamMode = team.mode === "team" && !team.unavailable
    const groups = matchingSettings(query)
      .map((group) => ({
        ...group,
        tabs: group.tabs.filter((entry) => visibleConfigTab(entry, teamMode, me.role === "admin")),
      }))
      .filter((group) => group.tabs.length)
    const results = groups.flatMap((g) => g.tabs)
    const model =
      me.model?.providerID && me.model.modelID
        ? `${me.model.providerID}/${me.model.modelID}`
        : ""
    const status: Partial<Record<AnyConfigTab, string>> = {
      language: me.language === "fr" ? "Français" : "English",
      chat: locked ? "Modèle géré par l’équipe" : model,
      providers: readOnly ? "Géré par l’équipe" : "",
      memory: team.mode === "team" ? "Gérée par l’équipe" : "",
      notifications: mutedNotifyLabel(notifyPolicy, me.language === "fr"),
    }
    return (
      <div
        ref={root}
        className="ob-scroll ob-view-enter ob-settings"
        onScroll={(e) => {
          scroll.current = e.currentTarget.scrollTop
        }}
      >
        <div className="ob-settings-inner">
          <h1 tabIndex={-1}>Paramètres</h1>
          <input
            type="search"
            autoComplete="off"
            data-ob-ui-protected={results[0] && BLOCKED_CONFIG_TABS.has(results[0]) ? "true" : undefined}
            aria-label="Rechercher un paramètre"
            placeholder="Rechercher un paramètre…"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation()
                setQuery("")
              }
              if (e.key === "Enter" && !e.nativeEvent.isComposing && results[0]) {
                if (BLOCKED_CONFIG_TABS.has(results[0]) && !e.isTrusted) return
                onTab(results[0])
              }
            }}
          />
          <output>
            {query.trim()
              ? results.length
                ? `${results.length} résultat${results.length > 1 ? "s" : ""}`
                : "Aucun résultat. Essayez un autre terme."
              : ""}
          </output>
          {!query.trim() && !model && (
            <aside>
              <strong>Choisir un modèle par défaut</strong>
              {locked ? (
                <p>
                  Demandez à votre administrateur de définir le modèle de
                  l’équipe.
                </p>
              ) : (
                <>
                  <p>
                    {readOnly
                      ? "Sélectionnez un modèle proposé par votre équipe."
                      : "Connectez un service si nécessaire, puis choisissez un modèle pour les nouvelles conversations."}
                  </p>
                  {!readOnly && (
                    <Button
                      data-ob-ui-protected="true"
                      onClick={() => onTab("providers")}
                    >
                      Connecter un service
                    </Button>
                  )}
                  <Button variant="contained" onClick={() => onTab("chat")}>
                    Choisir un modèle
                  </Button>
                </>
              )}
            </aside>
          )}
          <div className="ob-settings-grid">
            {groups.map((group) => (
              <section key={group.key}>
                <h2>{group.label}</h2>
                <div>
                  {group.tabs.map((entry) => (
                    <button
                      key={entry}
                      type="button"
                      data-ob-ui-protected={
                        BLOCKED_CONFIG_TABS.has(entry) ? "true" : undefined
                      }
                      onClick={() => onTab(entry)}
                    >
                      <span aria-hidden="true">{TAB_ICONS[entry]}</span>
                      <span>
                        <strong>{CONFIG_TAB_LABELS[entry]}</strong>
                        <small>{TAB_DESCRIPTIONS[entry]}</small>
                        {status[entry] && (
                          <small className="ob-setting-note">
                            {status[entry]}
                          </small>
                        )}
                      </span>
                      <span aria-hidden="true">›</span>
                    </button>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      </div>
    )
  }

  const activeTab = tab

  return (
    <div ref={root} className="ob-scroll ob-view-enter ob-settings">
      <Stack
        spacing={2}
        className="ob-settings-inner"
        sx={{
          maxWidth: ["chat", "language", "voice", "nav", "account", "notifications"].includes(
            tab,
          )
            ? 760
            : 1120,
        }}
      >
        <div className="ob-settings-heading">
          <button
            type="button"
            className="ob-settings-back"
            aria-label="Retour aux sections des paramètres"
            onClick={() => onTab("")}
          >
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
              <path
                d="M12.5 4.5 7 10l5.5 5.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <h1 tabIndex={-1} {...(activeTab === 'account' && tourTarget('account.password'))}>
            {CONFIG_TAB_LABELS[activeTab]}
          </h1>
        </div>
        {!readOnly &&
          ["voice", "media", "memory", "nav", "providers", "security"].includes(
            tab,
          ) && (
            <VaultShortcut
              language={me.language}
              isAdmin={me.role === "admin"}
            />
          )}
        {team.unavailable && (
          <Alert severity="warning">
            Vérification des règles de l’équipe en cours. Les réglages partagés sont verrouillés.
            <Button onClick={resetTeamModeCache}>Réessayer</Button>
          </Alert>
        )}
        {renderSection(activeTab, me, onChanged, readOnly, locked, onTab, onChat)}
      </Stack>
    </div>
  )
}
