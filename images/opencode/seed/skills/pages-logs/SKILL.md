---
name: pages-logs
description: Read Cloudflare Pages deployments, build settings, and past BUILD logs with ob-pages-logs through the existing Wrangler login. Use when a Pages build failed and you need its build log or the build command — not live Functions logs.
---

# Pages build diagnostics (ob-pages-logs)

`ob-pages-logs` reads Cloudflare Pages through the documented REST API with
the credential Wrangler already holds on this desktop (the `wrangler login`
session, or `CLOUDFLARE_API_TOKEN`). It only sends GET requests — nothing here
deploys, deletes, or retries a deployment — and it never prints the
credential.

Use it when a Pages build failed and the dashboard would need the user's 2FA:
`gh check-runs` and `wrangler pages deployment list` only say "Build failed".
The build log and the build command that actually ran come from here.

## The ladder

```sh
# 0. only if the project name is unknown
wrangler pages project list --json

# 1. find the deployment (newest first)
ob-pages-logs deployments PROJECT --env production --json

# 2. read its build settings, stage timings, and BUILD LOG (last 200 lines)
ob-pages-logs build PROJECT DEPLOYMENT_ID --json
ob-pages-logs build PROJECT DEPLOYMENT_ID --lines 2000

# 3. only for the LIVE site: print the documented Functions log one-liner
ob-pages-logs functions PROJECT
```

- `deployments` lists id, created time, environment, URL, stage/status,
  trigger, and short commit. `--limit N` (default 10), `--env production|preview`.
- `build` returns the build command, root and output directory, source and
  commit, every stage with its duration, the env var **names** (values are
  never shown), and the build log labelled `build log`. It is the only way to
  read a past build's log from here.
- `functions` runs nothing. It prints
  `wrangler pages deployment tail --project-name PROJECT`, labelled
  **live Functions logs (not a build log)** — that command streams the
  invocation logs of the deployed Functions until stopped, so start it through
  the `processes` skill (`ob-process start -- wrangler pages deployment tail
  --project-name PROJECT`) if the live site is what needs debugging.

Pass `--account ID` when the credential has several accounts — the CLI
refuses to guess and lists them (`CLOUDFLARE_ACCOUNT_ID` works too).

## Build log or Functions log?

- **Build log**: what happened while Cloudflare built the commit (clone,
  install, the build command). Diagnose "Build failed" here — the failing
  stage and its error lines are at the end of the log.
- **Live Functions log**: runtime invocations after the deploy. It can never
  explain a failed build.

## Auth answers

Success is JSON on stdout (`--json` is pretty-printed). Errors are typed JSON
on stderr: exit 1, or exit 2 for a usage mistake.

- `auth_missing` — no `CLOUDFLARE_API_TOKEN` and no Wrangler session. Fix:
  `wrangler login`. `--browser=false` prints the link; open it in the thread
  browser with `ob-chrome navigate`. `--device --browser=false` needs no
  callback port. A 2FA or passkey step belongs to the user: hand the screen
  over for it.
- `token_expired` — with `wranglerChecked: true` the session expired and
  Wrangler itself could not renew it (the CLI asks Wrangler
  non-interactively before saying so): run `wrangler login` again. With
  `wranglerChecked: false` Wrangler could not be asked: run
  `wrangler whoami` first — Wrangler renews a session itself on its read
  commands while the refresh token is still valid.
- `http_403` — the credential lacks Pages: Read.
- `not_found` — wrong project name, deployment id, or account.
- `unsupported` — Wrangler keeps its session in a keyring-encrypted file or a
  named profile this CLI cannot read: set `CLOUDFLARE_API_TOKEN` (Pages: Read).

A 2FA wall in the dashboard or in the browser login does **not** prove the
OAuth session expired. `wrangler whoami` is the check — never conclude expiry
from the browser alone.

## Rules

- Never run `wrangler auth token`, never read or print the Wrangler
  credential file, and never put a token in a command, a file, or a reply.
  `ob-pages-logs` and Wrangler use the session inside their own process.
- Never "fix" a build by redeploying from here (`wrangler pages deploy`, a
  retry, a deploy hook): read, diagnose, report. A redeploy is the user's
  call.
- When reporting, name the stage that failed, quote the last error lines of
  the build log, and state the build command that ran.
