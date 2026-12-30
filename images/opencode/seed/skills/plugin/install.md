# Install and verify

For a marketplace release, check `ob-plugin info <id>` and run `ob-plugin install <id>`. Add `--version VERSION` to pin a specific release. If the marketplace requires a purchase, relay its link and stop. Only the user can buy. After purchase, check that the personal marketplace API key is set in Config → Plugins → Marketplace account.

For a local checkout, follow [review](../plugin-creator/review.md) and [testing](../plugin-creator/testing.md) first. Install the approved snapshot with `ob-plugin install --path ~/plugins-create/<slug>`. It appears as `(local)`. Edits require a new review and install.

## Consent and result

- With `manual` policy, show the requested permissions and setup to the user. Only re-run with `--yes` once they agree. With `auto`, eligible `pass` versions install directly. Respect any further consent request.
- On `human_only` for an `unreviewed` release, follow [human installation and audit](audit.md). Never bypass the gate.
- **0** — installed. Warnings can still require [setup or configuration](configure.md). If setup failed, `ob-plugin setup <id>` re-runs it.
- **1** — failed. Read the reason, including any purchase requirement.
- **2** — not done and not failed. Distinguish consent, human-only restrictions, usage errors and pending operations.

## Recover a pending install or update

Save the operation receipt ID printed before submission. A slow install returns `state: running` and a `step`. Run `ob-plugin install-status OPERATION` to read the receipt without replaying the install. The latest 32 receipts per user survive restarts.

- **Running or unknown (2).** Do not reinstall while the operation runs. After a disconnect or restart, check the saved phase and installed plugin before deciding whether to retry. Interrupted work is never replayed automatically.
- **Failed (1).** Resolve the reported failure before retrying.
- **Completed (0).** A skill-sync warning means the payload, config and MCP installed. Resolve the OpenViking issue, then repeat the completed install to sync the skill.

Large releases up to 1 GiB support HTTP Range resume. The host checks SHA-256, manifest and `CONFIG.md`. Use **Resume download** in the dashboard after a drop, or **Restart download** on integrity failure.

Once complete, [check the installed features](status.md). If setup was requested, [configure the plugin](configure.md) now. Otherwise mention any required setup without collecting credentials.

For a dependency plan, use `ob-plugin install ID --preview` and follow the [approval and recovery guide](update.md). The user's approval must cover all listed plugins, permissions and setup commands. An ordinary `--yes` cannot accept a version override.
