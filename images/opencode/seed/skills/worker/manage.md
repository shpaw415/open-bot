# Manage a staged plugin Worker

Use `ob-plugin status ID` for installed status and grant requirements. Report only non-sensitive status, revision, route and missing permissions. A checkout alone has no installed status. The normal control service keeps Worker ingress closed even when setup requests Workers, Durable Objects and WebSockets.

## Isolated pilot handoff

1. Give the operator the reviewed checkout, revision and [static report](checks.md). Only the operator stages a frozen candidate and runs the isolated harness. A frozen deployment can serve while Linux sleeps.
2. The admin owner confirms the staged revision in **Config → Plugins**. Management at `/api/worker-pilot` needs the owner's same-origin dashboard session. Never reuse a desktop token, automate consent or ask for a cookie.
3. For orders activate both roles. In **Config → Endpoints**, the owner issues the intake secret privately, then grants `LEDGER.record` to the displayed ledger revision. Rotation changes the revision. Renew the binding and placement. Revoke the grant to stop deliveries or close the endpoint to invalidate its credential. For rooms the owner authorizes membership, increment and alarms per room and approves socket access on the live revision.
4. Prefer dedicated placement. Only trusted workloads under the same owner can share an explicitly approved Supabase process. Separate isolates still share process failure and restart risk. Keep site groups separate.

## Recovery

If activation timed out, check the activation ID before retrying. A changed parent requires fresh staging. Reapprove placement after a restart and renew affected grants after revision changes. After restore, keep deployments paused until the operator verifies the artifact and matching private ledger, then obtain fresh owner approvals. Never wake a desktop as a fallback for denied calls.
