import type {
  EffectKey,
  FeatureKey,
  PermissionKey,
} from "../../../packages/plugin-kit/src/creator-capabilities"
import type {
  IntentFormat,
  IntentKind,
} from "../../../packages/plugin-kit/src/intents"

type Names<K extends string> = Record<K, [string, string]>
export const verbs: Names<IntentKind> = {
  "data.open": ["Open", "Ouvrir"],
  "data.import": ["Import", "Importer"],
  "data.edit": ["Edit", "Modifier"],
  "data.convert": ["Convert", "Convertir"],
  "data.pick": ["Pick", "Choisir"],
}
export const formats: Names<IntentFormat> = {
  "text/plain": ["Plain text", "Texte brut"],
  "text/markdown": ["Markdown", "Markdown"],
  "text/html": ["HTML", "HTML"],
  "text/csv": ["CSV", "CSV"],
  "text/code": ["Code", "Code"],
  "data/table": ["Tables", "Tableaux"],
  "data/json": ["JSON", "JSON"],
  "link/url": ["Links", "Liens"],
  "media/data-url": ["Media", "Médias"],
  "file/ref": ["File", "Fichier"],
  "file/refs": ["Files", "Fichiers"],
}
export const permissions: Names<PermissionKey> = {
  "projects.read": ["List personal projects", "Lister les projets personnels"],
  "projects.create": [
    "Create personal projects and folders",
    "Créer des projets et dossiers personnels",
  ],
  "projects.edit": [
    "Rename personal projects",
    "Renommer les projets personnels",
  ],
  desktopShare: [
    "Receive video and optional audio from a shared Chrome tab",
    "Recevoir la vidéo et le son facultatif d’un onglet Chrome partagé",
  ],
  "providerAccounts.read": [
    "Read AI account quotas",
    "Consulter les quotas des comptes IA",
  ],
  "providerAccounts.switch": [
    "Request an AI account switch",
    "Demander un changement de compte IA",
  ],
  voice: [
    "Use the microphone and receive transcripts. Voice may use credits.",
    "Utiliser le micro et recevoir les transcriptions. La voix peut consommer des crédits.",
  ],
  "uiControl.read": [
    "Inspect visible dashboard controls",
    "Examiner les commandes visibles du tableau de bord",
  ],
  "uiControl.act": [
    "Navigate and request clicks or form actions",
    "Naviguer et demander des clics ou des actions de formulaire",
  ],
  "messages.read": [
    "Read conversation messages",
    "Lire les messages des conversations",
  ],
  "messages.modify": ["Change messages", "Modifier les messages"],
  "messages.cancel": ["Cancel messages", "Annuler les messages"],
  "messages.stream": [
    "Read replies as they arrive",
    "Lire les réponses en cours de rédaction",
  ],
  vaultRead: ["Read vault keys", "Lire des clés du coffre"],
  vaultCreate: ["Add vault keys", "Ajouter des clés au coffre"],
  desktopTools: ["Install desktop tools", "Installer des outils sur le bureau"],
  opencode: ["Extend the agent", "Étendre les fonctions de l’agent"],
  notifications: ["Send notifications", "Envoyer des notifications"],
  presence: ["See when you are online", "Voir quand vous êtes en ligne"],
  modals: ["Open dialogs", "Ouvrir des boîtes de dialogue"],
  "ai.models": ["List AI models", "Lister les modèles IA"],
  "ai.chat": [
    "Send requests to chat models",
    "Envoyer des requêtes aux modèles de discussion",
  ],
  "ai.embeddings": ["Create text embeddings", "Créer des vecteurs de texte"],
  "ai.media": ["Generate media with AI", "Générer des médias avec l’IA"],
  "ai.sandbox": [
    "Run AI tasks in a sandbox",
    "Exécuter des tâches IA en environnement isolé",
  ],
  "ai.desktop": [
    "Let desktop agents read or change files",
    "Permettre aux agents du bureau de lire ou modifier des fichiers",
  ],
  "ai.usage": ["Read AI usage", "Consulter la consommation IA"],
  "open.home": ["Open Home", "Ouvrir l’accueil"],
  "open.apps": ["Open Apps", "Ouvrir les applications"],
  "open.chat": ["Open Chat", "Ouvrir la discussion"],
  "open.media": ["Open Media", "Ouvrir les médias"],
  "open.projects": ["Open Projects", "Ouvrir les projets"],
  "open.automations": ["Open Automations", "Ouvrir les automatisations"],
  "open.help": ["Open Help", "Ouvrir l’aide"],
  "open.voice": ["Open voice settings", "Ouvrir les réglages de la voix"],
  "open.language": [
    "Open language settings",
    "Ouvrir les réglages de la langue",
  ],
  "chat.dictate": ["Dictate into a draft", "Dicter un brouillon"],
  "chat.readMessage": ["Read a reply aloud", "Lire une réponse à voix haute"],
  "chat.autoRead": [
    "Request automatic read-aloud",
    "Demander la lecture automatique",
  ],
  "chat.insertDraft": [
    "Suggest text for a draft",
    "Proposer du texte pour un brouillon",
  ],
}
export const effects: Names<EffectKey> = {
  publicAll: [
    "Expose all page routes to the internet",
    "Exposer toutes les routes de la page sur Internet",
  ],
  publicRoutes: [
    "Expose selected routes to the internet",
    "Exposer certaines routes sur Internet",
  ],
  setup: [
    "Run commands as root at installation and startup",
    "Exécuter des commandes en tant que root à l’installation et au démarrage",
  ],
  uninstall: [
    "Run commands on removal",
    "Exécuter des commandes à la désinstallation",
  ],
  alwaysOn: [
    "Keep a server running while the desktop is on",
    "Garder un serveur actif quand le bureau fonctionne",
  ],
  hooks: [
    "React automatically to events",
    "Réagir automatiquement aux événements",
  ],
  cron: ["Scheduled jobs", "Tâches planifiées"],
  messageEvents: [
    "Message and thread events",
    "Événements de messages et de discussions",
  ],
  providers: [
    "Provide AI services that can receive your data",
    "Fournir des services IA pouvant recevoir vos données",
  ],
  imports: [
    "Call other plugins’ services",
    "Appeler les services d’autres extensions",
  ],
  exports: [
    "Provide services to other plugins",
    "Fournir des services à d’autres extensions",
  ],
  threadImages: [
    "Read images in the open conversation",
    "Lire les images de la discussion ouverte",
  ],
  threadContext: [
    "Read the open conversation’s details",
    "Lire les détails de la discussion ouverte",
  ],
  threadBadge: [
    "Receive the conversation ID before the panel opens",
    "Recevoir l’identifiant de discussion avant l’ouverture du panneau",
  ],
  commandEndpoints: [
    "Call the plugin server from commands",
    "Appeler le serveur depuis les commandes",
  ],
  agentRequests: [
    "Suggest a message for you to send",
    "Suggérer un message à envoyer",
  ],
  shareText: [
    "Receive shared messages or selections",
    "Recevoir des messages ou des sélections partagés",
  ],
  shareCard: ["Receive shared results", "Recevoir des résultats partagés"],
  pickFile: ["Read files you choose", "Lire les fichiers que vous choisissez"],
  pickFolder: [
    "Receive the folder path you choose",
    "Recevoir le chemin du dossier choisi",
  ],
  share: [
    "Share documents with apps",
    "Partager des documents avec des applications",
  ],
  agentInstructions: [
    "Add standing instructions to the agent",
    "Ajouter des consignes permanentes à l’agent",
  ],
  agentExtensions: ["Extend OpenCode or MCP", "Étendre OpenCode ou MCP"],
  agentTools: [
    "Change agent tool access",
    "Modifier l’accès aux outils de l’agent",
  ],
  agentPlugins: ["Install OpenCode packages", "Installer des modules OpenCode"],
  mcp: ["Add MCP servers", "Ajouter des serveurs MCP"],
  tools: ["Install tools", "Installer des outils"],
  renderers: [
    "Display custom content in Chat",
    "Afficher du contenu dans la discussion",
  ],
  lockedModals: [
    "Open dialogs you cannot dismiss",
    "Ouvrir des fenêtres que vous ne pouvez pas fermer",
  ],
}
export const features: Names<FeatureKey> = {
  files: ["Files to install", "Fichiers à installer"],
  shortcuts: ["Keyboard shortcuts", "Raccourcis clavier"],
  react: ["React interface", "Interface React"],
  tabs: ["Dashboard tabs", "Onglets du tableau de bord"],
  actions: ["Chat actions", "Actions de discussion"],
  commands: ["Commands", "Commandes"],
  handlers: ["File handlers", "Gestionnaires de fichiers"],
  extensions: ["File types", "Types de fichiers"],
  database: ["Private synced database", "Base privée synchronisée"],
  pages: ["Page server", "Serveur de pages"],
  skills: ["Skills", "Compétences"],
  personas: ["Personas", "Personnalités"],
  agents: ["Agents", "Agents"],
  dependencies: ["Required plugins", "Extensions requises"],
  optionalDependencies: ["Optional plugins", "Extensions facultatives"],
  settings: ["Settings", "Réglages"],
  requiredInputs: ["Required setup inputs", "Entrées requises"],
  optionalInputs: ["Optional setup inputs", "Entrées facultatives"],
  workflows: ["Setup workflows", "Parcours de configuration"],
  textbox: ["Composer extensions", "Extensions de la zone de saisie"],
  mentions: ["Mention groups", "Groupes de mentions"],
  themes: ["Themes", "Thèmes"],
  languages: ["Languages", "Langues"],
  appearance: ["Appearance styles", "Styles d’apparence"],
  modals: ["Dialogs", "Boîtes de dialogue"],
  floating: ["Floating controls", "Commandes flottantes"],
  contributions: [
    "Dashboard shortcuts and widgets",
    "Raccourcis et widgets du tableau de bord",
  ],
}
