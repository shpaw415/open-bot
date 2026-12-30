# Dashboard languages

Open **Settings → Language** (or **Paramètres → Langue**). **Entire instance** sets French or English for everyone, including the sign-in screen. French is the default. The selection updates open dashboards without a reload. Reload already open plugin pages to get a fresh frame URL.

When an enabled plugin provides translations, **My dashboard** offers each language with its code and plugin ID. Choose a provider and save. Choose **Use instance language** and save to go back. This preference applies to your account across devices. Plugin installation alone never changes it.

The dashboard uses the selected pack for the public labels below. Everything else, including missing translations, account settings, permissions and confirmation controls, uses the built-in language. User content, assistant output, diagnostic details, provider names and plugin content retain their original text. The guide can still narrate a tour in its own language.

## Author a language pack

The [Spanish manifest](../examples/dashboard-language/open-bot.plugin.json) is a complete language-only plugin. An existing plugin can add the same field. Set `compatibility.minApiVersion` to at least `1.10.0`. For a partial translation, include just the messages you have.

```json
{
  "compatibility": { "minApiVersion": "1.10.0" },
  "dashboard": {
    "languages": [{
      "code": "pt-BR",
      "name": "Português do Brasil",
      "messages": { "nav.home": "Início", "nav.settings": "Configurações" }
    }]
  }
}
```

- Supply one to four packs with distinct canonical codes per plugin. Use a lowercase two- or three-letter language, optional title-case script and optional uppercase two-letter or three-digit region, such as `es`, `pt-BR` or `zh-Hant-TW`. English, French, their variants and noncanonical aliases are reserved or rejected.
- Use a native name up to 48 UTF-16 code units and one or more messages up to 160 units each. Include a letter or number. Omit surrounding whitespace, markup, angle brackets, braces, line breaks, control characters and bidirectional formatting controls. Unknown keys fail validation.
- Use `ob-plugin validate <dir>` with an updated control plane. Reviewers should check that labels match their destinations and that the native name accurately describes the language. No runtime code, desktop wake or additional permission is needed to display a translation.

## Account and fallback behavior

The host reads `GET /api/plugins/language` for the signed-in dashboard session. It returns the account ID, options with opaque IDs, the selection and only the selected pack’s messages. `PUT /api/plugins/language` accepts `{"selection":"<option id>"}` or `{"selection":""}` from the dashboard with normal CSRF protection. A stale choice returns 409. Both successful responses are private and uncacheable. The endpoint is unavailable to agent credentials.

The preference in `app_settings` references the account’s plugin ID, installation frame revision and locale. Disabled, released, removed or replaced installations lose eligibility. After an upgrade or re-enable, select the language again. A failed refresh falls back to the built-in language and offers a retry. The dashboard refreshes on plugin changes, selection changes and reconnect. Desktop reset also clears the reference.

The existing `PUT /api/language` setting remains host-wide. Plugin config files, `x-open-bot-language`, the frame query parameter `lang` and the frame SDK keep their `fr` or `en` contract. A personal pack never changes another plugin’s language.

## Public message keys

The [plugin-kit catalog](../packages/plugin-kit/src/dashboard-languages.ts) is the source of truth. Use the English and French values for context. Keep translated labels short enough for a narrow sidebar.

