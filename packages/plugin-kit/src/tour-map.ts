import { configTargets } from "./config-tour-map"
import type { PluginTourTarget } from "./plugin-tour-targets"

export type DashboardControl = Omit<PluginTourTarget, "target"> & {
  open?: "details" | "account" | "navigation"
  permission?: "personal" | "unlocked" | "admin" | "model"
  condition?: string
  navigates?: string
  success?: string
  global?: boolean
}

// A static map includes controls behind dialogs, even when no browser is running.
// Keep the route, help copy and dependencies together; the DOM only needs the key.
function control(
  page: string,
  action: DashboardControl["action"],
  purpose: string,
  behavior: string,
  options: Partial<
    Omit<DashboardControl, "page" | "action" | "purpose" | "behavior">
  > = {},
): DashboardControl {
  return { page, action, purpose, behavior, risk: "none", ...options }
}

const editor = "/automations?job=new"
export const dashboardControls = {
  ...configTargets,
  "home.prompt": control(
    "/",
    "input",
    "Describe a task",
    "Draft a request on Home. Enter sends it in a new conversation.",
    { keywords: ["accueil", "demande"] },
  ),
  "home.start": control(
    "/",
    "click",
    "Start a conversation",
    "Open chat and send the home prompt if present.",
    { risk: "write", navigates: "/chat", keywords: ["nouvelle conversation"] },
  ),
  "chat.write": control(
    "/chat",
    "input",
    "Draft a message",
    "Type a request or use @ to reference an item. Sending starts or queues real work.",
    {
      keywords: [
        "composer",
        "écrire",
        "discuter",
        "prompt",
        "send message",
        "envoyer un message",
      ],
    },
  ),
  "chat.tools": control(
    "/chat",
    "observe",
    "Find conversation tools",
    "The toolbar holds attachments and conversation settings. Scroll to the latest message to expand it.",
  ),
  "chat.attach": control(
    "/chat",
    "click",
    "Attach a file or photo",
    "Choose files to include with your next message.",
    { risk: "sensitive", keywords: ["upload", "pièce jointe", "fichier"] },
  ),
  "chat.model": control(
    "/chat",
    "click",
    "Choose a chat model",
    "Open the model list. Selecting a model changes this conversation, not the default.",
    { permission: "model", keywords: ["modèle", "changer", "AI"] },
  ),
  "chat.effort": control(
    "/chat",
    "click",
    "Adjust reasoning effort",
    "Open the reasoning levels for this conversation.",
    {
      permission: "model",
      condition: "The chosen model supports effort levels.",
      keywords: ["thinking", "réflexion"],
    },
  ),
  split: control(
    "/chat",
    "toggle",
    "Compare two pages side by side",
    "Open or close the second pane. On mobile use the pane switcher.",
    { global: true, keywords: ["écran partagé", "split screen"] },
  ),
  account: control(
    "/",
    "click",
    "Open your account menu",
    "Show personal options and Guided Tours.",
    { global: true, keywords: ["compte"] },
  ),
  "account.help": control(
    "/",
    "click",
    "Find tours in the account menu",
    "Opens the guided tour library outside playback.",
    { global: true, open: "account", requires: ["account"] },
  ),
  "nav.help": control(
    "/",
    "click",
    "Find Help in navigation",
    "Open Help and documentation.",
    {
      global: true,
      open: "navigation",
      navigates: "/help",
      keywords: ["aide"],
    },
  ),
  library: control(
    "/help",
    "click",
    "Replay a guided tour",
    "Choose a lesson or resume a saved one from Help.",
    { keywords: ["visites guidées", "tutorial"] },
  ),
  "apps.search": control(
    "/apps",
    "input",
    "Find an installed app",
    "Filter the launcher by name. Enter opens the first result.",
    {
      condition:
        "Search is available in the desktop launcher with installed apps.",
      keywords: ["apps", "application", "rechercher"],
    },
  ),
  "projects.add": control(
    "/projects",
    "click",
    "Add a project",
    "Open the project registration form to choose a workspace folder.",
    { keywords: ["projet", "dossier"] },
  ),
  "projects.search": control(
    "/projects",
    "input",
    "Find a project",
    "Filter the projects list.",
    {
      condition: "Projects are available.",
      keywords: ["projet", "rechercher"],
    },
  ),
  "media.albums": control(
    "/media",
    "observe",
    "Browse generated media",
    "Use the media toolbar to explore saved images, videos, audio and 3D files.",
    { keywords: ["albums", "médias", "images", "videos", "photos", "audio"] },
  ),
  "desktop.controls": control(
    "/desktop",
    "observe",
    "Control the virtual desktop",
    "Use the dock for takeover, keys, apps, zoom and fullscreen.",
    {
      condition: "The desktop is connected.",
      keywords: ["bureau", "écran", "takeover"],
    },
  ),
  "job.list": control(
    "/automations",
    "observe",
    "Review scheduled tasks",
    "Find automations and check their status after a run.",
    { keywords: ["tâches", "résultats"] },
  ),
  "job.search": control(
    "/automations",
    "input",
    "Find an automation",
    "Filter the loaded jobs by name, instructions, cron expression or plugin.",
    { condition: "At least one automation exists." },
  ),
  "job.new": control(
    "/automations",
    "click",
    "Schedule a recurring task",
    "Open a new automation without saving it.",
    {
      navigates: editor,
      keywords: [
        "cron",
        "automation",
        "planifier",
        "tâche récurrente",
        "weekly",
        "rappel",
      ],
    },
  ),
  "job.form": control(
    editor,
    "input",
    "Name the automation",
    "Enter a recognizable name for the list.",
    { requires: ["job.new"], example: "Monday recap", keywords: ["nom"] },
  ),
  "job.message": control(
    editor,
    "input",
    "Specify the task",
    "Write a complete instruction the assistant can follow each run.",
    {
      requires: ["job.new"],
      example: "Summarize last week’s notes.",
      keywords: ["consigne", "prompt"],
    },
  ),
  "job.when": control(
    editor,
    "select",
    "Choose when to run",
    "Select interval, once or recurring calendar (UTC). Choose recurring for a weekly schedule.",
    {
      requires: ["job.new"],
      keywords: ["quand", "horaire", "schedule", "répéter"],
    },
  ),
  "job.cron": control(
    editor,
    "select",
    "Set a recurring calendar schedule",
    "Choose days and time in UTC or enter an advanced cron expression.",
    {
      requires: ["job.when"],
      condition: "Select recurring calendar in When.",
      example: "0 8 * * 1 (Monday at 08:00 UTC)",
      keywords: [
        "weekly reminder",
        "rappel hebdomadaire",
        "schedule task",
        "monday",
        "lundi",
        "récurrence",
        "hebdomadaire",
      ],
    },
  ),
  "job.interval": control(
    editor,
    "input",
    "Set the repetition interval",
    "Enter a positive number and choose a unit alongside it.",
    { requires: ["job.when"], condition: "Select interval in When." },
  ),
  "job.once": control(
    editor,
    "input",
    "Schedule a one-time task",
    "Pick a future date and time in the displayed time zone.",
    {
      requires: ["job.when"],
      condition: "Select once in When.",
      keywords: ["one time reminder", "once", "une fois"],
    },
  ),
  "job.advanced": control(
    editor,
    "toggle",
    "Review advanced automation options",
    "Expand or collapse additional settings for the task.",
    { requires: ["job.new"] },
  ),
  "job.create": control(
    editor,
    "click",
    "Activate the automation",
    "Review the schedule before creating a real job. Skip to leave it unsaved.",
    {
      risk: "write",
      requires: ["job.form", "job.message", "job.when"],
      success: "ob-tour-job-created",
      navigates: "/automations",
      keywords: ["save", "enregistrer", "créer"],
    },
  ),
  "skill.new": control(
    "/config/skills",
    "click",
    "Create a custom skill",
    "Open a blank skill editor for reusable instructions.",
    { keywords: ["compétence", "create skill"] },
  ),
  "persona.new": control(
    "/config/personas",
    "click",
    "Create a personality",
    "Open a new persona editor to define a role and instructions.",
    { keywords: ["agent", "persona", "create persona", "personnalité"] },
  ),
  "mcp.new": control(
    "/config/mcp",
    "click",
    "Add an MCP server",
    "Open connection settings for a local or remote tool server.",
    {
      condition: "The desktop must be connected.",
      keywords: ["serveur", "connect mcp", "connecter un serveur mcp"],
    },
  ),
  "sandbox.new": control(
    "/config/sandbox",
    "click",
    "Create a sandbox profile",
    "Open a new profile to limit a disposable conversation’s access.",
    { keywords: ["bac à sable"] },
  ),
  "memory.health": control(
    "/config/memory",
    "observe",
    "Check assistant memory health",
    "Review OpenViking availability and search diagnostics.",
    { keywords: ["mémoire", "vérifier la mémoire", "santé"] },
  ),
  "chat.limit": control(
    "/config/chat",
    "input",
    "Limit agent steps per turn",
    "Change the step budget in advanced chat settings. Saving changes later runs.",
    {
      open: "details",
      keywords: ["step limit", "limite d’étapes", "limite", "étapes", "cap"],
    },
  ),
  "plugins.search": control(
    "/config/plugins",
    "input",
    "Find a marketplace plugin",
    "Filter the catalogue before reviewing a plugin.",
    {
      requires: ["plugins.catalogue"],
      condition: "Marketplace configured.",
      keywords: ["extension", "recherche"],
    },
  ),
  "team.mode": control(
    "/admin?tab=team",
    "observe",
    "Review application mode",
    "Team mode shares provider settings across accounts.",
    { permission: "admin" },
  ),
  "team.quota": control(
    "/admin?tab=team",
    "observe",
    "Review team limits",
    "Inspect weekly token budgets and resource limits.",
    { permission: "admin", open: "details" },
  ),
}

export function tourTarget(name: keyof typeof dashboardControls) {
  return { "data-ob-tour": name }
}

export const dashboardMap = new Map<string, DashboardControl>(
  Object.entries(dashboardControls),
)
