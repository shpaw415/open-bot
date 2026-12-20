# Supabase adapter pilot

Stage 2 runs the [order examples](../../examples/workers/README.md) in an isolated test harness on Linux amd64. Only the tests and benchmark start a runner. Nothing listens on the host. Control still refuses Worker installation, grants, production execution and desktop fallback.

## Run the checks

Use a local Docker daemon and Bun with the repository dependencies installed. From the root of the checkout, build the image once. Docker may need registry access to obtain the two base images pinned in the [Dockerfile](Dockerfile). Each invocation uses the local image ID with pulls disabled. Keep the output from a build you trust. Never use a tag or let a manifest or caller select the image.

```sh
export TEST_WORKER_IMAGE="$(docker build --platform linux/amd64 --network none -q images/worker)"
TEST_WORKER_DOCKER=1 bun test apps/control/src/workers apps/control/src/worker-contract.test.ts
bun scripts/bench-worker.ts
```

The [benchmark](../../scripts/bench-worker.ts) expects systemd and a readable local cgroup v2 hierarchy. It checks both sample digests and manually relays the intake proposal to the ledger. It never opens a database. Each of ten trials starts a new container, calls both handlers once cold and ten more times warm, samples memory after 250 ms and removes the container. Working set is current cgroup memory minus inactive file cache. Peak is the kernel's high-water mark for the full container. Both include the supervisor, main service and guests. See [the cost check](../../docs/open-bot-workers-plan.md#adapter-cost-check) for results.

## Boundary and failure behavior

- The [placement check](../../apps/control/src/workers/placement.ts) takes host-owned records. Each names an account, installation, authority, revision, approved digest, schema and target. A shared process needs an explicit matching group for every member. Dedicated placement holds one member. The checker verifies both the original module and emitted JavaScript. The host sends only the emitted code and derived keys at startup.
- The [runner](../../apps/control/src/workers/runner.ts) creates a non-root, read-only, network-isolated container with a 96 MiB temporary filesystem, two CPUs, 512 MiB of memory and 100 processes or threads. The [supervisor](supervisor.js) writes fixed service directories once, starts the trusted [main service](main/index.js) and waits for readiness. A private, random loopback token lives only in these two processes. Supabase logs cannot enter the framed control channel.
- Each request gets a fresh isolate and a new request containing only validated input and the selected helper names. The [guest adapter](guest.js) returns one proposal. The host verifies its exact shape, dispatch ID and process incarnation. A rejected order fails that request. A timeout, active cancellation or broken transport retires the process and interrupts its peers. No automatic retries. Queued cancellation drops only the waiter.
- The [pool](../../apps/control/src/workers/pool.ts) permits four processes per instance and two per account, with at most four members per process and one active call per member. It starts on demand, rotates waiting accounts, evicts after 15 minutes idle and bounds admission and execution together to ten seconds. A removal failure continues to consume capacity. Before starting a replacement control instance, the future lifecycle manager must hold its exclusive instance lease and reap only that instance's labeled orphans.
- These tests cover trusted local fixtures. A shared native process cannot provide a hostile-code isolation guarantee. Operator approval persistence, revocation across restart, the broker, owner grants, HTTP endpoints and actual effects remain gated by the [implementation plan](../../docs/open-bot-workers-plan.md#delivery-plan). Never wire this adapter directly to uploads, desktop agents or marketplace content.
