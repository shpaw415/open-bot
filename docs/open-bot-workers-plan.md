# Open Bot Workers implementation plan

**Pilot proposal** · Based on Open Bot `35d44280`. The selected runtime is **self-hosted Supabase Edge Runtime**. Stage 1 provides static contract checks. Runtime execution and rollout remain pending.

## Outcome and decision

An installed app can serve requests, call another plugin and persist data for weeks while its owner's Linux desktop sleeps. Open Bot owns identity, permissions and internal API routing. Run the standalone [Supabase Edge Runtime](https://github.com/supabase/edge-runtime) on the Open Bot host. A plugin can implement a service entirely in a Deno user worker using TypeScript or JavaScript. Open Bot keeps its existing authentication, SQLite databases, vault and gateway. The runner requires neither a hosted Supabase project nor a separate Postgres, Auth or Storage deployment.

Start with **two trusted plugins in one Supabase process**. Order intake calls the ledger through Open Bot. Then add a **live room** whose clients stay connected while the entire Supabase container is stopped. The pilot is off by default, restricted to trusted local code on a personal instance. The choices below are proposed defaults. Existing Bun pages, public hooks, Classic, optional Desktop Mode, previews, lifecycle hooks and cron jobs keep their current behavior. In particular, `dashboard.pages.alwaysOn` still means while the desktop is running. No automatic porting or fallback to Linux. The no-wake promise covers Worker activity. An unrelated login or online [hook](../apps/control/src/plugin-hooks.ts) may still start a desktop independently.

