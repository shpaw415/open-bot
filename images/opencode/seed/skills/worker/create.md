# Create a plugin Worker

Choose the [execution path](architecture.md) and [bindings](bindings.md) first. Use [site APIs](api.md) for a website with its own JSON routes. A plugin Worker supports the following isolated examples. Pick one per plugin.

| Starter in `examples/` | Handler |
| --- | --- |
| [sensor-hook](webhook.md) | Translate typed reports into a private call using a host-verified endpoint |
| [station-log](ledger.md) | Record a typed observation in SQLite |
| [intake](webhook.md) | Accept an order and propose one service call |
| [ledger](ledger.md) | Propose a private SQLite receipt for that call |
| [room-counter](rooms.md) | Increment one durable counter and deliver reset alarms |
| [live-room](socket.md) | Add owner sessions to the counter |
| [occupancy](rooms.md) | Track count and peak with optional decrement, resets and [v2 sockets](socket.md) |

For new plugins follow [the directive guide](../plugin-creator/directive.md). Honor an explicit effort in the current request. Default to medium. Proceed after a brief plan for a clear build request. For plan-only requests stop before copying a starter. Respect requested approvals and existing plan cards. Check for an existing solution with `ob-plugin search` and record the agreed scope, inputs, effects and grant boundaries in `DIRECTIVE.md` before coding. Use a new checkout. For example, from the desktop shell.

```sh
base="$HOME/.config/opencode/skills/worker/examples"
dir="$HOME/plugins-create/my-intake"
mkdir -p "$HOME/plugins-create" && mkdir "$dir" &&
  cp "$base/intake/open-bot.plugin.json" "$base/intake/worker.ts" "$dir/"
```

Edit the copy. Set a unique ID, version, name, description and accurate author and repository metadata. Keep `compatibility.minApiVersion` at `1.3.0` for authoring. Leave out desktop-only `dependencies`, `optionalDependencies` and top-level `services`. Worker bindings need separate grants. Declare one non-vendored file with `exec: false`. Match `worker.entry` to its **name** and `source` to the file on disk. Keep the directive out of the payload.

Write one UTF-8 strict TypeScript module with a direct default function export. No imports, require, runtime SDK, network, readable secrets, AI, mail, desktop bridge or page server. The handler proposes an effect. Control validates authority and commits it. Omit unrelated desktop features and permissions. Use [Worker checks](checks.md) after edits.
