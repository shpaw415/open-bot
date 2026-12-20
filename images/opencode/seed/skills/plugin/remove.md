# Pause, restore or remove

Check `ob-plugin list` first. A Team Pack controls held installs through the [pack skill](../pack/SKILL.md). A `(pack removed)` install can be removed but cannot be re-enabled.

## Pause and restore

`ob-plugin disable weather-pro` pauses cron jobs, unloads skills, removes MCP servers, agents, standing instructions and chat actions, and stops the page server. The generated config file and guide disappear. Settings, vault keys and the synced database remain stored.

`ob-plugin enable weather-pro` restores it from the installed manifest snapshot.

## Uninstall

`ob-plugin remove <id>` removes the installed tools, skills, personas, OpenCode contributions, page server, config file, guide, synced database and all `plugin:<id>:` jobs including the publisher guard. This also applies to a local install.

The plugin server’s own data in `~/.open-bot/pages-data/<id>/` remains. Only delete that directory if the user wants it gone.

Verify the resulting state with `ob-plugin list`.
