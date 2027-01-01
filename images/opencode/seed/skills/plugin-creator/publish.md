# Publish an authorized release

Keep local builds private by default. Only publish when requested and separately authorized. Explain the repository, tag and release that will change. Even `--dev` can push source, move a remote tag and replace a release. A development start, review pass or local installation gives no publication consent.

Set the intended version **before** review. Any edit (including a version bump) requires a fresh council and test ladder. Only publish after `testing.md` and [Cleanup](cleanup.md) pass on the installed snapshot. Verify `ob-plugin council check DIR` before any push, release or hand-over, including dev. The marketplace reviews the GitHub tag separately; it must match the reviewed files.

## Verify dependencies before any push, dev or stable release

Trace companion commands, setup and cron scripts, skills, hard-coded and computed app IDs, embedded dashboards and data flows. Match every plugin you rely on to [the manifest](manifest.md). Put required plugins in `dependencies` and only integrations with a working fallback in `optionalDependencies`. Never omit a dependency or mark it optional to get through review.

For **each ID in both maps** run `ob-plugin info ID`. Require an approved listing and a matching stable numeric version with status `pass` in `review.versions`. Check the exact pin or a compatible release anywhere in the range, including older releases. Local installs, dev tags, prereleases, pending and unreviewed versions do not qualify. If missing or unverified, stop publication. Explain which provider and version must be published first or correct the range and repeat review and tests. This also applies when an oversized release prevents marketplace inspection of the full payload.

## While iterating: the dev channel

Set `version` to a short lowercase tag (`beta-1`) and let one command run the whole loop — commit, push, force-move the `v<tag>` tag, clobber the release, publish, wait for review, reinstall pinned:

```sh
cd ~/plugins-create/NAME
ob-plugin publish ~/plugins-create/NAME --dev   # --no-commit if already committed; --attach-asset uploads <id>-<version>.tar.gz (automatic when >64 MiB)
```

Dev versions pass the same security review and consent as stable but stay out of marketplace search and never become "latest". Reinstalling the pinned version picks up a republish. For an authorized dev release, repeat the stress tests on the pinned install.

## Pre-publish gate (every time)

See [validation and doctor](../plugin/validate.md) for failure causes and vendored reviews. Publish only your own validated work.

1. `tsc --noEmit -p tsconfig.json`, `bun test`, and `ob-plugin compat-test ~/plugins-create/NAME` (for page servers) green.
2. `ob-plugin validate ~/plugins-create/NAME` ends with `valid` (or `valid with warnings` you have read) — never publish on a `rejected for publish` line; its reason names the window, the file and the fix. `unverified: <reason>` means the control plane reached no verdict — it did not answer, or it refused the check and the reason names what it said; nothing local is proven wrong: fix that cause and retry the validate.
3. **Review council passed (`review.md`):** Security, Good practices, UI/UX (for dashboards, textbox buttons/renderers or `chat.renderers`), and Directive (whenever `DIRECTIVE.md` exists) each reached the agreed score with no required changes and the council is closed.
4. `ob-plugin doctor ~/plugins-create/NAME` — manifest, repo reachability, `v<version>` tag, payload size budget & 32 MB UI build, forbidden config/`node_modules` & `@open-bot/plugin-server/*` subpath checks, `minApiVersion >= 1.1.0`, strict TS & `tsc --noEmit`, guided tour check, `publicRoutes` advisory, sandboxed `compat-test` and `*.test.ts` run, CONFIG.md placeholder, and privacy checks in one pass. Fix everything it flags before publishing.
5. **Privacy self-check:** load the `plugin-privacy` skill. No real names, contacts, addresses, keys, or schedule entries in any file — placeholders (`Acme Corp`, `Alex`, `example.com`) and runtime personalization only. The marketplace AI review rejects leaks and reads CONFIG.md as a steering vector, so CONFIG.md configures this plugin and nothing else.
6. CONFIG.md filled (when configs/vault exist), README written for the person deciding whether to install.

## First stable release

```sh
cd ~/plugins-create/NAME
# 1.0.0 already reviewed and tested
ob-plugin council check ~/plugins-create/NAME
ob-plugin validate ~/plugins-create/NAME
git init -b main && git add -A && git commit -m "v1.0.0"
gh repo create OWNER/NAME --public --source . --push
gh release create v1.0.0 -R OWNER/NAME --notes "First release"
ob-plugin doctor ~/plugins-create/NAME
ob-plugin publish ~/plugins-create/NAME
```

