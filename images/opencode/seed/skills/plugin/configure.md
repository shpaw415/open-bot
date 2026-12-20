# Configure a plugin

If setup failed, read the error first. After correcting the cause, `ob-plugin setup <id>` re-runs it. Do not edit the generated configuration by hand.

Check `ob-plugin settings <id>` and `ob-plugin vault <id>`. If defaults or empty slots still need attention, run `ob-plugin guide <id>` and offer to follow its setup and verification steps. Skip the walkthrough when everything is configured. The guide lives at `~/.config/open-bot/plugin-<id>.CONFIG.md` while enabled.

- For ordinary settings, use `ob-plugin settings weather-pro units=imperial`. The manifest defines valid types.
- For user-held keys or secret settings, follow the [secret skill](../secret/SKILL.md). Never request a value in chat. Use `ob-secret request --session SESSION --operation plugin.store --target plugin/ID --source SLUG` for a declared `vaultCreate` slot or `--source config/KEY` for a secret setting.
- Only the user fills `vaultRead` slots. Direct them to Config → Keys for a shared provider or Plugins → Settings → Vault keys for a plugin-specific key.
- Only for a generated or service-issued value you obtained yourself, use `ob-plugin vault ID SLUG=value` with optional `--account` or `--url`. The write-only value survives disable, enable and reinstall. Never expose it in logs or the manifest.

Verify with the guide and check vault **presence** only. For unexpected behavior, [check plugin status](status.md).
