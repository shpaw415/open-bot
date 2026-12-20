# Desktop Mode · Phase 1 implementation plan

**Status** — Proposed for open-bot, reviewed against `db5ad44a`. This document describes future work. The API names, limits and rollout defaults below are design proposals. No runtime changes ship with this plan.

**Recommended starting point** — Reconcile the three existing Classic test failures, then develop the desktop shell and frame authorization in parallel. The first working demo should run two copies of the same plugin without mixing their drafts, permissions or close actions.

[Ten priorities](#revised-order-of-the-ten-priorities) · [Architecture](#1-integration-boundaries) · [Window controls](#3-shell-interactions) · [Frame security](#5-frame-security-and-lifecycle) · [Delivery sequence](#8-delivery-sequence) · [Release gates](#9-verification-and-release-gates)

## The first session a user should be able to complete

Open **Apps → Desktop Mode**. Pin Stock Dashboard. Open Chat and two Stock windows, with different filters. Open a third plugin window. Snap Chat left, one stock view right, and minimize the other windows. Switch by keyboard, resize a window, close one copy, then reload. The same tab offers the remaining layout without starting app servers. Resume one window and recover its filter if the app checkpointed it. On a phone, use a full-screen card switcher. Exit to Classic with one warning if a window reports unsaved changes.

**Release boundary** — One optional workspace in the authenticated dashboard. Classic remains the default. Its two-pane URLs, named layouts, launcher, Linux Desktop and native app controls stay available. Ship movable independent windows for enabled `kind: "app"` tabs and one Chat window. Open declarative page tabs, external iframes, Projects, Media, settings, admin, VNC and other host views in Classic through a labeled, guarded exit. Show that choice before leaving. No X11 window management, desktop replacement on login or cross-device session sync.

The walkthrough needs a fixture change. Add a safe, default-tab filter checkpoint to [Stock Dashboard](../examples/stock-dashboard/server/app.ts). Its existing thread note cannot demonstrate this contract. Test distinct filters on both copies before closing either one.

## Revised order of the ten priorities

Each original priority appears once. Rank follows implementation dependencies. Only the Phase 1 column is in scope for this release. The first four rows form the release path.

| New rank | Original priority | Phase 1 commitment and proof | Next increment and reason for ordering |
|---|---|---|---|
| 1 | #1 Multi-window manager | Two independent instances keep their identity and state through reordering. | Every other surface needs stable window identity. |
| 2 | #10 Permissions and settings | Bind grants to an installation revision and a live document. Retiring one window leaves its sibling usable. | A consolidated permission center can follow. Enforce boundaries before exposing real frames. |
| 3 | #2 Taskbar and switcher | Pin, switch, minimize, reopen and close by pointer and keyboard. | Add jump lists, badges and optional previews after focus and routing are reliable. |
| 4 | #8 Virtual desktops and recovery | Restore one account's same-tab layout with zero automatic app launches. | Introduce named workspaces and project switching after proving one workspace restores correctly. |
| 5 | #3 File handles and direct save | Existing reviewed file copies reach exactly one chosen window. Test cancellation and expiry. | Add file grants, Save As and version conflicts before promising document recovery. |
| 6 | #4 Background intents | Keep live, reviewed exchanges between eligible visible peers. Never start an unseen receiver. | Add manifest discovery and on-demand handlers after destination selection is stable. |
| 7 | #5 Universal search | Existing app and command results follow the same launch rules as the taskbar. | Add record providers when results have reliable destinations. |
| 8 | #7 Background jobs | Existing status and notification progress remain installation-scoped. Closing a window leaves independent jobs running. | Build cancellable job receipts before structured agent tasks. |
| 9 | #6 Structured AI tasks | Existing reviewed requests stay bound to the exact active chat and fail closed when it changes. | Add progress and typed results using the job lifecycle. |
| 10 | #9 Clipboard and drag-and-drop | Existing reviewed resource drag survives. Window dragging cannot deliver a resource. | Add system clipboard and new formats once consent and targeting are proven. |

## 1. Integration boundaries

- Reserve the single segment `/desk` in [routes.ts](../apps/web/src/routes.ts), its pending-plugin logic, navigation labels and route tests. Keep `/desktop` for Linux. Match the exact route before the generic Apps fallback. Preserve `/desk:tab` and `/desk/tab` plugin routes. Add an Apps entry, a command-palette entry, and visible **Exit to Classic**. Log in and complete required setup before mounting.
- Add a server-advertised `desktopModeV1` capability to the authenticated dashboard bootstrap, controlled by a default-off instance flag. The web client also requires a matching frame protocol. Until resolved, show a lightweight pending state. If disabled or unsupported, replace a direct visit with `/apps` and explain why. If the catalog alone fails, keep the desktop and offer Retry.
- In [App.tsx](../apps/web/src/App.tsx), keep one Shell, one set of providers, one main landmark, one command registry, and one host dialog layer. Branch at the layout boundary below providers. Disable split controls there. Defer automatic mounting of [floating plugin frames](../apps/web/src/PluginFloating.tsx), including awake and lazy policies, while in Desktop Mode. Preserve Classic automatic loading. Keep Desktop floating actions user-invoked only. Reject a secondary `/desk` in parsing **and** construction, strip split parameters on primary entry and ignore unrecognized desktop query data. Do not use query parameters to launch apps. Classic named layouts and pane reversal retain their current serialization.
- Desktop operations change local state. Enter and exit are normal history entries. Window close never calls browser Back. Browser Back dismisses a registered overlay first, then follows actual history and the existing [navigation guard](../apps/web/src/nav-guard.ts). Iframe entries can intervene. Preserve the [joint history handling](../apps/web/src/back-nav.ts) and test real traversal. A link to `/desk` shares no workspace data. Existing app deep links continue to open Classic.
- Isolate additions under a proposed `apps/web/src/desktop/` directory. Keep [split.ts](../apps/web/src/split.ts) as the Classic adapter. Reuse [AppTab](../apps/web/src/plugin-tabs.tsx) and extract the launcher grid presentation from `AppsLauncher`. Reuse [Workspace](../apps/web/src/Workspace.tsx) through a per-window `PaneNavContext` with in-memory search and a dedicated blank-composer ref. Do not mount multiple Shells or hide a running Classic tree behind Desktop Mode.

## 2. State, invariants and operations

Implement a pure reducer in `desktop/model.ts`, pure geometry in `geometry.ts`, and an effect coordinator in `controller.ts`. This sketch separates in-memory state from the smaller persisted shape.

```ts
type Target =
  | { kind: "chat" }
  | { kind: "app"; pluginId: string; tabId: string; installId: string; revision: string }
type Placement = "free" | "maximized" | "left" | "right" | "nw" | "ne" | "sw" | "se"
type Rect = { x: number; y: number; width: number; height: number }
type DeskWindow = {
  id: string
  target: Target
  placement: Placement
  freeRect: Rect
  beforeMax: Exclude<Placement, "maximized">
  minimized: boolean
  phase: "parked" | "opening" | "ready" | "failed" | "expired" | "revoked"
  epoch: number
  dirty: boolean
}
type Desktop = {
  windows: Record<string, DeskWindow>
  order: string[]     // back to front, each live logical window exactly once
  focused: string | null
}
```

1. The host allocates a random opaque ID per new window. Use a tagged Desktop identity alongside numeric Classic pane IDs in [plugin-window.ts](../apps/web/src/plugin-window.ts) and [plugin-storage.ts](../apps/web/src/plugin-storage.ts). Reject a missing Desktop binding. Preserve Classic 1/2 and reversed keys byte for byte. Render stable keyed siblings in creation order. Use CSS stacking for focus. Neither reparent nor remount an iframe on move, snap, focus, minimize or breakpoint change.
2. Keep frame refs, launch data, pending requests, timers, observers, capture handles, tab context and document channels outside the reducer. Bind each effect to account, installation, revision, tab, window ID and document epoch. Increment before replacement. A stale completion cannot update state or deliver a response. Release the old epoch's resources exactly once. The existing `obtab` is only a context hint.
3. `OPEN` reserves a slot before asynchronous work. Start with **8 windows total including Chat, 3 per app tab and 2 concurrent frame mints**. Count parked, failed and expired windows until dismissed. At capacity, offer switch or close, with no eviction. Repeated ordinary opens during mint coalesce. Failed starts render Retry and Close locally. Cancel queued work on close. Do not count opening a minimized instance as a new launch.
4. `FOCUS` raises one eligible window. `MINIMIZE` preserves placement and dirty state. `CLOSE_COMMITTED` removes one instance and its transient data. Only replace focus if the affected window owned it, then select the highest eligible remaining window or focus the taskbar. Closing a background window must leave Chat typing uninterrupted. Parked windows need explicit Resume. No window gets focus under a protected dialog. `REVOKE` immediately disconnects authority even when dirty, shows the reason and prevents automatic reopening.
5. Keep window checkpoints and window-scoped storage independent. User, session and thread scopes retain their existing meaning. Keep the [shared plugin DB client](../apps/web/src/plugin-db.ts) reference counted by account and plugin. Closing one instance releases one lease. Application-owned shared data can still change in both windows. Do not promise private copies of shared tables.
6. `REQUEST_CLOSE`, document replacement, navigation, reload and exit share a decision function. A dirty window registers one token in [dirty-form.ts](../apps/web/src/dirty-form.ts). Closing A checks A only. Leaving Desktop considers all windows, minimized included, and prompts once. Cancel keeps the original frame, order, pending work and focus. Coalesce duplicate closes. Return success only after acceptance and send the receipt before teardown. Manual logout may prompt once. Forced logout, account change and authorization loss always win. Browser unload warnings are best effort. Dirty indicators are cooperative, never a substitute for saving.

## 3. Shell interactions

| Surface | Required behavior |
|---|---|
| Window chrome | Host-rendered icon, immutable app identity, distinct instance ordinal, optional plain-text subtitle, dirty marker, minimize, maximize/restore, close and menu. Bound the subtitle to 80 characters, exclude control and bidi overrides, isolate its direction. No plugin CSS or markup in chrome. |
| Move and resize | Measure usable bounds with ResizeObserver, excluding header, taskbar and safe areas. Cascade new free windows. Capture pointers on host handles and shield iframes during drag. Coalesce previews with animation frames. Commit on release, cancel on Escape, lost capture, blur, orientation change or unmount. Ignore a second pointer. |
| Snap and restore | Preview left/right halves, four corners and top-edge maximize. Double-click the title bar to toggle maximize. Restore the previous snap or free rectangle. Keep the last free rectangle through snap changes. Clamp to the work area, with an initial 320 × 220 CSS pixel minimum where possible. Suppress presets too small to fit. Recover off-screen windows after zoom or resizing. |
| Taskbar | Apps button, ordered account pins, grouped running apps and Chat. A single item focuses or restores. A group opens an instance list with dirty, minimized, busy and error labels. Offer New window, pin/unpin, reorder and close. Pins launch a default tab only. A closed pinned app keeps its icon. Expose unavailable pins with Remove. Include overflow and **Show desktop** with reversible minimization of previously shown windows. Keep the restore set in memory. Closing removes its ID. Launching or activating a window clears the set without raising the others. |
| Keyboard and assistive technology | Use a labeled non-modal region per window. Add a searchable Switch windows command, a visible switcher button, roving focus, arrows, Enter and Escape. Provide menu-based move/resize using arrows and snap actions. Never depend on intercepting OS shortcuts or key events inside iframes. Restore focus on dialog dismissal. Announce committed changes once. Respect reduced motion, contrast and FR/EN. |
| Phone and narrow views | At the existing mobile breakpoint (≤899px), project the selected window full-screen and make the others hidden and inert. Use a card switcher with labels, status and close controls, without capturing screenshots. Preserve desktop rectangles and placements across rotation. Reuse Chat's narrow-pane behavior. Test touch, virtual keyboard and 200% zoom. |

**Focus across iframes.** Use host pointer/focus capture plus an activation shield over inactive iframe content. First activation raises the window without passing a click through to a sensitive control. Keyboard activation removes the shield and focuses the selected frame. Detect unexpected iframe focus and return it to the last authorized target. Keep drag layers below host dialogs. Verify keyboard-only exit from a frame via normal focus navigation and a host focus sentinel.

## 4. Launch and routing contract

Build one typed dispatcher in `desktop/launch.ts`. Normalize launcher, command, notice, Chat, resource and SDK requests before choosing a recipient. Derive targets from enabled catalog entries. Use typed in-memory data and existing path, parameter, action and thread validators. Never feed arbitrary navigation strings into the Desktop renderer.

| Request | Desktop decision |
|---|---|
| Plain tile, pin, search or unqualified app notice | Focus the most recently used matching default instance, restoring if minimized. When only parked matches exist, reveal a Resume card or instance list. A plain tile click never authorizes a parked launch. Open a fresh one if absent. Exclude thread-bound and non-default routes. New window always allocates a distinct instance within limits. |
| Chat, new conversation or thread notice | Focus the one Chat window and use its own guarded navigation. Update notice focus, active thread, composer and global listeners exactly once. Clear stale focus when Chat loses it. Gate Workspace's markSeen and unread effects on Desktop Chat activation and visibility as well as document visibility. Test covered, minimized and mobile-hidden Chat. Do not change Classic read behavior. |
| Command, chat action, file or message delivery | Keep existing confirmation and thread rules. Match the exact app, route, action, thread and installation revision. Offer an explicit recipient chooser when ambiguous, including New window. Never overwrite a dirty document silently. Cancel, expire or refuse if the recipient changes. |
| `window.open`, `apps.open`, `pane.navigate` | Validate same-plugin navigation and preserve existing cross-app chooser rules. Current-target requests ask to replace the source through its guard. Split-target requests open a peer and offer side-by-side placement. Do not reposition an existing document without consent. No arbitrary window ID argument. |
| `apps.embed/render` and live intents | Keep embed tickets isolated. Preserve explicit force-embed. Allow reviewed live exchanges only between eligible shown, ready, same-account peers. Never treat a minimized frame as a receiver. On phones, return the existing unavailable result when no second peer is shown. Keep Classic's split requirement. |
| Unsupported host route or tab | Explain the Classic destination, apply the exit guard, then navigate. Cancellation leaves the desktop untouched. Never auto-exit on a background plugin request. |

Replace the first-match assumption in [plugin-apps.tsx](../apps/web/src/plugin-apps.tsx) for Desktop. Decouple [intent eligibility](../apps/web/src/plugin-intents.tsx) from the presence of `onPaneWidth`. In [plugin-handoff.tsx](../apps/web/src/plugin-handoff.tsx), add a bounded Desktop mailbox keyed by one-time launch ID and exact destination. Reserve one pending input per window, return busy for another, expire after 60 seconds and bind the first authorized document before delivery. Clear on consumption, close, navigation, replacement or user change. Check current thread access again before sending. Do not retry a delivery with uncertain success. Keep sensitive payloads out of shell history, persistence, telemetry and logs.

## 5. Frame security and lifecycle

### Server contract

The current [installation upsert](../packages/db/src/index.ts) can keep an ID on replacement. The current [frame grant](../apps/control/src/plugin-pages.ts) has a sliding ten-minute expiry and is associated with a user and plugin. DOM cleanup alone cannot retire it.

1. Introduce `installed_plugins.frame_revision` via [schema.ts](../packages/db/src/schema.ts) and a generated Drizzle migration. Backfill unique opaque revisions for existing rows. Rotate in the same transaction as an apply/upsert, replacement (including the same version), disable or re-enable. Cover Team Pack and local install paths. Delete with the row. Catalog refresh, marketplace latest-version checks and ordinary settings reads must not rotate it. Carry the revision through the authenticated installed list and `PluginTab`. Track app code changes on managed replacement, with local hot reload an explicitly separate development case.
2. Extend [POST /api/pages/frame](../apps/control/src/server.ts) with an optional Desktop variant carrying protocol version, expected installation, revision and tab. Resolve ownership, enabled app, permissions and path on the server. Reject mismatches before wake. Use the session route with existing CSRF protection. Reject Desktop variants on agent, passive and embedded mint paths. Echo the negotiated version, revision and a separate host-only retirement handle. On an older response, discard the URL and offer Classic. Never downgrade silently.
3. Reserve exact POST routes under `/api/desk-frames/` for `embed`, `renew` and `retire` in the authenticated API, outside the `/api/pages/*` catch-all. Require the host session and CSRF checks on each, deny other methods and agent access, and never forward handles to plugins. Bind all derived grants to the current installation revision and session. The host requests a child ticket via `embed` using the parent handle. Derive caller identity server-side, bind the parent plus both revisions at issuance and recheck at redemption. Parent retirement invalidates unredeemed tickets and descendants. Never trust caller-supplied `fromPluginId`. Recheck before dispatch, after asynchronous startup and on continuing stream/socket use. Invalidate on replacement, removal, disable, logout and account reset. Track children, SSE and WebSockets by grant for targeted cancellation. Add an idempotent session-only, CSRF-checked `POST /api/desk-frames/retire` accepting the retirement handle in the body. Refuse other sessions. Closing one window must leave siblings' grants, shared page server and DB intact.
4. Retire on confirmed close or remint, dispose late mint results, and send best-effort retirement on non-cached page exit. Bound lost-close exposure with a host-renewed Desktop lease, initially 120 seconds. While the dashboard tab is visible, renew once per 45 seconds in a single batch for mounted, authorized Desktop frames, including minimized windows. Renewal only checks the control plane. It cannot wake a sleeping desktop, start a server or restore interaction privileges. Never include parked, expired or revoked frames. App fetches and sockets cannot renew the lease. Rate-limit, expire and sweep independently of traffic. Keep existing global/per-user limits. Background timer throttling can expire a lease. At expiry enter a blocked, noninteractive expired state. Reject late renewals. On explicit Resume recheck entitlement and remint. If dirty and still authorized, protect local edits and ask before replacement. Revoked frames have no recovery path through Resume. Do not claim suspension stops plugin JavaScript or reverses committed writes.
5. Keep the Classic protocol backward compatible. Ensure no changes in the frame-specific endpoints let a plugin named `frame` receive lifecycle calls. Test old dashboard with new control, new dashboard with old control, and disable/re-enable. Back up before migration, verify fresh install and upgrade against a populated database. Rollback disables the flag, retires Desktop grants and retains the additive column. Before re-enabling after an older writer ran, rotate revisions to invalidate stale bindings.

### Document and interaction policy

- Start the Desktop pilot with opaque sandboxed app frames even on a dedicated pages origin. Do not delegate direct camera, microphone, display, location or MIDI permissions. Use the existing mediated paths. Verify CORS, storage shim, WebSockets, user consent and isolation on both host configurations. If an app requires origin-owned storage or unsupported access, offer Classic explicitly. Do not relax sandbox flags to make it work.
- Implement a versioned Desktop bridge in [plugin-frame-bridge.ts](../apps/control/src/plugin-frame-bridge.ts) and the web adapter. Use a fresh per-document MessageChannel established by the injected bridge with a mint-bound one-use proof. Verify the exact expected frame source and origin policy at bootstrap. Opaque `null` alone proves nothing. Send no sensitive data on wildcard global messages. Rotate the channel and increment the epoch on document change. For intentional full-document navigation require a fresh authenticated mint, one-time proof and handshake. Unexpected navigation invalidates the old port and leaves a disconnected card with a guarded Reload action. Never send delayed replies to a replacement document even when its WindowProxy is unchanged. Never route Desktop requests around this check through older window listeners. Cover media shims, apps, handoff, storage, DB, images, vault and surface callbacks as well as window commands.
- For each request validate allowed keys, size, type, method, current binding and entitlement. Reject sibling IDs, unknown methods and duplicate in-flight IDs. Rate-limit per instance, allow only one outstanding host review per shell and reject floods as busy. Bind replies to the original port, recheck after awaits and abort outstanding operations on authority loss. Treat iframe load and bridge readiness separately. Time out handshake failures into a local retry card.
- Compute `shown` from mounted state, placement, minimization, mobile selection and document visibility. A maximized foreground window covers lower windows. Compute `active` from authorized focus. `interactive` additionally requires a ready, shown, active document with no blocking overlay, lock or drag. Revalidate when executing. A visible inactive peer may participate in an explicitly reviewed exchange. It cannot open dialogs, raise itself, direct other windows, capture devices or start a user-facing task.
- Protect host chrome, takeover and consent surfaces above all plugin content. A modal owns a focus lock and a specific initiating document. Recheck authorization at approval. If the caller changes, dismiss and cancel. Release active capture, watches and prompt queues on loss of authority, including minimize or tab hide. Check late device callbacks and stop tracks immediately. Disable Desktop UI control and automated navigation into protected window surfaces until [UI frame routing](../apps/web/src/ui-control/frames.ts) supports instances. Check both inbound and outbound paths, including global floating plugins.
- Drive existing `ob-window` visibility and lifecycle events from the coordinator. Pause hidden app-server keepalives, polling and nonessential subscriptions. Keep the separate control-plane lease rule above. On resume, coalesce the lease check, reconnect probe and DB catch-up. One window detecting a new build may post **Update available**. Suppress all automatic whole-shell reloads while Desktop is active, including probes from other surfaces. An explicit refresh rechecks dirty, pending consent and active work immediately before executing. For an expired dirty frame, offer a chance to copy work before explicit reload if still authorized. Security revocation never waits.

### Recovery decisions

| Situation | What the user sees | What the host does |
|---|---|---|
| Minimized for several minutes while the dashboard stays visible | The same document on restore | Retain the mounted instance and renew its control-plane lease. No page probe until shown. |
| Browser tab hidden or offline past lease expiry | A disconnected window with Resume or Close | Block bridge traffic. Require successful reauthorization and confirmation before replacing unsaved content. Never replay outstanding writes. |
| A brief network outage, lease still valid | The existing window with a reconnect indicator | Recheck the lease once. Recover in place if the frame still responds. |
| Reinstall, disabled app or sign-out | An unavailable card or the login screen | Retire the old grant immediately, discard pending payloads and exclude the old checkpoint from the next launch. |
| Same-tab reload | Parked window outlines and taskbar entries | Read safe references only. Resume each window on demand. |

## 6. Plugin API compatibility

Extend [OpenBot.window](../packages/plugin-kit/src/sdk.ts) additively. Keep one namespace. Discover individual methods through `system.info()` and `supports()` in both web and injected capability lists. Do not require a manifest rewrite or change the global API compatibility range for optional host capabilities. Document feature detection. The shell owns all instance creation and z-order.

| Proposed surface | Decision |
|---|---|
| `window.state`, `onChange` | Keep active, visible and split. Add optional mode, minimized and placement. Desktop snap is a placement. Keep split false outside a Classic split and advertise peer support independently. Do not expose sibling titles or IDs. |
| `window.minimize()`, `window.snap(preset)` | New active self-only requests. Reject invalid presets and unavailable layouts. Mobile offers minimize. Restore and maximize remain accessible from shell chrome. |
| `window.setDirty(boolean)`, `window.setTitle(text \| null)` | New bounded self-only metadata. Permit the live owner to report completion of a pending save after focus changes. Never allow an inactive frame to create a focus-stealing prompt. Clear on replacement. |
| `window.open/focus/maximize/close`, `pane.close/navigate` | Reuse with explicit guards, including the direct close/navigation branches in [plugin-tabs.tsx](../apps/web/src/plugin-tabs.tsx). Refuse background focus requests. Hide `pane.setWidth` in free windows. Preserve Classic behavior. |
| `window.save/restore/status` | Checkpoints remain app-owned JSON, with the current 16,384-character ceiling and bounded parsing. Retain existing command-level status semantics. Restore via taskbar is separate from this API. |
| `windows.create/openInstance`, taskbar controls, always-on-top | New window, pinning and ordering are host actions only. Defer programmatic spawning, always-on-top, jump lists, shortcut files, custom wallpapers, window thumbnails and workspace APIs. |

New mutations return `Promise<true>` on acceptance. Map cancellation, refusal, unavailability, busy and timeout to existing typed errors. Test raw bridge requests as well as SDK calls. An omitted capability must be enforced on receipt.

## 7. Persistence and recovery

| Storage | Allowed contents | Lifetime |
|---|---|---|
| `ob-desk-pins:v1:<account>` | At most 24 unique app keys in order. Re-resolve each against the account's catalog. No launch context. | Device-local localStorage across visits. Do not import browser-wide launcher favorites. |
| `ob-desk:v1:<account>` | Version, bounded window references, order, focused ID, normalized free rectangles, placement, beforeMax and minimized flags. App refs include installation and revision. Chat can include an authorized thread ID only. | Same-tab sessionStorage, initially 32 KiB maximum. Retain on normal exit for return. Remove on sign-out, reset or account change. |
| Separate window partitions | Bounded checkpoints and scoped plugin storage keyed by account, installation, revision, tab and window, plus existing action/thread scope where applicable. | Only surviving eligible instances. Purge the closed or invalidated partition without erasing shared scopes or Classic keys. |

1. Write a versioned snapshot after committed mutations, coalescing rapid updates and flushing on pagehide. No per-pointer writes. Persist no raw paths, URLs, launch parameters, file handles, grants, dialogs, clipboard contents, user titles, dirty flags, command input or consent. Context-bearing launches restore only as safe default app placeholders without their original payload or associated checkpoint. Explain this loss before reload. Checkpoints contain untrusted plugin data and must never drive shell navigation or authorization.
2. On startup authenticate, bound bytes before parsing, require exact keys and finite numbers, validate unique IDs, count limits, references and order. Reject ambiguous duplicates. Repair missing focus and clamp geometry. Quarantine bad entries independently. Unknown versions open an empty desktop with Reset. Never delete good state while the catalog is loading or offline. Validate thread access before showing its title or resuming. Never substitute the remembered last chat for a missing or revoked one.
3. Reconstruct parked cards in order. Start **zero** page servers, frame mints or wake requests on layout read. Explicit Resume validates the current catalog again and obtains fresh authority. Leave the others parked. On a live network reconnect retain healthy DOM and coalesce retries. On persisted pageshow revalidate account, grants and catalog before permitting interaction. Restored state is best effort for same-tab reload and return. Closing the browser, crash recovery and cross-device sync carry no guarantee.
4. On denied storage, quota errors or corruption, keep the live session usable, show a quiet persistence warning and offer retry/reset. Never evict unrelated plugin data to make room. Sweep orphan partitions only after authoritative validation. Provide **Reset layout** separately from **Clear pins**, with a dirty guard. Duplicated browser tabs must acquire new document grants independently, even when session storage was cloned.

## 8. Delivery sequence

Keep every slice independently reviewable with the flag off. Use PR 1 to test the interaction model with inert fixtures while PR 2 covers the control plane. There is no public preview of real frames until the security boundary is in place.

| PR | Depends on | Work and exit gate |
|---|---|---|
| 0 · Establish Classic contract | — | Resolve the three baseline failures below in an isolated test/contract change. Add missing regression cases for swapped pane checkpoints, named layouts, feature-off routes and the original file chooser. Record a clean run before Desktop changes. |
| 1 · Desktop foundation | 0 | Add route, feature boundary, model, selector tests, typed adapter and a lazy desktop bundle. Prove multiple inert windows can open, move, focus, minimize and close without disturbing Classic. Disabled mode must never fetch the bundle on a Classic visit. |
| 2 · Grant lifecycle | 0 | Implement the migration, installation revision, authenticated flag, mint, child, lease and retirement routes. Exercise real control listener, HTTP, SSE and WebSocket paths. Demonstrate that closing A does not interrupt B and a replaced installation cannot use A's old grant. |
| 3 · First real two-window slice | 1, 2 | Wire verified document channels, scoped storage, shared DB leases, consent ownership, expiry and dirty guards. Correct the global reload path and add the Stock filter checkpoint fixture. Open two Stock instances behind the development flag, change filters independently, minimize one, close the other and verify a single surviving DB client. Keep unsupported bridge actions disabled. |
| 4 · Desktop controls | 3 | Implement bounds, pointer and keyboard manipulation, snapping, taskbar, switcher, pin storage, responsive cards and accessible FR/EN chrome. Verify that every layout operation preserves iframe identity. |
| 5 · Chat and app routing | 3 | Add the singleton Chat adapter, focus-aware unread behavior, typed dispatch, exact-instance chooser, handoff mailbox and peer eligibility. Exercise reviewed file, message, command, notice, intent and embed flows with two identical app tabs. |
| 6 · Session recovery | 4, 5 | Add snapshot validation, lazy Resume, crash and quota fallback, stale partition cleanup and reconnect handling. Verify reload, return from Classic, login change, missing catalog and desktop asleep with request counts. |
| 7 · Public SDK and examples | 4, 5, 6 | Finalize SDK types, capabilities and negative tests. Publish the default-tab example, [plugin docs](../apps/doc/src/pages/docs/plugins.mdx), [creator guidance](../images/opencode/seed/skills/plugin-creator/panels.md) and the Classic compatibility table. Demonstrate one unmodified plugin and one enhanced plugin. |
| 8 · Pilot and release | 7 | Run the acceptance matrix below, test the kill switch and upgrade/rollback, then enable opt-in access on a pilot instance. Keep Classic default. |

**Dependencies** — 0 → (1 and 2) → 3 → (4 and 5) → 6 → 7 → 8. If the iframe isolation experiment in PR 3 fails, keep the flag off and fix that boundary before broadening SDK exposure. Review the route and frame protocol together before merging either adapter.

## 9. Verification and release gates

### Measured Classic baseline

At `db5ad44a`, before implementation, the following focused run produced **171 passes and 3 failures across 14 files**. Both failing files reproduced in isolation. These are existing discrepancies. Resolve them before using the suite as a regression gate.

```bash
bun test apps/web/src/{routes,split,saved-layouts,plugin-window,plugin-storage,plugin-db,nav-guard,dirty-form,back-nav}.test.ts apps/web/src/{plugin-apps,plugin-intents.render,plugin-tabs.bridge.render,plugin-resources.render,plugin-commands.render}.test.tsx
```

- [split.test.ts](../apps/web/src/split.test.ts) treats a 2,100-character payload as oversized. The current bound is 16,384 characters for a pane URL. Confirm that contract and test the exact accepted boundary and one character over.
- [plugin-tabs.bridge.render.test.tsx](../apps/web/src/plugin-tabs.bridge.render.test.tsx) expects a capability list without `packDb` and a `db-changed` object without table metadata. Verify the intended permission and event contracts before adjusting expectations. Retain exact assertions for authorized and untrusted senders.

### New coverage to add

| Layer | Required cases and observable result |
|---|---|
| Pure model and geometry | Randomized action sequences, stale epochs, simultaneous opens, max count, all minimized, Show desktop then launch, background close, corrupted order, tiny viewport, zoom and pointer cancel. One valid focus or null, unique order, reachable chrome and no capacity overshoot. |
| Rendered shell | Two same-tab copies, Chat and another app. Capture frame elements and mount counts before focus, snap, taskbar grouping, rotation and breakpoint changes. Identity stays stable. No new mint from layout changes. Test dirty cancellation, guarded exit, update while a sibling is dirty and chat focus during background close. |
| Isolation and lifecycle | Forge peer IDs, replay a proof in a second document, send identical request IDs on two channels, navigate during a prompt, return late media or DB results, revoke during startup, reinstall the same version keep one window minimized for 121 seconds on a visible dashboard, then race a renewal after 121 seconds with the whole tab hidden. Expect zero stale deliveries, one sibling still active where authorized, no capture or prompts from blocked frames. |
| Control integration | Two users and two sessions of one account. Reject wrong-session handles, CSRF failures, expired or consumed tickets, agent requests and old revisions. Close one stream family only. Verify idle expiry with a lost retirement, parent retirement before child redemption and no handle forwarded to a page server. Cover personal and pack installs. |
| Routing and recovery | Two same-tab deliveries in reverse ready order, chooser cancellation, busy mailbox, expiry, revoked thread, changed Chat, embed cancellation, missing catalog and all windows parked. At most one authorized receiver per delivery. Never replay after restore. No automatic mints or wake calls with both awake and lazy floating contributions. |
| Storage and leaks | Run 100 open/close cycles with a controlled clock. Count channels, listeners, observers, timers, DB workers after idle, session partitions and active server grants. Return to baseline. Exercise disabled storage, quota, malformed JSON, duplicate IDs, oversize snapshots, cloned tabs, cross-account logout, reinstallation and Classic numeric storage. |
| Real browser | Test Chromium, Firefox and WebKit with a pointer and keyboard, plus touch at a narrow width. Cover opaque origin and configured pages origin, nested history, focus transfer, permission dialogs, iframe drag boundaries, back/forward cache, offline reconnect and mobile rotation. Verify no lost edits, silent reload or unwanted thread read. Record any browser-specific limitations. |

For each implementation PR run its targeted Bun suites and workspace typechecks. Before pilot run the repository typecheck, tests and production web build. Include the existing control `server-pages-frame`, `plugin-frame-bridge`, `plugin-frame-proxy` suites, plugin-kit SDK tests and protected UI surface tests. A DOM mock cannot verify real iframe focus, sandbox or history behavior. Capture a browser walkthrough of the first session and its cancellation and recovery paths.

### Deployment and rollback

1. Rehearse the additive migration and test restoration on a disposable copy. Deploy matched control and web artifacts with the flag off. Refresh desktop seed material with the repository update pipeline and publish the docs alongside the feature. No marketplace manifest expansion is planned.
2. Enable for a consenting pilot. Record aggregate counts of starts, failed handshakes, rejected stale replies, recoveries, timeouts and close cancellations. Exclude document text, titles, paths, account identifiers, tokens, request bodies and window contents. Check idle activity, grants and memory after the walkthrough.
3. Release only after all scoped tests pass and the browser walkthrough has no wrong-recipient deliveries, hidden prompts, silent dirty replacements or unexpected cold launches. Any such finding blocks rollout. A failed app must remain recoverable or closable independently.
4. To roll back, disable new entries and mints first. For a normal rollback warn live users and allow saves before retiring sessions. For a security incident revoke immediately. Reopen Classic at `/apps`, verify split links and existing plugins, leave pins recoverable and offer Reset layout. Do not drop the new column during rollback.

### Review outcomes

Two review rounds shaped this plan. The steering review separated recovery from virtual desktops and made each original priority traceable. The security review added installation revisions, isolated lifecycle routes and one-use document binding. The edge-case review added exact delivery targeting, expiry distinct from revocation, global reload protection and cold-start tests. These are proposed implementation requirements. Implementation still requires code review and verification.