**Stage 1 is available for review.** Run the [two static examples](../examples/workers/README.md) to inspect the proposed 1.2.0 contracts. The host stays on plugin API 1.1.0 and refuses deployment. Next, build the adapter in PR 2 and the lifecycle in PR 3. See the [delivery plan](#delivery-plan) and [release checklist](#pilot-release-checklist).

### Runtime boundary

| Component | Responsibility |
|---|---|
| Open Bot control | Own the public route, user and installation identity, service grants, quotas, storage, scheduling and desktop policy. |
| Supabase main service | Open Bot supplies this trusted entrypoint. It accepts only internal dispatches from the runner supervisor and constructs a fresh request for a single preselected plugin revision. |
| Supabase user worker | Execute the reviewed handler inside the Deno runtime. A generated `Deno.serve` adapter supplies typed Open Bot service methods to the plugin. |
| Open Bot broker | Resolve every cross-installation call, validate its exact grant and perform authorized effects. Two plugins sharing a process still call through control. |
| Durable Objects manager | Serialize work per entity, persist state, receipts and alarms in SQLite, and dispatch short handlers on demand. |
| WebSocket gateway | Keep authenticated connections, subscriptions, heartbeats and bounded outbound queues in the existing Bun control plane. |

**Share the main service, give each invocation a fresh isolate.** Use `--policy oneshot --max-parallelism 1` and enforce an additional process-wide limit in control. Only an operator can group mutually trusted installations under one account. A shared native process can fail as a unit. The [placement rules](#shared-runtime-placement) keep sensitive workloads separate.

**Keep connections and state in Open Bot.** Only control has to stay up for an idle room. A message that needs plugin logic can start Supabase. A heartbeat needs neither Supabase nor Linux desktop activity. A control restart breaks connections, so clients must reconnect and resume from committed state.

### The first experience

1. An operator enables the pilot, provisions the pinned runner image and approves two exact local bundles for the same shared process. The owner separately connects **Order intake** to **Order ledger → record**. The ledger has its own SQLite database. The intake plugin has no database access.
2. The owner activates one authenticated endpoint, saves its one-time secret and puts the desktop to sleep. A sender submits a small JSON order. Intake validates and normalizes the order, then returns `env.LEDGER.record(order)` as its final action. Control invokes the ledger and acknowledges only a confirmed commit.
3. The owner opens **Endpoints → Order intake** and sees the delivery result and time. Reload, close the dashboard, restart control and send the same event again. There is still one order. Neither plugin needs a desktop process or an open tab.
4. Disable the ledger. The next authorized request reports service unavailable, no order appears and Linux stays asleep. Re-enable and explicitly reconnect the changed installation before allowing another delivery.

PRs 1–6 deliver the order workflow. PRs 7–9 deliver the room workflow and its recovery tests. Both are opt-in. A general hosted UI, arbitrary outbound HTTP, AI, mail and desktop operations follow separately. An app with no plugin packaging should later produce the same deployment record, without needing a second permission system.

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

**Integrated benchmarks are still required.** PR 6 includes real grants, broker and database processes, shared OpenViking, eviction and concurrent demand. PR 9 adds gateway memory, queues, fan-out, recovery and automatic runner startup. Count actual desktop wakes and touches in both.

## What runs where

| Capability | Implementation and access | Desktop behavior |
|---|---|---|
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
  "compatibility": { "minApiVersion": "1.2.0" },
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

- Separate authoring from serving. Existing [local checkout installation](../apps/control/src/plugins.ts) can wake Linux to read `--path`. Disclose that at authoring time. Use [revision snapshots](../apps/control/src/plugin-revision.ts) to freeze reviewed input, then stage a bounded, host-owned artifact. Start with a single reviewed TypeScript or JavaScript ES module plus the host adapter. Type-check at staging and run it offline against the pinned Edge Runtime. Use pinned, isolated build tooling for future dependency graphs, with allowlisted imports and no user build hooks. Bind approval to the staged module graph, adapter, runtime and declared access. Never reread a checkout on dispatch. Enforce per-installation and instance-wide disk budgets for staging, retained releases and ledger data. Reserve space before accepting new writes. Existing duplicate receipts must remain readable at quota. Never silently prune a business key to make room.
- Reuse install policy, review evidence, [recoverable receipts](../apps/control/src/plugin-install-receipts.ts) and the update lock. In [plugins-apply](../apps/control/src/plugins-apply.ts), separate payload ownership once for install, boot replay, re-enable, config sync and cleanup. Exclude Worker-only code from desktop tools, page startup, vault mirroring and desktop restore. Activation from a staged bundle, enable, disable and removal must work asleep.
- Add an additive, tested DB migration for deployment metadata, activation state, scoped grants and endpoint credential digests. Use the existing [revision triggers](../packages/db/drizzle/0046_desktop_frame_revision.sql) for invalidation. Keep stable storage owner, immutable code digest and revocable revision distinct. Validate the staged file first. Atomically persist installation, applied log and active descriptor with the final revision. Do not expose the existing split writes to dispatch. A failed stage leaves the last good release intact. Reconcile incomplete operations and unreferenced bundle files on startup.
- Invalidate old grants on upgrade, reinstall, disable, provider changes, credential rotation and restore. Re-enable requires fresh authority. Retire the old deployment and rebuild its group without stale bundles. Reject old replies even if a replacement uses the same address. Back up verified bundles and data consistently, restore paused, preserve longer-lived business keys, and never revive old grants or endpoint secrets. Integrate removal, reset and account deletion with existing retention rules. Test upgrades, downgrade safety and crash points.

### 4 · Broker, service registry and SQLite

- Split pure authorization, live grant lookup, dispatch, process supervision and storage adapters. Avoid a generic internal HTTP proxy or a second web router. Use a sealed Worker caller alongside existing callers, never synthetic page, desktop or session credentials. Key discovery to the current account. Service replacement requires explicit rebinding.
- Extract the shared [plugin DB access path](../apps/control/src/plugin-db.ts) that resolves ownership and composes checks, queued operations, restore generation and change publication. Add the current invocation checks before queue admission, immediately before dispatch and after execution. Keep existing DB workers and cursor updates. Never give a guest DB file paths. Add the two-plugin fixture and test without any desktop present.
- Implement the bounded receipt operation in [the DB process](../apps/control/src/plugin-db-process.ts) and engine. Compare before generic operation-ID deduplication. Return inserted, replayed or conflict. Only an insert advances the cursor or publishes changes. Support cursor catch-up when a commit outlives its caller.
- Admit each hop against both its deployment and process budget. Release the intake slot before scheduling the ledger. Preserve the original deadline, identity, binding and cost budget across that handoff. Test a single available slot, saturated groups and cancellation. Return a bounded 503 before a write if capacity runs out. A timeout after dispatch requires a receipt lookup.
- Exercise contracts with a fake runner, then the same fixtures in shared and dedicated processes. Include simultaneous requests for different accounts, late replies, revoked providers, stale revisions, failed and ambiguous commits, mismatched schemas and a malicious request for a disallowed effect.

### 5 · Route, dashboard and author experience

- Register the new handler in [server dispatch](../apps/control/src/server.ts) before any desktop acquisition. Keep the handler thin. Preserve existing authentication, secret, WebSocket, cache and retry behavior on every legacy route. A missing Worker never reaches the desktop path.
- Extend [Endpoints](../apps/web/src/Endpoints.tsx), Plugins and Config with host-rendered status, approvals, rotation, revocation and receipt inspection. Show shared or dedicated placement, current deployment, idle status and any restart affecting peers. List Workers separately from public Bun pages, with independent status, wake messaging and empty states. Worker-only accounts must see their endpoints even when the pages list is empty. Use existing language and accessibility conventions. Avoid [page-backed tabs](../apps/web/src/plugin-tabs.tsx) and the [page proxy](../apps/control/src/plugin-pages.ts) for Worker status and reads. Block agent navigation and mutation of owner-only grants. No automated probe may submit a real order.
- Extend `ob-plugin` validation, doctor, test, status and creator guidance. Clearly separate static checks from explicit sandbox runs. Show routes and missing permissions without revealing credentials. Ship both example plugins with a reproducible walkthrough.

### 6 · Pilot verification and release

- Add a repeatable isolated verifier and a benchmark alongside [the existing desktop benchmark](../scripts/bench-desktop-boot.sh). Use disposable users, images already present, real Docker, stub providers and no live account data. Measure fresh container to first receipt, warm main service with a fresh user worker (pilot), optional worker reuse (test only), idle eviction, cold control restart and simultaneous demand separately. Test both the single-handler baseline and the two-plugin path.
- Record p50/p95 first successful response, PSS and container working set, active and idle runners, denials, queue time, service call depth, blocked wakes and **actual desktop starts and touches**. Audit deployment, trigger, grants, invocation IDs and outcomes. Exclude secrets, raw payloads and guest-supplied log fields. Bound retention. Recheck results with the same two plugins sharing one process and running in two dedicated processes and a shared OpenViking installation.
- Proposed gates on the same host for small local receipts are warm `oneshot` p95 below 100 ms, cold p95 below a measured sleeping-desktop p95, and shared idle PSS below both the dedicated pair and the awake desktop. Run at least 100 warm orders, 20 cold pairs per placement and 20 successful desktop wakes before comparing tails. Report failures, disk pressure and cold-container costs separately. The three successful desktop trials above are insufficient for that gate. Zero unintended desktop starts, touches or page spawns is mandatory.

### 7 · Durable Objects in Open Bot

Implement entity coordination under `apps/control/src/workers/`. This is an Open Bot SDK contract inspired by [Durable Objects](https://developers.cloudflare.com/durable-objects/). It runs on the existing host without a Cloudflare account. Start with a single control writer. Refuse a second active writer until durable leases and fencing have been tested.

- **Identity and access.** Add versioned object namespaces to the manifest, generated types, schema, static validator, CLI and approval UI together. A proposed `env.ROOMS.getByName(roomId)` resolves an opaque reference. Control binds the owner, stable installation ID, declared namespace and validated entity key. A key selects an entity within an authorized scope. Require explicit room membership and method grants on every call. Bind execution to the current approved revision while preserving object identity across approved upgrades. A reinstall gets a new installation identity.
- **One writer per entity.** Serialize commands, socket events and alarms for the same key in a bounded queue. Allow unrelated keys to progress within the runtime limits. For an authorized command, look up its receipt before starting Supabase. On a miss, read a versioned snapshot, run a fresh handler with bounded input, and validate its proposed changes. Keep SQLite transactions short and entirely inside control's storage layer. Hold no transaction across a Worker invocation. Reject stale versions, stale revisions and restore generations at commit.
- **Commit and replay.** Use private host-managed SQLite tables separate from guest-queryable plugin tables. Scope receipts by entity, actor, membership period and event ID. Compare a fingerprint of the command and validated input. Recheck the receipt inside the transaction to handle races. Atomically record state, receipt, alarm changes and one bounded outbound batch per increasing sequence. Only then acknowledge or broadcast. Identical retries return the original receipt. Conflicting input fails. Recover committed events after a crash via the durable log. Clients apply the whole batch atomically before advancing their cursor. Discard partial frames and deduplicate complete batches by sequence. Retain receipts for the documented retry window. Never use a guest-supplied sequence as authority.
- **Alarms.** Persist one replaceable alarm per entity with a due time, generation and delivery ID. Store the authorizing installation revision, grant ID, initiating principal and permitted effects. Execute as the installation under that explicit alarm grant, independent of any browser session. Pause stale or revoked alarms until explicitly reauthorized, including after re-enable. A control scheduler scans due records after restart and submits them through the same queue. Recheck grants, cancellation and generation before execution and commit. Retry with the same ID, bounded backoff and a visible failure state. A superseded delivery cannot overwrite a newly scheduled alarm. Keep irreversible external effects out of the first handlers.
- **Lifecycle.** Cap state bytes, object count, queued work, alarms, event retention and storage per installation. Reject new writes at quota while preserving duplicate lookup. Ship additive migrations, bounded upgrades and backup tests alongside [plugin database backups](../apps/control/src/backup-plugin-db.ts). Restore paused with a new generation. Pause alarms and revoke access on disable. Delete data on account deletion and apply explicit retention rules on uninstall. Never expose stored content through operational logs.

### 8 · WebSocket gateway and live rooms

Add a dedicated socket kind to [control's Bun server](../apps/control/src/server.ts) before any desktop acquisition. Dispatch room open, message and close callbacks separately. Bypass the dashboard event hub, desktop activity tracking, `updatePluginPresence` and `dispatchPluginLifecycle`. Keep existing dashboard, terminal, page and public webhook paths unchanged. Only control accepts the WebSocket upgrade. [Supabase function sockets](https://supabase.com/docs/guides/functions/websockets) depend on worker lifetime. Control can keep the connection while the runner is absent, similar to [WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/).

1. Declare the route, object namespace, inbound commands and outbound event schemas in the same descriptor as the SDK. Use two sessions of one owner in a trusted, host-rendered room demo. Keep guest JavaScript off the dashboard origin. Gate cross-account rooms on separate membership management and review. Validate origin, live session, installation, room membership, protocol version and connection limits before upgrade. Resolve the room on the server and bind the socket to its authorized identity. Forbid ambient desktop tokens, URL credentials and arbitrary topic selection.
2. Keep opaque connection IDs and bounded subscription metadata in control. Handle heartbeat, membership tracking and authorized delivery of committed events locally. Never expose a raw socket or session to a guest. Recheck access before accepting messages, admitting queued work and sending live or replayed data. Close affected sockets and discard pending sends on logout, expiry, revocation, restore or revision change.
3. For a custom command, validate size, schema, rate and sender event ID before scheduling. Resolve retries through PR 7 first. For fresh work, coalesce concurrent starts of the approved runtime. Pass a bounded event and snapshot to the object handler. Control validates the returned mutation and broadcast requests, commits through PR 7 and fans out to authorized subscribers. A full queue or failed startup returns a retryable error without acknowledging the write or starting Linux.
4. On reconnect, authenticate again. Bind the resume cursor to account, installation, room, restore generation and continuous membership period. Enforce a server-side history floor from the latest grant. Expired history or changed authority requires a fresh authorized projection with a new cursor. Never return private object state. Buffer live batches during bounded replay and deduplicate at handoff. [DB change notices](../apps/control/src/db-events.ts) are in-memory hints. Recover from the durable log.
5. Cap connections, frame size, queue bytes, replay and fan-out. Disconnect slow consumers with a resumable error. Publish a client retry contract covering backoff, event IDs, receipt retention and snapshot recovery.
6. Ship a two-client room example and owner-visible controls for connections, alarm status, backlog and forced disconnection. Default to hibernation with fresh handlers. Evaluate adaptive reuse or dedicated resident handlers for high-rate rooms only after measuring queue latency, fairness and cross-request state risks. Never let a client select residency.

#### Example room exchange

Control binds the authenticated connection to one room. The client supplies a command and a stable event ID. The server selects the plugin, principal and object key. The following JSON shows three frames in order, with the separate receipt and connection handshakes omitted.

```json
[
  { "type": "increment", "eventId": "evt-42" },
  { "type": "batch", "sequence": 18, "events": [{ "type": "count", "value": 7 }], "cursor": "cursor-18" },
  { "type": "resume", "cursor": "cursor-18" }
]
```

After the first frame, the handler proposes a change from six to seven. Control commits the update, acknowledges the sender with a receipt for `evt-42` and sends the second frame to each authorized client with its own opaque cursor. A client that applied the batch sends the third frame on reconnect. A client that missed it resumes from the preceding cursor. If only the receipt was lost, retrying `evt-42` returns the saved result and leaves the count at seven.

### 9 · Room verification and release

Run the room with a real gateway, broker, SQLite and pinned runtime. Keep the desktop stopped. Repeat the PR 6 no-wake checks for the complete session, including alarms, replay, logout and recovery. Install a wake-capable online hook. Verify zero room-triggered lifecycle dispatches, starts and touches across connect, reconnect and close.

| Scenario | Required evidence |
|---|---|
| Eviction and automatic start | Two clients issue concurrent increments and see the same ordered results. Evict the whole runner. Both heartbeats succeed with zero runner starts. An identical retry returns the original receipt and conflicting input is refused, both with zero starts. A new custom message starts one replacement and both clients receive the next sequence without reconnecting. |
| Recovery | Kill control after commit and before broadcast. Reconnect, replay and retry the same ID. Observe one mutation and no missing sequence. Interrupt a multi-event batch mid-frame and resume without loss or duplication. Test expired cursors, stale workers and backup restore. Duplicate or superseded alarms must have no extra effect. Re-enable alone cannot resume a revoked alarm. |
| Access and overload | Deny a foreign origin, account, room, stale session and revoked subscriber during queued delivery. Exercise malformed frames, slow readers, oversized broadcasts, saturated rooms, disk exhaustion and cancellation. Flood one room while another in the same installation makes progress. Revoke and regrant membership. Old cursors, pre-grant events and private snapshot fields remain inaccessible. |
| Cost and latency | Record idle PSS including control and DB, incremental memory per connection, queue delay, cold first message, warm p50/p95, sustainable messages per second and fan-out at increasing room sizes. Establish and publish supported limits before rollout. |

## Pilot release checklist

| Gate | Evidence required before enabling |
|---|---|
| Backward compatibility | Unchanged legacy manifest, page, alias, hook, install, cron, app tab and sandbox tests. Disabled, missing or incompatible runner has no desktop fallback. Old validators reject Worker declarations. |
| No wake | Spies on wake, start, touch, page spawn and desktop exec stay at zero during activation from staging, first call, retries, receipt read, rotation, disable and restart. Verify Docker state and unchanged last activity separately. Test sleeping and already-awake desktops. Run first without other hooks, then with login and online hooks, attributing each start to its origin. |
| Durable effects | Race 16 copies of one event, lose the first acknowledgement, restart and retry. Assert one row, one change, same receipt. Altered input conflicts. No success before commit. Test disk exhaustion, duplicate lookup at capacity and safe recovery. |
| Access and privacy | Reject wrong account, method, route, missing or rotated credential, revoked caller or provider, stale queue entry, injected identity, cyclic call and privilege escalation. Warm main-service reuse cannot transfer authority. Check fresh user state, filtered headers, empty guest environment and request tag propagation. All failures are bounded and private. Exercise direct management endpoints with every disallowed credential type. |
| Shared process | Run both placements. Deny cross-bundle reads, cache or environment leaks, guest-selected keys, loopback, peer dispatch and foreign replies. Saturate distinct pool keys and enforce the aggregate cap. Reject a delayed reply after eviction and replacement at the same address with unchanged grants. Revoke one plugin mid-call, restart the group and prove peers cannot inherit its grants or results. |
| Isolation and recovery | Confirm no egress or ambient host access. Bound hangs, memory pressure, excessive output, queue saturation, worker death and failed upgrades. Exercise backup, restore, orphan cleanup and feature shutdown in flight. |
| Author and owner | CLI and UI agree on capabilities, local authoring cost, approval and failure recovery. Test keyboard and mobile use. No credentials in agent responses, logs, backups of active authority or inspection views. |

Apply these gates to PR 6 and repeat them with the additional PR 9 scenarios for rooms. Run `bun run typecheck`, the changed package test suites and the full normal CI matrix. Use these existing checks as a starting point. The new runner, broker, lifecycle, migration, UI and Docker tests must be added in their owning PRs. A skipped integration suite does not count as verification.

```sh
bun test packages/plugin-kit/src/{manifest,schema,archive-manifest,docs}.test.ts
bun test apps/control/src/{plugin-webhooks,plugin-db,plugin-db-engine,plugins-apply,plugin-install-receipts,backup-plugin-db}.test.ts
bun test packages/db/src/frame-revision.test.ts scripts/{plugin-dev,ob-plugin}.test.ts
bun test apps/control/src/plugin-pages.e2e.test.ts
```

**Baseline on `35d44280`** — The four commands above passed 308 existing tests across 14 files. They establish compatibility coverage only. The original checks predate the Supabase selection. Those tests did not exercise the Worker pilot.

### Rollout and rollback

1. Add a default-off operator flag, proposed `OPEN_BOT_WORKERS`, to setup, Compose and control. Require explicit shared-group approval. Add separate default-off switches for Durable Objects and WebSockets. WebSockets require both Workers and Durable Objects. Provision the pinned runner separately through the image tooling. It is started on demand. Test [the updater's image selection](../scripts/update.ts) and [Docker build inputs](../deploy/Dockerfile) including any new workspace manifest. Keep the existing control image update path working.
2. Deploy the gated control, DB migration, web and plugin-kit together with `bun run update`. Refresh CLI and seed skills with `bun run images && bun run update` for the pilot. Confirm the runner image, sandbox capabilities and recovery checks before enabling one operator. Publish an operator guide and update project instructions with the actual commands and limitations. After PR 9, enable objects and then the gateway for the same test account. Verify automatic startup, ordered replay and revocation before expanding access.
3. For rollback, close ingress, stop admission and alarm claims, close sockets with a reconnect signal, revoke handles and stop only owned runners. Retain versioned state, receipts, cursors and pending deliveries. To revert only sharing, retire the group and reapprove dedicated placements. Never silently regroup plugins. Verify no desktop fallback or wake. Keep the additive migration. Before running older binaries, quarantine incompatible installs so older boot replay cannot copy Worker code into desktops. Test that path before pilot rollout.
4. Expand to other users only after the isolation gate and explicit grant UI pass. Update marketplace validation, artifact integrity checks, security/privacy review and listing disclosures before allowing publication. Release marketplace Pages and its review worker together, separately from instance updates. Even an approved listing cannot grant runtime privileges.

## Follow-on releases

Each release depends on the broker. Capabilities remain unavailable until implemented and granted.

| Increment | Deliverable | Exit test |
|---|---|---|
| Hosted apps | Static assets and authenticated app UI on a separate, constrained origin, with explicit private API routes. Independent signed-in archive intake for deploy while asleep. Later support standalone apps using the same descriptors. | Serve after a cold restart with the checkout unavailable. Preserve frame isolation, origin checks, revocation and mobile access. |
| Shared data and utilities | Scoped app files, config, quotas and notifications honoring [notification policy](../apps/control/src/notify-policy.ts). Team Pack support uses [live pack bindings](../apps/control/src/pack-state.ts), [shared DB access](../apps/control/src/pack-db.ts), audience, license, pin, schema and settings checks. | Remove a pack grant while asleep. Deny the next read, write, queued delivery and stream before desktop reconciliation. Test both private and shared restore. |
| Mail and external connectors | Owner selects a plugin implementing a versioned interface such as `mail.v1`. Bind only `send` or `search`, constrain destination, account, recipients and cost. Reuse [provider network checks](../apps/control/src/plugin-provider-network.ts) for brokered HTTPS. Keep OAuth tokens and refresh inside control. | A Worker sends through a stub provider while asleep. Reject unapproved hosts, redirects, secret disclosure and silent provider changes. Ambiguous sends require reconciliation or upstream idempotency. |
| AI inference | Add Worker callers to the [AI gateway](../apps/control/src/ai-gateway.ts). Follow [connector grants](ai-connectors.md). Background access requires separate explicit expiry, model, execution mode, destination, revision and spend limits. No raw provider keys in `env`. | Revocation interrupts streaming. Exhaustion refuses new calls. A missing model cannot select another provider, downgrade a sandbox request or invoke a desktop CLI. |
| Scheduled and event work | Extend [cron](../apps/control/src/cron.ts) with an explicit Worker target before desktop startup. Add durable receipt-backed jobs, event subscriptions, retry ceilings, deduplication, cancellation and failed-delivery inspection. Keep [lifecycle hooks](plugin-lifecycle.md) best effort. | Restart with pending work and revoke access during a retry. No replay of completed effects, runaway event loops or unexpected wakes. |
| Hybrid plugins and desktop bridge | Partition mixed artifacts and allow only named, versioned operations. Offer never, only if awake, ask and explicitly authorized wake within limits. Default to never. Apply the most restrictive policy through the chain. Use a durable job ID, bounded lease, cancellation, approval checks on dispatch and coalesced wake. | Public triggers cannot start Linux directly or indirectly. A human can separately approve a pending job. No shell or blanket API passthrough. A desktop AI turn always requires fresh, single-use consent. |

Prefer a scoped operation in `env` over giving a plugin a reusable credential. If a future integration needs a readable secret, require separate explicit disclosure and rotation, isolate that execution context and invalidate it on change. Open Bot retains queues, secrets and scheduling. Supabase function globals and background tasks do not provide persistence guarantees. Validate each runtime feature against the pinned release.

## Design review record

Three independent reviewers examined the initial proposal before the runtime change. Their findings informed the gates below. That review predates shared execution, Durable Objects and WebSockets. Require security, steering and code review of the implementation before each rollout.

- **Security** required separate ingress credentials, a broker for private calls, per-invocation authority and isolation outside the JavaScript runtime. PRs 2, 4, 5 and 7–9 own these gates.
- **Guideline and steering** separated authoring from deployment, removed page-backed receipt reads, preserved desktop and public hook semantics and split runner provisioning from the control update. PRs 3, 5 and 6 own these checks.
- **Code quality** identified the page requirement on SQLite, accidental static test skips, desktop replay of payloads, split installation writes and the limits of operation-ID deduplication. PRs 1, 3 and 4 address them.

A second pass added disk quotas, owner-only management checks, transactional receipts and separate Worker endpoint visibility. The shared-runtime review added process identity checks, scheduling fairness, alarm grants, receipt lookup before startup, atomic replay batches and room lifecycle isolation. The original paired-slot reservation applied to a suspended caller. PR 4 now releases the caller before the next hop. Any future live callback must revisit that reservation.
