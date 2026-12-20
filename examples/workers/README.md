# Worker contract examples

These two plugins exercise the static authoring preview for plugin API 1.2.0. The running host still advertises 1.1.0. No endpoint, service grant, database, runner or desktop process is created by these checks.

From the root of the Open Bot repository, inspect both fixtures.

```sh
bun scripts/plugin-dev.ts test examples/workers/intake
bun scripts/plugin-dev.ts test examples/workers/ledger
```

Both reports should contain `mode: "worker"` and `deployment: "disabled"`. Inspect the intake route's target and the ledger service. Both declare `orders.v1.record`, accept a string ID and integer amount, and return a string receipt. Changing a binding or operation on the trigger without declaring it in the imports makes the intake check fail. The [contract test](../../packages/plugin-kit/src/worker.test.ts) also compares the two plugins, since checking a single checkout cannot select a provider.

The [isolated adapter pilot](../../images/worker/README.md) runs these exact fixtures through Supabase using an explicit Docker build and separate test commands. The [broker tests](../../images/worker/README.md#broker-and-sqlite-pilot) also exercise owner grants and durable writes to a disposable ledger.

## Contract

- Declare one non-vendored file with `exec: false`. Point `worker.entry` at its name. The source is a single UTF-8 JavaScript or TypeScript module with a direct default function export and no imports. The checker parses the source without running it. It does not type-check business logic or prove the code is safe to run.
- An [intake](intake/open-bot.plugin.json) declares POST webhooks on literal, single-segment paths. Each identifies one imported method. Its [handler](intake/worker.ts) returns a proposed call. The pilot broker checks the actual arguments, approved provider and current grant.
- A [provider](ledger/open-bot.plugin.json) declares private exports and its own SQLite schema in `dashboard.database`. Each method names a table for the `database.receipt` effect. Its [handler](ledger/worker.ts) returns a proposed row. The broker owns persistence, event identity and deduplication. It adds the receipt key and original input fingerprint to each row. Only the receipt key is unique, so distinct events may carry identical orders.
- Each request or response has 1–16 required fields. Values are strings up to 1,024 UTF-8 bytes, safe integers or booleans. Extra fields fail validation. Use the dependency-free `@open-bot/plugin-kit/worker` types and helpers in host tooling. Worker payloads remain standalone.
- Desktop features, pages, other permissions, sockets and object namespaces are unavailable in these manifests. The [implementation plan](../../docs/open-bot-workers-plan.md) describes subsequent stages.

On an updated authoring desktop, use `ob-plugin validate DIR` and follow the normal council review before `ob-plugin test DIR`. The latter checks the approved revision. Live preview, execution via `ob-plugin council test`, installation and publishing remain disabled for Workers.
