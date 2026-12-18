import type { DashboardControl } from "./tour-map"

export const configTargets = {
  "account.password": {
    page: "/config/account",
    action: "observe",
    risk: "sensitive",
    purpose: "Find help changing a forgotten password.",
    behavior:
      "Contact your administrator for a password reset. The password prompts on this page only confirm security changes. Never share a password in chat.",
    keywords: [
      "change password",
      "reset password",
      "login",
      "mot de passe oublié",
      "réinitialiser",
    ],
  },
  "account.totp": {
    page: "/config/account",
    action: "observe",
    risk: "sensitive",
    purpose: "Check two-factor authentication with an authenticator app.",
    behavior:
      "The status beside Application d’authentification shows whether sign-in uses rotating codes. Complete setup privately and check for Activé.",
    keywords: [
      "2FA",
      "MFA",
      "TOTP",
      "authenticator",
      "double authentification",
      "deux facteurs",
    ],
  },
  "account.passkeys": {
    page: "/config/account",
    action: "observe",
    risk: "sensitive",
    purpose: "Review passkeys for two-factor sign-in.",
    behavior:
      "Check the registered passkeys under Clés d’accès. Each passkey works with the dashboard hostname where you registered it.",
    keywords: ["2FA", "WebAuthn", "security key", "biométrie", "clé d’accès"],
  },
  "account.recovery": {
    page: "/config/account",
    action: "observe",
    risk: "sensitive",
    purpose: "Check your remaining two-factor recovery codes.",
    behavior:
      "With two-factor authentication enabled, check the remaining count here. Store codes privately offline. Each replaces the second factor once.",
    keywords: ["backup codes", "2FA", "codes de récupération", "secours"],
  },

  "language.select": {
    page: "/config/language",
    action: "select",
    risk: "none",
    purpose: "Choose the plugin language for everyone on this instance.",
    behavior:
      "Select English or Français for plugin pages, tools and mentions. This setting leaves the dashboard language unchanged.",
    keywords: [
      "change language",
      "English",
      "French",
      "changer la langue",
      "français",
      "anglais",
    ],
  },
  "language.save": {
    page: "/config/language",
    action: "click",
    risk: "write",
    requires: ["language.select"],
    purpose: "Save the instance-wide plugin language.",
    behavior:
      "Choose Enregistrer to apply the change for everyone. Check the saved notice for pending sync before choosing Next. Reload open plugin pages to see the change.",
    condition: "Select a different language to enable saving.",
    keywords: [
      "save language",
      "enregistrer la langue",
      "langue des extensions",
    ],
  },

  "skill.owner": {
    page: "/config/skills",
    action: "select",
    risk: "none",
    purpose: "Filter skills by who supplied them.",
    behavior:
      "Choose Custom, Built-in or Plugin to narrow the list. All owners clears this filter.",
    keywords: ["source", "owner", "origine", "compétences intégrées"],
  },
  "skill.search": {
    page: "/config/skills",
    action: "input",
    risk: "none",
    purpose: "Find a skill in the loaded catalog.",
    behavior:
      "Typing filters names, descriptions, groups and plugin names. Press Escape to clear the search.",
    condition: "At least one skill has loaded.",
    keywords: ["filter skills", "rechercher une compétence", "filtrer"],
    example: "browser",
  },
  "skill.group": {
    page: "/config/skills",
    action: "click",
    risk: "none",
    purpose: "Organize skills into a new group.",
    behavior:
      "Opens a dialog to name the group. Once you save it, use Move on a skill to file it there.",
    keywords: ["folder", "directory", "groupe", "dossier de compétences"],
  },
  "skill.group.name": {
    page: "/config/skills",
    action: "input",
    risk: "none",
    requires: ["skill.group"],
    purpose: "Name a new skill group.",
    behavior:
      "Type a label and choose Next to review it. Pressing Enter creates the group immediately.",
    keywords: ["label", "nom du groupe"],
    example: "Research",
  },
  "skill.group.save": {
    page: "/config/skills",
    action: "click",
    risk: "write",
    requires: ["skill.group.name"],
    purpose: "Create the skill group.",
    behavior:
      "Choose Create group. Check for “Group created” before choosing Next. Use Move on a skill card to add it later.",
    keywords: ["save folder", "créer un groupe de compétences"],
  },
  "skill.name": {
    page: "/config/skills",
    action: "input",
    risk: "none",
    requires: ["skill.new"],
    purpose: "Give a new skill a short identifier.",
    behavior:
      "Enter up to 64 characters using lowercase letters, digits, hyphens or underscores. The name stays in the draft until you save.",
    keywords: ["slug", "nom de compétence", "identifiant"],
    example: "meeting-notes",
  },
  "skill.description": {
    page: "/config/skills",
    action: "input",
    risk: "none",
    requires: ["skill.new"],
    purpose: "Explain when the agent should use the skill.",
    behavior:
      "Describe the task that calls for this skill. Keep the detailed steps in Instructions.",
    keywords: ["trigger", "description", "quand utiliser"],
    example: "Use when summarizing a meeting transcript.",
  },
  "skill.instructions": {
    page: "/config/skills",
    action: "input",
    risk: "none",
    requires: ["skill.new"],
    purpose: "Write the steps the agent should follow.",
    behavior:
      "Keep all steps in one Markdown document. Preview instructions shows the formatted draft before you save.",
    keywords: ["Markdown", "procedure", "consignes", "étapes"],
    example: "List decisions, then action items and their owners.",
  },

  "skill.save": {
    page: "/config/skills",
    action: "click",
    risk: "write",
    requires: ["skill.name", "skill.description", "skill.instructions"],
    purpose: "Save a new custom skill.",
    behavior:
      "Review the instructions and choose Save skill. Check the receipt before choosing Next. “Synced” confirms OpenViking has the skill; “Accepted” means sync is still pending.",
    keywords: [
      "create skill",
      "save skill",
      "enregistrer une compétence",
      "synchronisation",
    ],
  },

  "mcp.refresh": {
    page: "/config/mcp",
    action: "click",
    risk: "none",
    purpose: "Check which MCP servers are connected.",
    behavior:
      "Reloads the server list and connection status. This can wake a sleeping desktop.",
    keywords: ["connection", "status", "actualiser", "état des serveurs"],
  },
  "mcp.name": {
    page: "/config/mcp",
    action: "input",
    risk: "none",
    requires: ["mcp.new"],
    purpose: "Name the new MCP server.",
    behavior:
      "Pick an unused name of up to 64 letters, digits, dots, dashes or underscores.",
    keywords: ["server name", "nom du serveur"],
    example: "project-docs",
  },
  "mcp.type": {
    page: "/config/mcp",
    action: "select",
    risk: "none",
    requires: ["mcp.new"],
    purpose: "Choose how to reach a new MCP server.",
    behavior:
      "Local shows a command field. Remote shows an HTTP or HTTPS address field. Choosing a type does not start a server.",
    condition: "Live desktop status is required to open Add MCP server.",
    keywords: ["transport", "local", "remote", "serveur distant", "commande"],
  },
  "mcp.connection": {
    page: "/config/mcp",
    action: "input",
    risk: "none",
    requires: ["mcp.type"],
    purpose: "Specify how to connect to the MCP server.",
    behavior:
      "For Local, enter a trusted command with space-separated arguments. For Remote, enter the service URL. Keep credentials out of both fields.",
    keywords: ["command", "URL", "endpoint", "commande", "adresse du serveur"],
  },
  "mcp.save": {
    page: "/config/mcp",
    action: "click",
    risk: "write",
    requires: ["mcp.name", "mcp.connection"],
    purpose: "Save a new MCP server.",
    behavior:
      "Verify the source before choosing Save server. OpenCode restarts and may run the local command. Check for “Saved”, then refresh status to verify the connection before choosing Next.",
    keywords: ["connect server", "enregistrer le serveur", "connexion MCP"],
  },
  "mcp.group": {
    page: "/config/mcp",
    action: "click",
    risk: "none",
    purpose: "Organize MCP servers into a new group.",
    behavior:
      "Opens a dialog to name the group. Moving servers into a group leaves their connection settings intact.",
    keywords: ["folder", "directory", "groupe de serveurs", "dossier"],
  },

  "mcp.group.name": {
    page: "/config/mcp",
    action: "input",
    risk: "none",
    requires: ["mcp.group"],
    purpose: "Name a new MCP server group.",
    behavior:
      "Type a label and choose Next to review it. Pressing Enter creates the group immediately.",
    keywords: ["label", "nom du groupe"],
    example: "Data sources",
  },
  "mcp.group.save": {
    page: "/config/mcp",
    action: "click",
    risk: "write",
    requires: ["mcp.group.name"],
    purpose: "Create the MCP server group.",
    behavior:
      "Choose Create group. Check for “Group created” before choosing Next. Use Move on a server card to add it later.",
    keywords: ["save folder", "créer un groupe de serveurs"],
  },

  "persona.name": {
    page: "/config/personas",
    action: "input",
    risk: "none",
    requires: ["persona.new"],
    purpose: "Name a new personality so you can recognize it in chat.",
    behavior:
      "Enter a display name for the draft. Save the personality to make it available for conversations.",
    keywords: ["persona", "role", "nom", "personnalité"],
    example: "Meeting editor",
  },
  "persona.instructions": {
    page: "/config/personas",
    action: "input",
    risk: "none",
    requires: ["persona.new"],
    purpose: "Define how the personality should respond.",
    behavior:
      "Describe its role, tone and preferred format in How to behave. Skill and server access are separate choices below.",
    keywords: ["prompt", "tone", "comportement", "consignes", "style"],
    example: "Use short bullets and flag any missing deadlines.",
  },

  "persona.save": {
    page: "/config/personas",
    action: "click",
    risk: "write",
    requires: ["persona.name", "persona.instructions"],
    purpose: "Save a new personality for chat.",
    behavior:
      "Review the allowed skills and MCP servers, then choose Save personality. Check for “Saved” and the new personality in the list before choosing Next.",
    keywords: [
      "create persona",
      "save personality",
      "enregistrer une personnalité",
    ],
  },

  "chat.default.model": {
    page: "/config/chat",
    action: "select",
    risk: "none",
    permission: "model",
    purpose: "Choose the default chat model for new conversations.",
    behavior:
      "Search by provider or model and select a result. Typing alone filters the list. Check the reasoning level before saving.",
    condition: "A connected provider offers at least one model.",
    keywords: [
      "change default model",
      "AI",
      "modèle par défaut",
      "changer de modèle",
    ],
  },
  "chat.default.effort": {
    page: "/config/chat",
    action: "select",
    risk: "none",
    permission: "model",
    requires: ["chat.default.model"],
    purpose: "Choose the default reasoning effort.",
    behavior:
      "Choose a supported level or keep the model default. Enregistrer saves this choice with the selected model.",
    condition: "The selected model must support reasoning levels.",
    keywords: ["thinking", "reasoning", "niveau de réflexion"],
  },
  "chat.default.save": {
    page: "/config/chat",
    action: "click",
    risk: "write",
    permission: "model",
    requires: ["chat.default.model"],
    purpose: "Save the default chat model and reasoning effort.",
    behavior:
      "Choose Enregistrer. Check for “Enregistré” and confirm the selected model before choosing Next. Conversations with a pinned model keep their own choice.",
    condition: "Change the model or its reasoning level to enable saving.",
    keywords: ["save model", "enregistrer le modèle", "raisonnement"],
  },
  "chat.reload": {
    page: "/config/chat",
    action: "click",
    risk: "none",
    purpose: "Refresh the available chat models.",
    behavior:
      "Reloads the model list after a provider change without saving a new default.",
    keywords: ["refresh models", "actualiser", "liste des modèles"],
  },
  "chat.advanced": {
    page: "/config/chat",
    action: "toggle",
    risk: "none",
    purpose: "Find the step limit for an agent turn.",
    behavior:
      "Expands or collapses advanced chat settings. Opening the section leaves the current limit in place.",
    keywords: ["step cap", "advanced", "paramètres avancés"],
  },

  "chat.limit.save": {
    page: "/config/chat",
    action: "click",
    risk: "write",
    requires: ["chat.limit"],
    open: "details",
    purpose: "Save the step limit for future turns.",
    behavior:
      "Choose Enregistrer la limite. The assistant restarts after active turns finish. Check for “Enregistré” before choosing Next.",
    condition: "Enter a different whole number from 1 to 100000.",
    keywords: ["save step cap", "enregistrer la limite", "étapes"],
  },

  "memory.experiences": {
    page: "/config/memory",
    action: "click",
    risk: "none",
    purpose: "Review private lessons from earlier tasks.",
    behavior:
      "Loads your experiences and reuse counts. Once loaded, the same button refreshes the list.",
    keywords: ["lessons", "recall", "expériences", "mémoire", "leçons"],
  },
  "memory.filter": {
    page: "/config/memory",
    action: "input",
    risk: "none",
    requires: ["memory.experiences"],
    purpose: "Find a past lesson by task, status or plugin.",
    behavior:
      "Filters the loaded experiences as you type. Clear the field to see the full list again.",
    condition:
      "The library contains at least one lesson and the lesson editor is closed.",
    keywords: ["filter experiences", "rechercher", "tâche", "statut"],
    example: "verified",
  },

  "voice.stt": {
    page: "/config/voice",
    action: "select",
    risk: "none",
    permission: "personal",
    purpose: "Choose a service to transcribe microphone recordings.",
    behavior:
      "Selecting a speech-to-text provider updates the available transcription settings. Save voice applies the draft.",
    condition:
      "A transcription provider is available. A model override in Providers takes priority.",
    keywords: [
      "STT",
      "dictation",
      "microphone",
      "dictée",
      "reconnaissance vocale",
    ],
  },
  "voice.tts": {
    page: "/config/voice",
    action: "select",
    risk: "none",
    permission: "personal",
    purpose: "Choose a service to read answers aloud.",
    behavior:
      "Selecting a text-to-speech provider updates the available models and voices. Save voice applies the draft.",
    condition:
      "A playback provider is available. A model override in Providers takes priority.",
    keywords: [
      "TTS",
      "playback",
      "change voice",
      "voix",
      "lecture à voix haute",
      "synthèse vocale",
    ],
  },
  "voice.speaker": {
    page: "/config/voice",
    action: "select",
    risk: "none",
    purpose: "Change the voice that reads answers aloud.",
    behavior:
      "Choose a speaker from the Voice list, then use Save voice. A playback model override in Providers takes priority.",
    condition:
      "The selected text-to-speech provider and model offer a choice of voices.",
    keywords: ["change voice", "speaker", "changer la voix", "lecture audio"],
  },
  "voice.language": {
    page: "/config/voice",
    action: "select",
    risk: "none",
    purpose: "Set your preferred language for speech.",
    behavior:
      "Choose a language or automatic detection, then use Save voice. This preference stays personal even with shared providers.",
    keywords: ["speech language", "auto", "langue", "voix"],
  },

  "voice.save": {
    page: "/config/voice",
    action: "click",
    risk: "write",
    purpose: "Save your voice settings.",
    behavior:
      "Review your speech choices and choose Save voice. Check the saved message and reloaded preferences before choosing Next. In team mode only your voice and language are saved.",
    condition:
      "In personal mode, configure a speech provider or microphone override and complete any required settings.",
    keywords: ["save voice", "speech settings", "enregistrer la voix"],
  },

  "providers.refresh": {
    page: "/config/providers",
    action: "click",
    risk: "none",
    purpose: "Check which AI accounts are connected.",
    behavior:
      "Wakes the desktop if needed and reloads the account list and current default model.",
    keywords: ["refresh accounts", "connexion", "comptes IA", "actualiser"],
  },
  "providers.search": {
    page: "/config/providers",
    action: "input",
    risk: "none",
    permission: "unlocked",
    open: "details",
    purpose: "Find an AI service outside the featured list.",
    behavior:
      "Filters other unconnected services by name or ID. Connected accounts and featured providers stay above the results.",
    condition:
      "The provider list has loaded and account connections are unlocked.",
    keywords: [
      "search services",
      "other providers",
      "connect provider",
      "connecter un fournisseur",
      "rechercher un fournisseur",
      "autres services",
    ],
    example: "mistral",
  },

  "plugins.installed": {
    page: "/config/plugins",
    action: "click",
    risk: "none",
    purpose: "Review plugins already installed on your desktop.",
    behavior:
      "Returns to the first page of installed plugins with the current filters applied.",
    keywords: ["installed plugins", "extensions installées", "mes plugins"],
  },
  "plugins.catalogue": {
    page: "/config/plugins",
    action: "click",
    risk: "none",
    purpose: "Browse the plugin marketplace.",
    behavior:
      "Opens Catalogue with search and category filters when the marketplace is configured. Otherwise it explains how to set it up.",
    keywords: [
      "marketplace",
      "discover",
      "install plugin",
      "installer un plugin",
      "installer une extension",
      "plugin",
      "catalogue",
      "boutique",
      "extensions",
    ],
  },
  "plugins.stacks": {
    page: "/config/plugins",
    action: "click",
    risk: "none",
    purpose: "Browse, create, and install plugin stacks.",
    behavior:
      "Opens Plugin Stacks to install bundled workflow packs of published plugins and launch their workflow guided tours.",
    keywords: [
      "stacks",
      "plugin stack",
      "packs",
      "workflow pack",
      "packs d'extensions",
      "bundle",
    ],
  },
  "plugins.updates": {
    page: "/config/plugins",
    action: "click",
    risk: "none",
    purpose: "See which installed plugins have newer versions.",
    behavior:
      "Shows available updates using the current filters. Opening this list does not install anything.",
    keywords: [
      "upgrade",
      "update",
      "mettre à jour",
      "plugin",
      "extension",
      "versions",
      "mises à jour",
    ],
  },

  "sandbox.name": {
    page: "/config/sandbox",
    action: "input",
    risk: "none",
    requires: ["sandbox.new"],
    purpose: "Name a reusable sandbox profile.",
    behavior:
      "Enter a name to identify the profile when starting a sandbox thread. Typing here only changes the draft.",
    keywords: ["profile name", "nom du profil", "bac à sable"],
    example: "document-review",
  },
  "sandbox.lifetime": {
    page: "/config/sandbox",
    action: "input",
    risk: "none",
    requires: ["sandbox.new"],
    purpose: "Limit how long a sandbox can run.",
    behavior:
      "Enter the maximum lifetime in minutes for this profile. The separate idle timeout can stop an inactive sandbox sooner.",
    keywords: ["TTL", "timeout", "durée de vie", "arrêt automatique"],
    example: "60",
  },
  "sandbox.save": {
    page: "/config/sandbox",
    action: "click",
    risk: "write",
    requires: ["sandbox.name"],
    purpose: "Save a new sandbox profile.",
    behavior:
      "Review access and resource limits, then choose Enregistrer. Check the saved notice for your profile name before choosing Next. Saving the profile does not start a sandbox.",
    keywords: [
      "create sandbox profile",
      "enregistrer le profil",
      "bac à sable",
    ],
  },
} satisfies Record<string, DashboardControl>
