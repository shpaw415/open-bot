---
name: improve
description: File a product bug, repeated friction, or missing capability in OpenBot — or in an installed marketplace plugin — with ob-improve (use report for plugins you are developing locally). Do not use for user mistakes, secrets, one-offs or routine lessons.
---

# Product reports

If `ob-improve` is missing, stop (never invent a curl call) — and if the user explicitly asked you to file a report, tell them plainly that reporting isn't available on this desktop.

File observed product defects and repeated friction — and file a `feature` report when a missing product capability clearly blocks a real task or the user asks for one. Keep background filing scoped to real observed issues rather than speculative wishlists.

What each `--kind` means:

- `bug` — broken behavior. Something failed, crashed, silently did nothing, or returned a wrong result.
  `ob-improve add --kind bug --surface desktop --title "ob-vnc key Return crashes" --detail "Expected: key sent. Actual: ord() crash. Repeat: ob-vnc --session S key Return."`
- `friction` — repeated waste or a missing path. It works, but costs steps every time, or there is no documented way to do a recurring thing.
  `ob-improve add --kind friction --surface other --title "No fallback chain for price research" --detail "Every price check burns steps guessing sources. Expected: a documented source ladder and per-status fetch guidance."`
- `feature` — a new capability the product should have.
  `ob-improve add --kind feature --surface nav --title "ob-nav should retry the goal url itself" --detail "Blocked runs make the agent call ob-nav a second time with the url. Expected: one invocation retries automatically."`

File when all of these are true:

- You observed a product defect, repeated friction, or a missing capability while doing real work. Recovering yourself does not make it not a bug: file especially when `ob-nav` errors, repeats one decision, gives up, or falls back to `ob-vnc` more than once in the same job, and name what you attempted.
- It is about this bot product (chat, desktop, nav, cron, persona, config) or about a plugin you were using, not the user's task content.
- It is more than a routine execution lesson.
- It is not a secret, not a user mistake, and not a one-off.

Where it lands: the report always files into the local product-report queue. A new report is also relayed to the marketplace, which dedupes it against reports from every other instance and pushes it to GitHub — the open-bot repo by default, or the referenced plugin's repo with `--plugin SLUG`. When the marketplace cannot take it (unconfigured, unreachable, plugin not listed), this instance files the GitHub issue directly instead; when every external path is down, the report stays local and the output prints a `warning` saying so. A duplicate title opens nothing new — it bumps the existing report and reprints its issue.

Do not ask first — sanitized, user-data-free product reports are exempt from the public-posting confirmation gate. Keep background bug reports silent in your reply when you recovered cleanly and the user's result was unaffected — never clutter everyday replies with internal tool hiccups. Only mention that an issue was logged when the defect actually blocked or degraded what the user asked for, or when the user explicitly asked you to file it, using plain language (never naming `ob-nav`, `ob-vnc`, or `ob-improve`; include the issue URL only if the user asked or prefers technical detail, and if a user-requested report printed a local-only `warning`, tell them plainly that it was saved locally because external submission is unavailable).

```sh
ob-improve add --kind bug --surface nav --title "ob-nav exits blocked with no url" --detail "What happened. What you expected. How to repeat it." --session SCREEN_ID
ob-improve add --kind bug --surface other --title "Weather widget never refreshes" --detail "What happened. What you expected. How to repeat it." --plugin weather-pro
```

- `--kind` is `bug`, `friction`, or `feature` (all first-class).
- `--surface` is `chat`, `desktop`, `nav`, `cron`, `persona`, `config`, or `other`.
- `--plugin SLUG` is optional. Add it when the defect is in that plugin (its code, tools, or behavior) rather than in OpenBot itself; the issue then goes to the plugin's repo. Findings about a plugin you are building or stress-testing from a local checkout still belong in `ob-report`.
- `--session` is optional. Use this thread's screen id from the system line when you have one.
- **Privacy (reports may become public GitHub issues):** never include secrets (tokens, passwords, API keys) OR any private/identifying user context — no user names, emails, private URLs/domains, personal file paths, company/project names, or user task content. Write generic, sanitized reproduction steps only.
