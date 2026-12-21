# Manage a staged plugin Worker

Use `ob-plugin status ID` for installed status and grant requirements. Report only non-sensitive status, revision, route and missing permissions. A checkout alone has no installed status. The normal control service keeps Worker ingress closed even when setup requests Workers, Durable Objects and WebSockets.

## Isolated pilot handoff

1. Give the admin owner the closed council ID, approved revision and [static report](checks.md). Stop there. Never upload, stage, probe, approve, deploy, rotate, roll back or delete on the owner’s behalf.
2. In **Config → Plugins → Installed**, the owner imports both approved files together while Linux sleeps, or leaves files empty to capture the reviewed checkout on a running desktop. The owner compares the revision, approves a private test and confirms the staged digest separately. Management at `/api/worker-pilot` needs the owner's same-origin dashboard session. Never reuse a desktop token, automate consent or ask for a cookie.
3. For webhooks activate both roles. Compare the route, verification name, provider, table and method (such as `LOG.observe`) on the new revisions. In **Config → Endpoints**, the owner issues the intake secret privately, then grants the exact method to the displayed provider revision. Rotation changes the revision. Renew the binding and placement. Revoke the grant to stop deliveries or close the endpoint to invalidate its credential. For [rooms](rooms.md) the owner approves socket access on the live revision and grants membership and increment per room. Confirm each v2 migration separately. Decrement and reset alarms require explicit consent. Migrated rooms stay unavailable on v1 rollback.
4. Prefer dedicated placement. Only trusted workloads under the same owner can share an explicitly approved Supabase process. Separate isolates still share process failure and restart risk. Keep site groups separate.

## Recovery

After a lost reply, ask the owner to compare the operation ID, installed revision and digest. Never retry automatically. Discard a stale candidate before restaging. Rollback activates the previous release and keeps current data. Deletion requires a paused installation and no pending stage. It removes both releases and private data. Reapprove placement after a restart and renew affected grants after revision changes. After restore, keep deployments paused until the operator verifies the artifact and matching private ledger, then obtain fresh owner approvals. Never wake a desktop as a fallback for denied calls.
