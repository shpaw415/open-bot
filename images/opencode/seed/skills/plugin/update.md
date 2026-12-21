# Update or pin a plugin

Check `ob-plugin list` first. Route by ownership before changing anything.

- **Team Pack.** An administrator moves the version for every recipient with `ob-pack update <pack> <id>` in the [pack skill](../pack/SKILL.md), never by reinstalling here. If the pack was removed, [remove the retired install](remove.md) before a personal install.
- **Local.** Return to the [creator workflow](../plugin-creator/SKILL.md) for source edits and reinstall the reviewed snapshot from its checkout.
- **Marketplace.** `ob-plugin outdated` lists available updates. `ob-plugin update <id>` installs it and `ob-plugin update <id> VERSION` pins a specific semver or dev tag. Config → Plugins offers automatic updates to approved versions (`off` by default, or `stable`).

Apply the same [consent and receipt checks](install.md) as a new install. Verify the installed version with `ob-plugin list`. If settings changed, follow [configuration](configure.md).

## Dependencies and recovery

Inspect `ob-plugin dependencies ID`, `ob-plugin dependents ID` and `ob-plugin check` before moving a shared version. Preview with `ob-plugin update ID VERSION --preview`. Show the user the exact plugin changes, permissions, root commands and affected consumers. After approval repeat with `--approve-plan DIGEST` in place of `--preview`. Add `--override` only for an explicitly accepted version conflict. A changed digest needs fresh review.

Use `ob-plugin history ID` and `ob-plugin rollback ID POINT --preview` to review an old marketplace version. The same approval flags apply. Rollback checks the old release again and pauses automatic updates. It cannot undo database migrations, secrets or external side effects. Inspect the receipt and run `ob-plugin doctor --dependencies` after recovery. A nonzero exit includes accepted incompatibilities.
