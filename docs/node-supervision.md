# Desktop node supervision pilot

Stage 1b of the [deployment plan](ovhcloud-scaling-plan.md) connects the placement registry to an isolated Linux supervisor. The controller can inspect, start and stop an existing desktop group through a restricted OpenSSH command. The node alone accesses its Docker socket. Normal Open Bot startup, login, wake, proxy and recovery paths still run locally. No customer traffic enters this pilot.

## Run the verification

Use Bun 1.5.0 on Linux. The controller requires OpenSSH at `/usr/bin/ssh`. The node needs sshd, `/usr/bin/flock`, `/usr/bin/docker` and access to `/var/run/docker.sock`. Run this from a dedicated checkout. The normal [control image](../deploy/Dockerfile) lacks the SSH client and installs Docker under `/usr/local/bin`. The first command uses an in-memory Docker substitute, local pipe fixtures and real placement transactions. The final command also needs a disposable machine with local Docker access, a cached `python:3-alpine` image, OpenSSH client and server, a non-root account with a private writable home and permission to start a loopback test daemon. It does not change the system SSH configuration.

```sh
bun --no-env-file test packages/db/src/placement.test.ts apps/control/src/nodes/{supervisor,routes,coordinator,event-hub,history,prompts,memory,screen,wake,files,preview}.test.ts apps/control/src/{events,messages-page,messages-sync,messages-trim}.test.ts
bun --no-env-file test apps/web/src/{conversation-store,message-page}.test.ts
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes
```

