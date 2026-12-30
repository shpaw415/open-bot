import { sourceText, type Translate } from "./translate"

/** Resolve all shared labels against one immutable locale per render tree. */
export function createTexts(tr: Translate) {
  const NAV = {
    home: tr.label("nav.home"),
    chat: tr.label("nav.chat"),
    apps: tr.label("nav.apps"),
    automations: tr.label("nav.automations"),
    projects: tr.label("nav.projects"),
    media: tr.label("nav.media"),
    settings: tr.label("nav.settings"),
    help: tr.label("nav.help"),
    admin: "Administration",
  } as const

  const BRAND = {
    /** Screen-reader line for the logo link — it now lands on Home. */
    logoLabel: tr("open-bot — aller à l’accueil"),
    tagline: tr(
      "Décrivez votre objectif. Open-bot vous aide à le réaliser et vous demande les informations nécessaires au bon moment.",
    ),
  } as const

  const SEARCH = {
    placeholder: tr.label("search.placeholder"),
    placeholderMobile: tr.label("search.mobile"),
    ariaLabel: tr.label("search.label"),
    scope: tr(
      "Destinations, applications, titres de conversations et projets — pas le contenu des messages.",
    ),
    loading: tr.label("search.loading"),
    /** Honest per-source failure lines; each keeps its own Retry. */
    conversationsUnavailable: tr("Conversations indisponibles."),
    conversationsAsleep: tr(
      "Conversations indisponibles : l’environnement est en veille.",
    ),
    projectsUnavailable: tr("Projets indisponibles."),
    wake: tr("Démarrer l’environnement"),
    clear: tr.label("search.clear"),
  } as const

  function noMatchText(query: string): string {
    return tr("Aucun résultat pour « {0} ». {1}", query, SEARCH.scope)
  }

  const STATES = {
    retry: tr("Réessayer"),
    cancel: tr("Annuler"),
    close: tr("Fermer"),
    delete: tr("Supprimer"),
    edit: tr("Modifier"),
    save: tr("Enregistrer"),
    saving: tr("Enregistrement…"),
    unsavedLeave: tr(
      "Vous avez des modifications non enregistrées. Quitter cette page quand même?",
    ),
  } as const

  /** « Environnement prêt / En veille / Démarrage » — the desktop, not a task. */
  const DESKTOP_STATE_TEXT: Record<
    "running" | "sleeping" | "starting",
    { label: string; detail: string }
  > = {
    running: {
      label: tr("Environnement prêt"),
      detail: tr("L’espace de travail d’Open-bot est démarré."),
    },
    sleeping: {
      label: tr("En veille"),
      detail: tr(
        "L’environnement de travail est en veille. Démarrez-le pour discuter ou reprendre une conversation.",
      ),
    },
    starting: {
      label: tr("Démarrage en cours"),
      detail: tr(
        "L’environnement démarre. Cela peut prendre quelques minutes.",
      ),
    },
  } as const

  const THREAD = {
    /** Generic untitled-thread label; the real title replaces it once named. */
    untitled: tr.label("chat.new"),
  } as const

  /** Daily-journey controls of the Conversations view and its composer. */
  const THREADS_UI = {
    listTitle: tr.label("nav.chat"),
    selectThreads: tr("Sélectionner les conversations"),
    selectAll: tr("Tout sélectionner"),
    deleteSelected: tr("Supprimer la sélection"),
    cancelSelection: tr("Annuler la sélection"),
    newFolder: tr("Nouveau dossier"),
    newThread: tr.label("chat.new"),
    newThreadIn: (dir: string) => tr("Nouvelle conversation dans {0}", dir),
    draftsSection: tr.label("chat.drafts"),
    draftBadge: tr.label("chat.draft"),
    discardDraft: tr("Supprimer le brouillon"),
    discardDraftFor: (label: string) =>
      tr("Supprimer le brouillon « {0} »", label),
    resumeDraft: tr("Reprendre le brouillon"),
    draftSavedBanner: (persona: string, count: number) =>
      count > 1
        ? tr("{0} brouillons sauvegardés (dernier : {1}).", count, persona)
        : tr("Brouillon ({0}) sauvegardé.", persona),
    draftPendingSync: tr("Synchronisation en attente"),
    filterLoaded: tr.label("chat.filter"),
    clearFilter: tr.label("chat.clearFilter"),
    noThreadsYet: tr.label("chat.empty"),
    selectAThread: tr.label("chat.select"),
    noMessagesYet: tr.label("chat.noMessages"),
    messagesCatchingUp: tr("Chargement des nouveaux messages…"),
    loadingMessages: tr.label("chat.loading"),
    messagesLoadFailed: tr("Impossible de charger les messages."),
    loadOlder: tr.label("chat.older"),
    loadingOlder: tr("Chargement des messages plus anciens…"),
    olderLoadFailed: tr("Impossible de charger les messages plus anciens."),
    retry: tr("Réessayer"),
    usingModel: (name: string) =>
      tr("Avec {0}. Demandez ce que vous voulez.", name),
    pickModelFirst: tr(
      "Choisissez un modèle, puis demandez ce que vous voulez.",
    ),
    startToChat: tr("Démarrez l’environnement pour discuter"),
    startDesktop: tr("Démarrer l’environnement"),
    clickToSpeak: tr("Cliquer pour parler"),
    stopRecording: tr("Cliquer ou appuyer sur Espace pour arrêter"),
    readAloudOn: tr("Lire les réponses à voix haute : activé"),
    readAloudOff: tr("Lire les réponses à voix haute : désactivé"),
    readAloud: tr("Lire les réponses à voix haute"),
    send: tr("Envoyer"),
    sendMessage: tr("Envoyer le message"),
    typeToPickApp: tr("Tapez pour choisir une application"),
    openApp: tr("Ouvrir l’application"),
    noSectionMatch: tr("Aucune section correspondante"),
    noModelMatches: tr.label("chat.noModel"),
    searchModels: tr.label("chat.models"),
    desktopStopping: tr(
      "L’environnement se met en veille. Attendez, puis renvoyez.",
    ),
    desktopNotReady: tr(
      "L’environnement n’est pas prêt. Attendez qu’il fonctionne, puis renvoyez.",
    ),
    deleteFailed: tr("Échec de la suppression"),
    renameFailed: tr("Échec du renommage"),
    newThreadFailed: tr("Échec de la création de la conversation"),
    folderSaveFailed: tr("Échec de l’enregistrement du dossier"),
    folderDeleteFailed: tr("Échec de la suppression du dossier"),
    moveFailed: tr("Échec du déplacement"),
    stopFailed: tr("Échec de l’arrêt"),
    batchPartial: (ok: number, total: number) =>
      tr(
        "{0} sur {1} conversations supprimées — les autres ont échoué",
        ok,
        total,
      ),
    // ---- management menus and dialogs -----------------------------------------
    hideThreads: tr("Masquer les conversations"),
    actionsFor: (name: string) => tr("Actions pour {0}", name),
    actionsForFolder: (name: string) => tr("Actions pour le dossier {0}", name),
    rename: tr("Renommer"),
    renameTitle: tr("Renommer la conversation"),
    titleLabel: tr("Titre"),
    moveToFolder: tr("Déplacer vers un dossier"),
    // ---- native notification rule of one conversation (⋯ menu) ---------------
    nativeNotify: tr("Notifications natives…"),
    nativeNotifyChoice: {
      inherit: (fr: boolean) =>
        fr ? "Comme les règles par type" : "Like the type rules",
      allow: (fr: boolean) => (fr ? "Toujours notifier" : "Always notify"),
      mute: (fr: boolean) => (fr ? "Ne jamais notifier" : "Never notify"),
    },
    nativeNotifyDetail: {
      inherit: (fr: boolean) =>
        fr ? "La règle de chaque type décide." : "Each type’s rule decides.",
      allow: (fr: boolean) =>
        fr
          ? "Même si le type est coupé dans Paramètres → Notifications."
          : "Even when the type is turned off in Settings → Notifications.",
      mute: (fr: boolean) =>
        fr
          ? "Réponses, demandes de l’agent et résultats de cette conversation restent dans la page."
          : "Replies, agent requests and results of this conversation stay in the page.",
    },
    nativeNotifyState: {
      inherit: (fr: boolean) =>
        fr ? "Suivent les règles par type" : "Following the type rules",
      allow: (fr: boolean) => (fr ? "Toujours notifiées" : "Always notified"),
      mute: (fr: boolean) =>
        fr ? "Coupées pour cette conversation" : "Muted for this conversation",
    },
    voiceRelay: tr("Relais vocal…"),
    voiceRelayTitle: (name: string) => tr("Relais vocal vers « {0} »", name),
    voiceRelayBody: tr(
      "Créez un code temporaire à remettre au travailleur vocal. Il permet de livrer un message seulement dans cette conversation : aucune lecture et aucun accès aux autres conversations.",
    ),
    voiceRelayTtl: tr("Expire après"),
    voiceRelayUses: tr("Livraisons permises"),
    voiceRelayCreate: tr("Créer un code"),
    voiceRelayCreating: tr("Création…"),
    voiceRelayHandle: tr("Code de relais (affiché une seule fois)"),
    voiceRelayOnce: tr(
      "Copiez ce code maintenant : il ne sera plus affiché après la fermeture.",
    ),
    voiceRelayCopy: tr("Copier"),
    voiceRelayCopied: tr("Copié"),
    voiceRelayActive: tr("Codes actifs et récents"),
    voiceRelayNone: tr("Aucun code pour cette conversation."),
    voiceRelayRevoke: tr("Révoquer"),
    voiceRelayRevoked: tr("Révoqué"),
    voiceRelayExpired: tr("Expiré"),
    voiceRelayUsed: tr("Épuisé"),
    voiceRelayReady: tr("Actif"),
    voiceRelayRemaining: (count: number) =>
      tr.fr
        ? `${count} livraison${count > 1 ? "s" : ""} restante${count > 1 ? "s" : ""}`
        : `${count} ${count === 1 ? "delivery" : "deliveries"} remaining`,
    voiceRelayExpires: (when: string) => tr("Expire le {0}", when),
    voiceRelayLoadFailed: tr("Impossible de charger les codes de relais."),
    voiceRelayCreateFailed: tr("Impossible de créer le code de relais."),
    voiceRelayRevokeFailed: tr("Impossible de révoquer le code de relais."),
    voiceRelayMinutes: (count: number) =>
      count >= 60
        ? tr("{0} heure{1}", count / 60, count > 60 ? "s" : "")
        : `${count} minutes`,
    abort: tr("Interrompre"),
    delete: tr("Supprimer"),
    deleteTitle: tr("Supprimer la conversation ?"),
    deleteBody: (name: string) =>
      tr(
        "Supprime « {0} » et tous ses messages. Cette action est irréversible.",
        name,
      ),
    deleteManyTitle: (count: number) =>
      tr("Supprimer {0} conversations ?", count),
    deleteManyBody: (count: number) =>
      tr(
        "Supprime {0} conversations et tous leurs messages. Cette action est irréversible.",
        count,
      ),
    noFolder: tr("Aucun dossier"),
    noFoldersYet: tr("Aucun dossier — créez-en un d’abord"),
    newFolderTitle: tr("Nouveau dossier"),
    renameFolderTitle: tr("Renommer le dossier"),
    renameFolder: tr("Renommer le dossier"),
    folderNameLabel: tr("Nom"),
    folderHint: tr(
      "Les dossiers regroupent les conversations par thème sur le tableau de bord. Supprimer un dossier conserve ses conversations.",
    ),
    create: tr("Créer"),
    folderDeleteTitle: (name: string) => tr("Supprimer « {0} » ?", name),
    folderDeleteBody: tr(
      "Le dossier est retiré et ses conversations reviennent dans le groupe « Conversations ». Aucune conversation n’est supprimée.",
    ),
    deleteFolder: tr("Supprimer le dossier"),
    selectedCount: (count: number) =>
      tr.fr
        ? `${count} sélectionnée${count > 1 ? "s" : ""}`
        : `${count} selected`,
    desktopOptions: tr("Options de l’environnement"),
    desktopDrawer: tr("Environnement"),
    startDesktopShort: tr("Démarrer"),
    desktopDrawerHint: tr(
      "Le modèle et le niveau de réflexion se règlent en bas de la conversation.",
    ),
    screenAsleep: tr("L’environnement est en veille"),
    screenAsleepBody: tr(
      "Démarrez l’environnement pour discuter avec OpenCode.",
    ),
    noThreadSelected: tr("Aucune conversation sélectionnée"),
    noThreadSelectedBody: tr(
      "Sélectionnez une conversation pour ouvrir son écran.",
    ),
    sleepStopping: tr("Mise en veille de l’environnement…"),
    screenViewOnly: (name: string) =>
      tr("Écran de {0}. Vue seule jusqu’à la prise de contrôle.", name),
    takeControl: tr("Prendre le contrôle"),
    reloadScreen: tr("Recharger l’écran"),
    popOut: tr("Ouvrir dans une fenêtre"),
    screenUnavailable: tr("Écran indisponible"),
    screenOpening: tr("Ouverture de l’écran"),
    screenOpeningBody: tr("Ouverture de l’écran de cette conversation…"),
    screenNeedYou: tr("L’agent a besoin de vous"),
    screenLiveView: tr("En direct · vue seule"),
    screenYouDrive: tr("Vous conduisez — l’agent est en pause"),
    screenYouDriveShort: tr("Vous conduisez"),
    screenStepTake: tr("Prenez le contrôle"),
    screenStepTaken: tr("Contrôle pris"),
    screenStepAct: tr("Faites l’action"),
    screenStepGive: tr("Rendez la main"),
    screenStepActNow: tr("Étape 2 — à vous de jouer · l’agent est en pause"),
    screenDoneYours: tr("C’est fait, à toi"),
    screenDonePlain: tr("C’est fait"),
    screenReleaseSilent: tr("Rendre sans message"),
    screenRelease: tr("Rendre la main"),
    screenLater: tr("Pas maintenant"),
    screenResume: tr("Reprendre"),
    screenHandedBack: tr("Écran rendu à l’agent"),
    screenHandedBackBody: tr("il reprend la conversation."),
    screenShared: tr("Écran partagé par l’agent"),
    screenSharedLater: tr("reporté — l’agent attend toujours."),
    screenSharedOlder: tr("remplacé par un partage plus récent."),
    screenOpenedAside: tr("Écran ouvert à côté"),
    screenWaitingPill: tr("L’agent attend l’écran"),
    screenOpeningNow: tr("L’écran arrive…"),
    screenOpeningHint: tr("Connexion à l’écran de cette conversation"),
    screenAsleepCard: tr(
      "L’écran de cette conversation s’ouvrira dès le démarrage.",
    ),
    screenStartDesktop: tr("Démarrer l’environnement"),
    screenErrorBody: tr(
      "La connexion à l’écran a échoué. L’agent est toujours en pause sur cette tâche.",
    ),
    screenRetry: tr("Réessayer"),
    screenOpenStage: tr("Ouvrir l’écran"),
    screenCloseStage: tr("Fermer l’écran"),
    screenFit: tr("Ajuster"),
    screenFitWindow: tr("Ajuster à la fenêtre"),
    screenFitNative: tr("Taille réelle (1:1)"),
    screenDisplay: tr("Affichage"),
    screenKeys: tr("Touches"),
    screenKeysHint: tr("Échap prolongé = rendre la main"),
    screenKeyEscape: tr("Échap"),
    screenKeyCtrlAltDel: tr("Ctrl+Alt+Suppr"),
    screenPasteText: tr("Coller du texte…"),
    screenPaste: tr("Coller"),
    screenKeyboard: tr("Clavier"),
    screenKeyboardCaptured: tr("Clavier capturé — Échap prolongé pour sortir"),
    screenApps: tr.label("nav.apps"),
    screenFullscreen: tr("Plein écran"),
    screenCancel: tr("Annuler"),
    stopReply: tr("Arrêter"),
    stopReplyAria: tr("Arrêter la réponse"),
    queued: tr("En attente"),
    queuedHint: tr("Envoyé dès que la réponse en cours se termine"),
    forceSend: tr("Envoyer maintenant (interrompt la réponse en cours)"),
    removeQueued: tr("Retirer de la file d’attente"),
    joinedFiles: tr.label("chat.files"),
    previewJoined: (name: string) => tr("Aperçu plein écran de {0}", name),
    removeJoined: (name: string) => tr("Retirer {0}", name),
    queueFull: (count: number) =>
      tr(
        "File d’attente pleine ({0} messages) — attendez la fin de la réponse.",
        count,
      ),
    queuedSection: (count: number) =>
      count === 1
        ? tr("1 message en attente")
        : tr("{0} messages en attente", count),
    queuedShowAll: (count: number) =>
      tr("Afficher les {0} messages en attente", count),
    queuedShowFewer: tr("Réduire"),
    sendNow: tr("Envoyer maintenant"),
    interruptAndSend: tr("Interrompre et envoyer"),
    editQueued: tr("Modifier le message en attente"),
    saveQueuedEdit: tr("Enregistrer"),
    cancelEdit: tr("Annuler"),
    copyMessage: tr("Copier le message"),
    copiedMessage: tr("Copié"),
    splitThread: tr("Nouvelle conversation jusqu’à ce message"),
    splitThreadFailed: tr("Échec de la création de la conversation"),
    splitThreadBusy: tr(
      "La conversation travaille encore — attendez la fin de la réponse ou arrêtez-la, puis réessayez.",
    ),
    splittingThread: tr("Création de la conversation…"),
    workedFor: (duration: string, steps: number) =>
      duration
        ? tr(
            "A travaillé {0} · {1} {2}",
            duration,
            steps,
            steps === 1 ? tr("étape") : tr("étapes"),
          )
        : tr(
            "A travaillé · {0} {1}",
            steps,
            steps === 1 ? tr("étape") : tr("étapes"),
          ),
    workingSteps: (steps: number) =>
      tr("En cours · {0} {1}", steps, steps === 1 ? tr("étape") : tr("étapes")),
    working: tr("En cours"),
    workingSince: (duration: string) =>
      duration
        ? tr("{0} depuis {1}", THREADS_UI.working, duration)
        : THREADS_UI.working,
    folderWorking: (count: number, duration: string) => {
      const base =
        count === 1
          ? tr("1 conversation en cours")
          : tr("{0} conversations en cours", count)
      return duration ? tr("{0} · depuis {1}", base, duration) : base
    },
  } as const

  /** Copy-to-clipboard button shown on code blocks in chat and council transcripts. */
  const CODE_COPY = {
    copy: tr("Copier le code"),
    copied: tr("Copié"),
  } as const

  /** Controls of the Applications view. */
  const APPS_UI = {
    filter: tr.label("apps.filter"),
    clearFilter: tr.label("apps.clearFilter"),
    backToApps: tr.label("apps.back"),
    noMatch: (query: string) => tr("Aucune application pour « {0} ».", query),
    addApp: tr("Ajouter une application"),
    manageExtensions: tr("Gérer les extensions"),
    favorites: tr.label("apps.favorites"),
    recents: tr.label("apps.recents"),
    allApps: tr.label("apps.all"),
    addFavorite: (title: string) => tr("Ajouter « {0} » aux favoris", title),
    removeFavorite: (title: string) => tr("Retirer « {0} » des favoris", title),
    configurePlugin: (name: string) => tr("Configurer « {0} »", name),
    kindApp: tr.label("apps.app"),
    kindPage: tr.label("apps.page"),
    kindIframe: tr("Lien externe"),
  } as const

  /** The Config page's model + thinking journey (daily-essential settings). */
  const CONFIG_CHAT = {
    modelTitle: tr("Modèle de conversation par défaut"),
    modelDescription: tr(
      "Présélectionné pour les nouvelles conversations et enregistré comme modèle par défaut de votre environnement.",
    ),
    modelLocked: tr(
      "Choisi par votre administrateur — le mode équipe de l’hôte applique ce modèle à tout le monde.",
    ),
    modelLockedHint: tr(
      "Choisi par votre administrateur — le modèle de conversation partagé s’applique à tout le monde.",
    ),
    locked: tr("Verrouillé"),
    notSet: tr("Non choisi"),
    modelLabel: tr("Modèle par défaut"),
    loadingModels: tr("Chargement des modèles"),
    savedModel: tr(
      "Enregistré. Les nouvelles conversations commenceront avec ce modèle.",
    ),
    noDefaultYet: tr(
      "Aucun modèle par défaut choisi — les nouvelles conversations démarrent avec un sélecteur vide.",
    ),
    saveModel: tr("Enregistrer le modèle"),
    saving: tr("Enregistrement…"),
    unsaved: tr("non enregistré"),
    reloadList: tr("Actualiser la liste"),
    effortTitle: tr("Niveau de réflexion"),
    effortDescription: tr(
      "Le raisonnement que le modèle consacre à chaque réponse. Les options viennent des variantes prises en charge par le modèle par défaut.",
    ),
    effortModelDefault: tr("Par défaut du modèle"),
    savedEffort: tr(
      "Enregistré. Le prochain message de chaque conversation utilisera ce niveau.",
    ),
    effortPickModelFirst: tr(
      "Choisissez d’abord un modèle par défaut — ses niveaux de réflexion apparaîtront ici.",
    ),
    effortNoVariants: tr("Ce modèle n’a pas de variantes de réflexion."),
    saveEffort: tr("Enregistrer"),
    stepCapTitle: tr("Limite d’étapes par tour"),
    stepCapDescription: tr(
      "Nombre maximal d’étapes que l’assistant peut enchaîner dans un tour avant de devoir répondre. Laissez vide pour la valeur par défaut (512).",
    ),
    stepCapLabel: tr("Limite d’étapes"),
    stepCapPlaceholder: tr("512 (par défaut)"),
    stepCapHint: tr(
      "L’enregistrement redémarre l’assistant (les tours en cours se terminent d’abord). Les sessions « sans limite » restent sans limite.",
    ),
    stepCapSaved: tr(
      "Enregistré. La nouvelle limite s’applique aux prochains tours.",
    ),
    stepCapInvalid: tr("Entrez un nombre entier entre 1 et 100000, ou vide."),
    saveStepCap: tr("Enregistrer la limite"),
  } as const
  return {
    tr,
    NAV,
    BRAND,
    SEARCH,
    noMatchText,
    STATES,
    DESKTOP_STATE_TEXT,
    THREAD,
    THREADS_UI,
    CODE_COPY,
    APPS_UI,
    CONFIG_CHAT,
  }
}

export const {
  NAV,
  BRAND,
  SEARCH,
  noMatchText,
  STATES,
  DESKTOP_STATE_TEXT,
  THREAD,
  THREADS_UI,
  CODE_COPY,
  APPS_UI,
  CONFIG_CHAT,
} = createTexts(sourceText)
