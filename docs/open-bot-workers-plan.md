# Open Bot Workers and website hosting implementation plan

**Pilot and production plan** · Original baseline `35d44280`. Stage 14 integrates main at `31d7dba5`. The selected runtime is **self-hosted Supabase Edge Runtime**. Stage 1 provides static contract checks. Stage 2 runs trusted fixtures through an isolated adapter. Stage 3 adds persistent deployments and recovery to the internal pilot. Stage 4 connects trusted handlers through the broker and commits orders to SQLite. Stage 5 adds an isolated listener and owner controls. Stage 6 verifies the HTTP pilot and adds shutdown and downgrade controls. Stage 7 implements owner-only durable counters, alarm delivery and replay in the isolated pilot. Stage 8 adds an owner-only WebSocket gateway and a two-session demo. Stage 9 verifies restart recovery, pressure limits and cost for live rooms. Stage 10 adds an opt-in [static site pilot](standalone-sites.md) with a separate loopback listener. Stage 11 adds operator-managed TLS, custom domain verification and private viewers. Stage 12 adds an isolated [dynamic site pilot](standalone-sites.md#dynamic-site-pilot). Stage 13 adds [hosting operations and release checks](standalone-sites.md#hosting-operations-and-release-checks). Stage 15 adds a default-off [supervisor readiness check](../images/worker/README.md#supervisor-readiness) to normal control. Stage 16 adds [room log quotas and load checks](#stage-16-load-checks). Stage 17 shares [resource limits](../images/worker/README.md#isolation-and-resource-limits) across the plugin and website pilots. Stage 18 adds the [owner deployment lifecycle](../images/worker/README.md#owner-deployment-lifecycle). Stage 19 adds [typed webhooks and brokered service calls](../images/worker/README.md#typed-webhooks-and-private-services). Stage 19a verifies [Worker bindings end to end](#19a--worker-and-binding-end-to-end-tests). See [production readiness](#production-readiness) for Stages 14–23. Production Worker execution remains disabled.

## Outcome and decision

An installed app can serve requests, call another plugin and persist data for weeks while its owner's Linux desktop sleeps. Open Bot owns identity, permissions and internal API routing. Run the standalone [Supabase Edge Runtime](https://github.com/supabase/edge-runtime) on the Open Bot host. A plugin can implement a service entirely in a Deno user worker using TypeScript or JavaScript. Open Bot keeps its existing authentication, SQLite databases, vault and gateway. The runner requires neither a hosted Supabase project nor a separate Postgres, Auth or Storage deployment.

A [standalone website](#website-project-contract) can publish prebuilt files directly to its own HTTPS origin. Visitors can load a static site with both Supabase and the desktop stopped. Only declared dynamic routes need the Worker runtime. Stage 10 supports static uploads. Stage 11 adds domains and private viewer access. Stage 12 adds site Workers and live rooms. Stage 13 covers hosting release checks.

Start with **two trusted plugins in one Supabase process**. Order intake calls the ledger through Open Bot. Then add a **live room** whose clients stay connected while the entire Supabase container is stopped. The pilot is off by default, restricted to trusted local code on a personal instance. The choices below are proposed defaults. Existing Bun pages, public hooks, Classic, optional Desktop Mode, previews, lifecycle hooks and cron jobs keep their current behavior. In particular, `dashboard.pages.alwaysOn` still means while the desktop is running. No automatic porting or fallback to Linux. The no-wake promise covers Worker activity and website traffic. An unrelated login or online [hook](../apps/control/src/plugin-hooks.ts) may still start a desktop independently.

**Stages 1–13 are available for review.** Try the [standalone site walkthrough](standalone-sites.md) independently of Workers. Run the [static authoring checks](../examples/workers/README.md) to inspect the proposed 1.3.0 contracts. The host supports plugin API 1.4.0 and refuses ordinary Worker installation. Exercise the [adapter pilot](../images/worker/README.md) separately. Exercise [deployment recovery](../images/worker/README.md#deployment-recovery-pilot) with the same isolated harness. Run the [broker pilot](../images/worker/README.md#broker-and-sqlite-pilot) for real SQLite commits. Try the [authenticated order walkthrough](../examples/workers/README.md#order-walkthrough) and the [release verification commands](../images/worker/README.md#release-verification). See the [delivery plan](#delivery-plan) and [release checklist](#pilot-release-checklist).

### Runtime boundary

| Component | Responsibility |
|---|---|
| Open Bot control | Own the public route, user and installation identity, service grants, quotas, storage, scheduling and desktop policy. |
| Supabase main service | Open Bot supplies this trusted entrypoint. It accepts only internal dispatches from the runner supervisor and constructs a fresh request for a single preselected plugin revision. |
| Supabase user worker | Execute the reviewed handler inside the Deno runtime. A generated `Deno.serve` adapter supplies typed Open Bot service methods to the plugin. |
| Open Bot broker | Resolve every cross-installation call, validate its exact grant and perform authorized effects. Two plugins sharing a process still call through control. |
| Durable Objects manager | Serialize work per entity, persist state, receipts and alarms in SQLite, and dispatch short handlers on demand. |
| WebSocket gateway | Keep authenticated connections, subscriptions, heartbeats and bounded outbound queues in the existing Bun control plane. |
| Website gateway | Resolve a verified hostname and site revision, enforce visitor access, serve static files and forward declared dynamic routes to the broker or WebSocket gateway. |

**Share the main service, give each invocation a fresh isolate.** Use `--policy oneshot --max-parallelism 1` and enforce an additional process-wide limit in control. Only an operator can group mutually trusted installations under one account. A shared native process can fail as a unit. The [placement rules](#shared-runtime-placement) keep sensitive workloads separate.

**Keep connections and state in Open Bot.** Only control has to stay up for an idle room. A message that needs plugin logic can start Supabase. A heartbeat needs neither Supabase nor Linux desktop activity. A control restart breaks connections, so clients must reconnect and resume from committed state.

### The first experience

1. An operator enables the pilot, provisions the pinned runner image and approves two exact local bundles for the same shared process. The owner separately connects **Order intake** to **Order ledger → record**. The ledger has its own SQLite database. The intake plugin has no database access.
2. The owner activates one authenticated endpoint, saves its one-time secret and puts the desktop to sleep. A sender submits a small JSON order. Intake validates and normalizes the order, then returns `env.LEDGER.record(order)` as its final action. Control invokes the ledger and acknowledges only a confirmed commit.
3. The owner opens **Config → Workers → Order intake** and sees the delivery result and time. Reload, close the dashboard, restart control and send the same event again. There is still one order. Neither plugin needs a desktop process or an open tab.
4. Disable the ledger. The next authorized request reports service unavailable, no order appears and Linux stays asleep. Re-enable and explicitly reconnect the changed installation before allowing another delivery.

PRs 1–6 deliver the order workflow. PRs 7–9 deliver the room workflow and its recovery tests. PRs 10–13 add standalone websites, starting with static uploads. Each rollout is opt-in. Embedded plugin UI, arbitrary outbound HTTP, AI, mail and desktop operations follow separately.

## How to measure the gain

### Local benchmark · 2026-12-20

On this Linux amd64 host (Core i5-10600K, Docker 29.8.2), the Open Bot webhook returned a minimal JSON response in **26.87 s** after sleep (median of three successful wakes). A separate wake attempt timed out on a 60 s Docker operation under heavy disk load. The test used a disposable plugin, the real wake and page-server path, personal OpenViking and a local model stub. Initial account provisioning was excluded.

The standalone [v1.83.0 image](#runtime-smoke-check) served a similar JSON handler. In the second workload, a host test client relayed an order between two isolated containers and committed the result to SQLite (WAL, synchronous FULL). Times include request and response processing. Each cell shows **median / p95** in milliseconds.

| Starting state | Trials per workload | One handler | Two handlers + commit |
|---|---:|---:|---:|
| New containers from cached image | 20 | 337 / 489 | 592 / 1,009 |
| New runtime processes in existing containers | 20 | 62 / 80 | 104 / 129 |
| Running main services, fresh user workers (`oneshot`) | 120 | 26 / 35 | 65 / 568 |
| Running main services, reused workers (`per_worker`) | 120 | 0.60 / 1.08 | 3.35 / 40 |

Cold trials include readiness checks and the first successful response. The two containers or processes started in parallel. Running-service trials used sequential requests after one warm-up. Host disk load varied between runs. In a separate 120-request `oneshot` run under lighter load, the two handlers took 45 / 55 ms and the SQLite step took 1.7 / 40 ms. The measured total was 49 / 87 ms. The proposed 100 ms p95 target was missed under load. The slower run did not time each stage separately.

**Memory after traffic.** Median idle Linux PSS was 1,141 MiB for the desktop stack, including 770 MiB for personal OpenViking. With `oneshot`, one runtime used 95 MiB and two isolated runtimes together used 146 MiB. The main service alone measured 74 MiB before the first function. Samples covered the Edge processes or the three desktop containers after 12–13 seconds idle. Shared libraries count proportionally. Exclude the personal OpenViking savings on installations where it stays running.

Keep the main services warm for frequent requests. A reused worker retained module state across requests. In a separate scaling test, 100 small handlers in **one shared process** used 108 MiB with `oneshot` and 1,037 MiB with `per_worker`. These numbers cannot predict the cost of 100 independently isolated installations.

### Shared runtime and room prototypes

A second local test used the same pair of handlers, host relay and SQLite commit with one or two Supabase processes. Each completed run had 120 orders after warm-up. Sharing saved about **38 MiB (26%)** for this pair. The measurements support sharing for memory savings. They show no latency advantage.

| Placement | Idle PSS | Median | p95 |
|---|---:|---:|---:|
| One shared process | 109 MiB | 57 ms | 76 ms |
| Two processes | 147 MiB | 51 ms | 65 ms |

One earlier two-process run returned HTTP 503 after 60 commits and is excluded from the completed runs. Both plugins started with fresh module state. Explicit restrictions denied a loopback fetch and an environment read. Two different pool keys ran concurrently despite `--max-parallelism 1`. Requests for the same key ran serially. Containment of hostile code remains unverified.

In three local room trials a Bun gateway delivered ordered increments to two clients, answered heartbeats with the container removed and delivered the next increment after replacement. A repeated event returned its saved receipt without another worker call. The harness started the replacement explicitly. The gateway stayed alive. Automatic startup, control restart, authorization, alarms, multiple rooms and load remain unverified.

The [integrated HTTP benchmark](#integrated-http-pilot) adds real grants, broker and database processes, eviction and concurrent demand. The desktop leg uses shared OpenViking. PR 9 adds gateway memory, queues, fan-out, recovery and automatic runner startup. Count actual desktop wakes and touches in both.

### Adapter cost check

The [Stage 2 benchmark](../scripts/bench-worker.ts) ran the actual intake and ledger examples on Linux amd64 through the private supervisor channel. The host test driver forwarded each proposed order. Each row covers ten fresh containers built from the same cached image and 100 warm requests. Times cover both sequential handlers. Every call used a new isolate. Cold timing includes container creation, readiness and dispatch. Registration, transpilation, external HTTP, authorization and SQLite commits are excluded.

| Container CPU cap | Cold median / p95 | Warm median / p95 | Median working set | Maximum peak |
|---|---:|---:|---:|---:|
| 1 CPU | 318 / 539 ms | 98 / 105 ms | 42.5 MiB | 61.8 MiB |
| 2 CPUs | 310 / 475 ms | 48 / 60 ms | 43.7 MiB | 61.7 MiB |

Use a two-CPU cap for the adapter pilot. Median cumulative cgroup throttling per trial fell from 1,837 to 89 ms. A separate one-CPU run measured 116 ms warm p95. Memory covers the runner container including Bun, measured 250 ms after its last order. The previous PSS measurements use another accounting method. With ten cold observations p95 is the maximum. Use the integrated results below for release comparisons.

### Integrated HTTP pilot

On 2026-12-20 the [Worker benchmark](../scripts/bench-worker-orders.test.ts) ran on the same Linux amd64 Docker host as the [desktop benchmark](../scripts/bench-worker-desktop.ts). Each Worker placement completed 20 cold and 100 warm trials. The order timings include loopback HTTP, authentication, grants, two fresh user isolates, broker dispatch and a disk-backed SQLite receipt. The single-handler baseline measures a ledger proposal through the adapter alone. The desktop served a minimal webhook ping after waking OpenCode and Computer with shared OpenViking already running. The workloads differ. Compare these paths as examples of what a caller waits for.

Latency in milliseconds and memory in MiB are p50 / p95. Cold starts include cached-image container creation for Workers and restarting stopped containers for the desktop. Creating the desktop for the first time took 69.35 seconds separately.

| Path | Cold | Warm | Idle PSS | Working set |
|---|---:|---:|---:|---:|
| Shared pair | 336.74 / 456.07 | 54.13 / 81.66 | 123.87 / 126.76 | 40.73 / 44.24 |
| Dedicated pair | 439.84 / 612.14 | 54.93 / 71.40 | 156.60 / 164.05 | 74.90 / 80.94 |
| Single proposal | 255.33 / 527.18 | 28.29 / 38.04 | 120.06 / 122.43 | 37.25 / 39.83 |
| Desktop ping | 11,506 / 22,817 | 54 / 93 | 369 / 371 | 297 / 298 |

The pair shared one runner or occupied two dedicated runners. Sharing saved 32.73 MiB of median idle PSS (21%). Samples cover all runner processes after a 250 ms pause, and the desktop after 12 seconds idle on three trials. Shared OpenViking used another 788 MiB PSS and 805 MiB working set independently. Control and its SQLite subprocess are excluded from runner memory. Working set subtracts inactive file cache from each container’s cgroup memory. PSS divides mapped pages among processes. Different accounting can put PSS above working set.

| Additional observations (ms) | Shared pair | Dedicated pair |
|---|---:|---:|
| Eight simultaneous requests, p50 / p95 | 231 / 423 | 182 / 320 |
| Total pool queue wait per request, p50 / p95 | 0.03 / 42.86 | 0.03 / 24.02 |
| Idle eviction at a two-second test setting, p50 / p95 | 2,277 / 2,439 | 2,158 / 2,209 |
| Reopen listener and storage in process, one order | 387 | 509 |
| Fresh Bun process through first receipt, one order | 952 | 1,236 |

The restart measurement includes copying the offline fixture, opening control, reapproving placement and starting the runner. The two-plugin paths reached depth two. All runners evicted to zero. The completed comparison had no denials or failed orders. Separate awake and sleeping tests observed zero unintended lifecycle dispatches, wakes, desktop starts, touches, page launches or desktop executions with and without login and online hooks. The tests used a simulated trusted proxy. They do not certify an external TLS deployment.

**Release remains on hold.** The completed comparison met the proposed latency and memory gates. During an earlier overlapping run under heavy disk pressure a shared cold order returned 503, dedicated warm p95 reached 118 ms and Docker cleanup timed out in a smoke trial. One late-created container required removal. The controller now allows 60 seconds for Docker creation or removal while the order deadline remains ten seconds. Disk had over 410 GiB free. Two desktop wakes took more than 22 seconds during heavy I/O. Repeat on the target host under sustained load before enabling ingress. Keep the verified `oneshot` policy. The earlier `per_worker` measurements retained guest state and are excluded from these release gates.

### Live room measurements

The [Stage 9 benchmark](../scripts/bench-worker-rooms.test.ts) ran on Linux amd64 with Bun 1.4.3, Docker 29.8.2 and local adapter 2 image `sha256:9c8008d08a19e0d39d707f1e4940a6f9de9a6dcda13abdd143141f13c49fdd13`. Two owner sessions shared the clients evenly. Each size used a fresh control process and SQLite database. The send timer stopped after every loopback client had the committed count and the sender had its receipt. Cold includes a new Supabase container using the cached image. Each of 20 cold commands was followed by five warm commands and idle eviction at a one-second test setting. Every handler was a new isolate. Queue time sums room and pool waits. Latencies below are p50 / p95 in milliseconds.

| Connected clients | Cold | Warm | Queue | Idle control + SQLite, MiB | With sockets, MiB | Paired change per socket, KiB |
|---|---:|---:|---:|---:|---:|---:|
| 2 | 249.19 / 608.19 | 29.07 / 43.85 | 0.03 / 0.36 | 73.84 | 74.06 | 43.50 |
| 8 | 407.69 / 1,024.08 | 37.76 / 60.52 | 0.03 / 30.91 | 68.25 | 69.27 | 106.13 |
| 16 | 492.74 / 988.48 | 28.47 / 70.45 | 0.03 / 41.43 | 75.12 | 76.16 | 72.75 |

The idle columns show median process PSS from five open/close cycles with no runner. They include the Bun test harness and in-process database. Client sockets run in a separate process. The last column is the median of paired differences divided by connection count. Allocator reuse and shared pages make these small differences noisy, including negative samples for two and eight clients. Avoid extrapolating a fixed cost per connection. The runs used a simulated trusted proxy.

**Release remains on hold.** All three fan-out runs above met the warm p95 target. A separate paced test with 16 clients returned an error near the minute boundary. A repeat delivered all 124 measured increments in 64.62 seconds (1.92/s) with 30.18 ms median and **327.78 ms p95**. The latter exceeds the 100 ms gate. The benchmark now checks exact runner starts and records transaction time through SQLite commit. Under host I/O pressure, a later eight-client run exceeded the ten-second eviction check after 72 successful commands. A separate cold attempt reached the ten-second command deadline and returned a retryable error.

A final paced run delivered all 124 measured commands to 16 clients in 64.51 seconds (1.92/s). It started the runner once. Warm end-to-end p50 / p95 was 29.44 / 189.65 ms. Across all 125 commands including the initial cold write, transaction p50 / p95 was 4.95 / 167.73 ms and queue wait was 0.03 / 0.04 ms. Investigate storage latency first. These percentiles describe separate distributions and cannot be subtracted to isolate runtime cost. Keep the durable commit before fan-out. Repeat the full verifier and timing pass on the target host under representative load before opening ingress.

**Capacity.** The gateway permits eight sockets per session, 16 per room and 32 per listener. Each room admits 120 commands per minute within a 240-command listener budget. Stage 16 replaces the original 4,096-row ceiling. Each installation now has 196,608 rows across all rooms, with 524,288 across control. The last 32 slots at each level are reserved for alarm resets. A single room sustaining two commands per second uses 172,800 rows per day. That leaves 23,776 ordinary slots for other activity if the installation starts empty and global space permits. Account for resets, other rooms and backlog before sizing a deployment.

### Stage 16 load checks

The [room store](../packages/db/src/worker-objects.ts) keeps each receipt and outbound batch together for at least 24 hours while the installation is retained. [Migration 0055](../packages/db/drizzle/0055_worker_room_usage.sql) backfills counts and maintains them transactionally. The [capacity test](../packages/db/src/worker-objects.test.ts) uses a simulated day and real SQLite indexes, fills 196,576 ordinary slots, reopens the database and verifies duplicate receipts, conflicts, alarm headroom and the exact expiry boundary. This exercises a full retention cycle without a day of continuous client traffic. See [storage and recovery](../images/worker/README.md#storage-and-recovery) for bounded cleanup, backpressure and rollback.

**Local load test · 2026-12-21.** Linux amd64, Bun 1.4.3, Docker 29.8.2 and cached Supabase image `sha256:8f4738a67d82a17b313742e01eebab3f00eb097839e51837e565a42d9109263e`. Each phase ran with a separate writer syncing 128 KiB roughly ten times per second in a 32 MiB ring on the temporary database filesystem. This simulates concurrent I/O. The desktop and order runs used an external writer with this pattern. The [room verifier](../scripts/verify-workers.ts) used the built-in `--rooms --pressure` option. The desktop run recorded 3,299 flushes (70.75 ms p95), the two HTTP placements 1,227 (13.05 ms p95) and the rooms 1,738 (14.10 ms p95). The host also ran development checks during part of the room run.

Each cell shows milliseconds at p95. Queue sums waits for the room, runner and ledger. Startup sums launches initiated by a cold request. The SQLite timer includes the write transaction through commit. Fan-out ends when control finishes notifying subscribers. Only end-to-end room timings include all clients receiving the batch and the sender receiving its receipt. Percentiles use different sample sets and cannot be added.

| Workload | Cold | Warm | Queue | Startup | SQLite | Fan-out |
|---|---:|---:|---:|---:|---:|---:|
| Shared HTTP | 343.25 | 63.19 | 26.63 | 290.08 | 13.09 | 0.02 |
| Dedicated HTTP | 519.92 | 62.30 | 28.56 | 464.46 | 8.34 | 0.01 |
| 2 clients | 525.44 | 47.68 | 0.05 | 472.06 | 14.36 | 0.30 |
| 8 clients | 305.44 | 43.10 | 0.05 | 272.20 | 13.89 | 0.51 |
| 16 clients | 426.77 | 46.54 | 0.05 | 371.10 | 15.40 | 0.91 |
| 16 clients paced | — | 45.40 | 0.04 | 306.38 | 17.49 | 0.73 |

The desktop baseline completed 20 wakes with p95 of 13,142.12 ms and median PSS of 371.61 MiB. After the duplicate delivery change, each HTTP placement completed 20 cold orders, 100 warm orders, one after reopen and eight concurrent orders without failure. Shared placement used 21 launches and dedicated used 42. The median idle runner PSS values were 123.63 and 156.83 MiB respectively. Both evicted to zero after every trial, with p95 of 2,295.53 and 2,343.85 ms at a two-second idle setting. A fresh control process also reopened a copy of each database and committed a new order after placement approval.

Each room size completed 20 cold and 100 warm commands with one-second idle eviction. The paced run started once and delivered all 124 subsequent commands in 64.504 seconds (1.92/s). Its startup column contains that single observation. No desktop activity was recorded in these Worker runs.

**Release remains on hold.** The repeat passed the numerical gates. An earlier dedicated smoke test overlapping desktop startup returned HTTP 503 on seven of eight concurrent orders. Two earlier room runs returned retryable errors on commands 111 and 116 with two and eight clients respectively. An awake desktop check also received a 503 during 16 simultaneous deliveries of one order. The [broker](../apps/control/src/workers/broker.ts) now lets only one delivery per grant and receipt dispatch at a time. Others independently recheck authorization and read the durable receipt. The strengthened check passed with the desktop awake and asleep, with and without wake-capable hooks. Each burst produced one dispatch through both plugins and one SQLite write. The exact cause of the earlier failures remains unresolved. Reproduce under concurrent desktop and disk activity, trace failures through dispatch and commit, and repeat on the deployment host before opening ingress. Keep the retry window and durability settings intact.

## What runs where

| Capability | Implementation and access | Desktop behavior |
|---|---|---|
| Standalone HTML, CSS, JavaScript and media | Website gateway serves an immutable build directly. No Worker starts. | Asleep throughout |
| Website API and live rooms | Explicit routes use the site’s scoped Worker and gateway bindings. | Asleep even on misses, denials and outages |
| Private plugin API | Named, versioned methods on a provider Worker. Control resolves and authorizes the exact binding. | Asleep throughout, including provider startup |
| Business data | Existing plugin SQLite, later Team Pack databases with current audience checks. Access is granted to the owning service. | Asleep |
| Durable Objects | Control owns each room, cart or reservation. SQLite holds state. A fresh handler processes an authorized command or alarm. | Asleep |
| WebSockets | Control handles upgrades, heartbeats, replay and fan-out. Only custom events require a Worker. | Asleep, including reconnect |
| Notifications, settings, storage | Control adapters for existing notification policy, declared config and new scoped app files. | Asleep |
| Mail, calendars, CRM | Worker provider plus approved HTTPS connector and host-managed OAuth. Dedicated protocol service if needed. | Asleep for supported APIs. Reauthentication may require the user |
| AI | Existing gateway for specifically granted inference reachable from control. | Asleep for independent providers. Desktop inference remains separate |
| Jobs and events | Host scheduler and persisted deliveries targeting a Worker handler. | Asleep unless a separately authorized bridge job is requested |
| Native apps, browser sessions, desktop files and agents | Explicit brokered operations with status and cancellation. | May need a wake. No implicit escalation |

### Call path and authority

1. Control authenticates the trigger, resolves an enabled installation and creates a bounded invocation. Pass only validated input. A Worker receives a typed `env` with named capabilities. It cannot select a user, raw URL, table owner, container, grant or execution mode.
2. Resolve private calls through the **control broker** by declared interface, major version and method, pinned to an approved provider. For the first release, `return env.LEDGER.record(order)` produces a bounded action request. The caller exits. Control validates the request against the caller's declared binding, starts the provider under its own identity and validates its proposed insert. Only control can write and return the receipt. Keep the SDK's `env` distinct from `Deno.env`. No plugin receives a provider address, reusable credential or live peer reference.
3. Bind each dispatch to account, installation ID, current `frameRevision`, immutable bundle digest, runtime configuration and trigger class. Control holds the opaque invocation ID, actor, exact call chain, allowed effects, deadline, remaining budget and wake policy. Match responses to their originating dispatch outside guest code. Recheck both ends after waiting, before an effect and before releasing results. A guest header, pool key or claimed identity grants nothing. End pending work on completion. Reject late, duplicate or ambiguous replies and retire the affected runner if attribution is uncertain.
4. An export has its own bounded effects. The owner may authorize intake to call ledger's write method without exposing ledger's DB credentials, raw SQL or read methods. Every hop needs an explicit grant. Deny widening any restriction, including wake policy. Pilot permits one private hop, one bounded write and no further delegation. Reject cycles. Apply the original restrictions to retries, queued work and future multi-hop calls.
5. Revoking a grant or disabling either side closes admission immediately. Cancel outstanding calls, invalidate cached handles and recheck work still in queues. An effect already admitted to SQLite or sent upstream may complete. Never promise cancellation undoes it. Recover uncertain outcomes by event ID.

### Shared runtime placement

Control selects placement when staging a deployment. The manifest may declare requirements, but cannot authorize sharing or relax isolation.

| Placement | Eligibility | Failure boundary |
|---|---|---|
| Shared | Explicitly grouped, mutually trusted local bundles for one account with compatible runtime and sandbox policies. Use this for the two pilot plugins. | One main service and container. A crash, memory limit or forced retirement can interrupt all members. |
| Dedicated | Trusted bundle requiring a separate process or resource budget. Use when sharing lacks approval and dedicated placement is authorized. | One container per account, installation revision and authority context. |
| Hardened, future | Untrusted, marketplace, Team Pack or agent-generated code stays blocked until a stronger sandbox is reviewed and implemented. | No downgrade to either pilot placement or the desktop. |

1. Key the shared container by account, operator-approved group, runtime and sandbox policy versions, and group generation. Maintain an immutable membership list. Give each process start a unique incarnation ID. Bind dispatches and replies to that ID and the group generation, and reject mismatches before committing effects. A new or changed member requires approval and a new generation. Never share across accounts. Reject unavailable placement instead of silently broadening it.
2. Only the trusted main service resolves a host-selected deployment to a fixed read-only bundle and `poolKey`. Derive the key from installation, digest, revision and authority context. Use a separate module graph per deployment. Reject cross-bundle imports, dynamic paths, network imports and guest-supplied options. Keep credentials and database files outside the container. V8 isolates share a native process, so group only plugins whose operators accept that risk.
3. Explicitly deny guest network access including loopback, filesystem access outside the sealed bundle, environment reads, subprocesses, FFI and system inspection. Disable npm and remote imports at runtime. Verify each restriction against the pinned [permission defaults](https://github.com/supabase/edge-runtime/blob/v1.83.0/crates/base/src/runtime/permissions.rs) and [worker options](https://github.com/supabase/edge-runtime/blob/v1.83.0/ext/workers/lib.rs). An empty `envVars` alone is insufficient.
4. The [pool implementation](https://github.com/supabase/edge-runtime/blob/v1.83.0/crates/base/src/worker/pool.rs) applies parallelism per key. Add bounded, fair queues in control per installation, process, account and instance. Within an installation, rotate fairly among ready object queues so a single busy room cannot monopolize its slot. Initial test settings are one invocation per deployment, four concurrent per process, 64 MiB per user worker and 512 MiB per container. Reserve headroom for the main service. Measure peak usage before adopting limits.
5. After 15 minutes without active or queued work, evict the process even if clients are connected to control. Tune this proposed timeout using the benchmark. On expiry, disable or upgrade, fence the old generation, stop routing to it and cancel or drain within a deadline. Rebuild eligible peers on demand. Revocation takes effect immediately even during draining. Audit affected peers and avoid automatic retries of uncertain effects.

### Pilot contract

The [consumer manifest](../examples/workers/intake/open-bot.plugin.json) binds a route to one declared import. The [provider manifest](../examples/workers/ledger/open-bot.plugin.json) declares the matching export, schemas and receipt effect. A binding is a request for access. Provider selection and consent live in the host.

```json
{
  "compatibility": { "minApiVersion": "1.3.0" },
  "files": [{ "name": "worker.ts", "source": "worker.ts", "exec": false }],
  "worker": {
    "entry": "worker.ts",
    "imports": [{
      "binding": "LEDGER",
      "interface": "orders.v1",
      "methods": [{
        "name": "record",
        "request": { "id": "string", "amount": "integer" },
        "response": { "receipt": "string" }
      }]
    }],
    "triggers": [{
      "kind": "webhook", "method": "POST", "path": "/orders",
      "binding": "LEDGER", "operation": "record"
    }]
  }
}
```

- **Ingress.** Reserve `POST /worker-hooks/v1/{userId}/{pluginId}/orders` for the pilot. Keep [legacy hooks](../apps/control/src/plugin-webhooks.ts) separate. Reject aliases, ambiguous encodings, query parameters, credentials in URLs, upgrades, async mode and oversized or non-JSON bodies. Require a random per-route secret in a dedicated header over HTTPS. Only the owner session with CSRF protection may create or rotate it. Show it once, store its digest and never pass it to the guest. Clearing it disables the route. Legacy [webhook management](../apps/control/src/plugins.ts) allows agent readback and cannot be reused.
- **Responses.** Apply bounds and rate limits before scheduling. Fail closed with opaque 404 for absent or unauthorized routes. Use 405 for wrong methods after authorization, 409 for conflicting events, 429 for throttling and retryable 503 with Retry-After for updates or capacity. Enforce `Cache-Control: no-store` even on errors. Control owns the response schema and headers. Never forward guest HTML, redirects, cookies, diagnostics or raw payloads. Never replay a POST on a slow start.
- **Persistence.** Require a stable sender event ID. Control constructs a key from the logical source installation, trigger and event ID, plus a fingerprint of canonical validated input for comparison. Keep the unique key and fingerprint in the ledger's business row across retries, restarts and upgrades. Use a constrained insert and compare on conflict inside the existing database worker. Preserve its transaction, change log and notification rules. Concurrent duplicates and retries after a lost response return the original receipt. Different input under that key gets 409. [Engine operation IDs](../apps/control/src/plugin-db-engine.ts) alone do not compare payloads. Scope this guarantee to the retained row. No exactly-once promise for external effects.
- **Owner experience.** Use a host-rendered, authenticated delivery view limited to current owner and authorized records. Read a bounded projection from control, independent of the public trigger. No page server, arbitrary SQL or guest scripts. The dashboard explains active, sleeping, paused, blocked and revoked states, which provider and methods are authorized, and which operations could wake Linux. A provider failure names the remedy privately.
- **Management.** For every approval, activation, binding change, rotation and revocation require an authorized human session, server-side ownership or operator checks and CSRF protection. The owner controls binding consent. Operator approval covers trusted bundle eligibility only. Refuse direct agent, page, Worker and desktop-token requests even when the navigation guard is bypassed.

## Delivery plan

Each numbered change is a reviewable PR or a small stack. After PR 1, runtime work and lifecycle design can proceed independently. PR 4 needs both. PR 5 is the first end-to-end user demo. Require PR 6 before enabling HTTP orders, and PR 9 before enabling stateful rooms. Keep future manifest fields unavailable until the corresponding host support ships.

The hosting work can branch from PR 3 once its artifact storage and activation logic support independent owners. PRs 10–11 can ship static sites without PRs 4–9. PR 12 also needs PR 6 for HTTP and PR 9 for live rooms. PR 13 implements checks to include with each hosting change. Git integration is a separate follow-up.

### 1 · Contracts and compatibility

- In [plugin-kit](../packages/plugin-kit/src/manifest.ts), add the optional `worker` section, typed import/export and bounded request/response schemas, methods, effects, triggers and a compatibility floor. Update [unknown fields](../packages/plugin-kit/src/unknown-fields.ts), [JSON Schema](../packages/plugin-kit/schema/open-bot.plugin.schema.json), permission summaries, normalized output, examples and SDK types together. Reject name collisions, unknown keys, missing payloads, executable or vendored entrypoints, unsupported capabilities and undeclared imports. Never execute code to validate a manifest.
- Allow `dashboard.database` for a validated Worker independently of the current page requirement. Keep page-only tab, shell, voice, message and frame checks intact. Pilot accepts a positive list of Worker-only contributions. Reject mixed desktop payloads until hybrid lifecycle support lands. Keep the Worker SDK free of Bun page-server dependencies.
- One pure route/service descriptor should drive validation, grants, dashboard, verification and CLI. The [static test command](../scripts/plugin-dev.ts) must validate Worker entries instead of taking the no-page skip. Retain the skip for genuinely headless non-Worker plugins. Fail closed on older hosts or when disabled. Marketplace submission and activation remain gated.

### 2 · Supabase Edge Runtime adapter and cost check

- **Pin the runtime.** Put start, invoke, cancel, retire and health under `apps/control/src/workers/`. Provision a versioned `supabase/edge-runtime` image by digest for each supported architecture, with an Open Bot supervisor and trusted main service. Record the runtime build, SDK and adapter revisions in the deployment. [Supabase labels standalone self-hosting beta](https://supabase.com/docs/reference/self-hosting-functions/functions). Gate upgrades on contract tests, including cancellation, permissions, offline startup and worker retirement. No downloads on first traffic.
- **Dispatch through the main service.** Run `edge-runtime start --main-service <trusted-directory> --ip 127.0.0.1 --port 9000 --policy oneshot --max-parallelism 1` inside the sandbox. Control supplies the approved artifact over private IPC. Resolve the fixed `servicePath` from that deployment. Use [`EdgeRuntime.userWorkers.create` and `worker.fetch`](https://github.com/supabase/edge-runtime/blob/v1.83.0/examples/main/index.ts) with bounded memory, soft and hard CPU limits, a worker lifetime and a separate invocation deadline. Start with `envVars: []`. Never copy `Deno.env.toObject()`, request headers, cookies, route secrets or host credentials into a user worker. Keep even the main service free of platform credentials.
- **Request handling.** Build a new internal `Request` with a fixed URL and only the validated body and allowed headers. In v1.83.0 call [`EdgeRuntime.applySupabaseTag(original, child)`](https://github.com/supabase/edge-runtime/blob/v1.83.0/ext/workers/user_workers.js) before `worker.fetch(child, { signal })`. This preserves the internal stream association. It grants no Open Bot authority. Fail closed if the adapter contract changes.
- **Transport.** Follow the [adapter container pattern](../apps/control/src/inference-adapter.ts). The supervisor connects private, framed control IPC to a loopback-only main service. Bind each request and its single response to a host-owned dispatch. Treat guest output as untrusted data, never protocol commands from logs. The first SDK supports a terminal action only. Reject awaited intermediate calls that require a live callback. Before adding them, prove an invocation-scoped authenticated channel works without giving guests ambient network access, reserve capacity for the whole call chain and test cancellation while the caller waits.
- **Isolation.** Apply the [placement rules](#shared-runtime-placement). Use a non-root container, read-only root, bounded scratch and runtime cache, dropped capabilities, no host or desktop mounts, no Docker socket, no published ports and no external network. Enforce aggregate CPU, memory, process count, execution time and output limits outside Deno. The watchdog must terminate the container even if its CLI exits.
- **Lifecycle.** Keep a capped warm pool with single-flight startup, idle eviction, backoff and per-account fairness. Reuse only the trusted main service within its approved group. Treat user workers as disposable. Keep durable data and request credentials out of module globals. Cancel on deadline, disconnect or revocation. Reap owned orphans on restart. Never automatically replay a write after worker retirement.
- **Security gate.** Limit the pilot to operator-approved trusted bundles. Treat agent-generated code as untrusted. Block untrusted, automated, Team Pack and marketplace deployment paths until a hardened sandbox such as a microVM has independent review and tests. Local origin and the runtime's user-worker boundary alone are insufficient.

#### Runtime smoke check

Tested the upstream [v1.83.0 image](https://github.com/supabase/edge-runtime/releases/tag/v1.83.0) on Linux amd64 using digest `sha256:4d50831a5151f3c35a984c0ff939051634b24800e5d9e1093efc3395d34746f2`. This is a tested candidate for the base image. Pin the final Open Bot image separately. Verify arm64 before enabling that architecture.

Two disposable containers ran as a non-root user with a read-only root, read-only test fixtures, temporary cache, loopback only and no published ports. After forwarding the internal request tag, the TypeScript handler returned HTTP 200 on both requests under each policy. A module counter returned 1 then 2 with `per_worker` and 1 then 1 with `oneshot`. On all four calls the guest reported that it could see neither the main service’s test variable nor the incoming authorization header. Add these assertions to the adapter tests. This smoke check covers dispatch only. The broker, sandbox guarantees, production packaging and performance still need verification.

### 3 · Immutable deployment and recovery

**Implemented in the internal pilot.** [Migration 0048](../packages/db/drizzle/0048_worker_deployments.sql) keeps immutable modules inside the control snapshot. The [deployment service](../apps/control/src/workers/deployments.ts) accepts trusted host decisions only. No public activation, service grants or business writes are exposed. [Lifecycle tests](../apps/control/src/workers/deployments.test.ts) cover interrupted activation, stale decisions, backup, recovery and offline execution. The pilot bounds retained bundle bytes. PR 4 adds a separate ledger reservation and a SQLite page limit.

- Separate authoring from serving. Existing [local checkout installation](../apps/control/src/plugins.ts) can wake Linux to read `--path`. Disclose that at authoring time. Use [revision snapshots](../apps/control/src/plugin-revision.ts) to freeze reviewed input, then stage a bounded, host-owned artifact. Start with a single reviewed TypeScript or JavaScript ES module plus the host adapter. Type-check at staging and run it offline against the pinned Edge Runtime. Use pinned, isolated build tooling for future dependency graphs, with allowlisted imports and no user build hooks. Bind approval to the staged module graph, adapter, runtime and declared access. Never reread a checkout on dispatch. Enforce per-installation and instance-wide disk budgets for staging, retained releases and ledger data. Reserve space before accepting new writes. Existing duplicate receipts must remain readable at quota. Never silently prune a business key to make room.
- Reuse install policy, review evidence, [recoverable receipts](../apps/control/src/plugin-install-receipts.ts) and the update lock. In [plugins-apply](../apps/control/src/plugins-apply.ts), separate payload ownership once for install, boot replay, re-enable, config sync and cleanup. Exclude Worker-only code from desktop tools, page startup, vault mirroring and desktop restore. Activation from a staged bundle, enable, disable and removal must work asleep.
- Add an additive, tested DB migration for deployment metadata, activation state, scoped grants and endpoint credential digests. Use the existing [revision triggers](../packages/db/drizzle/0046_desktop_frame_revision.sql) for invalidation. Keep stable storage owner, immutable code digest and revocable revision distinct. Validate the staged file first. Atomically persist installation, applied log and active descriptor with the final revision. Do not expose the existing split writes to dispatch. A failed stage leaves the last good release intact. Reconcile incomplete operations and unreferenced bundle files on startup.
- Invalidate old grants on upgrade, reinstall, disable, provider changes, credential rotation and restore. Re-enable requires fresh authority. Retire the old deployment and rebuild its group without stale bundles. Reject old replies even if a replacement uses the same address. Back up verified bundles and data consistently, restore paused, preserve longer-lived business keys, and never revive old grants or endpoint secrets. Integrate removal, reset and account deletion with existing retention rules. Test upgrades, downgrade safety and crash points.

### 4 · Broker, service registry and SQLite

**Implemented in the internal pilot.** The [registry](../apps/control/src/workers/registry.ts) checks one versioned order method. The [broker](../apps/control/src/workers/broker.ts) accepts trusted host decisions, runs both handlers and returns the committed receipt. [Migration 0049](../packages/db/drizzle/0049_worker_grants.sql) adds grant generations and storage reservations. The [broker tests](../apps/control/src/workers/broker.test.ts) exercise a cold burst of 16 copies in a shared Supabase process and a dedicated handoff under a one-process limit. Stage 5 exercises the route, credential validation and owner UI separately.

- Split pure authorization, live grant lookup, dispatch, process supervision and storage adapters. Avoid a generic internal HTTP proxy or a second web router. Use a sealed Worker caller alongside existing callers, never synthetic page, desktop or session credentials. Key discovery to the current account. Service replacement requires explicit rebinding.
- Extract the shared [plugin DB access path](../apps/control/src/plugin-db.ts) that resolves ownership and composes checks, queued operations, restore generation and change publication. Add the current invocation checks before queue admission, immediately before dispatch and after execution. Keep existing DB workers and cursor updates. Never give a guest DB file paths. Add the two-plugin fixture and test without any desktop present.
- Implement the bounded receipt operation in [the DB process](../apps/control/src/plugin-db-process.ts) and engine. Compare before generic operation-ID deduplication. Return inserted, replayed or conflict. Only an insert advances the cursor or publishes changes. Support cursor catch-up when a commit outlives its caller.
- Admit each hop against both its deployment and process budget. Release the intake slot before scheduling the ledger. Preserve the original deadline, identity, binding and cost budget across that handoff. Test a single available slot, saturated groups and cancellation. Return a bounded 503 before a write if capacity runs out. A timeout after dispatch requires a receipt lookup.
- Exercise contracts with a fake runner, then the same fixtures in shared and dedicated processes. Include simultaneous requests for different accounts, late replies, revoked providers, stale revisions, failed and ambiguous commits, mismatched schemas and a malicious request for a disallowed effect.

### 5 · Route, dashboard and author experience

**Implemented in the isolated pilot.** The [listener](../apps/control/src/workers/http.ts) accepts exact proxy and owner configuration from the harness. The [owner panel](../apps/web/src/WorkerPanel.tsx) runs in **Config → Workers** (`/config/workers`). Plugins and Public access link to it for administrators. The [listener tests](../apps/control/src/workers/http.test.ts) exercise real Supabase dispatch and private SQLite receipts. The [dashboard tests](../apps/web/src/worker-panel.render.test.tsx) use simulated responses. Normal startup stays closed. See the [pilot guide](../images/worker/README.md#authenticated-order-pilot) for required proxy behavior and limits.

- Register the new handler in [server dispatch](../apps/control/src/server.ts) before any desktop acquisition. Keep the handler thin. Preserve existing authentication, secret, WebSocket, cache and retry behavior on every legacy route. A missing Worker never reaches the desktop path.
- Use the dedicated [Workers page](../apps/web/src/Workers.tsx) with host-rendered status, approvals, rotation, revocation and receipt inspection. Show shared or dedicated placement, current deployment, idle status and any restart affecting peers. List Workers separately from public Bun pages, with independent status, wake messaging and empty states. Worker-only accounts must see their endpoints even when the pages list is empty. Use existing language and accessibility conventions. Avoid [page-backed tabs](../apps/web/src/plugin-tabs.tsx) and the [page proxy](../apps/control/src/plugin-pages.ts) for Worker status and reads. Block agent navigation and mutation of owner-only grants. No automated probe may submit a real order.
- Extend `ob-plugin` validation, doctor, test, status and creator guidance. Clearly separate static checks from explicit sandbox runs. Show routes and missing permissions without revealing credentials. Ship both example plugins with a reproducible walkthrough.

### 6 · Pilot verification and release

**Implemented for the isolated HTTP pilot.** See the [operator guide](../images/worker/README.md#release-verification) and [measurements](#integrated-http-pilot). The [release checklist](#pilot-release-checklist) remains mandatory. Keep normal installation and ingress disabled until the pressure failures are resolved and the production proxy and lifecycle integration have been verified.

- Add a repeatable isolated verifier and a benchmark alongside [the existing desktop benchmark](../scripts/bench-desktop-boot.sh). Use disposable users, images already present, real Docker, stub providers and no live account data. Measure fresh container to first receipt, warm main service with a fresh user worker (pilot), optional worker reuse (test only), idle eviction, cold control restart and simultaneous demand separately. Test both the single-handler baseline and the two-plugin path.
- Record p50/p95 first successful response, PSS and container working set, active and idle runners, denials, queue time, service call depth, blocked wakes and **actual desktop starts and touches**. Audit deployment, trigger, grants, invocation IDs and outcomes. Exclude secrets, raw payloads and guest-supplied log fields. Bound retention. Recheck results with the same two plugins sharing one process and running in two dedicated processes and a shared OpenViking installation.
- Proposed gates on the same host for small local receipts are warm `oneshot` p95 below 100 ms, cold p95 below a measured sleeping-desktop p95, and shared idle PSS below both the dedicated pair and the awake desktop. Run at least 100 warm orders, 20 cold pairs per placement and 20 successful desktop wakes before comparing tails. Report failures, disk pressure and cold-container costs separately. The three successful desktop trials above are insufficient for that gate. Zero unintended desktop starts, touches or page spawns is mandatory.

### 7 · Durable Objects in Open Bot

The [Stage 7 pilot](../images/worker/README.md#durable-room-pilot) implements one closed namespace, [rooms.v1](../examples/workers/room-counter), with a dedicated on-demand placement. Control accepts the owner’s commands through the protected pilot listener. The [coordinator](../apps/control/src/workers/objects.ts) serializes work per room and the [private store](../packages/db/src/worker-objects.ts) persists state, receipts, batches and alarms. Migration 0050 ships with the pilot. Stage 8 adds socket transport. Stage 9 gates release.

The following requirements apply to the coordinator and future extensions. This is an Open Bot SDK contract inspired by [Durable Objects](https://developers.cloudflare.com/durable-objects/). It runs on the existing host without a Cloudflare account. Start with a single control writer. Refuse a second active writer until durable leases and fencing have been tested.

- **Identity and access.** Add versioned object namespaces to the manifest, generated types, schema, static validator, CLI and approval UI together. The helper `env.ROOMS.getByName(roomId)` resolves an opaque reference. Control binds the owner, stable installation ID, declared namespace and validated entity key. A key selects an entity within an authorized scope. Require explicit room membership and method grants on every call. Bind execution to the current approved revision while preserving object identity across approved upgrades. A reinstall gets a new installation identity.
- **One writer per entity.** Serialize commands, socket events and alarms for the same key in a bounded queue. Allow unrelated keys to progress within the runtime limits. For an authorized command, look up its receipt before starting Supabase. On a miss, read a versioned snapshot, run a fresh handler with bounded input, and validate its proposed changes. Keep SQLite transactions short and entirely inside control's storage layer. Hold no transaction across a Worker invocation. Reject stale versions, stale revisions and restore generations at commit.
- **Commit and replay.** Use private host-managed SQLite tables separate from guest-queryable plugin tables. Scope receipts by entity, actor, membership period and event ID. Compare a fingerprint of the command and validated input. Recheck the receipt inside the transaction to handle races. Atomically record state, receipt, alarm changes and one bounded outbound batch per increasing sequence. Only then acknowledge or broadcast. Identical retries return the original receipt. Conflicting input fails. Recover committed events after a crash via the durable log. Clients apply the whole batch atomically before advancing their cursor. Discard partial frames and deduplicate complete batches by sequence. Retain receipts for the documented retry window. Never use a guest-supplied sequence as authority.
- **Alarms.** Persist one replaceable alarm per entity with a due time, generation and delivery ID. Store the authorizing installation revision, grant ID, initiating principal and permitted effects. Execute as the installation under that explicit alarm grant, independent of any browser session. Pause stale or revoked alarms until explicitly reauthorized, including after re-enable. A control scheduler scans due records after restart and submits them through the same queue. Recheck grants, cancellation and generation before execution and commit. Retry with the same ID, bounded backoff and a visible failure state. A superseded delivery cannot overwrite a newly scheduled alarm. Keep irreversible external effects out of the first handlers.
- **Lifecycle.** Cap state bytes, object count, queued work, alarms, event retention and storage per installation. Reject new writes at quota while preserving duplicate lookup. Ship additive migrations, bounded upgrades and backup tests alongside [plugin database backups](../apps/control/src/backup-plugin-db.ts). Restore paused with a new generation. Pause alarms and revoke access on disable. Delete data on account deletion and apply explicit retention rules on uninstall. Never expose stored content through operational logs.

### 8 · WebSocket gateway and live rooms

The [Stage 8 pilot](../images/worker/README.md#live-room-pilot) implements the [live room example](../examples/workers/README.md#live-room-with-two-sessions) on the existing single writer. The [gateway](../apps/control/src/workers/room-gateway.ts) holds connections while Supabase is absent. The [feed](../apps/control/src/workers/room-feed.ts) replays up to 128 committed batches and uses a current projection for older cursors. Both pilot switches and a reviewed WebSocket declaration are required. The public server remains closed pending the release checklist.

Keep a dedicated socket kind in [control's Bun server](../apps/control/src/server.ts) before any desktop acquisition. Dispatch room open, message and close callbacks separately. Bypass the dashboard event hub, desktop activity tracking, `updatePluginPresence` and `dispatchPluginLifecycle`. Keep existing dashboard, terminal, page and public webhook paths unchanged. Only control accepts the WebSocket upgrade. [Supabase function sockets](https://supabase.com/docs/guides/functions/websockets) depend on worker lifetime. Control can keep the connection while the runner is absent, similar to [WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/).

1. Declare the route, object namespace, inbound commands and outbound event schemas in the same descriptor as the SDK. Use two sessions of one owner in a trusted, host-rendered room demo. Keep guest JavaScript off the dashboard origin. Gate cross-account rooms on separate membership management and review. Validate origin, live session, installation, room membership, protocol version and connection limits before upgrade. Resolve the room on the server and bind the socket to its authorized identity. Forbid ambient desktop tokens, URL credentials and arbitrary topic selection.
2. Keep opaque connection IDs and bounded subscription metadata in control. Handle heartbeat, membership tracking and authorized delivery of committed events locally. Never expose a raw socket or session to a guest. Recheck access before accepting messages, admitting queued work and sending live or replayed data. Close affected sockets and discard pending sends on logout, expiry, revocation, restore or revision change.
3. For a custom command, validate size, schema, rate and sender event ID before scheduling. Resolve retries through PR 7 first. For fresh work, coalesce concurrent starts of the approved runtime. Pass a bounded event and snapshot to the object handler. Control validates the returned mutation and broadcast requests, commits through PR 7 and fans out to authorized subscribers. A full queue or failed startup returns a retryable error without acknowledging the write or starting Linux.
4. On reconnect, authenticate again. Bind the resume cursor to account, installation, room, restore generation and continuous membership period. Enforce a server-side history floor from the latest grant. Expired history or changed authority requires a fresh authorized projection with a new cursor. Never return private object state. Buffer live batches during bounded replay and deduplicate at handoff. [DB change notices](../apps/control/src/db-events.ts) are in-memory hints. Recover from the durable log.
5. Cap connections, frame size, queue bytes, replay and fan-out. Disconnect slow consumers with a resumable error. Publish a client retry contract covering backoff, event IDs, receipt retention and snapshot recovery.
6. Ship a two-client room example and owner-visible controls for connections, alarm status, backlog and forced disconnection. Default to hibernation with fresh handlers. Evaluate adaptive reuse or dedicated resident handlers for high-rate rooms only after measuring queue latency, fairness and cross-request state risks. Never let a client select residency.

#### Example room exchange

Control binds the authenticated connection to one room. The client supplies a command and a stable event ID. The server selects the plugin, principal and object key. The following JSON shows an increment, a committed batch and a resume request on the next connection. The cursor stands in for the opaque value returned by control. The separate receipt and connection handshakes are omitted.

```json
[
  { "type": "increment", "eventId": "evt-42", "amount": 1 },
  { "type": "batch", "sequence": 18, "events": [{ "type": "count", "value": 7 }], "cursor": "cursor-18" },
  { "type": "resume", "cursor": "cursor-18" }
]
```

After the first frame, the handler proposes a change from six to seven. Control commits the update and sends the second frame to each authorized client with its own opaque cursor. The sender can receive the batch before its receipt for `evt-42`. A client that applied the batch sends the third frame on reconnect. A client that missed it resumes from the preceding cursor. If only the receipt was lost, retrying `evt-42` returns the saved result and leaves the count at seven.

### 9 · Room verification and release

**Implemented in the isolated pilot.** Follow the [operator checks](../images/worker/README.md#room-release-verification) and review the [measurements and limits](#live-room-measurements). The first release supports sessions of one approved owner and a single control writer. Normal startup and public installation remain closed.

Run the room with a real gateway, broker, SQLite and pinned runtime. Keep the desktop stopped. Repeat the PR 6 no-wake checks for the complete session, including alarms, replay, logout and recovery. Install a wake-capable online hook. Verify zero room-triggered lifecycle dispatches, starts and touches across connect, reconnect and close.

| Scenario | Required evidence |
|---|---|
| Eviction and automatic start | Two clients issue concurrent increments and see the same ordered results. Evict the whole runner. Both heartbeats succeed with zero runner starts. An identical retry returns the original receipt and conflicting input is refused, both with zero starts. A new custom message starts one replacement and both clients receive the next sequence without reconnecting. |
| Recovery | Kill control after commit and before broadcast. Reconnect, replay and retry the same ID. Observe one mutation and no missing sequence. Interrupt a multi-event batch mid-frame and resume without loss or duplication. Test expired cursors, stale workers and backup restore. Duplicate or superseded alarms must have no extra effect. Re-enable alone cannot resume a revoked alarm. |
| Access and overload | Deny a foreign origin, account, room, stale session and revoked subscriber during queued delivery. Exercise malformed frames, slow readers, oversized broadcasts, saturated rooms, disk exhaustion and cancellation. Flood one room while another in the same installation makes progress. Revoke and regrant membership. Old cursors, pre-grant events and private snapshot fields remain inaccessible. |
| Cost and latency | Record idle PSS including control and DB, incremental memory per connection, queue delay, cold first message, warm p50/p95, sustainable messages per second and fan-out at increasing room sizes. Establish and publish supported limits before rollout. |

### 10 · Standalone website hosting

**Stage 10 pilot.** See the [operator guide](standalone-sites.md), [sample](../examples/sites/field-notes/open-bot.app.json) and [listener tests](../apps/control/src/sites/hosting.test.ts). Control uses migration 0051 for site-owned snapshots with separate quotas, immutable files, promotion history and paused backup recovery. It shares the control database and backup path with Worker deployments. Static sites have their own owner and grant checks and no plugin or runner dependency. The CLI can upload drafts. The owner uses the dashboard to preview and promote. Stage 10 restricted private viewing to the owner. Stage 11 extends live sites to invited accounts. Public assets revalidate on every use, including fingerprinted files, so that a change to private access takes effect on the next request.

**First release goal.** Publish a prebuilt website to a dedicated HTTPS origin. Shut down the authoring desktop, remove the checkout, stop Supabase and restart control. A visitor can still load the site without an Open Bot account. A site needs an owner in Open Bot, but no plugin installation, marketplace listing, dashboard frame or desktop page server.

Add **Hosting → Sites** to the dashboard. The owner creates a site, uploads a build, reviews it at a private preview URL, chooses its audience and explicitly promotes that revision. Show the live URL, active revision, domain and certificate status, recent failures, storage, traffic and rollback controls. Use the same management API for the [upload CLI](../scripts/ob-site.ts). Scope deploy tokens to one site and distinguish preview upload from production promotion. A desktop agent may prepare a build. Granting access, connecting a domain and making a site public require authorized owner actions.

#### Website project contract

Introduce a versioned `open-bot.app.json` at the project root. Keep it separate from the plugin manifest. A static project needs only this file and the built files under its assets directory.

```json
{
  "version": 1,
  "name": "field-notes",
  "assets": "./public"
}
```

Here `version` selects the manifest format. Control assigns a stable site ID independent of its display name, hostname and build digest. Normalize sites and plugin-hosted apps into the same immutable deployment, placement, quota and grant machinery, with distinct owner keys for each kind. Use the site ID and its own revocable revision for dispatch checks. Static deployments have no runner placement. Never synthesize an installed plugin row. Keep domain ownership, audience, secrets and production grants outside source control.

- **Build and upload.** Accept an authenticated, bounded archive of prebuilt output from a browser or CLI. A static build may come from any framework. Run no package scripts or repository code in control. Extend the staging and backup mechanisms from PR 3. Validate a closed schema and a canonical file inventory. Reject traversal, links, devices, collisions, oversized expansion and missing entry files. Treat the assets directory as publishable content. Exclude the project manifest, server code, credentials, dotfiles and source maps from public output. Show the exact file list before promotion. Enforce per-site and instance limits on file count, expanded size, retained revisions and preview lifetime.
- **Serve.** Use a dedicated site listener and hostname registry separate from dashboard routing. Serve GET and HEAD from immutable files with appropriate content types, ETags and conditional responses. Revalidate HTML. Cache fingerprinted assets by site and digest. Never share private responses through public caches. Support directory indexes and an opt-in `spaFallback` for HTML navigations to client routes. Missing scripts, images, reserved API paths, denied routes and upgrades never fall back to HTML.
- **Activate.** Keep builds immutable and switch the active revision atomically after validation, authorization and readiness checks. Pin each request to one revision. A failed upload or promotion leaves the previous site live. Keep a bounded history and retain assets for in-flight requests. Rollback switches code and assets together after rechecking grants and storage compatibility. It cannot undo data writes or restore revoked credentials.
- **Preview.** Assign an isolated, expiring origin per preview with an explicit viewer allowlist and separate test bindings. Default to no production data or effects. An unguessable URL alone grants nothing. Never reuse a preview origin for another deployment. Reject service worker script requests on preview and pilot origins to keep stale scripts from controlling later releases.

### 11 · Domains, HTTPS and visitor access

**Implemented pilot.** See [operator setup](standalone-sites.md#operator-setup) and [private viewers](standalone-sites.md#private-viewers). Setup and [Compose](../deploy/compose.yml) default hosting to off. Compose uses separate Unix sockets for the operator’s TLS proxy. The proxy issues and renews certificates. Control checks the exported leaves, unique reservations, site-specific TXT proof and exact CNAME. Migration 0052 stores reservations, account grants and bounded audit records. After restore, reauthorize domains and viewers. A separate visitor sign-in issues a single-use code without a dashboard session or desktop hooks. The following requirements also apply to future dynamic routes and sockets.

Reserve a registrable domain separate from the dashboard, sign-in and plugin frame origins for platform-hosted sites. Keep `OPEN_BOT_PUBLIC_URL`, `OPEN_BOT_PAGES_ORIGIN` and the existing [dashboard redirect rules](../apps/control/src/origin-guard.ts) unchanged. Only the site listener may serve uploaded content.

1. **Platform URLs.** Provision an exact site hostname under the hosting domain. The operator points DNS and a TLS-terminating proxy at the dedicated listener. Route only verified active hosts. Require the trusted edge to check TLS server name against request authority, preserve the validated host and strip untrusted forwarding headers. Unknown, ambiguous, disabled or mismatched hosts fail closed with no dashboard redirect. Test without a public DNS provider using local hostnames and a test CA.
2. **Custom domains.** The owner requests a hostname. Normalize and reserve it uniquely, reject protected names, wildcards and conflicts, then require a fresh site-bound DNS TXT proof and correct DNS routing. Use the operator's TLS proxy or an [ACME integration](https://letsencrypt.org/docs/challenge-types/) for certificate issuance and renewal. Keep ownership proof separate from certificate issuance. Activate only after both succeed. Display pending, active, renewal failure and suspended states. Recheck domain ownership periodically and on transfer. Suspend on lost proof or expired TLS. Detach routes, terminate sessions and sockets, invalidate caches and require a new proof before reassignment.
3. **Visitor identity.** Support public reads and restricted sites. Default new sites to private. Check access before serving assets, including cache hits, and before every dynamic dispatch or upgrade. Exchange a single-use, audience-bound login code for a site-scoped [host-only session cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie) with Secure, HttpOnly and an appropriate SameSite policy. Never expose an Open Bot session to a site. Use a dedicated sign-in flow that skips desktop login hooks. Require exact origins, CSRF protection for authenticated changes and explicit CORS rules. Apply rates, request-size limits, security headers and bandwidth budgets per site.
4. **Public boundary.** Keep dashboard APIs, administrative endpoints, internal plugin services, desktop proxies and host secrets unreachable on site origins. The gateway owns routing, cookies, redirects and response headers. Keep uploaded scripts out of dashboard and sign-in origins. Limit management to the authenticated dashboard and scoped deployment credentials. Audit promotion, access changes and domain transitions without logging tokens or visitor payloads.

### 12 · Dynamic websites and live connections

**Implemented in the isolated pilot.** See the [operator walkthrough](standalone-sites.md#dynamic-site-pilot), [mixed project](../examples/sites/field-notes-live/open-bot.app.json) and [integration tests](../apps/control/src/sites/hosting.test.ts). Migration 0053 separates private source from visitor files and retains site notes, a durable main counter and 128 events per site. An operator pins each revision, digest and audience. The pilot supports bounded JSON, a site-wide read-only notes binding and member-only increments. Idle eviction leaves sockets with the gateway. Static hosting remains independent. Normal startup rejects dynamic uploads and promotion pending the Stage 6 and 9 gates. Server-rendered HTML and broader bindings remain future work.

The following mixed site serves a built SPA, a JSON endpoint and a live room. A site with just a Worker and declared routes can also serve an API without an assets directory. The Stage 1 plugin schema stays unchanged.

```json
{
  "version": 1,
  "name": "field-notes",
  "assets": "./dist",
  "spaFallback": true,
  "worker": {
    "entry": "./src/worker.ts",
    "routes": [
      { "method": "GET", "path": "/api/notes", "handler": "listNotes", "access": "public" }
    ]
  },
  "bindings": {
    "DB": { "kind": "sqlite", "access": "read" },
    "ROOMS": { "kind": "durableObject", "namespace": "rooms" }
  },
  "sockets": [
    { "path": "/live", "binding": "ROOMS", "access": "member" }
  ]
}
```

- **Dispatch.** Resolve host, active revision and visitor first. Match exact socket and HTTP routes before assets, then optional SPA navigation fallback. Reserve `/api/` for declared site APIs and `/live` for upgrades. Reject ambiguous routes, unsupported methods, conflicting asset names and undeclared bindings during staging. Return an error for an unavailable Worker route. Static files remain available during a runner outage. Never route a miss to the desktop.
- **Execution.** Require PR 6 and the shared-runtime placement checks before enabling dynamic sites. Start with approved, bounded JSON handlers. Use the site ID and revision in the placement key. Require explicit approval to share a process with other trusted sites under the same owner. Keep public site code out of plugin groups. Add server-rendered HTML on the site origin after testing response limits, streaming cancellation and cache isolation. Accept only builds compatible with the pinned runtime. Native servers and arbitrary Node.js processes are outside this deployment model.
- **Bindings.** Bind the exact site revision, route, audience and allowed effects to the broker. Route access can narrow the site audience. It can never widen it. An anonymous visitor may invoke only explicitly public operations on a public site. Never act with the owner's ambient rights. Scope SQLite, objects, files and logs to the site. Keep production secrets in the vault and prefer brokered operations. Mail, AI and plugin services require their own grants and cost limits. Public traffic cannot wake a desktop.
- **Live rooms.** Require PR 9 plus site-specific visitor membership and replay checks. The gateway owns connections and heartbeats. A message requiring site logic can start the approved site Worker. Bind subscriptions and replay cursors to site, host, membership and room. Reauthorize or disconnect on promotion, revocation and domain changes. No open socket alone keeps Supabase running.

### 13 · Hosting operations and release checks

**Implemented for archive deployments.** The [local verifier](../scripts/verify-sites.ts) checks the [required evidence](../scripts/site-gates.ts) for each gate below. Run the [operator walkthrough](standalone-sites.md#hosting-operations-and-release-checks) with a reviewed image to include both real Supabase tests. The default run covers static delivery, isolation and recovery only. Both paths leave release flags unchanged.

The owner dashboard shows storage, bandwidth, static response times, cache revalidation, active sockets, Worker starts, calls, queue time and denials. The pilot caps each site at 120 dispatch attempts and six cold starts per minute. Queue authorization runs before eviction or spending and again after startup. Recovery checks cover a full SQLite database, concurrent promotions, interrupted uploads, stale sessions, retired builds and incompatible bindings. A static maintenance build stays available for rollback.

**Local evidence, 2026-12-21.** The static run passed 109 checks and identified the two Docker cases as skipped. The Linux amd64 run with the pinned Supabase image passed all 111 tests. For the 33-byte SPA fixture over HTTP loopback, curl received the first byte in 0.475 ms on the first request. The next 30 requests measured 0.084 ms median and 0.121 ms p95. This measures a running static listener. Public DNS, network and TLS overhead and Worker startup require separate measurements.

Apply each gate below before enabling the corresponding feature. Ship archive deployment first. Add optional Git deployments later through a read-only repository connection, verified delivery IDs, pinned commits and isolated builds with resource and network limits. Pull requests produce private previews. Require separate promotion authority for production. Never inject production bindings into builds. A failed build cannot change the live revision.

| Release gate | Evidence required |
|---|---|
| Static site, PRs 10–11 | Publish plain HTML and a built SPA from outside the desktop. With no runner image and no checkout, verify deep links, HEAD, conditional GET, missing assets, private access and cold control restart. Count zero runner starts and desktop starts, touches and page spawns. |
| Host and identity isolation | Use two owners, sites and previews. Refuse invalid archives, spoofed hosts, duplicate domain claims, stale DNS proof and invalid certificates. Test cookie isolation, cached private assets after logout, removal and reattachment. No request reaches dashboard or desktop routes. |
| Dynamic site, PR 12 | During a runner outage, assets work and a declared API fails explicitly. Verify scoped database reads, denied writes, absent secrets, quotas and zero desktop activity. |
| Live site, PRs 9 and 12 | Keep room connections through runner eviction. Revoke membership mid-session, reject stale cursors and require fresh access on reconnect. |
| Deployment recovery | Race promotions, interrupt uploads, fill the disk, revoke access mid-request and roll back across incompatible data versions. Restore paused, reverify hostnames and reauthorize bindings. Test that expired previews and retired builds cannot reclaim traffic. |

Measure static time to first byte, cache hits, bandwidth, storage, active connections, Worker cold starts, queue time and denials by site. Set retention and spending limits before general access. Keep visitor data out of routine metrics. Test the gates with local infrastructure before offering operator-managed public domains.

## Production readiness

Stages 14–23 move the private pilots toward an opt-in release. Each stage has an exit check. [Stage 19a](#19a--worker-and-binding-end-to-end-tests) adds a shared end-to-end suite for every Worker binding. A stage can land with traffic disabled. The [HTTP](#integrated-http-pilot) and [room](#live-room-measurements) release holds still apply. Static hosting remains independently configurable.

### 14 · Integrate the pilot with main

**Integration branch.** Preserve the released chat renderer contract and its migration while carrying forward the Worker and site work. Keep the existing homepage, agent skills, desktop plugins and team workflows. Run security, steering and code quality reviews against the combined tree.

- **Plugin contract.** Preserve desktop renderer validation at 1.2.0, dependencies from 1.3.0 and services from 1.4.0. Require an explicit Worker declaration and authoring mode for the isolated 1.3.0 contract. Reject mixed renderer and Worker declarations, older Worker manifests, and ordinary Worker installation or publishing even if a caller lowers the API floor. Keep setup requests inert. Neither a new schema nor a successful static check authorizes execution.
- **Database.** Keep main’s [0047 renderer migration](../packages/db/drizzle/0047_chat_renderer_files.sql) and its timestamp. Worker deployments, grants and rooms now use 0048–0050. Sites, domain access and site programs use 0051–0053. The migrator tracks the latest timestamp. Early pilot databases replay compatible additive steps. Later pilot databases can skip 0047, so [0054](../packages/db/drizzle/0054_worker_api_transition.sql) installs the missing renderer storage and cleanup triggers idempotently. Never edit a deployed migration journal by hand.
- **Upgrade.** Stop pilot listeners and runners, back up control and private ledgers together, and test restoration on a copy. Ship the merged schema, control, plugin-kit, web and seed files together. Run `bun run images && bun run update` for the desktop refresh. Migration 0054 pauses previous Worker installations and invalidates grants, endpoint credentials, pending candidates and room authorization. It preserves installed bundles, ledger records, counters, receipts and site content. Change the checkout's Worker API floor to 1.3.0, repeat council review, restage and obtain fresh owner grants in the isolated pilot. Never rewrite a frozen approval or reuse an old credential.
- **Exit.** Verify fresh databases, renderer-only databases and every prior pilot migration boundary, then reopen each database. Check renderer cleanup, unchanged ordinary installs and site content, paused old authority and no repeat rotation. Run the manifest, Worker, hosting, agent and renderer suites, docs build and workspace typecheck. On rollback keep migrations and triggers, leave incompatible deployments paused and follow the [downgrade procedure](../images/worker/README.md#stop-or-downgrade).

### 15 · Production supervisor

**Implemented with production ingress closed.** The [supervisor](../apps/control/src/workers/supervisor.ts) takes a Linux instance lease before restore and checks storage and owned runners before admission. An explicit request and a separately provisioned image ID enable a bounded, disposable Supabase probe. The service shares the existing pool and cancellation limits. SIGINT and SIGTERM close admission and wait for outstanding cleanup. Only the isolated listener can supply the trusted owner and proxy. A restart requires fresh placement approval. See [operator steps](../images/worker/README.md#supervisor-readiness).

**Exit checks.** Run `bun --no-env-file scripts/verify-workers.ts` with the reviewed `TEST_WORKER_IMAGE`. Cover competing controllers, missing images, failed recovery and removal, cancellation, idle eviction, timeout, restart after SIGKILL, closed public HTTP and WebSocket paths, independent feature switches and zero desktop wake. Keep the release holds for sustained load and isolation.

### 16 · Storage and sustained load

Implemented in the isolated pilot. [Stage 16 load checks](#stage-16-load-checks) cover queue wait, startup, commit and fan-out. Require the [performance gates](../scripts/worker-gates.ts) on both placements under representative target-host load. Keep commit before acknowledgement. Require zero failed orders, warm HTTP and room p95 below 100 ms, idle eviction and at least 1.9 commands/s across a minute boundary with 16 clients. Keep ingress closed while failures remain unexplained.

### 17 · Isolation and resource limits

**Implemented in the isolated pilot.** The [shared resource manager](../apps/control/src/workers/resources.ts) limits one control process to four containers and one owner to two across site and plugin pools. Reservations cover startup, idle and removal. Keep dedicated placement by default and allow only explicitly approved same-owner groups on one surface. Each handler uses a fresh isolate. See [limits and verification](../images/worker/README.md#isolation-and-resource-limits) for CPU, memory, concurrency, output and network policy.

**Local evidence · 2026-12-21.** With the Stage 16 Supabase image and concurrent disk writes, the [HTTPS test](../scripts/worker-isolation.test.ts) used a disposable Nginx 1.24.0 proxy. Revoking the grant after the provider returned and before the broker committed left the ledger unchanged. The second owner's website continued serving. Four dedicated runners across two owners each reported a two-CPU quota, 512 MiB memory, zero swap and 100 PIDs. CPU pressure failed the affected call while another owner continued. Separate tests covered memory exhaustion, oversized output, queue saturation, shared group revocation, cross-pool contention and pending removal.

The [desktop verification](../scripts/worker-no-wake.test.ts) passed awake and asleep on two runs. A run between them overlapping workspace type checks returned HTTP 503 during the awake burst of 16 identical orders. The cause is unresolved. On failure the verifier now reports the response status, dispatch depth, startup, queue and commit timings for the burst. It never resubmits the order.

**Release remains on hold.** These checks cover a single controller with local trusted fixtures. They do not certify hostile code, multiple controllers or a production TLS deployment. Keep the [Stage 16 load hold](#stage-16-load-checks). Check the target proxy and repeat the [release checklist](#pilot-release-checklist) before admitting new callers.

### 18 · Owner deployment lifecycle

**Implemented in the isolated pilot.** The [owner workflow](../images/worker/README.md#owner-deployment-lifecycle) accepts a two-file upload matching a closed council or captures the reviewed desktop checkout. The admin owner approves the exact bundle before the private probe and again before deployment. The [dashboard](../apps/web/src/WorkerPanel.tsx) exposes status after lost replies, staged discard, rotation, pause, resume, rollback and permanent deletion. Agents prepare reviewed authoring files and static reports only.

Rollback exchanges the two approved releases atomically and keeps installation data. Activation, rollback and resume require fresh authorization for the new revision. The intake secret identifies the webhook audience. Grants pin the same account, consumer and provider revisions and destination method. Only owner sessions can join granted rooms. The [lifecycle tests](../apps/control/src/workers/lifecycle.test.ts) cover stale confirmations, dropped acknowledgements, interrupted promotion and cleanup. Keep the Stage 16 and 17 release holds. Production routes stay closed.

### 19 · Worker SDK and brokered APIs

**Implemented in the isolated pilot.** The [Worker SDK](../images/worker/README.md#typed-webhooks-and-private-services) separates a typed POST from one private versioned method and one scoped receipt insert. Control owns header verification, grant checks, replay and the SQLite transaction. Migration 0056 pins service signatures while preserving legacy order receipts. New bindings require the exact permission displayed by the dashboard. The [SDK tests](../apps/control/src/workers/sdk.test.ts) cover grant disclosure, invalid proposals, reordered retries, rotation and paused backup authority.

**Local evidence · 2026-12-21.** The [desktop check](../scripts/worker-no-wake.test.ts) passed awake and asleep. It ran two [independent plugins](../examples/workers/README.md#sensor-webhook-and-private-station-log) alongside a dynamic site with the desktop stopped. It used the visitor listener on loopback with simulated proxy headers. Separate site, TLS isolation and disk pressure checks passed. One initial site request returned 503 during workspace type checking. Ten consecutive isolated repetitions passed. The cause remains unresolved. Retain the Stage 16 and 17 release holds. Production execution stays disabled.

### 19a · Worker and binding end-to-end tests

**Implemented in the isolated pilot.** Run `bun --no-env-file scripts/verify-workers.ts --e2e` on a [prepared verification host](../images/worker/README.md#end-to-end-binding-checks). The [desktop suite](../scripts/worker-e2e.test.ts) follows the owner’s approval through HTTPS delivery, SQLite commit, control restart and recovery. It starts with ingress disabled and exercises both dedicated and explicitly shared placements. The visitor site has a separate runtime group.

The [verifier](../scripts/worker-e2e/verify.ts) also requires the [binding inventory](../scripts/worker-e2e/contracts.test.ts), [paired backup restore](../apps/control/src/workers/sdk.test.ts), [TLS revocation](../scripts/worker-isolation.test.ts), [runner termination](../apps/control/src/workers/runner.test.ts), storage failure and lifecycle tests. Fault injection uses separate disposable fixtures. The suite keeps production disabled and leaves the Stage 16 and 17 release holds in place.

#### One complete delivery

1. Check the [sensor and station plugins](../examples/workers/README.md#sensor-webhook-and-private-station-log) separately through the CLI. Prepare reviewed revisions and a [dynamic site](../examples/sites/field-notes-live/open-bot.app.json). Stop the desktop and record container state and last activity.
2. Use a browser signed in as the owner against a real control listener. Import the reviewed bytes, stage privately, activate, rotate the endpoint secret and confirm `LOG.observe` against `telemetry.v1.observe`, the `observations` table and both revisions. Compare the CLI disclosure with the confirmation. Prove that activation alone grants no access. Approve placement and the site build separately.
3. From a separate client send a POST to the displayed HTTPS URL ending in `/sensor-hook/readings` with a stable event ID. Concurrently fetch `/api/notes` through the site origin. Verify the transformed station, temperature and boolean in the provider ledger, one committed change, the same receipt in the HTTP response and owner history, and the expected site data. Verify that a second owner cannot inspect the first owner’s ledger or receipt history.
4. For a new event, drop the acknowledgement after commit and record the receipt from the ledger. Restart control and the runner, then race 16 retries with reordered fields. Require the original receipt on every retry and exactly one durable row and change for that event. A changed payload must conflict. Repeat the recovery check with a pre-upgrade `orders.v1.record` receipt.

#### Binding coverage

| Binding or boundary | Required end-to-end assertions |
|---|---|
| HTTP and verify-only secret | Reject an incorrect path, method, body, event ID or missing, wrong or rotated secret before guest dispatch. A valid sender gets only the receipt. Check guest input, dashboard history, logs, traces and backup evidence for a synthetic credential leak. |
| Private service | Deny undeclared operations, mismatched versions, foreign providers and stale dashboard confirmations. Revoke while queued and before commit. Prove no later hop or write occurs after revocation. Reconcile effects already admitted to SQLite by event ID. |
| SQLite | Reject extra row fields, an undeclared table and type drift across revisions, including boolean to integer. A full disk leaves no partial write. Restore matching control and ledger backups paused. Require fresh authority before resuming. |
| Website `DB` and `ROOMS` | Verify read-only notes, member-only search and `/live` over WSS. Deny writes, anonymous member access and cross-site or preview access to live data. Static hits and denied requests start no Worker. |
| Plugin `ROOMS` and WebSockets | Use two authorized clients. Race increments, disconnect, restart, replay from a cursor and deliver an alarm once. Check retention gaps, slow readers and revocation. Verify versioned state and explicit migration. |
| Runtime and lifecycle | Pause, upgrade, roll back and delete. Old handles and grants must fail. Kill a shared runner during a call, recover an unaffected owner and verify no reply or authority crosses owners. Missing capacity must never fall back to Linux. |

**Exit criteria.** Check wake, start, touch, page launch and desktop exec counters, actual Docker state and last activity throughout. Repeat with the desktop already awake and login hooks enabled. Require zero Worker-induced wakes or activity changes. Tear down containers, certificates and temporary data even on failure.

The [CI workflow](../.github/workflows/worker-e2e.yml) targets a dedicated host on relevant changes to main. Repeat against the Stage 23 release image. Compare the binding cases with the approved plugin and site descriptors so an uncovered binding fails the run. Emit a redacted report with commit, image digest, placement, desktop state, per-case result, dispatch and commit counts, timings and wake deltas. Fail on missing prerequisites, skipped required cases, missing evidence, unexpected 5xx responses or leaked credentials. Preserve the first failure and report any rerun separately. Keep the existing load and isolation gates.

Every new binding must add a successful call, a denied call, revocation and recovery cases before enablement. For [follow-on releases](#follow-on-releases), use local test providers for AI and mail, test Team Pack audience loss and require separate consent for any desktop bridge wake. Until implemented, verify that those capabilities are unavailable.

### 20 · Production objects and WebSockets

**Implemented in the isolated pilot.** [Versioned rooms](../images/worker/README.md#versioned-room-state) add an [occupancy example](../examples/workers/README.md#versioned-occupancy), a host-maintained peak, separately authorized decrement and reset, and an explicit one-way migration for each authorized room. Migration 0057 preserves existing v1 grants until a revision changes. The gateway owns sessions, protocol selection, bounded queues and resumable cursors. Startup requires Worker and object readiness. Existing website sockets remain on v1.

The [end-to-end checks](#19a--worker-and-binding-end-to-end-tests) exercise both protocol versions over TLS, including reconnect after restart and revocation. Dedicated tests cover slow readers, alarm retries, retention gaps, concurrent subtraction, backup recovery and rollback.

**Local measurements · 2026-12-21.** The [16-client verifier](../images/worker/README.md#verify-versioned-rooms) used the Stage 16 Supabase image. Each observation covers the sender’s receipt and delivery of the committed count and peak to all clients. Both runs passed with zero desktop activity.

| Load | Cold p95 (ms) | Warm p95 (ms) | Sustained p95 (ms) | Sustained commands/s |
|---|---:|---:|---:|---:|
| Quiet | 280.19 | 34.24 | 32.86 | 1.92 |
| Concurrent disk writes | 223.57 | 33.07 | 28.08 | 1.92 |

Each row includes 20 cold commands interleaved with 100 warm commands. A separate run started one runner and delivered 124 more commands over 64.5 seconds. The [Stage 16 holds](#stage-16-load-checks) still apply. Repeat on the target host before rollout.

### 21 · Operations and incident response

**Implemented in the isolated pilot.** The [operations panel and incident procedures](../images/worker/README.md#operations-and-incident-response) cover per-owner health, calls, cold starts, queueing, measured and reserved memory, storage, sockets and quota refusals. Rolling dispatch and launch ceilings apply across plugin and site pools. Alerts use fixed host messages. The owner can drain a specific webhook or provider group, disconnect immediately or pause an installation.

The [binding suite](#19a--worker-and-binding-end-to-end-tests) checks failed deployment diagnosis, group isolation, a slow upload crossing replacement, pending writes during drain, redacted usage and recovery from a paired control and ledger backup with fresh authorization. Counters reset with the controller. Production ingress remains closed pending the release gates.

### 22 · Marketplace distribution

**Implemented with distribution disabled.** The [marketplace runbook](../images/worker/README.md#marketplace-distribution) covers contract discovery, capability disclosure and offline archive verification. The marketplace refuses Worker publication, promotion and downloads. Control refuses installs and updates even if an older marketplace returns a passing review. The binding suite checks the archive and repeats verification against rejected, changed and withdrawn releases.

Third-party code requires dedicated placement and independent isolation approval before execution. A verdict grants no service access. Keep distribution closed while only trusted private hosting is cleared. Before enabling it, reconcile the pilot schema with the plugin dependency and service APIs on main, connect the offline checks to a trusted live release source and repeat them at installation. Stage 23 does not authorize third-party distribution.

### 23 · Limited rollout and release decision

**Release on hold.** The [operator procedure](../images/worker/README.md#limited-rollout-and-release-decision) and [preflight](../scripts/verify-worker-release.ts) check a clean candidate, pinned images and separate required integration runs. The [monitor](../scripts/worker-release.ts) checks a trusted supervisor’s live observations for one owner. It stops on identity changes, missing minutes, a failed check, an error or a desktop wake. A completed day requires human review. No release command opens ingress.

The [load incident hold](#stage-16-load-checks) still applies. The target DNS, TLS and proxy tests, supervised rollback, live telemetry and continuous 24-hour run remain outstanding. Test-clock coverage only verifies how the monitor evaluates records. Keep marketplace distribution disabled independently of this decision.

Run the full CI matrix, the [Worker and binding end-to-end suite](#19a--worker-and-binding-end-to-end-tests), [Worker verification](../images/worker/README.md#release-verification), [room verification](../images/worker/README.md#room-release-verification) and [hosting checks](standalone-sites.md#hosting-operations-and-release-checks) with the release image and no skipped required tests. Exercise external DNS, TLS, proxy limits and rollback. Record image IDs, load, latency, memory, errors and wake counts throughout a 24-hour endurance run. Start with one trusted owner. Enable HTTP first, then objects, then sockets. Stop expansion on any missed gate, revoke affected traffic and record the decision before retrying.

### 24 · Reproduce failures during desktop startup

**Local verification implemented. Release remains on hold.** The [concurrent startup check](../images/worker/README.md#concurrent-startup-check) adds a required preflight gate for the [Stage 16 incidents](#stage-16-load-checks). It uses four separate desktop wakes with disk activity during the affected calls. The broker serializes concurrent copies of one event so the waiters read the committed receipt. Distinct orders still dispatch independently. Room tests replay the cold and warm sequence through the original failure positions. Host traces distinguish queueing, runner retirement, dispatch, commit and notification without storing input or guest errors. No limits, deadlines, retries or durability settings change.

**Local failure record, 2026-12-21.** A restrictive file-creation mask made the unsafe socket test directory private on `bcbf5392`. The test now sets the intended permissions explicitly. On `46dc1992` all four room benchmark legs failed without per-case diagnostics. On `7fc18870` the two-client test completed 120 commands with zero desktop calls but missed the 100 ms warm p95 limit at 107.48 ms. The ordinary order check also failed without a preserved cause. The loaded order and room runs and both v2 runs passed. A separate legacy test hit a page-server port collision. The simulator now checks the same bind scope as the page server before launching it. Port selection and child binding remain separate operations.

On `646e2d2e` with the previous Worker image, 14 of 15 gates passed. Command 115 of the paced v2 run under pressure failed during invocation in 79 ms before commit. A separate instrumented run reproduced an internal `connection aborted` 503 on command 34. Forcing the guest body to close 20 ms before returning the outer response reproduced the failure on the first invocation. The [one-shot ordering fix](../images/worker/README.md#one-shot-response-ordering) passed 125 calls with the same delay. [Rebuild and pin the new image](../images/worker/README.md#upgrade-the-worker-transport) with control.

This explains a reproduced failure mechanism. The Stage 16 logs lack the detail to prove whether it caused every historical order and room error. Keep the incident review open until representative verification on the intended host. A successful local run alone cannot establish their cause. Run the complete matrix on the integrated commit before choosing a deployment candidate. External verification and the supervised day in Stage 23 require an approved target.

### Integration with desktop plugin services

The [desktop plugin service broker](../apps/control/src/plugin-services/broker.ts) handles private page-server requests with its own source pins and grants. The [Worker broker](../apps/control/src/workers/broker.ts) handles pilot bindings. Neither broker accepts the other’s grants. Worker deployments reserve their installed IDs without satisfying [desktop dependencies](plugin-dependencies.md). A desktop install or stack must resolve ID conflicts before installing other members. Worker manifests cannot declare desktop dependencies or top-level `services`.

Run `TEST_SERVICE_DOCKER=1 bun test apps/control/src/plugin-services` with the [service image](plugin-services.md) provisioned. Run the [Worker release checks](../images/worker/README.md#release-verification) separately with the pinned Worker image. Keep Worker marketplace admission and normal startup closed.

## Pilot release checklist

| Gate | Evidence required before enabling |
|---|---|
| Worker bindings | Attach the [Stage 19a report](#19a--worker-and-binding-end-to-end-tests) for the candidate image, including both placements, no-wake evidence and recovery after a lost acknowledgement. |
| Backward compatibility | Unchanged legacy manifest, page, alias, hook, install, cron, app tab and sandbox tests. Disabled, missing or incompatible runner has no desktop fallback. Old validators reject Worker declarations. |
| No wake | Spies on wake, start, touch, page spawn and desktop exec stay at zero during activation from staging, first call, retries, receipt read, rotation, disable and restart. Verify Docker state and unchanged last activity separately. Test sleeping and already-awake desktops. Run first without other hooks, then with login and online hooks, attributing each start to its origin. |
| Durable effects | Race 16 copies of one event, lose the first acknowledgement, restart and retry. Assert one row, one change, same receipt. Altered input conflicts. No success before commit. Test disk exhaustion, duplicate lookup at capacity and safe recovery. |
| Access and privacy | Reject wrong account, method, route, missing or rotated credential, revoked caller or provider, stale queue entry, injected identity, cyclic call and privilege escalation. Warm main-service reuse cannot transfer authority. Check fresh user state, filtered headers, empty guest environment and request tag propagation. All failures are bounded and private. Exercise direct management endpoints with every disallowed credential type. |
| Shared process | Run both placements. Deny cross-bundle reads, cache or environment leaks, guest-selected keys, loopback, peer dispatch and foreign replies. Saturate distinct pool keys and enforce the aggregate cap. Reject a delayed reply after eviction and replacement at the same address with unchanged grants. Revoke one plugin mid-call, restart the group and prove peers cannot inherit its grants or results. |
| Isolation and recovery | Confirm no egress or ambient host access. Bound hangs, memory pressure, excessive output, queue saturation, worker death and failed upgrades. Exercise backup, restore, orphan cleanup and feature shutdown in flight. |
| Author and owner | CLI and UI agree on capabilities, local authoring cost, approval and failure recovery. Test keyboard and mobile use. No credentials in agent responses, logs, backups of active authority or inspection views. |

Apply these gates to PR 6 and repeat them with the additional PR 9 scenarios for rooms. For hosting, repeat the applicable compatibility, no-wake, privacy, recovery and owner checks alongside the PR 13 gates. Include shared-process tests for dynamic deployments. Run `bun run typecheck`, the changed package test suites and the full normal CI matrix. Use these existing checks as a starting point. The new runner, broker, lifecycle, migration, UI and Docker tests must be added in their owning PRs. A skipped integration suite does not count as verification.

```sh
bun test packages/plugin-kit/src/{manifest,schema,archive-manifest,docs}.test.ts
bun test apps/control/src/{plugin-webhooks,plugin-db,plugin-db-engine,plugins-apply,plugin-install-receipts,backup-plugin-db}.test.ts
bun test packages/db/src/frame-revision.test.ts scripts/{plugin-dev,ob-plugin}.test.ts
bun test apps/control/src/plugin-pages.e2e.test.ts
```

**Baseline on `35d44280`** — The four commands above passed 308 existing tests across 14 files. They establish compatibility coverage only. The original checks predate the Supabase selection. Those tests did not exercise the Worker pilot.

### Rollout and rollback

1. Setup, Compose and control honor the default-off `OPEN_BOT_WORKERS`, `OPEN_BOT_DURABLE_OBJECTS` and `OPEN_BOT_WEBSOCKETS` requests. These do not open production traffic. Require explicit shared-group approval. WebSockets require both Workers and Durable Objects. Provision the pinned runner separately through the image tooling. It is started on demand. Test [the updater's image selection](../scripts/update.ts) and [Docker build inputs](../deploy/Dockerfile) including any new workspace manifest. Keep the existing control image update path working.
2. Deploy the gated control, DB migration, web and plugin-kit together with `bun run update`. Refresh CLI and seed skills with `bun run images && bun run update` for the pilot. Confirm the runner image, sandbox capabilities and recovery checks before enabling one operator. Publish an operator guide and update project instructions with the actual commands and limitations. After PR 9, enable objects and then the gateway for the same test account. Verify automatic startup, ordered replay and revocation before expanding access.
3. For rollback, close ingress, stop admission and alarm claims, close sockets with a reconnect signal, revoke handles and stop only owned runners. Retain versioned state, receipts, cursors and pending deliveries. To revert only sharing, retire the group and reapprove dedicated placements. Never silently regroup plugins. Verify no desktop fallback or wake. Keep the additive migration. Before running older binaries, quarantine incompatible installs so older boot replay cannot copy Worker code into desktops. Test that path before pilot rollout.
4. Expand to other users only after the isolation gate and explicit grant UI pass. Update marketplace validation, artifact integrity checks, security/privacy review and listing disclosures before allowing publication. Release marketplace Pages and its review worker together, separately from instance updates. Even an approved listing cannot grant runtime privileges.
5. Control, setup and Compose default `OPEN_BOT_HOSTING` to off. Start with one owner and a private site. Verify static delivery with Workers disabled before opting into public access. Disabling Workers closes dynamic routes and sockets while static assets remain available. To suspend a site or disable hosting, close its ingress and connections, invalidate sessions and caches, and retain deployments and data. Recheck domains, certificates and grants before resuming.

## Follow-on releases

Each release depends on the broker. Capabilities remain unavailable until implemented and granted.

| Increment | Deliverable | Exit test |
|---|---|---|
| Embedded plugin UI | Reuse the website artifact store for authenticated plugin assets. Preserve plugin frame origins, installation revisions, dashboard permissions and explicit private API routes. | Serve after a cold restart with the checkout unavailable. Preserve frame isolation, origin checks, revocation and mobile access. |
| Shared data and utilities | Scoped app files, config, quotas and notifications honoring [notification policy](../apps/control/src/notify-policy.ts). Team Pack support uses [live pack bindings](../apps/control/src/pack-state.ts), [shared DB access](../apps/control/src/pack-db.ts), audience, license, pin, schema and settings checks. | Remove a pack grant while asleep. Deny the next read, write, queued delivery and stream before desktop reconciliation. Test both private and shared restore. |
| Mail and external connectors | Owner selects a plugin implementing a versioned interface such as `mail.v1`. Bind only `send` or `search`, constrain destination, account, recipients and cost. Reuse [provider network checks](../apps/control/src/plugin-provider-network.ts) for brokered HTTPS. Keep OAuth tokens and refresh inside control. | A Worker sends through a stub provider while asleep. Reject unapproved hosts, redirects, secret disclosure and silent provider changes. Ambiguous sends require reconciliation or upstream idempotency. |
| AI inference | Add Worker callers to the [AI gateway](../apps/control/src/ai-gateway.ts). Follow [connector grants](ai-connectors.md). Background access requires separate explicit expiry, model, execution mode, destination, revision and spend limits. No raw provider keys in `env`. | Revocation interrupts streaming. Exhaustion refuses new calls. A missing model cannot select another provider, downgrade a sandbox request or invoke a desktop CLI. |
| Scheduled and event work | Extend [cron](../apps/control/src/cron.ts) with an explicit Worker target before desktop startup. Add durable receipt-backed jobs, event subscriptions, retry ceilings, deduplication, cancellation and failed-delivery inspection. Keep [lifecycle hooks](plugin-lifecycle.md) best effort. | Restart with pending work and revoke access during a retry. No replay of completed effects, runaway event loops or unexpected wakes. |
| Hybrid plugins and desktop bridge | Partition mixed artifacts and allow only named, versioned operations. Offer never, only if awake, ask and explicitly authorized wake within limits. Default to never. Apply the most restrictive policy through the chain. Use a durable job ID, bounded lease, cancellation, approval checks on dispatch and coalesced wake. | Public triggers cannot start Linux directly or indirectly. A human can separately approve a pending job. No shell or blanket API passthrough. A desktop AI turn always requires fresh, single-use consent. |

Prefer a scoped operation in `env` over giving a plugin a reusable credential. If a future integration needs a readable secret, require separate explicit disclosure and rotation, isolate that execution context and invalidate it on change. Open Bot retains queues, secrets and scheduling. Supabase function globals and background tasks do not provide persistence guarantees. Validate each runtime feature against the pinned release.

## Design review record

Three independent reviewers examined the initial proposal before the runtime change. Their findings informed the gates below. That review predates shared execution, Durable Objects, WebSockets and standalone hosting. Require security, steering and code review of the implementation before each rollout.

- **Security** required separate ingress credentials, a broker for private calls, per-invocation authority and isolation outside the JavaScript runtime. PRs 2, 4, 5 and 7–9 own these gates.
- **Guideline and steering** separated authoring from deployment, removed page-backed receipt reads, preserved desktop and public hook semantics and split runner provisioning from the control update. PRs 3, 5 and 6 own these checks.
- **Code quality** identified the page requirement on SQLite, accidental static test skips, desktop replay of payloads, split installation writes and the limits of operation-ID deduplication. PRs 1, 3 and 4 address them.

A second pass added disk quotas, owner-only management checks, transactional receipts and separate Worker endpoint visibility. The shared-runtime review added process identity checks, scheduling fairness, alarm grants, receipt lookup before startup, atomic replay batches and room lifecycle isolation. The original paired-slot reservation applied to a suspended caller. PR 4 now releases the caller before the next hop. Any future live callback must revisit that reservation.