| Key | English | Français |
| --- | --- | --- |
| `nav.home` | Home | Accueil |
| `nav.chat` | Conversations | Conversations |
| `nav.apps` | Apps | Applications |
| `nav.automations` | Automations | Automatisations |
| `nav.projects` | Projects | Projets |
| `nav.media` | Media | Médias |
| `nav.settings` | Settings | Paramètres |
| `nav.help` | Help | Aide |
| `nav.desktop` | Desktop | Bureau |
| `nav.expand` | Expand navigation | Déplier la navigation |
| `nav.collapse` | Collapse navigation | Replier la navigation |
| `nav.open` | Open navigation | Ouvrir la navigation |
| `home.title` | What would you like to do today? | Que voulez-vous faire aujourd’hui? |
| `home.prompt` | Describe your task | Décrivez votre tâche |
| `home.placeholder` | Describe your task… | Décrivez votre tâche… |
| `home.recent` | Recent conversations | Conversations récentes |
| `home.upcoming` | Coming up | À venir |
| `home.noJobs` | No upcoming automations. | Aucune automatisation à venir. |
| `home.viewAll` | View all | Tout voir |
| `home.shortcuts` | Shortcuts | Raccourcis |
| `home.getStarted` | Getting started | Bien démarrer |
| `home.noApps` | Add a plugin to see its apps here. | Ajoutez une extension pour retrouver ses applications ici. |
| `search.title` | Search | Recherche |
| `search.placeholder` | Search — Ctrl K | Rechercher — Ctrl K |
| `search.mobile` | Search apps, conversations, projects… | Rechercher applications, conversations, projets… |
| `search.label` | Search destinations, apps, conversations and projects | Rechercher des destinations, applications, conversations et projets |
| `search.clear` | Clear search | Effacer la recherche |
| `search.loading` | Loading conversations and projects… | Chargement des conversations et projets… |
| `search.navigation` | Navigation | Navigation |
| `search.project` | Project | Projet |
| `chat.new` | New conversation | Nouvelle conversation |
| `chat.drafts` | Drafts | Brouillons |
| `chat.draft` | Draft | Brouillon |
| `chat.filter` | Filter loaded conversations | Filtrer les conversations chargées |
| `chat.clearFilter` | Clear conversation filter | Effacer le filtre de conversations |
| `chat.empty` | No conversations yet | Aucune conversation pour l’instant |
| `chat.select` | Select a conversation | Choisissez une conversation |
| `chat.noMessages` | No messages yet | Aucun message pour l’instant |
| `chat.loading` | Loading messages… | Chargement des messages… |
| `chat.older` | Load older messages | Charger les messages plus anciens |
| `chat.models` | Search models | Rechercher un modèle |
| `chat.noModel` | No matching models | Aucun modèle correspondant |
| `chat.files` | Files attached to the message | Fichiers joints au message |
| `apps.filter` | Filter apps | Filtrer les applications |
| `apps.clearFilter` | Clear app filter | Effacer le filtre d’applications |
| `apps.back` | Back to apps | Retour aux applications |
| `apps.favorites` | Favorites | Favoris |
| `apps.recents` | Recent | Récents |
| `apps.all` | All apps | Toutes les applications |
| `apps.app` | App | Application |
| `apps.page` | Dashboard | Tableau de bord |
| `settings.overview` | Overview | Vue d’ensemble |
| `settings.sections` | Settings sections | Sections des paramètres |
| `settings.search` | Search settings | Rechercher un paramètre |
| `settings.placeholder` | Search settings… | Rechercher un paramètre… |
| `settings.noResults` | No results. Try another search. | Aucun résultat. Essayez un autre terme. |
| `help.search` | Search help | Rechercher dans l’aide |

## Development and rollout

Use `useDashboardText()` in a component. Pass its `tr` to pure formatters and include locale-dependent inputs in memo dependencies. For a host literal, call `tr("Enregistrer")` and put the English equivalent in `english` in [translations.ts](../apps/web/src/translations.ts). For an English source, put its translation in `french`. Arguments such as `{0}` are interpolated once after lookup. Keep stored values, protocol identifiers and user content separate from display text. Use `tr.label("nav.home")` only on the public surfaces above.

Run the checks independently under the workspace Bun version.

```sh
bun --no-env-file test packages/plugin-kit/src
bun --no-env-file test apps/control/src/plugin-languages.test.ts
bun --no-env-file test apps/control/src/language.test.ts
bun --no-env-file test apps/web/src/dashboard-language.render.test.tsx
bun --no-env-file test apps/marketplace/src/lib/security.test.ts
bun run typecheck
bun run --cwd apps/web build
bun run build:doc
```

Deploy marketplace readers and review rules first. Ship control, the DB package, plugin-kit and web together. Refresh the desktop image for the CLI template, schema and authoring guides. No migration is required. Before downgrading to a control version that cannot read language manifests, remove those plugins or restore compatible versions. The saved selection is inert on earlier versions.
