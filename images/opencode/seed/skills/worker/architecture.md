# Choose the execution path

Ask what starts the work, whether it must finish while Linux sleeps, who can call it and what must persist. Choose the smallest supported contract.

| Requirement | Start here | Desktop at request time |
| --- | --- | --- |
| Plugin tab, custom dashboard UI, local files or page server | [Plugin Creator](../plugin-creator/SKILL.md) | Needed for the page server |
| Private page calls a stateless function from another plugin | [Desktop services](integration.md) | Caller needs Linux |
| External sender needs deduplicated event storage | [Webhook consumer](webhook.md) and [SQLite provider](ledger.md) | Sleeps during pilot delivery |
| Owner shares a counter across sessions | [Durable room](rooms.md), optionally [WebSockets](socket.md) | Sleeps during pilot commands |
| Public or private website | [Static site](static.md), optionally [site API](api.md) or [live counter](live.md) | Sleeps after upload |

Static hosting needs operator setup. Plugin Workers and dynamic site features require the isolated pilot. Before promising availability, confirm which listener the operator runs. Normal Worker startup only checks readiness.

## Split a hybrid project

For a sensor collector with a dashboard, use separate IDs for intake and storage. The owner can inspect the provider’s receipts in Open Bot. A custom dashboard plugin is a separate checkout. The current pilot exposes no custom tab API for reading private Worker receipts. A shared plugin ID, a dependency, or a shared runtime gives no data access.

Keep `open-bot.plugin.json` for plugins and `open-bot.app.json` for sites. Never combine a Worker with a dashboard page or desktop services in one manifest. A Worker deployment reserves its ID and cannot satisfy desktop dependencies. If the request needs arbitrary SQL, external fetch, mail, AI or a desktop wake, explain the unsupported step and agree on a different execution path before coding.
