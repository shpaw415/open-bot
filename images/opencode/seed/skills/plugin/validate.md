# Validate a release candidate

For a single field see the [manifest reference](reference/manifest-fields.md). Extract only that field from `~/.config/opencode/skills/plugin/open-bot.plugin.schema.json` and never print the whole file.

Run `ob-plugin validate ~/plugins-create/NAME`. Read the final line and exit code. The `--json` form returns `{valid, outcome, verdict, warnings, errors, budget}`.

| Outcome | Exit | Action |
| --- | --- | --- |
| `valid` | 0 | Continue the release checks. |
| `valid with warnings` | 0 | Review each advisory. |
| `rejected for publish: <reason>` | 1 | Fix all reported errors together. |
| `unverified: <reason>` | 1 | The control plane did not answer or refused the check. Fix the cause and retry before drawing conclusions about the files. |

Check `ob-plugin vendored find TEXT`, `ob-plugin vendored list --status approved` or `ob-plugin vendored info NAME@VERSION`. `ob-plugin validate` never requests approval. First publish waits for a shared review, or request one early with `ob-plugin vendored request NAME@VERSION --path FILE`. An approved file can be reused only with identical bytes, package version and path.

## Worker authoring preview

For a manifest with `worker`, `ob-plugin validate DIR` and `ob-plugin doctor DIR` run static author checks for the proposed plugin API 1.2.0 contract. After council review, `ob-plugin test DIR` checks the frozen module and lists routes and required grants. Only the operator runs the separate isolated Supabase harness. `ob-plugin status ID` reads installed status without credentials. The owner manages grants and secrets in Config → Endpoints. Never send an order as a probe or request a secret. Ordinary Worker installation, publishing and live preview remain disabled.

An object Worker declares one `worker.objects` entry with `binding: "ROOMS"`, `namespace: "rooms"`, `version: 1`, `methods: ["increment"]` and `alarms: true`. Omit imports, exports, triggers and dashboard features. The static check lists the requested grants. Only the owner can authorize a room, its method and alarm delivery in the pilot.

A live room also declares `worker.socket` with path `/rooms`, protocol `openbot.rooms.v1`, binding `ROOMS`, the `increment` command and `count` event. Check the exact closed shapes against the manifest schema. Only the isolated pilot supports this contract. The owner approves the live version and authorizes each room. Never open a WebSocket from the desktop to test it.

## Doctor

For desktop plugins, doctor runs plugin code. Follow [review.md](../plugin-creator/review.md) and [testing](../plugin-creator/testing.md) first. Publishing requires the manifest to be on GitHub at the matching release tag. Plain `ob-plugin publish DIR` registers the existing tag. Only `--dev` performs the git steps for you.

Run `ob-plugin doctor ~/plugins-create/NAME`. Check its final line for `ready: …` or `not ready: N problem(s)`.

- It checks the manifest, payload size before building, declared sources, repository and tagged manifest. It also runs the dashboard UI build against the 32 MB cap and the plugin's own `bun test`.
- It warns about a placeholder CONFIG.md, unexpected JavaScript or possible personal information. It fails the gate (`not ready`) when an HTML file is missing from `files[]`.

Return to [publishing](../plugin-creator/publish.md) for the full release checks. Any change requires fresh approval and tests.
