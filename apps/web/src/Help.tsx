import { useRef, useState } from "react"
import { MicIcon } from "./icons"
import { normalizeSearchText } from "./search"
import { NAV } from "./texts"
import "./admin-help.css"

type Guide = {
  title: string
  answer: string
  tags: string
  path: string
  action: string
}
const sections: { title: string; guides: Guide[]; admin?: boolean }[] = [
  {
    title: "Premiers pas",
    guides: [
      {
        title: "Comment commencer une tâche ?",
        answer:
          "Ouvrez une conversation et précisez le résultat souhaité. Par exemple : « Compare ces deux devis dans un tableau et indique les frais manquants. » Ajoutez les documents avant d’envoyer.",
        tags: "chat thread démarrer",
        path: "/chat",
        action: "Nouvelle conversation",
      },
      {
        title: "Aucun modèle disponible ?",
        answer:
          "Connectez un service IA, puis choisissez un modèle. Si votre équipe gère la connexion, demandez à son administrateur de vérifier les accès.",
        tags: "provider fournisseur connexion login api",
        path: "/config/providers",
        action: "Vérifier les services IA",
      },
      {
        title: "Changer de modèle ou de niveau de réflexion",
        answer:
          "Le sélecteur de la conversation ne modifie que ce fil. Pour les prochains fils, enregistrez un modèle par défaut dans les paramètres. Certains modèles ne proposent pas de niveau de réflexion.",
        tags: "thinking effort default",
        path: "/config/chat",
        action: "Choisir le modèle par défaut",
      },
      {
        title: "Joindre un fichier ou citer un projet",
        answer:
          "Utilisez « Ajouter un contexte » ou tapez @ dans le message pour rechercher un élément par son nom. Les projets se trouvent dans l’espace de travail d’Open-bot, pas sur votre ordinateur personnel.",
        tags: "mention attachment contexte files",
        path: "/projects",
        action: "Ouvrir les projets",
      },
    ],
  },
  {
    title: "Applications et tâches",
    guides: [
      {
        title: "Installer ou suspendre une extension",
        answer:
          "Vérifiez les autorisations et les commandes proposées avant de confirmer. Certaines extensions ajoutent des outils sans application visible. Pour conserver la base synchronisée, désactivez l’extension au lieu de la désinstaller.",
        tags: "plugin marketplace apps",
        path: "/config/plugins",
        action: "Gérer les extensions",
      },
      {
        title: "Programmer une automatisation",
        answer:
          "Choisissez une exécution unique ou répétée. Les expressions cron utilisent l’heure UTC. Après « Décider plus tard », retrouvez la question dans les notifications, le fil ou les automatisations. Vous avez jusqu’à sept jours pour répondre, même sur un autre appareil. Un refus ou l’expiration arrête cette exécution.",
        tags: "planning schedule cron résultat",
        path: "/automations",
        action: "Ouvrir les automatisations",
      },
      {
        title: "Retrouver une image, une vidéo ou un modèle 3D",
        answer:
          "Ouvrez l’album de la conversation dans le coffre à médias. Supprimer le fil conserve son album. Avant de supprimer un média, vérifiez si la suppression du fichier original est cochée.",
        tags: "media vault glb",
        path: "/media",
        action: "Ouvrir les médias",
      },
      {
        title: "Personnaliser un assistant",
        answer:
          "Créez un assistant avec vos consignes, puis choisissez les compétences et les connexions MCP utiles. Sélectionnez-le au début de la conversation.",
        tags: "persona skills",
        path: "/config/personas",
        action: "Gérer les assistants",
      },
    ],
  },
  {
    title: "Dépannage et compte",
    guides: [
      {
        title: "Le bureau est en veille ou la réponse tarde",
        answer:
          "La veille conserve les conversations. Envoyer un message ou ouvrir une application peut réveiller le bureau. Si une réponse tarde, vérifiez les notifications et les tâches en cours avant de renvoyer la demande.",
        tags: "desktop asleep bloqué erreur lent",
        path: "/config/processes",
        action: "Vérifier les processus",
      },
      {
        title: "Le microphone ou la lecture ne fonctionne pas",
        answer:
          "Autorisez le microphone pour ce site dans le navigateur. Vérifiez ensuite les services de dictée et de lecture séparément. Les essais peuvent consommer votre quota.",
        tags: "voice audio speech micro stt tts",
        path: "/config/voice",
        action: "Vérifier la voix",
      },
      {
        title: "La recherche en mémoire échoue",
        answer:
          "Vérifiez le diagnostic de recherche sémantique lorsque le bureau est actif. Si le fournisseur refuse la clé, vérifiez le service d’embeddings ou contactez votre administrateur.",
        tags: "openviking memory",
        path: "/config/memory",
        action: "Voir le diagnostic",
      },
      {
        title: "Sécuriser la connexion et récupérer l’accès",
        answer:
          "Ajoutez une application d’authentification ou une clé d’accès. Conservez les codes de récupération hors de cet appareil. Chaque code remplace une seule fois le second facteur après le mot de passe.",
        tags: "2fa totp passkey login password",
        path: "/config/account",
        action: "Connexion et sécurité",
      },
      {
        title: "Mon quota est atteint",
        answer:
          "Consultez votre consommation si un quota est défini. Les quotas hebdomadaires de l’instance repartent le lundi à minuit UTC. Les limites du fournisseur peuvent suivre un autre calendrier.",
        tags: "tokens usage limite",
        path: "/config/keys",
        action: "Voir les clés et le quota",
      },
    ],
  },
  {
    title: "Administration",
    admin: true,
    guides: [
      {
        title: "Inviter une personne",
        answer:
          "Dans People, créez une invitation et transmettez son code en privé. Vérifiez le compte sélectionné avant de changer son rôle.",
        tags: "invite users",
        path: "/admin",
        action: "Ouvrir People",
      },
      {
        title: "Gérer les accès et les limites de l’équipe",
        answer:
          "Dans Team, vérifiez le mode actif avant de modifier les services partagés. Consultez les limites individuelles pour ajuster les quotas et les ressources.",
        tags: "team admin quotas",
        path: "/admin?tab=team",
        action: "Ouvrir Team",
      },
    ],
  },
]

