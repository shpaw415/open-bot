# Worker contract examples

These plugins exercise the static authoring preview for plugin API 1.3.0. The running host still advertises 1.2.0. No endpoint, service grant, database, runner or desktop process is created by these checks.

From the root of the Open Bot repository, inspect the order fixtures.

```sh
bun scripts/plugin-dev.ts test examples/workers/intake
bun scripts/plugin-dev.ts test examples/workers/ledger
```

Both reports should contain `mode: "worker"` and `deployment: "disabled"`. Inspect the intake route's target and the ledger service. Both declare `orders.v1.record`, accept a string ID and integer amount, and return a string receipt. Changing a binding or operation on the trigger without declaring it in the imports makes the intake check fail. The [contract test](../../packages/plugin-kit/src/worker.test.ts) also compares the two plugins, since checking a single checkout cannot select a provider.

The [isolated adapter pilot](../../images/worker/README.md) runs these exact fixtures through Supabase using an explicit Docker build and separate test commands. The [broker tests](../../images/worker/README.md#broker-and-sqlite-pilot) also exercise owner grants and durable writes to a disposable ledger.

## Sensor webhook and private station log

Check the two checkouts independently.

```sh
bun scripts/plugin-dev.ts test examples/workers/sensor-hook
bun scripts/plugin-dev.ts test examples/workers/station-log
```

The [sensor manifest](sensor-hook/open-bot.plugin.json) accepts `POST /readings` with a body such as `{"device":" unit-4 ","degrees":-12,"connected":true}`. The [webhook](sensor-hook/worker.ts) trims the device name and proposes `LOG.observe`. The [provider manifest](station-log/open-bot.plugin.json) exports `telemetry.v1.observe`. Its [handler](station-log/worker.ts) normalizes the station name and proposes one row. Control stores `UNIT-4`, `-12` and `1` in `observations` with a host receipt and fingerprint. Only the receipt returns to the sender.

Review and activate each plugin independently. Have the owner create the `SENSOR_TOKEN` verifier, approve the provider and place both handlers. Follow the [SDK limits and sender protocol](../../images/worker/README.md#typed-webhooks-and-private-services) before delivering any events. The [integration test](../../apps/control/src/workers/sdk.test.ts) uses disposable accounts and checks the persisted row.

## Contract

- Declare one non-vendored file with `exec: false`. Point `worker.entry` at its name. The source is a single UTF-8 JavaScript or TypeScript module with a direct default function export and no imports. The checker parses the source without running it. It does not type-check business logic or prove the code is safe to run.
- An [intake](intake/open-bot.plugin.json) declares POST webhooks on literal, single-segment paths. Each identifies one imported method. Its [handler](intake/worker.ts) returns a proposed call. The pilot broker checks the actual arguments, approved provider and current grant.
- A [provider](ledger/open-bot.plugin.json) declares private exports and its own SQLite schema in `dashboard.database`. Each method names a table for the `database.receipt` effect. Its [handler](ledger/worker.ts) returns a proposed row. The broker owns persistence, event identity and deduplication. It adds the receipt key and original input fingerprint to each row. Only the receipt key is unique, so distinct events may carry identical orders.
- Each request or response has 1–16 required fields. Values are strings up to 1,024 UTF-8 bytes, safe integers or booleans. Extra fields fail validation. Use the dependency-free `@open-bot/plugin-kit/worker` types and helpers in host tooling. Worker payloads remain standalone.
- A [room counter](room-counter/open-bot.plugin.json) declares a single object namespace. It cannot declare imports, exports, triggers or a plugin database.
- A [live room](live-room/open-bot.plugin.json) adds the owner-only WebSocket contract to that counter. Open Bot manages the socket and renders the client.
- Desktop features, pages and other permissions are unavailable in these manifests. The [implementation plan](../../docs/open-bot-workers-plan.md) describes subsequent stages.

On an updated authoring desktop, use `ob-plugin validate DIR` and follow the normal council review before `ob-plugin test DIR`. The latter checks the approved revision. Live preview, execution via `ob-plugin council test`, ordinary plugin installation and marketplace publishing remain disabled for Workers. Use the [owner deployment controls](../../images/worker/README.md#owner-deployment-lifecycle) for the isolated pilot.

## Room counter

Run `bun scripts/plugin-dev.ts test examples/workers/room-counter`. Check the `rooms.v1` declaration in `descriptor.objects` and the permissions listed in `requiresOwnerGrant`. The example needs room membership, the increment method and permission to schedule a reset alarm. The owner authorizes them separately for each room.

The [handler](room-counter/worker.ts) receives the authorized room, its current count, an amount and an alarm flag. `env.ROOMS.getByName(input.room)` returns a reference scoped to that room. A command proposes a new count and replaces the reset alarm with one due in 60 seconds. On alarm delivery the handler proposes zero and clears the alarm. Control validates the proposal and commits the state and receipt before acknowledging it.

The SDK exports `WorkerObjectInput`, `WorkerObjectBindings<typeof descriptor.objects>` and `WorkerObjectProposal` for host tooling. Keep the handler standalone. Set `alarmMs` to an integer from 1,000 to 86,400,000 to replace the alarm, or to zero to cancel it. With increment access alone, return `alarmMs: -1` to leave the alarm unchanged. The example schedules a reset on every increment, so without alarm permission the entire command fails.

## Live room with two sessions

Run `bun scripts/plugin-dev.ts test examples/workers/live-room` to inspect `descriptor.socket`. The contract binds `/rooms` and subprotocol `openbot.rooms.v1` to `ROOMS`. A command adds an integer from 1 to 1,000. Each commit records one absolute count. A replay frame groups up to eight consecutive counts and carries the cursor of the final commit. The same [handler](live-room/worker.ts) runs on a fresh isolate for each new command or alarm. It receives no socket or session. The SDK exports `RoomClientFrame`, `RoomServerFrame` and both frame validators from `@open-bot/plugin-kit/worker`.

For the interactive example use an isolated pilot with objects and sockets enabled. The CLI only checks the declaration.

1. Stage the reviewed `live-room` bundle in Config → Plugins → Installed. As the owner, confirm its WebSocket permission at activation and authorize the room `demo` with its reset alarm.
2. Sign in to the same owner account in two separate browser profiles. In each profile open the Worker panel and choose **Join room** for `demo`. Only the host renders the controls.
3. Select **Add 1** in one profile. Both counters should show the new value. Refresh the panel to inspect each connection and its queued bytes. After a minute of inactivity both counters should return to zero.
4. Choose **Disconnect client** for one connection. This ends the selected socket. Both sessions still have permission to join. Revoke the room grant to end access for both sessions and pause the alarm.

The original room counter omits `worker.socket` and exposes no live room. These examples have different installation IDs and separate counters. Adding `worker.socket` to an existing counter requires a new review and grant. Keep credentials out of WebSocket URLs, and leave cross-account rooms and production deployment disabled.

## Versioned occupancy

Run `bun scripts/plugin-dev.ts test examples/workers/occupancy`. The [manifest](occupancy/open-bot.plugin.json) pairs `rooms.v2` with `openbot.rooms.v2`. Check `ROOMS.membership`, `ROOMS.increment`, `ROOMS.decrement` and `ROOMS.alarm` in the static report. The owner decides which permissions to grant. This example runs on the isolated listener.

1. Review and activate [the handler](occupancy/worker.ts). Create a room named `hall`. Approve increment and leave both optional permissions off. Join in two sessions of the same owner. Add one twice. Both sessions should show a count and peak of two.
2. Allow decrement and renew access. Rejoin the room. Subtract one and check that the count falls to one while the peak stays at two. Control rejects an attempt to subtract more than the current count.
3. Allow resets, renew access and join again. Add one. After 60 seconds without a change the example resets the count to zero and keeps the peak. Refresh and reconnect to verify both values.

The SDK type `WorkerObjectInputV2` includes the host-selected `method`, `version`, `peak` and `alarms` in addition to the v1 fields. A handler returns `room.commit({count, alarmMs})`. The host computes the peak and rejects another operation or an unauthorized alarm. Preserve the current alarm with `-1` when scheduling is disabled.

To upgrade an existing counter, keep its plugin ID, update the object declaration, handler and optional socket together, then follow [the migration procedure](../../images/worker/README.md#versioned-room-state). Installing `occupancy` as a separate plugin starts with independent storage.

## Order walkthrough

The Stage 5 harness exercises both example directories against an isolated control listener and a disposable SQLite ledger. Use a Linux amd64 host with Bun, the workspace dependencies and Docker. Run the two static checks above first. For an explicit sandbox run, build the pinned adapter from the repository root and use the resulting local image ID.

```sh
export TEST_WORKER_IMAGE="$(docker build --platform linux/amd64 --network none -q images/worker)"
TEST_WORKER_DOCKER=1 bun test apps/control/src/workers/http.test.ts
bun test apps/web/src/worker-panel.render.test.tsx
```

The listener tests supply the reviewed fixtures and simulate the trusted TLS proxy. They exercise the following flow once in a shared Supabase process and once in dedicated processes. The dashboard tests use simulated responses. The normal server keeps the pilot closed.

1. In the pilot, the admin owner [imports and stages](../../images/worker/README.md#owner-deployment-lifecycle) the reviewed intake and ledger separately, then confirms both versions. A frozen bundle can activate while Linux sleeps. Reading a checkout during authoring requires a running desktop.
2. In Config → Endpoints, create the intake secret first. Save it privately when displayed. Changing a credential changes the revision and retires the old grant and placement.
3. Authorize the intake’s `LEDGER.record` binding to the displayed ledger revision. Approve sharing only for trusted code, or select a dedicated process for each plugin.
4. An external sender uses the exact displayed HTTPS URL, `POST`, `Content-Type: application/json`, `X-Open-Bot-Worker-Secret` and a stable `X-Open-Bot-Event-Id`. The test order is `{"id":"sample","amount":2}`. A successful response contains only the receipt. Retrying with the same ID and order returns that receipt. Changing the amount under the same ID returns 409.
5. Choose **View receipts** to check the commit time without resending anything. Revoke access to stop new deliveries. Close the endpoint to invalidate its credential. A shared process restart affects both displayed members.

See the [listener boundary](../../images/worker/README.md#authenticated-order-pilot) for limits and recovery.
