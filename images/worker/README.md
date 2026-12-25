# Supabase adapter pilot

Stage 2 runs the [order examples](../../examples/workers/README.md) in an isolated test harness on Linux amd64. Stage 15 also lets control start a disposable readiness probe. The Stage 5 tests use a temporary loopback listener. Normal control startup still refuses Worker installation, grants, production execution and desktop fallback.

## Run the checks

Use a local Docker daemon and Bun with the repository dependencies installed. From the root of the checkout, build the image once. Docker may need registry access to obtain the two base images pinned in the [Dockerfile](Dockerfile). Each invocation uses the local image ID with pulls disabled. Keep the output from a build you trust. Never use a tag or let a manifest or caller select the image.

```sh
export TEST_WORKER_IMAGE="$(bun run images --worker)"
TEST_WORKER_DOCKER=1 bun test apps/control/src/workers apps/control/src/worker-contract.test.ts
bun scripts/bench-worker.ts
```

The [benchmark](../../scripts/bench-worker.ts) expects systemd and a readable local cgroup v2 hierarchy. It checks both sample digests and manually relays the intake proposal to the ledger. It never opens a database. Each of ten trials starts a new container, calls both handlers once cold and ten more times warm, samples memory after 250 ms and removes the container. Working set is current cgroup memory minus inactive file cache. Peak is the kernel's high-water mark for the full container. Both include the supervisor, main service and guests. See [the cost check](../../docs/open-bot-workers-plan.md#adapter-cost-check) for results.

### Upgrade the Worker transport

Build and review a new Worker image for this control release. The supervisor, dynamic site pilot and verification commands require the `org.open-bot.worker.invocation=ack-v1` label in addition to the exact image ID. Refresh the trusted test runner’s local image and `TEST_WORKER_IMAGE` variable before running the binding suite. Earlier measurements describe the old image.

Stop admission, revoke access and back up control and private ledgers together before changing the pin. Discard staged candidates under the old pin. Staged, active and previous bundles include the image ID. Review and stage from source again, renew grants and placement approvals and rotate ingress secrets. Never rewrite a stored digest. Keep the previous control build, matching image and paired backup for offline restore. A previous-image bundle cannot be selected for rollback under the new pin. Restore paused and require fresh approval. There is no database migration.

## Boundary and failure behavior

