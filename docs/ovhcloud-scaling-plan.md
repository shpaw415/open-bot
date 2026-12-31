# Deploying a scalable Open Bot instance on OVHcloud

**Architecture proposal · 2026-12-23.** Deploy one Open Bot installation whose capacity grows and shrinks across machines. People keep one dashboard, account, conversation history, desktop, memory and set of permissions. Apps keep their existing Open Bot APIs and origins. The operator configures OVHcloud once. App authors and users need no cloud account.

**First milestone.** Run two users on different machines behind the same dashboard. Each can chat, use a Linux desktop, retrieve personal OpenViking memories and use installed plugins. A team can share its authorized projects and memory. A hosted application stays available while its owner's desktop sleeps. Move a sleeping desktop to replacement capacity and verify its files and memory before releasing the old machine.

This is a deployment design. The [current Compose installation](../deploy/compose.yml) still manages one Docker host. Keep that path as the default. Existing release restrictions apply in every topology, including the [isolated Worker pilot](../images/worker/README.md#limited-rollout-and-release-decision).

## Implementation status

**Stage 7x · OpenCode transfer exercise.** The [interrupted SSH handoff](node-supervision.md#opencode-transfer-exercise) can now run the real OpenCode daemon on both sides of a move. It verifies the saved conversation and checks that the follow-up model request includes both earlier messages. This uses an isolated local model and the same home volume on one Docker host. Independent OVHcloud hosts and live workloads still require acceptance testing.

**Stage 7w · Chat history after a desktop move.** Operators can [compare an approved conversation](node-supervision.md#chat-history-across-a-desktop-move) across a move alongside the existing file and OpenViking checks. The local SSH exercise uses service doubles and a real volume on one host. Live service and independent-host validation remain open.

**Stage 7v · Multi-host startup check.** The [personal gateway](node-supervision.md#check-host-separation-at-gateway-startup) can verify host separation and service readiness for its approved logins before it starts. Local coverage uses a simulated second identity. Independent OVHcloud hosts and live workload acceptance are still required.

**Stage 7u · Workspace live review.** [One dashboard](node-supervision.md#workspace-live-review) now supports live operator review of chat drafts alongside another account’s interactive Linux desktop. Each account retains its own permissions. General chat, Team chat and screens, automatic screen management, app bridges and server calls, multi-host acceptance and production Worker release remain open.

**Stage 7t · First-message review.** Users can [draft the first message](node-supervision.md#first-message-review) in the personal dashboard before the operator knows the text. Each send still requires exact review on a private terminal or in the approval file. General chat, Team chat and screens, automatic screen management, app bridges and server calls, multi-host acceptance and production Worker release remain open.

**Stage 7s · Installed React apps.** The [interactive fleet dashboard](node-supervision.md#installed-react-apps) can display a self-contained React build from the assigned desktop when the operator's approval matches its installation receipt. Apps that need a host bridge or server calls, general chat, Team chat and screens, automatic screen management, multi-host acceptance and production Worker release remain open.

**Stage 7r · Interactive fleet apps.** The [personal dashboard](node-supervision.md#interactive-fleet-apps) can run a reviewed, self-contained private app from each assigned desktop. Both the document and the script are pinned. The original reports remain scriptless. Apps requiring a host bridge, server calls or an installed UI runtime, general chat, Team chat and screens, automatic screen management, multi-host acceptance and production Worker release remain open.

**Stage 7q · Live chat review.** After a confirmed personal message, users can [request review of the next draft](node-supervision.md#live-chat-review) in the same dashboard. The operator can approve exact text in a private terminal without preparing another file. General chat without per-message operator approval, Team chat and screens, interactive plugins, automatic screen management, separate-host acceptance and production Worker release remain open.

**Stage 7p · Team project files.** The [supervised Team dashboard](node-supervision.md#team-project-files) can read approved text files through the current member’s assigned desktop alongside shared OpenViking notes. Team chat and screens, general personal chat, interactive plugins, automatic screen allocation and release, multi-host acceptance and production Worker release remain open.

**Stage 7o · Screen hold monitoring.** The private gateway can [monitor an existing hold](node-supervision.md#screen-hold-monitoring) on the assigned node and retire the affected login on loss. Independent operator approval remains mandatory. Automatic screen allocation and release, general chat, Team desktop integration, interactive plugins, live multi-host trials and production Worker release remain open.

**Stage 7n · Team note discovery.** [Approved Team members](node-supervision.md#team-note-discovery) can browse and search shared OpenViking notes in a mounted project without knowing the name in advance. This uses the supervised Team dashboard. Personal and Team desktop integration, interactive plugins, general chat, automatic screen management, live multi-host trials and production Worker release remain open.

**Stage 7m · Desktop host separation.** Run the [multi-node preflight](node-supervision.md#desktop-host-separation) on the exact desktop inventory before the two-user trial. It rejects duplicate Linux or Docker identities across named nodes. The local SSH exercise verifies rejection on one host. Separate OVHcloud VMs, end-to-end workloads, general chat, interactive plugins, automatic screen management, Team desktop access and production Worker release still need validation or implementation.

**Stage 7l · Team project dashboard.** [Supervised Team logins](node-supervision.md#team-project-dashboard) share an isolated OpenViking notes dashboard. Editors can create notes and viewers can read them on currently mounted projects. Team chat, screen and app access, general personal chat, interactive plugins, automatic screen management, production Worker release and testing on separate physical hosts remain open.

**Stage 7k · Fleet chat attachments.** The [private dashboard](node-supervision.md#fleet-chat-attachments) accepts reviewed files for initial messages and follow-ups on assigned personal desktops with a separate uploads key. Each turn needs a fresh approval. General chat, interactive plugins, automatic screen management, Team access through the dashboard, production Worker release and testing on separate physical hosts remain open.

**Stage 7j · Reviewed chat follow-ups.** [Operator-approved follow-ups](node-supervision.md#approved-chat-follow-ups) let a personal chat login continue on its assigned desktop without restarting the fleet dashboard. Each message still needs separate review. Unrestricted chat and multi-host deployment validation remain open.

**Stage 7i · One dashboard for different login permissions.** The private [fleet workspace](node-supervision.md#fleet-workspace) serves approved chat and interactive Linux desktop users concurrently. Each user keeps a separate assignment, permissions, personal memory and optional app report. General chat, interactive plugins, automatic screen management, Team access through this dashboard, production Worker release and testing on separate physical hosts remain open.

**Stage 7h · Worker placement during desktop startup.** [The scheduler](#worker-placement-during-desktop-startup) now separates new Worker calls and desktop starts when a suitable alternative exists. The private order gateway keeps its approved destinations.

**Stage 7g · HTTPS orders during startup.** The [gateway startup check](node-supervision.md#order-gateway-startup-check) runs the private Worker API through TLS and SSH while a separate desktop starts on the same Docker host. It records delivery times and checks for duplicate execution. Live multi-host load and release validation remain open.

**Stage 7f · Worker orders during desktop sleep.** An isolated [order gateway](node-supervision.md#assigned-order-gateway) accepts one approved Open Bot API event over private HTTPS. Two assigned Workers process the order while the owner's desktop stays asleep. The test uses one Docker host. General chat, interactive apps, Team access through the fleet dashboard, automatic screen management, production Worker release and live multi-host acceptance remain open.

**Stage 7e · Installed app reports.** The [fleet dashboard](node-supervision.md#assigned-app-reports) can show a reviewed static tab from an installed private plugin on each assigned desktop. This option works alongside chat or Linux desktop access. Interactive apps, Worker API integration, general chat, automatic screen management, Team and live multi-host acceptance remain open.

**Stage 7d · Assigned Linux desktop.** The [interactive dashboard mode](node-supervision.md#assigned-linux-desktop) connects each approved personal login to one already held screen. Two Chrome profiles exercise rendering and input through separate SSH endpoints on one Docker host. General chat, automatic screen management, Team, installed apps and live multi-host acceptance remain open.

**Stage 7c · Assigned desktop live updates.** The [browser modes](node-supervision.md#assigned-desktop-live-updates) refresh the current conversation when a message changes on its assigned desktop. The two-profile exercise includes delayed replies and a lost submission acknowledgement. General chat, desktop interaction, Team and app integration and live multi-host acceptance remain open.

**Stage 7b · Assigned desktop chat.** The [opt-in chat command](node-supervision.md#assigned-desktop-chat) lets each approved personal login submit one reviewed text message on its assigned running desktop. The browser exercise includes a lost acknowledgement. General chat, live events, desktop interaction, Team, app integration and live multi-host acceptance remain open.

**Stage 7a · Assigned desktop dashboard.** Two approved logins can [read conversations and search personal memory](node-supervision.md#assigned-desktop-dashboard) on one loopback origin. The Chrome check uses two SSH endpoints on one host. Interactive desktop access, chat, Team and app integration through the shared dashboard and live multi-host acceptance remain open.

**Stage 6k · OpenViking recovery.** The [memory command](#openviking-recovery) rotates the personal user key on an isolated working copy and checks that personal and managed Team records survive with the new credentials. External memory, runtime deployment and live acceptance remain separate.

**Stage 6j · Node storage recovery.** The [offline restore command](#node-storage-recovery) stages and verifies one node’s assigned volumes under the startup hold. Runtime configuration, external credential rotation and live acceptance remain open.

**Stage 6i · Recovery credential rotation.** [Maintenance promotion](#recovery-credential-rotation) now rotates local controller credentials and pauses plugins atomically with scheduled jobs. Host configuration, external credential rotation and live acceptance remain open.

**Stage 6h · Standby maintenance promotion.** The [promotion command](#standby-maintenance-promotion) takes database ownership under an independent witness and pauses scheduled work. Ordinary service startup and live acceptance remain closed.

**Stage 6g · One-time standby handoff.** The [receiver](#one-time-standby-handoff) prepares a held standby after a single durable witness transfer. Service activation and live recovery remain open.

**Stage 6f · Cold standby drill.** The [timed exercise](#cold-standby-drill) checks the sealed witness over SSH, reconciles final exports and tests controller database recovery on disposable storage. Live service recovery and promotion remain open.

**Stage 6e · Standby reconciliation.** [Offline comparison](#standby-reconciliation) requires matching final exports and settled deliveries before publishing a reconciled tree. Promotion and live recovery drills remain open.

**Stage 6d · Hosted controller fencing.** An [independent operator command](#hosted-controller-fencing) stops and locks the original Nova server and checks its current state. It leaves the cold standby offline. Physical exclusion, provider acceptance, reconciliation and promotion remain open.

**Stage 6c · Offline fleet recovery.** The [recovery command](#offline-fleet-recovery) rebuilds and verifies a paused tree on a clean host. A disconnected Linux container exercises this path. An independent off-host drill, standby promotion and live acceptance remain open.

**Stage 6b · Offline fleet capture.** [Encrypted capture](#offline-fleet-capture) combines standalone database snapshots, media and approved node exports.

**Stage 6a · Fleet backup inventory.** The [offline preflight](#fleet-backup-inventory) checks registered nodes, mounted desktop and Team storage, memory recovery requirements and reserved Worker ledgers. Single-host backups and restores reject fleet databases.

**Stage 5p · Project usage.** The [optional billing check](#project-usage) raises spending estimates using both OVHcloud project totals. The operator still supplies current rates and full independent estimates, verifies activity outside Docker and proves detachment. Live billing and multi-host acceptance remain open.

**Stage 5o · Verified scale-in.** The [monitored controller](#verified-scale-in) checks Docker activity and placement history before draining a managed VM. It repeats the probe before deletion. Independent proof of storage detachment and activity outside Docker, automated billing and physical acceptance remain open.

**Stage 5n · Scheduled service grants.** The [monitored queue](#scheduled-service-grants) can now reserve one Open Bot API Worker call or sandbox using a fresh host observation and independent approval. The rollout still needs billing collection, activity and provider evidence, and physical acceptance.

**Stage 5m · Live host memory.** The [monitored pilot](#live-host-memory) measures available memory through the restricted SSH probes on manual nodes and the verified managed VM. It still needs independent activity, grant, spending and provider evidence.

**Stage 5l · Live scheduling pilot.** The [scheduler](#live-scheduling-pilot) tracks authorized requests, derives demand and reserves personal desktop groups on verified capacity. Stage 5m supplies memory readings. Stage 5n connects the sandbox and Open Bot API Worker grants.

**Stage 5k · Desktop provisioning progress.** The [dashboard pilot](#desktop-provisioning-progress) lets an approved session follow its own queued desktop request. Stage 5l supplies the queue and personal desktop reservation.

**Stage 5j · Scaling administration.** The [isolated controller](#scaling-administration) connects the demand sampler, spending checks and Nova adapter to an optional Admin → Scaling tab. The dashboard can inspect aggregate readings and pause automation. Only the operator can resume. Stage 5k adds individual desktop progress.

**Stage 5i · Spending controls.** The [spend monitor](#spending-controls) prices the managed VM through confirmed removal and requires fresh spending evidence before a new Nova purchase. It reports alerts to the trusted caller. Automated billing collection, live scheduler wiring, administrator and desktop views and physical acceptance remain open.

**Stage 5h · Queue demand and memory pressure.** The [demand sampler](#queue-demand-and-memory-pressure) converts trusted scheduler snapshots into inputs for the isolated controller. It measures capacity waits, applies live memory limits and tracks continuous idle time. Live scheduler integration, administrator and desktop progress views, spend monitoring and physical acceptance checks remain open.

**Stage 5g · Rolling manual node updates.** The [fleet updater](#rolling-manual-node-updates) stages approved local images, switches one idle node per step and preserves a verified rollback set. It updates capacity grants in the isolated pilot. Physical upgrades, live traffic, automated pressure sampling and spend controls remain open.

**Stage 5f · Replacement node bootstrap.** The [first-boot configuration](#replacement-node-bootstrap) installs the restricted probe and image grant on a prepared VM. Admission checks SSH, instance identity and inventory before scheduling. Image preparation, live fleet verification, automatic sampling, service activation and billing remain open.

**Stage 5e · Retained resources.** The [Terraform pilot](#retained-ovhcloud-infrastructure) defines the control host, storage, backup destination and private ports across two projects. Tests use mocked plans. Existing private networks and reviewed images are prerequisites. Node bootstrap, live deployment, service activation, backup transfers and billing integration remain open.

**Stage 5d · OVHcloud VM lifecycle.** The [Nova pilot](#ovhcloud-nova-pilot) can reconcile one private VM under an approved operator sample. Tests simulate Keystone and Nova over a real SQLite journal. Live two-host verification, infrastructure deployment, automated evidence collection, billing, upgrades and routing remain open.

**Stage 5c · One extra machine.** The [isolated controller](#one-machine-scaling-pilot) checks live placement pressure, records one outstanding operation and drains empty capacity. Its tests use a simulated provider and real SQLite. OVHcloud provisioning, physical fleet verification, routing, automatic sampling and live billing remain open.

**Stage 5b · Manual fleet registration.** The [bootstrap command](node-supervision.md#manual-fleet-registration) checks each approved host over restricted SSH. It can add the entire manual fleet to an empty pilot registry in one transaction, with scheduling paused. The real SSH test covers one machine with two identities. Verify two physical machines before enabling any automatic VM. Cloud infrastructure, automatic scaling, upgrades and live cost enforcement remain open.

**Stage 5a · Setup preview.** The [read-only planning command](#preview-capacity-and-cost) validates a proposed manual fleet and an optional pool of replaceable nodes. It shows fixed charges and full-month scenarios using operator-supplied estimates. Registration, infrastructure provisioning, automatic scaling and live budget enforcement remain separate steps.

**Stage 4e · Assigned Worker loss.** The [loss and startup checks](node-supervision.md#assigned-worker-loss) interrupt four points in a ledger invocation and exercise orders during a separate desktop wake. They verify that uncertain work stays reserved and produces no local write or desktop action. These checks use real SSH and Docker on one host. Physical node failure, grouped runners and production routing remain open.

**Stage 4d · Assigned room commands.** The [room exercise](node-supervision.md#assigned-room-commands) runs a single approved v1 or v2 command or due reset over SSH. Control retains state, replay, WebSockets and scheduling. The tests cover concurrent duplicate commands, cold replay, withdrawal and a separate alarm approval on one host. Grouped runners, physical failure tests and production routing remain open.

**Stage 4c · Assigned order broker.** The [isolated order exercise](node-supervision.md#assigned-order-broker) runs the intake and provider through two restricted SSH invocations. Control authenticates each event and owns the receipt, replay and database write. The tests use one Docker host. Remote room execution, grouped runners, physical node failure tests and production routing remain open.

**Stage 4b · Assigned site HTTP handlers.** The [site pilot](node-supervision.md#assigned-site-http-handlers) sends one approved HTTP request and its reviewed data snapshot through the assigned Worker path. Control keeps access checks, shared limits and static delivery. The mixed live example still runs locally. Remote rooms, broker integration, grouped runners, multi-host testing and production routing remain open.

**Stage 4a · Assigned Worker invocation.** The [one-call pilot](node-supervision.md#assigned-worker-invocation) routes a reviewed plugin handler through the shared pool to a pinned offline Supabase container over SSH. Control validates the proposal after confirmed cleanup. Site handlers, rooms, grouped runners, production routing and physical multi-host verification remain open. Stage 3 storage and automation restrictions remain in force.

**Stage 3j · Team storage verification.** The [offline filesystem check](node-supervision.md#team-storage-verification) tests two writers and a read-only viewer over SSH, including lock contention, atomic replacement and restoration of a private copy. The local fixture uses a single Docker host. Keep project placement pinned until physical cross-node validation, membership revocation, backup and failover checks pass.

**Stage 3i · Assigned lifecycle hooks.** A [private endpoint exercise](node-supervision.md#assigned-lifecycle-hooks) delivers one approved lifecycle event over SSH with shared hook limits. Only login and online events may wake an assigned personal desktop. Operators provision the page process. Automatic remote startup, script and prompt hooks and production integration remain open.

**Stage 3h · Assigned deferred posts.** An [isolated scheduler sweep](node-supervision.md#assigned-deferred-posts) claims approved one-time posts before waking the assigned personal desktop over SSH. Only preflight failures can retry. The normal scheduler, recurring jobs and manual runs keep their existing routes.

**Stage 3g · One OpenCode sandbox turn.** The [isolated turn exercise](node-supervision.md#one-opencode-sandbox-turn) runs a reviewed message through the pinned daemon and releases the answer after cleanup and a final account and placement check. Tests use a simulated provider. Dashboard conversations, other automation and shared storage across nodes remain open.

**Stage 3f · Restricted sandbox completion.** The [one-use broker](node-supervision.md#restricted-sandbox-completion) handles a single approved instance model call with networking disabled. Control holds the prompt, provider access and usage ledger. The exercise uses a disposable client and a simulated provider.

**Stage 3e · Sandbox lifecycle.** The [node exercise](node-supervision.md#sandbox-lifecycle) reserves separate sandbox capacity and starts a network-off daemon over SSH. It checks approved copy-in, idle expiry, revocation and scratch cleanup.

**Stage 3d · Scheduled job claims.** The [scheduler](#scheduled-job-claims) records a due occurrence in SQLite before waking a desktop or starting a delivery. Migration 0063 applies to normal startup. Interrupted dispatches report an uncertain outcome.

**Stage 3c · Team project notes.** The [shared memory exercise](node-supervision.md#team-project-notes) lets two supervised accounts create and read project notes through control's OpenViking gateway. A local server verifies sharing and revocation on one host. Desktop UI integration and shared storage across nodes remain open.

**Stage 3b · Team desktop supervision.** The [one-node exercise](node-supervision.md#team-desktop-supervision) verifies mounts, checks membership during use and stops disposable groups on withdrawal or disconnect. It uses offline containers and a separate one-use SSH grant. Live desktop integration, cross-node project storage and host failure recovery remain open.

**Stage 3a · Team project placement.** The [reservation pilot](node-supervision.md#team-project-placement) checks overlapping memberships and confirmed project locations, then reserves the requested desktops atomically. Migration 0062 keeps private storage roles, memory mode and shared mounts with the generation. Normal startup stays local.

**Stage 2f · interrupted source stop.** The [pilot coordinator](node-supervision.md#interrupted-source-stop) retries one reserved move's terminal stop after reconnecting to the approved source. The SSH exercise covers interrupted sleep, controller restart, a lost acknowledgement, exclusive volume attachments and cross-account denial on one daemon. Physical multi-host recovery, cloud storage fencing and provisioning remain open.

**Stage 2e · personal desktop transfer exercise.** A [disposable test](node-supervision.md#personal-desktop-transfer-exercise) checks a real Chrome cookie and local storage, a workspace export, an installed executable, plugin settings and scoped OpenViking recall after the same verified three-volume copy. It uses fresh containers on one host. Physical handoff, disconnected-node recovery and provider automation remain open.

**Stage 2d · live destination check.** After a personal desktop move the [operator check](node-supervision.md#live-destination-check) inspects the running replacement, probes chat, screen and memory, then checks a workspace export and scoped OpenViking search against independent source fingerprints. The pilot keeps traffic approval separate. Physical multi-host migration, browser state validation and provider automation remain open.

**Stage 2c · personal OpenViking transfer check.** The [offline check](node-supervision.md#personal-openviking-transfer-check) compares the approved embedding provider, model and dimension with both copies of the personal index. A disposable test starts a second OpenViking server on the copy and checks scoped retrieval with a local model fixture. Real provider validation, physical handoff and automatic provisioning remain open.

**Stage 2b · offline storage copy.** The [operator command](node-supervision.md#offline-storage-copy) copies home, installed tools and optional personal OpenViking storage from a stopped, reserved desktop into a fresh staging directory. It compares the contents and metadata before reporting success. The operator still controls the mounts, writer exclusion and final handoff. Physical node migration, live OpenViking validation and cloud provisioning remain open.

**Stage 2a · cold desktop handoff.** The [placement registry](node-supervision.md#cold-desktop-handoff) now reserves destination capacity across restarts, blocks a competing resume and atomically transfers the placement and exclusive volume ownership of an unpinned desktop after independent verification. Migration 0061 records moves and consumed generation IDs. The trial retains Docker volumes on a single host. Copying or attaching storage across physical machines, validating real OpenViking indexes and automating provider operations remain open. The earlier pilots retain their existing restrictions.

**Stage 1r · desktop read gateway.** Operators can now [run the isolated loopback API](node-supervision.md#desktop-read-gateway) against their reviewed fleet. Approved logins can read their own chat history and personal OpenViking results from running desktops. The command leaves normal startup unchanged. The exercise uses two SSH endpoints on one Docker host. Real multi-host verification, dashboard sign-in on the gateway, remote writes and cloud provisioning remain separate work.

**Stage 1q · operator preflight.** The [desktop fleet check](node-supervision.md#desktop-fleet-preflight) verifies the supplied running assignments against the control database, pinned SSH endpoints, desktop groups and required service endpoints. It reports failures in inventory order without starting, stopping or repairing a group. This is a prerequisite check for the physical multi-host trial. It grants no traffic or provisioning authority.

**Stage 1p · multiple assigned desktops.** A [fixed inventory](node-supervision.md#fixed-desktop-inventory) connects one isolated personal dashboard to independently approved desktop groups. The exercise uses two SSH endpoints on one Docker host. It checks separate chat histories and personal memory, recovery with a bad host pin and revocation during a screen connection. The physical two-machine trial, provisioning, shared projects, Worker placement and storage handoff remain open.

**Stage 1o · installed plugin pages.** The [Classic page pilot](node-supervision.md#assigned-plugin-page-pilot) displays a reviewed, read-only app tab served by the assigned desktop. A change to the installation or frame revision invalidates access. Interactive plugin runtimes, page startup, Desktop Mode leases, agent callbacks and public hooks remain separate work.

**Stage 1n · assigned desktop previews.** The [preview pilot](node-supervision.md#assigned-preview-pilot) loads a reviewed, self-contained HTML page from the running desktop inside the existing dashboard frame. The frame expires on sleep and never starts a desktop. Interactive previews, live reload and reverse callbacks still need separate integration.

**Stage 1m · assigned chat attachments.** The [attachment pilot](node-supervision.md#dashboard-attachment-pilot) delivers approved dashboard files to the running desktop before posting the turn. Control checks the exact bytes, uses a separate write key and preserves inline images and PDFs within the event limit. This covers joined files in personal chat. General workspace writes, queued turns and plugin handoffs remain separate work.

**Stage 1l · assigned workspace downloads.** The [export pilot](node-supervision.md#workspace-export-pilot) serves approved files, images, videos and 3D models from a running personal desktop through the existing dashboard links. Reads are confined to a dedicated export directory and expire on sleep. General folder browsing, automatic media snapshots and plugin file handoffs remain separate work.

**Stage 1k · reversible desktop sleep.** The [sleep pilot](node-supervision.md#reversible-sleep-pilot) can stop an assigned desktop, including personal memory and screen, and resume it on the same node. Recovery honors the saved intent. Each transition invalidates older requests and streams. Sleeping keeps the reservation, mounts and capacity. Reclaiming hardware still requires the separate storage handoff and removal steps below.

**Stage 1j · dashboard wake.** The [wake pilot](node-supervision.md#dashboard-wake-pilot) lets an approved personal login start its assigned desktop and poll readiness through the dashboard. Startup recovery and dashboard requests share the same inspection, repair and service checks. This requires an existing reservation with running intent. Automatic placement, node provisioning and production integration remain open.

**Stage 1i · assigned desktop screen.** The [screen pilot](node-supervision.md#assigned-screen-pilot) connects the dashboard’s noVNC viewer to an existing held display on the assigned node. Control serves trusted viewer assets and checks the operator approval, session, generation and hold during the connection. Screen creation and hold changes still need separate routing.

**Stage 1h · personal OpenViking.** The [memory pilot](node-supervision.md#personal-memory-pilot) routes the companion’s personal recall and the dashboard’s search health check to the assigned memory sidecar. Only the scoped user credential travels over the approved stream. Memory writes, shared gateways and storage moves remain outside this pilot.

**Stage 1g · dashboard prompts.** The [prompt pilot](node-supervision.md#dashboard-prompt-pilot) can send one approved text turn to an existing idle conversation on a running assigned desktop. Control checks the session and thread, pins the model and spends the approval before dispatch. The isolated listener stays read-only by default. Full chat support still needs remote preparation for scoped tools and reviews, plus queue and wake handling.

**Stage 1f · conversation history.** The [history pilot](node-supervision.md#dashboard-history-pilot) reads sessions, status and paged messages from an assigned desktop. Incremental sync runs on control. These reads never wake a desktop. The history adapter alone refuses OpenCode writes.

**Stage 1e · dashboard events.** The [event pilot](node-supervision.md#dashboard-event-pilot) delivers an assigned desktop's OpenCode events through the existing authenticated dashboard WebSocket on an isolated server. It checks each session and reconnects after reassignment without waking sleeping desktops. Normal startup remains local.

**Stage 1d · restart and readiness checks.** The [recovery pilot](node-supervision.md#desktop-recovery-pilot) reconciles approved desktop assignments, shares concurrent wakes and checks chat, screen and personal memory endpoints before admitting a stream. Interrupted stops retain their reservations. Normal startup and the dashboard still use local Docker.

**Stage 1c · isolated application streams.** The [routing pilot](node-supervision.md#application-routing-pilot) connects control to chat, screen and personal memory services on the approved node. The dashboard still uses the local path.

**Stage 1b · isolated node supervision.** The [supervisor pilot](node-supervision.md) uses authenticated SSH to inspect, wake and stop a pre-approved desktop group. The real Docker test uses disposable containers on loopback. Normal desktop routing stays local.

**Stage 1a · placement tests only.** Migration 0058 adds the [registry](../packages/db/src/placement.ts) to control SQLite. No nodes or quotas are configured by default. The existing Docker launcher and the [desktop request builder](../apps/control/src/desktop-placement.ts) share CPU and RAM limits. Normal startup still uses local Docker directly. No new listener, configuration flag, credentials or cloud resources are required.

Run the following tests from the repository root with Bun 1.5.0. They use temporary databases and synthetic node observations. The two-process test races for the final slot. The desktop scenario confirms that a new generation can reserve the same volume IDs on a different node after removal. It does not move data or validate a real detach.

```sh
bun --no-env-file test packages/db/src/placement.test.ts apps/control/src/desktop-placement.test.ts
```

The internal API accepts trusted controller inputs only. Register immutable node IDs with allocatable capacity after host overhead, eligible workload kinds and region. Configure instance and per-owner quotas for each kind. Pass currently ready node IDs at reservation time. Draining excludes new reservations without interrupting active work. Use globally unique workload IDs within each kind and one stable, never reused generation ID per wake attempt. A replay returns the existing state. Only a newly created reservation starts a new operation. Inspect active rows after a restart and reconcile them with the node before acting. A stop request retains every resource until the controller verifies removal and storage detachment.

Each volume ID denotes exclusive storage. Shared project mounts require separate access checks. The pilot retains removed generations for retry detection. Before enabling live traffic, define retention and account deletion handling, require fresh node authentication after restore, and complete application routing, health verification and recovery across hosts. Roll back the binary with the additive tables intact. No desktop image change is required.

## What the operator deploys

| Component | Responsibility | Scaling rule |
| --- | --- | --- |
| Dashboard and site gateways | TLS, dashboard API, streaming, previews, site aliases and live connections | Preserve separate dashboard, plugin and site origins. Start with one active gateway for each existing listener. |
| Control plane | Accounts, authentication, permissions, vault, model routing, schedules, billing records, notifications, placement and recovery | One active controller and scheduler initially. Keep capacity reserved for them during spikes. |
| Desktop nodes | OpenCode, CLI providers, Linux screen and noVNC, browser, local tools, plugin pages and personal OpenViking | Add machines for concurrent users. Keep one user's desktop components together. |
| Memory and project storage | Personal and shared OpenViking data, workspaces, project files and indexes | Retain data independently of compute. Scale personal memory across users and place managed team memory on stable capacity. |
| Worker nodes | Execute Open Bot Worker API handlers for approved apps and websites | Add capacity for eligible queued work independently of desktops. Serve static files without launching a runner. |
| Sandbox nodes | Restricted conversations and temporary files | Schedule independently with their own network, expiry and resource limits. |
| Persistent services | Control SQLite, plugin and Team Pack databases, site builds, room state, receipts, media and backups | Keep one authorized writer per store. Measure storage and write pressure separately from compute. |

A **node** is a machine. A **Worker** is the Open Bot application API and its deployed handler. A **runner** executes that handler in the pinned runtime. These roles can share hardware where isolation permits. A node provisioned for desktop demand does not automatically gain authority to run a Worker or read a team's memory.

## Deployment choices

- **Single host.** Preserve the current setup, update and recovery workflows. Implement the local Docker backend first so the same scheduler can exercise the existing behavior.
- **Fully hosted.** Provision a stable OVHcloud control VM, private network, retained storage and a pool of replaceable compute VMs in one region. Reserve baseline capacity for shared services. Allow extra compute to return to zero when empty.
- **Hybrid.** Keep the current host as controller and first compute node. Join extra machines over a mutually authenticated private connection. Existing local volumes stay on their host until explicitly migrated. New eligible users can start on cloud storage immediately. A local disk cannot follow a desktop to a cloud VM by changing a route.

Use [OVHcloud Public Cloud instances](https://www.ovhcloud.com/en-ca/public-cloud/compute/) for the first implementation. They let the node supervisor manage the existing Docker workload types. Use [vRack networking](https://docs.ovhcloud.com/en/guides/public-cloud/network-services/vrack) where available and an authenticated encrypted tunnel for other hosts. Follow the [block storage attachment rules](https://docs.ovhcloud.com/en/guides/public-cloud/compute/create-and-configure-an-additional-disk-on-an-instance) for the selected region and volume class. Verify quota, attachment limits and detach behavior before admitting a node. The [Serverless offering](https://docs.ovhcloud.com/en/guides/public-cloud/serverless/serverless-faq) is a possible later option for individual handlers. The instance must work without it.

## Preview capacity and cost

Run this from a trusted checkout with Bun 1.5.0. It works before installation and leaves Compose, the placement database and cloud resources untouched, even when `OPEN_BOT_QUICK=1`. Normal setup still targets one host.

```sh
bun run setup -- --scaling-plan deploy/scaling.example.json
```

The [example](../deploy/scaling.example.json) uses **invented prices**. Its two manual nodes and fixed services total CAD 35 per month. With no extra nodes kept warm the total stays at CAD 35. One extra machine at CAD 0.075 per hour for all 720 hours brings the estimate to CAD 89. The budget is CAD 100.

Copy the example outside the checkout and pass its path instead. Use one regional quote, currency and billing period throughout. The command makes no price lookup. Account for applicable discounts, taxes, traffic and variable usage in the inputs. Budget for retained services even when the pool is empty. Keep credentials, SSH keys, customer identifiers and provider account details out of the plan. The report prints the node and flavor labels.

- Use version 1, one region label, a three-letter uppercase currency label and 28–31 days. Choose `single` for exactly one manual machine with `pool` set to `null`, `hybrid` for an existing controller with additional capacity, or `hosted` for a dedicated cloud controller. The latter two can also run with only manual hosts.
- Enter charges as integer millionths of the currency unit, up to 9,007,199,254,740,991 per input. Enter the monthly controller, network, retained storage and backup estimates separately in `fixedMonthlyMicros`. Include each manual node's incremental monthly cost once. Use zero for included costs. Set a positive `budgetMicros`.
- List 1–128 manual machines with unique case-sensitive IDs. Capacity describes the resources available after reserving host overhead. Use CPU in thousandths of a core, memory and disk in MiB and an integer count of attachment slots. The permitted kinds are `desktop`, `memory`, `worker` (Open Bot API handlers) and `sandbox`. Keep standalone memory on stable hosts. A desktop needs at least one core, 1,024 MiB and two slots including the screen. Personal OpenViking brings the minimum to two cores, 2,560 MiB and three slots. Include additional project mounts where applicable. A built-in sandbox needs at least one core, 1,024 MiB of memory, 1 MiB of disk and one scratch slot. A Worker needs at least two cores and 512 MiB of memory. Check each actual workload and concurrent reservations separately.
- Set `pool` to `null` or supply one flavor, its capacity, a positive hourly rate and the warm and maximum node counts. The maximum includes warm nodes. Preview up to 128 machines. Start the pilot with at most one additional VM after verifying two manual hosts. A preview grants no authority to provision, register, route, or remove machines.
- Use a regular JSON file up to 64 KiB. Use plain decimal integers, the exact keys shown and unescaped ASCII labels. Start region, flavor and node IDs with a letter or digit and use only letters, digits, dots, hyphens or underscores, up to 63 characters. Duplicate keys and unknown fields fail validation.

The JSON report gives monetary totals as decimal strings with six fractional digits. Each scenario assumes full-month use at the supplied hourly rate. `belowBudgetNodes` counts additional machines that fit strictly below the threshold, including any warm machines, capped by the configured maximum. Exit 0 means all scenarios fit. Exit 3 preserves the report and names the first scenario at or above budget in `budgetReachedAt`. Exit 2 indicates invalid input or usage. No status confirms provider availability, readiness, workload fit or actual spend.

## One-machine scaling pilot

Stage 5c adds [scaleFleet](../scripts/scale-fleet.ts) and [migration 0065](../packages/db/drizzle/0065_scaling_nodes.sql). The pilot has no production entry point or OVHcloud credentials. Use the [tests](../scripts/scale-fleet.test.ts) to rehearse with a simulated provider. Before any cloud trial, verify two physical hosts under [manual fleet registration](node-supervision.md#manual-fleet-registration). Keep production Worker routes and marketplace distribution closed.

### Controller contract

1. Use a dedicated SQLite connection to the migrated pilot DB, an approved plan in its original JSON form, one stable deployment ID and a trusted `FleetAdapter`. Construct `scaleFleet(sqlite, planText, deployment, provider)`. Require 2–32 manual nodes, matching undrained registry entries, and one optional extra machine with `pool.max` set to 1. Independently confirm quota and spending authority before purchasing capacity. Keep the plan and deployment ID stable until the operation ends. Each change to the validated plan can change the operation binding.
2. Call `reconcile` with a fresh sample. Its `healthyManual` array must cover all approved manual nodes. Supply a synchronous `current()` check for authority to perform the operation, verified inventory freshness, queue eligibility and emergency stop. A purchase also requires available provider quota and current spending approval. Implement the adapter’s synchronous `canCreate(previous)` check for each purchase. Use a fresh, independently authorized sample for reconciliation and verified removal, which can proceed without purchase quota or spending approval. Never perform I/O inside either callback. Return false on uncertainty. Use a separate provider operation deadline and pass only verified, deployment-scoped inventory to the controller. Check authority again at the provider boundary. Do not expose this interface to users or agents.
3. Supply `queued` only for an authorized, portable request waiting on capacity. Pass the complete unpinned placement shape before destination selection. Include screen and personal memory in desktop demand. Team projects and pinned data require independent storage preparation. Use separate upstream wait thresholds for sandbox and Worker pressure. Keep Worker deadlines unchanged and use warm capacity for HTTP. Each invocation still needs its own reviewed grant. The controller only assesses fit. The scheduler must reserve again against fresh ready IDs and authorize before dispatch.
4. Supply `blocked` for policy or account denials, model saturation, storage contention and other bottlenecks that another VM cannot fix. Supply `idle` with the continuously measured idle duration only after confirming there is no eligible work. The pilot keeps one machine when `warm` is 1. With zero warm capacity it requires five idle minutes before draining. The configured budget threshold includes a full month of the added VM. A missing or stale spend check must block purchases even if the estimate fits. Keep reconciliation and verified removal available.

### Inventory and recovery

The [operation journal](../packages/db/src/scaling.ts) records a generated node ID, policy digest, provider machine ID once known and lifecycle phase. Use the node ID as the operation key, scoped to this deployment. The adapter must constrain every action to its assigned project, role, region, flavor and ownership. It must never identify a control or manual host as a dedicated managed machine.

| Provider report | Required evidence and result |
| --- | --- |
| `unknown` | Return this for stale, ambiguous, partial or multiple matches. Keep reservations and reconcile again. |
| `empty` | Confirm the complete managed inventory is empty. A pending or deleting machine still occupies the slot. |
| `busy` | Identify the pending or occupied machine. Bind its ID during startup. Keep waiting for readiness or safe detachment. |
| `verified` | Verify the exact image set, capacity, keys, machine identity and health through independent checks. Only then admit the node. |
| `never-created` | Require conclusive evidence that creation never took effect and cannot complete later. Only an unbound start can be retired this way. |
| `detached` | Independently verify drain, stopped workloads, no remaining owners or memory services, and detachment of every retained disk. Only the matching disposable VM may be deleted. |
| `deleted` | Confirm terminal removal of that exact machine before freeing the slot. Keep its identity retired and preserve retained data. |

An active placement, even asleep or stopped, or a pending move blocks drain. A database trigger prevents reopening a drained or retired managed node. Each create or delete intent commits before the provider call. A timeout, interruption or withdrawal after commit can leave an operation unresolved even if the call never began. Do not replay it. Inspect `status()`, fence prior senders and compare authoritative provider history and inventory with the journal. A missing list entry alone proves neither failure nor deletion. A stuck deletion requires independent reconciliation, renewed approval and verified removal before reporting `deleted`. Never infer new authority from a restored journal.

Back up before upgrading. Ship the DB package and pilot tools together. For rollback stop the pilot, reconcile outstanding work offline, leave affected hosts drained and preserve migration 0065, its trigger and retired identities. Keep controllers disabled after restore until the previous writer is fenced and every managed resource has been reconciled. No image change.

```sh
bun --no-env-file test --timeout 60000 packages/db/src
bun --no-env-file test --timeout 60000 scripts/{scale-fleet,scaling-plan}.test.ts apps/control/src/desktop-placement.test.ts
bun run typecheck
```

## OVHcloud Nova pilot

The [operator library](../scripts/ovh-nova.ts) connects the [one-machine controller](#one-machine-scaling-pilot) to OVHcloud Public Cloud. **Calling `reconcile` can incur charges or delete a VM.** Setup and production control leave it disabled. The pilot dashboard can observe and pause the isolated controller but cannot call Nova directly. Tests inject a simulated HTTP service. No live cloud trial has been performed.

### Before enabling a trial

- Verify the two physical hosts and every Stage 5c prerequisite first. Use a separate project and regional quota of one VM reserved exclusively for this pool. Keep the controller, manual hosts, other VMs and their credentials outside it. Fence every other provisioner, image change, port change and storage attachment during reconciliation. Nova inventory and deletion are separate calls. They require exclusive control throughout.
- Independently review the regional catalog and [OVHcloud OpenStack token procedure](https://docs.ovhcloud.com/en/guides/public-cloud/cross-functional/using-openstack-tokens-for-multiple-calls). Use a project-scoped service user with minimum rights to validate its own token, list all project servers and their interfaces, create one VM and remove it. Supply a short-lived token from trusted private storage in memory. Keep tokens out of plans, arguments, logs, traces and persisted state.
- Prepare one approved image with an ephemeral root, exact flavor ID, SSH key pair and dedicated precreated private Neutron port. Verify network isolation, security groups, no public addresses, no automatic data disk attachments and recovery access independently. Reserve the port for this VM across replacements. Confirm the flavor label, usable capacity and hourly rate against the quote. Keep all durable data separate.
- This pilot supports regional codes like `GRA11` and the matching `https://compute.<lowercase region>.cloud.ovh.net/v2.1/<project>` endpoint only. Confirm this exact form in the service catalog. It validates project and user through [Keystone v3](https://docs.openstack.org/api-ref/identity/v3/index.html#validate-and-show-information-for-token) and requests [Nova 2.1](https://docs.openstack.org/api-ref/compute/) for server details including flavor IDs and attached volumes. Incompatible projects stay on manual capacity.

### Operator contract

For new machines use [the Stage 5f bootstrap](#replacement-node-bootstrap) and construct `ovhFleet(db, planText, config, bootstrap)` on a dedicated pilot connection under Bun 1.5.0. Follow the [test fixture](../scripts/ovh-nova.test.ts) for the exact shape. Set a stable `deployment` label, 32-character lowercase hexadecimal `project` and `user` IDs, matching plan `region` and `flavor`, key pair name `key`, and lowercase UUIDs for `flavorId`, `image` and `port`. The policy digest includes these settings. Preserve them for the entire lifecycle. A different token for the same scope can be used each time.

Call `reconcile(sample, token, proof?)` with a fresh Stage 5c sample. Include [spending evidence](#spending-controls) in `sample.spend` for any new VM. A trusted operator must keep `current()` valid only while the exclusive lease, project visibility, health, identity, independent proof and approvals for the specific operation remain valid. For a purchase, also require available provider quota and revoke the sample if the spending evidence changes. On any doubt revoke the sample. Reconciliation and verified removal can use a fresh sample without `spend` or free purchase quota. This interface assumes a trusted caller. Never accept proofs or configuration from an app, guest or dashboard request.

1. Read `status()` for the operation's `node`, `policy` and any bound `machine`. Inventory reads cover the whole regional project. A second server, pagination, foreign identity, ambiguous reply or failure blocks progress. Recheck the empty inventory before creation. A successful create binds the returned UUID. On a lost reply reconcile the unique matching tagged server. Never replay the request.
2. Supply `{ node, policy, machine, state: "verified" }` only after independent host verification as specified above. A server marked ACTIVE alone cannot qualify. Initial admission requires zero attached volumes and exactly one active interface on the approved port. After draining, independently verify workload shutdown and storage detachment before supplying `"detached"` for that same identity. The adapter checks inventory again before deletion and requires zero attached volumes.
3. The 15-second deadline covers all provider calls in a sample. On interruption keep the intent and follow [inventory and recovery](#inventory-and-recovery). Only an empty inventory **and** independent terminal proof permit `"deleted"` with the same UUID or `{ node, policy, state: "never-created" }` for an unbound failed start. Fence delayed requests first. Review unresolved responses offline. A missing server by itself never releases an outstanding slot.

Run the Stage 5c checks and `bun --no-env-file test --timeout 60000 scripts/ovh-nova.test.ts`. Ship the operator scripts together. No migration, image rebuild or production change. To roll back, disable the pilot, fence the writer, reconcile outstanding requests and retain the journal and every retained resource. Keep automation off until the independent verification and live spend checks are available.

## Retained OVHcloud infrastructure

Stage 5e provides a [Terraform root](../deploy/ovhcloud/main.tf) for the fully hosted pilot. Keep two independent states. **Applying a plan creates billable resources.** Tests use [mock providers](https://developer.hashicorp.com/terraform/language/tests/mocking). No real cloud deployment has been verified.

| Role | Managed resources | External prerequisites |
| --- | --- | --- |
| `control` | Private port, firewall, one stable control VM, separate single-writer disk and private Swift backup container | Approved control image, key pair, unused container name and regional volume class |
| `pool` | Private port and firewall only | Dedicated project, one-VM quota, approved node image and key pair for the Nova user |

Terraform never creates the replaceable VM. Only the [Nova pilot](#ovhcloud-nova-pilot) can request that VM. The [control cloud-init file](../deploy/ovhcloud/control.yaml) sets SSH defaults, regenerates the host key and writes a role marker. It does not start Open Bot, format or mount a disk, upload backups or authorize any workloads. Node image preparation, live cost enforcement and application deployment remain separate.

### Network and account preparation

1. Reserve separate control and pool projects in one supported region. Connect both to [the same vRack](https://docs.ovhcloud.com/en/guides/public-cloud/network-services/known-limits). Prepare project-owned, non-external, non-shared IPv4 subnets with DHCP, [port security](https://docs.ovhcloud.com/en/guides/public-cloud/cross-functional/security-group-private-network) and verified private reachability. Reserve distinct host addresses across projects. Coordinate DHCP allocations across any shared segment. Keep the networks, routes, relay and DNS outside these states. Verify address ownership, no public mappings, isolation and effective firewall rules independently.
2. Allow SSH from one private administration address to control, then from control to the pool port and each of 2–32 manual hosts. The only configured application egress beyond SSH is TCP 443 to a private relay. Provide the approved hosts with static name resolution to a TLS passthrough relay for required HTTPS endpoints. Preserve the original certificate, hostname and TLS validation. The Nova adapter disables explicit and environment proxies. Verify DHCP, metadata delivery, clock synchronization and console recovery on the selected images before use. There is no public listener or general internet route in this template.
3. Use separate, least-privilege OpenStack profiles in a private `clouds.yaml` outside the checkout. Check the endpoint catalog, TLS trust and project scope. Clear conflicting environment overrides. Keep profiles, credentials, endpoint configuration and permissions immutable from planning through apply. Discard the plan and start over after any change. Reserve a fresh, unused [private Swift container](https://docs.ovhcloud.com/en/guides/storage-and-backup/object-storage/pcs-create-container) name. Verify ACLs after creation. Keep Terraform credentials off the VMs. Use a separate, restricted pool runtime user for Stage 5d.
4. Replace every placeholder in a private copy of [the example](../deploy/ovhcloud/fleet.tfvars.example). Use the same file for both states. Match manual addresses to the [registration inventory](node-supervision.md#manual-fleet-registration), region and flavor to the approved scaling plan, and charge estimates to the reviewed infrastructure. Use approved image and flavor UUIDs and existing key pair names. Verify sufficient capacity after host overhead. Check all fixed and variable charges, quota and the two physical hosts before any automatic provisioning.

### Verify and deploy

Use Terraform 1.12.2 with the checked-in provider lock and Bun 1.5.0. Run these offline checks from the repository root. Initialization downloads the pinned provider.

```sh
terraform -chdir=deploy/ovhcloud init -backend=false -lockfile=readonly
terraform -chdir=deploy/ovhcloud fmt -check -recursive
terraform -chdir=deploy/ovhcloud validate
terraform -chdir=deploy/ovhcloud test -var-file=fleet.tfvars.example
cloud-init schema -c deploy/ovhcloud/control.yaml
bun --no-env-file test scripts/dockerignore.test.ts scripts/ovh-nova.test.ts
```

For an authorized pilot, use fresh private copies of the tracked Terraform files outside the repository. Keep one working directory per role. Use encrypted storage, exclusive state locking, restricted file modes and independent state backups. Never share a state between roles, reuse an existing deployment name, copy plugin caches into the project or put credentials in variables. From the appropriate private copy, plan first. Substitute the approved paths and profile names.

```sh
umask 077
terraform init -lockfile=readonly
terraform plan -var-file=/secure/fleet.tfvars -var=role=control -var=cloud=ob-control -out=control.tfplan
```

Review every action, authenticated project, existing resource, route and cost before applying the exact saved plan with `terraform apply control.tfplan`. For the separate pool directory repeat with role `pool`, profile `ob-pool` and filename `pool.tfplan`. Verify `terraform output -json control` against the actual instance, attached disk and backup destination. Pin the host key from an independent console. Keep services disabled until the disk is identified by volume ID, mounted safely and tested for recovery. Use `terraform output -json nova_pool` in the pool directory as input to independent review of the Stage 5d configuration. A plan or output grants no deployment authority.

For rollback stop the controller and fence the writer. Inspect both states and the lifecycle journal, reconcile any pending VM, preserve the disk, backup container, ports, identity binding and state backups. The state binding also blocks changing the controller image or size in place. Investigate drift offline. Keep the resource definitions and [destruction guards](https://developer.hashicorp.com/terraform/language/meta-arguments/lifecycle#prevent_destroy) in place. They cannot protect resources removed from configuration or changed outside Terraform. Never destroy or replace a retained resource as part of scale-in. No schema, image build or production routing change.

## Replacement node bootstrap

Stage 5f connects the [Nova pilot](#ovhcloud-nova-pilot) to [first boot](../scripts/ovh-bootstrap.ts) and the [restricted host probe](../scripts/ovh-node-probe.ts). Use only after completing the independent Stage 5c–5e prerequisites. The pilot still needs a trusted operator, a verified host key and a fresh proof. Neither the dashboard nor normal startup can provision a machine.

### Prepare the approved node image

- Use a clean Linux amd64 image with [cloud-init](https://cloudinit.readthedocs.io/en/latest/reference/modules.html), OpenStack config drive support, OpenSSH, a local Docker engine, Bun 1.5.0 at `/usr/local/bin/bun` and a reviewed read-only checkout with its installed dependencies at `/opt/open-bot`. Preload the exact approved Docker images. Remove prior cloud-init instance state, machine and Docker identities, host keys, login keys, credentials and workloads before capturing the image. Require unique identities on first boot. Start no Open Bot services.
- Prepare the dedicated `ob-probe` Linux user and group with a usable shell, no interactive access, no user-controlled startup files and access to inspect the local Docker engine. Treat this account as a host administrator. Require public-key authentication and the sole authorized key file `/etc/ssh/authorized_keys/ob-probe` for this account. Disable alternate key sources, user environment overrides, user RC files, forwarding, TTYs, passwords, keyboard-interactive and root login. Keep the home directory, checkout, executable paths and parent directories of both generated files under trusted control. Precreate `/etc/ssh/authorized_keys` and `/etc/open-bot` as root-owned, non-writable by the probe user and traversable by it.
- The [Nova create request](https://docs.openstack.org/api-ref/compute/#create-server) requests a config drive and supplies base64 cloud-config. The configuration regenerates an Ed25519 SSH host key, disables metadata key import and writes a private capacity grant and a public key restricted to one read-only command late in boot. Keep the Nova key pair separate. Check that the image and vendor agents cannot import extra keys or start a shell. The private controller keys and cloud credentials stay off the config drive.

### Approval and admission

Pass the following fourth argument to `ovhFleet(db, planText, config, bootstrap)` alongside the Stage 5e `nova_pool` configuration. The [fixture](../scripts/ovh-nova.test.ts) exercises a desktop. This example shows the shape for a Worker and sandbox pool. Replace all placeholders.

```json
{
  "address": "10.10.0.20",
  "probeKey": "ssh-ed25519 REPLACE_WITH_PUBLIC_KEY_BLOB",
  "identity": "/srv/open-bot/pool/probe-key",
  "knownHosts": "/srv/open-bot/pool/known-hosts",
  "images": {
    "worker": "REPLACE_WITH_WORKER_IMAGE_ID",
    "sandbox": "REPLACE_WITH_SANDBOX_IMAGE_ID"
  }
}
```

1. Match `address` to the reserved private IPv4 address. Use a separate unencrypted Ed25519 probe key, with no comment or options in `probeKey`. Keep its private key and host pin in private directories under absolute paths. Use regular operator-owned files with mode 0400 or 0600. Follow the [manual role rules](node-supervision.md#manual-fleet-registration) for all image IDs. Each desktop requires agent, screen and personal OpenViking images. Use the reviewed Worker image for Open Bot API handlers. The private probe key must match before creating a VM. The controller checks its file identity again before sending the request. A missing key does not block removal of an already drained machine.
2. Preserve the bootstrap settings and exact software revision until the operation ends. The policy includes the address and generated configuration template. After creation, verify the new VM and SSH host key independently through a trusted console. Replace the previous pin with exactly one line containing the literal address, `ssh-ed25519` and the public host key blob separated by spaces. Never learn a key from first contact. Keep the SSH server on port 22.
3. Supply the independent Stage 5d `verified` proof. Initial admission verifies the sole port address, completed cloud-init status, Nova instance UUID, host capacity and image IDs with a fresh SSH challenge. The controller checks inventory again after the probe and checks both SSH files immediately before acquiring the database lock. Keep them immutable through admission. The transaction uses the in-memory authorization and deadline only. The provider and SSH share a 15-second deadline. Missing or stale evidence holds admission. Reconcile with a fresh sample. Never replay a creation request. Check host uniqueness against the baseline separately.
4. The three-argument Stage 5d constructor can reconcile a legacy operation only. It cannot start a new VM. Finish previous operations with their original configuration before upgrading. Roll back by stopping the pilot, fencing the writer, retaining the database and reconciling existing VMs with the matching adapter. Revoke the probe key on retirement. Ship controller scripts and the reviewed node image together. No schema, application image or production routing change.

Run the following after the Stage 5d checks on the disposable Linux Docker host used for [manual registration](node-supervision.md#manual-fleet-registration). Supply the reviewed Worker image ID and install cloud-init for schema validation. The test uses real SSH and Docker on one host with synthetic cloud-init status and instance metadata. It does not boot an OVHcloud VM.

```sh
TEST_NODE_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 scripts/ovh-bootstrap.test.ts scripts/register-scaling-nodes.test.ts
bun run typecheck
```

## Rolling manual node updates

The [fleet updater](../scripts/update-fleet.ts) uses a [dedicated restricted SSH command](../scripts/roll-scaling-node.ts) for 2–32 registered manual hosts in the isolated pilot. Each successful step switches one idle node's active capacity grant to the approved image IDs. It preserves running workloads and existing grants. It does not pull images, recreate containers, change Compose services or authorize execution. New workload grants still require separate review against the active IDs. The normal single-host updater is unchanged.

### Preparation

1. Use a dedicated Linux controller with one trusted operator and the migrated pilot database. Back up control, the grant files and each previous image. Finish all automatic VM operations, fence other operators, stop automatic provisioning and keep the release files and registry administration exclusive throughout. Existing drains, incomplete operations and any active automatic VM block the rollout. Preserve the adjacent database `.rollout.lock` file and each node's `rollout.lock`. Never remove a lock to clear contention.
2. Follow [manual registration](node-supervision.md#manual-fleet-registration). Confirm application, protocol, database and mixed-version compatibility independently, including rollback. Preload approved Linux amd64 images using the trusted image distribution process. Keep the same host identity, region, capacity and roles. Pin exact local image IDs. Keep a single role per image across both releases and all nodes. Reserve the Docker repository `open-bot-rollout` for these tags. Exclude competing tag writers and image cleanup. The pilot checks the image IDs, architecture, available capacity and Worker adapter contract. It cannot infer application compatibility from Docker metadata.
3. On each node prepare a trusted private directory containing independent regular files `previous.json`, `candidate.json` and `active.json`. Each uses the [node grant](../scripts/scaling-node.ts) format with `id`, `region`, `capacity` and `images`. Start with a copy of the previous file as the active grant. Keep the previous and candidate files immutable through the entire rollout. Point the ordinary registration probe at the active file. Protect all files with the manual registration ownership and mode rules.
4. Use another dedicated key per node for the rollout. Give it only the following forced command, substituting the approved absolute paths. Protect this key as authority to switch the approved pair. Keep it separate from registration and workload keys. Never allow an app or a user to request a switch.

```text
restrict,command="/usr/local/bin/bun --no-env-file /opt/open-bot/scripts/roll-scaling-node.ts /srv/open-bot/rollout" ssh-ed25519 REPLACE_WITH_ROLLOUT_PUBLIC_KEY
```

On control copy the [manual inventory](node-supervision.md#manual-fleet-registration) outside the checkout. Use the rollout identities and independently verified host pins. Each entry keeps `id`, `peer` and the previous `images` map and adds a `candidate` map of the same roles with the target IDs. Order entries for deployment. For an unchanged host use identical maps. Use private files and absolute paths. Test with a disposable database and synthetic data first.

### Stage and switch

```sh
bun run update -- --fleet stage /secure/plan.json /secure/rollout.json /secure/pilot.sqlite
bun run update -- --fleet next /secure/plan.json /secure/rollout.json /secure/pilot.sqlite
bun run update -- --fleet rollback /secure/plan.json /secure/rollout.json /secure/pilot.sqlite
```

- `stage` checks the complete fleet with a shared fresh challenge and retains both sets under `open-bot-rollout:sha256-<hex>` tags. Duplicate machines or Docker daemons fail the check. No active selection changes. A partial stage may leave extra retention tags.
- `next` stages again and selects the first outstanding node. Any placement, including a sleeping owner or pending transfer, blocks the switch. The controller commits the drain before sending the request. The node compares the grant pair, host and daemon, atomically replaces the active file and checks it again. A fresh matching receipt and unchanged registry and approvals are required to reopen the node. Inspect the result and independently check service readiness before repeating until `remaining` is zero.
- `rollback` selects one updated node in reverse inventory order. It checks the previous images on the entire fleet, allowing recovery even when a candidate image has disappeared. A budget freeze blocks forward rollout and permits verified rollback on existing capacity. Keep the approved pair of grant files available. Repeat after each readiness check.

Stop on any failure. Keep an uncertain node drained and never blindly retry a switch. Fence outstanding commands, verify the active file, both image sets and the host identity locally. Reconcile the placement registry and every pending transfer. Restore the approved grant offline if required. Only the operator may clear a prior drain after independent readiness checks. A restored database needs fresh verification. Revoke rollout keys after the exercise. Preserve rollback tags until the release and recovery window closes.

Ship the controller and node scripts together. No schema, production route or image build change. Run the following with Bun 1.5.0 on a disposable Linux amd64 Docker host with SSH, the manual registration prerequisites and the pinned Worker image. The test uses two simulated hosts for scheduling and real SSH with two disposable image fixtures on one machine. Live multi-host upgrades remain unverified.

```sh
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 60000 scripts/update-fleet.test.ts
TEST_NODE_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 scripts/register-scaling-nodes.test.ts
bun --no-env-file test scripts/update.test.ts scripts/scale-fleet.test.ts scripts/ovh-nova.test.ts
bun run typecheck
```

## Queue demand and memory pressure

Stage 5h adds [demandSampler](../scripts/scaling-demand.ts) to the [one-machine pilot](#one-machine-scaling-pilot). Keep one sampler per controller and plan. The scheduler supplies the evidence. No polling loop or production route runs by default.

1. Set positive integer `sandboxWaitMs` and `workerWaitMs` separately. Keep the latter below 10,000. Use one monotonic clock for all timestamps. On each observation supply the complete queue of up to 64 pending groups and 2–32 approved healthy manual nodes. Record the oldest host reading as `observedAt` and each host’s available MiB after system overhead. Read queue and idle state live when calling the sampler. Host timestamps limit freshness. The sampler measures waits and idle time on its own clock. On overflow, missing evidence or emergency stop revoke the sample and reset the sampler before resuming. Never truncate the queue.
2. Mark only authorized, portable groups that need a new reservation as `capacity`. Include the full placement, original entry time and absolute deadline. Reset `capacitySince` whenever another bottleneck interrupts the wait. Mark policy denials, exhausted quotas, unavailable storage, shared database contention, model provider saturation and other delays separately. The controller rechecks placement against current quotas, owners, pending moves and memory inside the SQLite transaction. A desktop wake qualifies immediately. A sandbox or Open Bot API Worker must reach its own threshold. A Worker expires at the earlier of its job deadline and ten seconds after entry. Keep warm capacity for HTTP and require a fresh grant and reservation before dispatch.
3. Supply `idle: null` while busy or uncertain. When idle, supply the ready node ID (null for an empty pool) and an activity epoch that changes on **every** interruption, even between samples. The zero-warm policy requires five minutes of continuous idle evidence for that node. Any pending entry prevents idle. A gap in coverage, sampler restart or changed epoch resets the timer. Each reading expires after 15 seconds.
4. Keep `current()` synchronous and free of I/O. Permanently revoke the observation on any change to its evidence or authority, including cancellation. Call the sampler and pass its `input` to `scaleFleet.reconcile(input)`. For Nova purchases call `fleet.reconcile({ ...input, spend }, token, proof)` with [fresh spending evidence](#spending-controls). A replacement invalidates the previous sample. Reobserve after expiry or a stale result. Follow [inventory recovery](#inventory-and-recovery) for any committed intent. Only `waiting` contains aggregate counts and oldest live capacity wait per kind before database assessment. Never log the placement input.

Ship the pilot scripts with the shared Worker deadline. To roll back, stop sampling, reconcile outstanding intents and retain the journal. No migration, image rebuild or change to Worker ingress. Run the simulated provider and SQLite checks, then the pool tests separately.

```sh
bun --no-env-file test --timeout 60000 scripts/{scale-fleet,scaling-plan,ovh-nova}.test.ts apps/control/src/desktop-placement.test.ts
bun --no-env-file test apps/control/src/workers/pool.test.ts
bun run typecheck
```

## Spending controls

Stage 5i adds [spending evidence](../scripts/scaling-spend.ts) to the [Nova pilot](#ovhcloud-nova-pilot). Only a trusted controller with independent access to current usage, regional rates and all deployment costs may supply this input. This pilot accepts operator readings. It does not fetch invoices, send notifications or authorize live deployment. Keep automation disabled without a complete, reconciled source.

1. Read `fleet.spendScope()` before collecting usage. It binds the approved plan, deployment and latest journal entry, including a retired node. Recollect after every change. Never relabel an old estimate. Verify that accrued compute includes previous machines, partial hours and charges still absent from billing exports. Include applicable traffic, tax and unreported commitments. Reconcile the provider inventory independently.
2. Supply a plain `SpendEvidence` object with that `scope`, the plan currency, current UTC calendar month in `period` (YYYY-MM) and the oldest reading in `observedAt` (Unix milliseconds). Use nonnegative safe integer millionths throughout. Include total managed VM charges to date in `computeMicros` and the positive, all-in regional rate for the approved flavor in `hourlyMicros`. Under `fixed`, provide `accruedMicros` and the additional expected `remainingMicros` separately for `control`, `manual`, `network`, `storage` and `backups`. Aggregate manual hosts once. Exclude managed VM hours from these categories.
3. Inspect `fleet.spendReport(spend)` and surface its `alert` to the operator. The report contains aggregate amounts only. Each fixed projection respects the plan minimum. Compute uses the higher rate and rounds remaining time up to whole hours. Starting, ready, draining and deleting all count as occupied. The `withCapacity` estimate reserves the larger of accrued compute plus remaining hours and a full month at that rate, using the longer of the plan and current month. This protects against an unusually short month or a late purchase.
4. Pass `{ ...input, spend }` to `fleet.reconcile` with the token and any independent proof. Revoke the purchase sample’s `current()` immediately on a superseding reading, rate change or lost authority. A report is informational. The controller evaluates the evidence again and rechecks expiry before the create intent, dispatch and Nova POST. Readings expire after 60 seconds or at the UTC month boundary, whichever comes first. Keep the host clock synchronized.

The `spent`, `projected` and `capacity` alerts indicate a threshold reached by actual charges, the current forecast or the reserve for one VM, respectively. Equality freezes all new purchases, including warm starts. Missing, stale, mismatched or invalid data produces `unavailable` and also freezes purchases. Continue observing existing work and follow the usual verified drain and deletion rules. A freeze never forces eviction. If approval expires after intent commit, follow [inventory recovery](#inventory-and-recovery). Never replay a purchase.

Run `bun --no-env-file test --timeout 60000 scripts/{ovh-nova,scale-fleet,scaling-plan}.test.ts` and `bun run typecheck`. The [Nova fixture](../scripts/ovh-nova.test.ts) uses invented rates and simulated transport. Ship the pilot scripts together. Stop purchases and reconcile all outstanding operations before rollback. Keep provisioning off on older versions without these checks. No migration or image change.

## Scaling administration

Stage 5j provides [scalingPilot](../scripts/scaling-pilot.ts) for an isolated, trusted process. It starts paused on each launch. Never connect a production dashboard, expose a public listener or start a second controller. Calling `tick` after resume can incur charges or delete the dedicated VM. Keep every [Nova prerequisite](#before-enabling-a-trial), independent proof and spending check in force.

1. Use one migrated pilot DB from `openDatabase`. Give the same object to `scalingPilot(db, planText, config, bootstrap, waits)` and the [loopback server](../apps/control/src/server.ts). Supply the approved [bootstrap](#replacement-node-bootstrap) and the two [queue thresholds](#queue-demand-and-memory-pressure). Hold the exclusive controller lease and fence all previous writers before startup. Use the integrated controller as the only provisioning path.
2. Pass only `scalingPilot: controller.admin` in the options to `createServer` on `127.0.0.1`. Log in as an instance administrator at the exact loopback origin. The [Scaling tab](../apps/web/src/admin/Scaling.tsx) shows the journal phase, last outcome, number of healthy manual hosts, lowest available memory, waits, delay reasons and projected monthly spending. The phase reflects the journal, which may require provider reconciliation. Check the last outcome before relying on readiness. The server rechecks authority on each poll. It expires readings at the earliest displayed job deadline, host freshness limit or spend expiry. The tab polls every four seconds and hides expired figures between polls. A lifecycle change requires new spending evidence.
3. After an independent operator review of identity, inventory and outstanding intents, call `controller.resume()` locally. Collect a new [spending reading](#spending-controls) for `controller.spendScope()` and call `await controller.tick(snapshot, token, spend, proof)` with each fresh scheduler snapshot. Use `controller.status()` for the internal operation binding. Skip purchases without valid spending evidence. Serialize checks and invalidate the live sample on any change. The pilot supplies no background scheduler or billing collector. Keep keys, tokens, private proofs and placement inputs out of the dashboard and logs.
4. Use **Pause automation** for an emergency stop. The server immediately withdraws authority for future scaling operations and resets idle tracking. It preserves running workloads and the operation journal. A request already sent may complete. Wait for the check to settle, fence previous senders and follow [inventory recovery](#inventory-and-recovery) before a local resume. A failure to confirm the pause requires an independent operator check. Never retry a purchase based on a dashboard result.

The [admin endpoint](../apps/control/src/nodes/scaling-admin.ts) accepts authenticated reads and an empty same-origin pause request only. The dashboard cannot provision, delete, bypass the automatic drain safeguards or grant spending authority. To roll back, pause, verify the journal and provider inventory independently, stop the pilot and remove the server option. Keep migration 0065. Ship web, control, DB package and operator scripts together. No image change.

Run these checks separately with Bun 1.5.0. The tests simulate Nova traffic and use disposable SQLite databases and loopback sessions.

```sh
bun --no-env-file test --timeout 60000 scripts/{ovh-nova,scale-fleet,scaling-plan}.test.ts
bun --no-env-file test apps/control/src/nodes/scaling-admin.test.ts
bun --no-env-file test apps/web/src/admin/Scaling.render.test.tsx
bun --no-env-file test --timeout 60000 packages/db/src
bun run typecheck
```

## Desktop provisioning progress

Use the isolated [dashboard wake pilot](node-supervision.md#dashboard-wake-pilot) with the same DB handle as the [scaling controller](#scaling-administration). Alongside `wake`, pass `progress: { source: controller.progress, select }` to `desktopHistory`. The trusted, synchronous `select(owner, tokenHash)` returns the exact pending generation approved for this account and login, or `null`. Never reuse a generation or obtain it from the browser. Withdraw approval on cancellation and invalidate the scheduler observation whenever its inputs change. Only select assigned desktops through the separate assignment callback.

1. Queue a complete, unpinned personal desktop request in the trusted scheduler and include it in a fresh controller tick. Dashboard polling cannot enqueue work, buy capacity or reserve a node.
2. With no assignment selected, `GET /api/desktop` can return `phase: "starting"` and a `provisioning` object with `stage` and `validForMs`. Home shows **En attente de capacité** for a pending request, including during a spending freeze. Only the request that caused a confirmed VM creation sees **Préparation du serveur**. The link lives in controller memory. A verified boot with space for that group shows **Serveur préparé, en attente d’attribution**. This reports completed preparation and conveys no health guarantee or reservation.
3. Refresh before the earliest eligible deadline or the 15-second observation limit. The dashboard subtracts request time and clears expired detail even if polling stalls. Pause, restart, cancellation or a failed tick withdraws the observation. A new controller cannot reconstruct the original trigger from queue order.
4. Reserve the group independently, select its approved assignment and follow the normal wake and readiness checks. Until then the progress grant gives no service access, power control or start permission. The account profile retains its existing fallback.

Run the Stage 5j checks plus the following suites separately. Use mocked Nova and disposable loopback accounts. Ship pilot scripts, control and web together. To roll back, remove the progress option and restart the isolated listener. No migration, image refresh or production change.

```sh
bun --no-env-file test --timeout 60000 apps/control/src/nodes/{history,wake,coordinator}.test.ts
bun --no-env-file test apps/web/src/dashboard.render.test.tsx
bun --no-env-file test apps/web/src/editor-wake.render.test.tsx
```

## Live scheduling pilot

Run one [scheduledScalingPilot](../scripts/scaling-scheduler.ts) in place of the raw [scaling controller](#scaling-administration) with the same arguments, private database and operator prerequisites. It starts paused and exposes the same administrative and progress interfaces. This is a trusted, in-process interface. No production route or timer starts it. A resumed tick can spend money or delete the dedicated VM.

1. After independent approval, call `resume()`. Submit each live request once through `enqueue(placement, { enteredAt, deadline, current })`. Use original monotonic times, a unique generation, the approved region and a complete unpinned group. Build personal desktop requests with `desktopPlacement` using the account limits, home, tools and personal OpenViking volumes. Sandbox and Open Bot API Worker entries measure demand only. Keep their existing grant builders, resource accounting and original deadlines. Never infer dispatch authority from this queue.
2. Keep the authorization lease synchronous and free of I/O. Return false permanently on any lost approval. Use the returned ticket’s `block(reason)` for policy, quota, storage, database, provider or other interruptions. Use `block(null)` to restart capacity timing after recovery. Cancel withdrawn, dispatched or superseded requests immediately with `cancel()`. Pause, overflow beyond 64 pending requests and restart discard the queue. Reconcile the journal before resuming. Never replay pending work automatically.
3. Call `tick(hosts, token, spend, proof)` with the [host observations](#queue-demand-and-memory-pressure) including `manual`, `observedAt`, `current` and `idle`. The scheduler builds `pending` itself. Supply the oldest reading, independent idle activity epoch and trusted live evidence. Invalidate the lease immediately on any change. Keep missing or uncertain idle evidence at `null`. For managed placement also supply `hosts.managed = { id, machine, availableMiB }` for the exact verified node and machine. A retained machine without fresh verified inventory and memory cannot accept a desktop. The controller checks the purchasing request again after Nova’s final inventory read. Reconcile a committed intent even if dispatch was refused.
4. For a personal desktop call `ticket.reserveDesktop(approve)` after a successful tick. The synchronous, read-only callback must check the current session, account permissions, exact volume roles and readiness for the supplied node and request. Only literal true authorizes reservation. Prefer fitting manual hosts before using a verified VM. Keep all network and file access outside the transaction. Recollect observations after each successful reservation, queue change or expiry. A pending placement still needs independent storage verification, assignment selection and [wake approval](node-supervision.md#dashboard-wake-pilot). This step never launches containers.

Ship the pilot scripts with matching control and DB packages. No migration or image rebuild. On rollback pause, reconcile provider operations and all pending reservations, then stop the scheduler. Keep migration 0065. Run the Stage 5j and 5k checks and the following tests under Bun 1.5.0. They use temporary SQLite databases, simulated Nova inventory and disposable approvals. Test on two physical hosts before any paid exercise.

```sh
bun --no-env-file test --timeout 60000 scripts/ovh-nova.test.ts
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/{sandbox-grant,worker-session}.test.ts
bun --no-env-file test apps/control/src/workers/pool.test.ts apps/control/src/desktop-placement.test.ts
bun run typecheck
```

## Live host memory

Use [monitoredScalingPilot](../scripts/scaling-telemetry.ts) instead of the raw scheduler on one isolated controller. Complete the [manual registration](node-supervision.md#manual-fleet-registration), [boot](#replacement-node-bootstrap) and [scheduling](#live-scheduling-pilot) checks first. This pilot reads host memory on demand. No background loop or public endpoint starts it. Calling a resumed controller can incur charges or remove the managed VM.

1. Install the matching [forced command](../scripts/scaling-node.ts) on each approved Linux host. Run directly on the host with its own Docker daemon and host memory view. Keep the dedicated SSH keys, private files and pinned images. Retain the fixed command and use separate keys and endpoints for manual and managed probes. The original capacity challenge remains supported.
2. Construct `monitoredScalingPilot(db, { plan, inventory, reserveMiB }, config, bootstrap, waits)` using absolute private paths to the reviewed plan and manual registration inventory. Set a positive whole-MiB reserve for the OS and other services on each host. Use the largest required reserve if hosts differ. Verify that each planned workload still fits. The controller subtracts the reserve from Linux `MemAvailable`, rounds down to whole MiB, floors at zero and caps the result at approved capacity. Existing reservation, image, quota and storage checks still apply.
3. Keep the same operator-only resume, queue tickets, admin and desktop progress interfaces. Call `tick({ current, idle }, token, spend, proof)`. Supply a synchronous in-memory revocation check and a function returning fresh idle evidence or `null` after the probes. Invalidate authority on any input change. Obtain spending and Nova proof independently. The spending deadline includes the full sweep. A verified proof requires the corresponding VM to answer with the correct instance stamp. The first approved SSH pin stays bound to that lifecycle. Provide a new independently verified host key for each replacement VM. Omit the proof while the VM is still booting. Detached or deleted machines require the existing external proof and cannot receive work.
4. Each sweep sends one fresh nonce and each reviewed grant digest through `ob-memory-v1` on manual hosts and `ob-activity-v1` on the pool VM in batches of up to four sessions. It compares host and Docker identities within the sweep. The 15-second window includes SSH time. Only bounded memory readings and opaque node references reach scheduling. A failed sweep pauses the controller and discards pending tickets. Verify the inventory and reconcile the journal before resuming. Restart with fresh approvals after replacing reviewed files. Existing assignments survive a pause.

Ship the matching pilot scripts on control and manual nodes. Refresh the approved pool base image before creating a new lifecycle. Finish any older lifecycle with its original approved configuration first. On rollback pause, reconcile outstanding operations and stop the monitored controller. The older capacity checks remain available. No DB migration, application container rebuild or production activation.

Run the Stage 5l suites plus the following under Bun 1.5.0 with a pinned Worker image and the Stage 5f prerequisites. The SSH tests use one disposable Docker host and synthetic cloud-init metadata. The Nova tests simulate multiple machines. Verify two distinct physical hosts before any paid trial.

```sh
TEST_NODE_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 scripts/ovh-bootstrap.test.ts
TEST_NODE_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 scripts/register-scaling-nodes.test.ts
bun --no-env-file test --timeout 60000 scripts/ovh-nova.test.ts
bun run typecheck
```

## Worker placement during desktop startup

A desktop wake on the same Docker host can overlap the entire ten-second Open Bot API Worker deadline. For predictable separation, register a manual host with only `worker` in its capacity kinds and verify it through the [monitored pilot](#live-host-memory). This preference operates within the existing manual-first policy. A fitting manual host still wins over a managed VM. Sharing a host alone never triggers a purchase.

For new unpinned calls, placement checks readiness, region, role, drain state and available resources before ranking the remaining hosts. It prefers hosts that cannot run desktops, then hosts with no desktops or only confirmed sleeping or stopped desktops, then hosts with running desktops. A pending or uncertain desktop transition places the host last. This includes the destination of a reserved desktop move, even after the source stops. The busiest desktop state on a host determines its rank. New unpinned desktops prefer hosts with no outstanding Worker calls. A confirmed stop ends the preference penalty, while resources stay reserved until removal. Ties use ascending node ID.

The [service grant](#scheduled-service-grants) still needs independent approval for the chosen host. Existing assignments, wakes of previously placed desktops, storage pins and [private order gateway](node-supervision.md#assigned-order-gateway) targets stay fixed. The scheduler cannot guarantee latency on one host. Preserve the deadline and reconcile uncertain effects without retrying them automatically.

Ship the DB package and scheduler together. Rollback restores the previous selection order for new placements. No schema, image or public route changes. Run these checks separately using the reviewed local Worker image and the [gateway prerequisites](node-supervision.md#assigned-order-gateway). Verify latency on separate physical hosts before rollout.

```sh
bun --no-env-file test packages/db/src/placement.test.ts apps/control/src/desktop-placement.test.ts
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 scripts/ovh-nova.test.ts
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/order-gateway.test.ts
bun run typecheck
```

## Scheduled service grants

Use the [monitored pilot](#live-host-memory) and its single queue. The raw `enqueue` method still measures service demand only. The following methods prepare fresh requests for the existing restricted launchers. Every host supporting the same role must have the same approved image. Pause and finish rolling updates before admitting more work.

- For an [Open Bot API Worker](node-supervision.md#assigned-worker-invocation), call `controller.enqueueWorker(call, diskMiB, lease, kind)`. Use one independently approved member, its exact input, a positive disk allowance and the original monotonic lease. The default kind is `plugin`. Use `site` or `room` only under the matching isolated controller and existing checks. The ten-second limit includes the entire wait. Use warm capacity for HTTP requests.
- For a [sandbox](node-supervision.md#sandbox-lifecycle), call `controller.enqueueSandbox(login, plan, lease)` with the same inputs as `reserveNodeSandbox`. Keep the login, image, copy-in, completion, session lifetime and quota restrictions. The scheduler checks the current login and both local and assigned usage again before purchasing capacity or reserving the sandbox.
- Keep `lease.current` tied to the exact live caller, release, request, permissions and service budget. Withdraw on any change. Block ineligible tickets and cancel abandoned ones. The queue holds hashes for service inputs. Keep original material on control.
- After a fresh tick, call `ticket.reserveWorker(approve)` or `ticket.reserveSandbox(approve)`. Both callbacks receive the chosen node and a copy of the reviewed parameters. They run synchronously under the placement lock. Use only existing in-memory approvals. For a Worker return the independent SSH peer for that host and port or `null`. Verify the key, pinned host and isolated runner beforehand. Never reuse probe credentials. For a sandbox return true only for the exact approved host and request. The placement and grant commit together. Recollect after success.
- Review the grant digest independently, provision a fresh restricted key and follow the existing `runWorkerCall` or `runNodeSandbox` protocol. Preserve the original caller abort signal and deadline through dispatch. Keep service authorization, site budgets, room writes and receipt handling on control. A reservation never starts a container or approves an effect. Do not replay uncertain work. Reconcile unused and interrupted grants before releasing capacity.

Ship the pilot scripts and matching control code together. No migration, node image change or production route. For rollback pause the pilot, reconcile purchases and outstanding grants, and withdraw dedicated keys. Run the Stage 5m checks and the following suites separately on a disposable host with the reviewed images. The scheduled invocation test uses simulated telemetry and Nova with a real SSH and Docker Worker on one host.

```sh
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 scripts/ovh-nova.test.ts
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/nodes/{worker-session,sandbox-grant}.test.ts
TEST_NODE_DOCKER=1 TEST_NODE_SANDBOX_IMAGE="$SANDBOX_IMAGE_ID" bun --no-env-file test --timeout 120000 apps/control/src/nodes/{sandbox-ssh,sandbox-completion,sandbox-turn}.test.ts
bun --no-env-file test --timeout 60000 apps/control/src/workers/pool.test.ts
bun run typecheck
```

## Verified scale-in

Use the [monitored controller](#live-host-memory) and follow the [Nova operator contract](#operator-contract). Keep the VM dedicated to this controller. Only the replaceable VM can drain automatically. The lower-level scheduler and Nova adapter are for isolated tests with caller-supplied evidence.

1. Keep `idle()` at `null` during work or uncertainty. Otherwise return the current managed node and an integer activity epoch. Change the epoch for every interruption, including indexing, transfers, maintenance and work between observations. Keep `current()` tied to the evidence and all independent approvals. Stop on a controller change or lost exclusivity.
2. The zero-warm policy requires five minutes of continuous observations less than 15 seconds apart. A busy Docker report, missing provider verification, placement or pending transfer breaks continuity. Even a placement removed or a transfer cancelled between samples restarts the timer. The drain transaction checks the latest placement and transfer generations again. Retain their history.
3. The restricted pool probe reports `busy` for any container, even a stopped one, any Docker volume or any custom network. An empty result covers Docker at observation time only. Keep other writers fenced. Check retained storage, bind mounts, external memory services and other processes independently. Never remove data just to make the probe pass.
4. After `draining`, confirm shutdown, cleanup and detachment independently. Keep the probe reachable and supply `detached` proof plus fresh idle evidence for that node. The controller requires an empty pool VM and repeats the fleet challenge and idle check before Nova's final inventory read. Keep the activity lease valid through dispatch. Both sweeps share the original deadline. If either sweep fails, inspect the paused controller and reconcile discarded tickets before resuming. A failure after the deletion intent leaves the slot in `deleting`. Stop automation, fence the sender and follow [inventory recovery](#inventory-and-recovery). Never repeat an uncertain DELETE. Confirm removal with independent terminal proof.

Ship the trusted controller, DB package and pool probe together. Refresh the approved VM base image for the new command. Finish any older lifecycle with its matching configuration first. No schema, application image or production routing change. On rollback pause provisioning, reconcile operations and preserve the journal and all placement history. Run the Stage 5n suites plus these checks with Bun 1.5.0. Nova and multi-host activity are simulated. The restricted command test uses real SSH and Docker with synthetic cloud-init metadata.

```sh
TEST_NODE_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 scripts/ovh-bootstrap.test.ts
bun --no-env-file test --timeout 60000 scripts/scale-fleet.test.ts packages/db/src
bun run typecheck
```

## Project usage

For the [monitored pilot](#live-host-memory), add `usage` to the object containing `plan`, `inventory` and `reserveMiB` when constructing the controller. Omission retains the isolated operator-only workflow. Require the check on any deployment that uses provider totals. Keep billing credentials on control and out of the plan, inventory, Terraform state, SSH commands, dashboard and logs.

```ts
const usage = {
  account: "ca" as const,
  controlProject,
  maxAgeSeconds: 3600,
  token: () => credentials.currentUsageToken(),
}
```

1. Choose the [account endpoint](https://developers.ca.ovhcloud.com/conventions/) (`ca`, `eu` or `us`) independently of the VM region. Verify both dedicated projects in the same account. Supply the control project ID from the approved deployment. The pool ID comes from the Nova configuration. The [client](../scripts/ovh-usage.ts) uses a separate [bearer token](https://developers.ca.ovhcloud.com/authentication/) with only [current usage](https://developers.ca.ovhcloud.com/reference/public-cloud/project-management/usage/) access on those projects. Check IAM scope independently. Keep the synchronous token callback local and rotate credentials outside the scheduler. The controller checks the operator lease and private files before reading the token and before each request. It refuses to send the current Nova token as a billing credential. Leave the test transport unset.
2. Continue supplying full [spending evidence](#spending-controls) on every tick, including unreported charges and the all-in regional quote. Each project total is a lower bound. Control raises accrued control costs and the entire pool raises accrued compute, including any non-compute charges there. The controller preserves every other line and forecast. Overlapping storage or network charges can therefore freeze purchases early. Reconcile discrepancies before resuming. Never subtract expected credits, lower the independent estimate to compensate or rely on delayed usage to cover recent activity.
3. Set `maxAgeSeconds` from measured reporting lag and risk tolerance, between 1 and 86400. The example allows one hour. The independent reading still expires within 60 seconds. Both provider responses must use the plan currency and cover the UTC month from its start through their last update. The pilot accepts UTC timestamps with up to millisecond precision, rounds positive fractions up to millionths and caps each JSON body at 512 KiB. The earlier deadline applies through purchase dispatch. No reading survives a month change.
4. The controller reads both totals together before SSH with a five-second timeout when it has valid operator evidence. Budget freezes leave existing placements and verified removal available. On missing costs, verify account access, billing period, reporting lag and clock before retrying with fresh evidence. Never replay an uncertain purchase. Keep emergency pause and [inventory recovery](#inventory-and-recovery) available. Changing billing policy requires pausing, reconciling outstanding operations and rebuilding the controller.

Ship the controller scripts together. No migration, image refresh or production activation. On rollback pause purchases and keep the journal and independent spending checks. Run the Stage 5o suites plus `bun --no-env-file test scripts/ovh-usage.test.ts` and the Nova suite separately with Bun 1.5.0. Both provider APIs are simulated. Confirm actual reporting intervals, period boundaries, quote and invoices independently before live use.

## Fleet backup inventory

Run [the source check](../scripts/backup-fleet.ts) on a trusted Linux recovery host before capturing an offline fleet. The ordinary backup path inspects one Docker daemon and can skip a missing volume. Registration now blocks that path, including scheduled and pre-reset backups. A pending VM intent also blocks it. The single-host control restore checks both databases before swapping them. Keep a verified independent recovery copy before registering a fleet. Desktop and factory resets also refuse fleet databases, even when backup is deselected. Never clear the registry or discard a journal to make a local restore pass. If the live DB cannot be read, stop and preserve it with its sidecars for offline recovery.

1. Pause automation, close admission and fence every writer, including control, background jobs, external clients and node supervisors. Confirm sleeping or stopped desktops, release completed service reservations and resolve all transfers and provider operations independently. Keep registration offline during all single-host backup, restore and reset operations. The additional registry checks cannot undo a destructive command already sent. Keep the real control DB and its matching `plugin-db` tree together, including any SQLite sidecars. Ensure exclusive access throughout. The reader opens existing databases read-only and checks for control commits during inspection. SQLite may use shared-memory sidecars.
2. Prepare an empty operator-owned directory and a subdirectory for each current node, all mode 0700. Use trusted parent directories and read-only mounts with `nosuid,nodev,noexec`. Mount each verified offline export at `ROOT/NODE/VOLUME` under its opaque storage ID. Verify the physical host, snapshot identity and roles independently. Use canonical absolute paths. Keep the exports outside the control tree and separate from recovery credentials and approval. Give the database and approval one link each. The [storage checks](node-supervision.md#offline-storage-copy) require a nonempty regular file in every export, no additional mounts below it, no directory aliases or external hard links and no device files. Resolve empty volumes independently. Never create placeholder data.
3. Create a private JSON approval (owner only, 0400 or 0600, at most 64 KiB). Include every manual host, even drained or idle hosts. For the ready managed VM replace both nulls with its exact machine ID and policy digest. Omit retired VMs. Include every desktop record, even for disabled users. For an unassigned desktop set both generation and revision to null. Verify role mappings independently for ordinary placements, which store only a sorted set of IDs. The check also compares recorded Team roles and committed move roles.
4. Include every retained Team project once, even if archived or unmounted. Set `managedMemory` to the node holding `ob-viking-team` when present. Shared mode permits `personalMemory: null` when a user has no private index. For active external Team memory supply the lowercase SHA-256 digest of a separately verified recovery record in `externalRecovery`. The check validates its form only. Keep the external backup, provider credentials and vault recovery material independently protected. Reconcile any historical or unregistered volumes separately.

```json
{
  "root": "/srv/recovery/exports",
  "nodes": [
    {"id": "a", "machine": null, "policy": null},
    {"id": "b", "machine": null, "policy": null}
  ],
  "desktops": [
    {"owner": "alice", "node": "a", "generation": "alice-1", "revision": 1,
     "home": "alice-home", "usrLocal": "alice-tools", "personalMemory": "alice-memory"}
  ],
  "projects": [{"projectId": "alpha", "node": "b", "volume": "ob-proj-alpha"}],
  "managedMemory": null,
  "externalRecovery": null
}
```

```sh
bun --no-env-file scripts/backup-fleet.ts --check /srv/recovery/control/open-bot.sqlite /srv/recovery/approval.json
```

Success reports counts and whether external memory is required. Exit 2 reports a generic refusal. The check requires the Worker reservation table and checks every reserved private ledger for SQLite integrity, the expected table, receipt key and fingerprint column. Unclaimed ledgers and unused reservations with no file require separate reconciliation. Never synthesize an empty ledger. The check cannot verify physical exclusion, prove file contents or create an archive. Keep the fleet offline for capture and separate restoration tests covering control, media, plugins, receipts, memory and the inspected volumes. Continue to hold live deployment and standby promotion.

Ship DB, control and the operator tools together. No migration or image rebuild. On rollback keep all writers and local backup schedules stopped on the fleet, retain the full registry and use an independently verified recovery set. Run the following suites separately under Bun 1.5.0 plus the [disposable transfer checks](node-supervision.md#disposable-transfer-exercise) with the pinned images.

```sh
bun --no-env-file test --timeout 60000 scripts/backup-fleet.test.ts
bun --no-env-file test scripts/ob-backup.test.ts
bun --no-env-file test scripts/ob-reset.test.ts
bun --no-env-file test apps/web/src/backup-recovery.render.test.tsx
bun --no-env-file test --timeout 60000 packages/db/src
for suite in backup backup-api backup-crypto backup-plugin-db reset team-desktop-placement; do
  bun --no-env-file test --timeout 60000 "apps/control/src/$suite.test.ts" || exit 1
done
for suite in deployments lifecycle; do
  TEST_WORKER_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 "apps/control/src/workers/$suite.test.ts" || exit 1
done
bun run typecheck
```

## Offline fleet capture

Keep the [inventory safeguards](#fleet-backup-inventory) in effect throughout [capture](../scripts/capture-fleet.ts). Independently fence all writers before taking the first export. Use the matching control tree and read-only volume exports from that same stop. A directory scan cannot prove that remote snapshots were taken together. Use a trusted Linux host with GNU tar at `/usr/bin/tar`, gzip and sufficient access to read all data, ownership, ACLs and extended attributes. Preserve numeric IDs. Reject incomplete exports and resolve warnings before retrying.

1. Use canonical absolute paths under trusted parents. Keep the control tree, export root, scratch directory, archive directory, approval and key file separate. Do not use aliases or nested mounts inside input trees except for the approved volume roots. Prepare two distinct operator-owned 0700 directories for scratch and output. Use encrypted local storage or protected tmpfs for scratch, including any swap. Allow room for uncompressed SQLite copies. The destination needs hard links and directory sync.
2. Store a new random 32-byte secret as 64 lowercase hex characters with an optional final LF in a private 0400 or 0600 file. Keep it offline separately from the backup. Never pass the secret itself as an argument. Independently back up and verify the protected vault, its keys including any custom `OPEN_BOT_VAULT_DIR`, external memory and deployment configuration. Keep these out of all exports. The archive contains private data and credentials from control and desktops.
3. Run the following command under Bun 1.5.0 with a new destination name.

```sh
bun --no-env-file scripts/capture-fleet.ts \
  /srv/recovery/control/open-bot.sqlite /srv/recovery/approval.json \
  /run/recovery/backup.key /srv/recovery/scratch /srv/recovery/output/fleet.obenc
```

The encrypted gzip tar contains `manifest.json` with format `open-bot-fleet-v2`, a private checkpoint over the names and SHA-256 digests of every standalone database before quarantine, the approved inventory without its local root, creation time and counts. The `control` tree carries standalone SQLite snapshots including private and shared plugin databases and reserved Worker ledgers. The copy drains nodes and applies the existing Worker and site pause rules. Database generation markers must be renewed on recovery. Resolve unexpected files, leftover restore directories, journals and unmatched sidecars before capture. Capture rejects incomplete [SQLite WAL frames](https://www.sqlite.org/fileformat2.html#the_write_ahead_log) before opening the database. Verify the original database and sidecar inventory, sizes and hashes independently before capture. A missing log, missing whole frames or aligned corruption can leave an apparently valid older state. Verify private and shared database inventories independently. An absent plugin database with no reservation can be indistinguishable from an unused database.

The archive includes populated `media-vault` and `workspace-media` directories and `volumes/NODE/VOLUME` exports. Media must match database IDs and byte counts, plus stored vault hashes where present. Workspace thumbnails are optional. The command checks source identities and change times, placement and receipt inventory, control commits and mount IDs at, above and below the selected paths. These checks supplement physical exclusion. The tool streams into the existing encrypted backup format, authenticates the entire result, checks the ciphertext digest and publishes without replacing another file.

On success save the **complete capture JSON**, including byte count, SHA-256 and counts, in a trusted location separate from the archive. Retain the original approval and any external memory recovery record independently. Use private 0400 or 0600 files, each nonempty and at most 64 KiB. Verify the off-host copy against the saved report before releasing the sources. Exit 2 gives a generic refusal. After any interruption or failed sync, quarantine any new output, inspect private `.capture-*` remnants including possible plaintext on scratch and retain the prior verified set. Never feed fleet archives to single-host restore or unpack guest links into a live filesystem. Keep services offline pending isolated recovery and independent verification. Use the Stage 6a suites above, including the round trips in `scripts/backup-fleet.test.ts`. Ship the control helpers and scripts together. No migration or image rebuild. Roll back by stopping capture and retaining earlier recovery sets.

## Offline fleet recovery

Use [the recovery command](../scripts/recover-fleet.ts) on a clean, disconnected Linux machine with a trusted copy of the matching release. Keep all writers fenced and the original recovery set read-only. This operation restores files for offline inspection. It has no permission to start a controller, reach a provider or resume traffic.

1. Use the **complete successful capture JSON** saved independently of the archive. For early captures with only a trusted byte count and digest, supply a JSON object with exactly `bytes` and `sha256` from that record. Never reconstruct these from an unverified archive. Use only a known fleet capture with that trusted record. The current reader also accepts v1 archives for offline inspection. Reconciliation needs v2. Reject unknown archives even if someone supplies a matching key or checksum. Verify the original approval, recovery point and external dependencies independently. The original export path need not exist. Use distinct regular files with a single link each for every input, including the archive. Supply the approval, capture record and key as operator-owned 0400 or 0600 files. Use the original key format and the 64 KiB operator file limit. If `externalRecovery` is non-null, append the separate nonempty operator-owned 0400 or 0600 recovery record file as the final argument. The command checks its exact bytes against the approved digest. Verify the external memory restore separately. Keep protected vault data and keys outside the tree.
2. Use trusted canonical absolute paths, a new destination name and an existing operator-owned 0700 parent on encrypted local storage. Mount the destination filesystem with `noexec,nodev,nosuid`, keep it private and exclusive throughout and allow enough space and inodes for expanded data. Use the same numeric operator UID and GID as capture with permission to restore all guest owners, groups, links, modes, ACLs and extended attributes. Use GNU tar, gzip, GNU mv and sync under `/usr/bin`. Keep the machine isolated from other users and treat all desktop contents and links as untrusted.
3. Run with Bun 1.5.0. This example uses local memory. For external Team memory append the recovery record path.

```sh
bun --no-env-file scripts/recover-fleet.ts \
  /mnt/backup/fleet.obenc /run/recovery/backup.key \
  /run/recovery/approval.json /run/recovery/capture.json /srv/isolated/rehearsal
```

Recovery checks the encrypted size, SHA-256 and complete authentication before extraction. It compares the extracted tree against another decrypted pass, validates inventory, standalone databases, ledger reservations, media and required volumes, checks drainage, renews plugin generations and reapplies Worker and site quarantine. It publishes a new directory without replacing an existing destination. The result reports `status: offline` plus capture counts and digest. The directory contains `manifest.json`, `control` including media and plugin databases, and `volumes/NODE/VOLUME`. Verify guest ownership, attributes and important file contents independently. Record elapsed time and the age of the recovered data. Confirm receipt history and project access against independent evidence. Keep schedules, controller startup, node agents and network access disabled. A successful file restore cannot prove exclusive control or authorize promotion.

Exit 2 means refusal. Quarantine any partial output or private `.capture-*` directory after interruption or a failed sync. Preserve the archive and prior verified sets on rollback. Ship scripts with matching control and DB helpers. No migration or image rebuild. Run the Stage 6a checks plus the following test with a reviewed local Linux image ID containing Bun 1.5.0 at `/usr/local/bin/bun` and the listed GNU tools. It mounts only synthetic inputs, the bundled command and a private output directory into a network-disabled container with a read-only root and no capabilities. Repeat on a separate machine before relying on the recovery set.

```sh
TEST_FLEET_RECOVERY=1 TEST_FLEET_RECOVERY_IMAGE="$REVIEWED_IMAGE_ID" \
  bun --no-env-file test --timeout 60000 scripts/recover-fleet.test.ts
```

## Hosted controller fencing

**Running `--fence` can take the whole instance offline.** Use [the command](../scripts/fence-controller.ts) only in an approved maintenance window or an authorized disaster recovery exercise. It targets the dedicated regional control project from the [Terraform deployment](../deploy/ovhcloud/control.tf). The pool adapter and normal control startup never invoke it. Other topologies need an independent physical fence.

Prepare a cold standby outside this project on separately approved capacity. Keep its network, credentials, attached storage and boot services isolated. Verify its machine UUID independently and identify the latest trusted [capture](#offline-fleet-capture). Use a third, trusted Linux host as the witness with an exclusive local filesystem supporting durable sync and flock. Keep this host, its storage, its time source and the control project credential independent of both controllers and their backups. Designate one authoritative directory per handoff. Never clone it, reset it or open a second handoff for the same deployment.

On the witness use a trusted matching checkout with workspace dependencies installed, Bun 1.5.0 and `/usr/bin/flock`. Run every command from the repository root. Before draining, run `bun --no-env-file test scripts/fence-controller.test.ts` without live credentials. The CLI depends on control helpers and plugin-kit. Keep witness time synchronized. It requests cache revalidation, rejects nonzero or malformed cache ages and checks any response date within 15 seconds of its clock.

Before stopping the old machine, close admission and pause and drain all reachable writers. Block other provisioning, administrative and automatic restart paths, including Terraform. Revoke the old controller's access to node supervisors, routing, storage and provider operations independently. Verify that only the witness operator can change the server state. Protect any newer data on the original disk. Never attach that disk to the standby during this procedure.

Use a dedicated project-scoped Keystone token with access to the complete regional inventory and permission to stop and lock only the intended controller. Verify provider policy in advance. Nova 2.9 must expose lock state, task state, VM and power state, and the single retained volume with deletion disabled. The [Nova API](https://docs.openstack.org/api-ref/compute/#lock-server-lock-action) permits administrator intervention even with a lock. A stale provider view or a partitioned hypervisor can also mislead the operator. Require separate confirmation of physical power and network or storage isolation throughout failover. Refuse promotion whenever the evidence is incomplete.

Use canonical paths under trusted parents. Prepare a private 0700 parent directory. Keep the new witness directory separate from the approval and token. Store each input in a separate operator-owned 0400 or 0600 regular file with a single link. The token file contains just the token with an optional final LF. Use an approval JSON of at most 64 KiB. Set `issuedAt` and `expiresAt` to current Unix milliseconds with a validity interval of at most five minutes. The sample timestamps are placeholders. Pin the token user in `user`, the Terraform server owner's project user ID in `creator`, the control project in `project` and the trusted ciphertext digest in `archiveSha256`.

```json
{
  "action": "bind",
  "issuedAt": 0,
  "expiresAt": 0,
  "deployment": "example",
  "region": "GRA11",
  "project": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "user": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "creator": "cccccccccccccccccccccccccccccccc",
  "instance": "11111111-1111-4111-8111-111111111111",
  "volume": "22222222-2222-4222-8222-222222222222",
  "standby": "33333333-3333-4333-8333-333333333333",
  "archiveSha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
}
```

1. With `action` set to `bind`, initialize the durable handoff once. This step has no network access. It pins the approved identities and archive. It cannot verify the standby or the archive itself.

```sh
bun --no-env-file scripts/fence-controller.ts --bind /secure/witness/west /secure/bind.json
```

2. After independent review, use a fresh approval with `action` set to `stop-and-lock`. Keep every identity and the archive digest unchanged. Each invocation uses a new Keystone and Nova observation with a 15-second deadline. It sends at most one [stop](https://docs.openstack.org/api-ref/compute/#stop-server-os-stop-action) or lock request. The command records intent durably before sending. An accepted request returns exit 3 and `pending`. Check the provider operation independently and run the same command again once it has settled. The command skips steps already observed as complete. It seals the handoff only after observing the sole matching controller stopped, powered down, idle and locked.

```sh
bun --no-env-file scripts/fence-controller.ts --fence /secure/witness/west /secure/fence.json /run/private/control.token
```

3. For each subsequent observation use a fresh approval with `action` set to `check`. The read-only check requires the sealed record and repeats the provider checks. Exit 0 with `stopped-and-locked` describes that observation only. No output, approval or journal entry authorizes startup.

```sh
bun --no-env-file scripts/fence-controller.ts --check /secure/witness/west /secure/check.json /run/private/control.token
```

Exit 2 indicates refusal or uncertainty. Preserve the journal after every interruption, including a lost acknowledgement. No stop or lock request is replayed. Inspect the actual server and all outstanding actions independently before proceeding. If the operation did complete, a fresh observation can advance the handoff. If a record is missing, torn or stale, freeze the operation for independent recovery. For rollback retain the original disk, witness, approvals and recovery set. Keep both controllers isolated. Never unlock or restart as automatic compensation.

Continue with [offline recovery](#offline-fleet-recovery) and reconciliation of every placement, mount, claim, receipt and outstanding provider action before considering promotion. Keep the public, Worker and scaling gates closed. Ship the matching checkout and dependencies together, including the shared Nova transport. No migration or image build. Run the following suites separately under Bun 1.5.0. They use simulated provider responses and local Docker and SSH fixtures. Live Nova behavior requires a separately authorized drill.

```sh
bun --no-env-file test scripts/fence-controller.test.ts
bun --no-env-file test scripts/ovh-usage.test.ts
TEST_NODE_DOCKER=1 TEST_WORKER_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" \
  bun --no-env-file test --timeout 60000 scripts/ovh-nova.test.ts
bun run typecheck
```

## Standby reconciliation

Use this offline check for a planned cold handoff when independently verified final exports are available. Keep the old controller [fenced](#hosted-controller-fencing), all node writers stopped and the standby disconnected. Never attach the original controller disk to the standby. Obtain fresh copies under independent custody. Verify each physical node and mount, WAL completeness, export hashes, external memory, vault and provider operations separately. If the latest state is missing or disputed, keep both controllers offline. Ordinary [offline recovery](#offline-fleet-recovery) remains available for inspection.

1. Follow the recovery prerequisites above and use a trusted v2 archive. Check the standby identity and archive digest against the witness binding independently. Use the same Bun 1.5.0 build and SQLite settings as capture. Install `/usr/bin/rsync` with ACL and extended attribute support. Allow extra encrypted scratch space for another complete set of SQLite snapshots.
2. Inspect the latest fenced control export, media and all node volumes with the [inventory procedure](#fleet-backup-inventory). Prepare a separate private approval from this inspection. Keep node, desktop, project and memory arrays in capture order. Only the export root may change. Keep the current export root, control directory, current approval and recovery destination parent separate. Never substitute the recovery tree or the original backup exports for the final observations.
3. Add `--reconcile` and the two current inputs before the usual recovery arguments. Append the original external memory evidence file for external Team deployments.

```sh
bun --no-env-file scripts/recover-fleet.ts --reconcile \
  /mnt/final/control/open-bot.sqlite /run/recovery/current.json \
  /mnt/backup/fleet.obenc /run/recovery/backup.key \
  /run/recovery/approval.json /run/recovery/capture.json /srv/isolated/standby
```

The command rechecks generations, revisions, roles and storage on both inventories. It compares the latest committed SQLite snapshots with the encrypted checkpoint taken before draining and quarantine. This covers active and historical placements, job claims, the scaling journal, room events and every private ledger. Even an unrelated database change or different SQLite serialization can require a fresh capture. Unfinished or interrupted cron dispatches, reused due times, unpublished cron results, queued thread messages, active companion tasks, answers awaiting confirmation and pending thread deletions block reconciliation. Preserve unanswered questions for review. An associated unpublished cron result still blocks the handoff. Drain the queue before stopping writers. Resolve uncertain deliveries against the destination and transcript before recapturing. Never clear a claim or replay an effect to pass this check.

Each volume and media directory must pass a read-only rsync comparison including contents and metadata. Hard link groups must match. A successful run publishes a fresh private tree with nodes drained and Workers and sites paused. It reports `reconciled: true` and `status: offline`. Keep the manifest and checkpoint private. This comparison cannot prove export freshness, physical isolation or external delivery. Recheck the live fence separately. Keep scheduling, node access, provisioning and traffic disabled pending promotion approval.

Exit 2 means refusal. Preserve all evidence, investigate the mismatch, quarantine any partial output and repeat with a new approved recovery set if necessary. Never downgrade the archive or bypass reconciliation. Ship the v2 reader before the writer, including the matching DB package and control helpers. On rollback retain a matching reader for v2 archives. No database migration or image rebuild. Run the Stage 6a and 6c checks, the DB, cron, cron-notices-server, thread-post, thread-queue, companion-tasks and agent-questions suites separately, and workspace type checks.

## Cold standby drill

Use [the drill](../scripts/drill-standby.ts) to time a **disposable** database handoff. Run it on the designated standby with a separately verified final export and encrypted v2 capture. The only allowed network path for this drill is an isolated management link to a trusted independent witness over pinned SSH. Keep all writers fenced and follow the [controller fencing](#hosted-controller-fencing) and [reconciliation](#standby-reconciliation) prerequisites. Keep the standby disconnected from nodes, customer networks and provider credentials. Do not run the control service. Use a dedicated host, authenticated time, private storage and the matching source checkout including migrations under Bun 1.5.0.

1. On the witness, require the sealed journal and a fresh `check` approval for each observation. Configure a dedicated SSH user with a single restricted Ed25519 key, no forwarding and a fixed forced command like the following. Keep the checkout, host key, journal, approval and short-lived Keystone token under independent operator control. Never place the token in an SSH command or on the standby. Use private files as in Stage 6d. Renew the check file and token on the witness between observations if needed.

```text
restrict,command="cd /opt/open-bot && exec /usr/local/bin/bun --no-env-file scripts/standby-witness.ts /secure/witness/west /secure/check.json /run/private/control.token" ssh-ed25519 REPLACE_WITH_PUBLIC_KEY
```

2. On the standby, require completed cloud-init with a matching Nova instance UUID. Independently verify the physical standby, network and latest restore point. Install OpenSSH, GNU coreutils and util-linux flock in addition to recovery prerequisites. Pin exactly one verified host key as `ADDRESS ssh-ed25519 BASE64` with no comment. Use `[ADDRESS]:PORT` outside port 22. Use a dedicated unencrypted private client key. Keep both files and the plan private, operator-owned, single-link 0400 or 0600 regular files at canonical absolute paths. Keep scratch separate, operator-owned 0700 and empty on encrypted storage. Allow room for the restore, final snapshots and another control database copy.
3. Set `handoff` to the complete original bind JSON from Stage 6d. Its immutable identities and archive digest select the handoff. Only the live witness can confirm the seal. All times are integer milliseconds. Record `interruptedAt` at the actual interruption. Set `protectedThrough` to the earliest independently verified cutoff across all required data including external memory and vault recovery. It must be at or before both the interruption and archive creation. Never infer it from archive creation alone. Supply a future expiry and explicit nonnegative recovery and data loss budgets. The example values are placeholders.

```json
{
  "action": "drill",
  "handoff": {},
  "witness": {
    "address": "192.0.2.5",
    "port": 22,
    "user": "observer",
    "identity": "/secure/observer",
    "knownHosts": "/secure/pin"
  },
  "protectedThrough": 0,
  "interruptedAt": 0,
  "expiresAt": 0,
  "maxRecoveryMs": 900000,
  "maxDataLossMs": 60000
}
```

4. Run with the same final exports, trusted record and optional external memory evidence as reconciliation.

```sh
bun --no-env-file scripts/drill-standby.ts /secure/drill.json /srv/isolated/scratch \
  /mnt/final/control/open-bot.sqlite /run/recovery/current.json \
  /mnt/backup/fleet.obenc /run/recovery/backup.key \
  /run/recovery/approval.json /run/recovery/capture.json
```

The witness checks the current provider state before recovery, immediately before the database exercise and again afterward. Each response must match a new challenge and the exact handoff. Independent physical isolation must continue throughout. The exercise opens a separate disposable database copy under the controller lease, writes a random marker, verifies a competing lock is denied, closes and reopens it, and checks the marker, drainage and quarantine. It rechecks sources and removes scratch data without publishing a tree.

`recoveryMs` includes time from interruption through the end of the drill, including cleanup. `potentialLossMs` is the interval from the supplied cutoff to interruption. Exit 0 requires both targets met. Exit 3 reports a completed rehearsal with a missed target. Exit 2 reports unavailable evidence or failure. Preserve all originals, inspect interrupted scratch work privately and keep both controllers isolated on failure. No result grants promotion. Measure actual service restoration separately through the first successful authorized request and verify external effects independently. A successful drill alone cannot establish production RTO or RPO.

Ship the operator scripts, matching control helpers, DB package and migrations together. No schema or image change. On rollback disable the witness SSH key and retain the seal. Run the Stage 6c disconnected recovery check, the Stage 6d fence suite, `TEST_STANDBY_SSH=1 bun --no-env-file test --timeout 60000 scripts/drill-standby.test.ts` with a local sshd and `bun run typecheck` separately. The SSH test exercises the witness handler on loopback. Both suites use simulated provider responses.

## One-time standby handoff

The [handoff command](../scripts/handoff-standby.ts) stages the designated standby under a startup hold. It requires fresh independent approvals for the same server, standby, retained disk, archive and new destination. The witness records a single transfer before replying. The operation never starts control, resumes workloads or grants release authority.

1. Complete [fencing](#hosted-controller-fencing), verify physical isolation, review any pending provider actions and keep the original controller and node writers stopped. Follow all [reconciliation](#standby-reconciliation) prerequisites. Run the [disposable drill](#cold-standby-drill) separately. Its key and result cannot authorize this handoff. Keep the standby isolated except for the pinned witness link. The final exports must stay immutable. Keep the new destination under a private 0700 parent on exclusive encrypted local storage with no automatic service startup.
2. Install the matching controller with the startup hold check **before** preparing any standby. Use the same Linux, Bun, SSH, time synchronization and file requirements as the drill. Use a separate dedicated SSH key restricted to the [transfer command](../scripts/handoff-witness.ts). Leave the existing read-only check key unchanged. The witness alone holds the control project credential. This operation uses Keystone and Nova reads only.

```text
restrict,command="cd /opt/open-bot && exec /usr/local/bin/bun --no-env-file scripts/handoff-witness.ts /secure/witness/west /secure/transfer.json /run/private/control.token" ssh-ed25519 REPLACE_WITH_TRANSFER_PUBLIC_KEY
```

3. On the witness, prepare a separate private copy of the original binding JSON. Set `action` to `transfer`, add `target` with the exact new absolute directory on the standby and set fresh `issuedAt` and `expiresAt` in Unix milliseconds with at most five minutes of validity. Make the approval available for the final transfer after independent operator review. Long restores may require provisioning this approval during preparation. A missing or expired approval refuses transfer.
4. Independently on the standby, fill in the following private plan. Use the complete original bind JSON for `handoff`. Supply the same canonical destination path and the dedicated transfer key. Set `issuedAt` no more than five minutes before starting the receiver and allow enough time through `expiresAt` for the restore, SSH exchange and final file checks. The empty object and timestamps are placeholders.

```json
{
  "action": "receive",
  "issuedAt": 0,
  "expiresAt": 0,
  "target": "/srv/isolated/received",
  "handoff": {},
  "witness": {
    "address": "192.0.2.5",
    "port": 22,
    "user": "observer",
    "identity": "/secure/transfer-key",
    "knownHosts": "/secure/pin"
  }
}
```

5. Run once. Append the separate recovery record for external Team memory when required.

```sh
bun --no-env-file scripts/handoff-standby.ts /secure/receive.json \
  /mnt/final/control/open-bot.sqlite /run/recovery/current.json \
  /mnt/backup/fleet.obenc /run/recovery/backup.key \
  /run/recovery/approval.json /run/recovery/capture.json
```

The command verifies the local instance, reconciles the encrypted v2 archive, removes dashboard sessions and revokes outstanding thread relay grants only in the new copy. Nodes stay drained. Workers and sites remain paused. It syncs the tree, asks the witness for the exact handoff and checks the inputs again before publishing without replacement. The witness verifies the old server is still stopped and locked and syncs a `transferred` entry under the existing journal lock. Even a lost SSH reply consumes a recorded transfer. Before requesting transfer the receiver reserves 20 seconds for SSH plus the duration of the preceding source check. The reply must arrive within 20 seconds. The final scan can take longer, provided the receive approval stays valid through the last checks. The receiver verifies the hold, the staged database identity and metadata and the absence of SQLite sidecars before publication.

Exit 0 with `status: held` means the private destination was published. Keep `control/.standby-hold` intact. The matching controller refuses ordinary startup before pending restore, database initialization or Docker access. Keep service units disabled independently. Never boot an older controller against this tree or use an inspection copy to bypass the hold. Protect all retained credentials. Independently verify external memory and vault recovery, rotate service credentials and obtain fresh grants before service activation. Only the separate maintenance promotion below can take database ownership. Traffic stays closed.

On exit 2, lost contact or interruption assume the transfer may have committed and the directory may exist. Freeze both sides, inspect the journal, destination and any partial scratch data privately. Preserve the original disk, exports and witness. Never truncate or replace the journal, repeat an uncertain transfer, release the hold or restart the original as automatic rollback. Disable the transfer key after the attempt. The separate witness check can still verify the original server. Ship the witness, receiver, control and DB helpers together. No migration or image change. Run the Stage 6f checks plus `TEST_WORKER_DOCKER=1 TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file test --timeout 60000 apps/control/src/workers/supervisor.test.ts`. Local SSH tests use simulated provider responses.

## Standby maintenance promotion

The [promotion command](../scripts/promote-standby.ts) makes the transferred database the sole maintenance copy for recovery work. The original controller stays physically isolated and locked. The standby keeps its startup hold, takes the same Linux lock as ordinary control for the duration of the command and pauses scheduled jobs and [rotates local credentials](#recovery-credential-rotation) in its first transaction. It opens no listener, starts no background services and grants no node access.

1. Upgrade both ends **before transfer**. The v2 transfer records a digest of the reconciled tree's Linux file identities, sizes, metadata timestamps and ancestor mount IDs on the independent witness. It creates an empty controller lock file and records the witness host and transfer key fingerprints in the hold before sealing the tree. The promotion command requires the same host key and a different client key. The digest detects local changes under the exclusive storage assumptions above. It cannot establish the integrity of an untrusted host. Use a local filesystem with nanosecond change times. Keep the same mounts, host, destination and files untouched through promotion. A remount, reboot or copy can invalidate the digest. Legacy transfers remain available for fencing checks only. Never retrofit a digest into the journal.
2. Require a confirmed successful v2 handoff. After an uncertain outcome follow the incident procedure above. Recheck physical isolation and the absence of other writers, inspect the old disk and node exports independently and keep all service units disabled. Disable the transfer key. Do not remove `control/.standby-hold`.
3. On the witness use a third dedicated key restricted to the [promotion command](../scripts/promotion-witness.ts). Supply a new private approval with the same fields as the transfer approval, `action` set to `promote-and-rotate`, the same exact `target` and a fresh validity window of at most five minutes. Keep cloud credentials on the witness. It checks the recorded destination and tree, repeats the current provider checks, then commits `maintenance-v2` once before replying.

```text
restrict,command="cd /opt/open-bot && exec /usr/local/bin/bun --no-env-file scripts/promotion-witness.ts /secure/witness/west /secure/authorize-promotion.json /run/private/control.token" ssh-ed25519 REPLACE_WITH_PROMOTION_PUBLIC_KEY
```

4. Independently issue a new private standby plan with the same fields as the receive plan. Set `action` to `promote-and-rotate`, use the new promotion key and preserve the original binding, destination and witness host key. Start within five minutes of issue. Allow time for both filesystem scans, SSH, database checks and commit. Provision the witness approval close to the request for large fleets.

```sh
bun --no-env-file scripts/promote-standby.ts /secure/promote.json
```

Exit 0 reports `status: maintenance` and the number of newly paused jobs. The database records the transferred tree digest under `standby-maintenance:<destination pin>` alongside the job changes. Preserve occurrence claims and receipts. Review overdue jobs individually before any future reactivation. Workers and sites stay paused, nodes stay drained and previous sessions and relay grants remain unusable. The command releases the local lease on exit. Keep the independent fence and startup hold even after success. Live service activation requires separate credential rotation, new grants, verified node routing and release checks.

Disable the promotion key after the attempt. On exit 2, lost contact or interruption assume either or both commits may exist. Freeze both sides, preserve the journal and all database files including sidecars, then independently inspect the witness and database. Never retry an uncertain promotion, edit the journal, roll back to the prior writer or start services automatically. Ship the receiver, both witness commands, promotion tool and matching controller together. No migration or image change. Run the Stage 6g suites including loopback SSH and disconnected recovery. Provider tests use simulated responses.

## Recovery credential rotation

Review these changes before authorizing [maintenance promotion](#standby-maintenance-promotion). Both operators must now approve `promote-and-rotate`. The restricted SSH request is `ob-promote-v2`. Old approvals and requests cannot authorize this operation. The witness records `maintenance-v2` before acknowledging it. An older `maintenance` entry stays consumed and does not establish that credentials were rotated. Keep an already promoted copy isolated and review it separately. Never replay promotion to upgrade it.

The [rotation](../scripts/standby-authority.ts) runs in the same SQLite transaction as the job pause and maintenance record. A failed transaction rolls back all three. An uncertain reply or commit still requires the incident procedure above.

- Each desktop gets a new LLM token, OpenCode password and personal OpenViking root. Any stored managed Team OpenViking root changes too. The managed AI broker uses a fresh local generation for memory, navigation and watchdog tokens. The upstream pairing stays intact. Ordinary installations retain their current credentials.
- Sandbox threads become retired records on this copy. Their session links prevent fallback to ordinary desktop routing. Remove or isolate the original containers independently.
- All installed plugins are disabled. Frame revisions and existing webhook secrets change. A protected webhook stays protected. Public hooks stay offline while their plugin is disabled. Review public access and redistribute new secrets privately before enabling anything. AI connector and plugin service grants require fresh approval. Unused invitations expire. Account passwords, second factors, project membership, Team Pack configuration, installation receipts and external provider settings stay intact.
- The transaction changes only the controller database. It cannot change credentials in original containers, retained files, external OpenViking, provider accounts, SSH or the vault. Keep the startup hold and physical isolation. Before serving users, rebuild runtime configuration from the new database, reconcile personal OpenViking user keys and verify old keys fail. Recheck managed Team access, rotate external credentials independently and issue fresh node grants. Review Team Pack synchronization and plugin boot files before allowing any desktop wake.

Ship both promotion tools and matching control together. No migration or image change. Never start an older controller against the recovered database. It would ignore the new managed service generation. Run the Stage 6h checks plus `bun --no-env-file test scripts/standby-authority.test.ts`. Run the managed services, managed AI, sandbox, plugin webhook, plugin service, AI gateway, Viking user, Team Viking, plugin apply and desktop frame suites separately. Keep the pinned Docker and live provider acceptance steps separate.

## Node storage recovery

Run [restore-node-storage](../scripts/restore-node-storage.ts) on the designated maintenance standby after [credential rotation](#recovery-credential-rotation). Promotion now records a second digest in the same transaction. It binds the original maintenance digest to the inventory, volume tree, startup hold, lease and other unchanged files. The existing witness still checks the whole tree before the first write. Keep the exclusive Linux filesystem, mount layout, inode identities and file metadata intact. This change detector relies on trusted offline storage. It cannot attest to the integrity of a compromised host.

1. Confirm the independent physical fence and startup hold remain in place. Keep all runtimes offline, including the destinations. No other writer may access either tree or change mounts. Use the same operator and privileges as for capture. Keep the reviewed archive and independent inventory. A prior promotion without the storage receipt stays isolated. Never fabricate a receipt or repeat a consumed promotion.
2. Attach private encrypted storage for one approved node to the standby. Verify physical disk identity and custody independently. The tool checks the local directory identity only. Use an empty operator-owned `0700` directory outside the recovery tree with no nested mounts. Use a local Linux filesystem supporting numeric ownership, hard links, ACLs, extended attributes, nanosecond times and durable rename. Treat all guest files as secrets. Never follow guest links or execute restored files on the standby.
3. Keep the plan and original inventory outside both trees, with absolute canonical paths and no extra hard links. Use operator-owned `0400` or `0600` JSON files. Include exactly `action` (`stage-node`), `issuedAt` and `expiresAt` (Unix milliseconds), the original `handoff` bind object, the same absolute `target` as promotion, the approved `node` ID, the absolute `destination` directory and its string `directoryId`. Issue the plan within five minutes of starting and allow time for full scans, sync and verification before expiry.

```sh
stat -c '%d:%i' -- /mnt/replacement/private
bun --no-env-file scripts/restore-node-storage.ts /secure/stage.json /secure/original-inventory.json
bun --no-env-file scripts/restore-node-storage.ts /secure/verify.json /secure/original-inventory.json
```

The second argument is the original backup approval. Its old export path is replaced in memory by the recovered volume root. The tool takes the controller lease, checks both receipts, pauses and inventory, and validates all nodes before copying. Only the selected node’s volumes go to `destination/node`. This includes assigned project exports, desktop home and tools, personal memory and managed Team memory where present. Skip nodes with no assigned volumes. External memory stays with its provider. The controller database, private ledgers and controller keys stay on the standby.

Use a fresh plan with `action` set to `verify-node` and the same destination identity for the second command. It checks the published copy without repairing it. Require `verified` and the expected volume count before detaching. Verification uses a local rsync checksum dry run with metadata and independent hard link checks. It grants no runtime authority. Repeat with distinct storage for each remaining node. Keep all copies isolated pending host configuration, credential reconciliation and fresh grants.

Failure exits with code 2. An interrupted or expired operation may leave private scratch data or a published directory. Quarantine the destination and inspect it offline. Never merge, overwrite or start it. Keep the source held and preserve incident evidence. Ship the promotion and storage tools together. No migration or image change. Run the Stage 6i suites plus `bun --no-env-file test --timeout 60000 scripts/restore-node-storage.test.ts`. Local fixtures simulate provider identity and use real Linux filesystem operations. Separately test physical disk attachment and recovery on isolated hosts.

## OpenViking recovery

After [node storage recovery](#node-storage-recovery), run [recover-viking](../scripts/recover-viking.ts) on the held standby. Use the staged tree as an offline reference. Only a separate working copy of the approved memory volume may run, on an isolated recovery host. This command does not start OpenViking or grant traffic.

### Prepare the recovery host

1. Before capture, write a unique non-secret random marker to each personal index at `viking://user/agent/memories/preferences/ob-recovery.md`. For managed Team memory, use `viking://resources/ob-recovery.md` inside the company account and each approved active project account. Give each account a distinct marker. Record the SHA-256 of the exact UTF-8 string returned by the content read API, including any newline. Keep it and the embedding configuration independently. Escrow the prior root separately from the backup and record its fingerprint. A missing marker or prior key requires operator investigation.
2. Preserve the physical fence, startup hold and paused services. Verify the node under Stage 6j. Keep the verified disk offline and attached to the standby while checking memory. Make a separate encrypted working copy of just the matching volume. Check its contents, ownership, links, ACLs, attributes and vector metadata against the reference. Verify the pinned OpenViking image, isolation and embedding configuration independently. Keep all other writers, desktops and ingress off.
3. Start only this private copy with fresh configuration under the rotated root from the promoted controller. Use the desktop’s personal root with API key authentication or the managed Team root with trusted authentication. Provision secrets through a protected channel. Never reuse an old container configuration. Do not bootstrap users, rebuild the index or connect to an external service. Keep the prior root and the controller database off the recovery host’s disk.
4. Use a dedicated authenticated relay to the exact instance, such as an SSH local Unix socket forward to the isolated server with an independently pinned host key. Verify the host, volume and server identity out of band before sending credentials. The command checks the local socket identity. It cannot attest to the remote mount, image or relay destination. Disable request logging and other clients. Use a new operator-owned socket inside an operator-only `0700` directory, with a canonical absolute path shorter than 108 bytes.

### Rotate and verify

Use fresh Stage 6j `verify-node` approval for the node holding the memory volume. Its time window covers the entire command, including repeat filesystem checks and up to seven requests of eight seconds each. Personal rotation requires at least 24 seconds of approval time after the final pre-write scan. Keep the four inputs private, canonical, operator-owned, single-link and outside the reference, control and working trees. Use mode `0400` or `0600`. Supply the prior 64-character lowercase hex root in a separate file with an optional final newline. Keep both roots out of shell arguments, reports and logs.

```sh
stat -c '%d:%i' -- /run/ob-private/viking.sock
sha256sum /secure/verify-node.json
bun --no-env-file scripts/recover-viking.ts /secure/verify-node.json /secure/original-inventory.json /secure/memory.json /secure/prior-root
```

The memory approval is a JSON object with exactly these fields.

| Field | Approved value |
| --- | --- |
| `action` | `rotate-personal`, `verify-personal`, `verify-company` or `verify-managed` |
| `scope` | Personal owner ID, `company` for company verification or managed project ID |
| `verifySha256` | SHA-256 of the exact verify-node file bytes |
| `previousSha256` | SHA-256 of the prior root string without newline |
| `markerSha256` | SHA-256 of the previously read record |
| `socket`, `socketId` | Private relay path and device/inode string from stat |
| `embedding` | Exact `provider`, `model` and numeric `dimension` from the approved index |

The command holds the controller lease and rechecks both trees and approvals. It checks the active account with the new root and requires rejection of the former root. Personal rotation requires the old scoped user to read the expected record and the new scoped key to be rejected first. Only then can it request one seeded regeneration for the existing desktop user. It checks the returned key, rejection of the old user and the record under the new key. Managed verification reads the record as the existing trusted account administrator and checks rejection of the old root. It never changes membership or keys. Retained inactive volumes and external memory are outside this procedure.

Require `rotated` for the initial personal pass. Restart only the working copy, renew the relay and approvals, then require `verified` from `verify-personal`. For managed Teams run `verify-company` before and after restart, even with no active projects. Also run `verify-managed` for each approved active project before and after restart. Separately verify semantic search, gateway permissions and member revocation before release. Exit 2 includes uncertain writes. Keep all copies isolated, preserve the original and investigate. Never automatically repeat regeneration or remove and recreate a user. Use read-only verification to investigate a lost reply.

Ship the recovery commands and matching control helpers together. No migration, normal startup or image change. Run the Stage 6j checks, personal storage and Team SSH suites, plus all three real recovery cases with a reviewed local image. The tests use internal Docker networks, synthetic records, a local model fixture and simulated cloud identity. They do not establish multi-host or live provider acceptance.

```sh
TEST_NODE_VIKING=1 TEST_NODE_VIKING_IMAGE="$REVIEWED_VIKING_IMAGE_ID" \
  bun --no-env-file test --timeout 180000 scripts/recover-viking.test.ts
```

## Delivery sequence

### 1. Give control a complete view of the instance

Add a durable registry for nodes, workload assignments, volume IDs, placement generations, capacity reservations and pending operations. Record desired and observed state separately. Give each create, attach, wake, sleep, drain and delete operation a stable ID so a restart can resume it safely. Use a single scheduler to reserve CPU, memory, disk, volume slots and workload quotas atomically across the installation.

Introduce a small node supervisor for approved lifecycle operations and authenticated streams. Only that supervisor uses the node's local Docker socket. Authenticate both ends, rotate node credentials and scope requests to the assigned workload and generation. Keep cloud provisioning credentials outside workloads. Never expose Docker, OpenViking, VNC or browser debugging ports publicly.

Replace host-local assumptions in [desktop wake](../apps/control/src/desktop-wake.ts), [Docker lifecycle](../apps/control/src/docker.ts), [proxy target caching](../apps/control/src/desktop-proxy-target.ts) and [background recovery](../apps/control/src/index.ts). Route dashboard traffic to the assigned node, and provide scoped callbacks for model requests, uploads, tools and events. Invalidate streams and cached targets on reassignment. Route provider login helpers to the correct network namespace. Keep website handovers on the existing thread screen and preserve vault access controls.

**Acceptance test.** Race a manual wake, scheduled task and restart for one account. Only one desktop starts. Reconnecting chat, browser control, preview, file transfer, CLI activity and plugin pages reach that user's current node. A stale connection cannot reach a reassigned desktop.

### 2. Make the desktop and OpenViking portable together

Store each user's home, browser profile, installed tools under `/usr/local` and personal OpenViking data on retained storage. Preserve ownership, permissions and the embedding configuration. Keep the memory volume separately mountable when memory maintenance needs to run without the desktop. Recreate X11 sockets, temporary display state and private networks on wake. A cold move preserves persistent state. It cannot preserve a running process, live browser tab or unsaved in-memory edits.

1. Resolve the user's storage location, memory mode, shared project mounts and allowed regions before choosing a node. Reserve room for the complete group, including the memory process and screen sidecar.
2. For an existing local account, stop writes and take a verified backup. Copy data to the destination, verify integrity and retain the original offline until validation. Do not redirect a busy desktop.
3. For a subsequent move, drain active turns, tools, screen holds and indexing. Flush and stop writers, unmount, confirm detachment, then attach to a compatible node. An expired heartbeat alone is insufficient. When ownership is uncertain, prevent the old node from writing and verify storage exclusion before starting another writer.
4. Start the correct OpenViking service, check index compatibility and query a known record. Start the desktop and screen, restore permitted mounts, verify the agent and proxy, then publish the new generation. On failure, keep the account paused and its data intact. Never substitute an empty home or memory index.

Preserve [personal, managed team and external OpenViking routing](../apps/control/src/viking-target.ts). Keep shared memory optional and use one managed writer per shared index. Keep external endpoints and identity mapping intact. Preserve account, project and user isolation through the [memory gateway](../apps/control/src/viking-gateway.ts). Additional desktop nodes cannot increase the throughput of a single shared index. Measure indexing backlog, query latency and model limits before resizing or partitioning that service.

**Acceptance test.** Wake on node A, create a file, install a tool and save a memory. Sleep, release A and wake on B. Verify the file, tool, browser profile, plugin settings and memory survive. Repeat with a disconnected node and confirm no double mount or cross-account access.

### 3. Preserve Team features, automation and sandboxes

[Shared projects](../apps/control/src/shared-projects.ts) currently use Docker volumes. Initially place users needing the same writable project on the same node, accounting for overlapping project memberships. If the group cannot fit, report the constraint. For cross-node teams, add a shared filesystem for project files with tested locking, ownership, rename semantics, backup and access revocation. Keep control, plugin, pack and memory databases out of those shared directories.

Keep [Team Pack databases](pack-shared-databases.md), plugin grants, model permissions, private service calls and notification policy under control. Route desktop-local hooks and page servers to the owning node. Schedule jobs once per instance and journal claims before delivery. Preserve existing wake rules for cron, hooks, always-on pages and agent activity. A desktop wake and a Worker request are different operations.

Move [sandbox lifecycle](../apps/control/src/sandbox.ts) behind the same node interface with separate capacity and credentials. Preserve network-off profiles, the restricted broker, allowed copy-in, idle expiry and cleanup. Never fall back to a personal desktop. Keep jobs with required host devices or local resources on eligible machines.

**Acceptance test.** Two users on different nodes share a permitted file and team memory while private content stays isolated. Revoke access during use. Run one scheduled task across a controller restart and expire a sandbox without leaving its volume or credentials behind. Cross-node project support must pass before lifting the initial placement restriction.

#### Scheduled job claims

Keep **one active scheduler** with the control database on exclusive local storage. Stage 3d changes [scheduled dispatch](../apps/control/src/cron.ts) on the default installation. Desktop startup, approvals, guard checks, Team grants and Open Bot Worker ingress keep their existing rules. Manual runs remain explicit requests outside the scheduled claim.

- A sweep reads due jobs and rechecks each complete job against SQLite under an immediate transaction. If a user edited, disabled or replaced a job, a later sweep reads the current version. The transaction records the due time and a fresh dispatch ID and advances the schedule together. The lock ends before any network or Docker work.
- A surviving job retains only the most recently claimed time. A dispatch ID marks an unfinished handler. A matching completion clears it. Spent one-shots are still removed under the existing rules. The two columns add no prompt text, credentials or payloads. Job responses omit both columns.
- Deferred posts keep the existing three-attempt limit and transcript check. A failed attempt and its later retry time commit in one update. Disabling and enabling the job preserves that retry. A retry has its own later due time.
- On restart the scheduler flags unfinished rows in `lastError` and clears their dispatch IDs. The consumed time stays closed. A later recurrence or already committed retry remains eligible. Check the destination, notices and transcript before manually repeating any interrupted work. A later run can replace the error. This provides at most one scheduled dispatch per due time on a retained job. A crash before delivery can lose that occurrence, and a crash after delivery can lose its receipt. External effects cannot be guaranteed exactly once.

**Upgrade and recovery.** Stop the previous scheduler, drain active runs and back up SQLite before deploying control and DB together with [migration 0063](../packages/db/drizzle/0063_cron_occurrences.sql). Existing rows start with empty claim fields. No desktop image change. On rollback stop the scheduler first, reconcile unfinished dispatches and retain both columns. Older control versions ignore them. After restoring an older backup, keep scheduling offline until you have reconciled any later deliveries and adjusted affected due times. Never run an older scheduler alongside the new one.

Run the following checks separately under Bun 1.5.0. The deferred post test kills a child controller after a simulated destination receives a prompt, reopens SQLite and verifies that the same occurrence cannot wake a desktop again.

```sh
bun --no-env-file test --timeout 60000 packages/db/src
for suite in cron thread-post cron-notices-server agent-questions plugin-guard pack-resources team-packs plugins-apply plugins backup backup-api backup-crypto backup-plugin-db reset; do
  bun --no-env-file test --timeout 60000 "apps/control/src/$suite.test.ts" || exit 1
done
bun run typecheck
```

### 4. Scale the Open Bot Workers API independently

Preserve the [Worker contracts](open-bot-workers-plan.md), application routes and [site gateway](standalone-sites.md). Keep domain and viewer checks, grants, the broker, SQLite commits, room ownership, replay, alarms and WebSockets on the authoritative host initially. Only approved execution moves. Keep normal hosting static-only and production Worker ingress and marketplace distribution closed until their existing release decisions change.

- Extend the [Runner interface](../apps/control/src/workers/runner.ts) through the [pool launch hook](../apps/control/src/workers/pool.ts). Verify the pinned Linux image, isolation and `ack-v1` on each host. Keep site and plugin placements separate. Obtain distinct approval for remote source and input processing, bound to owner, revision, audience, destination and image. A site DB binding can send the full notes snapshot.
- Preserve [shared reservations](../apps/control/src/workers/resources.ts) across all nodes. Four runners per control process, two per account, one active call per member and the [site budgets](../apps/control/src/sites/runtime.ts) still apply initially. Moving an allowed runner frees local resources. Increasing total throughput needs measured quota changes. A single busy handler needs a separate bounded concurrency design for independent reads.
- Keep guests offline. Bind calls to placement generation, invocation ID and deadline. Recheck authority before dispatch and accepting results. Preserve [one-shot response ordering](../images/worker/README.md#one-shot-response-ordering). Never replay an uncertain invocation. Reject stale results and retain failed cleanup reservations until reconciled.

**Acceptance test.** In the isolated pilot, run an HTTP-only [Field Notes](../examples/sites/field-notes-live/open-bot.app.json) variant with synthetic data and a freshly reviewed digest. Exercise the mixed live build separately. Test orders, plugin calls, room replay, revocation and node loss around acknowledgement. Require zero desktop wakes, no duplicate effects and continued static delivery. A cloud outage must never turn a failed handler into a desktop action.

### 5. Automate deployment, scale-out and scale-in

Add a repeatable infrastructure definition for the stable control host, network, storage, backup destination and node bootstrap. Separate retained resources from the replaceable VM lifecycle. Extend [setup](../scripts/setup.ts) with deployment mode, region, permitted workload types, size limits, warm capacity and spend controls. Provide a plan preview with expected persistent charges. Support manually registered nodes through the same interface.

- **Start small.** Prove two manually registered hosts first. Then permit one extra automatic VM. Register only verified images and healthy nodes. Extend [updates](../scripts/update.ts) to stage compatible images, drain one node at a time and stop on failed readiness. Keep a compatible rollback image.
- **Grow on eligible demand.** Use pending desktop wakes and full-group reservations, memory pressure, sandbox queue time and Worker wait time separately. Count cloud machines already starting. Do not add VMs for policy denials, exhausted account quotas, shared database contention or a saturated model provider. Show provisioning progress for a desktop. Keep warm headroom for HTTP traffic because VM boot cannot fit inside the ten-second Worker deadline.
- **Shrink safely.** Stop assignments, wait for active work, preserve memory services still in use and detach retained volumes. Verify the node has no remaining owners before deleting the managed VM. Never delete a registered personal host, control host or retained data during scale-in. Reconcile provider inventory after timeouts. [Stopped instances remain billable](https://docs.ovhcloud.com/en/guides/public-cloud/compute/suspend-or-pause-an-instance).
- **Control spend.** Enforce node and size ceilings before provisioning. Track running, booting and draining compute, retained disks, backups and networking against [regional rates](https://www.ovhcloud.com/en-ca/public-cloud/prices/). Alert on projected overspend, freeze new capacity at the configured threshold and preserve existing work. Expose placement reasons, queue time, node health, costs, drain and emergency stop to administrators without logging guest content.

**Acceptance test.** Fill the baseline host, wake another eligible account, observe one new VM and confirm the same dashboard serves both users. Let the extra user sleep, verify VM deletion and retained data, then wake on replacement capacity. Repeat with quota exhaustion, delayed creation, a controller restart and a failed detach.

### 6. Recover and scale the control plane

Extra compute nodes do not remove the dependency on the active controller. Keep SQLite on an exclusive local filesystem. Do not launch independent copies of the current controller against a shared file. It owns live sessions and starts cron, backup, recovery and supervision loops.

1. Extend [instance backups](../apps/control/src/backup.ts) to inventory every node and capture a consistent restore point for databases, media, desktop volumes, project files, OpenViking and Worker ledgers. Record external memory recovery separately. Protect vault recovery material independently. Verify off-host restoration on a clean machine. Treat missing required volumes as a failed migration.
2. Add a standby with an independent mechanism to exclude the former controller before promotion. Reconcile node generations, mounts, job claims and receipts before admitting traffic. Restore sensitive deployments paused with fresh authority. Measure recovery time and possible data loss against the operator's targets.
3. If gateway or control throughput becomes limiting, split request serving from scheduling. Move shared control metadata to a transactional service supporting multiple clients, coordinate leases and event delivery across gateways, and retain explicit ownership for live rooms, schedules and each SQLite-backed store. Test session revocation, reconnect, ordering and failover before adding active replicas.

**Release gate.** Rehearse installation, upgrade, node loss, controller failure, backup recovery and rollback on a disposable deployment. Record warm and cold latency, queue times, memory and storage pressure, error rates, wakes and total cost under simultaneous desktop startup, memory indexing and app traffic. Run the [site verifier](standalone-sites.md#hosting-operations-and-release-checks), [Worker preflight](../images/worker/README.md#collect-local-evidence) and [concurrent startup check](../images/worker/README.md#concurrent-startup-check). Keep the incident review, external DNS and TLS checks, warm p95 below 100 ms and [supervised 24-hour Worker trial](../images/worker/README.md#monitor-one-owner) separate from infrastructure acceptance.

**Rollback.** Freeze provisioning and new remote assignments. Drain or isolate affected nodes, preserve volumes and receipts, and verify the last writer has stopped. Return workloads only to compatible hosts with their latest verified state and enough capacity. Never resume a stale pre-migration copy after newer writes. Keep unresolved workloads paused. Restore a retained static build where necessary and verify provider inventory before ending the rollback.
