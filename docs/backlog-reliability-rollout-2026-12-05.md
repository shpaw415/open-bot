# Backlog reliability rollout — 2026-12-05

## Outcome

The first-wave privacy/transport/skill fixes and the following council/screen reliability batch are deployed to the control plane and installed desktop payloads. Existing active turns were preserved.

The standard updater built the images and recreated the control plane successfully. It skipped recycling the desktop because its status still contained busy turns. Compatible CLI/nav/screen-helper files were therefore hot-applied to the running desktop and hash-verified against source. The passive recorders were restarted for the initial privacy update. The full desktop container still uses its older image identity; replacing that container remains deferred until an idle restart. This is a live payload deployment, not evidence that the whole desktop was recreated.

No database migration was needed. Changes were deployed from the current working tree; this pass did not create a commit or PR.

## Shipped behavior

- Browser metadata strips authentication URL query/fragment/userinfo, redacts unknown application header values before retention and on legacy-log reads, and masks text OTP/security-code fields.
- Authenticated agent routes survive listener idle timeouts across bounded upstream work. CLI observations have deadlines and transient-only read retries; unknown observations never become verified idle/busy states.
- Accepted skills read immediately from the local pending store. Background sync is serialized and revision-conditional, acknowledgements have a 250 ms fast-path budget, unconfirmed writes reconcile by reads, and background client acquisition cannot await its own desktop-wake hook.
- Thread/council/wake status uses shared validated map parsing and newest-turn evidence. Malformed/error responses remain unknown. Desktop phase/death reconciliation is shared rather than independently rejecting a running desktop during cleanup.
- Council DELETE revalidates member states server-side. `--force` is explicitly transmitted as `?force=1`. Already-gone councils/members reconcile idempotently; failed deletes and members added during close remain tracked.
- `ob-thread screen ID [--ensure]` exposes last-provision receipts. Missing/mismatched bindings recover through the authoritative allocator. Capacity/startup/held failures are explicit; browser and VNC readiness is checked before `ready`. Diagnostic receipts are persisted best-effort under `~/.open-bot/screens-state/`.
- Busy, held, and unverified screens are protected from allocation eviction. The configured cap is enforced even when unused physical display numbers remain. Screen locks fail closed and transport files publish only after ownership checks.
- Browser CLIs validate and re-read CDP/VNC/display bindings after healing, so retries cannot use a reassigned stale argv port. Desktop recycling also skips an unverified status unless force was explicitly requested.

These provisioning receipts describe the last operation, not a continuous liveness monitor. Direct OpenViking MCP replacement atomicity and durable thread-start operation receipts remain separate work.

## Verification

- **530 tests passed**, zero failures, **2,204 assertions** across **30 affected suites**.
- Database and control-plane TypeScript checks passed.
- Biome, shell syntax, and whitespace checks passed.
- **83 installed privacy/browser tests passed** inside the desktop after the final payload update.
- Control health endpoint returned `{"ok":true}` and Docker reported the container healthy.
- Deployed control source hashes matched the local status resolver, daemon resolver, councils, screens, threads, and recycling source files.
- Installed desktop helper/nav/CLI hashes matched the tested source.
- A live authoritative `ob-thread screen … --ensure` on an existing owned thread returned `state:"ready"` after browser/VNC readiness checks.
- A live browser CLI smoke check exited zero with a valid receipt. Page contents were not retained in the deployment report.

The live browser latency benchmark could not allocate a throwaway screen because all eight physical display slots were occupied. No active screen was displaced, and no before/after performance claim is made.

## Artifact identities

- Final control image: `sha256:cbcf29f219532fb10c4c14abb9f9ae8e5dbed586c993fbefddc72b307c52d902`.
- Built desktop image for the next idle recreate: `sha256:ff1fc483c5f76a2d5ffc34fc83c9e5c11456fe367fe221db3b8d75231ba4bda3`.
- Existing desktop container image (payload hot-updated): `sha256:dd48dc90b3375077bbc39ffe220925c8c07b041471ed4bfe57acd51fcbddce85`.

The rollout order is control first, then the new desktop helper/CLI payload. A future normal image update should retain that order; do not use force merely to get past an unreadable status or an active turn.

## Remaining backlog

The full inventory and later browser/native-input, installation/review, and enhancement batches remain in [the implementation plan](github-backlog-plan-2026-12-04.md). This rollout does not declare every grouped GitHub report independently reproduced or every later acceptance case complete. GitHub canonical issues remain open until the desired source-control/release closure is recorded.
