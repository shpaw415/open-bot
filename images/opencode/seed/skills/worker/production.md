# Worker readiness and incident response

Production ingress is on hold. Give these checks to the operator. Agents do not change flags, deploy, grant access, run live probes or attest readiness. Use [site operations](operations.md) for static hosting.

## Readiness and capacity

- Normal control with `OPEN_BOT_WORKERS=1` and a pinned `OPEN_BOT_WORKER_IMAGE` checks the adapter and removes its test container. A ready log does not open routes. Objects and sockets need separate pilot approval. Never fall back to Linux.
- In **Worker deployments → Worker operations**, compare plugin and site demand. Per rolling minute allow 1,024 calls and 64 starts per owner, 4,096 calls and 256 starts per controller. A new webhook usually spends two calls. A committed replay spends none.
- Check reservations before adding groups. Two runner slots per owner and four per controller include starting, idle and retiring runners. Each slot reserves 512 MiB and two CPUs. Failed removal can hold a slot. Use dedicated placement first. Sharing requires explicit approval for trusted peers and couples their restart risk.
- Compare queue time, launch time, commit time and notification time. Preserve evidence of intermittent failures. Never raise limits or treat a passing retry as incident resolution.

## Release decision

The [operator procedure](/docs/worker-runtime#limited-rollout-and-release-decision) requires a clean candidate with pinned images. A local `awaiting-target` report is single-use, expires after 24 hours and grants no access.

Before monitoring, verify one trusted owner, approval and refusal flows, load incident resolution, external DNS and TLS, proxy limits, rollback and revocation. An independent supervisor supplies live observations and closes admission if monitoring fails.

Add HTTP, Durable Objects and WebSockets in that order with explicit approval. Require 1,440 continuous minutes of real traffic, warm p95 below 100 ms per active surface, measured memory, zero errors and zero desktop wakes. A complete run yields human review only. Marketplace distribution stays closed.

On `stop-and-revoke`, lost monitoring or missing evidence, have the operator close ingress, stop alarm claims, disconnect sockets, revoke affected grants and retire owned runners. Preserve receipts, state and pending deliveries. Verify access is denied without waking Linux before [recovery](manage.md).
