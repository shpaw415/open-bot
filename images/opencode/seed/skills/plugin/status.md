# Locate an installed feature

Run `ob-plugin list`. It marks `(local)`, `(disabled)`, `(team pack)`, `(pack removed)`, `-> vX available`, `(setup failed — ob-plugin setup <id>)`, `(skill sync warning — re-run the install)` and `(install warning — check Config → Plugins)`.

- Find plugin apps in Apps (`/apps`), mentions in the composer and actions under the conversation title.
- Look in Config → Skills under “From <plugin>” or load a skill by name in a thread. Tools appear on PATH as `ob-plugin-<id>-*`. Check the MCP tab for servers and start a new thread for their tools.
- Jobs appear in Automations. Config → Plugins holds the settings, vault keys, public endpoint, version picker and enable switch.

| What you find | Next step |
| --- | --- |
| Setup failed or defaults still in use | [Run setup or configure](configure.md) |
| Skill sync warning or interrupted install | [Read the receipt first](install.md) |
| Install warning | Read the details in Config → Plugins. For an unknown skill, check the persona’s list against the manifest and installed skills. |
| New version, local checkout or Team Pack | [Check who controls updates](update.md) |
| Disabled or pack removed | [Restore or remove](remove.md) |
| A diagram or widget appears as code | [Check inline chat renderers](chat-renderers.md) |
| Unexpected shortcut, dock or theme | [Check conflicts](workspace.md) |
| A reproducible defect | [Report it](report.md) |

Do not edit installed plugin payloads by hand (skills, cron jobs named `plugin:<id>:...`, `/usr/local/bin/ob-plugin-<id>-*` tools, `~/.config/open-bot/plugin-<id>.json`, `~/.open-bot/plugin-init/<id>.log` setup logs). Uninstall, reinstall from `--path`, or republish instead.

To send a dashboard notification from a plugin with `permissions.notifications`, use `ob-plugin notify weather-pro "Backup done" "3 files copied"`.