The [integration test](../apps/control/src/nodes/ssh.test.ts) generates throwaway host and client keys, starts a loopback SSH server and creates four network-disabled containers from the local image ID. It exercises a three-member grant, rejects a mismatched host key, unapproved identity and stale assignment, rotates the client key, verifies retirement and leaves the fourth container untouched. It removes its fixtures on exit. The [application routing pilot](#application-routing-pilot) uses small Python service doubles inside these containers. This checks the transport and lifecycle against Docker. It does not boot a real user environment, verify application readiness, migrate storage or test a physical second host.

## Trust and provisioning

Use only disposable, independently reviewed workloads. A trusted operator provisions one fresh directory and one dedicated client key per assignment. Use a private Linux host, an isolated SSH account and an operator-controlled supervisor checkout. Docker access is privileged. Keep the login environment, command path, shell startup files, keys and grant files outside every workload. Disable forwarding, interactive access, password login, user environment changes and alternative authentication routes for this account.

1. Reserve a desktop using the [desktop builder](../apps/control/src/desktop-placement.ts) and Stage 1a registry. Verify the placement, resource limits, volume ownership, images, network and container configuration independently. Only pre-created containers with restart policy `no` are supported. Each full container ID belongs to one grant. Never reuse a group, generation or directory.
2. Compute [binding(placement)](../apps/control/src/nodes/protocol.ts) from the approved row. It binds node, owner, workload, generation, resource limits, region, pin and volume IDs. In the private directory put `grant.json` with exactly the fields `binding`, `memory`, `agent`, `screen`. Use the digest and three full Docker container IDs. Set `memory` to JSON null when OpenViking is managed separately. Provision `lifecycle.lock` once with the exact 64 ASCII bytes of the digest, without a newline. Do this before granting access. Never regenerate, replace or truncate the lock. The directory must survive controller and node restarts.
3. Bind the client's public key with [OpenSSH restrict and command](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT). Use absolute trusted paths. The forced command runs Bun with `--no-env-file`, the [supervisor entry point](../apps/control/src/nodes/supervisor.ts) and the fixed grant directory as its only argument. Never expand the client command in a shell. See the test for the exact key format.
4. On control, supply [desktopSupervisor](../apps/control/src/nodes/controller.ts) with the placement store and an operator-owned resolver keyed by node and digest. It returns [sshExchange](../apps/control/src/nodes/ssh.ts) with a fixed IP, port, account, dedicated identity file and [pinned known hosts](https://man.openbsd.org/ssh_config.5#StrictHostKeyChecking) file verified independently. Do not derive these from request input. Each exchange opens a new connection. To rotate credentials, provision the replacement with identical restrictions, verify it, switch the resolver and revoke the old key. Allow for in-flight commands during revocation.

## Lifecycle and recovery

Use one controller per instance and one supervisor client per controller. Calls use the generation ID. Adjacent identical requests share the same operation. The node serializes mutations with an exclusive local lock. A wake starts personal memory, agent and screen in order and skips running containers. Responses contain only the request identifier and aggregate Docker status. They never carry secrets, shell input, Docker arguments or container IDs.

An inspection can record `running`, `partial` or `inactive`. The last means all members were down without a confirmed stop. A stop records intent before waiting for the node, durably disables wake and tries every member in reverse order. Only a successful stop reply establishes `stopped`. A stale or lost response leaves the reservation held. Reinspect after restart, resolve pending work against the original grant and retry a requested stop until confirmed. Do not assume a timeout canceled a Docker operation. On ambiguous results, block reassignment until independent reconciliation.

Even after stop, containers and mounts can still exist. No pilot operation calls `removed`. Before explicitly releasing any placement, revoke access, ensure all old processes and commands are fenced, independently verify removal and detachment and preserve the retired record. Never trust restored node grants or controller state without fresh checks.

## Application routing pilot

Stage 1c adds a private [stream transport](../apps/control/src/nodes/routes.ts) for authenticated control adapters. It is separate from the lifecycle command. Each connection uses a fresh SSH session with a pinned host key, a dedicated service key and the exact approved placement. OpenSSH forwarding stays disabled. No port is published and there is no dashboard endpoint for opening raw streams.

| Route | Approved container | Loopback service |
| --- | --- | --- |
| `chat` | Agent | OpenCode on 4096, including event streams |
| `screen` | Screen sidecar | noVNC on 6080, including WebSocket upgrades |
| `memory` | Personal memory | OpenViking on 1933. Unavailable with team or external memory. |
| `hold` | Agent | [Read-only screen hold monitor](#screen-hold-monitoring), no port. |
| `files` | Agent | [Read-only export reader](#workspace-export-pilot), no port. |
| `page` | Agent | [Private static plugin page](#assigned-plugin-page-pilot) on 4740. |
| `preview` | Agent | [Static preview](#assigned-preview-pilot) on 4700. |
| `uploads` | Agent | [Create-only attachment writer](#dashboard-attachment-pilot), no port. |

For each enabled service, provision a separate restricted SSH key with the same operator controls as the lifecycle key. Its forced command runs Bun with `--no-env-file`, the [route entry point](../apps/control/src/nodes/serve-route.ts), the fixed grant directory and one literal route name. For each service that uses a loopback port, the container must provide Python 3 and allow an unprivileged process running as 65534 to connect to its own loopback service. The node validates the grant and running container ID, then launches a fixed relay through local Docker. No request chooses a host, port, container, executable or command arguments. The relay echoes a fresh nonce after connecting. The client waits for that confirmation before accepting application data.

Create one `desktopRoutes` per controller for application traffic. [Screen hold monitoring](#screen-hold-monitoring) uses a separate bounded pool. Its resolver selects the pinned peer by node, binding digest and service. Supply the authenticated owner, generation, service, abort signal and a synchronous authorization callback for the original session and requested service. Callers must keep their existing method, path, application credential and response policies. Never expose a channel or pass browser cookies directly to the remote service. The channel carries bytes, including sensitive service requests, under SSH. It grants access to the whole selected service, so keep keys on trusted control only.

Read and write one chunk at a time, with writes up to 64 KiB. Close on disconnect. Each pool accepts 32 simultaneous streams with a 15-second handshake deadline and 15-minute connection lifetime. The controller rechecks permission and assignment during I/O and every 250 ms while idle. The node rechecks the grant and stop fence every 250 ms. Revoke active sessions through the authorization callback or abort signal as well as rotating keys. A stopped or replaced generation cannot be reused. Reconnect through fresh authorization. Never resend a potentially committed request on connection failure.

The [loopback checks](../apps/control/src/nodes/route-test-support.ts) cover chat and memory requests, SSE, a binary WebSocket exchange, wrong-service credentials and revocation. All application responses come from fixtures. Full dashboard integration, reverse callbacks, interactive previews and production recovery remain separate work.

## Desktop recovery pilot

Stage 1d adds a [coordinator](../apps/control/src/nodes/coordinator.ts) for one trusted controller. It runs only when explicitly called in the isolated pilot. Use the same placement store for the coordinator and its dedicated `desktopRoutes`. Supply the lifecycle exchange resolver described above, an operator approval check keyed by node and binding digest, and a lookup of the current OpenCode password by owner and digest. Require independent approval of each exact assignment before recovery, especially after restoring a database. A database row alone never authorizes access. Keep the approval and credentials available for a requested stop until it is confirmed.

- Call `reconcile()` at pilot startup. Overlapping passes share one snapshot of active desktops. Recovery joins existing work first and waits for a free slot when four preparations are in progress. The result counts ready, stopped and unresolved assignments. It omits other workload kinds, including Open Bot Workers. Retry unresolved work explicitly after checking node reachability, approvals and service startup. Never clear a reservation based on the counts.
- Use `ensure({ owner, generation })` for trusted manual or scheduled work. Concurrent requests for the same approved assignment share inspection, repair and readiness checks. Inspection always precedes a wake. If a running group is incomplete, the supervisor starts only missing members. Repair requires running intent and a valid grant. At most four distinct preparations run at once. Excess requests fail closed and can be retried.
- Use `open` for authorized internal streams. It requires the same session and service checks as the routing pilot. Each caller is checked separately before preparation and again at connection time and during use. Losing a caller does not cancel recovery of a desktop with independent running intent. Each internal open still prepares the target even when the dashboard shows it as ready. There is no fallback to local Docker.
- Use `stop({ owner, generation })` for trusted stop requests. Stop intent prevents new access immediately. Recovery repeats the stop on the original grant for stopped intent, including after a lost response. Keep the grant directory and reservation until independent removal and storage checks finish.
- Await `shutdown()` before closing the placement store. It retires the router and waits for outstanding lifecycle work. Restart with fresh approval. No recovery loop runs in normal control startup.

The [readiness check](../apps/control/src/nodes/readiness.ts) uses fresh service streams for fixed HTTP GETs. It sends OpenCode Basic authentication only to `/global/health` on the agent. It checks `/vnc.html` on the screen sidecar and `/health` on personal OpenViking when assigned. Each must return an HTTP 200 response head within 16 KiB and ten seconds. Checks run once per preparation, without following redirects. A cold application may need another pass. The registry's running observation describes Docker state even if a check fails. These probes establish endpoint availability only. They do not verify model inference, memory search quality or a full desktop login.

The [recovery tests](../apps/control/src/nodes/coordinator.test.ts) reopen a temporary SQLite database after a failed stop. The real SSH loopback test races dashboard Start, startup recovery, a scheduled request and a chat connection. All four share one inspection and one wake. Production adapters and physical multi-host recovery remain separate work.

## Dashboard event pilot

Stage 1e connects the dashboard's authenticated `/api/events` WebSocket to the assigned OpenCode event feed. Run `bun install --frozen-lockfile` with Bun 1.5.0 for the pinned Undici client. The [loopback test](../apps/control/src/nodes/event-test-support.ts) passes a dedicated [event hub](../apps/control/src/nodes/event-hub.ts) into the existing control server on a disposable account. It verifies a chunked event and withdrawal of the assignment. Keep this server isolated on loopback. It has ordinary local routes for other features. Do not direct production accounts to it.

Use the same database and coordinator as the recovery pilot. Supply `desktopEventHub(db, coordinator, generationFor)` with a trusted synchronous lookup returning the currently approved generation for an owner or null. Never select an assignment from browser data. Reconcile the desktop first. Observing events never inspects or wakes containers, and never falls back to the local desktop. The feed requires running intent, a running observation, live approval and an enabled account. A connection uses one chat key and a fixed authenticated GET to `/event`. The browser cookie stays at control. Only a successful uncompressed event stream is accepted. The client rejects redirects, limits response headers to 16 KiB and reconnects after a ten-second header timeout or sixty seconds without body data.

Tabs for one owner share the stream. Each dashboard session must still match its account and expiry on every broadcast, including pings. The event hub applies the existing event allowlist, activity tracking and dashboard trimming. Remote SSE records are limited to 1,048,576 decoded UTF-16 code units. A change in assignment invalidates buffered events and resets activity on reconnect. Closing the last tab retires the pilot feed. Do not request a background pump for dashboard-only use. Normal local hubs retain background observation. The pilot does not install production plugin, notification or snapshot observers.

Before closing the database, forget each pilot owner on the hub, stop the loopback server and await coordinator shutdown. Roll back by removing the pilot hub and restoring the previous control package and lockfile together. No database or image change is needed. Chat writes, screen routing, file transfer and production failover still require separate work.

## Dashboard history pilot

Stage 1f lets an isolated dashboard server read the conversations behind the event feed. Use [desktopHistory](../apps/control/src/nodes/history.ts) with the pilot database, coordinator and trusted generation lookup described above. Pass the returned object as `historyPilot` and its `hub` as the event hub to `createServer`. The server requires the same database and hub and a literal `127.0.0.1` listener. See the [loopback example](../apps/control/src/nodes/event-test-support.ts). Use disposable accounts, without public ingress or port forwarding. Other dashboard APIs still operate locally. Normal startup never supplies this option.

| Dashboard request under `/api/opencode` | Assigned OpenCode request |
| --- | --- |
| GET `/session` | GET `/session` |
| GET `/session/status` | GET `/session/status` |
| GET `/session/:id/message` | GET `/session/:id/message` |
| POST `/session/:id/message/sync` | GET `/session/:id/message` |

All reads are passive. Reconcile the assignment before use. Sessions must belong to the authenticated account's assigned desktop. Sandbox IDs, including stopped sandboxes, are excluded. A trusted control lookup chooses the assignment, and the service receives only a fixed GET with control's OpenCode credentials. Control checks the dashboard login and assignment during the read and before delivering results. The dashboard's sync manifest, cookies and paging parameters stay on control. The sync POST requires same-origin validation. By default the listener refuses all other OpenCode requests, including writes. There is no local fallback.

The adapter returns the daemon's status map without local timing enrichment. It uses the existing page cursors, dashboard trimming, per-owner live activity and incremental sync format. A missing or invalid upstream response fails the read. It never signals transcript deletion to the browser. The pilot requires a complete uncompressed JSON response with a length or chunked framing. Limits are 16 MiB per upstream body, 10,000 sessions, 100,000 messages per conversation and four concurrent reads per pilot. The read timeout is 30 seconds. The [tests](../apps/control/src/nodes/history.test.ts) cover malformed snapshots, reassignment, login revocation, capacity and listener timeouts.

Ship control and the DB package together. The sandbox lookup uses the existing index. No migration or image rebuild. For rollback, stop the isolated server, forget the pilot owners and shut down the coordinator before closing the database. Restore the event-only pilot with the matching control revision.

## Dashboard prompt pilot

Stage 1g adds one opt-in write to the isolated history listener. Use a disposable personal account on a running desktop with a trusted native model and no other writers. The status check and send are separate upstream operations. The control lock serializes sends in this process only. Never expose the pilot publicly. Normal startup stays local.

1. Construct `desktopHistory(db, coordinator, generationFor, { prompts: true })` and bind the same loopback server as above. Reconcile the assigned desktop first. A prompt never wakes it.
2. In trusted control code call `approvePrompt` with the owner, generation, dashboard session token hash (`tokenHash`), thread, exact text, `providerID` and `modelID`. The [loopback test](../apps/control/src/nodes/event-test-support.ts) shows the complete call. Control stores the text digest without retaining the text. One approval per owner lasts at most five minutes or until the login expires. Replacing it withdraws the earlier approval. Call the returned function to revoke it. There is no approval endpoint.
3. From that login send a same-origin JSON POST to `/api/opencode/session/{thread}/prompt_async` with one text part and optionally the matching model. The request limit is 32 KiB. The four concurrent operations and 30-second deadline are shared with history. Control checks the remote session list and status, then rebuilds the request with the approved model, default build agent and applicable assistant style. The node receives control credentials over the assigned SSH route.
4. A 204 acknowledges submission. Read history and events for the result. A busy thread returns `remote_thread_busy`. The isolated listener also refuses direct queue mutations, including send-now, because the composer can skip prompt submission when it already sees a busy turn. Control spends the approval before attempting the POST. If the acknowledgement is lost or control returns `prompt_outcome_unknown`, check the remote conversation before authorizing another turn. Never automatically retry. Revocation cannot recall bytes already delivered.

Use existing ordinary root threads only. The pilot excludes sandbox, council, persona, screen and project-bound conversations, waiting questions, local queues, message middleware, custom effort or agent settings, CLI harnesses and plugin models. File uploads require the additional [attachment approval](#dashboard-attachment-pilot). Do not use this path for plugin commands or team work. Those flows still need their own remote preparation and permission checks.

Run the [prompt tests](../apps/control/src/nodes/prompts.test.ts) and the SSH and Docker check above. The latter uses a test HTTP service in the assigned container and verifies a Unicode send, rejected replay and history readback. It does not run a live model. Ship control only, with no migration or image change. To roll back, withdraw approvals, stop the pilot, reconcile pending sends and restart without the prompts option.

## Personal memory pilot

Stage 1h lets a signed-in dashboard check and search the personal OpenViking service on its assigned node. Enable it with `desktopHistory(db, coordinator, generationFor, { memory: true })` on the isolated loopback listener. Prompt approval remains independent. Use a disposable personal account with configured embedding and language models, a dedicated OpenViking key and an approved assignment with a personal memory volume. Keep normal startup and customer traffic on the existing installation.

- The companion sends a same-origin POST to `/api/companion/context` with `{"name":"memory_recall","args":{"query":"preferred language"}}`. Control accepts up to 8 KiB of JSON and 400 query characters. It fixes the target to `viking://user/agent/memories/` and returns at most six personal hits with scrubbed excerpts of up to 300 characters each.
- The dashboard calls `GET /api/viking/health`. Sleeping or starting assignments return their state without a wake. A running assignment gets one scoped semantic search. This can incur an embedding charge. The result reports search availability without reading administrative component data. An empty index can pass without testing the embedding provider.
- Control checks the cookie session, account, personal configuration, generation and placement approval through delivery. Each search uses a fresh memory stream, the desktop’s derived user key and actor peer. The search budget is ten seconds and the JSON response limit is 1 MiB. The history listener’s overall request deadline and concurrency limit still apply. A failed search never falls back to the local desktop.
- While enabled, the pilot reserves the companion context endpoint for recall and blocks other Viking routes, including rebuild, team administration, thread project bindings, shared REST and MCP, plus Skills, Experiences, the persona skill catalog and setup profile saves. Other dashboard features can still use local services. Use a separate normal installation for those workflows. The loopback pilot does not move data or change a memory index.

Run the [memory tests](../apps/control/src/nodes/memory.test.ts) and the SSH and Docker check above. The [loopback exercise](../apps/control/src/nodes/event-test-support.ts) uses a test HTTP server inside the assigned container and verifies scoped health and Unicode recall. Run `bun --no-env-file test apps/control/src/{companion,viking-health,experiences,skills-routes}.test.ts` and run the Viking health server, team server and gateway suites separately. Verify a known record against a disposable live index before rollout. Ship control only. No migration or image rebuild. To roll back, stop the isolated listener, shut down its coordinator and restart the pilot without the memory option.

## Assigned screen pilot

Stage 1i connects the dashboard to an existing, exclusively held screen on a running assigned desktop. Use disposable personal accounts on the isolated loopback server. This approval grants **interactive control**. The viewer’s display-only setting is a UI preference. Never use this path for credentials, provider login, vault sign-in, sandbox screens or team work. Normal startup remains local.

1. Copy the patched `/usr/share/novnc` tree from a reviewed, pinned computer image into a trusted control-side directory. Use regular files with relative names, including `vnc.html` and its `app`, `core` and `vendor` dependencies. Pass a `Map<string, Uint8Array>` of these names and bytes as `viewer` in the options to `desktopHistory`. Control snapshots the files once. Never populate this map from a running workload, account upload or writable desktop volume.
2. Verify the remote thread’s live screen token, display and exclusive user hold independently. Confirm the matching control screen row. In trusted code call `pilot.screen.approve` with `owner`, `generation`, dashboard login `tokenHash`, `thread`, `display` and a synchronous `holdId()`. The callback must attest that exact live binding. Return a fresh unique ID per continuous hold and return null whenever evidence is unavailable. Never reuse an ID after release, restart or replacement. Retire the approval with the returned function **before** changing a hold or recycling a display. Control cannot verify node-side changes that the operator fails to report.
3. From the same login on `http://127.0.0.1` and the exact listener port, the dashboard can read desktop status and the approved thread’s hold. POST `{"sessionId":"ses_demo"}` to `/api/desktop/screen` for the existing thread. The returned path uses an opaque ID. Only the assigned sidecar receives the real thread token. The server blocks other desktop and thread screen operations, including provision, hold changes, release, live assist and local terminal fallback. Release the actual hold separately on the node after revocation.
4. One approval per owner lasts at most five minutes or until the login expires. A new approval replaces the previous one. Reconnect only while the same approval remains valid. Observed loss of authorization retires it permanently. Control allows one viewer per approval and four per pilot, checks idle sockets every 250 ms and bounds the initial connection to 15 seconds. The bridge accepts binary traffic with a 2 MiB message and buffering limit per direction. No new proxy port is exposed.

Run the [screen tests](../apps/control/src/nodes/screen.test.ts) and the default SSH and Docker suite above. Run the following separately for the computer image. Use the full local image ID of a reviewed build with the stock websockify and patched noVNC files.

```sh
TEST_NODE_DOCKER=1 TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/ssh.test.ts
bun --no-env-file test apps/control/src/{screens,screens-runtime,screens-capacity,threads}.test.ts
bun --no-env-file test apps/control/src/screen-outcome-server.test.ts
bun --no-env-file test apps/web/src/screen-view.render.test.tsx images/computer
```

The [loopback exercise](../apps/control/src/nodes/event-test-support.ts) verifies the viewer HTML, sample JavaScript files, the WebSocket handshake, a binary round trip and revocation. The computer image runs its own websockify against a [disposable RFB greeting and echo service](../apps/control/src/nodes/screen-fixture.py). Verify rendering and input with a live graphical session before wider rollout. Ship control with the trusted viewer snapshot. No migration or image rebuild. To roll back, revoke approvals, stop the pilot, shut down its coordinator and restart without the viewer option.

## Dashboard wake pilot

For an approved personal session waiting for capacity, optionally configure [desktop provisioning progress](ovhcloud-scaling-plan.md#desktop-provisioning-progress). The extra selector is read-only and scoped to that login. Keep pending generations out of the assignment selector. Omit the option to disable progress.

Stage 1j uses the existing dashboard Start action on the [isolated history server](../apps/control/src/nodes/history.ts). Use disposable personal accounts on loopback. Other dashboard features can still call local services. Production startup and Compose remain unchanged.

1. Configure the recovery coordinator and a trusted selection function. Only select an existing, approved assignment with running intent. Retain the independent node and binding check. Do not derive either approval from the request.
2. Pass `wake` in the options to `desktopHistory`. This synchronous callback receives `{ owner, generation, tokenHash }`. Return true only for a login explicitly allowed to start that assignment. Never print or forward the session hash. Enable `memory: true`, `prompts: true` and the approved `viewer` assets alongside wake to exercise all four pilots. Each still requires its own permissions.
3. Read `GET /api/desktop` for phase and any startup error. The desktop field on `GET /api/me` also uses this phase and defaults to sleeping when the assignment is unavailable. Polling these routes does no node I/O. After a controller restart, reconcile before relying on an earlier running observation.
4. Send an empty same-origin `POST /api/desktop/start` with the dashboard session cookie. Control checks the login and assignment at admission. A new start returns `starting` immediately. Repeated requests join pending recovery or return the existing ready state. A lost response can be reconciled by polling. Ending the login prevents new requests. Independently authorized recovery can finish after the browser disconnects.
5. Wait for `running` before accessing the assigned services. Control requires successful chat, screen and, when assigned, memory probes. Service access still checks the current login and generation. The result records the last preparation in this controller. It is not a continuous health check. Schedule reconciliation to detect drift. If a probe fails, polling reports sleeping with a generic error. Check node startup and retry explicitly. A retry inspects before attempting any repair.

With the wake option alone, dashboard Sleep, reset and unhandled desktop routes stay closed. Supervisor stop permanently retires the generation. On rollback, close the pilot listener, shut down the coordinator and reconcile active reservations with the recovery pilot. Remove the wake option before restarting the earlier pilot. Ship control only. No migration or image change.

Run the SSH and Docker checks above, including the pinned screen image variant. The test starts through HTTP while recovery and a trusted stream request share the same job. Also run these suites separately with Bun 1.5.0.

```sh
bun --no-env-file test apps/control/src/nodes/{wake,coordinator}.test.ts
bun --no-env-file test apps/web/src/editor-wake.render.test.tsx
bun run typecheck
```

## Reversible sleep pilot

Stage 1k adds Sleep and resume to the isolated personal dashboard. The pilot uses existing containers on one assigned node. Sleep can interrupt active work. Use disposable accounts, finish live turns and indexing, and release screen holds before testing. No automatic idle policy, storage move or capacity release is included. Workers and shared memory are outside this operation.

1. Back up the control database and preserve private grant directories. Stop pilot traffic and upgrade control, DB migration 0060, the node supervisor and all forced service commands together. Older grants start at revision zero. Keep the original 64-byte binding when provisioning a new generation. Never reset an existing lock.
2. Configure the Stage 1j listener. In addition to `wake`, pass a synchronous `power` callback to `desktopHistory`. Require explicit operator permission for the exact `owner`, `generation`, `tokenHash`, `revision` and `action` (`sleep` or `resume`). Look up the revision in trusted control state. Keep all permission decisions local. Without this option the dashboard cannot sleep or resume a sleeping placement.
3. The existing Sleep button sends an empty same-origin `POST /api/desktop/stop`. Control persists sleeping intent and closes access immediately. The node stops screen, agent and personal memory in that order and checks every member. Only a confirmed response returns success. This operation keeps the reservation, volumes and containers. The separate operator stop permanently retires the grant.
4. On an ambiguous outcome check `GET /api/desktop`. An unconfirmed sleep reports a sleeping phase with an error and blocks Start. Retry Sleep or run `reconcile()`. Recovery repeats sleep for sleeping assignments, reports a separate sleeping count and never wakes them. A successful inspection by itself cannot acknowledge sleep.
5. Once confirmed, approve resume and Start. An empty `POST /api/desktop/start` records running intent, then a wake command advances the node revision, inspects the containers and starts missing members. Wait for the same readiness probes as Stage 1j. A failed resume with running intent can be repaired by recovery. Renew viewer access and approve any pending prompt again after resuming.

Each change of intent advances the controller revision. Under the existing exclusive lock the node appends one dot per revision and syncs before mutation. Odd revisions are asleep, even revisions permit wake. Sleep can overtake an undelivered resume. Terminal stop appends a permanent X. Service commands require the exact running revision. The pilot allows 32,768 sleep and resume cycles per generation. Preserve the sidecar through recovery. If a restored database and node disagree, isolate the node and independently reconcile before granting access again.

Run the Stage 1j checks and both SSH variants above, plus `bun --no-env-file test packages/db/src`. The fixture exercises HTTP Sleep and resume over SSH and rejects a stale sleep after resume. No desktop rebuild is required. To roll back, close ingress, shut down the coordinator and revoke the node keys. Keep migration 0060 and the lock files. Do not run an earlier supervisor or controller on a cycled assignment. Retire it with the current tools and independently confirm removal before provisioning a new generation.

## Workspace export pilot

Stage 1l connects existing dashboard file links to an assigned personal desktop. Enable it only on the disposable loopback server. It never wakes a desktop. A successful read requires a prepared assignment, a live personal login and an independently approved file digest.

1. Create `/home/agent/workspace/exports/` inside the approved agent container. Verify Python 3 and the agent UID and GID of 1000. Keep this directory dedicated to reviewed exports. Never place secrets, private configuration, device nodes or nested mounts there. **The files key can read the export tree.** Keep it private to control.
2. Add a separate restricted SSH key as in the application routing pilot. Use the same grant directory and the literal service name `files`. Configure the router to return this identity only for that service. The node runs a [fixed reader](../apps/control/src/nodes/export-reader.ts) as 1000:1000. It accepts one relative name over standard input, opens each component without following symlinks and rejects hidden paths, hard-linked files, non-regular files and empty files. It sends a four-byte big-endian length followed by the file contents. No service port is involved.
3. Supply the synchronous `files` callback in the options to `desktopHistory`. Match the exact `owner`, `tokenHash`, `generation`, `revision`, absolute `path` and `kind` against an operator-approved record. Return the lowercase SHA-256 hex digest of the reviewed bytes or null. Never obtain the expected digest from the download request or response. Keep the lookup local and revoke the record when done. Approve changed content and new revisions separately.
4. After preparing the assignment, open the approved link in the same dashboard login. The four supported GET routes are `/api/workspace/file`, `/api/workspace/image`, `/api/workspace/video` and `/api/workspace/model3d`. The final segment is the response kind. Supply only `path`, for example `/api/workspace/file?path=%2Fhome%2Fagent%2Fworkspace%2Fexports%2Fnotes.md`. All other workspace routes including snapshots and plugin file checks stay closed on this listener.
5. The [file adapter](../apps/control/src/nodes/files.ts) allows two concurrent reads per listener, 30 seconds per request and up to 25 MiB per file. Existing format limits also apply. Control waits for the entire transfer, successful exit and digest check before returning bytes with the dashboard's file-type and sandbox headers. No partial responses, byte-range streaming, uploads or automatic retries. Recheck the selected placement, approval, file and key on failure.

Run these checks separately with Bun 1.5.0, in addition to the full node suite above. The pinned run uses local agent and computer images with disposable fixtures. It checks a multi-chunk download and rejects links, a pipe and reuse after resume. It does not start a production agent or provision cloud capacity.

```sh
bun --no-env-file test apps/control/src/nodes/files.test.ts apps/control/src/workspace-{file,image,video,model3d}.test.ts
bun --no-env-file test apps/web/src/{chat-view,file-view}.test.ts apps/web/src/{chat-markdown,file-view,media-download,media-scope}.render.test.tsx
TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/ssh.test.ts
bun run typecheck
```

Ship control and the node route command together. No migration or image rebuild. To roll back, revoke file approvals, close the pilot listener, shut down the coordinator and revoke the files key. Restart the earlier isolated pilot without the files option only after accounting for its ordinary local workspace routes.

## Dashboard attachment pilot

Stage 1m extends the [prompt pilot](#dashboard-prompt-pilot) on the isolated loopback listener. Use the same disposable personal account, single writer and running assignment. Without an explicit attachment list, an approval still admits only one text part. The production server and the read-only exports key are unchanged.

1. Prepare a private directory at `/home/agent/workspace/uploads` owned by 1000:1000 with mode 0700. Verify Linux, Python 3, `O_TMPFILE`, linking via `/proc/self/fd` and directory fsync on this filesystem. Keep every component free of symlinks and nested mounts. Allow no competing workspace writers. Use a quota and monitor free space.
2. Configure a separate restricted SSH key with the forced service `uploads` and the same assignment grant directory. Return it only for this service in the control router. **The key can create files in the uploads directory.** Keep it private to control. The [fixed writer](../apps/control/src/nodes/upload-writer.ts) runs inside the assigned agent as 1000:1000. It receives no browser credentials or caller-selected paths.
3. Review each file independently. Pass `attachments` to `approvePrompt` as an ordered array of `{ filename, mime, size, sha256 }`. Use the exact filename, lowercase MIME type, byte length and lowercase SHA-256 hex digest of the original bytes. Verify the content and MIME during review. Use simple basenames unchanged by [safeJoinName](../apps/control/src/join-file.ts), up to 80 characters. No paths or leading dots. Set `text` to the trimmed message or an empty string for files alone. See the [exercise](../apps/control/src/nodes/event-test-support.ts).
4. Attach those files in the same order in the dashboard and send once. Control accepts canonical base64 data URLs followed by the optional text part. Up to five nonempty files share **4 MiB total** in this pilot. PNG, JPEG, GIF, WebP and PDF files also go inline to the model and share **640 KiB** within that total to fit the 1 MiB event frame. The request allows 32 KiB beyond the approved base64 payloads. Keep conversations short enough for the 16 MiB history limit. The shared 30-second deadline includes the upload and send.

After the idle check, control spends the approval before any file write. The writer verifies each digest and stages the entire batch in unnamed files. A final commit byte allows it to publish complete files with random prefixes and mode 0600 without replacing existing files. Control waits for acknowledgement and a clean exit before submitting the prompt with the generated paths. A disconnect before commit leaves no visible files. Publication is per file. After commit a later link, sync or prompt failure can leave some or all files behind. A lost acknowledgement can also hide a successful send. Inspect the assigned uploads directory and thread before issuing another approval. Never retry automatically. Revoke access and remove disposable data after the exercise.

Run separately with Bun 1.5.0 and the node suite above. The pinned Docker exercise verifies a multi-chunk upload through SSH, the bytes read by the chat fixture and writer refusals for corrupt, incomplete or unsafe writes.

```sh
bun --no-env-file test apps/control/src/nodes/{prompts,routes}.test.ts apps/control/src/{join-file,prompt-send}.test.ts
bun --no-env-file test apps/web/src/join-file.test.ts apps/web/src/joined-files.render.test.tsx
TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/ssh.test.ts
bun run typecheck
```

Ship control and the node route command together. No migration or image rebuild. For rollback revoke approvals, close the isolated listener, shut down the coordinator, revoke the uploads key and reconcile files and turns. Restore the text-only pilot without attachment approvals.

## Assigned preview pilot

Stage 1n serves one reviewed, self-contained page from an assigned personal desktop. It uses the existing dashboard preview marker and frame URLs. Only enable it on the disposable loopback listener. Production startup stays local.

1. Prepare the assigned desktop. Run a dedicated HTTP server inside its agent at `127.0.0.1:4700` for one ordinary root conversation. Keep the listener private. Reserve this port exclusively for this page. Do not run a general proxy, credentialed application or state-changing GET handler on it. Verify the thread and server assignment independently. The pilot does not read the desktop registry, restart a missing server or probe this optional port on wake.
2. Add a restricted SSH identity as in the application routing pilot with the literal service `preview`. Use the same grant directory and return this key only for that service. **The key can reach the whole service on agent port 4700.** Keep it private to control.
3. Review the complete HTTP response body for `GET /` independently. Pin its lowercase SHA-256 digest. The [desktop preview server](../images/opencode/preview-server.ts) injects a reload script into static HTML, so hash the served bytes including that script. Review the document for sensitive data and outbound links. Use UTF-8 HTML up to 2 MiB with inline styles and embedded data images. Control applies a sandbox policy that blocks scripts, external resources and forms. Subpaths, query strings, redirects, WebSockets, live reload and agent relay requests are unsupported.
4. Construct `desktopHistory(db, coordinator, generationFor, { previews: true })` for the loopback server. In trusted control code call `historyPilot.preview.approve({ owner, tokenHash, generation, thread, sha256 })` using the exact dashboard login token hash. See the [loopback exercise](../apps/control/src/nodes/event-test-support.ts). One approval per owner lasts up to five minutes or until login expiry. Replacement invalidates the previous URL. The returned function revokes that specific approval.
5. Open the thread with a root marker such as `![Report](open-bot://preview)`. The dashboard posts `{ sessionId }` to `/api/preview/frame`. Control checks the assigned session list before issuing a login-bound URL. Frame GETs retrieve only the root document, with no browser headers, cookies or application credentials forwarded. Control checks the digest and current authority before releasing any bytes. HEAD checks authorization locally without fetching the document or extending expiry. It returns 401 on expiry so the dashboard offers Reload.

The [adapter](../apps/control/src/nodes/preview.ts) allows two concurrent mints or reads per listener with a 30-second deadline. On failure verify the selected generation, login, root thread, dedicated server and digest. Review changed bytes again. Sleep and resume require a fresh approval. Revocation prevents future reads and cannot recall an already displayed page. Close the tab to discard it.

Run separately with Bun 1.5.0 in addition to the node suite above. The pinned SSH test verifies a multi-chunk page, credential isolation and invalidation after resume using disposable service fixtures.

```sh
bun --no-env-file test apps/control/src/nodes/{preview,routes}.test.ts
bun --no-env-file test apps/control/src/preview.test.ts apps/control/src/plugin-frame-proxy.test.ts
bun --no-env-file test apps/web/src/preview-{view,power}.render.test.tsx
bun --no-env-file test images/opencode/preview-server.test.ts
bun --no-env-file test --timeout 60000 scripts/{ob-preview,preview-frame}.test.ts
TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/ssh.test.ts
bun run typecheck
```

Ship control and the node route command together. No migration or image rebuild. For rollback revoke approvals, close the isolated server and await coordinator shutdown. Revoke the preview key and stop the dedicated preview server. Account for the ordinary local preview routes before restarting without this pilot.

## Assigned plugin page pilot

Stage 1o lets a signed-in user open a private, read-only Classic app tab on a running assigned desktop. Enable this only on a disposable personal loopback instance with the matching dashboard and no separate pages origin. Keep production startup local. The page and [preview](#assigned-preview-pilot) pilots can run together. They use independent SSH identities, approvals and frame URLs.

1. Install and enable a reviewed plugin with a private `dashboard.pages.entry` and an `app` tab at `/`. Choose a self-contained display such as a report. Do not use an interactive UI bundle, React runtime, Worker, public hook, handoff, widget or Desktop Mode lease. Keep normal plugin installation, updates and restarts outside this exercise.
2. Prepare the assigned desktop and start the reviewed server privately inside its agent on `127.0.0.1:4740`. Reserve that port for this installation. Verify the process and installation independently. Configure a separate restricted SSH identity with the forced service `page` as in the application routing pilot. **This key reaches the whole service on 4740.** Keep it on trusted control. No browser request can choose the port or start the server.
3. Review the exact UTF-8 HTML served by an unauthenticated `GET /` and compute its lowercase SHA-256 digest. Require a read-only handler and a fixed document up to 2 MiB. Use inline styles and embedded data images. Exclude navigation, links, forms, scripts, private data and external dependencies. The [shared reader](../apps/control/src/nodes/service-http.ts) rejects redirects, partial bodies, unsupported encodings and oversized responses. Control checks the complete digest before delivery.
4. Construct `desktopHistory(db, coordinator, generationFor, { pages: true })`. In trusted control code call `historyPilot.pages.approve({ owner, generation, tokenHash, pluginId, installId, frameRevision, tabId, sha256 })`. Use the dashboard login token hash, installed row ID and current frame revision from the approved account. The [SSH exercise](../apps/control/src/nodes/event-test-support.ts) shows the flow. Each owner has one active page approval for up to five minutes or until login expiry. Replacement or the returned revocation function invalidates the old URL.
5. Open the app from Classic Apps. The installed plugin list uses the passive read path so it cannot schedule updates or local compatibility probes. The dashboard requests `POST /api/pages/frame` with the matching installation, tab and revision in `staticFrame` version 1. Older clients cannot mint these frames. The host displays the result with an empty iframe sandbox and no bridge reference or device access. Static frames carry no launch metadata. Control forwards no browser credentials, shell headers or frame tokens. Only the root frame GET and a local HEAD probe are available. Two concurrent mints or transfers share the page listener with a 30-second deadline per request.

The [page adapter](../apps/control/src/nodes/pages.ts) rechecks the login, assignment, enabled installation, tab and frame revision throughout a transfer. Updates, disable cycles, reinstallations and desktop sleep require a fresh review and approval. Close the tab to discard bytes already delivered. On this listener direct page requests, action badges, page status and lifecycle controls, embed and Desktop frame operations, and public plugin hooks are unavailable. No local page proxy fallback. Other installation administration remains outside the pilot.

Run the preview and node suites above, then run these checks separately with Bun 1.5.0. The pinned exercise uses distinct multi-chunk responses for the preview and page, checks credential isolation and rejects both URLs after sleep and resume.

```sh
bun --no-env-file test apps/control/src/nodes/{preview,routes}.test.ts
for name in plugin-pages plugin-pages-lifecycle plugin-pages.e2e server-pages-frame desk-frames plugin-frame-bridge plugin-react plugin-webhooks server-hook-lifecycle server-hook-limit
do
  bun --no-env-file test --timeout 60000 "apps/control/src/$name.test.ts" || exit 1
done
bun --no-env-file test apps/web/src/{plugin-panel,plugin-tabs}.test.ts
for name in plugin-tabs plugin-tabs.bridge plugin-tabs.config plugin-tabs.cover plugin-tabs.media plugin-tasks desktop/frame
do
  bun --no-env-file test --timeout 60000 "apps/web/src/$name.render.test.tsx" || exit 1
done
TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/ssh.test.ts
bun run typecheck
```

Ship control, dashboard and the node route command together. No migration or image rebuild. For rollback revoke approvals, close app tabs, stop the isolated listener and await coordinator shutdown. Revoke the page key and stop the dedicated server. Account for ordinary local plugin routes and hooks before restarting without the pilot.

## Fixed desktop inventory

Stage 1p uses [desktopFleet](../apps/control/src/nodes/fleet.ts) to share one coordinator and its existing preparation and connection limits across the isolated personal dashboard. Use the [provisioning steps](#trust-and-provisioning) and a separate trusted operator inventory. Keep the listener on loopback. Do not mount this adapter in normal control startup.

1. For each node supply its registry ID as `node`, a fixed IPv4 or IPv6 address, port, SSH user and dedicated `knownHosts` file. Use plain IPv4 for IPv4 destinations. Unspecified addresses, IPv4-mapped IPv6 and zone identifiers are rejected. Group assignments for the same endpoint in one `grants` array. Verify that distinct endpoints really represent the intended hosts.
2. For each grant supply the approved `owner`, `generation`, independently verified `digest`, lifecycle identity path and a `services` map of identity paths. Include `chat` and `screen`, plus `memory` exactly when personal OpenViking belongs to the group. Supply `files`, `uploads`, `preview`, `page` and [`hold`](#screen-hold-monitoring) only when needed. Keep the separate dashboard approvals for those features. Use canonical absolute paths and dedicated, operator-owned keys. The adapter detects repeated paths. The operator must rule out symlinks, hard links, reused key material and changes to files during use.
3. Construct the fleet once. Resolve the current OpenCode password from protected control storage by owner and exact digest. Keep the reviewed digests separate from the placement database. An inventory mismatch at construction rejects the inventory. An active reservation omitted from the inventory gets no access.

```ts
const fleet = desktopFleet(db.placement, inventory, passwordForGrant)
const recovery = await fleet.coordinator.reconcile()
const historyPilot = desktopHistory(db, fleet.coordinator, fleet.generationFor, {
  memory: true,
})
```

Use the existing isolated [history listener](#dashboard-history-pilot) with this pilot and its hub. Inspect the recovery counts. An offline node or an omitted desktop counts as unresolved and does not redirect traffic to another node. Selection survives sleep. A replacement generation needs fresh approval.

To withdraw access, remove the grant from the durable operator inventory and call `fleet.revoke(digest)` on the running controller. Revocation is one-way in this process. It blocks new work and invalidates streams on the next read, write or periodic check. An SSH command already sent may complete. Revocation leaves reservations, storage and running containers in place. If a planned retirement needs a confirmed stop, complete it before removing authority. For replacement or rollback, close the listener, await `fleet.coordinator.shutdown()`, revoke old keys on the nodes and reconcile outstanding intents under reviewed grants. Rebuild the fleet from the current inventory after a restart. Ship pilot control only. No new migration, node command or image is required.

Run the [host prerequisites](#run-the-verification) and the following checks. The [two-node exercise](../apps/control/src/nodes/fleet-ssh.test.ts) starts two loopback SSH daemons with separate host keys, grants and network-disabled containers on one Docker daemon. The service doubles use different chat and memory credentials. Repeat with the reviewed local images. These tests leave physical host independence, real application boot and OVHcloud scaling for a separate trial.

```sh
bun --no-env-file test apps/control/src/nodes/{fleet,coordinator,routes,history,memory}.test.ts
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes
TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/{ssh,fleet-ssh}.test.ts
bun run typecheck
```

## Desktop fleet preflight

For a multi-node trial, include the [desktop host separation check](#desktop-host-separation) when running this command.

Stage 1q adds a [read-only operator command](../scripts/verify-desktop-fleet.ts) for existing, running pilot desktops. Use it before testing dashboard traffic or after rotating keys. Run it on the trusted Linux controller with Bun 1.5.0 and OpenSSH from a reviewed checkout. Use the live pilot database with its current schema, never a restored copy with stale approvals. The command opens SQLite read-only, without migrations or updates to placement observations. It starts no listener or scheduler.

Use absolute paths to the database and a private UTF-8 JSON file. Keep both files and their directories under operator control. Supply the [fixed inventory](#fixed-desktop-inventory) as an array of nodes with one or more grants each. Use a regular file owned by the invoking account with mode 0600 or 0400. Use at most 64 KiB and 32 grants in total. Do not use symlinks or duplicate JSON keys. Example values below are placeholders. Replace the digest with the independently reviewed binding. Keep private keys and passwords out of the JSON.

```json
[
  {
    "node": "node-a",
    "address": "192.0.2.10",
    "port": 22,
    "user": "desktop",
    "knownHosts": "/srv/pilot/node-a/known",
    "grants": [{
      "owner": "pilot-user",
      "generation": "wake1",
      "digest": "REPLACE_WITH_APPROVED_BINDING",
      "lifecycle": "/srv/pilot/wake1/lifecycle",
      "services": {
        "chat": "/srv/pilot/wake1/chat",
        "screen": "/srv/pilot/wake1/screen",
        "memory": "/srv/pilot/wake1/memory"
      }
    }]
  }
]
```

```sh
bun --no-env-file scripts/verify-desktop-fleet.ts /srv/pilot/control.sqlite /srv/pilot/inventory.json
```

Results follow grant order within each node, then the next node. For example, `{"ok":false,"results":["ready","screen"]}` means the second check failed during the screen probe. Up to four assignments run concurrently. Only supplied grants are checked. The command does not discover omitted desktops.

| Exit | Meaning |
| --- | --- |
| 0 | All listed groups passed. Each result is `ready`. |
| 1 | At least one group failed. `assignment` indicates eligibility or placement trouble, `inspect` covers the restricted SSH command and container state, and `chat`, `screen` or `memory` names the probe in progress when access or readiness failed. |
| 2 | The command could not validate the inventory or complete the check. Check paths, permissions, database schema and independently approved digests. Replace changed inputs and rerun. |

For each active personal account, both desired and observed state must be running. The tool checks the current revision and uses only the restricted inspect command and the [fixed service probes](#desktop-recovery-pilot). It reads the OpenCode password from the matching control record. The screen and personal memory health checks receive no credentials. A failed check never invokes a wake, sleep, stop, repair or local fallback. The tool rechecks access during probing and before reporting success. Keep keys and host pins fixed during the run. Replace the inventory when withdrawing grants and revoke access on the active controller as described above. A probe already sent may complete.

This point-in-time check cannot attest to separate physical hosts, validate model or search results, exercise optional service keys or authorize traffic. Always use normal controller recovery and live authorization for the pilot. Deploy the updated node supervisor and lock helper before using the script with matching control and DB sources. Inspection must open an existing lifecycle lock read-only. An older supervisor can create an empty lock if one is missing. Stop using the script before rolling back the supervisor. Keep existing lock files in place. No schema, node image, startup or infrastructure change is required.

Run the [host prerequisites](#run-the-verification) and these checks. The [SSH test](../apps/control/src/nodes/preflight-ssh.test.ts) uses two loopback daemons and service doubles on one Docker host. It covers drift, a bad host pin, rejected service keys, account disablement and inventory changes.

```sh
bun --no-env-file test apps/control/src/nodes/{preflight,supervisor,fleet,coordinator,routes}.test.ts
bun --no-env-file test apps/control/src/workers/{supervisor,room-recovery,objects}.test.ts
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes
TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/{ssh,fleet-ssh,preflight-ssh}.test.ts
bun run typecheck
```

## Desktop host separation

Stage 7m adds an optional check for the first multi-node trial. Follow the [desktop fleet preflight](#desktop-fleet-preflight) setup with at least two distinct nodes and a running personal desktop on each. Use the exact inventory intended for the dashboard. Confirm each endpoint and its host key against independent provider records. On each trusted Linux node update the [supervisor](../apps/control/src/nodes/supervisor.ts) forced command and its dependencies first. Deploy matching control and operator sources.

```sh
bun --no-env-file scripts/verify-desktop-fleet.ts --separate-hosts /srv/pilot/control.sqlite /srv/pilot/inventory.json
```

The controller sends one fresh random challenge per run alongside each distinct inspection request. Under the matching armed lifecycle lock, the supervisor checks that every group member is running and returns three challenge-scoped digests over SSH. The inputs are the Linux machine ID, kernel boot ID and local Docker daemon ID. Each must agree across all grants for one named node and differ across nodes. The command keeps the digests in memory and prints only the ordinary results plus `separateHosts`. Require exit 0 and `"separateHosts":true` before proceeding. The ordinary command omits this field.

- Exit 1 includes failed regular checks. A `host-conflict` result indicates conflicting observations for an otherwise ready grant. Check for aliases, cloned IDs, a shared kernel or daemon, a reboot during inspection or incorrect endpoint routing. An `inspect` failure can also indicate an older supervisor, unavailable host identifiers or a stale lock. Reconcile the nodes and repeat the entire check.
- Exit 2 includes a single-node inventory. Two SSH ports on one host cannot establish separation. Never substitute a plain readiness result.
- This checks trusted lifecycle endpoints at one point in time. It cannot prove physical isolation, detect a dishonest host or guarantee where subsequent connections go. Independently verify the pinned service routes and VM assignments, then exercise both logins and the replacement workflow. Repeat after changes.

Run the preceding suites plus `bun --no-env-file test apps/control/src/nodes/host-separation.test.ts`. The local pinned SSH test expects two ready desktops on one host to fail the separation check. It then simulates a distinct second identity to check success and rejection after a service failure. Both exercises use one machine. To roll back, suspend multi-node trials, stop using the flag and restore the previous sources. Keep grants and lifecycle locks intact. No migration, image rebuild or normal startup change.

## Check host separation at gateway startup

Stage 7v adds `--separate-hosts` to the [personal desktop gateway](#desktop-read-gateway). Put it first, before any dashboard or workspace options. Use it on the controller for the multi-node trial after the independent [desktop host separation](#desktop-host-separation) check. Use the reviewed supervisor with its restricted inspection command and existing lifecycle lock. Keep keys, host pins, assignments and login approvals fixed throughout startup.

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --separate-hosts --dashboard /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/approvals.json
```

The gateway requires approved logins on at least two named nodes. It checks only the approved grants from its validated inventory. An unused entry cannot count as a second host. A fresh challenge compares the machine, boot and Docker identities and the standard probes check chat, screen and any assigned personal memory service. The gateway rechecks the complete login set before proceeding. In live review mode, closing the private terminal during inspection cancels startup. Any conflict, missing response, failed probe or observed withdrawal during the check stops startup before the listener opens or any screen or turn ID is reserved. Later failures can still spend IDs. Preserve all reservation files.

Success prints the usual loopback port. On failure use the standalone preflight to diagnose the inventory, then recheck approvals and retry with fresh IDs. The comparison applies only at startup. It cannot establish physical separation or detect later rerouting. Verify the VMs and service routes independently and stop the gateway before making changes. The flag never authorizes a login, repairs a group or starts a container.

Ship control and operator sources together after the Stage 7m supervisor. No migration, image or production startup change. For rollback stop the listener, withdraw approvals and suspend multi-host trials before restoring the earlier gateway. Run the Stage 7m and read gateway suites, including the pinned preflight and [workspace live review SSH case](#fleet-workspace) with `TEST_FLEET_BROWSER=1`, both reviewed images, Chrome and Playwright, and `bun run typecheck`. The local tests reject aliases on one Docker host and simulate a second identity for the successful launch. Repeat on independent hosts before acceptance.

## Desktop read gateway

Stage 1r provides a [standalone command](../scripts/serve-desktop-fleet.ts) for an operator to try the same dashboard read APIs against multiple assigned desktops. Use disposable personal accounts on a trusted Linux controller. Keep the process on loopback, with no forwarding, proxy or public ingress. The default mode serves API responses only. Normal startup, authentication and desktop lifecycle stay with control.

1. Use the [fixed inventory](#fixed-desktop-inventory) and run the [preflight](#desktop-fleet-preflight) first. Resolve failed checks before continuing. Only existing running groups are eligible. The gateway never repairs a group. The gateway and preflight each validate the inventory independently. For a multi-host trial [repeat host separation at startup](#check-host-separation-at-gateway-startup) against the actual login approvals.
2. In the isolated pilot, sign in to control with each test account. Independently review the current assignment digest, revision and login. Use the SHA-256 hash of the exact login cookie value from the corresponding session record. Never put the cookie itself in the approval file, command line, shell history or logs.
3. Create a separate private approvals file using the same operator ownership, regular-file, absolute path, size and mode rules as the inventory. Use a JSON array with one entry per approved owner, up to 32. The example below uses placeholders. Set `expiresAt` to a future Unix timestamp in milliseconds within 15 minutes of startup. Approval ends earlier if the session expires. The inventory alone grants no dashboard access.

```json
[
  {
    "digest": "REPLACE_WITH_APPROVED_BINDING",
    "revision": 0,
    "tokenHash": "REPLACE_WITH_APPROVED_SESSION_HASH",
    "expiresAt": 0
  }
]
```

Run from the trusted checkout with Bun 1.5.0. The process prints one JSON object with the assigned loopback port. Startup fails if any approval is invalid.

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/approvals.json
```

On the controller, set `PORT` to the reported port and use a private cookie jar scoped to the disposable pilot login on 127.0.0.1. Supply the exact origin on every request. For example, read the approved account’s sessions with this command.

```sh
origin="http://127.0.0.1:$PORT"
curl --noproxy '*' --fail --cookie /srv/pilot/alice.cookies --header "Origin: $origin" "$origin/api/opencode/session"
```

The [history methods](#dashboard-history-pilot), `GET /api/viking/health` and [personal recall](#personal-memory-pilot) are available. The sync and recall POSTs perform reads. After startup, the API-only gateway uses the assigned chat and memory keys. With `--separate-hosts`, startup also uses the lifecycle key for read-only inspection and the screen key for readiness. It exposes no login, event socket, prompt, lifecycle, plugin, Worker or local Docker routes. Do not use its history results to drive a production composer.

The gateway opens the existing SQLite file read-only, without migrations. It checks the login, personal account, assignment revision, credentials and approvals throughout requests and every half second while idle. A failed check withdraws that login for the rest of the process. Other eligible accounts can keep reading. Replacing or editing either operator file, replacing the database or losing the final approval ends the listener. To change the approved set, stop the process, review current state and start again with fresh approvals. Stop with SIGINT or SIGTERM before restoring data, rotating keys or changing hosts.

Ship the command with matching control and DB sources. No image, migration or production startup change is required. For rollback stop the gateway and withdraw its approvals. Keep the Stage 1q supervisor and lock helper for preflight. Use the [host prerequisites](#run-the-verification) for these checks. The [CLI integration test](../apps/control/src/nodes/read-gateway-ssh.test.ts) exercises two independent SSH endpoints and service doubles on a single Docker daemon.

```sh
bun --no-env-file test apps/control/src/nodes/{read-gateway,preflight,fleet,history,memory}.test.ts
bun --no-env-file test packages/db/src
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes
TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/{ssh,fleet-ssh,preflight-ssh,read-gateway-ssh}.test.ts
bun run typecheck
```

## Assigned desktop dashboard

Stage 7a adds a private browser view to the [read gateway](#desktop-read-gateway). Follow its preflight, sign-in and approval steps first. Use a trusted, isolated controller with the matching operator, web, control and DB sources and installed workspace dependencies. Sign in to the disposable control instance on 127.0.0.1 with a separate Chrome profile per account. Cookies are shared across ports on that host. Keep unrelated services off the host and use clean profiles without extensions or service workers. Never transfer production cookies, weaken cookie settings or expose this listener through a proxy. All modes require the canonical absolute database path with no hard links. They refuse a controller with a `.standby-hold` beside the database.

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --dashboard /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/approvals.json
```

The command builds the browser files in memory. Enter `http://127.0.0.1:PORT/` directly in each approved profile using the printed port. Filter conversations, select a thread and page through its text in groups of 50. Refresh clears selections and reloads the list. In OpenViking, submit a personal query of up to 400 characters. Search may incur embedding charges. This command permits no chat sends, desktop wake or Team access. App reports require the [separate option](#assigned-app-reports).

The page and assets require an approved login and browser fetch metadata. Data requests require the exact origin and a random key bound to that approval. This mode closes the direct API paths. The page uses no persistent application storage. While active it checks access every two seconds and clears the view on a failed check or when leaving the page. When a tab becomes hidden the page conceals its contents and checks the login again before showing them. Close profiles when finished. For rollback stop the process, withdraw approvals and return to the default command. No migration, image or production deployment is required.

Run the read gateway suites above, then exercise both command modes with Chrome and `playwright-core` available to Node (via `NODE_PATH` if needed). The [browser check](../scripts/verify-fleet-browser.cjs) uses disposable logins and two SSH endpoints with service doubles on one Docker host. It verifies per-account history and personal recall, a cookie switch and continued access for the other profile. Repeat on separate hosts with real services before claiming multi-host acceptance.

```sh
TEST_NODE_DOCKER=1 TEST_FLEET_BROWSER=1 bun --no-env-file test --timeout 90000 apps/control/src/nodes/read-gateway-ssh.test.ts
```

## Assigned desktop chat

Stage 7b adds a separate `--chat` mode to the [assigned desktop dashboard](#assigned-desktop-dashboard). The default API and `--dashboard` stay read-only and reject turn grants. Use the same trusted loopback host, private profiles, preflight, inventory and operator file requirements. Follow the [prompt pilot](#dashboard-prompt-pilot) restrictions, including a disposable personal account, trusted native model, ordinary idle root conversation and no competing writers. An approved turn may use paid model capacity and tools. Review the exact text and its effects before authorizing it.

1. Prepare a fresh [login approvals file](#desktop-read-gateway). Give each sending login a single additional `turn` object as below. At least one is required. Leave other entries unchanged for read access. Set the sending entry’s `expiresAt` within five minutes of launch. The gateway withdraws the entire login at expiry.
2. Generate a unique ID with `openssl rand -hex 16`. Use the exact thread ID, native provider and model. Compute `textHash` as lowercase SHA-256 of the UTF-8 JSON string of the reviewed text, including JSON quotes. For example, in trusted Bun code use `new Bun.CryptoHasher("sha256").update(JSON.stringify(text)).digest("hex")`. Use LF line endings with no implicit final newline. The JSON request must fit in 32 KiB of UTF-8 excluding approved base64 payloads. Do not put message text or raw cookies in the file, commands or logs.
3. Start on the original controller with its private, writable database directory on persistent local storage. The database stays read-only. Before listening, the command exclusively creates and syncs one empty `.fleet-turn-ID` file beside the database per approval. Keep these files. Even a partial startup failure can consume IDs. Never copy approvals to another controller or reuse them after restore. Stop all gateways and reconcile outstanding turns before migration, recovery or replacement.

```json
{
  "id": "REPLACE_WITH_32_RANDOM_HEX_DIGITS",
  "thread": "ses_demo",
  "providerID": "REPLACE_WITH_PROVIDER",
  "modelID": "REPLACE_WITH_MODEL",
  "textHash": "REPLACE_WITH_REVIEWED_TEXT_HASH"
}
```

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --chat /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/chat-approvals.json
```

Open the printed loopback port in each approved profile. Select the approved conversation and enter the reviewed text on its latest page. Confirm the model and click **Send once**. Only the operator can authorize a message. Attachments require a [separate upload key and an explicit file list](#fleet-chat-attachments). Wake, automatic retry and local queuing remain disabled. Acknowledgement means submission only. Use **Refresh messages** to read the result. If submission is unconfirmed, check the assigned history with the operator before considering another approval. Revocation cannot undo delivery.

For rollback, stop the command, withdraw approvals, keep reservations and reconcile possible sends. Resume read access with a fresh read-only file. Ship matching operator, control, web and DB sources together. No migration, image or normal startup change. Run the Stage 7a checks plus `bun --no-env-file test apps/control/src/nodes/prompts.test.ts`. The Chrome check now runs both browser modes and the API. It exercises two SSH service doubles on one Docker host, including a rejected edit, successful submission, lost acknowledgement and replay refusal. It does not contact a live model.

## Approved chat follow-ups

Stage 7j adds `--followups` after `--chat` or `--workspace /srv/pilot/novnc` and before any `--apps` option. The default remains one reviewed message. Follow all [assigned desktop chat](#assigned-desktop-chat) restrictions. Each subsequent message requires fresh operator review. Keep the same owner, login, assignment, thread, native model and original five-minute window. This option cannot grant chat access to a screen or read-only login.

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --chat --followups /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/chat-approvals.json
```

1. Wait for confirmed submission, keep the tab visible for its next session check, review the reply in history and check the conversation is idle. The gateway requires both the desktop acknowledgement and a receipt returned by the browser. An early signal has no effect. If the composer stays closed, verify the tab is still active, wait for the next successful session check and repeat the signal with the same file. Leave the message and reservation IDs unchanged. A repeated signal cannot submit a message or rearm a pending approval. Stop on an unknown outcome, even if a reply later appears. Never automatically retry. Review the exact next text and its possible effects with the user.
2. In the private controller database directory prepare one new operator file named `.fleet-next-PREVIOUS_ID`. Replace `PREVIOUS_ID` with the preceding approved turn’s 32-character ID. Use an owner-only 0400 or 0600 regular file. Copy only `digest`, `revision`, `tokenHash` and `turn` from the original chat approval, add `previousId`, then replace `turn.id` and `turn.textHash` using the [original procedure](#assigned-desktop-chat). The file is one JSON object. Keep the thread, provider and model unchanged. Remove any previous `attachments` list and add a new one only for freshly reviewed files. Never store the text or cookie. Publish the complete file with an atomic rename to an unused path.
3. Send `SIGUSR2` to this gateway process. Confirm the process identity first. The signal checks every acknowledged chat login, so publish only fully approved files. Missing files are ignored. An invalid file or a spent ID withdraws that login. The gateway reserves the new ID before opening the composer. Only the operator may signal the gateway. No dashboard or agent API can add an approval.
4. In the same visible tab wait for the empty composer, enter the new approved message and choose **Send once**. A reload can show a pending approval. A stale tab cannot use the previous send key for a later turn. Repeat up to eight follow-ups within the original window. After the limit, stop and review a fresh session.

Keep all accepted follow-up files unchanged until the process exits. Losing one retires that login. To roll back, stop the gateway, reconcile outstanding sends and restart without `--followups` using fresh login approvals. Preserve all `.fleet-turn-ID` receipts, including after partial failures. Ship matching control, web and operator sources. No migration, image or production startup change. Run the Stage 7i checks, `bun --no-env-file test apps/control/src/nodes/{fleet-followups,read-gateway,prompts}.test.ts` and `bun run typecheck`. Check that the operator follow-ups exercise ran in Chrome with Docker and SSH. It uses a simulated service, with one confirmed reply and one lost acknowledgement.

## Live chat review

Stage 7q lets a user request operator approval of a text follow-up directly from the [personal chat dashboard](#assigned-desktop-chat). This isolated mode is for disposable accounts and synthetic messages. Use a preapproved first message unless [first-message review](#first-message-review) is explicitly enabled. Preserve the pinned placement, thread, native model, private directory, five-minute deadline and all reservation files. Only use a trusted private terminal with recording and logging disabled. Both the operator and anyone who can read the terminal scrollback will see the draft. Keep secrets out of drafts.

1. Add `"liveReview": true` alongside `turn` on every chat login in the approval file. Leave read-only entries unchanged. Run the command below with terminal input and standard error attached. Keep `--followups` off. To serve a separate screen user on the same listener, follow [workspace live review](#workspace-live-review). No signal or follow-up file can authorize another turn in this mode.
2. After **Send once** succeeds, check the reply and confirm the assigned conversation is idle. In the same tab write a plain draft up to 1 KiB in UTF-8 and choose **Request review**. This shares the text with the operator. Only the tab with the previous submission receipt can propose the next message. A lost submission acknowledgement ends the chain. The terminal accepts one request at a time across all logins.
3. The operator checks the owner, thread, model, exact text and intended effects against the approved assignment. Treat all quoted JSON as untrusted data. Non-ASCII characters and line breaks are escaped. Decline anything unclear. Type the fresh `approve` command displayed below that draft within 30 seconds, or enter any other line to decline. After decline or timeout the user may request another review while the original login is valid.
4. Approval reserves a fresh turn ID on disk and fills the composer. The user checks the exact text and chooses **Send once** separately. Edits fail the digest check. Up to eight follow-ups are allowed. Files require the separate [file approval procedure](#approved-chat-follow-ups). On an unknown result stop, check history and receipts and reconcile before restarting with fresh approvals.

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --chat --review /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/chat-approvals.json
```

Ship control, web and operator sources together. No migration, image or production startup change. For rollback stop the gateway, close the private terminal, withdraw the approvals, keep all receipts and restart with fresh approvals without live review. Run the Stage 7j checks plus `bun --no-env-file test apps/control/src/nodes/fleet-review.test.ts`. Confirm the live review case ran with two Chrome profiles, a pseudo-terminal and SSH. It uses simulated chat services on a single Docker host. Repeat on separate hosts before acceptance.

## First-message review

Stage 7t lets a user compose the first message in the dashboard. Use a disposable personal login and a private terminal. Follow [live chat review](#live-chat-review) with `--chat --review` or use [workspace live review](#workspace-live-review) for a mixed session. Keep `"liveReview": true` on the login. For a text-only first draft replace the `textHash` field inside `turn` with `"reviewFirst": true`. Use a fresh ID, the approved existing ordinary thread and the exact native model. Omit attachments. Other logins may still use a preapproved first message.

```json
{
  "id": "REPLACE_WITH_32_RANDOM_HEX_DIGITS",
  "thread": "ses_demo",
  "providerID": "REPLACE_WITH_PROVIDER",
  "modelID": "REPLACE_WITH_MODEL",
  "reviewFirst": true
}
```

The gateway reserves this starting ID before it listens. The initial key allows only a review request for this destination. Select the conversation, check the model and choose **Request review** to share the draft with the operator. The same 1 KiB, 30-second review and private terminal rules apply. A declined draft can be revised. Approval of the exact text consumes a separate fresh ID and replaces the draft key. Check the approved message and choose **Send once**. The approval itself sends nothing to the desktop. Each of up to eight subsequent reviews requires the previous submission receipt and current key. All steps share the original five-minute login window. On an unknown result stop and reconcile with the operator. Keep every reservation, including the initial one.

Ship control, dashboard and operator sources together. No migration, image or production startup change. For rollback stop the listener, withdraw approvals, reconcile any outstanding send and restore preapproved first messages with fresh IDs. Run the Stage 7q suites and `bun run typecheck`. With the same Chrome, Playwright and pinned images, confirm the live review test runs. It covers a browser-composed first message and a separate login with a preapproved message through SSH on one Docker host. The chat services are simulated.

```sh
TEST_NODE_DOCKER=1 TEST_FLEET_BROWSER=1 TEST_NODE_AGENT_IMAGE="${REVIEWED_AGENT_IMAGE_ID:?}" TEST_NODE_SCREEN_IMAGE="${REVIEWED_COMPUTER_IMAGE_ID:?}" bun --no-env-file test --timeout 90000 apps/control/src/nodes/read-gateway-ssh.test.ts -t "live operator review"
```

## Fleet chat attachments

Stage 7k lets a chat user send reviewed files on the initial turn or an [approved follow-up](#approved-chat-follow-ups). The [assigned chat](#assigned-desktop-chat) login, deadline, receipts and exact message review still apply in both `--chat` and `--workspace`. Screen and read-only logins have no upload access.

1. Follow the [attachment pilot](#dashboard-attachment-pilot) for the private uploads directory, disk quota, writer isolation and separate forced-command SSH key. Add the absolute key path as `services.uploads` on the assigned desktop in the original inventory before starting the gateway. Fleet preflight does not exercise this optional writer.
2. Review the contents and effects of each file. Add `turn.attachments` as an ordered array of one to five objects with exactly `filename`, `mime`, `size` and `sha256` as specified in the pilot. Use the lowercase browser MIME type and digest of the original bytes. Allow up to 4 MiB combined, including at most 640 KiB of inline images and PDFs. For files alone compute `textHash` from the empty JSON string. Otherwise review trimmed text and compute its hash as above. Omit the list entirely for text alone.
3. Use one numbered picker per file in the approved order and verify the selection before choosing **Send once**. The composer receives only the approved count from the file list. A rejected edit requires a fresh selection. Control checks the complete batch before using the writer. A lost acknowledgement or failed send can leave files on the assigned desktop. Stop and reconcile the uploads directory and conversation with the operator before issuing any new approval.

For rollback, stop the gateway, reconcile uploads, preserve receipts, revoke the uploads key and restart with fresh text-only approvals and inventory. Ship matching control, web and operator sources with the Stage 1m node writer. No migration, image or production startup change. Run the Stage 1m and 7j checks. In the two-profile Chrome exercise, verify the initial upload with lost acknowledgement and the confirmed follow-up with a same-size edit refused before the exact file arrives on the assigned desktop.

## Assigned desktop live updates

Stage 7c enables passive updates in [dashboard](#assigned-desktop-dashboard) and [chat](#assigned-desktop-chat) modes. Their approval requirements still apply. Only the latest page of an open conversation participates. Earlier pages, personal memory search and the conversation list remain snapshots. The default API command opens no feed.

After a successful latest-page read, the gateway gives the browser an opaque view key. Visible tabs send it on their existing two-second login check. The [event hub](#dashboard-event-pilot) shares one authenticated SSH stream per active owner. The browser reads history again after connection, reconnection or a matching change. Bursts can merge into one read. Event payloads stay on the controller. Events never trigger submission, desktop startup or memory search.

Each gateway allows 24 active feeds and eight distinct live conversations per owner, leaving SSH capacity for ordinary requests. Views expire after seven seconds without renewal. The half-second authority check detaches the last expired view. Shutdown retires all feeds. When the browser reports **Live updates paused**, displayed history can be stale. Check the assignment and connectivity. A failed background read stops renewal and automatic history requests while login checks continue. Use **Resume updates** to request a fresh snapshot and capacity again. Reconcile any uncertain submission with the operator before another approval.

Ship matching web, control and operator sources with the existing lockfile. No migration, image or production startup change. For rollback stop the gateway and follow the chat rollback rules, including retention of turn reservations. Run the Stage 7b suites and the following checks. The Chrome exercise uses two SSH endpoints on one Docker host and service doubles that send delayed replies. Repeat with real services on separate hosts for live acceptance.

```sh
bun --no-env-file test apps/control/src/nodes/{fleet-events,event-hub}.test.ts
bun --no-env-file test apps/control/src/{events,ui-control-server}.test.ts
TEST_NODE_DOCKER=1 TEST_FLEET_BROWSER=1 bun --no-env-file test --timeout 90000 apps/control/src/nodes/read-gateway-ssh.test.ts
```

## Assigned Linux desktop

Stage 7d adds a separate `--desktop` mode to the [assigned desktop dashboard](#assigned-desktop-dashboard). This grants **interactive keyboard and pointer control**, including any actions available inside that desktop. Use only disposable personal accounts and isolated profiles on a trusted loopback host. Keep secrets, sign-in, sandbox and Team work out of this exercise. Use the same preflight, inventory, login and file protections as the dashboard. Chat submission stays disabled. Only the separate [fleet workspace](#fleet-workspace) also accepts screen grants.

1. Follow the [assigned screen pilot](#assigned-screen-pilot) to prepare a trusted controller-side copy of the patched noVNC tree from a reviewed, pinned computer image. Use an absolute canonical directory under private, trusted parents. Keep `vnc.html`, `core` and `vendor` owned by the operator or root without group or other write access, links or special files. Only JavaScript modules under `core` and `vendor` are served from the startup snapshot. Never source these from a running desktop.
2. Independently verify the remote thread token, exclusive user hold, display and matching control row. For each such login add a `screen` object like the one below to its [approval](#desktop-read-gateway). Include at least one. Leave read-only entries unchanged. Generate a new ID with `openssl rand -hex 16` for each continuous hold and set that login’s `expiresAt` within five minutes. Keep the original database directory private and writable on persistent local storage. Keep every empty `.fleet-screen-ID` reservation even if startup fails. Never reuse approvals after restart, recovery or migration.
3. The unchanged approval file is the operator’s ongoing attestation. **Stop the gateway and confirm exit before releasing or changing any hold, restarting a desktop or reusing a display.** Withdraw the file immediately if evidence is lost. Control checks the login, placement, files and database binding throughout access. Observed loss of the screen binding retires that interactive login, even with the viewer closed. The dashboard clears on its next login check. By default it cannot detect an unreported change on the node. Enable [screen hold monitoring](#screen-hold-monitoring) for additional checks. Arrange independent supervision for the entire session.

```json
{"id":"REPLACE_WITH_32_RANDOM_HEX_DIGITS","thread":"ses_demo","display":2}
```

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --desktop /srv/pilot/novnc /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/screen-approvals.json
```

Open the printed loopback port. Choose **Desktop**, then **Connect**. Check the assigned screen before typing. Only one viewer per approval and four per gateway may connect. The existing bridge limits apply. Hiding the tab, leaving Desktop, refreshing or selecting **Disconnect** ends the view. Reconnect explicitly while the same approval remains valid. No provisioning, automatic reconnect, hold change or local fallback is available. To roll back, stop the process, withdraw approvals, release the actual holds on the nodes and return to read mode with fresh approvals.

Ship matching control, web and operator sources. No migration, image rebuild or normal startup change. Run the Stage 7c and 1i suites and the following test with Bun 1.5.0, Chrome, Playwright and both reviewed local image IDs. Check that the interactive test ran. It uses two disposable Xvfb displays with x11vnc and websockify, checks gradients in Chrome and verifies keyboard isolation in both directions across a reconnect. Repeat on separate hosts with real workloads before live acceptance.

```sh
TEST_NODE_DOCKER=1 TEST_FLEET_BROWSER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 90000 apps/control/src/nodes/read-gateway-ssh.test.ts
```

## Screen hold monitoring

Stage 7o adds a read-only check to the [assigned Linux desktop](#assigned-linux-desktop) and [fleet workspace](#fleet-workspace). Keep independent operator supervision and the five-minute limit. Guest files can be changed by the workload. They can cause the gateway to withdraw an approval but can never grant access. Sampling can miss changes between checks. **Stop the gateway and confirm exit before changing a hold or recycling a display.**

1. Install matching control and operator sources on the controller and nodes. For every interactive grant add a separate restricted SSH identity under `services.hold`, forced to `serve-route.ts` with the fixed grant directory and literal service `hold`. Follow the same key protections as the other services. Use a reviewed Linux agent with Python 3, procfs and the standard screen scripts. Check that UID 1000 can traverse the marker directories and read the display and VNC mappings.
2. Pass `--monitor-holds` immediately after the viewer directory, before any `--followups`, `--review` or `--apps`. The gateway rejects an interactive grant with only the flag or only the key. Keep the approved screen ID, thread and display unchanged.
3. Allow one additional SSH stream per monitored login, up to 32, with four parallel starts. Before spending receipts, the gateway checks the empty thread hold file, VNC target, display claim and X11 socket. It checks again about half a second after each reply, even with the viewer closed. A changed file identity or change time, invalid mapping, failed probe or reply older than three seconds retires the whole affected login. A new connection cannot restore it. Stop the gateway, investigate and verify the hold again before issuing fresh approvals.

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --desktop /srv/pilot/novnc --monitor-holds /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/screen-approvals.json
```

Run `bun --no-env-file test apps/control/src/nodes/{screen-holds,routes,read-gateway,screen}.test.ts`, `bun run typecheck` and the Stage 7d checks. The two-profile exercise rejects a linked marker before startup and simulates hold loss on one disposable desktop while the other accepts fresh input. The workspace case replaces a hold with an identical empty file after the viewer closes and verifies that only the affected login loses access. Repeat with real workloads on separate hosts before acceptance. No migration, image rebuild or production startup change. For rollback stop the listener, withdraw approvals and the extra keys, keep all receipts and return to read mode.

## Assigned app reports

Stage 7e adds an optional **App** tab to the [personal dashboard](#assigned-desktop-dashboard). It displays one reviewed static report from an installed private plugin on the assigned running desktop. The default API command rejects app access. Add `--apps` after `--dashboard`, `--chat`, `--desktop /srv/pilot/novnc` or `--workspace /srv/pilot/novnc`. All requirements and reservations for those modes still apply. The report carries no authority to send messages, control a screen or invoke a Worker.

1. Follow the [assigned plugin page pilot](#assigned-plugin-page-pilot) to prepare and review the private root page, server and separate restricted `page` key on port 4740. Add that key’s absolute path to the assignment’s `services.page` in the inventory. Keep the server read-only and the reviewed HTML self-contained, without scripts, navigation, sensitive data or external dependencies.
2. Add the following `app` object to each participating [login approval](#desktop-read-gateway). Include at least one. Use the exact enabled installation ID, current frame revision, root app tab and lowercase SHA-256 of the reviewed HTML bytes. Set that login’s expiry within five minutes of launch. Leave other logins without an app grant.
3. Run the normal preflight. Before listening the gateway also probes chat, screen and any personal memory service on each app desktop. Failure blocks startup. No probe starts, repairs or inspects containers. The app server itself receives a root GET only when the user opens or refreshes the report.

```json
{
  "pluginId": "report",
  "installId": "REPLACE_WITH_INSTALLATION_ID",
  "frameRevision": "REPLACE_WITH_32_HEX_DIGITS",
  "tabId": "report",
  "sha256": "REPLACE_WITH_64_HEX_DIGITS"
}
```

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --dashboard --apps /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/app-approvals.json
```

Open the printed loopback port in the approved profile and select **App**. The dashboard requests a login-bound frame URL. Only a same-origin iframe navigation can load it. The controller checks the entire document digest before delivery and forwards no browser credentials. The sandbox permits no scripts, device access or host bridge. **Refresh** requests a fresh copy. Switching tabs discards the frame. A changed installation, disable cycle or lost grant retires the affected login and clears its view on the next dashboard check. Stop the gateway and withdraw approvals before changing the server, updating the plugin or rolling back. Use fresh approvals without app fields to return to the previous mode.

Ship matching web, control and operator sources. No migration, image or production startup change. Run the Stage 1o and Stage 7d checks plus the following tests using Bun 1.5.0. The two-profile exercise serves distinct reports through two SSH endpoints on one Docker host, verifies script isolation and rejects a second login and replaced revision. The pinned Stage 7d exercise also checks switching from a report to a Linux desktop. Live service acceptance on separate hosts remains outstanding.

```sh
bun --no-env-file test apps/control/src/nodes/{coordinator,read-gateway,preview,routes}.test.ts
TEST_NODE_DOCKER=1 TEST_FLEET_BROWSER=1 bun --no-env-file test --timeout 90000 apps/control/src/nodes/read-gateway-ssh.test.ts
```

## Interactive fleet apps

Stage 7r runs a self-contained app from a private installed plugin on an assigned desktop. Use only trusted operator-reviewed code and disposable data. A calculator or a filter over a fixed local table fits this mode. Keep ordinary reports on `--apps`. The interactive mode is exclusive to `--dashboard` and cannot grant chat submission or screen access.

1. Follow the [app report](#assigned-app-reports) procedure for installation, preflight, login, five-minute expiry and the separate private page key. In this mode the reviewed root document may contain one inline script. Use UTF-8 and LF line endings. Review the exact HTML, CSS and JavaScript, including all dependencies. Exclude external resources, network access, navigation, messages to other windows, storage, device access and sensitive inputs. Never rely on the sandbox alone to contain untrusted code.
2. Keep the entire HTML digest in `app.sha256`. Add `app.scriptSha256` to every app approval. Use the lowercase hexadecimal SHA-256 of the exact inline source, including whitespace between the script tags and excluding the tags themselves. Leave read-only logins without an app field. The example below measures a reviewed local document with one literal script element. Compare the deployed bytes independently before approving.

```sh
bun --no-env-file -e '
  const bytes = await Bun.file("report.html").bytes()
  const html = new TextDecoder("utf-8", {fatal:true}).decode(bytes)
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  if (scripts.length !== 1 || html.includes("\r")) throw Error("Check the script and line endings")
  const hash = data => new Bun.CryptoHasher("sha256").update(data).digest("hex")
  console.log({sha256:hash(bytes),scriptSha256:hash(scripts[0][1])})
'
bun --no-env-file scripts/serve-desktop-fleet.ts --dashboard --interactive-apps /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/interactive-approvals.json
```

3. Select **App** and then **Run app**. Control verifies the full document before delivery. The browser enforces the script hash in the frame’s content security policy. A mismatched script stays blocked even if the document hash matches. The frame has an opaque origin and no Open Bot bridge. It receives no permission for forms, popups, network fetches or desktop control. It cannot save app state through the dashboard. Hiding the browser tab, changing tabs in the dashboard or refreshing discards the frame. Launch again explicitly. Withdrawing access clears an open view on the next login check. Already delivered content cannot be recalled.

Ship matching control, web and operator sources. No migration, image or production startup change. For rollback stop the listener, close the profiles, revoke approvals and use fresh scriptless reports. Run the Stage 7e tests and `bun run typecheck`. With the same pinned images, Playwright and Chrome, confirm the following case executes. It uses two disposable SSH endpoints on one Docker host. Verify real applications on separate hosts before rollout.

```sh
TEST_NODE_DOCKER=1 TEST_FLEET_BROWSER=1 TEST_NODE_AGENT_IMAGE="${REVIEWED_AGENT_IMAGE_ID:?}" TEST_NODE_SCREEN_IMAGE="${REVIEWED_COMPUTER_IMAGE_ID:?}" bun --no-env-file test --timeout 90000 apps/control/src/nodes/read-gateway-ssh.test.ts -t "interactive apps"
```

## Installed React apps

Stage 7s extends [interactive fleet apps](#interactive-fleet-apps) to self-contained private `react-v1` app tabs at `/`. Use the same personal loopback command, five-minute login limit, dedicated page key and explicit **Run app** step. Keep static reports on `--apps`. The fleet listener never installs, builds or starts a plugin. It provides no bridge, data API, device access or navigation service. Choose an app that works offline with disposable data.

1. Review the [React installation](plugin-react.md), including the compiled HTML, source revision, server and runtime catalog. Verify the deployed files and the read-only process on the assigned desktop independently. It must return the exact prebuilt HTML on an unauthenticated root GET, without injection or templating, within the 2 MiB page limit. Control checks the returned document and the recorded installation receipt. The receipt alone cannot attest to a running process.
2. Compare the installed `applied.reactUi` receipt to the approved build. For a local checkout require a council-approved snapshot under `/home/agent/.open-bot/reviewed-plugins/` with a matching `applied.review.revision`. Owner-selected snapshots are ineligible. Keep the usual installation ID, frame revision, plugin and tab fields. Set `app.sha256` to the verified `html` digest. For `app.scriptSha256` use the Stage 7r calculation with the generated module tag, replacing the regular expression with `/<script type="module">([\s\S]*?)<\/script>/g`. Include all license text and whitespace. Add the following `react` field inside `app`, using the three lowercase SHA-256 values from the verified receipt.

```json
{
  "react": {
    "runtimeDigest": "REPLACE_WITH_COMPILER_CATALOG_DIGEST",
    "revision": "REPLACE_WITH_APPROVED_REVISION",
    "server": "REPLACE_WITH_SERVER_DIGEST"
  }
}
```

3. Launch through `--dashboard --interactive-apps`. The browser receives only the frame binding and the script policy. Unknown builders, mismatched receipts and loss of the checkout review invalidate access. Stop the listener and withdraw approvals before any update. For rollback restart with fresh approvals for ordinary pages only.

Ship matching control and operator sources with the existing Stage 7r dashboard. No compiler change, migration, image rebuild or normal startup change. Run the Stage 7r checks and these suites separately with Bun 1.5.0. Use the same Chrome and Playwright setup and confirm the React case executes. Two profiles run distinct compiled React counters via simulated page servers on one Docker host. Live installations on separate hosts still need acceptance.

```sh
bun --no-env-file test --timeout 60000 packages/plugin-build
bun --no-env-file test --timeout 60000 apps/control/src/plugin-react.test.ts
bun --no-env-file test --timeout 60000 apps/web/src/plugin-react.render.test.tsx
TEST_NODE_DOCKER=1 TEST_FLEET_BROWSER=1 TEST_NODE_AGENT_IMAGE="${REVIEWED_AGENT_IMAGE_ID:?}" TEST_NODE_SCREEN_IMAGE="${REVIEWED_COMPUTER_IMAGE_ID:?}" bun --no-env-file test --timeout 90000 apps/control/src/nodes/read-gateway-ssh.test.ts -t "installed React apps"
```

## Workspace live review

Stage 7u lets one personal account request [live chat review](#live-chat-review) while another uses a Linux desktop through the same [fleet workspace](#fleet-workspace). Use separate browser profiles and a private, unrecorded controller terminal. Keep the terminal out of every shared display. The operator must supervise each exclusive screen hold throughout the session, including while reviewing drafts.

1. Prepare the workspace inventory, trusted viewer and approvals as described below. Add `"liveReview": true` to every chat login. Choose a preapproved first message or [first-message review](#first-message-review) for each. Omit both `liveReview` and `turn` for screen and read-only users. Each owner keeps one login.
2. Pass `--review` after the viewer path and optional [hold monitoring](#screen-hold-monitoring), before any `--apps`. The example includes monitoring and static reports. File-based follow-ups and interactive apps remain separate.
3. Check the owner, thread, model and exact draft on the terminal. Only the chat user can choose **Send once** after approval. The same 30-second review, five-minute grant and prior submission receipt rules apply. A lost screen binding withdraws the screen login independently. A closed terminal stops the whole listener.

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --workspace /srv/pilot/novnc --monitor-holds --review --apps /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/workspace-approvals.json
```

To roll back, stop the listener, confirm exit before releasing holds, preserve all screen and turn receipts, reconcile outstanding sends and restart with fresh approvals without `--review`. Ship matching operator and control sources. No migration, image or production startup change. Run the workspace and first-message checks plus `bun run typecheck`. Confirm the “workspace live review” case runs with two Chrome profiles, a pseudo-terminal, a real Linux display and simulated chat over SSH. It checks a confirmed first send, a reviewed follow-up and loss of the second acknowledgement while the screen stays connected. This uses one Docker host. Repeat on separate hosts before acceptance.

## Fleet workspace

Stage 7i lets different users work through one private [dashboard](#assigned-desktop-dashboard) at the same time. Use the same isolated loopback controller, preflight, disposable personal accounts, trusted profiles and private files. Keep the existing single-mode commands for fleets that need only one type of access.

1. Prepare the [login approvals](#desktop-read-gateway) for the running desktops. Include at least one [chat approval](#assigned-desktop-chat) and one [interactive screen approval](#assigned-linux-desktop) on different accounts. Follow both guides, including the five-minute limits, exact reviewed text, exclusive screen hold and pinned viewer files. A desktop user can type directly into applications. To avoid competing writers, each owner may have only one login and at most one of these two grants, even on different threads.
2. Additional logins can read conversations and search personal OpenViking memory. For optional [installed app reports](#assigned-app-reports), add the reviewed app fields and place `--apps` after the viewer path and any monitoring and chat options. Reports remain sandboxed and independent of chat and screen permissions.
3. Run the following command. Open the printed loopback port in a separate approved browser profile for each login. Check that only the expected profile has **Desktop** and only the approved chat user has **Send once** on the selected thread.

```sh
bun --no-env-file scripts/serve-desktop-fleet.ts --workspace /srv/pilot/novnc /srv/pilot/control.sqlite /srv/pilot/inventory.json /srv/pilot/workspace-approvals.json
```

The gateway validates all grants before reserving screen and turn IDs. Keep both sets of receipt files even after partial startup. A lost screen binding retires that login. Replacing the inventory or approval file withdraws the entire listener. Stop the gateway and confirm exit before releasing any screen hold. For rollback reconcile uncertain sends, keep all reservations and restart a single mode with fresh approvals.

Ship matching control, operator and web sources. No migration, image or production startup change. Run the Stage 7e checks with Bun 1.5.0 and the following tests with Chrome, Playwright and the reviewed images. Confirm the workspace case executed. It uses two SSH endpoints on one Docker host, a held Linux display, a sandboxed report and a simulated chat service. Repeat on separate physical hosts before rollout.

```sh
bun --no-env-file test apps/control/src/nodes/read-gateway.test.ts
TEST_NODE_DOCKER=1 TEST_FLEET_BROWSER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 90000 apps/control/src/nodes/read-gateway-ssh.test.ts
```

## Assigned order gateway

Stage 7f gives an Open Bot application its own private HTTPS order endpoint during desktop sleep. This [controller module](../apps/control/src/workers/order-gateway.ts) accepts one exact synthetic event and its retries. It serves neither dashboard sessions nor management commands. The normal server and Worker [release hold](../images/worker/README.md#limited-rollout-and-release-decision) are unchanged.

1. Follow [assigned order broker](#assigned-order-broker) steps 1–3 through credential rotation, service binding and target selection. Keep one trusted admin and one controller holding the database lease. Close the setup listener and settle its requests. Use the same live database, event hub and deployment service. Only the gateway should reserve and serve this pair.
2. Supply the private HTTPS origin without a trailing slash. Keep the grant files, locks and keys separate. Independently review and provision both returned grants as in step 4 before calling `listen` once.

```ts
const gateway = reserveOrderGateway(
  db, hub, { service, owner, origin },
  { user: owner, consumer, eventId: "event-1", input: { id: "sample", amount: 2 } },
  { intake: intakeTarget, ledger: ledgerTarget },
)
// After both nodes confirm their reviewed digests
const port = gateway.listen({ intake: intakeHash, ledger: ledgerHash }, current)
```

3. Route only `POST /worker-hooks/v1/<owner>/<consumer-plugin>/orders` through the [trusted TLS proxy](../images/worker/README.md#authenticated-order-pilot) to `127.0.0.1` on the returned port. Isolate loopback from untrusted clients. Preserve Host, overwrite `X-Original-URI` and `X-Forwarded-Proto`, and disable request logging. Send the reviewed JSON with `Content-Type: application/json`, `X-Open-Bot-Event-Id: event-1` and the intake credential in `X-Open-Bot-Worker-Secret`. Keep cookies and other authorization headers out.
4. Keep `current()` synchronous and permanently false after withdrawal. The gateway checks authority during delivery and receipt reads and samples it every 250 ms while idle. The first observed loss, exception or grant expiry closes admission permanently. The port stays bound until teardown. A changed body is refused even on retry. A lost response can still mean a committed order.
5. On success, failure or rollback, withdraw approval, remove the proxy route and await `gateway.close()` before shutting down the deployment service or storage. Follow Stage 4c recovery for both reservations even if the listener never started. No migration, production startup or image change.

Run the [gateway exercise](../apps/control/src/nodes/order-gateway.test.ts) on the disposable Stage 4c host with the reviewed `TEST_WORKER_IMAGE`, cached `python:3-alpine`, Nginx and OpenSSL. Repeat the Stage 4c checks. The TLS test uses separate SSH listeners on one Docker host, checks concurrent retries against a single receipt and compares start times for the stopped desktop fixtures. Live multi-host acceptance remains open.

```sh
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes/order-gateway.test.ts
TEST_WORKER_ISOLATION=1 bun --no-env-file test --timeout 60000 scripts/worker-isolation.test.ts
bun run typecheck
```

## Order gateway startup check

The [Stage 7h scheduler](ovhcloud-scaling-plan.md#worker-placement-during-desktop-startup) can place new unpinned Worker calls away from desktop wakes. This exercise deliberately keeps its approved intake and ledger on the shared host. To isolate those calls, approve separate Worker capacity and peers before reserving the gateway. Never redirect an issued grant.

Stage 7g exercises the [private gateway](#assigned-order-gateway) during a separate disposable desktop wake. Run on a trusted Stage 7f host with the [Stage 4e](#assigned-worker-loss) desktop and OpenViking images. Use the same reviewed Worker image ID. Run each exercise separately. No changes to ingress, deployment authority, images or schema are required.

```sh
bun --no-env-file test scripts/gateway-evidence.test.ts scripts/worker-e2e/contracts.test.ts
bun --no-env-file scripts/bench-worker-desktop.ts --gateway-overlap
bun --no-env-file scripts/bench-worker-desktop.ts --assigned-overlap
```

The first startup command provisions one stopped desktop fixture for the order owner before waking the other desktop. After Docker reports the new agent running, it starts all five gateway tests. Both HTTPS cases verify the owner’s placement binding and inspect the same three container IDs and start times. The parent retains the lifecycle keys, verifies all three containers still have their initial created state after the wake and removes the fixture. A cleanup failure fails the exercise while preserving any earlier delivery error. The tests include setup, failure handling, two private Nginx HTTPS exercises and cleanup. They must finish before the initial wake completes. The order owner's desktop stays asleep. The other desktop must finish starting and shared memory must respond. The second startup command checks the two original broker cases separately.

Inspect `offsetMs` for the delay from wake to test launch, `ordersMs` for the whole child run and `startupMs` for the full wake. The gateway report also records each initial request's server time in milliseconds, HTTP status, last stage and deepest dispatch attempted. A depth of zero means no dispatch, one means intake and two means ledger. It does not prove the runner received the call. Each scenario must have one successful two-hop write at `notified` and one successful duplicate at `lookup` with zero dispatches. The tests require the duplicate to wait for the writer, check one receipt and reject its release after approval withdrawal or admin demotion.

On failure, look for the last recorded stage and dispatch depth. A 503 near the ten-second deadline warrants checking node and Docker latency. The status alone cannot establish timeout or rule out a commit. Keep the delivery limit unchanged and follow [order recovery](#assigned-order-broker). Treat partial measurements as failure diagnostics only. The parent reads two private measurement files of at most 1 KiB each from the disposable directory. It discards child logs. Keep credentials, request bodies and receipt values private. This one-host check does not establish a capacity or latency guarantee.

## Cold desktop handoff

Stage 2a adds a durable reservation and an atomic change of placement to the [trusted scheduler API](../packages/db/src/placement.ts). Only the controller can call it. The database records what the operator verified. It cannot unmount a volume, prove physical exclusion or call a cloud provider. Use one active scheduler and independently verified, disposable pilot workloads. Keep the source machine available for recovery until validation succeeds.

### Prepare a move

1. Use an unpinned desktop with exclusive retained volumes and a different ready desktop node in the same region. A local pin, a shared writable project, a host device or an unresolved storage dependency requires separate handling. Never clear a pin to force a move. Verify backups and the exact mapping from volume IDs to home, installed tools and personal memory. The placement contains a sorted set of IDs, so the operator must check the mount roles independently. The first committed move records those roles and every later move must preserve them. Use `personalMemory: null` only for a two-volume group.
2. For a personal index prepare the [live destination check](#live-destination-check) markers before draining the source. Drain work, close routes and holds, flush storage and confirm [sleep](#reversible-sleep-pilot). Prepare a globally fresh generation and the exact current source revision. The registry also accepts an already stopped, acknowledged group for recovery.
3. Call `reserveMove` with the current live ready list. The same transaction records terminal stop intent and charges CPU, memory, disk and volume slots on the destination. The source still holds its entire allocation, quota and volume ownership. A pending move has no routable destination. A competing resume or other reservation cannot take the same resources.

```ts
const plan = {
  source: source.generation,
  node: source.node,
  revision: source.revision,
  owner: source.owner,
  destination: destinationNode,
  generation: freshGeneration,
  home, usrLocal, personalMemory,
}
const { created, move } = db.placement.reserveMove(plan, readyNodes)
```

A new reservation returns `created: true`. On a retry inspect the returned state and reconcile external work before doing anything else. A retry alone never authorizes another copy, mount or start.

### Verify and commit

1. Use the original approved coordinator to complete terminal stop and confirm the source is observed stopped. An inspection, sleep acknowledgement or expired heartbeat cannot replace the terminal stop acknowledgement. Revoke source credentials, remove the old group, verify no source or helper process can write, and confirm detachment of every volume. Preserve the original lifecycle lock. Do not call ordinary `removed` during the move.
2. Outside the transaction, verify the authorized destination, the retained volume identities, contents, mount roles, ownership, permissions, browser profile and installed tools. For a copied personal OpenViking volume, complete the [personal OpenViking transfer check](#personal-openviking-transfer-check) with `verify-memory` before unmounting the transfer paths. For a reattached volume check storage and embedding compatibility independently. If any evidence is uncertain, keep the group offline with the reservation intact. Never substitute an empty volume. The controller supplies the exact approved plan and the independently confirmed volume list only after completing these checks.
3. Call `db.placement.commitMove({ ...plan, sourceRemoved: true, detached, destinationVerified: true }, freshReadyNodes)`. The registry rechecks the source, complete volume set, quota, destination eligibility and capacity. One transaction retires the source and creates a pending destination placement at revision zero. A failed transaction keeps both reservations. A successful replay returns `created: false`.
4. Provision a fresh grant directory, lock and keys for the new generation. Independently review the destination binding and use the new coordinator to start and probe the desktop. Run the [live destination check](#live-destination-check) for personal moves and verify the workspace, tools, browser profile and plugin settings before approving dashboard traffic. No source approval transfers. Keep recovery material offline until verification completes.

### Offline storage copy

Use [the Stage 2b command](../scripts/copy-desktop-storage.ts) between steps 1 and 2 of [Verify and commit](#verify-and-commit) for a cold copy. Skip it when reattaching the same retained volumes. Run it from a trusted checkout on one isolated Linux transfer host with Bun, procfs, GNU `/usr/bin/sync` and a patched `/usr/bin/rsync` with ACL and xattr support. Use a compatible case-sensitive Linux filesystem with nanosecond timestamps and enough space for an uncompressed copy. The operator needs permission to read and preserve all ownership, ACLs and attributes, normally root for mixed UIDs. Keep both trees inaccessible to guests and mount with `nosuid,nodev,noexec`. Never execute copied files on the transfer host.

1. Verify a separate backup and fence all writers. Keep exclusive control of the scheduler, mounts, database path and approval throughout the operation. Prevent cancellation, commit, remounts and other transfers until it finishes. The command checks the reservation repeatedly but cannot enforce physical exclusion. Use the existing control database at a canonical absolute path outside both trees. Never copy the control DB into a desktop.
2. Prepare separate operator-owned `0700` directories with canonical absolute paths and trusted parents. Under `sourceRoot`, mount the frozen source read-only with exactly one directory per logical volume ID. Independently match each device, account and mount role to the approved reservation. Keep browser state and plugin settings in home. Use an empty `targetRoot` on the destination storage. Confirm the actual filesystem before writing. A directory name alone cannot identify a device.
3. Write a private operator-owned JSON file (mode `0400` or `0600`, at most 64 KiB) outside the trees. Include the exact reserved row returned by `reserveMove`. For external or managed team memory use the approved two-volume row with `personalMemory: null` and omit the personal index directory. Never copy a shared index.

For a three-volume personal desktop, follow the [personal OpenViking transfer check](#personal-openviking-transfer-check) below before unmounting. The following two-volume example applies only to external or managed team memory.

```json
{
  "move": {
    "source": "first", "node": "a", "owner": "alice", "revision": 1,
    "generation": "second", "destination": "b", "state": "reserved",
    "home": "profile", "usrLocal": "tools", "personalMemory": null
  },
  "sourceRoot": "/mnt/offline/source",
  "targetRoot": "/mnt/offline/staging"
}
```

```sh
bun --no-env-file scripts/copy-desktop-storage.ts copy /srv/pilot/control.sqlite /run/private/move.json
bun --no-env-file scripts/copy-desktop-storage.ts verify /srv/pilot/control.sqlite /run/private/move.json
```

`copy` creates `targetRoot/<generation>/<volume-id>` for each role, flushes the target filesystem and runs the same comparison as `verify`. It never overwrites a stage. Both commands require the exact reserved move and terminal stop acknowledgement. Each volume needs at least one nonempty regular file. Keep links as links. Remove transient sockets from the source before freezing it. Special files, non-UTF-8 names, nested mounts and hard links outside a volume are unsupported. The comparison uses a checksum dry run with numeric ownership, permissions, timestamps, links, ACLs, rsync-supported extended attributes (including its own user attributes) and detection of extra entries. Hard-link groups must match exactly. Check filesystem-specific metadata outside these guarantees separately. No comparison deletes data.

Success for this two-volume example prints `{"ok":true,"volumes":2}`. Exit 2 reports a generic failure without identifying paths or users. On interruption or failure keep the reservation and source offline. Quarantine any partial stage. Recheck the mounts, authority and backup, then use a fresh empty target and new approval for a new attempt. While still reserved, recheck a completed two-volume stage with `verify`. Require `verify-memory` for a personal index. A match cannot prove detachment, grant permission to start, or validate OpenViking index compatibility. Unmount the transfer paths, recheck exclusion, map the verified directories to their original logical IDs on the destination and complete the remaining checks above. Retain the original offline until the replacement is validated.

Ship the operator tool with the matching DB package and control checkout. Keep migration 0061. No new migration, image, production route or provider operation is involved. For rollback stop using the tool, preserve both trees and follow the recovery process below. Run `TEST_NODE_STORAGE=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes/storage-copy.test.ts` on Linux with the dependencies above, Python 3, mkfifo and user xattrs enabled, plus the handoff suites below. These tests use temporary local directories and synthetic records.

### Personal OpenViking transfer check

Stage 2c checks the embedding configuration before a cold handoff. Use the same exclusive offline procedure and private approval as [Offline storage copy](#offline-storage-copy). For a personal index, add a top-level `embedding` object alongside `move`, `sourceRoot` and `targetRoot`. Obtain the effective dense configuration independently from the approved replacement service. Use the resolved provider, model and dimension only. This example assumes a three-volume move and a 1536-dimensional OpenAI model.

```json
{
  "move": {
    "source": "first", "node": "a", "owner": "alice", "revision": 1,
    "generation": "second", "destination": "b", "state": "reserved",
    "home": "profile", "usrLocal": "tools", "personalMemory": "viking"
  },
  "embedding": { "provider": "openai", "model": "text-embedding-3-small", "dimension": 1536 },
  "sourceRoot": "/mnt/offline/source",
  "targetRoot": "/mnt/offline/staging"
}
```

Never include credentials. Confirm the endpoint, model revision, image and user identity separately. For managed team or external memory keep the two-volume approval without this field. Never stage shared memory under a personal volume ID.

Run `copy` only for a new empty target. For a completed Stage 2b copy, add the independently confirmed settings to the approval and run only `verify-memory`. Keep both trees mounted and offline until that command succeeds or the operator quarantines the stage.

```sh
bun --no-env-file scripts/copy-desktop-storage.ts copy /srv/pilot/control.sqlite /run/private/move.json
bun --no-env-file scripts/copy-desktop-storage.ts verify-memory /srv/pilot/control.sqlite /run/private/move.json
```

With this field, `copy` checks the original before creating a stage and checks the destination before reporting success. Both verification commands repeat the storage comparison. Use `verify-memory` to require the field, including when rechecking an existing Stage 2b copy. Only accept `{"ok":true,"volumes":3,"embedding":"matched"}`. Old approvals without the field still support ordinary byte and metadata checks.

The pilot accepts a regular `vectordb/context/collection_meta.json` up to 64 KiB, an explicit OpenViking embedding tag and one matching vector field. A recorded model identity must match the approved model. Missing, indirect, legacy or conflicting metadata requires independent investigation. Keep the reservation and original offline. Never rebuild, rotate or initialize an index as part of this check.

The check cannot prove index health or recall. After independent detachment and storage verification, follow [Verify and commit](#verify-and-commit). Before opening traffic, query a known personal record using the original scoped identity and verify its content. Keep the account paused on failure. A matching tag alone never releases capacity or authorizes a new writer.

#### Disposable transfer exercise

Run the [storage suite](../apps/control/src/nodes/storage-copy.test.ts) on the prepared Linux host with local Docker, a reviewed immutable OpenViking image ID and support for internal bridge networks. Use a clean test environment. Keep both flags enabled and check that the real OpenViking case executed.

```sh
TEST_NODE_STORAGE=1 TEST_NODE_VIKING=1 TEST_NODE_VIKING_IMAGE="$REVIEWED_VIKING_IMAGE_ID" \
  bun --no-env-file test --timeout 180000 apps/control/src/nodes/storage-copy.test.ts
bun --no-env-file test apps/control/src/{viking-startup,viking-user}.test.ts
bun run typecheck
```

The exercise uses two successive OpenViking servers on one Docker host with temporary directories and a deterministic local model fixture. It creates a synthetic personal record, searches and reads it, stops and removes the source container, copies and verifies the index, then repeats the search and read against the copy without bootstrapping the account again. Both servers must reject an unrelated key. No production credentials, external model calls or provider infrastructure are needed. This covers storage and retrieval with the tested image. Real model quality, cloud attachment and multi-host failover require separate checks.

Ship the CLI with the matching control helpers and DB package. Keep migration 0061. No startup, image, provider or production routing change. On rollback preserve the offline trees and pause handoffs until equivalent independent verification is available. The older CLI refuses the extended approval.

### Live destination check

Stage 2d adds [a one-shot command](../scripts/verify-desktop-handoff.ts) for a committed three-volume move in personal mode. Use a trusted checkout and keep dashboard access closed. The command only inspects an already running assignment and reads two fixed markers. It cannot wake a desktop, change placement, publish a route or repair a missing index. A live search may use the configured embedding provider and update OpenViking's own access statistics.

1. Before draining the source, prepare two independent, nonsecret random markers with the owner's consent. Put a fresh lowercase UUID v4 in `/home/agent/workspace/exports/desktop-handoff.txt` as a regular file. Save a single line consisting of `Open Bot handoff ` followed by a different lowercase UUID v4 as a personal memory at `viking://user/agent/memories/preferences/desktop-handoff.md`. Use unused paths and no trailing newline. Wait for indexing and confirm that searching for `Open Bot handoff` within `viking://user/agent/memories/` returns the exact URI and full line as the abstract in the first six results. Never replace existing user content.
2. Independently record the lowercase SHA-256 hex digests of the exact file bytes and UTF-8 abstract before the move. Keep this evidence outside the desktop. The destination receives only the fixed export name and search query. The check never sends the expected values or hashes to it.
3. Complete the offline checks and commit, then start the replacement using fresh grants. Supply a private [fleet inventory](#desktop-fleet-preflight) for exactly one destination with the lifecycle key and distinct `files`, `memory`, `chat` and `screen` keys. Independently check the SSH host pin and binding. Keep the account enabled, in personal mode with a configured memory provider. No dashboard session or public listener is required.
4. Create a separate operator-owned approval file with mode `0400` or `0600`. Use the exact committed row and the destination binding, current destination revision and expiry in Unix milliseconds within the next 15 minutes. The nested revision belongs to the source. Replace all placeholders and the expired timestamp below.

```json
{
  "move": {
    "source": "first", "node": "a", "owner": "alice", "revision": 1,
    "generation": "second", "destination": "b", "state": "committed",
    "home": "profile", "usrLocal": "tools", "personalMemory": "viking"
  },
  "digest": "REVIEWED_DESTINATION_BINDING",
  "revision": 0,
  "expiresAt": 0,
  "workspaceSha256": "SOURCE_FILE_DIGEST",
  "memorySha256": "SOURCE_ABSTRACT_DIGEST"
}
```

```sh
bun --no-env-file scripts/verify-desktop-handoff.ts /srv/pilot/control.sqlite /run/private/fleet.json /run/private/handoff.json
```

Only exit zero with `{"ok":true}` confirms the probes passed. Exit 2 reports a generic failure. Keep traffic closed on failure, check the grants, account, provider and mounts, and retain the original offline. An expired or withdrawn approval requires fresh review. Never use a previous result as authority to route traffic. Independently verify storage exclusion, tools, browser profile and plugin settings before releasing the old machine. Remove disposable markers through the normal authorized interfaces after validation.

Ship the CLI with matching control and DB code. No migration, image rebuild or production startup change. On rollback withdraw the approval and keep traffic closed until equivalent verification is complete. Run the [disposable OpenViking exercise](#disposable-transfer-exercise) for the real search response and the SSH handoff suites below for the live route checks. The latter use service doubles with real SSH and Docker volumes on one host.

### Chat history across a desktop move

Stage 7w extends the [live destination check](#live-destination-check) with an optional comparison of one conversation. Get the owner's consent. Use a trusted controller and a disposable, nonsecret personal thread. Close other writers and keep them stopped from capture through verification. The checks sample status and cannot exclude a concurrent write.

1. While the three-volume source is still running, prepare a private [fleet inventory](#desktop-fleet-preflight) with exactly one source grant and separate pinned lifecycle, chat, screen and memory keys. Capture uses only the chat key. Follow the file ownership and permission rules above. Choose an idle, top-level conversation visible in the session list, with visible user text and a completed assistant text reply to that message. The last response must have a matching parent ID, a stop reason of `stop`, a completion timestamp and no error or summary flag. Synthetic and ignored text do not count. Exclude sandbox, council, worker and cron sessions and resolve pending messages, agent questions and deletions through normal operations. Use the source binding, current running revision, exact thread and an expiry within 15 minutes in a separate approval file. Replace the example values.

```json
{
  "digest": "REVIEWED_SOURCE_BINDING",
  "revision": 0,
  "expiresAt": 0,
  "thread": "ses_demo"
}
```

```sh
bun --no-env-file scripts/verify-desktop-handoff.ts --capture-chat /srv/pilot/control.sqlite /run/private/source.json /run/private/source-chat.json
```

2. Keep the returned `chatSha256` private and outside both desktops. Only the controller sees the transcript for comparison. It hashes the parsed message array in order, including message metadata and parts, together with the owner, source generation and thread. Changing field order may require manual investigation. The existing 16 MiB history response limit applies. Capture sends no prompt and grants no traffic access.
3. Complete the offline transfer, commit and start the replacement as above. Add the same `thread` and the captured `chatSha256` to the full destination approval alongside the file and memory digests. The two chat fields and the flag are required together. Keep the source offline.

```sh
bun --no-env-file scripts/verify-desktop-handoff.ts --with-chat /srv/pilot/control.sqlite /run/private/fleet.json /run/private/handoff.json
```

Require exit zero and `{"ok":true,"chat":true}` for this exercise. A mismatch or an unavailable check returns the same generic failure as the original command. Keep traffic closed and investigate using the retained source evidence. Never substitute a fresh hash from the replacement. The check covers only the selected history returned by the service. It cannot establish completeness of other conversations or on-disk data.

Ship the CLI and matching control sources together. No migration, image or normal startup change. On rollback withdraw the approvals and keep traffic closed until equivalent checks pass. Run the [personal desktop transfer exercise](#personal-desktop-transfer-exercise), `bun --no-env-file test apps/control/src/nodes/{handoff,history,memory}.test.ts`, `TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" bun --no-env-file test --timeout 120000 apps/control/src/nodes/handoff-ssh.test.ts` and `bun run typecheck`. The SSH exercise changes transcript data on the replacement volume and checks for refusal. Both endpoints use service doubles on one Docker host. Repeat with the real chat service on independent hosts before acceptance.

### OpenCode transfer exercise

Stage 7x runs the [chat history check](#chat-history-across-a-desktop-move) against OpenCode itself. Use a disposable Linux Docker host with the [SSH handoff](#interrupted-source-stop) prerequisites, Bun 1.5.0 and the reviewed desktop agent image pinned by local `sha256:…` ID. The image must contain Python 3 and OpenCode with the OpenAI-compatible provider available offline. Run both variants separately. Confirm the second run names real OpenCode and neither run skips the test.

```sh
TEST_NODE_DOCKER=1 TEST_NODE_OPENCODE=0 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" \
  bun --no-env-file test --timeout 120000 apps/control/src/nodes/handoff-ssh.test.ts
TEST_NODE_DOCKER=1 TEST_NODE_OPENCODE=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" \
  bun --no-env-file test --timeout 240000 apps/control/src/nodes/handoff-ssh.test.ts
```

The second run starts a fresh OpenCode server as the agent on each side of the move. A temporary loopback model answers synthetic prompts within the network-disabled container. Keep real credentials, existing volumes and external providers out of this test.

1. The source creates a conversation and completes one exchange. The verifier reads it through the assigned SSH route and records its fingerprint.
2. The exercise interrupts the source stop, restarts the controller and verifies exclusive volume use before committing the move. The replacement reads the same home volume. The combined check must accept the original chat, workspace and memory evidence before another message is sent.
3. The fixture sends a follow-up directly to the replacement daemon on the same thread. The model returns the expected unique reply only when the previous user text and assistant reply arrive in order with the new prompt. The test checks the stored history and rejects the stale fingerprint.

The two SSH endpoints share one Docker host. Memory uses a service double here. Run the [separate storage exercise](#personal-desktop-transfer-exercise) for a cold copy and real OpenViking. This test grants no traffic or release authority. Repeat on independent machines with the intended workloads before acceptance. No migration, production startup change or image rebuild.

### Personal desktop transfer exercise

Stage 2e adds a disposable [three-volume test](../apps/control/src/nodes/storage-copy.test.ts). Use the [storage test host](#disposable-transfer-exercise) and reviewed local image IDs in `sha256:…` form. Run as a non-root user with Docker access. The desktop image needs Python 3, Google Chrome, the plugin configuration helper and the Chromium sync script. The temporary filesystem must support executable files, rsync metadata and private directories. Check that the full personal move and OpenViking cases both run with zero skips.

```sh
TEST_NODE_STORAGE=1 TEST_NODE_VIKING=1 TEST_NODE_PROFILE=1 \
  TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" \
  TEST_NODE_VIKING_IMAGE="$REVIEWED_VIKING_IMAGE_ID" \
  bun --no-env-file test --timeout 240000 apps/control/src/nodes/storage-copy.test.ts
```

The source writes a workspace export, installs an executable in `/usr/local/bin`, applies a synthetic plugin setting and saves a persistent cookie and local storage in headless Chrome. Chrome runs without its sandbox only in the isolated test container with external networking disabled. It visits a fixed loopback origin. The source syncs the canonical profile and removes its thread directory to match a purged screen session. It returns five distinct digests. The [OpenViking exercise](#disposable-transfer-exercise) seeds a personal record in the same generation. After both source containers are removed, the test reserves the move in a temporary registry, copies the three trees, repeats `verify-memory` and commits the simulated handoff.

Fresh containers must retrieve the scoped memory and reproduce the five digests without receiving the original desktop markers. The desktop check executes the tool, checks plugin file mode 0600 and opens a fresh Chrome thread through the image's profile sync script. Relaxing the plugin file permissions, removing the tool's execute bit and clearing browser state on the disposable destination must each fail with the expected category.

This is a single-host test of retained storage with simulated placement observations. It does not start the full desktop stack, exercise the vault or prove physical detachment, recovery from node loss or cross-host access control. Keep the [live destination check](#live-destination-check) and independent operator checks for actual moves. Never use customer profiles for this exercise. Tests and docs only. No startup, image, migration or deployment change. On rollback keep the previous handoff checks in place.

### Interrupted source stop

Stage 2f adds a targeted retry to the [pilot coordinator](../apps/control/src/nodes/coordinator.ts). Use it when the source disconnects during a reserved move or the terminal stop reply is lost. It leaves unrelated desktop intents alone. Keep traffic closed and retain both capacity reservations and the original storage. Loss of SSH alone says nothing about running writers.

1. If sleep was unconfirmed and there is no reservation, reconnect to the original node, check its grant and retry Sleep at the current revision. Require confirmed sleep before reserving a new move.
2. For a reserved move, check the original host identity, generation, lifecycle lock and operator grant. After a controller restart rebuild the fleet with that same independently reviewed source binding. Compare the complete pending move with the approved plan, including the source revision and volume roles. With exclusive control of the scheduler, retry just that source.

```ts
await fleet.coordinator.retryMoveStop({ ...plan, state: "reserved" })
```

3. The call resolves only after a terminal stop acknowledgement and a recheck of the source and reservation. Concurrent calls share a stop. The coordinator checks grant approval before dispatch and again before recording lifecycle replies. A timeout, revocation or mismatched move requires fresh inspection. A stop already sent can still take effect. Cancellation leaves terminal intent in place and an authorized stop acknowledgement can still be recorded for that source.
4. Check the current move again. For an unchanged reservation with confirmed stop, continue [Verify and commit](#verify-and-commit) with credential withdrawal, removal and independent detachment checks. A successful retry grants no authority to copy, attach, commit or start the replacement. If the group was already removed, preserve existing stop evidence and verify detachment independently. Never reconstruct a deleted grant or lifecycle lock to obtain an acknowledgement. If the original host cannot be verified, keep the move on hold.

The SSH test interrupts the listener before sleep and after reservation, reopens the control database and simulates a lost stop reply. It checks Docker attachments including stopped containers, refusal of a later wake on the retired source and denial of another account's access. It uses a single Docker daemon and service fixtures. Physical host failure and independent cloud storage fencing still require separate validation.

Run the coordinator and supervisor tests and both SSH variants below. Ship the pilot control package with the matching DB package. No new migration, image, production listener or automatic failover. On rollback pause moves, drain pending commands, preserve locks and reservations and use the original manual source stop procedure with fresh approval.

### Recovery, tests and rollback

After a restart use `db.placement.pendingMoves()` to find reserved moves. If the commit reply was lost, use `db.placement.moveByGeneration(plan.generation)` to check its durable state and mount roles. Check actual mounts, running groups, identity and stop evidence again. If the destination is offline, draining or unverifiable, keep the hold. To abandon a reservation, independently confirm all destination work has ceased and no mount or container can use the volumes there. Then call `db.placement.cancelMove({ ...plan, destinationUnused: true })`. This releases only the destination capacity. It leaves source stop intent and volume ownership in place. A cancelled generation stays consumed. Retry with a new generation after confirming the original stop. A committed move requires a separate recovery operation.

Ship the DB package, migration 0061 and control together after backing up the control database. Stop older schedulers first. Before downgrade resolve all pending moves and reconcile storage and active grants. Older code cannot account for destination holds or cancelled generations. Keep placement writers disabled on older versions and never reuse a consumed generation. Keep the schema, tombstones and locks on rollback. No image, public route, normal startup or provider change is required.

Run the [host prerequisites](#run-the-verification) and these checks. The [handoff test](../apps/control/src/nodes/handoff-ssh.test.ts) moves three disposable Docker volumes between two successive SSH-supervised groups on one daemon. It checks marker files and metadata at test mount paths. It does not boot a real browser or OpenViking index, transfer cloud volumes or establish physical host isolation.

```sh
bun --no-env-file test --timeout 60000 packages/db/src
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 120000 apps/control/src/nodes
TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 120000 apps/control/src/nodes/{ssh,handoff-ssh}.test.ts
bun run typecheck
```

## Team project placement

Stage 3a reserves Team desktops with existing node-local project volumes in the [trusted control API](../apps/control/src/team-desktop-placement.ts). It runs inside control SQLite, with no new public route. The personal SSH supervisor rejects these reservations. Keep normal startup on local Docker. Use the [separate Team supervisor](#team-desktop-supervision) only for disposable exercises.

1. Back up control, apply migration 0062 and use one scheduler. Register nodes and quotas as in the [scaling plan](ovhcloud-scaling-plan.md#implementation-status). Budget retained project disk space before declaring allocatable disk. The registry reserves the `ob-proj-` prefix for project volumes even when unmounted. Check for older private IDs using this prefix before upgrading. Existing reservations remain visible for recovery. Each active shared project uses one volume slot on its host, even with several readers and writers. Each desktop still needs separate home and tools slots, plus a personal memory slot when shared OpenViking is off.
2. Inventory each retained project by stable project ID, verified Docker volume name and sole node. Verify the private storage roles on that same node. Never infer a location from a project name, create an empty substitute or share a control, plugin, pack or OpenViking database through a project. Include every project connected through enabled members, even offline users, viewers, Team Pack grants and archived projects. An instance admin can connect all the projects. A company project can connect every user.
3. Review the full mount list and read-only bits against current Team permissions. Supply fresh generations for the desktops being requested together. Use the actual memory mode. For managed or external shared memory set `personalMemory` to `null` and verify the separate service independently. Keep credentials and provider settings out of placement.

```ts
const reservations = reserveTeamDesktops(db, [{
  owner: "alice", generation: "wake-alice-1", region: "east", diskMiB: 2048,
  storage: {
    home: "home-alice", usrLocal: "tools-alice",
    memoryMode: "personal", personalMemory: "memory-alice",
    projects: [{ projectId: "p1", volume: "ob-proj-design", readOnly: false }],
  },
}], [{ projectId: "p1", volume: "ob-proj-design", node: "east-a" }], readyNodes)
```

The call checks live access, desktop limits, host eligibility, capacity and quota inside one immediate transaction. Only requested owners consume desktop capacity. The first error rolls back all new reservations. A replay checks the current grants and returns `created: false` for matching retained rows. Replay cannot establish readiness. No result authorizes a mount, wake or data transfer.

- For `capacity` check the pinned host, readiness, drain state and resources. For `quota` check the instance and account limits.
- For `invalid`, `conflict` or `stale` check the approval, current permissions, memory mode, identities and existing assignments. Do not split connected projects across machines. If a membership or storage role changes, isolate affected desktops, independently verify removal and detachment, then use fresh generations. Stopped assignments retain their claims until confirmed removal.

Ship DB and control together. On rollback freeze placement, drain or retire all Team assignments under the new controller and keep the column and retained volumes. Older controllers cannot account for shared mounts. No image change. Run these checks separately in addition to the SSH suite above.

```sh
bun --no-env-file test --timeout 60000 packages/db/src
bun --no-env-file test apps/control/src/team-desktop-placement.test.ts
bun --no-env-file test --timeout 60000 apps/control/src/shared-projects.test.ts
bun --no-env-file test --timeout 60000 apps/control/src/team-packs.test.ts
bun --no-env-file test apps/control/src/team.test.ts
bun run typecheck
```

## Team desktop supervision

Stage 3b tests access to a project on one node with a [dedicated forced command](../apps/control/src/nodes/supervise-team.ts). Use disposable files, one controller, a trusted Linux node with an exclusive Docker administrator and synchronized clocks. Keep real accounts, secrets, public routes and regular desktop startup outside this exercise. The test runs idle containers with the storage roles of a desktop. It does not start a desktop UI. Stage 3c adds a separate [shared memory exercise](#team-project-notes).

1. Follow Stage 3a. Use only a newly created reservation. Budget one additional temporary volume per group outside the registry for X11. The registry rejects new private claims using `ob-team-x11-`. Check older claims and retained storage before provisioning. Require an absent name before creation and verify a fresh random label and empty contents afterwards. Pre-create all named volumes with the local driver and no driver options. Verify ownership, the absence of symlinks in mount paths and the existing project contents independently. Never let Docker substitute an empty volume.
2. Create fresh containers from trusted pinned images with `--network=none --read-only --cap-drop=ALL --restart=no`. Use no devices, host namespaces, credentials or extra mounts. Inspect the images, commands, resource limits and isolation settings independently. Keep every container in the created state and exclude concurrent Docker changes throughout the exercise. Use `--mount type=volume,volume-nocopy,src=NAME,dst=PATH` for each row below, adding `,readonly` for each read-only project. The node checks full container IDs, declared and effective mounts, driver options and private attachments including stopped containers.

| Container | Volume | Path |
| --- | --- | --- |
| Agent | Home and tools, respectively | `/home/agent` and `/usr/local` |
| Agent | Each approved project | `/home/agent/workspace/shared/<slug>` |
| Agent and screen | Fresh [displayVolume](../apps/control/src/nodes/team-grant.ts) for the generation | `/tmp/.X11-unix` |
| Personal memory only | Personal memory | `/data` |

3. Build a [TeamGrant](../apps/control/src/nodes/team-grant.ts) with the original pending `assignment`, full `agent`, `screen` and `memory` container IDs and `expiresAt` in Unix milliseconds at most 120 seconds ahead. For managed or external memory set `memory` to null and omit the memory container. Independently approve the result of `teamDigest(grant)` on both sides. Preserve JSON key order. In a new private node directory owned by the SSH user, write `JSON.stringify(grant)` to `team.json` (at most 64 KiB) and the 64 hex digest bytes without a newline to `team.lock`. Use mode 0600 for both. Never replace, reset or reuse a lock.
4. Pin the node host key and use a separate SSH key for this group. Use the following authorized key prefix with the absolute Bun, checkout and grant directory paths. Keep the personal supervisor and service keys separate.

```text
restrict,command="/opt/bun/bin/bun --no-env-file /opt/open-bot/apps/control/src/nodes/supervise-team.ts /srv/open-bot/team/alice-1"
```

5. Await [runTeamDesktop](../apps/control/src/nodes/team-session.ts) with `(db, grant, { peer, digest, inventory }, signal)`. Bind the SSH peer to the approved node. Supply a callback returning current verified project host pins or null on withdrawal. The controller checks the placement, account, limits, memory mode and current project access before each start and at each renewal. It records running only after the entire group reports running. Abort the signal to finish early.

The node consumes its grant before launch. It checks running members between renewals with a 500 ms pause and allows up to three seconds for a reply. Revocation takes effect on recheck. Docker calls and shutdown add latency. Loss of SSH, an expired or changed grant, partial startup or a failed renewal triggers an attempt to stop every attempted member in reverse order. Control records stopped only on a matching stop receipt and successful exit. The returned `wasRunning` reports whether the group reached running.

On timeout, controller or host failure, a killed supervisor or missing receipt, isolate the node and independently verify every container and volume before reconciliation. A failed or delayed Docker command can leave a running container. Retain all claims, even after confirmed stop, until verified removal and detachment. Never retry a consumed grant. To roll back, withdraw approval, verify shutdown, revoke the key and retire disposable fixtures. Ship the DB package, pilot controller and forced command together. Keep migration 0062. No new migration or image change.

Run the Stage 3a checks plus the following on a disposable Docker host with the SSH prerequisites above and a cached `python:3-alpine` image. The test resolves its local image ID before creating containers.

```sh
bun --no-env-file test apps/control/src/nodes/team-grant.test.ts
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 120000 apps/control/src/nodes/team-ssh.test.ts
```

## Team project notes

Stage 3c lets a trusted controller create and read shared OpenViking project notes during a [supervised Team session](#team-desktop-supervision). The two desktop groups stay offline. Only control reaches the [existing gateway](../apps/control/src/viking-gateway.ts). No session identifier, root key or memory service address goes to a node. There is no new HTTP route or desktop tool.

Use a disposable Team database, projects and OpenViking service. Configure shared memory before reservation. Omit the personal memory container and volume. Independently verify the upstream account data and origin, trusted authentication, network isolation and current service identity. Use HTTPS outside a private test network. The pilot supports a bare origin and the existing trusted auth mode only. Keep personal and API key deployments outside this path.

Pass the following optional [memory approval](../apps/control/src/nodes/team-memory.ts) alongside the Stage 3b peer, digest and inventory. Use the hash of the owner's authenticated dashboard session. Keep the callback and returned methods private to that owner and generation.

```ts
const memory = {
  sessionTokenHash,
  upstream: () => approvedService.current(),
  ready: (notes: TeamNotes) => registerForThisSession(notes),
}
await runTeamDesktop(db, grant, { peer, digest, inventory, memory }, signal)
```

- Supply a synchronous `upstream()` returning the independently verified `SharedVikingUpstream` or null on withdrawal. Pin it before launch. For managed deployments keep the resolved endpoint current and verify the managed key. For external deployments the origin, key and auth mode must also match Team settings. Never accept an endpoint or credential from the caller.
- The controller calls `ready` once after the group reaches running. A thrown error or rejected registration promise withdraws the handle and requests a normal group stop without blocking renewals. Use `notes.create(projectId, name, text)` for a new note and `notes.read(projectId, name)` to read it. Use a stable project ID and a 1–63 character lowercase ASCII name starting with a letter or digit. Subsequent characters can include underscores and hyphens. Names map to `ob-team-note-<name>.md` under the project's resource root. The limit is 8 KiB of UTF-8 per note. Viewers can read. Creation requires a writable mount and live edit access. The handle exposes no delete, update, search or arbitrary URI operation. The [Team dashboard](#team-note-discovery) can separately enable discovery.
- Recheck the dashboard session, latest group renewal, placement, project access and approved service before each gateway request and before returning data. A missed renewal closes access after three seconds. The operation deadline is 15 seconds. A denied or lost reply can follow a successful upstream write. Reconcile that exact note before retrying. Revocation cannot recall bytes already delivered or undo an accepted write.

Run the Stage 3b checks and the following separately. Use an independently reviewed local OpenViking image ID in `TEST_NODE_VIKING_IMAGE`. The opt-in test starts one real server on an internal Docker network with local model fixtures and disposable data. It exercises the external trusted configuration with two supervised groups, viewer restrictions and revocation. Managed configuration changes are tested with a loopback service. Physical multi-host access and the desktop UI remain unverified.

```sh
bun --no-env-file test apps/control/src/nodes/team-memory.test.ts
bun --no-env-file test apps/control/src/viking-gateway.test.ts
bun --no-env-file test apps/control/src/team-viking-server.test.ts
TEST_NODE_DOCKER=1 TEST_NODE_VIKING=1 TEST_NODE_VIKING_IMAGE="$TEST_NODE_VIKING_IMAGE" \
  bun --no-env-file test --timeout 180000 apps/control/src/nodes/team-ssh.test.ts
bun run typecheck
```

Ship pilot control only. On rollback, withdraw the memory approval, abort the session, discard note handles, verify group shutdown and reconcile in-flight writes. Preserve the existing service data and migration 0062. No migration, image change or production startup change.

## Team project dashboard

Stage 7l adds an opt-in OpenViking notes dashboard for the [supervised Team exercise](#team-desktop-supervision). All members use one private loopback listener on the trusted controller. Team storage and leases stay separate from the personal fleet commands. Only projects mounted on that member’s group appear. Viewers can read by note name. Editors can also create a new note. Content is plain text. Chat, personal memory, remote screen, file browsing and plugin routes stay closed on this listener.

1. Follow [Team project notes](#team-project-notes) for trusted service approval, project access and the per-login `ready` callbacks. Use disposable accounts, a single controller and a separate trusted browser profile for each approved login as in the [assigned dashboard](#assigned-desktop-dashboard). Never publish the loopback port or forward credentials to a node. Keep all controller inputs and callbacks private. Use one handle per owner, up to 32, with one pinned OpenViking service and database. For file-backed controllers use the canonical absolute database path, free of hard links and standby holds. In-memory databases are for disposable tests. Only pass the actual live handles received by the operator. Do not reconstruct them from browser input.
2. Once all groups have reached running, start the listener from the controller as shown below. Continue renewing each group. Open the returned loopback origin in the prepared profiles while their original leases remain active. The listener never extends those leases or allocates desktops.

```ts
import { serveTeamDashboard } from "./scripts/serve-desktop-fleet"

const dashboard = await serveTeamDashboard([editorNotes, viewerNotes], operator.signal)
const origin = `http://127.0.0.1:${dashboard.port}`
```

3. Select the project by slug. Enter a note name using the Stage 3c rules. Choose **Read note** or, for a new note on a writable project, enter up to 8 KiB and choose **Create note**. One operation per login can run at a time. The listener reserves up to 256 distinct project and name pairs before creation, including attempts with lost replies. Search requires [explicit approval](#team-note-discovery). No update, delete, automatic retry or arbitrary URI is available. A failed reply may follow a successful write. Check the exact project and name with the operator before considering another creation. Reservations last only for this listener. Never restart to retry an uncertain write.
4. Withdrawing a login, service, mount or lease withdraws the affected dashboard access. The page conceals content in the background and rechecks on return. Revocation cannot recall downloaded data. Close the browser profiles, await `dashboard.close()` and follow the existing group shutdown and storage checks. The listener also closes on operator cancellation or once every login has failed a request-time check or its supervised group has ended. A hidden tab rechecks on return. Roll back by omitting the dashboard and using fresh supervised grants. Keep migration 0062 and existing data. Ship matching DB, control, web and operator sources together. No new migration, image or production startup change.

Run the Stage 3c checks, `bun --no-env-file test apps/control/src/nodes/{team-memory,read-gateway}.test.ts` and workspace type checks. Repeat the pinned Team SSH exercise with `TEST_FLEET_BROWSER=1`, Chrome and `playwright-core` available to Node. The [browser verification](../scripts/verify-team-fleet.cjs) checks two profiles, same-name notes across two projects, lost replies, denied viewer writes and membership withdrawal. It uses a real OpenViking server with local model fixtures and two supervised groups on one Docker host. Separate physical hosts, live models and production access remain unverified.

## Team note discovery

Stage 7n adds browsing and semantic search to the [Team project dashboard](#team-project-dashboard). With the operator’s approval, set `discoverNotes: true` in a member’s [memory approval](#team-project-notes) before starting their supervised group. This enables discovery for every mounted project on that login, including read-only mounts. Existing approvals keep exact-name access only. Confirm that the project service and its embedding provider may process the search text. Keep credentials out of note names and searches.

1. Select a project. Choose **Browse notes** with an empty search box or enter a query and choose **Search**. Use one line up to 256 UTF-8 bytes. Search text goes to the approved OpenViking service through control. The browser cannot select a service, account, URI or model.
2. Select a result to read it under the current login, lease and project permissions. A result never grants write access. The dashboard keeps the exact-name field and draft separate from the selected result. Changing projects clears results, the open note and the draft.
3. Browsing requests up to 100 root entries. Search requests up to 32 matches from the project resource index. Control returns up to 32 distinct names matching the note format. Browse results are alphabetical and search results retain service order. Other files, directories, abstracts and personal memory stay out of the response. Large responses over 64 KiB fail closed. Results can be incomplete while indexing or when unrelated entries fill the limit. Use **Read note** with the exact name if needed.

Keep the Stage 7l deployment and shutdown procedures. To withdraw discovery stop the affected session and issue a fresh approval without the option. Ship matching web and control sources. No migration, image refresh or production startup change. Repeat the Stage 7l tests, including the pinned OpenViking and Chrome run. The two profiles check browsing, search, project changes and membership withdrawal with a local model fixture on one host. Live search quality and separate VM validation remain open.

## Team project files

Stage 7p lets an approved [Team dashboard](#team-project-dashboard) member read reviewed text files directly from a shared project mounted on that member’s assigned desktop. This uses the same short supervised session and dashboard login as project notes. OpenViking stays separate. A read never uploads, indexes or changes the file.

1. Follow the [Team supervision](#team-desktop-supervision) and [project notes](#team-project-notes) instructions. Use shared managed or external memory. Keep the agent offline. Pin a trusted Linux agent image with `/usr/bin/python3`, procfs and read access for UID 1000. Verify every mount path, project membership and file independently. Use only disposable content reviewed for secrets.
2. Before computing the Team grant digest, add `projectFiles` to the individual [TeamGrant](../apps/control/src/nodes/team-grant.ts). Omit it to keep files disabled. Include 1–32 unique project and name pairs. Each project must already be mounted. Use regular single-link files at the project root, 1–8192 bytes of UTF-8 text. Use a 1–63 character ASCII base name beginning with a letter or digit, followed by letters, digits, underscores or hyphens and the extension `.md` or `.txt`. Supply the lowercase SHA-256 of the exact bytes, including any final newline.

```json
{
  "projectFiles": [
    {"projectId": "design", "name": "README.md", "sha256": "REPLACE_WITH_64_HEX_DIGITS"}
  ]
}
```

3. Review the revised digest on both sides. Keep the same restricted key and forced command. Grants with files use `ob-team-files-v1`. At each renewal control can request one approved index. The node checks the project mount boundary through Linux procfs, reads through the pinned agent with a 1.5 second Docker limit and returns only matching bytes at the next renewal. Control rechecks the digest, text format, live lease, membership and login. A missed three-second renewal withdraws access and cancels pending reads. A late peer has one further three-second interval to send its challenge for a clean stop. Without a stop receipt, retain the reservation and verify shutdown independently. Keep the original 120-second expiry.
4. Choose the project and a name under **Shared files**. Markdown displays as plain text. A missing, linked or changed file gives an error. Review the new contents and issue a fresh grant before displaying a changed document. Withdrawing access cannot recall a copy already read. To roll back, stop the listener and the supervised groups, verify shutdown and issue fresh grants without files. Keep all reservations and consumed locks.

Ship the node forced command, control, web and operator sources together. No migration, image rebuild or ordinary startup change. Run the Stage 7l checks, the following tests and workspace type checks. Set both reviewed full local image IDs, install Chrome and make Playwright available to Node for the two-profile trial. The exercise uses idle agents, real project volumes and a local OpenViking fixture. Team chat and interactive Team screens remain outside this trial.

```sh
bun --no-env-file test apps/control/src/nodes/{team-files,team-grant,team-memory}.test.ts
TEST_NODE_DOCKER=1 TEST_NODE_VIKING=1 TEST_FLEET_BROWSER=1 \
  TEST_NODE_AGENT_IMAGE="${REVIEWED_AGENT_IMAGE_ID:?Set a pinned agent image}" TEST_NODE_VIKING_IMAGE="${REVIEWED_VIKING_IMAGE_ID:?Set a pinned OpenViking image}" \
  bun --no-env-file test --timeout 180000 apps/control/src/nodes/team-ssh.test.ts
```

## Sandbox lifecycle

For a monitored fleet, [Stage 5n](ovhcloud-scaling-plan.md#scheduled-service-grants) can reserve the sandbox with the same login, plan and quota checks. The node grant and launch review below still apply.

Stage 3e exercises [sandbox placement](../apps/control/src/nodes/sandbox-session.ts) on a trusted Linux node with a dedicated Docker administrator. Use one controller, synchronized clocks, a disposable database and synthetic data. Keep normal control and the local sandbox scheduler off this database. The pilot starts the real OpenCode daemon with networking disabled. It has no prompt route, model access, MCP secrets or personal desktop fallback. Stage 3f adds a separate [restricted completion](#restricted-sandbox-completion).

1. Register sandbox capacity and set a separate sandbox quota. Pass only healthy, approved node IDs to `reserveNodeSandbox` with a current owner session, a region, a positive disk budget, a reviewed local sandbox image ID and the built-in `locked` or `code` profile. Control counts active local and assigned sandboxes against the instance and user caps. Each reservation charges the profile CPU and memory plus one scratch slot. Disk is a reservation only. Limit and monitor storage separately on the host.
2. Set an absolute expiry more than five seconds and at most 120 seconds away. Control requests shutdown five seconds early. Idle time runs from the first healthy response for 1–60 seconds. Optionally supply one operator-reviewed UTF-8 snapshot of up to 8192 bytes from a permitted copy-in path. Neither side opens that path. Review the bytes independently for secrets. The grant binds the content digest. Only the initial approved reply carries the bytes, always to `/workspace/input.txt`.
3. In a fresh private directory owned by the node account, write the exact serialized grant to `sandbox.json` and its `sandboxDigest` to `sandbox.lock` without a newline. Use mode 0600 for both. Never reset a lock. Provision a dedicated key restricted to the [sandbox supervisor](../apps/control/src/nodes/supervise-sandbox.ts) and pin the host key. For example, use this authorized key prefix with absolute paths.

```text
restrict,command="/opt/bun/bin/bun --no-env-file /opt/open-bot/apps/control/src/nodes/supervise-sandbox.ts /srv/open-bot/sandbox/run-1"
```

4. Call `runNodeSandbox` with the grant, owner login, pinned peer, approved digest, same snapshot, a live approval callback for that exact node and grant, and an abort signal. Control consumes the pending placement before connecting. Both ends recheck authority at each renewal. The node uses a fresh anonymous volume, tmpfs home and a random daemon password confined to the node. Readiness requires an authenticated loopback health response. No broker credential is issued.
5. Stop by withdrawing approval or aborting. The supervisor attempts removal on stop, lost renewal, disconnect and expiry. Timeouts and host failure can delay or prevent cleanup. Control releases the slot only after a matching stop receipt, EOF and successful SSH exit. On uncertainty retain the reservation, withdraw keys, fence the node and inspect containers by `open-bot-sandbox-lease=<generation>`. Verify the container and its anonymous workspace are gone before manually reconciling placement. If a volume cannot be identified, quarantine the disposable host. Never retry a consumed grant.

Run the following on a disposable host with Bun 1.5.0, SSH, Docker and a reviewed sandbox image. The local benchmark needs the desktop image and removes containers carrying the sandbox role. Keep other sandboxes off this host. The tests cover input validation, quota rollback, real daemon readiness, idle expiry, revocation, disconnect, lost create and cleanup replies, and replay. Repeat the Team SSH checks above for the shared lease protocol.

```sh
export TEST_NODE_SANDBOX_IMAGE="${REVIEWED_SANDBOX_IMAGE_ID:?supply the reviewed sha256 image ID}"
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 120000 apps/control/src/nodes/sandbox-*.test.ts
bun --no-env-file test apps/control/src/sandbox.test.ts
bun --no-env-file test apps/control/src/llm-sandbox.test.ts
SANDBOX_IMAGE="$TEST_NODE_SANDBOX_IMAGE" bun run bench:sandbox
bun run typecheck
```

Rebuild the [sandbox image](../images/sandbox/Dockerfile) with OpenCode 1.19.6 before rollout. The former floating installer can select 2.x, which returns HTTP 405 on session creation. Verify the new image ID with the benchmark and node tests. Ship pilot control and matching node commands together. Drain sessions, revoke keys and reconcile retained reservations before rollback. Retain a verified 1.x image and migration 0063. No new migration, production route or startup change.

## Restricted sandbox completion

Stage 3f adds one optional model request to the [sandbox lifecycle](#sandbox-lifecycle). Use a disposable account and reviewed synthetic input. Keep SSH, Docker and the pilot database private. There is no dashboard route or general OpenCode conversation support. Run the ordinary local sandbox path for normal threads.

1. On control, supply the same `completion` approval to [reservation and launch](../apps/control/src/nodes/sandbox-session.ts). It contains the trusted instance `ai` configuration, a `model` alias of `chat` or `small`, and a reviewed plain text `prompt` of at most 2048 UTF-8 bytes. The serialized grant binds the model description, a random process-local provider identity and the exact request by digest. Use the same live controller, instance configuration object, API object and chat method from reservation through delivery. A restart or provider replacement requires a fresh reservation after reconciliation. Keep the provider and its credentials on control. Verify the current API configuration, user, node and grant in the operator approval callback. A model ID alone cannot identify a provider. Leave `completion` out on both calls to keep the listener disabled.
2. Use the pinned image built from this revision. A fresh loopback token in the sandbox's tmpfs OpenCode config authenticates only the [one-use listener](../images/sandbox/completion.ts) on 127.0.0.1 port 4097. Keep Docker networking disabled. Inside the container send one POST to `/v1/chat/completions` with the bearer token, content type `application/json` and the exact JSON bytes from [completionBody](../apps/control/src/nodes/sandbox-completion.ts). Supply the approved text separately to this client. The test uses a disposable Bun client. Changing whitespace, adding fields or choosing a different model invalidates the request.
3. Treat the entire sandbox as the same untrusted caller. Anyone in it may consume the grant. Only a fixed request marker leaves the sandbox for the node. Control sends its own approved message to the instance provider after rechecking the session, placement and blocking quota. It requests at most 512 tokens and records provider-reported usage for the owner. No provider route, file, tool, stream or arbitrary prompt can be selected from the container. The broker rejects explicit non-stop finish reasons and tool calls. A successful reply includes only the assistant's text, limited to 8192 bytes, in a fresh response envelope.
4. Renewal continues while the model runs, with a 15-second provider deadline and the original hard lease expiry. Approval loss stops delivery. A call already dispatched may still incur usage. Never replay it on timeout, cancellation or a lost response. A stopped lease confirms cleanup only. Inspect uncertain resources as in Stage 3e.

Rebuild the sandbox image, record its reviewed ID and repeat the Stage 3e checks. Include [the broker tests](../apps/control/src/nodes/sandbox-completion.test.ts) with no skips. These exercise Docker, SSH and the real loopback listener against an in-process fake provider. Run the Team SSH and quota tests, workspace types and a separate type check for the image script.

```sh
TEST_NODE_SANDBOX_IMAGE="${REVIEWED_SANDBOX_IMAGE_ID:?supply the reviewed sha256 image ID}" TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 120000 apps/control/src/nodes/sandbox-completion.test.ts
bun --no-env-file test apps/control/src/team.test.ts
bunx tsc --target ES2022 --module ESNext --moduleResolution bundler --skipLibCheck --noEmit --types bun --strict images/sandbox/completion.ts
```

Ship the image, node commands and pilot control together. Drain and revoke existing grants before changing versions. On rollback disable completion approvals, stop sessions and verify removal before reverting all three components. Keep migration 0063. Production startup, the public Worker hold and local broker routing are unchanged.

## One OpenCode sandbox turn

Stage 3g routes one approved message through a fresh OpenCode 1.19.6 session in the disposable sandbox. Use this isolated exercise with synthetic data. It has no dashboard endpoint, conversation history, continuation, file input or tool execution.

1. Follow the [lifecycle](#sandbox-lifecycle) and [completion](#restricted-sandbox-completion) requirements with a new image and grant. Use the built-in `locked` profile and omit `input`. Add `turn: true` to the same control-side `completion` approval at reservation and launch. The grant digest covers this choice. Allow time for initialization and shutdown within the 120-second lease. The tests use a 30-second idle limit and 100-second expiry.
2. After the daemon is healthy and control confirms the running assignment, the [node command](../apps/control/src/nodes/sandbox-turn.ts) requests the exact approved body over SSH. The prompt enters the sandbox through stdin. OpenCode can store it in the disposable home. Only use prompts and answers approved for that node. The sandbox has no external network and receives no provider credentials.
3. The [image helper](../images/sandbox/turn.ts) creates a single session with a fixed title and denies tool permissions. It checks the daemon's model and user message locally. It requests the approved call through the Stage 3f broker, then formats the answer as a stream on loopback. Control sends its own reviewed text to the model. The daemon's system message, local IDs and workspace content stay inside the sandbox.
4. A local confirmation checks the session, agent, model, finish status and assistant text. Treat this marker as an acknowledgement from the sandbox. It cannot authenticate guest behavior. After cleanup the node checks its grant file, interrupt state and lease deadline again. If authority has lapsed, a cleanup-only receipt releases verified capacity and withholds the answer. Control returns its own copy of the model answer only after a matching confirmed receipt, a clean SSH exit and a final authorization check. Use the optional `answer` field of `runNodeSandbox`. The `wasRunning` flag reports readiness alone. A missing answer or uncertain shutdown must never trigger an automatic retry. Check usage and reconcile retained placements.

Rebuild and pin the sandbox image. Run the Stage 3e and 3f checks, including the full sandbox and Team SSH suites. The [turn tests](../apps/control/src/nodes/sandbox-turn.test.ts) use a real daemon and a simulated model. Check direct delivery, withdrawal during the call, withdrawal on either side at cleanup and replay refusal. Run without skips.

```sh
TEST_NODE_SANDBOX_IMAGE="${REVIEWED_SANDBOX_IMAGE_ID:?supply the reviewed sha256 image ID}" TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 120000 apps/control/src/nodes/sandbox-turn.test.ts
bunx tsc --target ES2022 --module ESNext --moduleResolution bundler --skipLibCheck --noEmit --types bun --strict images/sandbox/{completion,turn}.ts
```

Ship pilot control, node commands and the rebuilt sandbox image together. For rollback stop issuing turn grants, drain every session, revoke keys and verify cleanup before reverting the components. Keep migration 0063. Production startup, public ingress and ordinary sandbox routes are unchanged.

## Assigned deferred posts

Stage 3h exercises a [single scheduler sweep](../apps/control/src/nodes/scheduled-posts.ts) against an assigned personal desktop. Use synthetic data, a disposable database on exclusive local storage and one trusted controller. Keep the normal scheduler, manual job handlers and other senders stopped. Block moves and drains for the duration of the sweep. There is no new listener or background timer.

1. Set up the [fixed fleet](#fixed-desktop-inventory) and verify the assigned SSH host. Once the previous controller has stopped, call `db.recoverCronDispatches()` once at startup. Follow the [claim recovery rules](ovhcloud-scaling-plan.md#scheduled-job-claims) before repeating any work.
2. Use `scheduleDeferredPost` for a one-time text post to an existing personal root thread. Keep Team accounts, projects, councils, both ends of a delegation, cron delivery threads (including plugin guards), queued sends, custom persona or effort, middleware, attachments, CLI models, scripts and sandbox jobs outside this exercise.
3. Call `await sweepAssignedPosts(db, fleet, approve, signal)` once per tick. Wait for completion before the next tick. The synchronous operator callback receives a frozen copy of each supported due job. Review the entire snapshot, including owner, job ID, destination, message, creation and due times and attempt count. Return `null` to leave it unclaimed. For approval, return `generation`, exact placement `revision`, native `providerID` and `modelID`, explicit `resume`, `expiresAt` in epoch milliseconds within five minutes and a synchronous `current()` check. Recheck the exact approval, account authority and permitted provider endpoint each time. A browser session gives no scheduling authority.
4. Control locks the thread and claims the occurrence before wake. A running assignment can be reconciled on its host. Only approve `resume: true` for an explicitly authorized wake. Resuming a confirmed sleeping desktop advances its revision. A wake already admitted can finish after revocation. Control rechecks the assignment, job claim and approval before sending. It never tries a local desktop.
5. Inspect the returned counts, notices and transcript. A waiting question, busy thread or newer turn skips the post. An exact matching latest user turn dated at or after both creation and the scheduled time counts as delivery. An independent identical message can satisfy this check. A failed preflight with current authority can retry after two minutes, up to three attempts total. Approve each retry separately. Once submission starts, loss of authority or a missing receipt leaves the outcome uncertain. Check `lastError` on surviving rows and reconcile manually. Never replay an uncertain submission automatically.

Run the Stage 3d suites and workspace type checks. The [scheduled post tests](../apps/control/src/nodes/scheduled-posts.test.ts) cover restart after a lost receipt and a real SSH wake with a simulated desktop service. Run the following without skips.

```sh
bun --no-env-file test --timeout 60000 apps/control/src/nodes/{supervisor,routes,coordinator,event-hub,history,prompts,memory,screen,wake,files,preview,fleet}.test.ts
TEST_NODE_AGENT_IMAGE="${REVIEWED_AGENT_IMAGE_ID:?supply the reviewed sha256 image ID}" TEST_NODE_SCREEN_IMAGE="${REVIEWED_SCREEN_IMAGE_ID:?supply the reviewed sha256 image ID}" TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 120000 apps/control/src/nodes/{ssh,scheduled-posts,fleet-ssh,read-gateway-ssh}.test.ts
```

Ship pilot control and the DB package together. On rollback stop new sweeps, drain admitted work, reconcile interrupted claims and keep migration 0063. No image rebuild, new migration or production scheduler change.

## Assigned lifecycle hooks

Stage 3i sends a single reviewed lifecycle event to a private plugin endpoint on the assigned personal desktop. Use an isolated controller, a disposable account and synthetic data. The [adapter](../apps/control/src/nodes/lifecycle-hooks.ts) runs in trusted control code. Production hook dispatch and public webhooks remain on the local path.

1. Configure the [fixed fleet](#fixed-desktop-inventory) with a restricted `page` SSH identity. Reserve agent loopback port 4740 exclusively for one reviewed plugin server. The key can reach the whole service. Keep the static frame pilot off on this port. Verify the host, installed bytes, boot process and exclusive ownership of the listener independently. Use a trusted desktop with no other writers. Never reuse production credentials.
2. Install and enable a private plugin with a page entry and a single endpoint declaration for the event, for example `{"event":"user.login","endpoint":"/events/login"}`. Use simple slash-separated path segments containing letters, digits, underscores or hyphens. Keep public routes, Workers, scripts, prompts, Team accounts and session events outside this exercise. Arrange supervised page startup on the node before use, including after resume. Control does not launch or adopt this process.
3. For each actual lifecycle event, call `send = assignedLifecycleHook(db, fleet, approval)` once. Pin `owner`, `generation`, placement `revision`, `pluginId`, `installId`, `frameRevision`, `event`, `endpoint`, explicit `wake` and `expiresAt` in epoch milliseconds within five minutes. Supply a synchronous `current()` that verifies the original event and approval. For plugin events require the exact affected installation. Issue stop and disable events while the outgoing installation and process are still active.
4. Provide a trusted synchronous `server(revision)` lookup. Return `null` until setup is complete and the approved process owns the port on that revision. Return the same registry object on every lookup for that process and a new object for each replacement. Include its distinct page `token` and `ownerToken` as 64 lowercase hexadecimal characters each. Withdraw approval on replacement, rotate both credentials with each process and keep them out of logs. The adapter rechecks the process record and both values during delivery. The SSH channel authenticates the assigned node. Control relies on the operator to verify the process behind the port.
5. Follow the [lifecycle event rules](plugin-lifecycle.md). In a separate trusted control task, call `await send(signal)` once. Never delay login or logout responses for a hook. Only login and online events with explicit wake authority may prepare a cold desktop or resume confirmed sleep. These events also reconcile an existing running observation. Resume advances the revision. Admitted startup can finish after revocation. The other events need a running desktop. Keep moves, updates and shutdown outside delivery. The process shares the local limits of 20 attempts per account and plugin in 24 hours and two concurrent runs per event. Restart resets those limits.
6. The POST carries the event, time, plugin ID and presence snapshot. The transport sends only the two page credentials for authentication. Allow five seconds for transport, or two for desktop stop and plugin disable. An empty 204 after a complete write returns `acknowledged`. Check `skipped` for missing authorization or readiness and `limited` for exhausted capacity. For `uncertain`, inspect the receiving service before taking further action. Never recreate or replay the event after a lost response. The single-use function has no persistent deduplication across calls to the factory or controller restarts.

Run the [page checks](#assigned-plugin-page-pilot), the [assigned post node checks](#assigned-deferred-posts) and the following separately under Bun 1.5.0. The SSH test uses a simulated private server inside a real desktop container.

```sh
bun --no-env-file test apps/control/src/plugin-hooks.test.ts
TEST_NODE_AGENT_IMAGE="${REVIEWED_AGENT_IMAGE_ID:?supply the reviewed sha256 image ID}" TEST_NODE_SCREEN_IMAGE="${REVIEWED_SCREEN_IMAGE_ID:?supply the reviewed sha256 image ID}" TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 120000 apps/control/src/nodes/lifecycle-hooks.test.ts
bun run typecheck
```

Ship control only. No migration, route command change or image rebuild. On rollback stop issuing approvals, drain pending sends, reconcile uncertain deliveries and revoke the page key and tokens before stopping the server.

## Team storage verification

Stage 3j checks a candidate shared filesystem before a cross-node Team trial. Keep [Team placement](#team-project-placement) pinned to one host. The [controller](../scripts/verify-team-storage.ts) has no database access or placement authority. It operates on synthetic data in three disposable Linux clients.

### Prepare the clients

1. On two independently verified hosts, mount the same **empty disposable project directory** with the proposed filesystem and production mount options. Use separate writer clients called `source` and `peer`, one per host, and a third read-only client called `viewer`. Verify the backing share, host identities, mount options and isolation outside the tool. Two SSH addresses can lead to a single physical host. Keep every other process off the test mounts. Never use an existing project, a home directory or any control, plugin, pack or OpenViking database.
2. Use a reviewed Linux Python 3 image pinned by local image ID. Run three isolated containers with no networking, a read-only root, dropped capabilities, no new privileges, UID and GID 1000, and a bounded lifetime. Mount the project as `/project` in each client. Use a read-only mount for the viewer. On the source alone mount a separate empty private backup directory as `/backup`. Both directories must have owner and group 1000 and mode 0700. Mount the [probe](../apps/control/src/nodes/team-storage.py) read-only as `/probe.py`. Verify every container and mount before connecting. The [integration fixture](../apps/control/src/nodes/team-storage.test.ts) shows the Docker arguments.
3. Restrict a fresh SSH key per role to one exact command. For example, use the following authorized key template on the source. Replace the placeholders with the full verified container ID and key. Use the other clients' IDs and literal roles `peer` and `viewer` on their keys. Keep these accounts and Docker privileges exclusively under trusted operator control.

```text
restrict,command="exec /usr/bin/docker --host=unix:///var/run/docker.sock exec -i CONTAINER_ID python3 -IB /probe.py source" ssh-ed25519 PUBLIC_KEY
```

4. On control, prepare a private JSON file owned by the invoking user, mode 0600 or 0400. Replace the example addresses and paths. Pin each host key independently. Set `expiresAt` to an epoch millisecond time within five minutes, allowing at least 90 seconds for the run. The zero value below is deliberately expired. Keep the inventory and keys outside the repository.

```json
{
  "source": {"address":"192.0.2.10","port":22,"user":"probe","identity":"/keys/source","knownHosts":"/keys/known"},
  "peer": {"address":"192.0.2.11","port":22,"user":"probe","identity":"/keys/peer","knownHosts":"/keys/known"},
  "viewer": {"address":"192.0.2.11","port":22,"user":"probe","identity":"/keys/viewer","knownHosts":"/keys/known"},
  "expiresAt": 0
}
```

### Run and interpret the check

```sh
bun --no-env-file scripts/verify-team-storage.ts /private/team-storage.json
```

The probe checks ownership, mode, an empty mount for each role and write refusal on the viewer. The writers contend in both directions for `flock` and POSIX record locks on separate files. One writer replaces a document while the other holds the old file open. Both check the resulting bytes. The viewer reads changes and the restored version. The source syncs and restores a private copy and removes the scratch files. Control requires acknowledgements for this run, observed removal and a clean exit from all three commands. Success returns `placementAuthorized: false`.

Replacing or removing the approval file or letting it expire interrupts the controller. An interrupted run can leave files or blocked processes. Stop and verify all clients, revoke the three keys, inspect and retire the disposable mounts before a fresh exercise. Never reuse an incomplete run. Withdrawing the approval stops the test. Separately verify that revoking a Team membership removes filesystem access, including existing handles. Test real backups, failover and loss of a writer on the proposed hosts before changing placement policy.

Run the [Stage 3a checks](#team-project-placement), [Team SSH and memory suites](#team-project-notes) and the following with Bun 1.5.0, UID and GID 1000, local Docker, OpenSSH and a cached `python:3-alpine` image. The fixture uses three real SSH connections to separate containers on one host. It exercises the protocol and local filesystem only.

```sh
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes/{fleet,team-storage}.test.ts
bun run typecheck
```

Operator tools and tests only. Deploy the matching controller script and probe together. No migration, service rollout or desktop image change. To roll back, end the exercise and retire the keys, clients and scratch mounts.

## Assigned Worker invocation

For a monitored fleet, [Stage 5n](ovhcloud-scaling-plan.md#scheduled-service-grants) can reserve the approved Worker call on a verified host. Keep the original deadline and follow the same independent grant review, dispatch and cleanup checks below.

Stage 4a runs one Open Bot plugin API handler on an assigned Worker node. The isolated [controller](../apps/control/src/nodes/worker-session.ts) returns a validated proposal. Control retains all authority over the HTTP request, broker, grants, commits and notifications. Use only synthetic data, a dedicated controller with exclusive SQLite storage and a disposable Linux amd64 node. Keep production ingress and marketplace distribution closed. Keep the normal plugin and site pools off this test installation. No dashboard, desktop or OpenViking service is needed.

### Approve a call

1. Follow [Worker provisioning](../images/worker/README.md#release-verification). Build the reviewed image and pin its full local ID on the node. Verify the guest, supervisor, daemon, isolation and host independently. The [forced command](../apps/control/src/nodes/supervise-worker.ts) checks the Linux Docker host and pinned `ack-v1` image before accepting source. Use the same trusted checkout and Bun 1.5.0 on both sides. Require synchronized clocks and a private SSH path with independently pinned host and client keys. Keep the checkout, Docker administration and grant directory inaccessible to guests.
2. In the placement registry configure an eligible node with the `worker` kind, capacity for two CPUs and 512 MiB per runner plus disk headroom. Configure the Worker quota at or below four runners in total and two per account. Keep the existing process-wide [pool limits](../apps/control/src/workers/resources.ts). Use a fresh dedicated identity for each grant. No controller may share the pilot database or independently launch another copy of the installation.
3. Prepare a [WorkerCall](../apps/control/src/nodes/worker-grant.ts) with a single approved plugin member, the pinned image ID, a reviewed audience identifier and exact input. Allow only a private binding call or a database receipt proposal. Omit groups and `siteOnly`. Sites, rooms, alarms, grouped calls and production routing remain outside this exercise. Each encoded JSON value before base64 must fit in 8 KiB, including the deadline with compiled source and the wrapper with input. Keep hashes private.
4. Reserve the call and independently approve remote processing of **both source and input** for this exact owner, revision, audience, destination, image and invocation. Local approval alone has no remote authority. Check the full assignment and the pinned SSH options, including the actual contents of the private key and host pin files. Keep them immutable. The placement generation is the invocation ID. The active reservation prevents concurrent placement of the same plugin installation for this owner.

```ts
const grant = reserveWorkerCall(db, call, {
  peer, node, region, diskMiB, expiresAt: Date.now() + 90_000,
})
const hash = workerDigest(grant)
```

5. In a new private directory on the node, place the exact `JSON.stringify(grant)` in `worker.json` and the 64 lowercase hexadecimal characters of `hash` without a newline in `worker.lock`. Use the node account as owner and mode 0600. Never reset the consumed lock. Limit the key with `restrict` and an exact forced command such as `/opt/bun/bin/bun --no-env-file /opt/open-bot/apps/control/src/nodes/supervise-worker.ts /private/grant`. Use absolute paths and the verified Docker CLI in the node account's trusted PATH. The grant lifetime is at most two minutes.
6. Call `await runWorkerCall(db, call, grant, {peer, digest: hash, current}, signal)`. Supply a synchronous `current()` that returns true only while the separate approvals, assignment destination, deployment and caller permissions remain valid. Withdraw via the signal for immediate interruption. Recheck authorization at the broker before applying any effect. This exercise stops at the proposal.

### Delivery and recovery

The controller marks the assignment partial before SSH, sends only the reviewed compiled module after node preflight, then sends the approved input after runner startup. The guest uses the existing network-off [one-shot protocol](../images/worker/README.md#one-shot-response-ordering). The earlier of grant expiry and ten seconds bounds the call, including queue time. Acknowledged removal, matching terminal reply, clean SSH exit, valid proposal and current authority are required for success. The controller never dispatches to a desktop or retries an uncertain call.

A lost connection, timeout or withdrawal can follow an accepted invocation. Treat a missing receipt as uncertain. Failed cleanup stays charged in the controller process. Keep the durable reservation across restarts. A stopped observation records confirmed cleanup and retains the placement for independent reconciliation. Inspect the exact generation on the assigned host and check for containers with label `open-bot.worker=node-GENERATION`. Verify removal, no active supervisor and no attached storage before recording removal in the registry. Never use a global container sweep. Retire unused reservations under the same verified procedure. Never replay this grant or infer effect completion from a cleanup receipt.

Run the Stage 3b and 3e–3g SSH checks for the shared lease helper. Run the following on a disposable host with the cached desktop images and OpenSSH prerequisites. The [Worker SSH tests](../apps/control/src/nodes/worker-session.test.ts) exercise real Supabase containers on a single Docker host. They also exercise cancellation and lost cleanup in a separate controller process.

```sh
export TEST_WORKER_IMAGE="$(bun run images --worker)"
bun --no-env-file scripts/verify-workers.ts
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes/worker-session.test.ts
bun --no-env-file test packages/db/src/placement.test.ts apps/control/src/workers/{pool,ack}.test.ts
bun run typecheck
```

Ship the trusted pilot controller, lease code and node command together. No migration or runtime image change. For rollback stop issuing grants, drain calls, withdraw keys, reconcile reservations and retain the placement tables. The [Worker release gates](../images/worker/README.md#limited-rollout-and-release-decision) still apply.

## Assigned site HTTP handlers

Stage 4b connects one [HTTP-only site](../apps/control/src/sites/assigned.ts) to the [assigned Worker](#assigned-worker-invocation) in a disposable, isolated listener. Use synthetic notes and one trusted operator. Control keeps the domain, preview, origin, member session, request and traffic checks. Only the compiled handler and its input go to the assigned node. A read binding sends **the entire notes snapshot**, even for a filtered search. No visitor credentials, private keys or database connection travel with the request. The guest can return inert JSON only.

1. Follow the Stage 4a host, quota, image, SSH and clock requirements. Use one control process and one pilot for the listener lifetime. Create `const pilot = assignedSitePilot(db, image)` and pass `pilot.runtime` to the [isolated site gateway](standalone-sites.md#dynamic-site-pilot). No production startup flag activates this runtime.
2. Stage a fresh archive. For the [Field Notes test](../apps/control/src/sites/hosting.test.ts), copy the live example, drop `sockets` and `bindings.ROOMS` from the manifest, and rebuild the tar. Review its own digest, source, routes and exposure. Use a distinct handler per route. Groups, mixed live builds and room commands are excluded. Call `pilot.approve({ owner, site, build, digest, public: true })` for a public build or use `false` for a private one. Promote that exact revision and audience through the normal pilot controls.
3. Review the exact handler, body bytes and notes. Use `"{}"` for a GET and `""` as data without a database binding. Reserve a single transfer. The full compiled source frame, input envelope and response must each fit in 8 KiB before base64. Approve the destination, assignment, image, source and input independently. Provision the private grant files and one-use forced command as in Stage 4a. Keep the digest private.

```ts
// On the new disposable test site only
db.sites.seed(owner, site, ["Juniper", "Wren"])
const { grant, arm } = pilot.reserve(
  { handler: "search", body: '{"query":"W"}', data: '["Juniper","Wren"]' },
  { peer, node, region, diskMiB, expiresAt: Date.now() + 90_000 },
)
const hash = workerDigest(grant)
// After independent approval and provisioning on the assigned node
arm(hash, current)
```

4. Supply a synchronous `current()` that verifies continued operator permission through delivery. The first matching authorized request consumes the approval. It is scoped to the route audience, so any eligible member with that exact request can use it. The gateway rechecks the requesting session. Control rejects changes to the active promotion or notes and rejects withdrawn or uncertain replies. The site shares the process runner limits and retains its meter across grants. Each dispatch counts as a cold start, with a maximum of six starts and 120 calls per minute. Static files remain on control. No desktop or local Worker takes over on failure.
5. Follow [delivery and recovery](#delivery-and-recovery) after every attempt, including unused grants. Verify removal independently before releasing capacity. Close the isolated listener, then await `pilot.runtime.shutdown()` to withdraw approval and drain dispatch. Reconcile before rollback. Ship control with the Stage 4a node command. No migration or image change. Keep ordinary hosting static-only.

Run the following with the Stage 4a prerequisites. The SSH test uses a real local Docker daemon and three fresh restricted keys. Verify that both assigned tests ran. The separate site verifier also exercises the original mixed live archive locally. These tests do not establish multi-host performance or production readiness.

```sh
export TEST_WORKER_IMAGE="$(bun run images --worker)"
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/sites/hosting.test.ts -t "assigned "
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes/worker-session.test.ts
bun --no-env-file scripts/verify-sites.ts
bun --no-env-file scripts/verify-sites.ts --with-workers
bun --no-env-file test packages/db/src/placement.test.ts apps/control/src/workers/{pool,ack}.test.ts
bun run typecheck
```

## Assigned order broker

Stage 4c runs the [order intake and ledger](../examples/workers/README.md#order-walkthrough) through separate approved SSH invocations. Use one trusted admin, synthetic orders, a disposable installation and the [isolated HTTPS pilot](../images/worker/README.md#authenticated-order-pilot). Control authenticates the request, checks the service grant, serializes duplicate events, validates both proposals and owns the private SQLite ledger. The remote handlers receive only approved code and order input. Keep credentials, the event header and approval records on control.

1. Follow [Stage 4a](#assigned-worker-invocation) for the pinned image, trusted checkout, synchronized clocks, resource limits and restricted keys. Provide two available Worker slots for the account. Both reservations count against placement capacity until individually reconciled. The two offline containers run sequentially under the shared pool limits.
2. On control create `const assignedOrders = assignedOrderPilot(db, service, owner)` from the [operator module](../apps/control/src/workers/assigned-orders.ts). Pass it as `workerPilot.assignedOrders` when creating the isolated listener with that database, deployment service and owner. Leave normal startup unchanged. Keep the pilot dedicated to the two order handlers. Use the existing dashboard to activate reviewed revisions of both examples, issue the intake credential, then approve the private `LEDGER.record` binding. The dashboard then prompts for a local process. For this SSH exercise, skip both **Share process** and **Use dedicated process** on both handlers. Choose **Disconnect process** for any existing local placement before reserving the pair.
3. Read the current intake plugin ID and revision after rotation into `consumer`. Supply separate Stage 4a targets, each with its own key, host pin, node, region, disk reservation and expiry. Choose an event ID and exact synthetic input. This pilot only accepts `/orders` with unchanged input between handlers. Use a single operator and one outstanding pair at a time.

```ts
const { grants, arm } = assignedOrders.reserve(
  { user: owner, consumer, eventId: "event-1", input: { id: "sample", amount: 2 } },
  { intake: intakeTarget, ledger: ledgerTarget },
)
const hashes = {
  intake: workerDigest(grants.intake),
  ledger: workerDigest(grants.ledger),
}
// After independent approval and provisioning of both invocations
arm(hashes, current)
```

4. For each grant, review its destination, image, owner, revision, source and exact input. Install each private grant and lock on its assigned node as in Stage 4a. Use a separate directory and forced command per key. Keep `current()` synchronous and true only while both transfers and the order are authorized. Complete both approvals before reading the HTTP body. Send the order through the authenticated route with the matching event ID. The ten-second delivery budget covers both invocations and the ledger operation.
5. A new order consumes its matching approval once. A committed duplicate reads its receipt locally under fresh authorization. Changing the input under that event ID conflicts. Missing approval, withdrawn authority, loss of contact or missing cleanup prevents further dispatch. No handler falls back to a desktop or local runner. Withdrawal after SQLite has received a write can leave a committed order with a lost acknowledgement. Inspect receipts and the ledger before considering another attempt. Never rearm uncertain work or reset a lock.
6. Close the listener, await `assignedOrders.shutdown()` and shut down the deployment service. Follow [recovery](#delivery-and-recovery) for both placements, including any unused grant. Retire both keys and reconcile before rollback. Ship pilot control with the Stage 4a node command. No migration or image change. Keep public Worker routes and marketplace distribution closed.

Run the following on a disposable Stage 4a host. The [integration tests](../apps/control/src/nodes/assigned-orders.test.ts) use the real loopback HTTP listener with simulated proxy headers, two SSH listeners and one Docker daemon. Verify all eight order tests ran, including the four [loss cases](#assigned-worker-loss). This does not verify public TLS, physical node separation or cloud failover.

```sh
export TEST_WORKER_IMAGE="$(bun run images --worker)"
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes/{assigned-orders,worker-session}.test.ts
bun --no-env-file scripts/verify-workers.ts
bun --no-env-file test packages/db/src/placement.test.ts apps/control/src/workers/{pool,ack}.test.ts
bun run typecheck
```

## Assigned room commands

Stage 4d runs an approved room command or due reset through [one restricted SSH invocation](#assigned-worker-invocation). The [room controller](../apps/control/src/workers/objects.ts) keeps the writer lock, queue, WebSockets, membership, schedule, SQLite state and event log on control. Only the reviewed handler and the [room input](../apps/control/src/workers/objects.ts) travel to the assigned node. That input includes the room name and current count. Version 2 also sends the method, peak and alarm permission. Use synthetic state on a disposable Linux host.

1. Follow Stage 4a for image verification, node registration, quotas and independent SSH keys. Use one control process, one database with its room lock sidecar, one admin owner and the [isolated listener](../images/worker/README.md#live-room-pilot). Keep public Worker ingress closed. Create `const assignedRooms = assignedRoomPilot(db, service, owner)` from the [operator module](../apps/control/src/workers/assigned-rooms.ts) and supply it alongside `objects: true` and `sockets: true` in `workerPilot`. Use the same DB, service and owner throughout.
2. Activate a reviewed live-room or occupancy revision. Use WebSocket protocol `openbot.rooms.v1` for live-room and `openbot.rooms.v2` for [occupancy](../images/worker/README.md#versioned-room-state). Leave local placements disconnected. Grant the exact room through the owner controls, including reset permission for the live-room example. Review decrement and alarm permissions separately for occupancy. Read the current plugin and revision into `target` and the membership period into `period`. Use a fresh Stage 4a destination for each call. The pilot holds one reservation at a time.
3. Choose the exact event ID, method and amount. Inspect the current state, including sequence, permissions and peak. Reserve the transfer, verify the source and input for this destination and image, and provision the grant file, lock and forced command as in Stage 4a. Keep hashes and approval records private.

```ts
const { grant, arm } = assignedRooms.reserve(
  { target, room: "demo", period, eventId: "evt-1", method: "increment", amount: 1 },
  destination,
)
const hash = workerDigest(grant)
// After independent approval and provisioning on the assigned node
arm(hash, current)
```

4. Keep `current()` synchronous and true only during authorization. Send the matching command as the owner over HTTP or a joined socket. A changed membership, sequence, deployment or permission invalidates the snapshot. The ten-second limit includes queue time and the final authorization check. A committed duplicate reads its receipt on control within the existing retry window. No second runner starts. Control validates the proposed count and alarm, computes the peak, commits once and only then notifies subscribers.
5. Control keeps the alarm schedule. **Each due reset needs separate approval.** Review a due delivery from `db.objects.due(owner)`, then use `assignedRooms.reserveAlarm(delivery.delivery, destination)` with a fresh destination. Follow the same review, provisioning and arming steps. The next scan can run this reset without a browser session. Unapproved or uncertain resets remain due. This isolated pilot never automatically retries them or falls back to local execution. Inspect state, the event log and the exact assignment before taking further action.
6. Reconcile each placement under [delivery and recovery](#delivery-and-recovery) before reserving another. On shutdown close the listener, await `assignedRooms.shutdown()` and shut down the deployment service. Retire the key, verify removal and retain the ledger and sidecar. Before returning to local operation inspect and cancel any uncertain pending resets. Ship control with the Stage 4a node command. No migration or image change.

Run these checks with the Stage 4a prerequisites. Verify that all four [room tests](../apps/control/src/nodes/assigned-rooms.test.ts) ran. They use loopback HTTP and WebSockets with simulated proxy headers and real SSH and Docker on one host. Physical node loss and public TLS still need separate validation.

```sh
export TEST_WORKER_IMAGE="$(bun run images --worker)"
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes/{assigned-rooms,assigned-orders,worker-session}.test.ts
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/sites/hosting.test.ts -t "assigned "
bun --no-env-file scripts/verify-workers.ts
bun --no-env-file test packages/db/src/placement.test.ts apps/control/src/workers/{pool,ack}.test.ts
bun run typecheck
```

## Assigned Worker loss

Stage 4e exercises the [order broker](#assigned-order-broker) with real loopback SSH, Docker and synthetic orders. Only the second node uses a [test relay](../apps/control/src/nodes/worker-loss-fixture.ts). Never install the relay on a node. It withholds one message from the real supervisor or returns a failing SSH status after the last message.

| Last step reached on the ledger node | Evidence missing on control | Retained observation |
| --- | --- | --- |
| Runner ready | Request for input | Partial |
| Proposal returned and runner removed | Proposal | Running |
| Controller requested stop | Cleanup receipt | Running |
| Cleanup receipt forwarded | Clean exit | Running |

Both concurrent deliveries and the retry must return 503. Check that the approval files were consumed, the containers are gone and the uncertain placement remains charged. The tests reopen the database and listener in the same process, retry again and require zero receipts, ledger rows, change notifications and desktop calls. Each case uses its own process because a failed cleanup stays charged even after the listener closes. Never release a placement based on the fixture marker. Follow [delivery and recovery](#delivery-and-recovery).

On a disposable Linux host with the [Stage 4a prerequisites](#assigned-worker-invocation) and local desktop and OpenViking images, run the Stage 4d checks and this additional command separately. Use the same reviewed Worker image ID.

```sh
bun --no-env-file scripts/bench-worker-desktop.ts --assigned-overlap
```

The [startup check](../scripts/assigned-worker-overlap.ts) starts a separate disposable desktop. It launches the commit and withdrawal tests after Docker reports the agent running and requires both to finish before the initial wake completes. Inspect the offset, total order test duration including setup and teardown, and wake duration in milliseconds. A missing window, skipped case, failed order assertion or unhealthy shared memory fails the check. Keep the existing Worker deadlines. These one-host exercises do not establish physical failure recovery, cloud capacity or a latency guarantee. Test tools only. No migration, rollout or production routing change.

## Manual fleet registration

[Verified scale-in](ovhcloud-scaling-plan.md#verified-scale-in) uses the managed VM probe to check for Docker resources before drain and deletion. Manual hosts continue to use the memory challenge and remain outside the deletion path.

Stage 5b connects the [setup preview](ovhcloud-scaling-plan.md#preview-capacity-and-cost) to an **empty, offline pilot placement registry**. Use one trusted Linux controller and 1–32 independently administered Linux amd64 machines in the planned region. Follow the [host prerequisites](#run-the-verification), install the reviewed checkout and dependencies on each host and use Bun 1.5.0. Keep provider credentials off nodes. This checks initial readiness and records capacity. It starts no workloads and makes no cloud calls.

1. Copy the plan outside the checkout, replace sample quotes and size each manual node after reserving host overhead. Confirm real attachment limits and storage, region, private connectivity, image provenance, spare capacity and clock synchronization independently. All scenarios must be below budget. The optional pool is excluded from registration.
2. Use absolute paths in trusted private directories. Plans, inventories, grants, SSH private keys and known-host files must be regular files owned by the invoking account with mode 0600 or 0400, up to 64 KiB each. Use plain JSON as for the setup preview. On control create a private inventory array with exactly one entry per manual node. Use a separate dedicated login key and a separately verified host pin file for each endpoint. Use literal IP addresses and dedicated, unencrypted restricted keys. Do not reuse workload keys. The controller uses `/usr/bin/ssh-keygen` to compare the public keys.
3. Pin exact local image IDs from the approved builds. Replace every placeholder below with a distinct `sha256:` ID followed by 64 lowercase hexadecimal digits. Include only the roles needed on this node. A desktop needs `agent`, `screen` and `memory`. Standalone memory needs `memory`. Include `worker` for the Open Bot API and `sandbox` for sandboxes. The following example shows one inventory entry for a Worker-only host.

```json
[
  {
    "id": "extra",
    "peer": {
      "address": "192.0.2.10",
      "port": 22,
      "user": "pilot",
      "identity": "/srv/pilot/extra/key",
      "knownHosts": "/srv/pilot/extra/known"
    },
    "images": { "worker": "REPLACE_WITH_WORKER_IMAGE_ID" }
  }
]
```

4. On each node independently approve a private grant containing exactly `id`, `region`, `capacity` and `images`. Copy the ID and capacity from its manual entry, the region from the plan and the images from its inventory entry. Configure a dedicated OpenSSH authorized key with a fixed command like the following. Substitute trusted absolute paths and the public key. Disable user environment overrides and shell initialization that could change the command or output.

```text
restrict,command="/opt/bun/bin/bun --no-env-file /opt/open-bot/scripts/scaling-node.ts /srv/pilot/grant.json" ssh-ed25519 REPLACE_WITH_PUBLIC_KEY
```

5. Run the read-only check first. After reviewing it, point registration at an existing isolated control database initialized with the current schema. Stop competing controllers and keep the database path stable. Before registration, verify an independent recovery set for control and all retained data. Registration blocks single-host backups, including scheduled backups, restores and resets. Read [fleet backup inventory](ovhcloud-scaling-plan.md#fleet-backup-inventory) first. Registration repeats all checks. Neither operation migrates a database.

```sh
bun --no-env-file scripts/register-scaling-nodes.ts --check /srv/pilot/plan.json /srv/pilot/inventory.json
bun --no-env-file scripts/register-scaling-nodes.ts --register /srv/pilot/plan.json /srv/pilot/inventory.json /srv/pilot/control.sqlite
```

The [controller](../scripts/register-scaling-nodes.ts) permits four simultaneous probes and accepts results for 30 seconds. The [forced command](../scripts/scaling-node.ts) compares the exact approved capacity and image digest, checks Docker CPU and memory totals, available disk on the Docker root filesystem and local image IDs and architecture. It repeats the Worker isolation and `ack-v1` image checks. Per-run hashes of the Linux machine ID and Docker daemon ID reject aliases within the fleet. The probe trusts the host administrator. It cannot attest to physical independence, provider ownership, live workload performance or isolation from a compromised host.

Success prints only the checked and registered counts. Failure exits 1. Inspect the reviewed inputs and daemon locally. A failed probe, changed input, duplicate machine or conflicting registry blocks the entire batch. A lost connection after commit can leave all nodes registered. Inspect the registry before retrying. Existing rows are never updated by this command.

Registration leaves nodes **draining**. It stores no credentials, routing grants, images or persistent readiness. Configure quotas, independently verify storage and issue workload-specific grants before lifting drain through the placement store. Supply current healthy IDs at reservation time. Repeat the [desktop preflight](#desktop-fleet-preflight) before dashboard traffic. For rollback, revoke probe keys and leave the fleet drained. Preserve any active assignments and volumes. No migration or image rebuild.

Run the following on a disposable host with local desktop, OpenViking, sandbox and reviewed Worker images. Confirm the [registration suite](../scripts/register-scaling-nodes.test.ts) ran all eight tests, including the [live memory challenge](ovhcloud-scaling-plan.md#live-host-memory). Its two-node success uses simulated responses. Real SSH and Docker verify individual hosts and reject two aliases on one machine. Repeat registration with two physical machines before an automatic scale-out trial.

```sh
export TEST_WORKER_IMAGE="$(bun run images --worker)"
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 60000 scripts/register-scaling-nodes.test.ts
bun --no-env-file test scripts/{scaling-plan,setup-config}.test.ts packages/db/src/placement.test.ts apps/doc/src/build/repository-guides.test.ts
bun --no-env-file test apps/control/src/nodes/{preflight,supervisor,fleet,coordinator,routes}.test.ts
TEST_NODE_DOCKER=1 TEST_NODE_AGENT_IMAGE="$REVIEWED_AGENT_IMAGE_ID" TEST_NODE_SCREEN_IMAGE="$REVIEWED_COMPUTER_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/{ssh,fleet-ssh,preflight-ssh}.test.ts
bun run typecheck
```

## Rollout and rollback

Ship control and the DB package together. Keep the tables and indexes from migration 0058 and the revision column from migration 0060. No new desktop image, public route or Compose service is needed. On rollback stop new pilot requests, retire grants, drain commands, revoke SSH credentials and preserve the directory and reservations for reconciliation. For routing rollback, shut down the controller router and revoke all service keys before retiring the node grant. For Stage 1d rollback, shut down the coordinator and reconcile outstanding intents with the Stage 1b supervisor. Production still needs application adapters, host failure handling and safe storage handoff.