The `repo` manifest field must match the GitHub repo, and a release tagged `v<version>` must exist — publish reads the manifest from that tag. `ob-plugin publish` queues the marketplace review — two passes, security and privacy — and waits up to 8 minutes for `pass` / `unreviewed` / `concern` / `error`. A transient failure (model error, empty or verdict-less reply) is retried by the marketplace on its own: the CLI says `retrying` and `ob-plugin review NAME --version X` polls it — wait, do not republish. Only a final failure after those retries needs a republish; space those out instead of hammering. Address a `concern` on the merits (token handling, public-endpoint validation, privacy) before republishing. `ob-plugin publish` exits by that verdict: `0` passed or `unreviewed` (passed versions install via CLI or dashboard; oversized `unreviewed` versions require manual human confirmation in the open-bot Dashboard), `3` still in flight (waitable — poll with `ob-plugin review NAME --version X`), `1` failed or rejected. A non-zero exit means the version is not installable yet: an install refused on its review prints the command to run next, and `ob-plugin info NAME` lists each version's review state.

Use [review status](../plugin/review-status.md) to resolve a pending verdict, then follow [install and verify](../plugin/install.md) for an approved version. For `unreviewed`, follow [human installation and audit](../plugin/audit.md).

## Large plugins (>64 MiB up to 1 GiB) & direct GitHub Releases

- Local review snapshots (`ob-plugin council` / `install --path`) accept regular files up to **1 GiB** (4,096 files, 512-char paths).
- Releases whose archive is `<= 64 MiB` are archived in Marketplace R2 (and earn `pass` when non-vendored `files[]` fit within 250,000 chars/file and 500,000 chars total, or `unreviewed` when payloads exceed those text windows).
- Releases `> 64 MiB` (up to **1 GiB**) are hosted **directly on GitHub Releases** instead of R2: `ob-plugin publish DIR` (both stable and `--dev`) automatically packages `<id>-<version>.tar.gz` from tag `v<version>` and uploads it to the GitHub Release whenever it exceeds 64 MiB (pass `--attach-asset` to upload explicitly; requires `gh auth login` and a **public**, non-draft GitHub repo/release).
- The marketplace pins GitHub's immutable asset SHA-256, verifies `open-bot.plugin.json` and raw `CONFIG.md` bytes at tag `v<version>`, runs static + AI checks on manifest/setup/cron/agentsMd/`CONFIG.md`, and lists the version as `unreviewed`.
- Control planes stream direct GitHub Release installs with **HTTP Range resume** and verify full-file SHA-256 + manifest + `CONFIG.md` bindings before extraction; if a download drops, the Dashboard install panel offers **Resume download** (or **Restart download** on integrity failure). After the user installs an `unreviewed` plugin from the Dashboard, you can run `ob-plugin inspect <id>`, audit the installed files, and call `ob-plugin ask-trust <id> --verdict trustworthy|untrustworthy --analysis "..." [--reason "..."]` so the user can confirm and publish their own community trust rating.

## Every change after that

Bump `version` → fresh review council (`review.md`) → test ladder + `ob-plugin validate` → [Cleanup](cleanup.md) → commit → `gh release create v<version>` → `ob-plugin doctor` → `ob-plugin publish` (pass `--yes` only for non-interactive confirmation after council check) → `ob-plugin install NAME [--version X] [--yes]` (`ob-plugin install-status OP` polls async installs). Never retag a stable version; never publish another creator's plugin under your name; never publish a manifest you did not validate.

## Premium (only when the user asks for a paid listing)

`pricing: {model: "one-time", amount: <USD cents, 99–50000>}` makes the listing paid; users buy once and own updates forever. To allow paid distribution through Team Packs, also opt into `pricing.organization`: `{ model: "unlimited" | "per-seat", amount: 99..50000 }` or `{ model: "tiered", tiers: [{ seats: 1..1000000, amount: 99..50000 }] }` (1–32 strictly increasing seat tiers). If an install fails as unpurchased, relay the marketplace buy link to the user and stop — buying is a human step, never attempt to purchase.

## The guard cron is yours

Publish creates a daily `plugin:NAME:guard` job. See [guard triage](../plugin/guard.md) for read-only review, Attention Center actions and maintenance. Never install, merge or publish from cron.
