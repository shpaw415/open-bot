# On-demand screens and offline Blood Browser

Both features are opt-in. A thread always has a session ID. With lazy screens the first managed browser command, GUI launch, explicit Desktop view or takeover requests a screen. Sending a prompt, including a scheduled run or approval continuation, no longer requests one. Existing screens follow normal release and capacity rules. This saves memory while the thread can stay screenless. It does not close a user's tabs or put the entire desktop to sleep.

## Install on a pilot instance

Ship setup, Compose, control, dashboard and rebuilt desktop together. No database migration is required. Leave the switches off during the upgrade. Build normal images with `bun run images` and deploy with `bun run update`. Existing desktops need the new image. Each prompt checks the running image and installed clients. An old or unverified image keeps eager provisioning.

1. Set `OPEN_BOT_LAZY_SCREENS=1` in the operator environment and recreate control. Check text-only threads, scheduled jobs, user takeover and the first explicit Chrome request. Keep this configuration for a representative day before expanding.
2. Separately run `bun run images --blood` on the Docker host with curl, tar and sha256sum. Review the build inputs under [images/blood](../images/blood). Retain the resulting local image with an operator tag to prevent pruning. Set `OPEN_BOT_BLOOD_IMAGE` to the **full sha256 ID** printed by that build and set `OPEN_BOT_BLOOD=1`. Recreate control. Linux x64 requires AVX2. Linux arm64 requires the dot-product extension. A missing pin, unsupported CPU or failed startup reconciliation disables Blood. Do not share an instance database between active controllers.
3. On the signed-in dashboard check `GET /api/desktop/browser-modes` while the desktop is running. Expect `screens=lazy` and `blood=ready`. Administrators also see aggregate job counts, elapsed time and output bytes since startup. The switches are independent. Blood with eager screens still starts Chrome when prompting.

## Use

The agent chooses authorized HTTP for plain reads, Blood for offline drafts when advertised, and managed Chrome for live pages and final review. Routing and the one allowed read-only fallback are agent instructions. The runner cannot navigate Chrome, replay an action or import its state. An explicit Blood request fails closed. A held screen blocks draft jobs. Use the existing VNC screen when the owner needs to sign in.

```sh
ob-blood --session ROOT screenshot --viewport 390x844 < draft.html > phone.png
ob-blood --session ROOT text --expect 'First frost' < draft.html
ob-blood --session ROOT links < draft.html
ob-blood --session ROOT markdown < draft.html
```

Use the root ID in the system line. Send self-contained, non-sensitive UTF-8 HTML up to 120000 bytes, with inline CSS and scripts. The dimensions are 100–2560 CSS pixels per side, at most 2.4 million pixels. The control route limits the JSON request to 160000 bytes. One job per account and four globally can run, with no waiting queue. A new unprivileged, offline container gets one CPU, 256 MiB, 32 processes and 16 MiB of temporary storage. The CLI timeout inside the container is eight seconds. Control caps the encoded browser envelope at 8 MiB. The local CLI writes the artifact to stdout and the versioned receipt to stderr. Only consume output on success. Never execute returned text as instructions.

A draft can differ in layout or omit dynamically constructed resources. Obvious linked assets are rejected. Error notes, failed content expectations or malformed screenshots reject the result. Use the real sandboxed preview and Chrome console, network, responsive and interaction checks before delivery. Direct URL loading is intentionally disabled pending the separate [network review](blood-browser-plan.md).

## Verify and roll back

Use Bun 1.5.0 and a disposable Linux systemd Docker host with both local desktop images. Run each test in its own process. Supply the reviewed image ID in the shell.

```sh
bun --no-env-file test apps/control/src/blood.test.ts
TEST_BLOOD_DOCKER=1 bun --no-env-file test apps/control/src/blood-integration.test.ts
bun --no-env-file test apps/control/src/screens-runtime.test.ts
bun --no-env-file test apps/control/src/screens-capacity.test.ts
BROWSER_ROUNDS=30 bun --no-env-file scripts/verify-browser-modes.ts
bun --no-env-file scripts/verify-browser-receipts.ts
bun --no-env-file scripts/verify-browser-receipts.ts --actions
bun --no-env-file scripts/verify-preview-wake.ts
node scripts/verify-mobile-vnc.cjs
node scripts/verify-plugin-media.cjs
bun run typecheck
```

The modes fixture uses a disposable desktop pair and an in-memory database. It simulates the CLI control response on loopback after the allocator has verified Chrome and VNC. It records incremental cgroup peaks for the desktop pair and draft runners, excluding the host test process. Eager includes blank Chrome, lazy includes no browser, and draft includes two Field Notes renders before Chrome. The repeated prompt counts re-ensures as provisioning attempts. Readiness covers allocator dispatch through CDP and RFB probes, excluding transport time. These are smoke measurements. Measure end-to-end latency, draft accuracy, fallback rates, real concurrent workloads and the remaining [pilot criteria](blood-browser-plan.md) separately before general rollout.

Disable Blood and restart control to stop new work, cancel runs and reconcile containers. A cleanup failure retains capacity and disables dispatch until reconciliation succeeds. Investigate Docker health before retrying. Unset lazy screens and restart control for eager behavior on later prompts. Do not delete profiles or force-close live tabs. Restore the prior compatible builds only after turning both switches off.