- The [placement check](../../apps/control/src/workers/placement.ts) takes host-owned records. Each names an account, installation, authority, revision, approved digest, schema and target. A shared process needs an explicit matching group for every member. Dedicated placement holds one member. The checker verifies both the original module and emitted JavaScript. The host sends only the emitted code and derived keys at startup.
- The [runner](../../apps/control/src/workers/runner.ts) creates a non-root, read-only, network-isolated container with a 96 MiB temporary filesystem, two CPUs, 512 MiB of memory and 100 processes or threads. The [supervisor](supervisor.js) writes fixed service directories once, starts the trusted [main service](main/index.js) and waits for readiness. A private, random loopback token lives only in these two processes. Supabase logs cannot enter the framed control channel.
- Each request gets a fresh isolate and a new request containing only validated input and the selected helper names. The [guest adapter](guest.js) returns one proposal. The host verifies its exact shape, dispatch ID and process incarnation. A rejected order fails that request. A timeout, active cancellation or broken transport retires the process and interrupts its peers. No automatic retries. Queued cancellation drops only the waiter.
- The [pool](../../apps/control/src/workers/pool.ts) permits four processes per instance and two per account, with at most four members per process and one active call per member. It starts on demand, rotates waiting accounts, evicts after 15 minutes idle and bounds admission and execution together to ten seconds. A removal failure continues to consume capacity. Keep the instance lease through shutdown. On restart, reap only that instance's labeled orphans.
- These tests cover trusted local fixtures. A shared native process cannot provide a hostile-code isolation guarantee. Public access, the owner grant UI and HTTP endpoints remain gated by the [implementation plan](../../docs/open-bot-workers-plan.md#delivery-plan). Never wire this adapter directly to uploads, desktop agents or marketplace content.

### One-shot response ordering

Supabase Edge Runtime 1.83.0 propagates the parent connection’s cancellation token to the one-shot guest. Finishing the guest before the parent has returned HTTP headers can produce an internal `connection aborted` 503. The main service returns a pending stream and a random header to the supervisor. Only an authenticated `POST /accept` on the private container loopback can release that invocation. The key is consumed once, before guest dispatch. The guest receives neither credential. The initial request, acknowledgement and complete proposal share one 5.5-second deadline. Control still validates the whole proposal and current authority before committing. A lost acknowledgement never triggers a second dispatch.

## Isolation and resource limits

The [resource manager](../../apps/control/src/workers/resources.ts) counts plugin and website runners together within one control process. Each surface keeps its own code, credentials, grants, groups and Docker labels. Dedicated placement is the default. Sharing requires an explicit group of up to four trusted deployments from one account and one surface. Every invocation still gets a fresh isolate. Control checks the caller and the group before displacement and again after startup. The [site pilot](../../apps/control/src/sites/pilot.ts) checks the local daemon and image before it accepts approvals.

| Resource | One account | All accounts in one control process |
| --- | ---: | ---: |
| Runner containers | 2 | 4 |
| CPU quota across runners | 4 CPUs | 8 CPUs |
| Memory across runners, no swap | 1 GiB | 2 GiB |
| Simultaneous handler calls | 8 | 16 |
| Waiting calls | 24 | 64 |
| Reply frame reservations per rolling 60 seconds | 1,024 | 4,096 |
| Runner starts per rolling 60 seconds | 64 | 256 |
| Guest network access | None | None |

CPU and memory are ceilings derived from the per-container cgroup limits. A runner consumes its entire reservation from launch through confirmed removal, including idle time. A failed removal keeps the slot charged until control restarts and reconciles orphans. A waiting group can displace an idle runner or stop a busy group accepting more work while its active calls finish. Cancelling the waiting request lets the busy group accept work again. Each member runs at most one call at a time. A dedicated deployment therefore runs one call, even with spare host capacity.

Each dispatch attempt reserves a full 256 KiB control reply frame in advance, including failed launches. This bounds the admitted work to 256 MiB of reply capacity per account and 1 GiB overall per rolling minute. These are admission limits. Actual delivery may occur later. The supervisor also caps the guest response at 128 KiB and site JSON is limited to 16 KiB. A two-handler order costs two reservations. Replaying a saved receipt costs none. Pool replacement keeps the budget. Restarting control resets the window. Separate control processes, the desktop, control itself and SQLite need independent host capacity. Apply client bandwidth and connection limits at the proxy.

### Run the isolation checks

Use a disposable Linux amd64 host with the [reviewed runner image](#run-the-checks), readable systemd cgroup v2 files, OpenSSL and Nginx with TLS on `PATH`. Use the pinned `TEST_WORKER_IMAGE` ID. Run the regular verifier and the isolation check separately.

```sh
bun --no-env-file scripts/verify-workers.ts
bun --no-env-file scripts/verify-workers.ts --isolation --pressure
bun --no-env-file scripts/verify-sites.ts --with-workers
```

The [TLS test](../../scripts/worker-isolation.test.ts) launches a temporary loopback Nginx process with a disposable certificate and checks the certificate on the client. It verifies proxy header replacement and wrong-host, cookie and query refusals. It pauses a real provider result, revokes the grant through HTTPS and checks the ledger after rebinding. A second owner's site must keep answering. The [runner tests](../../apps/control/src/workers/runner.test.ts) inspect live cgroups, exercise CPU, memory and output limits, and check fresh isolates and denied ambient access. Missing prerequisites or missing test evidence fail the command. The loopback configuration is a test fixture only. Keep public Worker traffic closed.

## Upgrading pre-integration deployments

Before upgrading from the original Worker pilot, stop its listeners and runners and back up control and the matching ledgers. Migration 0054 disables old deployments, discards staged candidates and pauses room access. It keeps installed code, counters and receipts. Old Worker SDK 1.2.0 bundles cannot be activated. Update the source manifest to the authoring API 1.3.0, repeat review, stage a fresh bundle and obtain owner confirmation, credentials and grants. The ordinary plugin API supports 1.4.0. See [Stage 14](../../docs/open-bot-workers-plan.md#production-readiness) for the migration order and rollback.

## Owner deployment lifecycle

Only the admin owner of the isolated pilot can deploy a Worker. Open **Config → Workers → Worker deployments**. Normal control keeps these routes closed. The authoring desktop can use a native OpenCode model or [isolated Codex or Claude Code reviews](../../docs/cli-harness-parity.md#plugin-creator-reviews). The dashboard accepts only typed webhooks, private receipt providers, room counters and live rooms.

1. **Review the checkout.** Prepare the plugin in `~/plugins-create/<slug>`. Start and finish the [review council](../../images/opencode/seed/skills/plugin-creator/review.md) for the exact checkout, then close the council. Run `ob-plugin council check DIR` and `ob-plugin test DIR`. Give the owner the approved revision, static report and the `councilId` from `ob-plugin council show DIR --json`. Any edit requires fresh review. Agents stop here.
2. **Import a reviewed Worker.** Enter that council ID. For a checkout containing only `open-bot.plugin.json` and its top-level handler, select both original UTF-8 files together. The server reconstructs the reviewed inventory from their names and bytes. This works while the desktop sleeps. The entire JSON request must fit in 512 KiB. For a nested entry, additional files or a larger checkout, leave the file selector empty and keep the authoring desktop running through staging. Control reads the path from the review, freezes a copy and checks the manifest and handler against the inventory.
3. **Check review.** Compare the checkout revision with the report. Check the plugin ID, version, role and bundle digest. The digest covers the source, emitted code, review, image and runtime. Select **Test and stage privately** only for trusted code. Control checks the exact version again, type-checks it and runs a sample in a disposable runner without a broker, ledger or live route. A failed check leaves the active release unchanged. Only one import runs at a time on this listener.
4. **Activate reviewed bundle.** Confirm the exact staged digest and current installation. Staging expires after 24 hours. To replace a candidate or clear a stale one, choose **Discard staged bundle** for that digest. A change of the installed revision requires a new stage. Activation records an operation ID. After a lost reply use **Check status** or refresh and compare the latest operation ID, installed digest and revision. An interrupted operation can have committed. Never resubmit it automatically.
5. **Grant access separately.** For [typed webhooks](#typed-webhooks-and-private-services) and [orders](../../examples/workers/README.md#order-walkthrough), create or rotate the intake secret in Config → Workers. Save it immediately. A lost response requires another rotation. Confirm the exact consumer, provider revision and database operation, then approve placement. The intake accepts callers holding the current secret. Provider grants stay in this account. Room access and WebSockets require owner sessions and a per-room grant. Changing the revision revokes old grants and credentials.
6. **Pause or roll back.** Pause stops dispatch. Resume needs fresh approval. With no pending stage, **Roll back** activates the previous verified release under a fresh revision, even from pause. The active release becomes the next rollback choice. The installation keeps current data. Review the impact on shared processes, then renew credentials, grants and placement. After a restore, verify the paused release and matching ledger before approving any execution.
7. **Delete Worker.** Discard any pending candidate and pause the deployment first. Confirm the paused revision and digest. Deletion removes both releases, room state and the installation's private ledger. Back up first if you need the data. If cleanup is pending, ask the operator to check runner removal and retired ledger cleanup before reinstalling.

The protected panel uses `GET /api/worker-pilot` for state and same-origin, session-authenticated POST commands for decisions. The browser never supplies an owner, checkout path, runtime image or grant scope. Source travels only in the upload request. The overview and operation journal omit it.

## Marketplace distribution

Worker publishing, installation and updates are disabled. Only operator-approved local code can enter the isolated pilot. A marketplace review cannot authorize a binding, wake a desktop or make a third-party Worker eligible for the shared runtime. Even dedicated execution needs independent isolation approval.

Read `GET /api/publish` for `workerReview`. Its `contract` is `open-bot.worker-review.v1`. The pilot's `manifestApi` is `1.3.0`. A plugin API version alone cannot select this contract. On the authenticated publish endpoint, include `workerContract` beside `manifest`. A missing or unknown contract returns 409 for a Worker. Invalid declarations return 400. A valid submission returns 403 with `worker_distribution_disabled` and a summary of requested capabilities. No review starts and no artifact is stored.

### Check a release offline

From the repository root, use a gzip-compressed ustar archive with a single top-level directory. The compressed limit is 4 MiB and the unpacked limit is 16 MiB. Links and extended headers are refused.

```sh
tmp=$(mktemp -d)
tar --format=ustar -czf "$tmp/release.tar.gz" -C examples/workers sensor-hook
bun --no-env-file scripts/review-worker-release.ts inspect examples/workers/sensor-hook/open-bot.plugin.json "$tmp/release.tar.gz" > "$tmp/report.json"
```

Inspection compares the submitted and archived manifests, parses the declared source without executing it and records SHA-256 digests for the archive, manifest and entry. Keep the report with the exact archive. To rehearse a later check, supply a fresh detail fixture from the review environment.

```sh
bun --no-env-file scripts/review-worker-release.ts recheck "$tmp/report.json" detail.json "$tmp/release.tar.gz"
```

The fixture must contain the same `workerReview` policy, `manifest` and approved `plugin` with matching `id`, `repo` and `version`. Require `security.status` of `pass` and exactly one matching row in `versions` with `securityStatus` of `pass` and the same `artifactSha256`. The live marketplace refuses Worker detail requests. The offline command cannot authenticate a fixture or detect a withdrawal from a cached copy. A successful comparison grants no access.

Stop on any changed bytes, rejection, missing release or conflicting verdict. Review an update from scratch. Run `bun --no-env-file test scripts/review-worker-release.test.ts` and the marketplace review-store and stack tests. Before rollout, reconcile the pilot API with the dependency and service schemas on main and verify fresh marketplace data again at install time. Deploy the marketplace and its review consumer together with the control checks. Leave distribution disabled.

## Operations and incident response

On the isolated listener, the admin owner opens **Config → Workers → Worker deployments → Worker operations**. Choose **Refresh** for a new sample. This reads host counters, file sizes and stored state without starting a runner or waking Linux. Warnings appear above the summary even when it is collapsed. They stay in the protected panel. There is no external alert delivery.

### Read the counters

| Signal | Scope and response |
| --- | --- |
| Calls and cold starts | The rolling 60-second limits are 1,024 dispatches and 64 starts per owner, 4,096 and 256 per controller. These bound work, with no monetary pricing. A new webhook normally spends two calls. A committed replay spends none. Private tests, room handlers, alarms and dynamic site runners share the owner's budget. Failed launches and cancelled dispatches still count. Wait for the window to advance before retrying. Warm calls can continue at the start limit. |
| Capacity and memory | Plugin groups count each placement once. Reservations include site runners, startup, idle time and removal. An owner has two slots of 512 MiB and two CPUs each. The controller has four slots. Working memory sums local systemd Docker cgroup v2 usage less inactive file cache. A missing sample makes the total unavailable. A failed removal holds capacity until operator reconciliation. |
| Queue and failures | Current runner waiters share a 24-slot owner queue and a 64-slot controller queue. The longest wait covers charged calls in the window. Failed calls count runner attempts that produced no accepted proposal. A warning stays on the affected group's cards for 60 seconds while placed, even after its runner retires. Check the receipt separately for the outcome of a database write. |
| Refusals | Check the categories for calls, starts, queue admission, site budget, authenticated HTTP limits, sockets and storage. Counts use the latest 4,096 refusals across the controller and can undercount during a flood. Restart clears in-memory counters. Inspect [site metrics](../../docs/standalone-sites.md#hosting-operations-and-release-checks) for site-specific traffic. |
| Storage and sockets | Bundle bytes include staged, active and previous payloads. SQLite shows private Worker ledger file sizes including WAL and shared memory. Allow extra disk space for backups, indexes and control SQLite. Room and log totals include retained state. Check failed alarms and [log retention](#storage-and-recovery) before retrying. Socket count and buffered bytes cover current plugin room connections on this listener. Reconnect a slow client from its last committed cursor. |

### Contain a failed deployment

1. Refresh and compare **Last deployment** with the installed revision and reviewed digest. A validation failure precedes the write. Check approval, stage expiry, parent revision and placement. A transaction failure calls for a disk and database health check. If completion is unknown after restart, verify which bundle is active before making another decision. Preserve the old release and matching data.
2. Identify the affected group from its warning and peer list. For planned maintenance, pause the sender and choose **Drain group** on either webhook or provider. This blocks new deliveries through either member and waits up to ten seconds for admitted work, including SQLite writes. Success removes the placement. Timeout reopens admission. Refresh after an interruption. A stale confirmation cannot disconnect a replacement. Existing credentials and grants can still read committed receipts.
3. For immediate containment, **Disconnect process** interrupts the whole displayed group. **Pause** disables the affected installation and invalidates its authority. To stop a sender, choose **Close endpoint** or **Revoke access**. For rooms, revoke memberships and cancel outstanding alarms before disconnecting. Check that sockets have closed. Keep unaffected groups serving. On cleanup failure, stop the affected listener and verify removal of its owned runners before restarting.
4. For a bad release, follow [rollback](#owner-deployment-lifecycle). Verify both the code and stored state are compatible. Migrated rooms require a compatible v2 release. Retry an uncertain delivery only with its original event ID and identical input after checking the receipt.

### Recover a backup

1. Close ingress, drain or pause installations, stop writers and preserve the current control database and private ledgers together. Use a matching offline backup. Follow [ledger recovery](#broker-and-sqlite-pilot) to restore control first and each reserved private database next. Resolve inventory mismatches before starting service.
2. Keep external traffic closed. Verify paused installations, expected digests and stored room and ledger totals. Old secrets and grants must fail. Resume each verified revision explicitly. Issue a fresh secret, confirm the exact consumer, provider, table and method, then approve placement. Reauthorize each room, socket, decrement permission and alarm separately as applicable.
3. Check a known receipt or committed cursor in the protected panel. Use a controlled event to verify one write and a replay with no duplicate effect. Reopen only the verified route. Run the [end-to-end suite](#end-to-end-binding-checks) on a disposable host for the full rehearsal.

For incident reports, share only counters, fixed warnings and the time window. Keep screenshots of installation cards, identifiers, event bodies, credentials, source, guest errors and raw logs private.

## Deployment recovery pilot

Stage 3 adds an internal [deployment service](../../apps/control/src/workers/deployments.ts) and [migration 0048](../../packages/db/drizzle/0048_worker_deployments.sql). The integration suite above exercises it against a disposable database. The harness supplies trusted decisions directly. The public plugin API, CLI install path, marketplace and Team Packs still cannot activate Workers. The normal server only migrates and reconciles storage. It does not provision a runner.

1. **Capture and review.** Reading a local checkout requires a running authoring desktop. The harness simulates this step. The [stager](../../apps/control/src/workers/stage.ts) requires a closed council and compares the frozen file with the revision inventory. An operator must approve the exact bundle digest before the offline probe. This includes the source, emitted module, declared access, review identity, runtime and adapter versions and image ID. Type checking uses the pinned compiler libraries in a separate process with a deadline. One webhook or one provider method is supported in this pilot.
2. **Stage.** A dedicated disposable service runs a sample against the pinned image without broker effects. It shares admission limits and the instance label with serving processes. Use one service per exclusive controller lease, with a stable instance label. First use removes owned orphans. The host stores a verified candidate, the active release and at most one previous release in control SQLite. Logical limits are 8 MiB per installation and 128 MiB per instance. A failed stage leaves the last active release intact.
3. **Activate and serve.** Owner confirmation pins the candidate ID, digest and prior revision. The install receipt records the result. The control transaction writes inert installation metadata, the applied log and deployment against the final revision. Only the deployment store holds code. Changing any member retires the approved group. Reconnect with fresh approval for the current membership. The host checks the account, installation, revision and authority before queueing, immediately before execution and on reply. An interrupted cleanup leaves the new state committed and the failed capacity quarantined.
4. **Recover.** Startup removes expired candidates after 24 hours, checks artifact hashes and pauses inconsistent releases. Full snapshots carry verified releases without staged candidates, grants, endpoint digests or active authority. Restore, desktop reset and account disablement rotate revisions even on paused installs. Desktop volume restore pauses the account after archive checks and before data replacement. Resume requires fresh confirmation. Account deletion and uninstall remove the associated code. Keep the additive migration and triggers on downgrade.

## Broker and SQLite pilot

Stage 4 adds [migration 0049](../../packages/db/drizzle/0049_worker_grants.sql). The [broker tests](../../apps/control/src/workers/broker.test.ts) run against disposable accounts, verified bundles and real private SQLite processes. Run `bun test apps/control/src/workers/broker.test.ts` for fake dispatch. The Docker command above also runs 16 concurrent deliveries through a shared Supabase process and switches between two dedicated handlers with capacity for only one process. Neither path needs a Linux desktop.

1. The [registry](../../apps/control/src/workers/registry.ts) discovers compatible providers in the caller’s account. Owner confirmation binds the two exact revisions and the declared operation, such as `LEDGER.record`. Changing either revision requires a fresh grant. Even an identical replacement grant invalidates pending calls.
2. The [broker](../../apps/control/src/workers/broker.ts) receives an authenticated host decision and a stable sender event ID. It gives the intake and provider one ten-second budget, one private call and one proposed insert. It admits up to 16 outstanding requests per account and 64 per instance. The deployment pool can queue 16 per slot within the existing group and instance limits. A cancelled request counts until its work drains. Simultaneous deliveries for the same grant and receipt wait for one writer. Each caller keeps its own deadline, rechecks access and reads the durable result with its own fingerprint. If no receipt exists after the writer stops, waiters get a retryable failure. The broker never dispatches a waiting duplicate automatically.
3. Control derives the receipt key from account, source installation, method, path and event ID. It fingerprints the original validated order. The [database engine](../../apps/control/src/plugin-db-engine.ts) compares the fingerprint inside the write transaction and commits the business row and change log together. A duplicate returns the same receipt. Changed input conflicts. After an ambiguous failure, look up the event with its original input for the current cursor and any committed receipt. Only an insert publishes a change. The guarantee lasts while the row is retained.
4. Each provider installation reserves a full 64 MiB private SQLite database before the first grant. Sixteen reservations cap logical database size at 1 GiB per instance. Allow additional space for journals, backups and temporary files. Rebinding preserves the ledger. Removal and startup reconcile retired reservations after file cleanup. Existing receipts remain readable at capacity.
5. Back up the control database and private user databases together. On a fresh host, restore control first and then each matching private backup before resuming. Control restore refuses a snapshot that would orphan a live ledger. Private restore refuses an unreserved ledger or the loss of an existing one. Keep the additive migration on downgrade. The running server still exposes no Worker endpoint or grant controls.

Keep the pilot stopped between staging a control restore and restarting control. If a new ledger appears in that interval, startup reports `Worker ledger inventory changed` before swapping any data. With control stopped, move the pending `open-bot.sqlite.restore` and its staged shared and media directories aside together. Restart against the untouched live database and select a matching backup. Preserve the private ledger files.

## Typed webhooks and private services

The isolated pilot supports one authenticated POST per consumer, one call to a different plugin in the same account and one private SQLite insert per new event. Start with the [sensor and station checkouts](../../examples/workers/README.md#sensor-webhook-and-private-station-log). Worker authoring uses the isolated 1.3.0 contract. The host supports desktop plugin API 1.4.0. [Plugin services](../../docs/plugin-services.md) have a separate broker, image and grant store.

1. **Describe the event.** Set one literal lower-case path segment in `worker.triggers[0].path`. Select one imported binding and operation. Set `secret` to a distinct uppercase verification name. The sender stores the random value shown once by the owner. Control keeps a digest and verifies the header before dispatch. Guests receive only the validated fields and their declared action helpers. Never put credentials in a manifest, URL, payload, event ID or log.
2. **Translate the request.** Set `input` for an external shape or omit it to reuse the imported request. Shapes have 1–16 required fields and reject extra keys. Use strings up to 1,024 UTF-8 bytes without NUL or lone surrogates, safe integers or booleans. Return the proposed call, such as `env.LOG.observe(reading)`. Check standalone handler signatures against `WorkerWebhookHandler` and `WorkerReceiptHandler` from `@open-bot/plugin-kit/worker` in author tests. Keep the deployed entry free of imports.
3. **Define the effect.** Export the same versioned interface, method, request and `{"receipt":"string"}` response. Declare `database.receipt` and one table with text primary key `receipt`, required text `fingerprint` and exactly the required request columns. Use SQLite text for strings and integer for numbers and booleans (0 or 1). Omit defaults, unique flags and indexes. Return `env.receipt(row)`. The host supplies the receipt and fingerprint, checks each hop, binds values and commits. Guests have no SQL, table selector, environment secrets or desktop fallback.
4. **Approve the grant.** Follow the [owner workflow](#owner-deployment-lifecycle) for both plugins. Private staging uses sample values (`"sample"`, `2` and `true`). Confirm the full route, verify-only name, binding, versioned method, effect, table and both revisions. Approve placement separately. Reissue the grant after a revision change or rotation. The original table and service signature stay pinned to the provider installation. Field order may change. Changing a name, type, method or version requires a fresh provider installation. Back up the original before retiring it.

Send JSON (maximum 8 KiB) to the exact HTTPS URL `/worker-hooks/v1/{owner}/{plugin}/{segment}` with `Content-Type: application/json`, `X-Open-Bot-Worker-Secret` and a stable `X-Open-Bot-Event-Id`. Use 1–128 ASCII characters starting with a letter or digit and continuing with letters, digits or `._:-`. The [broker limits](#broker-and-sqlite-pilot) apply, including ten seconds across both handlers. A ledger accepts up to 4,096 committed receipts.

| HTTP result | Sender action |
| --- | --- |
| 200 | Save the receipt. A retry with the same event ID and fields returns it even if the JSON keys were reordered. |
| 400, 413 or 415 | Correct the fields, event ID, body size or content type. |
| 404 | Check the exact path, endpoint status and sender credential with the owner. |
| 409 | Reconcile the original event and receipt. Changed input conflicts. |
| 429 or 503 | Honor `Retry-After`. Keep the same ID and body after an uncertain result. A fresh ID can write another row. |

The receipt key includes the account, consumer installation, path, HTTP method, service interface, operation and event ID. Deduplication is local to the retained provider ledger. Switching providers can write a second row. The reserved `orders.v1.record` contract retains `/orders` and its original replay keys. [Migration 0056](../../packages/db/drizzle/0056_worker_ledger_contract.sql) marks existing ledgers as `orders.v1`. Back up control and private storage together. Restore paused, verify the matching data, then issue fresh credentials and grants. Keep the column on downgrade and leave newer contracts paused.

## Authenticated order pilot

[The listener tests](../../apps/control/src/workers/http.test.ts) opt in through `createServer` with one deployment service, one admin owner, an exact HTTPS origin and a trusted proxy IP. Only the isolated harness supplies this option. Normal startup leaves both Worker routes closed. The tests simulate proxy headers on loopback. They do not provision TLS or publish a public service. See the [order walkthrough](../../examples/workers/README.md#order-walkthrough).

- The proxy must overwrite `Host`, `X-Forwarded-Proto` and `X-Original-URI` from the trusted connection and original request target. It must preserve the original target before any decoding or path normalization, reject ambiguous targets, enforce per-client limits and keep credentials out of logs. The listener compares the target with the exact canonical path. Query strings, upgrades, alternate credentials and async mode are refused.
- The host reserves `POST /worker-hooks/v1/{owner}/{plugin}/orders`. Send a JSON order up to 8 KiB and give each event an ID of 1–128 ASCII characters starting with a letter or digit. Following characters can also include dots, hyphens, underscores and colons. Use the two dedicated headers in the walkthrough. Body reading has five seconds within the ten-second delivery budget. The isolated owner has separate limits of 120 authenticated delivery attempts and 120 management calls per minute. An authorized request can return 429 or 503 with a retry delay. Preserve the original event ID and body if a result is uncertain.
- Management at `/api/worker-pilot` requires the owner session and same-origin mutation checks. The [owner workflow](#owner-deployment-lifecycle) imports reviewed artifacts and stages them privately. Activation uses the install journal. If the response is lost, check the activation ID before starting another install. Refresh and restage a candidate if its parent changed. After a control restart, approve process placement again. After a revision change, reauthorize the affected binding.
- **View receipts** reads up to 20 commit timestamps and receipt IDs for the current intake from the provider’s latest 100 inserts. A quiet intake can have an empty recent view while its business rows still exist. This bounded history is created with the next insert. Earlier orders remain deduplicated. No control database migration is needed.

## Supervisor readiness

Normal control can check the local Supabase adapter at startup. **Public Worker routes, installation, alarms and WebSockets remain closed.** The [release checklist](../../docs/open-bot-workers-plan.md#pilot-release-checklist) still applies. Static sites use a separate switch.

1. Use a Linux amd64 host with local storage and a local Docker daemon at `/var/run/docker.sock`. The runner requires the systemd cgroup v2 driver, memory and swap limits, CPU quotas, PID limits and Docker's built-in seccomp profile. Control includes `/usr/bin/flock`. Install util-linux for a direct Linux launch.
2. Build from a trusted checkout with `bun run images --worker`. Verify the exact image ID with the [isolated checks](#release-verification) first. Record the complete `sha256:` ID in `OPEN_BOT_WORKER_IMAGE` in `deploy/.env`. Setup preserves the pin. The normal updater does not build or pull the runner.
3. Set `OPEN_BOT_WORKERS=1` and update control and Compose together with `bun run update`. A fresh installation defaults to off. A request without a valid pin cannot start a runner. `OPEN_BOT_DURABLE_OBJECTS=1` requests rooms in the isolated listener. `OPEN_BOT_WEBSOCKETS=1` also requires rooms. No combination opens the public listener.
4. Look for `Worker supervisor ready` in the control log. Recovery checks deployment hashes, retires unused ledgers and removes only runners with this instance's label. Control verifies the local image ID, platform, user, entrypoint and absence of volumes. It sends a random value to a fixed test handler, verifies the returned proposal and removes the container. No user code, account grant, receipt write or desktop is involved. The probe leaves no idle process. Admitted pilot groups use the existing 15-minute idle timeout and ten-second invocation deadline.

The readiness budget is 30 seconds. After a refusal, the log names the failed phase. Check the pin and architecture for `configuration`, storage and retired ledgers for `storage`, Docker access and owned containers for `cleanup`, host capabilities and local image for `image`, or the adapter and host load for `probe` or `timeout`. Correct the cause and restart control. A late result never enables admission. Container cleanup can continue under the lease. An unavailable runner leaves the rest of the dashboard usable.

On Linux, control locks `DATA_DIR/.worker-instance.lock` before restoring or opening SQLite, even when Workers are disabled. A second controller must exit. Preserve this private file for in-place restarts and restores. Never replace or unlink it while control is running. Exclude it when cloning a volume for an independent instance. The file stores a random identity once configured. A subsequent disabled boot still reconciles owned containers after a crash. A fresh disabled instance does no Worker Docker work.

To stop the check, set `OPEN_BOT_WORKERS=0` and restart. SIGTERM and SIGINT close listeners and cancel active work. Shutdown waits for every runner retirement before releasing ownership. Compose allows 140 seconds for the 135-second control shutdown deadline. Investigate any incomplete shutdown and verify reconciliation on the next boot. Follow [stop or downgrade](#stop-or-downgrade) before rolling back a pilot.

## Limited rollout and release decision

**Current decision — hold.** No production Worker route is open. The [Stage 16 load incidents](../../docs/open-bot-workers-plan.md#stage-16-load-checks) need a documented resolution. A local pass cannot establish external DNS, target TLS or a day of reliable service. This procedure is for one trusted owner on an independently supervised pilot. Marketplace distribution stays disabled.

### Collect local evidence

Use a clean, reviewed checkout on a dedicated Linux amd64 test host. Follow the [release verification prerequisites](#release-verification) and [browser setup](#end-to-end-binding-checks). Keep the reports outside the checkout. Use a private operator account with a persistent home directory.

```sh
export TEST_WORKER_IMAGE="$(docker image inspect --format '{{.Id}}' "$REVIEWED_WORKER_IMAGE")"
reports=$(mktemp -d)
bun --no-env-file scripts/verify-worker-release.ts preflight > "$reports/preflight.json"
```

Set `REVIEWED_WORKER_IMAGE` to the reviewed local image before running the commands. Record the resolved ID against the release record. The command never builds, pulls or deploys an image. Do not run other builds or benchmarks on the host during verification.

The [preflight](../../scripts/verify-worker-release.ts) runs type checks, the full suite with each test file isolated, legacy and marketplace compatibility, Worker and physical desktop checks, the binding suite, static and dynamic hosting, and isolation under disk pressure. It requires the [concurrent startup check](#concurrent-startup-check) and runs the order and both room benchmarks on a quiet disk and with concurrent writes. The ordinary suite includes opt-in skips. The required release runs check executed cases or complete measured samples. The commit and Worker, desktop, computer and OpenViking image IDs must stay fixed.

- **hold** or a failed command means keep the pilot closed. Gate names go to standard error. Rerun the affected verifier privately for diagnostics. Record every failure, including intermittent failures, before trying a new candidate.
- **awaiting-target** means the local matrix passed. It grants no access. The report expires after 24 hours. The original and an exclusive use marker live under `~/.local/state/open-bot/worker-releases/`. Attach `<run>.bindings.json`, `<run>.overlap.json` and `<run>.sites.json` from that directory to the release record. These retain the redacted assertions, six desktop observations and hosting measurements. Use one supervisor on this host. A stopped or interrupted run requires a fresh preflight.

### Concurrent startup check

With the same local images and `TEST_WORKER_IMAGE`, run `bun --no-env-file scripts/verify-workers.ts --overlap` for diagnosis. Preflight runs this check automatically. It uses a disposable desktop and a separate Worker listener on the same host. Each case stops the desktop, verifies sleep and starts it through a page request. Docker must report the container running before the Worker burst starts. The measured host operations through notification must finish before the page responds. Room clients also verify delivery across the full run, which extends outside this interval. At least one 128 KiB sync must complete on the temporary database filesystem during a measured request. The Worker listener must make zero desktop calls.

| Case | Required evidence |
| --- | --- |
| Shared HTTP | 16 copies of one order, one cold runner, one two-handler dispatch, one committed receipt and one notification |
| Dedicated HTTP | Warm both runners, then send eight distinct orders together. Require eight different receipts and no additional starts. |
| Two and eight room clients | Run 20 cold and 100 warm commands each. During startup include commands 109–114 and 115–120 respectively. Each group starts once, commits six commands and delivers all batches. |

On success, inspect `<run>.overlap.json` for the wake intervals, flush timestamps and request timings. A failed burst can leave `<run>.overlap-failure.json` in the same private directory. It contains the scenario and bounded host observations when the listener returned traces. A crash before capture can leave no trace. Never attach unfiltered test output.

The order checks record placement, sample counts, warm p95, failed host observations and missed thresholds in `<run>.orders.json` and `<run>.ordersLoaded.json`. For the separate room benchmarks, preflight retains the last six observed commands per client count, launch totals and any completed warm p95 or paced rate in `<run>.rooms.json`, `<run>.roomsLoaded.json`, `<run>.v2.json` and `<run>.v2Loaded.json`. Inspect `passed` and compare the measurements with the timing limits. Both benchmarks also keep paired host timings for up to six of the slowest completed warm operations. Compare queue, transaction and fan-out time for the same call. A stopped run can have a partial record.

The stage shows the last observed host step. For example, `invoke` points to a call in progress, `retired` to another job losing its runner and `ledger` to persistence. Check commit and fan-out timings before investigating delivery. A missing timing cannot prove a write was rolled back. Check the durable receipt before any operator-directed retry. Preserve the original failure record and resolve the cause before attesting `loadIncidentsResolved`.

### Exercise the target

Keep traffic restricted to the test owner. Before the first measured interval, the operator must verify and archive evidence for every check below.

| Check | Required evidence |
| --- | --- |
| `trustedOwner`, `ownerWorkflow` | One authorized owner with matching revision and explicit grants. Test keyboard and mobile approval, rollback and refusal for a second account. |
| `loadIncidentsResolved` | Root cause, corrective change and repeat measurements for previous failures under representative load. A passing retry alone is insufficient. |
| `externalDns`, `externalTls` | From outside the target network, check authoritative and public resolver answers, connection to the intended proxy, hostname, chain, expiry and rejection of an unknown host. |
| `proxyLimits` | Test route and header preservation, oversized HTTP bodies and socket frames, connection and idle limits, reconnect and ordered replay over the real proxy. |
| `rollback`, `revocation` | Close admission during a write, confirm credentials and sockets lose authority, preserve committed effects and replay cursors, restore paused and require fresh approval. Verify zero desktop wakes. |

The operator supplies these attestations and live metrics through a trusted, private feed. Open Bot does not provision a target, authenticate that feed or operate the external proxy. Never use guest telemetry, a saved transcript or a test fixture to authorize traffic.

### Monitor one owner

Connect the target supervisor's newline-delimited JSON stream to standard input. The supervisor must close admission on loss of the monitor, malformed output or a missed deadline, even if the monitor cannot write a final line. The monitor emits observations and decisions only. Changing production flags or grants is outside this command.

```sh
bun --no-env-file scripts/verify-worker-release.ts monitor "$reports/preflight.json" > "$reports/decision.jsonl"
```

Use the [record types](../../scripts/worker-release.ts). Each record fits on one ASCII line of at most 4,096 characters. Use UTC Unix milliseconds. Never transmit session tokens, user names, DNS names, URLs, headers, bodies or logs.

1. Send `{scope,start,checks}` within five seconds of `start`. Copy `candidate` and `run` from the report into `scope`. Add the target `controlImage` as a full `sha256:…` ID and `owner` and `target` as opaque UUIDv4 identifiers that the supervisor binds to the single deployment. Supply all eight check names above as boolean fields of `checks`.
2. Send one `{scope,end,phase,traffic,peakWorkingBytes,errors,wakes,healthy}` per complete minute, using identical scope and consecutive end times beginning at `start + 60000`. Deliver each sample within 15 seconds of the boundary. Count actual failures and desktop wakes. Report the peak working set in bytes. Lose health immediately if a check or approval no longer holds.
3. Begin with `http`. Only after a successful interval and explicit operator approval, add `objects`, then `sockets`. Keep measuring every earlier surface. Each active key in `traffic` needs `requests` and `warmP95Ms` for that minute. Require real load, warm p95 below 100 ms, positive memory observations, zero errors and zero wakes.
4. Record every decision. `observing` keeps the current limits in force. A complete 1,440-minute run reaching sockets yields `review` for a human release decision. It does not authorize expansion. Retain the report, independent observations and decision together.

On `stop-and-revoke`, monitor exit before review or any missing evidence, close ingress, stop alarm claims, disconnect sockets and revoke the affected grants. Drain only the owned runners. Follow [stop or downgrade](#stop-or-downgrade). Preserve state, receipts and pending deliveries. Confirm access is refused and no desktop woke. Record the incident and the verified rollback before a new run.

## Release verification

Run the isolated verifier with the exact image you intend to provision. It exercises the same [supervisor](../../apps/control/src/workers/supervisor.ts) through a temporary listener, including a crash after committing a room command.

Use a dedicated Linux amd64 host with a local systemd Docker daemon, cgroup v2 and enough free space for disposable desktop volumes. Use a trusted checkout. Cache `open-bot-opencode:local`, `open-bot-computer:local` and `ghcr.io/volcengine/openviking:latest` before starting. Resolve the Worker image ID as shown above. The verifier creates temporary accounts, volumes, databases, private networks and local model stubs. The desktop needs an available port 8787 on its temporary bridge gateway. It uses an external shared OpenViking container on that network. No live model account, production proxy or deployment is required.

```sh
bun run typecheck
bun test
bun --no-env-file scripts/verify-workers.ts
bun --no-env-file scripts/verify-workers.ts --benchmark
```

- The [verifier](../../scripts/verify-workers.ts) runs Docker tests explicitly, then the [physical desktop check](../../scripts/worker-no-wake.test.ts) with both computers running and again after stopping them. It compares container IDs, state, start and finish timestamps and last activity. A separate temporary control database uses the same disposable user ID. The check installs login and online hooks in its second pass. Spies fail on room or order lifecycle dispatch, start, touch, wake, page launch or desktop execution. The explicit logout request must emit exactly one separate `user.logout`. Sixteen concurrent deliveries must return one receipt. Reopening without a process placement must recover it. The broker suite checks the business and change rows.
- The timing command runs the [desktop benchmark](../../scripts/bench-worker-desktop.ts) before the [order benchmark](../../scripts/bench-worker-orders.test.ts). Run on a quiet host. Save stdout with the image IDs. The command returns a failure for incomplete samples, failed orders, unexpected desktop calls or a missed [performance gate](../../scripts/worker-gates.ts). Benchmark success alone cannot authorize rollout. The optional `WORKER_SMOKE=1` setting applies only when running the order test directly. Never compare tails from a smoke run.
- For a separate disk load run, add `--pressure` after `--benchmark` or `--rooms`. Set `TMPDIR` to disposable space on the local filesystem you want to measure. The [load generator](../../scripts/worker-pressure.ts) cycles over an unlinked 32 MiB file there, writing 128 KiB and calling `fdatasync` up to ten times a second. It reports flush times and stops after at most 25 minutes. Keep this synthetic load away from live data and run each verifier separately. Record competing workloads and repeat with representative traffic before rollout.
- Run `node scripts/verify-worker-panel.cjs` with Playwright on `NODE_PATH` and an installed Chromium on `CHROMIUM_EXECUTABLE_PATH`. It builds the real panel, intercepts all requests and tests touch controls at 360 pixels and keyboard rotation and dismissal with synthetic data. The room check intercepts WebSockets and exercises join, increment and leave.
- Each listener retains the latest 256 completed attempts in memory. The host can supply a [workerAudit](../../apps/control/src/workers/audit.ts) and inspect `recent()`. Entries contain a random invocation ID, time, trigger, allowlisted owner operation when applicable, hashed deployment and grant references when known, number of handler hops, cumulative duplicate, room, runner and ledger queue wait, runner startup count and time, successful SQLite write time through commit, synchronous fan-out time and status. Startup sums the launches initiated by this request. Fan-out measures enqueueing notifications. Only the client timer covers delivery. A duplicate receipt does not produce a new write sample. Each admitted socket increment records the outcome of the command (200 committed or retried successfully, 409 conflict, 503 unavailable), independently of receipt delivery. Order data, credentials, raw event IDs and guest messages stay outside the history. A successful activation submission has its own durable operation receipt.

### End-to-end binding checks

Use the [release verification prerequisites](#release-verification) and a trusted checkout. Install Nginx, OpenSSL, tar, Bun, Node.js and Playwright with Chromium. Put Nginx on `PATH`. Set `NODE_PATH` to the directory containing Playwright and `CHROMIUM_EXECUTABLE_PATH` to the Chromium binary if needed. Set `TEST_WORKER_IMAGE` to the reviewed local Supabase image ID. Run from the repository root.

```sh
bun --no-env-file scripts/verify-workers.ts --e2e
```

The [Stage 19a suite](../../docs/open-bot-workers-plan.md#19a--worker-and-binding-end-to-end-tests) uses a disposable desktop with login and online hooks. It runs the same three cases awake and asleep. Chromium opens the real Worker panel over local HTTPS. The test supplies a disposable owner session and closed council records for the exact sample files. It checks the CLI report, UI confirmation, both revisions and the physical SQLite change. A separate browser exercises the site’s member socket. Dedicated webhook runs pair with a v1 plugin room and shared webhook runs pair with a v2 plugin room. Both rooms use dedicated runners. Nginx terminates TLS on loopback with a temporary certificate.

The sender drops its connection after a successful status and before reading the receipt. After restart, 16 concurrent retries must recover the same receipt without dispatch or another write. The legacy case recreates the pre-0056 ledger layout and checks the original order hashes and migration. Separate cases cover revoked grants, loss of one shared runner, paired snapshot recovery, replay gaps, disk limits and slow clients.

A successful command prints JSON with the commit, checkout status, pinned image, required checks and six desktop measurements. Dispatch, start and commit counts cover webhook deliveries. Wake counts cover the complete desktop case. Keep a clean checkout for release evidence. A missing dependency, failed or skipped check, unexpected disclosure or incomplete report fails the command. Keep the original failure when rerunning. The check does not change rollout flags.

The [CI workflow](../../.github/workflows/worker-e2e.yml) runs for relevant pushes to `main` and manual dispatch on `main`. Configure the repository variable `TEST_WORKER_IMAGE` and a single-use Linux x64 runner labelled `open-bot-worker-e2e` with the prerequisites above. Restrict its runner group to trusted workflow revisions and give each job a separate Docker daemon without production credentials or workloads. A label alone cannot enforce isolation. Update the reviewed image ID when changing the runtime. Only the redacted success report is uploaded. Run the separate load and pressure checks before release.

### Stop or downgrade

Stop accepting HTTP and call `service.shutdown()` before releasing the exclusive instance lease. This cancels queued and active authorization and retains the approvals needed for recovery. A controller restart requires a fresh placement decision. To stop sharing, disconnect the group, then approve dedicated placements individually.

Before running an older binary, call `service.rollback()` under the same lease. It closes admission, removes grants and staging, clears endpoint digests and authority, disables Worker installs, invalidates their revisions and removes runners with the exact instance label. Keep the database migrations, code versions and private ledger. If cleanup fails, keep ingress closed and reconcile the instance before continuing. Re-enable each reviewed version explicitly and issue fresh credentials, grants and placements. The [rollback test](../../apps/control/src/workers/broker.test.ts) exercises receipt replay after quarantine. There is no live production pilot or downgrade command in this build.

## Durable room pilot

Stage 7 adds a single versioned counter contract, [rooms.v1](../../examples/workers/README.md#room-counter). Open Bot owns the state and schedule. Only the reviewed handler runs in the self-hosted Supabase Edge Runtime. The order pilot stays independent. To include rooms, an isolated Linux listener must explicitly set `objects: true` on its [WorkerPilot](../../apps/control/src/workers/http.ts). Normal startup, marketplace installation, public routes and WebSockets remain closed. Adapter version 2 changes the pinned image and bundle identity. Rebuild the image and stage the trusted bundles again, including the order examples.

```sh
bun scripts/plugin-dev.ts test examples/workers/room-counter
bun --no-env-file test packages/db/src/worker-objects.test.ts apps/control/src/backup-plugin-db.test.ts apps/web/src/worker-room.test.ts apps/web/src/worker-panel.render.test.tsx
export TEST_WORKER_IMAGE="$(bun run images --worker)"
TEST_WORKER_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/workers/objects.test.ts
bun --no-env-file scripts/verify-workers.ts
```

The [listener tests](../../apps/control/src/workers/objects.test.ts) use a disposable account. The [desktop verifier](../../scripts/worker-no-wake.test.ts) checks actual commands, duplicates, a reset and replay with the desktop awake and asleep. The tests advance the persisted due time to avoid waiting a minute.

### Owner controls and retries

1. Activate the reviewed counter. In the protected Worker panel, enter a room name and confirm membership, increment, dedicated execution and reset alarms for this account. A room grant permits on-demand dedicated placement after a restart. Order placement remains a separate decision. Only this admin owner can use the pilot. No external effects, arbitrary guest SQL or cross-account calls are supported.
2. The isolated host uses the existing same-origin, cookie-authenticated `POST /api/worker-pilot` envelope with `confirmed: true`. For an `increment` action send the current `target` (plugin and revision), room, membership `period`, event ID in `eventId` and integer `amount` from 1 to 1,000. Room names and event IDs each take 1–64 ASCII letters, digits, underscores or hyphens. The owner comes from the session. Keep one event ID across retries within 24 hours and the same membership. A different amount for that ID conflicts. Refresh on refusal and check the membership before retrying. Never reissue an ambiguous write under a new ID or grant.
3. A successful write returns a receipt containing the event ID, count and host sequence. An identical retry uses the saved receipt even at capacity. For `replay`, send the same target, room and period with `after: null` for a current public projection or a prior sequence for up to 128 complete batches. [Apply each batch](../../apps/web/src/worker-room.ts) and its sequence together. On a gap, expired history or a new grant, obtain a fresh projection. The dashboard can cancel a paused alarm before reauthorizing a room. An overdue alarm can otherwise run immediately on renewal.
4. Refresh to inspect alarm status, due time and failures. The scheduler scans up to 16 due deliveries each second and retries a failed handler with the same delivery ID after 1, 2, 4 and 8 seconds. A fifth failure requires explicit renewal. An alarm can only reset the count and consume its delivery. Scheduling another alarm requires a new command. Revocation and disablement pause delivery. Browser logout stops uncommitted interactive work. It leaves the independent alarm grant in place.

### Storage and recovery

The [coordinator](../../apps/control/src/workers/objects.ts) requires a local filesystem, a private database directory and Linux `/usr/bin/flock`. The first listener holds an exclusive nonblocking lock on the database's `.rooms.lock` sidecar until service shutdown. Leave this file in place. A second writer fails startup. Multi-host writers are unsupported. A queue admits at most eight jobs per room, 24 per installation and 64 per listener, including running work. Separate rooms can progress independently within the existing pool limits.

[Migration 0050](../../packages/db/drizzle/0050_worker_objects.sql) adds private control tables. Each v1 room stores one nonnegative safe integer as its count. Each installation can have 64 rooms and 32 outstanding alarms including paused or failed ones. A fresh isolate proposes one change outside the SQLite transaction. Control checks current authority and snapshot version, commits the state, receipt, event and alarm together, then acknowledges.

[Migration 0055](../../packages/db/drizzle/0055_worker_room_usage.sql) builds an expiry index and counts existing receipt and batch rows without rewriting them. Triggers maintain both totals across inserts, purges and rollback. Before upgrading, stop control and pilot listeners, back up control and the matching private ledgers, and allow space for the index and journal. Ship DB and control together. On downgrade keep 0055 and the triggers. Older binaries may refuse writes above their 4,096-row limit until receipts expire. Never truncate a live log to make a downgrade fit.

The [store](../../packages/db/src/worker-objects.ts) allows 196,608 rows per installation across all rooms and 524,288 across the control database. Each limit sets aside the final 32 slots for alarm resets. All installations share the global reserve. Each reset consumes one row too. Budget for indexes, backups, SQLite journals and free disk separately. Compaction makes pages reusable within SQLite. The file may keep its previous size.

- The 24-hour retry window includes the exact boundary. On a write, control reclaims at most 32 older rows for that installation and 32 more globally. The active room listener also sweeps up to 32 expired rows per second. Pausing the listener can leave an expiry backlog.
- Identical retries can still read receipts at capacity. New increments that cannot fit stop before starting a runner. Control checks space again at commit to catch concurrent writers. On refusal, HTTP returns 429 with `Retry-After: 60` and sockets return `retry`. The delay is a retry hint. Space may take longer to return. Reuse the same ID within the window. After it, reconcile uncertain results against the projection before submitting another command.

Approved upgrades preserve counters under the same installation and require new grants. An uninstall, replacement by an ordinary plugin or account deletion purges live room data. Reinstalling starts empty. Include control SQLite in backups for room recovery. A desktop-only restore cannot recover a counter. Stop the writer before swapping a control snapshot. A full restore rotates generations and retains counters with deployments disabled and alarms paused. Resume the reviewed installation and authorize rooms explicitly. Keep 0050 and 0055 with their triggers on rollback. The [backup test](../../apps/control/src/backup-plugin-db.test.ts) exercises restore alongside private plugin databases.

## Versioned room state

Stage 20 adds [occupancy](../../examples/workers/README.md#versioned-occupancy) to the isolated pilot. `rooms.v1` still exposes a counter. `rooms.v2` also records the peak since creation or migration. One approved room grants the owner increment. Decrement and background reset are separate opt-ins. The owner’s sessions can join a socket-enabled room over `openbot.rooms.v2`. Website sockets keep `openbot.rooms.v1`.

### Upgrade one room

1. Back up control and the matching ledgers offline. Ship control, DB, plugin-kit and dashboard together. Keep [migration 0057](../../packages/db/drizzle/0057_worker_room_versions.sql) and its guards on rollback. Refresh the CLI and desktop seed for the new example. The Supabase adapter is unchanged.
2. Stage and activate the reviewed v2 revision for the same installation. Activation closes old sessions and pauses grants and alarms. Open the room and review **Migrate and authorize room**. Check decrement only if the owner needs to subtract. Enabling reset also resumes any pending alarm and permits delivery while signed out.
3. Confirm the room and revision. Control atomically preserves count and sequence, initializes the peak from the current count and starts a new membership period and history floor. Prior logs may already have expired. The peak covers activity from migration onward. A different room can remain at v1.
4. Reconnect clients and verify the new projection. Rolling back code leaves migrated rooms inaccessible until a compatible v2 release is active and the owner grants access again. Restoring a backup pauses the installation, room access and alarms. Never edit version columns to downgrade.

The pilot’s confirmed `grantRoom` action adds `version: 2`, `from` and `decrement` to the existing target, room, period, approval and alarms. Use `from: null` for a new room, `1` for migration and `2` for renewal. Echo the displayed approval and period. Stale decisions fail. A `decrement` request has the same positive amount range and event ID rules as `increment`. Identical retries recover the original count and peak even if newer changes have committed. Reusing an event ID for a different method conflicts.

The gateway pins the approved protocol, revision and period. Each v2 projection carries `count` and `peak`. Each committed event carries `type: "count"`, `value` and `peak` together. A cursor from another period or missing history requires a fresh projection. A slow client disconnects independently. The gateway keeps the socket while the dedicated runner sleeps.

### Verify versioned rooms

Use the [release verification prerequisites](#release-verification). The supervisor checks the pinned Worker image and runtime probe, object tables, quota accounting and migration guards before offering a pilot. The object coordinator requires the local writer lock. Request Workers, Durable Objects and WebSockets together. Normal production ingress stays closed.

```sh
bun --no-env-file scripts/verify-workers.ts --rooms-v2
bun --no-env-file scripts/verify-workers.ts --rooms-v2 --pressure
bun --no-env-file scripts/verify-workers.ts --e2e
```

Run the timing checks separately. Both modes require 16 connected clients, 20 cold starts and 100 warm samples in the eviction test, then one cold start and 124 warm samples sustained for at least a minute. Require all clients to receive the expected count and peak, warm p95 below 100 ms, at least 1.9 commands per second in the sustained run and zero desktop activity. Keep the existing v1 and HTTP checks.

## Live room pilot

Stage 8 adds [live-room](../../examples/workers/README.md#live-room-with-two-sessions) to the isolated listener. Use two authenticated sessions of the same admin owner. Set both `objects: true` and `sockets: true` on the host-supplied `WorkerPilot`. These switches have no effect on normal startup. The original counter has no socket declaration. Stage and approve a reviewed bundle with the new declaration, then authorize a named room on that revision. The existing adapter 2 image and migration 0050 are sufficient. Stage 9 verifies the isolated pilot. Normal control ingress stays closed.

The [gateway](../../apps/control/src/workers/room-gateway.ts) runs on control. It handles subscriptions, heartbeat, replay and duplicate receipts locally. A fresh increment or a due alarm can start Supabase. A connected client does not pin that process. The [host UI](../../apps/web/src/LiveWorkerRoom.tsx) renders the counter and calls the host protocol. Guest code receives only the Stage 7 input. It cannot subscribe to topics, choose another room, select process residency or handle a raw socket.

### Connecting through the trusted proxy

- Use `wss://<dashboard-host>/api/worker-pilot/rooms/<plugin>/<room>` with the single subprotocol `openbot.rooms.v1`. The trusted TLS proxy must support WebSocket upgrades, preserve Host and Origin and replace forwarded protocol and original URI headers. Keep the listener private. Query strings, alternate credentials, missing Origin and unapproved rooms fail before upgrade.
- The [handshake](../../apps/control/src/workers/room-auth.ts) checks the owner cookie and binds a session to an approved installation, revision and membership period. Every command, queued dispatch and outgoing application frame checks live access. Control checks idle sockets once a second and closes affected connections when the session or grant ends. A login elsewhere can have its own desktop effects.
- Admission allows 32 connections per listener, 16 per room and eight per session. There are 120 authenticated upgrade attempts per minute. The application accepts text messages up to 1 KiB after Bun reassembles them. Use a WebSocket-aware proxy to limit incoming frame and message sizes before reassembly. Other socket kinds keep their existing transport limits.
- Each connection allows 120 messages and 60 commands per minute with up to four outstanding commands. A named room can admit 120 commands per minute, including retries across reconnects. The listener admits 240 in the same fixed window. Stage 7 queue limits also apply. The host checks queued bytes before each send, caps them at 32 KiB and drops slow clients on transport backpressure. Refresh the panel to see connection IDs and queued bytes. Disconnect ends one connection. A client can reconnect while its grant remains active. Revoke the room to end access for all sessions.

### Resume and retry contract

1. Wait for `hello`. Match the membership period and revision to the current approval. Send one `resume` with the last applied opaque cursor, or `null` for a fresh projection. Complete the handshake within ten seconds. The server responds with a projection or ordered batches, followed by `ready`.
2. The [feed](../../apps/control/src/workers/room-feed.ts) authenticates the sequence against the account, installation, revision, room, grant and history floor. A control restart retains valid cursors. A restore rotates authority. A stale cursor, compacted history or a gap over 128 commits requires a fresh authorized projection. During replay, control retains the newest committed sequence and reads missing events from the durable log before switching to live sends.
3. Apply each complete batch and its cursor together. Live batches contain one absolute count. Replay can combine up to eight consecutive counts into a frame. Its sequence and cursor identify the final count. Validate every count and require the final sequence to equal the last applied sequence plus the number of events. Ignore complete duplicates. On a gap, reconnect with the last fully applied cursor. The [client](../../apps/web/src/worker-room-client.ts) keeps its checkpoint and one pending event in memory for the mounted room. It sends a ping every 15 seconds and expects a pong within ten. Control closes idle connections after 45 seconds.
4. After `ready`, send `increment` with a stable `eventId` and integer `amount` from 1 to 1,000. An acknowledgement confirms a committed write. A batch can arrive before the receipt. A lost receipt, transient disconnect or `retry` permits retrying the same ID and amount in the same membership within the 24-hour retention window. A `conflict` ends the attempt. Never retry an ambiguous command under a new ID or a new grant.
5. The panel waits 15 seconds for a receipt. It reconnects after 0.5, 1, 2, 4 and 8 seconds, then offers manual reconnect. It stops retrying a pending command one minute before receipt expiry. A forced close (4001) or lost access (1008) stops automatic retry. A transport termination with buffered data can appear as an abnormal close and trigger reconnection. Closing the panel discards its in-memory checkpoint and pending ID.

### Live room checks

```sh
bun scripts/plugin-dev.ts test examples/workers/live-room
bun --no-env-file test apps/control/src/workers/room-*.test.ts packages/plugin-kit/src/worker-room.test.ts apps/web/src/worker-room*.test.ts apps/web/src/worker-panel.render.test.tsx
export TEST_WORKER_IMAGE="$(bun run images --worker)"
bun --no-env-file scripts/verify-workers.ts
```

### Room release verification

Run the verifier above with the same reviewed local image as the adapter tests. It runs these checks before the physical desktop pass.

- [Eviction](../../apps/control/src/workers/room-gateway.test.ts) races different commands on two sessions and compares ordered batches. Both heartbeats, a duplicate and a conflict must leave the runner absent. The next command must start exactly one replacement.
- [Recovery](../../apps/control/src/workers/room-recovery.test.ts) kills a disposable control process between SQLite commit and broadcast, reopens the database with its WAL, and checks replay and retry. A TCP relay interrupts a grouped replay mid-frame. The client resumes at the preceding cursor. [Storage tests](../../packages/db/src/worker-objects.test.ts) force a real SQLite page allocation failure and verify atomic rollback. The [backup suite](../../apps/control/src/backup-plugin-db.test.ts) restores counters with fresh authorization required.
- [Load and authorization](../../apps/control/src/workers/room-limits.test.ts) cover a full room alongside another room on the same placement, cancellation, revoked subscribers and oversized proposals. The [feed checks](../../apps/control/src/workers/room-feed.test.ts) cover slow readers, logout and a commit during replay.
- The [desktop check](../../scripts/worker-no-wake.test.ts) runs awake and asleep, with and without wake-capable hooks. It restarts the listener with a pending alarm, reconnects two sessions, retries locally, delivers the reset, signs out one session and revokes the survivor. The desktop timestamps and last activity must stay unchanged. Room traffic must leave presence and lifecycle counts unchanged.

Run the timing pass separately on a quiet Linux amd64 host with readable `/proc/self/smaps_rollup` and a cached image. Keep the same `TEST_WORKER_IMAGE` export.

```sh
bun --no-env-file scripts/verify-workers.ts --rooms
```

The [room benchmark](../../scripts/bench-worker-rooms.test.ts) starts a fresh control process per room size. It records five paired idle PSS observations, 20 cold commands and 100 warm commands with every client receiving the ordered result. The last run starts one runner and paces 124 more commands across a minute boundary with 16 clients. Each report includes runner startup, cumulative queue wait, SQLite transaction time through commit and fan-out. A skipped timing leg or an unexpected restart fails verification. A missing receipt, failed delivery, unexpected desktop call, warm p95 at or above 100 ms or paced throughput below 1.9 commands/s fails the check. See [storage and load results](../../docs/open-bot-workers-plan.md#stage-16-load-checks) before sizing a deployment. Include alarm resets in the daily write budget.

**Upgrade and rollback.** Deploy control, dashboard and plugin-kit together and reload existing pilot tabs. Older dashboards reject grouped replay. Keep adapter 2, the lock sidecar and migration 0050. No storage conversion is needed. Follow [stop or downgrade](#stop-or-downgrade) before reverting control. Keep production off until the [release checklist](../../docs/open-bot-workers-plan.md#pilot-release-checklist) passes on the target host, including proxy message limits, pressure tests and lifecycle checks.