export function helpResults(query: string, isAdmin: boolean) {
  const words = normalizeSearchText(query.trim()).split(/\s+/)
  return sections
    .filter((s) => !s.admin || isAdmin)
    .map((section) => ({
      ...section,
      guides: section.guides.filter((g) => {
        const index = normalizeSearchText(
          [section.title, g.title, g.answer, g.tags, g.action].join(" "),
        )
        return words.every((w) => index.includes(w))
      }),
    }))
    .filter((s) => s.guides.length)
}

export function Help({
  en,
  go,
  onNewThread,
  isAdmin = false,
}: {
  go: (path: string) => void
  en?: boolean
  onNewThread: (seed?: string) => void
  isAdmin?: boolean
}) {
  const [query, setQuery] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const groups = helpResults(query, isAdmin)
  const count = groups.reduce((n, g) => n + g.guides.length, 0)
  const searching = Boolean(query.trim())
  return (
    <div className="ob-scroll ob-view-enter ob-guide" lang="fr">
      <div className="ob-guide-inner">
        <div className="ob-guide-actions" style={{ marginBottom: 12 }}>
          <button
            className="tour-entry"
            data-ob-tour="library"
            onClick={() => window.dispatchEvent(new Event("ob-tour"))}
          >
            ✧ {en ? "Guided Tours" : "Visites guidées"} →
          </button>
          <button
            type="button"
            onClick={() =>
              window.dispatchEvent(new CustomEvent("ob-companion-open"))
            }
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <MicIcon width={16} height={16} aria-hidden="true" />
            {en ? "Voice assistant" : "Assistant vocal"}
          </button>
        </div>
        <h1>{NAV.help}</h1>
        <p>
          Recherchez une réponse ou ouvrez directement l’outil dont vous avez
          besoin.
        </p>
        <input
          ref={input}
          type="search"
          autoComplete="off"
          placeholder="Modèle, fichiers, microphone…"
          aria-label="Rechercher dans l’aide"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation()
              setQuery("")
            }
          }}
        />
        <div className="ob-guide-actions">
          <output>
            {searching
              ? count
                ? `${count} résultat${count === 1 ? "" : "s"}`
                : "Aucun résultat. Essayez un autre mot."
              : ""}
          </output>
          {searching ? (
            <button
              type="button"
              onClick={() => {
                setQuery("")
                input.current?.focus()
              }}
            >
              Tout afficher
            </button>
          ) : (
            <>
              <button type="button" onClick={() => onNewThread()}>
                Nouvelle conversation
              </button>
              <button type="button" onClick={() => go("/config")}>
                Paramètres
              </button>
              <button type="button" onClick={() => go("/apps")}>
                Applications
              </button>
            </>
          )}
        </div>
        {groups.map((group) => (
          <section key={group.title}>
            <h2>{group.title}</h2>
            {group.guides.map((g) => (
              <details key={g.title} open={searching || undefined}>
                <summary>{g.title}</summary>
                <p>{g.answer}</p>
                <button
                  type="button"
                  onClick={() =>
                    g.path === "/chat" ? onNewThread() : go(g.path)
                  }
                >
                  {g.action} <span aria-hidden="true">→</span>
                </button>
              </details>
            ))}
          </section>
        ))}
        <p>
          Besoin d’aide pour une invitation, un mot de passe ou un quota ?
          Contactez l’administrateur de votre instance en précisant le message
          d’erreur, sans envoyer de clé ni de code.
        </p>
      </div>
    </div>
  )
}
